/**
 * Yunzai 进程管理器
 *
 * 职责：
 * 1. Git 操作 — clone / pull 当前 Yunzai 发行版仓库
 * 2. 子进程生命周期 — fork / stop / restart Worker
 * 3. IPC 通信 — 父子进程消息收发
 */
import { getConfigValue, logger } from 'alemonjs';
import extractZip from 'extract-zip';
import type { ChildProcess } from 'node:child_process';
import { execFile, fork } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginInfo } from '../path';
import { getDefaultRepo, getGhProxy, getYunzaiDir, PACKAGE_ROOT, WORKER_PATH, YARN_PATH } from '../path';
import { decodeCommandOutput, repairWindowsCommandPath } from './command-output';
import type { GitResult } from './git';
import { gitClone, gitFetchAll, gitPull, gitResetHard } from './git';
import type { IPCApiRequest, IPCReply, ParentToWorker, WorkerToParent } from './protocol';
import { detectYunzaiVariant, readYunzaiPackage, type YunzaiVariant } from './variant';

type ReplyHandler = (reply: IPCReply) => void;
type ApiRequestHandler = (req: IPCApiRequest) => void;

const repairedWindowsPath = repairWindowsCommandPath();

if (repairedWindowsPath.length > 0) {
  logger.info(`[Yunzai] 已补全 Windows PATH: ${repairedWindowsPath.join(';')}`);
}

/**
 * Worker 自身通常输出 UTF-8，但插件以 inherit/pipe 执行 cmd 时可能直接写入 GBK。
 * 保留 Buffer 到换行符再解码，避免多字节字符刚好被流分片截断。
 */
function forwardWorkerOutput(stream: NodeJS.ReadableStream | null | undefined, level: 'info' | 'warn', tag: 'out' | 'err'): void {
  if (!stream) {
    return;
  }
  let pending = Buffer.alloc(0);
  const flush = (line: Buffer) => {
    const text = decodeCommandOutput(line).replace(/\r$/, '');

    if (text) {
      logger[level](`[Yunzai] [${tag}] ${text}`);
    }
  };

  stream.on('data', (chunk: Buffer | string) => {
    pending = Buffer.concat([pending, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    let newline = pending.indexOf(0x0a);

    while (newline !== -1) {
      flush(pending.subarray(0, newline));
      pending = pending.subarray(newline + 1);
      newline = pending.indexOf(0x0a);
    }
  });
  stream.on('end', () => {
    if (pending.length > 0) {
      flush(pending);
    }
  });
}

/** 启动失败标记文件路径（存在 = 上次反复崩溃） */
function getStartFailedPath(): string {
  return join(getYunzaiDir(), '.last_start_failed');
}

function readGitBranchName(repoDir: string): string {
  try {
    const gitPath = join(repoDir, '.git');
    let headPath = join(gitPath, 'HEAD');

    try {
      const gitFile = readFileSync(gitPath, 'utf-8').trim();
      const gitdir = gitFile.match(/^gitdir:\s*(.+)$/i)?.[1];

      if (gitdir) {
        headPath = join(repoDir, gitdir, 'HEAD');
      }
    } catch {}

    const head = readFileSync(headPath, 'utf-8').trim();

    return head.match(/^ref:\s+refs\/heads\/(.+)$/)?.[1] ?? '';
  } catch {
    return '';
  }
}

function isPureEditionPackage(pkg: any, repoDir: string): boolean {
  if (pkg?.pureEdition === true) {
    return true;
  }

  return /pure/i.test(readGitBranchName(repoDir));
}

function sanitizePluginDirName(name: string): string {
  return name
    .trim()
    .replace(/\.zip$/i, '')
    .replace(/[\\/:"*?<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function pluginLooksValid(dir: string): boolean {
  return existsSync(join(dir, 'package.json')) || existsSync(join(dir, 'apps')) || existsSync(join(dir, 'lib')) || existsSync(join(dir, 'index.js'));
}

function getPluginCandidateEntries(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.name !== '__MACOSX')
    .map(entry => entry.name);
}

function resolveArchivePluginRoot(extractDir: string): { pluginRoot: string; suggestedDirName: string | null } {
  if (pluginLooksValid(extractDir)) {
    return { pluginRoot: extractDir, suggestedDirName: null };
  }

  const entries = getPluginCandidateEntries(extractDir);

  if (entries.length === 1) {
    const singleEntryDir = join(extractDir, entries[0]);

    if (pluginLooksValid(singleEntryDir)) {
      return {
        pluginRoot: singleEntryDir,
        suggestedDirName: sanitizePluginDirName(entries[0])
      };
    }
  }

  throw new Error('ZIP 中未识别到有效插件目录，请确认压缩包内包含 package.json、apps、lib 或 index.js');
}

class YunzaiManager {
  private worker: ChildProcess | null = null;
  private ready = false;
  private pluginFaults = new Set<string>();
  private replyHandlers = new Set<ReplyHandler>();
  private doneHandlers = new Set<(done: any) => void>();
  private apiRequestHandlers = new Set<ApiRequestHandler>();
  private exitHandlers = new Set<(code: number | null) => void>();
  private readyHandlers = new Set<() => void>();
  private restartCount = 0;
  private maxRestarts = 3;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;

  /** 当前正在执行的长时间任务名称 */
  private taskName: string | null = null;
  /** 当前长时间任务的子进程（用于取消） */
  private taskProcess: ChildProcess | null = null;
  /** 任务是否被用户取消 */
  private taskCancelled = false;

  // ─── 状态查询 ───

  get isInstalled(): boolean {
    return existsSync(getYunzaiDir());
  }

  get isRunning(): boolean {
    return this.worker !== null && !this.worker.killed;
  }

  get isReady(): boolean {
    return this.ready;
  }

  getStatus(): string {
    if (this.taskName) {
      return `正在${this.taskName}`;
    }
    if (!this.isInstalled) {
      return '未安装';
    }
    if (!this.isRunning) {
      return '已停止';
    }
    if (!this.ready) {
      return '启动中';
    }

    return this.pluginFaults.size ? `运行中（插件异常: ${[...this.pluginFaults].join(', ')}）` : '运行中';
  }

  /** 是否有长时间任务正在执行 */
  get isBusy(): boolean {
    return this.taskName !== null;
  }

  /** 当前安装的 Yunzai 发行版；安装前返回 unknown。 */
  get variant(): YunzaiVariant {
    return detectYunzaiVariant(readYunzaiPackage(getYunzaiDir()));
  }

  /** package.json 中声明的机器人/发行版身份。 */
  get packageName(): string {
    return String(readYunzaiPackage(getYunzaiDir())?.name ?? '');
  }

  /** 当前任务名称 */
  get busyTaskName(): string {
    return this.taskName ?? '';
  }

  /**
   * 上次启动是否成功
   * 用于决定 onCreated 是否自动启动：如果上次反复崩溃则跳过
   * 首次安装（无标记文件）视为可启动
   */
  get lastStartOk(): boolean {
    try {
      return !existsSync(getStartFailedPath());
    } catch {
      return true;
    }
  }

  /** 标记启动成功（移除失败标记） */
  private markStartOk(): void {
    try {
      if (existsSync(getStartFailedPath())) {
        rmSync(getStartFailedPath());
      }
    } catch {}
  }

  /** 标记启动失败（写入失败标记） */
  private markStartFailed(): void {
    try {
      writeFileSync(getStartFailedPath(), String(Date.now()), 'utf-8');
    } catch {}
  }

  /** 取消当前正在执行的任务 */
  cancelTask(): boolean {
    if (!this.taskName) {
      return false;
    }
    this.taskCancelled = true;
    if (this.taskProcess) {
      this.taskProcess.kill('SIGTERM');
    }
    // 启动/重启过程中取消 → 杀死正在等待 ready 的 Worker
    if (this.worker && !this.ready) {
      this.worker.kill('SIGTERM');
    }
    logger.info(`[Yunzai] 用户取消任务: ${this.taskName}`);

    return true;
  }

  // ─── Git 操作 ───

  async install(repoUrl = getDefaultRepo()): Promise<void> {
    const yunzaiDir = getYunzaiDir();

    if (this.isInstalled) {
      throw new Error(`Yunzai 已安装在 ${yunzaiDir}`);
    }

    this.beginTask('安装');
    let cloned = false;

    try {
      logger.info(`[Yunzai] 正在克隆 ${repoUrl} ...`);
      await this.execGit(gitClone(repoUrl, yunzaiDir));
      cloned = true;
      this.throwIfCancelled();
      await this.syncDependencies('克隆完成后');
      logger.info('[Yunzai] 安装完成，依赖已就绪');
    } catch (err) {
      logger.error(`[Yunzai] 安装失败: ${(err as Error)?.message ?? String(err)}`);
      // 仅克隆失败时清理残留目录；源码已完成克隆时保留目录，下一次启动会自动重试依赖同步。
      if (!cloned && existsSync(yunzaiDir)) {
        try {
          rmSync(yunzaiDir, { recursive: true, force: true });
          logger.info('[Yunzai] 安装失败，已清理残留目录');
        } catch (rmErr: any) {
          logger.warn(`[Yunzai] 清理残留目录失败: ${rmErr.message}`);
        }
      } else if (cloned) {
        logger.warn('[Yunzai] 源码已保留；下次启动会自动重试依赖同步');
      }
      throw err;
    } finally {
      this.endTask();
    }
  }

  async update(force = false): Promise<string> {
    if (!this.isInstalled) {
      throw new Error('Yunzai 未安装');
    }
    this.beginTask('更新');
    try {
      const dir = getYunzaiDir();

      if (force) {
        logger.info('[Yunzai] 强制重置本地更改...');
        await this.execGit(gitFetchAll(dir));
        this.throwIfCancelled();
        await this.execGit(gitResetHard(dir));
        this.throwIfCancelled();
      }
      logger.info('[Yunzai] 正在拉取更新...');
      const out = await this.execGit(gitPull(dir));

      this.throwIfCancelled();
      await this.syncDependencies('更新完成后');
      logger.info('[Yunzai] 更新完成，依赖已同步');

      return out;
    } finally {
      this.endTask();
    }
  }

  /** 更新代码 + 重装依赖（如正在运行则先停后启，全程单锁） */
  async updateAll(force = false): Promise<string> {
    if (!this.isInstalled) {
      throw new Error('Yunzai 未安装');
    }
    this.beginTask('更新');
    try {
      const wasRunning = this.isRunning;

      if (wasRunning) {
        await this.stopInternal();
      }
      this.throwIfCancelled();
      const dir = getYunzaiDir();

      if (force) {
        logger.info('[Yunzai] 强制重置本地更改...');
        await this.execGit(gitFetchAll(dir));
        this.throwIfCancelled();
        await this.execGit(gitResetHard(dir));
        this.throwIfCancelled();
      }
      logger.info('[Yunzai] 正在拉取更新...');
      const out = await this.execGit(gitPull(dir));

      this.throwIfCancelled();
      await this.syncDependencies('更新完成后');
      logger.info('[Yunzai] 更新完成，依赖已同步');
      if (wasRunning) {
        await this.startInternal();
        logger.info('[Yunzai] Worker 已自动重启');
      }

      return out;
    } catch (err: any) {
      const statusHint = this.isRunning ? '' : ' Yunzai 当前已停止，请处理错误后重新更新或启动。';

      throw new Error(`Yunzai 更新失败：${err?.message ?? '未知错误'}${statusHint}`);
    } finally {
      this.endTask();
    }
  }

  // ─── 进程控制（公开方法，带任务锁） ───

  async start(options: { syncDependencies?: boolean } = {}): Promise<void> {
    this.beginTask('启动');
    try {
      if (options.syncDependencies !== false && this.isInstalled) {
        await this.syncDependencies('启动前');
      }
      await this.startInternal();
    } finally {
      this.endTask();
    }
  }

  async stop(): Promise<void> {
    this.beginTask('停止');
    try {
      await this.stopInternal();
    } finally {
      this.endTask();
    }
  }

  async restart(beforeStop?: () => Promise<void>): Promise<void> {
    this.beginTask('重启');
    try {
      // 先持有任务锁，再确认插件请求；确认失败时不停止当前 Worker。
      await beforeStop?.();
      this.restartCount = 0;
      await this.stopInternal();
      this.throwIfCancelled();
      if (this.isInstalled) {
        await this.syncDependencies('重启前');
      }
      await this.startInternal();
    } finally {
      this.endTask();
    }
  }

  /**
   * 兼容保留的一键安装并启动入口。
   */
  async installAndStart(repoUrl = getDefaultRepo()): Promise<void> {
    const yunzaiDir = getYunzaiDir();

    if (this.isInstalled) {
      throw new Error(`Yunzai 已安装在 ${yunzaiDir}`);
    }
    this.beginTask('安装');
    let cloned = false;

    try {
      // 安装阶段
      try {
        logger.info(`[Yunzai] 正在克隆 ${repoUrl} ...`);
        await this.execGit(gitClone(repoUrl, yunzaiDir));
        cloned = true;
        this.throwIfCancelled();
        await this.syncDependencies('克隆完成后');
        logger.info('[Yunzai] 依赖已就绪');
      } catch (err) {
        // 仅克隆失败时清理残留目录；源码已完成克隆时保留，方便自动重试依赖同步。
        if (!cloned && existsSync(yunzaiDir)) {
          try {
            rmSync(yunzaiDir, { recursive: true, force: true });
          } catch {}
          logger.info('[Yunzai] 安装失败，已清理残留目录');
        } else if (cloned) {
          logger.warn('[Yunzai] 源码已保留；下次启动会自动重试依赖同步');
        }
        throw err;
      }
      // 启动阶段（安装成功后才执行）
      await this.startInternal();
    } finally {
      this.endTask();
    }
  }

  /** 卸载 Yunzai（删除整个安装目录） */
  async uninstall(): Promise<void> {
    if (!this.isInstalled) {
      throw new Error('Yunzai 未安装');
    }
    this.beginTask('卸载');
    try {
      if (this.isRunning) {
        await this.stopInternal();
      }
      rmSync(getYunzaiDir(), { recursive: true, force: true });
      logger.info('[Yunzai] Yunzai 已卸载');
    } finally {
      this.endTask();
    }
  }

  // ─── 进程控制（内部方法，无锁） ───

  /** 将 AlemonJS 的 Redis 配置同步到对应 Yunzai 的 config/config/redis.yaml */
  private syncRedisConfig(): void {
    try {
      const values = getConfigValue() ?? {};
      const rc = values.redis;

      if (!rc || typeof rc !== 'object') {
        logger.info(`[Yunzai] 未找到 AlemonJS redis 配置，${this.variant} 将使用自身默认配置`);

        return;
      }

      const yunzaiDir = getYunzaiDir();
      const cfgDir = join(yunzaiDir, 'config', 'config');

      if (!existsSync(cfgDir)) {
        mkdirSync(cfgDir, { recursive: true });
      }

      const host = rc.host ?? '127.0.0.1';
      const port = rc.port ?? 6379;
      const username = rc.username ?? '';
      const password = rc.password ?? '';
      const db = rc.db ?? 0;

      const yaml = [`host: ${host}`, `port: ${port}`, `username: ${username}`, `password: ${password}`, `db: ${db}`].join('\n') + '\n';

      writeFileSync(join(cfgDir, 'redis.yaml'), yaml, 'utf-8');
      logger.info(`[Yunzai] Redis 配置已同步 → ${host}:${port}/${db}`);
    } catch (err: any) {
      logger.warn(`[Yunzai] Redis 配置同步失败: ${err.message}`);
    }
  }

  /** 启动前检查框架必要插件，优先给出明确提示而不是等 Worker 报模块错误 */
  private validateRequiredPlugins(): void {
    const yunzaiDir = getYunzaiDir();
    const pkgPath = join(yunzaiDir, 'package.json');

    if (!existsSync(pkgPath)) {
      return;
    }

    let pkg: any;

    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
    } catch (err: any) {
      logger.warn(`[Yunzai] 启动前检查跳过: package.json 解析失败: ${err.message}`);

      return;
    }

    const pureEdition = isPureEditionPackage(pkg, yunzaiDir);
    const missing: string[] = [];

    // 这是 Miao-Yunzai 的发行版约束，TRSS-Yunzai 不依赖 miao-plugin。
    if (!pureEdition && detectYunzaiVariant(pkg) === 'miao') {
      const miaoPluginDir = join(yunzaiDir, 'plugins', 'miao-plugin');
      const miaoPluginEntry = join(miaoPluginDir, 'components', 'index.js');

      if (!existsSync(miaoPluginDir) || !existsSync(miaoPluginEntry)) {
        missing.push('miao-plugin');
      }
    }

    if (missing.length > 0) {
      throw new Error(`当前为 Miao-Yunzai，缺少必要插件: ${missing.join(', ')}。请先发送 /yz安装插件miao，安装完成后再发送 /yz启动`);
    }
  }

  private async startInternal(): Promise<void> {
    if (this.isRunning) {
      throw new Error('Worker 已在运行');
    }
    if (!this.isInstalled) {
      logger.warn('[Yunzai] 未安装，跳过启动');

      return;
    }

    this.ready = false;
    this.pluginFaults.clear();

    this.normalizeKnownPluginDirectories();

    // ── 仅 Miao-Yunzai 检查其发行版专属依赖 ──
    this.validateRequiredPlugins();

    // ── 同步 AlemonJS 的 Redis 配置到当前发行版 ──
    this.syncRedisConfig();

    this.worker = fork(WORKER_PATH, [], {
      cwd: getYunzaiDir(),
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, YUNZAI_DIR: getYunzaiDir() }
    });

    // 以 Buffer 采集，兼容 Worker UTF-8 日志与 Windows cmd 的 GBK 输出。
    forwardWorkerOutput(this.worker.stdout, 'info', 'out');
    forwardWorkerOutput(this.worker.stderr, 'warn', 'err');

    // IPC 消息路由
    this.worker.on('message', (msg: WorkerToParent) => {
      this.handleMessage(msg);
    });

    // 退出监听 & 自动重启（仅在正常运行时触发，任务进行中跳过）
    this.worker.on('exit', (code, signal) => {
      logger.info(`[Yunzai] Worker 退出 code=${code} signal=${signal}`);
      this.worker = null;
      this.ready = false;

      // 通知所有退出监听器（bridge 用于清理 pending）
      for (const h of this.exitHandlers) {
        try {
          h(code);
        } catch {}
      }

      if (code !== 0 && this.restartCount < this.maxRestarts && !this.isBusy) {
        this.restartCount++;
        logger.info(`[Yunzai] 自动重启 (${this.restartCount}/${this.maxRestarts})...`);
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          // Worker 崩溃后的重试不重新执行完整包管理器，避免失败循环反复联网安装。
          this.start({ syncDependencies: false }).catch(err => {
            logger.error(`[Yunzai] 自动重启失败: ${err.message}`);
          });
        }, 3000);
      } else if (code !== 0 && this.restartCount >= this.maxRestarts) {
        // 自动重启耗尽 → 标记失败，下次启动不自动启动
        this.markStartFailed();
        logger.error('[Yunzai] 自动重启次数耗尽，下次启动将不会自动启动。请排查问题后发送 /yz启动');
      }
    });

    // 阻塞等待 ready 信号（同时监听 exit 避免 Worker 崩溃后挂起）
    //
    // 超时上限取 120s：插件多时 PluginsLoader.load() 可能远超 30s，
    // 而超时后 Worker 并不会被杀，仍会继续加载并补发 ready
    // （对应 handleMessage 的 'ready' 兜底分支）。
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('Worker 启动超时 (120s)'));
      }, 120_000);

      const handler = (msg: WorkerToParent) => {
        if (msg.type === 'ready') {
          cleanup();
          this.markReady(msg.pluginCount);
          resolve();
        } else if (msg.type === 'error') {
          cleanup();
          reject(new Error(msg.message));
        }
      };

      const exitHandler = (code: number | null) => {
        cleanup();
        reject(new Error(`Worker 启动时退出 (code=${code})`));
      };

      const cleanup = () => {
        clearTimeout(timeout);
        this.worker?.removeListener('message', handler);
        this.worker?.removeListener('exit', exitHandler);
      };

      this.worker!.on('message', handler);
      this.worker!.once('exit', exitHandler);
    });
  }

  /** 兼容旧版本把 Yunzai-genshin 安装到错误目录名的情况。 */
  private normalizeKnownPluginDirectories(): void {
    const pluginsDir = join(getYunzaiDir(), 'plugins');
    const legacyDir = join(pluginsDir, 'Yunzai-genshin');
    const canonicalDir = join(pluginsDir, 'genshin');

    if (!existsSync(legacyDir) || existsSync(canonicalDir)) {
      return;
    }

    renameSync(legacyDir, canonicalDir);
    logger.info('[Yunzai] 已将 Yunzai-genshin 目录修正为 genshin');
  }

  private async stopInternal(): Promise<void> {
    if (!this.isRunning || !this.worker) {
      return;
    }

    this.ready = false;
    this.restartCount = this.maxRestarts; // 阻止自动重启

    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    this.send({ type: 'shutdown' });

    await new Promise<void>(resolve => {
      const timeout = setTimeout(() => {
        this.worker?.kill('SIGKILL');
        resolve();
      }, 5000);

      this.worker!.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });
    });
    this.worker = null;
  }

  // ─── IPC 通信 ───

  /** 等待 IPC 写入完成；用于重启前确认请求，失败必须反馈给调用方。 */
  sendConfirmed(msg: ParentToWorker): Promise<void> {
    const worker = this.worker;

    return new Promise((resolve, reject) => {
      if (!worker?.connected) {
        reject(new Error('Worker IPC 未连接'));

        return;
      }
      worker.send(msg, error => (error ? reject(error) : resolve()));
    });
  }

  send(msg: ParentToWorker): void {
    if (!this.worker || !this.isRunning) {
      return;
    }
    try {
      this.worker.send(msg);
    } catch (err: any) {
      logger.warn(`[Yunzai] IPC 发送失败: ${err.message}`);
    }
  }

  /** 注册回复处理器，返回取消函数 */
  onReply(handler: ReplyHandler): () => void {
    this.replyHandlers.add(handler);

    return () => this.replyHandlers.delete(handler);
  }

  /** 注册 done 处理器（Worker deal() 完成时回调） */
  onDone(handler: (done: any) => void): () => void {
    this.doneHandlers.add(handler);

    return () => this.doneHandlers.delete(handler);
  }

  /** 注册 API 请求处理器（Worker 发起 API 调用时回调） */
  onApiRequest(handler: ApiRequestHandler): () => void {
    this.apiRequestHandlers.add(handler);

    return () => this.apiRequestHandlers.delete(handler);
  }

  /** 注册 Worker 退出处理器（用于清理 pending 状态） */
  onWorkerExit(handler: (code: number | null) => void): () => void {
    this.exitHandlers.add(handler);

    return () => this.exitHandlers.delete(handler);
  }

  /** Worker 就绪通知（桥接层恢复排队事件使用） */
  onReady(handler: () => void): () => void {
    this.readyHandlers.add(handler);

    return () => this.readyHandlers.delete(handler);
  }

  /** 发送任意消息给 Worker（用于 API 响应等） */
  sendToWorker(msg: ParentToWorker): void {
    this.send(msg);
  }

  // ─── 内部方法 ───

  /**
   * 登记 Worker 就绪（幂等）。
   *
   * 启动握手超时后 Worker 并不会被杀，仍会继续加载并补发 ready；
   * 这里做兜底登记，否则 ready 会一直停在 false，
   * bridge 会把所有消息直接 next() 跳过，Yunzai 一条消息都收不到。
   */
  private markReady(pluginCount: number): void {
    if (this.ready) { return; }

    this.ready = true;
    this.restartCount = 0;
    this.markStartOk();
    logger.info(`[Yunzai] Worker 就绪，已加载 ${pluginCount} 个插件`);

    for (const readyHandler of this.readyHandlers) {
      try {
        readyHandler();
      } catch (err: any) {
        logger.warn(`[Yunzai] Worker 就绪回调失败: ${err?.message ?? String(err)}`);
      }
    }
  }

  private handleMessage(msg: WorkerToParent): void {
    switch (msg.type) {
      case 'ready':
        // 正常启动时该消息已由 start() 的临时 handler 消费；
        // 这里是握手超时后才到达的 ready 的兜底登记
        this.markReady(msg.pluginCount);
        break;
      case 'plugin_fault':
        this.pluginFaults.add(msg.plugin);
        logger.error(`[Yunzai] 插件 ${msg.plugin} 异步任务失败，Worker 保持运行；该插件部分功能可能不可用:\n${msg.message}`);
        break;
      case 'reply':
        for (const h of this.replyHandlers) {
          h(msg);
        }
        break;
      case 'done':
        for (const h of this.doneHandlers) {
          h(msg);
        }
        break;
      case 'api':
        for (const h of this.apiRequestHandlers) {
          h(msg);
        }
        break;
      case 'error':
        logger.error(`[Yunzai] [error] [worker] ${msg.message}`);
        break;
      case 'log': {
        const fn = logger[msg.level];

        if (typeof fn === 'function') {
          fn.call(logger, `[Yunzai] ${msg.args.join(' ')}`);
        }
        break;
      }
    }
  }

  private beginTask(name: string): void {
    if (this.taskName) {
      throw new Error(`正在${this.taskName}，请等待完成或发送 /yz取消`);
    }
    this.taskName = name;
    this.taskCancelled = false;
  }

  private endTask(): void {
    this.taskName = null;
    this.taskProcess = null;
    this.taskCancelled = false;
  }

  private throwIfCancelled(): void {
    if (this.taskCancelled) {
      throw new Error('操作已取消');
    }
  }

  /** 执行 git 操作并跟踪子进程（用于取消） */
  private async execGit(result: GitResult): Promise<string> {
    this.taskProcess = result.process;
    try {
      return await result.promise;
    } finally {
      this.taskProcess = null;
    }
  }

  /**
   * 按发行版安装依赖。
   * TRSS-Yunzai 的 package.json 使用 `link:` 依赖，Yarn 1 无法解析；
   * Miao/原版 Yunzai 仍保留 Yarn 工作区兼容流程。
   */
  private npmInstall(cwd: string): Promise<string> {
    if (detectYunzaiVariant(readYunzaiPackage(cwd)) === 'trss') {
      return this.pnpmInstall(cwd);
    }

    return new Promise((resolve, reject) => {
      const restorePackageJson = this.patchPackageJsonForInstall(cwd);

      try {
        const cp = execFile(process.execPath, [YARN_PATH, 'install', '--production=false'], { cwd, timeout: 1_800_000 }, (err, stdout, stderr) => {
          this.taskProcess = null;
          restorePackageJson();
          if (err) {
            const hint = (err as any).killed ? ' (超时)' : '';
            const detail = stderr?.trim() ? `${stderr.trim()}\n${err.message}` : err.message;

            logger.error(`[Yunzai] Yarn 依赖安装失败: ${detail}`);

            reject(new Error(`${detail}${hint}`));
          } else {
            resolve(stdout);
          }
        });

        this.taskProcess = cp;
      } catch (err) {
        this.taskProcess = null;
        restorePackageJson();
        reject(err);
      }
    });
  }

  /**
   * 所有会加载或改变机器人代码的操作共用的依赖前置步骤。
   * 依赖安装不再要求用户手动触发；仅保留 installDeps 作为故障修复兼容入口。
   */
  private async syncDependencies(reason: string): Promise<string> {
    this.ensureWorkspaces();
    this.throwIfCancelled();
    logger.info(`[Yunzai] ${reason}，正在自动同步依赖...`);
    const output = await this.npmInstall(getYunzaiDir());

    this.throwIfCancelled();

    return output;
  }

  /**
   * 插件已完整写入磁盘后的依赖同步。
   * 关联插件可能需要同时存在才能通过包管理器解析，因此同步失败不能撤销已安装的插件。
   */
  private async syncPluginDependencies(reason: string): Promise<boolean> {
    try {
      await this.syncDependencies(reason);

      return true;
    } catch (err) {
      if (this.taskCancelled) {
        throw err;
      }

      const detail = (err as Error)?.message ?? String(err);

      logger.warn(`[Yunzai] ${reason}的依赖同步失败，但插件文件已保留：${detail}`);
      logger.warn('[Yunzai] 请继续安装关联插件；完成后启动或重启会自动再次同步依赖');

      return false;
    }
  }

  private getManagedPnpmPath(): string {
    return join(PACKAGE_ROOT, 'runtime', 'pnpm', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs');
  }

  /**
   * 使用插件内置 Yarn 在 runtime/pnpm 内安装 pnpm，避免要求用户预先全局安装。
   * 不使用 Yarn global add：其 --prefix 在部分平台只会生成指向用户全局目录的链接。
   */
  private bootstrapManagedPnpm(): Promise<string> {
    const pnpmPath = this.getManagedPnpmPath();

    if (existsSync(pnpmPath)) {
      return Promise.resolve(pnpmPath);
    }

    const prefix = join(PACKAGE_ROOT, 'runtime', 'pnpm');
    const packageJsonPath = join(prefix, 'package.json');

    mkdirSync(prefix, { recursive: true });
    writeFileSync(packageJsonPath, `${JSON.stringify({ private: true, dependencies: { pnpm: '10' } }, null, 2)}\n`);
    logger.info('[Yunzai] 未检测到 pnpm，正在通过内置 Yarn 准备私有 pnpm...');

    return new Promise((resolve, reject) => {
      try {
        const cp = execFile(
          process.execPath,
          [YARN_PATH, '--cwd', prefix, 'install', '--production=true'],
          { cwd: PACKAGE_ROOT, timeout: 1_800_000 },
          (err, _stdout, stderr) => {
            this.taskProcess = null;

            if (err || !existsSync(pnpmPath)) {
              const stderrText = stderr?.trim();
              const detail = stderrText ? stderrText : (err?.message ?? 'pnpm 可执行文件未生成');

              logger.error(`[Yunzai] 私有 pnpm 准备失败: ${detail}`);
              reject(new Error(`无法自动准备 pnpm: ${detail}`));

              return;
            }

            logger.info('[Yunzai] 私有 pnpm 已准备完成');
            resolve(pnpmPath);
          }
        );

        this.taskProcess = cp;
      } catch (err: any) {
        this.taskProcess = null;
        logger.error(`[Yunzai] 私有 pnpm 无法启动: ${err?.message ?? String(err)}`);
        reject(new Error(`无法自动准备 pnpm: ${err?.message ?? String(err)}`));
      }
    });
  }

  /** TRSS-Yunzai 使用 pnpm，保留它的 link: 依赖和原始 package.json。 */
  private pnpmInstall(cwd: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const runInstall = (pnpmPath: string) => {
        try {
          const cp = execFile(
            process.execPath,
            // 管理面板的依赖同步不是 CI 构建。显式关闭 frozen lockfile，避免宿主
            // 进程继承 CI=true 时 pnpm 因锁文件与当前插件状态不一致而直接退出。
            [pnpmPath, '--reporter=append-only', 'install', '--prod=false', '--no-frozen-lockfile', '--config.confirmModulesPurge=false'],
            { cwd, timeout: 1_800_000 },
            (err, stdout, stderr) => {
              this.taskProcess = null;

              if (err) {
                const hint = (err as any).killed ? ' (超时)' : '';
                // pnpm 在部分 Windows/CI 组合中将错误详情写入 stdout。此前只回传
                // stderr，会让前端只看到 “Command failed: node ... pnpm.cjs”。
                const output = [stderr?.trim(), stdout?.trim()].filter(Boolean).join('\n');
                const detail = output ? `${output}\n${err.message}` : err.message;

                logger.error(`[Yunzai] TRSS pnpm 依赖安装失败: ${detail}${hint}`);
                reject(new Error(`${detail}${hint}`));

                return;
              }

              resolve(stdout);
            }
          );

          this.taskProcess = cp;
        } catch (err: any) {
          this.taskProcess = null;
          logger.error(`[Yunzai] TRSS pnpm 无法启动: ${err?.message ?? String(err)}`);
          reject(new Error(err?.message ?? String(err)));
        }
      };

      // 不调用系统 pnpm/Corepack：它会向上读取 AlemonJS 宿主的 packageManager
      // 字段（yarn），从而拒绝在 TRSS 项目内执行 pnpm。
      void this.bootstrapManagedPnpm().then(runInstall).catch(reject);
    });
  }

  /** 安装插件到 plugins 目录 */
  async installPlugin(plugin: PluginInfo): Promise<void> {
    if (!this.isInstalled) {
      throw new Error('Yunzai 未安装');
    }
    this.normalizeKnownPluginDirectories();
    const dirName = plugin.dirName.trim();

    if (!dirName || dirName === '.' || dirName === '..' || /[\\/:"*?<>|]/.test(dirName)) {
      throw new Error(`插件目录名无效：${plugin.dirName}`);
    }

    const pluginDir = join(getYunzaiDir(), 'plugins', dirName);

    if (existsSync(pluginDir)) {
      throw new Error(`${plugin.label} 已安装`);
    }
    this.beginTask('安装插件');
    let pluginInstalled = false;

    try {
      const repoUrl = plugin.repoUrl.startsWith('https://github.com/') ? `${getGhProxy()}${plugin.repoUrl}` : plugin.repoUrl;

      logger.info(`[Yunzai] 正在安装 ${plugin.label}...`);
      await this.execGit(gitClone(repoUrl, pluginDir));
      pluginInstalled = true;
      this.throwIfCancelled();
      const dependenciesReady = await this.syncPluginDependencies(`${plugin.label} 安装后`);

      logger.info(`[Yunzai] ${plugin.label} 安装完成${dependenciesReady ? '' : '，依赖将在后续操作中自动重试'}`);
    } catch (err) {
      // 只有克隆阶段失败才清理；插件已完整落盘后，关联插件可以继续安装。
      if (!pluginInstalled && existsSync(pluginDir)) {
        try {
          rmSync(pluginDir, { recursive: true, force: true });
        } catch {}
      }
      throw err;
    } finally {
      this.endTask();
    }
  }

  async installPluginArchive(archivePath: string, options?: { dirName?: string; originalName?: string }): Promise<PluginInfo> {
    if (!this.isInstalled) {
      throw new Error('Yunzai 未安装');
    }

    const tempRoot = mkdtempSync(join(tmpdir(), 'alemonjs-yunzai-plugin-'));
    const extractDir = join(tempRoot, 'extract');
    let pluginDir = '';
    let pluginInstalled = false;

    this.beginTask('安装插件压缩包');
    try {
      mkdirSync(extractDir, { recursive: true });
      await extractZip(archivePath, { dir: extractDir });
      this.throwIfCancelled();

      const { pluginRoot, suggestedDirName } = resolveArchivePluginRoot(extractDir);
      const baseName = options?.dirName ?? suggestedDirName ?? options?.originalName ?? 'uploaded-plugin';
      const dirName = sanitizePluginDirName(baseName);

      if (!dirName) {
        throw new Error('无法确定插件目录名，请重新命名 ZIP 文件后再上传');
      }

      pluginDir = join(getYunzaiDir(), 'plugins', dirName);

      if (existsSync(pluginDir)) {
        throw new Error(`${dirName} 已安装`);
      }

      mkdirSync(join(getYunzaiDir(), 'plugins'), { recursive: true });

      if (pluginRoot === extractDir) {
        mkdirSync(pluginDir, { recursive: true });

        for (const entry of getPluginCandidateEntries(pluginRoot)) {
          renameSync(join(pluginRoot, entry), join(pluginDir, entry));
        }
      } else {
        cpSync(pluginRoot, pluginDir, { recursive: true });
      }

      pluginInstalled = true;
      this.throwIfCancelled();
      const dependenciesReady = await this.syncPluginDependencies(`${dirName} 安装后`);

      logger.info(`[Yunzai] ${dirName} 安装完成${dependenciesReady ? '' : '，依赖将在后续操作中自动重试'}`);

      return {
        dirName,
        repoUrl: '',
        label: dirName
      };
    } catch (err) {
      if (!pluginInstalled && pluginDir && existsSync(pluginDir)) {
        try {
          rmSync(pluginDir, { recursive: true, force: true });
        } catch {}
      }
      throw err;
    } finally {
      try {
        rmSync(tempRoot, { recursive: true, force: true });
      } catch {}
      this.endTask();
    }
  }

  /**
   * 将已保存的插件压缩包解压安装到 plugins/ 目录。
   * 与仓库页压缩包解压保持一致：Yunzai 运行中拒绝操作；已存在同名目录时
   * 通过暂存 + 备份的方式安全覆盖。文件替换失败会回滚旧目录；依赖同步失败则保留新插件。
   */
  async extractPluginArchiveFromFile(archivePath: string, options?: { dirName?: string; originalName?: string }): Promise<PluginInfo> {
    if (!this.isInstalled) {
      throw new Error('Yunzai 未安装');
    }
    if (this.isRunning) {
      throw new Error('Yunzai 正在运行，请先停止后再解压插件压缩包');
    }

    const tempRoot = mkdtempSync(join(tmpdir(), 'alemonjs-yunzai-plugin-'));
    const extractDir = join(tempRoot, 'extract');
    let targetDir = '';
    let backupDir = '';
    let movedCurrent = false;
    let replacementCommitted = false;

    this.beginTask('解压安装插件');
    try {
      mkdirSync(extractDir, { recursive: true });
      await extractZip(archivePath, { dir: extractDir });
      this.throwIfCancelled();

      const { pluginRoot, suggestedDirName } = resolveArchivePluginRoot(extractDir);
      const baseName = options?.dirName ?? suggestedDirName ?? options?.originalName ?? 'uploaded-plugin';
      const dirName = sanitizePluginDirName(baseName);

      if (!dirName) {
        throw new Error('无法确定插件目录名，请重新命名 ZIP 文件后再上传');
      }

      const pluginsDir = join(getYunzaiDir(), 'plugins');

      targetDir = join(pluginsDir, dirName);
      backupDir = join(pluginsDir, `.${dirName}.archive-backup-${Date.now()}`);
      const staging = join(pluginsDir, `.${dirName}.archive-staging-${Date.now()}`);

      mkdirSync(pluginsDir, { recursive: true });
      rmSync(staging, { recursive: true, force: true });

      if (pluginRoot === extractDir) {
        mkdirSync(staging, { recursive: true });

        for (const entry of getPluginCandidateEntries(pluginRoot)) {
          renameSync(join(pluginRoot, entry), join(staging, entry));
        }
      } else {
        cpSync(pluginRoot, staging, { recursive: true });
      }

      if (existsSync(targetDir)) {
        rmSync(backupDir, { recursive: true, force: true });
        renameSync(targetDir, backupDir);
        movedCurrent = true;
      }

      try {
        renameSync(staging, targetDir);
        replacementCommitted = true;
      } catch (err) {
        if (movedCurrent && existsSync(backupDir)) {
          renameSync(backupDir, targetDir);
        }
        throw err;
      }

      this.throwIfCancelled();
      const dependenciesReady = await this.syncPluginDependencies(`${dirName} 解压安装后`);

      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch (err: any) {
        logger.warn(`[Yunzai] 清理旧插件备份失败: ${err?.message ?? String(err)}`);
      }
      logger.info(`[Yunzai] ${dirName} 解压安装完成${dependenciesReady ? '' : '，依赖将在后续操作中自动重试'}`);

      return {
        dirName,
        repoUrl: '',
        label: dirName
      };
    } catch (err) {
      try {
        if (replacementCommitted) {
          // 新插件已替换到正式目录；即使依赖解析失败或任务被取消，也保留它供关联插件继续安装。
          rmSync(backupDir, { recursive: true, force: true });
        } else if (backupDir && existsSync(backupDir)) {
          // 新目录已就位或部分就位：先移除再回滚旧目录
          rmSync(targetDir, { recursive: true, force: true });
          renameSync(backupDir, targetDir);
        } else if (targetDir && !movedCurrent && existsSync(targetDir)) {
          // 全新安装失败：删除残留目录
          rmSync(targetDir, { recursive: true, force: true });
        }
      } catch {}
      throw err;
    } finally {
      try {
        rmSync(tempRoot, { recursive: true, force: true });
      } catch {}
      this.endTask();
    }
  }

  /** 更新指定插件（git pull） */
  async updatePlugin(plugin: PluginInfo, force = false): Promise<string> {
    if (!this.isInstalled) {
      throw new Error('Yunzai 未安装');
    }
    this.normalizeKnownPluginDirectories();
    const pluginDir = `${getYunzaiDir()}/plugins/${plugin.dirName}`;

    if (!existsSync(pluginDir)) {
      throw new Error(`${plugin.label} 未安装`);
    }
    this.beginTask('更新插件');
    try {
      if (force) {
        logger.info(`[Yunzai] 强制重置 ${plugin.label} 本地更改...`);
        await this.execGit(gitFetchAll(pluginDir));
        this.throwIfCancelled();
        await this.execGit(gitResetHard(pluginDir));
        this.throwIfCancelled();
      }
      logger.info(`[Yunzai] 正在更新 ${plugin.label}...`);
      const out = await this.execGit(gitPull(pluginDir));

      this.throwIfCancelled();
      const dependenciesReady = await this.syncPluginDependencies(`${plugin.label} 更新后`);

      logger.info(`[Yunzai] ${plugin.label} 更新完成${dependenciesReady ? '' : '，依赖将在后续操作中自动重试'}`);

      return out;
    } finally {
      this.endTask();
    }
  }

  /** 卸载指定插件，并在后台同步剩余工作区依赖。 */
  async uninstallPlugin(plugin: PluginInfo): Promise<void> {
    if (!this.isInstalled) {
      throw new Error('Yunzai 未安装');
    }
    this.normalizeKnownPluginDirectories();
    const pluginDir = `${getYunzaiDir()}/plugins/${plugin.dirName}`;

    if (!existsSync(pluginDir)) {
      throw new Error(`${plugin.label} 未安装`);
    }
    this.beginTask('卸载插件');
    try {
      logger.info(`[Yunzai] 正在卸载 ${plugin.label}...`);
      rmSync(pluginDir, { recursive: true, force: true });
      const dependenciesReady = await this.syncPluginDependencies(`${plugin.label} 卸载后`);

      logger.info(`[Yunzai] ${plugin.label} 已卸载${dependenciesReady ? '' : '，依赖将在后续操作中自动重试'}`);
    } finally {
      this.endTask();
    }
  }

  /** 重新安装依赖（用于依赖缺失后修复） */
  async installDeps(): Promise<string> {
    if (!this.isInstalled) {
      throw new Error('Yunzai 未安装');
    }
    this.beginTask('安装依赖');
    try {
      const out = await this.syncDependencies('正在手动修复依赖');

      logger.info('[Yunzai] 依赖修复完成');

      return out;
    } finally {
      this.endTask();
    }
  }

  /** 安装单个 npm 包，供管理面板的依赖工具使用。 */
  async installDependency(packageName: string, version: string, dependencyType: 'dependencies' | 'devDependencies'): Promise<string> {
    if (!this.isInstalled) {
      throw new Error('Yunzai 未安装');
    }

    const name = packageName.trim();
    const requestedVersion = version.trim();

    if (!/^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i.test(name)) {
      throw new Error('包名格式不正确');
    }
    if (requestedVersion && !/^[a-z0-9._~+^<>=*| -]+$/i.test(requestedVersion)) {
      throw new Error('版本格式不正确');
    }

    const spec = requestedVersion ? `${name}@${requestedVersion}` : name;

    this.beginTask(`安装 ${spec}`);
    try {
      this.throwIfCancelled();
      logger.info(`[Yunzai] 正在安装 ${spec}...`);
      const isTrss = detectYunzaiVariant(readYunzaiPackage(getYunzaiDir())) === 'trss';
      const devFlag = dependencyType === 'devDependencies' ? '--dev' : '';
      const output = await this.execPackageAdd(getYunzaiDir(), spec, devFlag, isTrss);

      this.throwIfCancelled();
      logger.info(`[Yunzai] ${spec} 安装完成`);

      return output;
    } finally {
      this.endTask();
    }
  }

  private execPackageAdd(cwd: string, spec: string, devFlag: string, isTrss: boolean): Promise<string> {
    const run = (command: string, args: string[]): Promise<string> => new Promise((resolve, reject) => {
        try {
          const cp = execFile(command, args, { cwd, timeout: 1_800_000 }, (err, stdout, stderr) => {
            this.taskProcess = null;
            if (err) {
              const detail = stderr?.trim() ? `${stderr.trim()}\n${err.message}` : err.message;

              reject(new Error(detail));

              return;
            }
            resolve(stdout);
          });

          this.taskProcess = cp;
        } catch (err) {
          this.taskProcess = null;
          reject(err);
        }
      });

    if (!isTrss) {
      return run(process.execPath, [YARN_PATH, 'add', spec, devFlag].filter(Boolean));
    }

    return this.bootstrapManagedPnpm().then(pnpm => run(process.execPath, [pnpm, 'add', spec, devFlag].filter(Boolean)));
  }

  /** 安装 Puppeteer 所需的 Chrome 浏览器 */
  async installBrowser(): Promise<string> {
    if (!this.isInstalled) {
      throw new Error('Yunzai 未安装');
    }

    this.beginTask('安装浏览器');
    try {
      logger.info('[Yunzai] 正在安装 Puppeteer Chrome 浏览器...');
      const command = process.platform === 'win32' ? 'npx.cmd' : 'npx';
      const output = await new Promise<string>((resolve, reject) => {
        try {
          const cp = execFile(command, ['puppeteer', 'browsers', 'install', 'chrome'], { cwd: getYunzaiDir(), timeout: 1_800_000 }, (err, stdout, stderr) => {
            this.taskProcess = null;

            if (err) {
              const hint = (err as any).killed ? ' (超时)' : '';
              const detail = stderr?.trim() ? `${stderr.trim()}\n${err.message}` : err.message;

              reject(new Error(`${detail}${hint}`));

              return;
            }

            resolve(stdout);
          });

          this.taskProcess = cp;
        } catch (err) {
          this.taskProcess = null;
          reject(err);
        }
      });

      this.throwIfCancelled();
      logger.info('[Yunzai] Puppeteer Chrome 浏览器安装完成');

      return output;
    } finally {
      this.endTask();
    }
  }

  /**
   * 安装依赖前临时补齐 package.json 字段，安装后恢复原样。
   * 目的：
   * 1. Yarn 1.x 需要 private: true 才能启用 workspaces
   * 2. 某些 Yunzai 分支未做命名空间隔离，临时补一个私有 scoped name 能降低依赖解析异常
   */
  private patchPackageJsonForInstall(cwd: string): () => void {
    const pkgPath = join(cwd, 'package.json');
    const backupPath = join(cwd, 'package.json.text');

    if (!existsSync(pkgPath)) {
      return () => {};
    }

    let raw = '';
    let pkg: any;

    try {
      raw = readFileSync(pkgPath, 'utf-8');
      pkg = JSON.parse(raw);
    } catch (err: any) {
      logger.warn(`[Yunzai] package.json 解析失败: ${err.message}`);

      return () => {};
    }

    let modified = false;

    if (pkg.private !== true) {
      pkg.private = true;
      modified = true;
      logger.info('[Yunzai] 依赖安装前临时补充 private: true');
    }

    const workspaces = Array.isArray(pkg.workspaces) ? [...pkg.workspaces] : [];

    if (!workspaces.includes('plugins/**')) {
      pkg.workspaces = [...workspaces, 'plugins/**'];
      modified = true;
      logger.info('[Yunzai] 依赖安装前临时补充 workspaces: ["plugins/**"]');
    }

    if (typeof pkg.name !== 'string' || !pkg.name.startsWith('@')) {
      pkg.name = '@alemonjs/yunzai-workspace';
      modified = true;
      logger.info('[Yunzai] 依赖安装前临时补充私有命名空间包名: @alemonjs/yunzai-workspace');
    }

    if (modified) {
      writeFileSync(backupPath, raw, 'utf-8');
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf-8');
    }

    return () => {
      if (!modified) {
        return;
      }
      try {
        if (existsSync(backupPath)) {
          writeFileSync(pkgPath, readFileSync(backupPath, 'utf-8'), 'utf-8');
          rmSync(backupPath, { force: true });
        }
        logger.info('[Yunzai] 依赖安装完成，已恢复 package.json 原始字段');
      } catch (err: any) {
        logger.warn(`[Yunzai] 恢复 package.json 失败: ${err.message}`);
      }
    };
  }

  /**
   * 预检查 package.json 是否存在并可解析。
   * 真正的临时补字段在 npmInstall() 内执行并自动恢复。
   */
  private ensureWorkspaces(): void {
    const pkgPath = `${getYunzaiDir()}/package.json`;

    if (!existsSync(pkgPath)) {
      return;
    }

    try {
      JSON.parse(readFileSync(pkgPath, 'utf-8'));
    } catch (err: any) {
      logger.warn(`[Yunzai] package.json 解析失败: ${err.message}`);
    }
  }
}

export const manager = new YunzaiManager();
