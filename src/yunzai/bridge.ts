/**
 * AlemonJS → Yunzai IPC 桥接
 *
 * 1. 捕获 AlemonJS 事件（消息、通知、请求等），提取所有可用字段
 * 2. 区分平台：OneBot 透传 rawEvent，其他平台用通用字段
 * 3. 通过 IPC 发送给 Worker 子进程
 * 4. 异步接收 Worker 回复（支持多次 reply），通过 AlemonJS Format 发送
 * 5. 接收 Worker API 请求，调用 AlemonJS 平台 API 实现双向通信
 */
import {
  EventsEnum,
  Format,
  getConfigValue,
  logger,
  MessageDirect,
  Next,
  ResultCode,
  useMedia,
  sendToChannel,
  sendToUser,
  useClient,
  useGuild,
  useMe,
  useMember,
  useMessage,
  useRequest,
  useUser
} from 'alemonjs';
import { join } from 'node:path';
import { getYunzaiEventConcurrency } from '../path';
import { materialErrorCode, QQMaterialCache } from './qq-material-cache';
import { WorkerEventQueue } from './event-queue';
import { createOneBotClientCompat, normalizeWorkerApiResult, toOneBotApiResponse } from './api-result';
import type { NativeForwardTarget } from './forward';
import {
  canUseGenericOneBotFallback,
  getNativeForwardFallbackRequest,
  getNativeOneBotRequest,
  getNativeQuotedForwardRequests,
  getReplyMessageId,
  isUnsupportedOneBotActionError,
  normalizeOneBotMediaSource,
  sendNativeForward,
  summarizeNativeOneBotRequest
} from './forward';
import { manager } from './manager';
import { extractSelfMentionId } from './mentions';
import { OneBotIngressGuard } from './onebot-ingress';
import { normalizeOneBotMessageId, requireOneBotUserId } from './query-params';
import type { IPCApiRequest, IPCDone, IPCMedia, IPCReply, ReplyContent } from './protocol';
import {
  assertMessageSendSucceeded,
  describeFormatContents,
  describeOneBotError,
  describeReplyContents,
  getPlatformFailureSummary,
  summarizeReplyContents
} from './send-result';

/**
 * 尝试获取 OneBot 平台的原生 API 客户端
 * 仅在 @alemonjs/onebot 已安装且当前事件来自 OneBot 平台时可用
 */
let _oneBotAPI: any = null;

function oneBotTrace(message: string): void {
  if (process.env.YUNZAI_ONEBOT_TRACE === '1') {
    logger.info(`[bridge][onebot-trace] ${message}`);
  }
}

function isOneBotPlatform(platform?: string): boolean {
  return platform === 'onebot';
}

async function loadOneBotClient(): Promise<void> {
  if (_oneBotAPI !== null) {
    return;
  }

  try {
    const { API } = await import('@alemonjs/onebot');

    _oneBotAPI = API;
    logger.info('[bridge] @alemonjs/onebot API 已加载');
  } catch {
    _oneBotAPI = false; // 标记为不可用，避免重复尝试
    logger.debug('[bridge] @alemonjs/onebot 不可用，OneBot 特有 API 将降级处理');
  }
}

/**
 * 通过 OneBot API 客户端执行原生调用
 * 仅 OneBot 平台可用，其他平台返回 null
 */
function getOneBotClient(event: EventsEnum): any {
  if (!isOneBotPlatform(event.Platform)) {
    return null;
  }

  if (!_oneBotAPI || _oneBotAPI === false) {
    return null;
  }

  try {
    const [client] = useClient(event, _oneBotAPI);

    return createOneBotClientCompat(client);
  } catch {
    return null;
  }
}

/**
 * 待回复的消息上下文
 *
 * 滑动窗口模式：每次收到 reply 重置超时计时器
 * 支持 Yunzai 插件多次调用 e.reply() 的场景
 */
const pending = new Map<
  string,
  {
    message: ReturnType<typeof useMessage>[0];
    timer: ReturnType<typeof setTimeout>;
    maxTimer: ReturnType<typeof setTimeout>;
  }
>();

/** 滑动窗口超时：最后一次 reply 后 8s 清理 */
const REPLY_IDLE_TIMEOUT = 8_000;
/** deal() 完成后的延长超时：插件可能通过定时器/上下文继续 reply（如扫码登录） */
const POST_DONE_TIMEOUT = 5 * 60_000;
/** 绝对超时：消息发出后 8 分钟必须清理，防泄漏 */
const REPLY_MAX_TIMEOUT = 8 * 60_000;

let idCounter = 0;
let listenerBound = false;
let doneListenerBound = false;
let exitListenerBound = false;
let queueListenerBound = false;

/**
 * 事件进入 Worker 前的 load 层背压。
 *
 * 默认只允许一个事件在 Worker 内执行。这样即使多个 OneBot 消息同时到达，
 * 也不会并发触发 Yunzai 运行时的共享 Puppeteer 渲染器。
 */
const workerEventQueue = new WorkerEventQueue(getYunzaiEventConcurrency(), () => manager.isReady);
const oneBotIngressGuard = new OneBotIngressGuard();

/** 绑定 Worker 回复监听（仅一次） */
function bindReplyListener(): void {
  if (listenerBound) {
    return;
  }
  listenerBound = true;

  manager.onReply((reply: IPCReply) => {
    logger.info(`[bridge] 收到 reply id=${reply.id} replyId=${reply.replyId} contents=${reply.contents.length}`);
    let ctx = pending.get(reply.id);

    // pending 已被清理但 msgEvents 仍存在 → 重建发送上下文（支持长时间异步插件如扫码登录）
    if (!ctx) {
      const event = msgEvents.get(reply.id);

      if (event) {
        const [message] = useMessage(event);

        ctx = {
          message,
          timer: setTimeout(() => cleanPending(reply.id), POST_DONE_TIMEOUT),
          maxTimer: setTimeout(() => cleanPending(reply.id), REPLY_MAX_TIMEOUT)
        };
        pending.set(reply.id, ctx);
        logger.info(`[bridge] 从 msgEvents 重建 pending id=${reply.id}`);
      } else {
        // pending 和 msgEvents 均已过期 → 降级使用 sendToChannel / sendToUser
        if (reply.channelId || reply.userId) {
          logger.info(`[bridge] pending/msgEvents 均过期，降级直发 id=${reply.id} private=${reply.isPrivate}`);
          const targetChannel = reply.channelId ?? '';
          const targetUser = reply.userId ?? '';
          const sendFn = () => {
            return sendDirectContents(reply.contents, reply.isPrivate ? { isPrivate: true, userId: targetUser } : { isPrivate: false, groupId: targetChannel });
          };

          void sendFn()
            .then(res => sendReplyResult(reply, true, res))
            .catch(() => sendReplyResult(reply, false));
        } else {
          logger.warn(`[bridge] pending/msgEvents 均未找到且无路由信息 id=${reply.id}`);
          manager.sendToWorker({
            type: 'reply_result',
            replyId: reply.replyId,
            ok: false
          });
        }

        return;
      }
    }

    // 重置滑动窗口计时器（支持多次 reply）
    clearTimeout(ctx.timer);
    ctx.timer = setTimeout(() => cleanPending(reply.id), REPLY_IDLE_TIMEOUT);

    // 发送消息并将真实 message_id 回传给 Worker（用于撤回等操作）
    // OneBot 原生合并转发需要由精确关联的事件客户端发出，普通内容仍走 AlemonJS Format。
    void sendReplyWithContext(reply, ctx, msgEvents.get(reply.id));
  });
}

function sendReplyResult(reply: IPCReply, ok: boolean, result?: any): void {
  manager.sendToWorker({
    type: 'reply_result',
    replyId: reply.replyId,
    messageId: ok ? getReplyMessageId(result) : undefined,
    ok
  });
}

function getNativeForwardTarget(event: EventsEnum, reply: IPCReply): NativeForwardTarget {
  const raw = (event as any).value;

  return {
    isPrivate: reply.isPrivate ?? !event.GuildId,
    groupId: raw?.group_id ?? reply.channelId ?? event.GuildId ?? event.ChannelId,
    userId: raw?.user_id ?? reply.userId ?? event.UserId
  };
}

type NativeDispatchResult = { handled: false } | { handled: true; result: any };

/**
 * 原生 OneBot 消息仅能使用精确关联事件的客户端；无上下文时回退到跨平台发送，
 * 绝不借用“最近事件”执行原生动作。
 */
async function trySendNativeOneBot(event: EventsEnum | undefined, contents: ReplyContent[], target: NativeForwardTarget): Promise<NativeDispatchResult> {
  if (!event || !isOneBotPlatform(event.Platform)) {
    return { handled: false };
  }

  const quotedForwardRequests = getNativeQuotedForwardRequests(contents, target);
  const request = getNativeOneBotRequest(contents, target);
  const requests = quotedForwardRequests ?? (request ? [request] : []);

  if (requests.length === 0) {
    return { handled: false };
  }

  await loadOneBotClient();
  const client = getOneBotClient(event);

  if (!client) {
    return { handled: false };
  }

  if (process.env.YUNZAI_ONEBOT_TRACE === '1') {
    try {
      const status = await client.getConnectionStatus();
      const value = Array.isArray(status) ? status.find(item => item?.code === 2000)?.data : status;

      oneBotTrace(
        `connection activeVersion=${String(value?.activeVersion ?? 'unknown')}, requestedVersion=${String(value?.requestedVersion ?? 'unknown')}, state=${String(value?.state ?? 'unknown')}`
      );
    } catch (error: any) {
      oneBotTrace(`connection query failed: ${describeOneBotError(error)}`);
    }
  }

  for (const request of requests) {
    oneBotTrace(`native request ${summarizeNativeOneBotRequest(request)}`);
  }

  let activeRequest = requests[0];

  try {
    let result: any;

    for (const request of requests) {
      activeRequest = request;
      result = await sendNativeForward(client, request);
    }

    oneBotTrace(`native result success type=${Array.isArray(result) ? 'array' : typeof result}`);

    return { handled: true, result };
  } catch (err: any) {
    // 多动作组合已经可能部分成功，绝不能再执行通用重试而造成重复或语义错乱。
    const fallbackIsLossless = requests.length === 1 && canUseGenericOneBotFallback(contents);
    const forwardFallback = requests.length === 1 && activeRequest.action.includes('_forward_msg') ? getNativeForwardFallbackRequest(contents, target) : null;

    // 合并转发明确失败后保留全部内容，改发普通消息。超时、断线等结果未知时不重试。
    if ((isUnsupportedOneBotActionError(err) || err?.oneBotActionRejected === true) && forwardFallback) {
      logger.warn(`[bridge] OneBot 拒绝 ${activeRequest.action}，转用完整展开的原生普通消息: ${describeOneBotError(err)}`);

      try {
        // 告知用户展示方式改变；fallback 仍携带全部文本和图片，不只发送摘要。
        forwardFallback.params.message.unshift({ type: 'text', data: { text: '合并转发发送失败，以下为完整内容：\n' } });
        const result = await sendNativeForward(client, forwardFallback);

        oneBotTrace(`forward fallback success ${summarizeNativeOneBotRequest(forwardFallback)}`);

        return { handled: true, result };
      } catch (fallbackError: any) {
        logger.error(`[bridge] OneBot 转发展开消息发送失败: ${summarizeNativeOneBotRequest(forwardFallback)}; ${describeOneBotError(fallbackError)}`);
        throw fallbackError;
      }
    }

    if (isUnsupportedOneBotActionError(err)) {
      if (fallbackIsLossless) {
        logger.warn(`[bridge] OneBot 不支持 ${activeRequest.action}，转用等价通用发送: ${err?.message ?? String(err)}`);

        return { handled: false };
      }

      logger.error(`[bridge] OneBot 不支持 ${activeRequest.action}，通用接口无法保留段语义，未降级: ${describeOneBotError(err)}`);

      throw err;
    }

    // OneBot 已明确返回失败时，该动作不会产生消息；可用通用路径发送同一内容。
    // 超时、连接中断等“结果未知”错误仍不兜底，避免重复消息。
    if (err?.oneBotActionRejected === true) {
      if (fallbackIsLossless) {
        logger.warn(`[bridge] OneBot 原生动作被拒绝，转用等价通用发送: ${summarizeNativeOneBotRequest(activeRequest)}; ${describeOneBotError(err)}`);

        return { handled: false };
      }

      logger.error(
        `[bridge] OneBot 原生动作被拒绝，通用接口无法保留段语义，未降级: ${summarizeNativeOneBotRequest(activeRequest)}; ${describeOneBotError(err)}`
      );

      throw err;
    }

    // 超时、连接中断等情况下无法确认服务端是否已发送，不能再降级以免重复消息。
    logger.error(`[bridge] OneBot 原生消息发送结果不确定，未降级: ${summarizeNativeOneBotRequest(activeRequest)}; ${describeOneBotError(err)}`);
    throw err;
  }
}

async function sendDirectContents(contents: ReplyContent[], target: NativeForwardTarget, event?: EventsEnum): Promise<any> {
  const native = await trySendNativeOneBot(event, contents, target);

  if (native.handled) {
    return native.result;
  }

  return await sendGenericContents(contents, event, format => {
    if (event?.Platform === 'qq-bot' && event.BotId) {
      return MessageDirect.create().sendToTarget({
        target: {
          scope: target.isPrivate ? 'c2c' : 'group',
          targetId: String(target.isPrivate ? target.userId : target.groupId),
          BotId: event.BotId
        },
        format
      });
    }

    return target.isPrivate ? sendToUser(String(target.userId), format.value) : sendToChannel(String(target.groupId), format.value);
  });
}

async function sendReplyWithContext(reply: IPCReply, ctx: { message: ReturnType<typeof useMessage>[0] }, event?: EventsEnum): Promise<void> {
  try {
    if (event && isOneBotPlatform(event.Platform)) {
      oneBotTrace(`worker reply id=${reply.id}, ${describeReplyContents(reply.contents)}`);
    }

    const native = await trySendNativeOneBot(
      event,
      reply.contents,
      event
        ? getNativeForwardTarget(event, reply)
        : {
            isPrivate: reply.isPrivate ?? true,
            groupId: reply.channelId,
            userId: reply.userId
          }
    );

    if (native.handled) {
      sendReplyResult(reply, true, native.result);

      return;
    }

    const result = await sendGenericContents(reply.contents, event, async format => {
      if (event && isOneBotPlatform(event.Platform)) {
        oneBotTrace(`generic format ${describeFormatContents(format.value)}`);
      }

      return await ctx.message.send({ format });
    });

    if (event && isOneBotPlatform(event.Platform)) {
      oneBotTrace(`generic result success ${getPlatformFailureSummary(result) ?? 'ok'}`);
    }

    sendReplyResult(reply, true, result);
  } catch (err: any) {
    if (event && isOneBotPlatform(event.Platform)) {
      oneBotTrace(`send failed ${describeOneBotError(err)}`);
    }

    logger.error(`[bridge] 回复发送失败 id=${reply.id} ${summarizeReplyContents(reply.contents)}: ${describeOneBotError(err)}`);
    sendReplyResult(reply, false);
  }
}

/** 清理 pending 条目及其所有定时器 */
function cleanPending(id: string): void {
  const ctx = pending.get(id);

  if (!ctx) {
    return;
  }
  clearTimeout(ctx.timer);
  clearTimeout(ctx.maxTimer);
  pending.delete(id);
}

/** 清理 msgEvents 条目 */
function cleanMsgEvent(id: string): void {
  msgEvents.delete(id);
}

/** 绑定 Worker done 监听（仅一次） */
function bindDoneListener(): void {
  if (doneListenerBound) {
    return;
  }
  doneListenerBound = true;

  manager.onDone((done: IPCDone) => {
    workerEventQueue.complete(done.id);
    const ctx = pending.get(done.id);

    if (!ctx) {
      return;
    }

    if (!done.replied) {
      // accept 可以安排异步查询后直接返回，不回复并不代表事件上下文已无用。
      // 发送句柄立即释放，精确 msgId 对应的事件仍由原有 8 分钟上限清理。
      cleanPending(done.id);
    } else {
      // 有 reply 的情况：deal() 已返回但插件可能通过定时器继续 reply
      // （如扫码登录：deal()返回 → 等用户扫码 → 20s后继续 reply）
      // 将 idle 超时从 8s 延长到 60s，给异步插件足够时间
      clearTimeout(ctx.timer);
      ctx.timer = setTimeout(() => cleanPending(done.id), POST_DONE_TIMEOUT);
    }
  });
}

/** 绑定 Worker 退出监听 — 批量清理所有 pending 和 msgEvents，防泄漏（仅一次） */
function bindExitListener(): void {
  if (exitListenerBound) {
    return;
  }
  exitListenerBound = true;

  manager.onWorkerExit(() => {
    // 已开始的事件不能安全重放，避免对签到、管理等业务产生重复副作用；
    // 尚未发送到 Worker 的事件保留，待下一次 ready 后继续调度。
    workerEventQueue.abortActive();
    // Worker 崩溃/退出 → 所有未完成的 pending 不可能再收到 reply/done
    for (const id of pending.keys()) {
      cleanPending(id);
    }
    // 同时清理所有 msgEvents
    msgEvents.clear();
    logger.debug('[bridge] Worker 退出，已清理 pending 和 msgEvents');
  });
}

/** 绑定 Worker 就绪回调，使重启期间积压的事件继续由 load 层调度。 */
function bindQueueListener(): void {
  if (queueListenerBound) {
    return;
  }
  queueListenerBound = true;
  manager.onReady(() => workerEventQueue.resume());
}

// ━━━━━━━━━━━ ReplyContent → Format 转换 ━━━━━━━━━━━

type ButtonSpec = {
  title: string;
  data: string;
  options?: Record<string, any>;
};

function normalizeButtonSpecs(value: any): ButtonSpec[][] {
  const source = Array.isArray(value) ? value : [value];
  const rows = source.length > 0 && source.every(item => Array.isArray(item)) ? source : [source];

  return rows.map(row => {
    return row
      .flatMap((item: any) => {
        if (item && typeof item === 'object' && Array.isArray(item.buttons)) {
          return item.buttons;
        }

        return [item];
      })
      .map((item: any) => {
        if (!item || typeof item !== 'object') {
          return { title: String(item ?? ''), data: String(item ?? '') };
        }

        const title = String(item.title ?? item.label ?? item.text ?? item.render_data?.label ?? item.value ?? '按钮');
        const callback = item.callback ?? item.action?.callback;
        const link = item.link ?? item.action?.link;
        const actionData = link ?? callback ?? item.data ?? item.action?.data ?? item.options?.data ?? title;
        const actionType = item.type ?? item.action?.type ?? (link !== undefined ? 1 : callback !== undefined ? 0 : undefined);
        const type = actionType === 1 || actionType === 'link' ? 'link' : actionType === 0 || actionType === 'call' ? 'call' : 'command';
        const options = {
          ...(item.options ?? {}),
          ...(item.render_data?.style !== undefined ? { style: item.render_data.style } : {}),
          ...(item.action?.enter !== undefined ? { autoEnter: item.action.enter } : {}),
          ...(item.action?.reply !== undefined ? { reply: item.action.reply } : {}),
          type
        };

        const data = typeof actionData === 'string' ? actionData : JSON.stringify(actionData);

        // 仅规范填入输入框的命令，保留回调令牌和链接。
        return { title, data: type === 'command' && data ? '/' + data.replace(/^[!！#＃+*／/]+/, '') : data, options };
      });
  });
}

function appendButtonToFormat(format: InstanceType<typeof Format>, value: any, platform?: string): void {
  const rows = normalizeButtonSpecs(value);

  if (platform !== 'qq-bot') {
    const text = rows
      .map(row => row.map(button => `[${button.title}]`).join(' '))
      .filter(Boolean)
      .join('\n');

    if (text) {
      format.addText(text);
    }

    return;
  }

  const group = Format.createButtonGroup();

  for (const row of rows) {
    group.addRow();
    for (const button of row) {
      group.addButton(button.title, button.data, button.options);
    }
  }

  if (group.value.value.length > 0) {
    format.addButtonGroup(group);
  }
}

function appendContentsToFormat(format: InstanceType<typeof Format>, contents: ReplyContent[], platform?: string): void {
  // QQ OpenAPI 将携带键盘的消息按 Markdown（msg_type: 2）发送。若正文仍以
  // Text 写入，SDK 会得到 `msg_type: 2 + keyboard` 但没有 `markdown.content`，
  // 随即被平台以 40034011（无效 markdown content）拒绝。普通文本本身是合法
  // Markdown，因此在同一条回复包含按钮时改写为 MarkdownOriginal。
  const textAsMarkdown = platform === 'qq-bot' && contents.some(content => content.type === 'button');

  // 拆出图片后可能只剩键盘，QQ 仍要求非空的 Markdown 正文。
  if (textAsMarkdown && !contents.some(content => (content.type === 'text' || content.type === 'markdown') && content.data.trim())) {
    format.addMarkdownOriginal('请选择操作');
  }

  for (const c of contents) {
    switch (c.type) {
      case 'text':
        if (textAsMarkdown) {
          format.addMarkdownOriginal(c.data);
        } else {
          format.addText(c.data);
        }
        break;
      case 'image':
        format.addImage(normalizeOneBotMediaSource(c.data));
        break;
      case 'at':
        format.addMention(c.data);
        break;
      case 'face':
        format.addText(`[表情${c.data}]`);
        break;
      case 'record':
        format.addAudio(normalizeOneBotMediaSource(c.data));
        break;
      case 'video':
        format.addVideo(normalizeOneBotMediaSource(c.data));
        break;
      case 'forward':
        // 非 OneBot、原生 API 不可用或混合消息时，使用 Worker 提供的完整展平内容。
        if (c.fallback?.length) {
          appendContentsToFormat(format, c.fallback, platform);
        } else {
          format.addText(c.data || '[转发消息]');
        }
        break;
      case 'button':
        appendButtonToFormat(format, c.buttonData, platform);
        break;
      case 'markdown':
        if (platform === 'qq-bot') {
          format.addMarkdownOriginal(c.data);
        } else {
          format.addText(c.data);
        }
        break;
      case 'quote':
        // 引用是消息级元数据；非 OneBot fallback 保留正文但不伪造引用。
        break;
      case 'raw':
        // 该类型没有跨平台等价表示；OneBot 有上下文时会在原生路径发送。
        // 无原生上下文时仅提供可读提示，绝不伪造为另一个 OneBot 段。
        format.addText(c.data || `[OneBot 原生消息:${c.nativeType ?? 'unknown'}]`);
        break;
      default:
        format.addText(c.data);
    }
  }
}

/** 将 Worker 的 ReplyContent[] 转为 AlemonJS Format */
function contentsToFormat(contents: ReplyContent[], platform?: string): InstanceType<typeof Format> {
  const format = Format.create();

  appendContentsToFormat(format, contents, platform);

  return format;
}

const qqMaterials = new QQMaterialCache(join(process.cwd(), 'data', 'load-yunzai', 'qq-materials'), message => logger.warn(`[bridge] ${message}`));

async function sendGenericContents(
  contents: ReplyContent[],
  event: EventsEnum | undefined,
  send: (format: InstanceType<typeof Format>) => Promise<any>
): Promise<any> {
  if (event?.Platform !== 'qq-bot' || !event.BotId) {
    return await sendLegacyContents(contents, event?.Platform, send);
  }
  const flatten = (items: ReplyContent[]): ReplyContent[] => {
    return items.flatMap(item => (item.type === 'forward' && item.fallback?.length ? flatten(item.fallback) : [item]));
  };
  const flat = flatten(contents);
  const images = flat.filter(item => item.type === 'image');

  // Audio/video still require the rich-media path; mixing them into Markdown loses semantics.
  if (!images.length || flat.some(item => item.type === 'record' || item.type === 'video')) {
    return await sendLegacyContents(contents, event.Platform, send);
  }
  const config = getConfigValue() ?? {};
  const qqConfig = { ...config['qq-bot'], ...config['@alemonjs/qq-bot'] };

  if (qqConfig.markdownToText === true) {
    return await sendLegacyContents(contents, event.Platform, send);
  }
  const [media] = useMedia(event);

  return await qqMaterials.run(
    event.BotId,
    async session => {
      for (let attempt = 0; attempt < 2; attempt++) {
        let prepared: Awaited<ReturnType<typeof session.prepare>>;

        try {
          prepared = await session.prepare(images.map(image => image.data));
        } catch (error) {
          logger.warn(`[bridge] QQ Markdown 素材准备失败，改用独立图片发送 (code=${materialErrorCode(error) ?? 'unavailable'})`);

          return await sendLegacyContents(contents, event.Platform, send);
        }
        let index = 0;
        const converted: ReplyContent[] = flat.map(item => {
          if (item.type === 'image') {
            return { type: 'markdown', data: `![图片 #0 #0](${prepared.references[index++]})` };
          }
          if (item.type === 'text') {
            return { ...item, type: 'markdown' };
          }

          return item;
        });
        const result = await send(contentsToFormat(converted, event.Platform));
        const code = materialErrorCode(result);

        if (attempt === 0 && code !== undefined && [40035008, 40035009, 40035010].includes(code)) {
          await session.invalidate(prepared.entries);
          continue;
        }
        assertMessageSendSucceeded(result);
        if (!(Array.isArray(result) ? result : [result]).some(item => item?.code === ResultCode.Ok)) {
          throw new Error('QQ Markdown message did not return a success receipt');
        }
        await session.success(prepared.entries);

        return result;
      }
    },
    media
  );
}

/**
 * QQ 富媒体分支会将 Markdown 和按钮降为文本。图片逐张发送后，再发送完整正文，
 * 保留 Markdown 中的 URL 图片和键盘；其他平台仍使用原来的混合消息。
 */
async function sendLegacyContents(
  contents: ReplyContent[],
  platform: string | undefined,
  send: (format: InstanceType<typeof Format>) => Promise<any>
): Promise<any> {
  let batches = [contents];

  if (platform === 'qq-bot') {
    const flatten = (items: ReplyContent[]): ReplyContent[] => {
      return items.flatMap(item => (item.type === 'forward' && item.fallback?.length ? flatten(item.fallback) : [item]));
    };
    const flattened = flatten(contents);
    const images = flattened.filter(item => item.type === 'image');

    if (images.length > 0) {
      const body = flattened.filter(item => item.type !== 'image');

      batches = images.map(image => [image]);
      // 引用本身不会生成 Format 内容，避免拆分出一条空消息。
      if (body.some(item => item.type !== 'quote')) {
        batches.push(body);
      }
    }
  }

  let result: any;

  for (const batch of batches) {
    result = await send(contentsToFormat(batch, platform));
    // 部分发送失败时回传失败，不重发已经成功的图片或降级按钮。
    assertMessageSendSucceeded(result);
  }

  // 一次 reply 仍只有一份回执，返回最后一条发送结果。
  return result;
}

// ━━━━━━━━━━━ 平台事件存储 & API 请求处理 ━━━━━━━━━━━

/**
 * 按消息 ID 精确关联的事件引用（处理中的消息）
 * Worker 发起 API 请求时携带 msgId，优先从此 Map 查找
 */
const msgEvents = new Map<string, EventsEnum>();

let apiListenerBound = false;

/** 绑定 Worker API 请求监听（仅一次） */
export function bindApiRequestListener(): void {
  if (apiListenerBound) {
    return;
  }
  apiListenerBound = true;

  // 预加载 OneBot 客户端（非阻塞）
  void loadOneBotClient();

  manager.onApiRequest((req: IPCApiRequest) => {
    void handleApiRequest(req, req.msgId);
  });
}

/**
 * 处理来自 Worker 的 API 请求
 *
 * 利用 AlemonJS 标准 hooks 实现跨平台兼容：
 * - OneBot 平台：通过 AlemonJS → OneBot 适配器 → icqq 完整 API
 * - 其他平台：通过 AlemonJS 标准化接口降级适配
 */
async function handleApiRequest(req: IPCApiRequest, msgId?: string): Promise<void> {
  const { reqId, action, params } = req;

  if (action === 'restartYunzai' && !req.rawOneBot) {
    let accepted = false;

    try {
      await manager.restart(async () => {
        await manager.sendConfirmed({ type: 'api_response', reqId, ok: true, data: { scheduled: true } });
        accepted = true;
      });
    } catch (err: any) {
      const error = err?.message ?? String(err);

      logger.error(`[bridge] Yunzai 重启失败: ${error}`);
      // 接收成功只表示已取得重启锁；新 Worker 启动失败由宿主记录，
      // 不把旧请求的响应误发到新 Worker。
      if (!accepted) {
        manager.sendToWorker({ type: 'api_response', reqId, ok: false, error });
      }
    }

    return;
  }

  try {
    const result = await dispatchApi(action, params, msgId, req.rawOneBot === true);
    const failure = getPlatformFailureSummary(result);

    if (failure) {
      // 保持原 API 返回契约，让旧插件自行决定如何降级；仅补足动作名，
      // 以便区分图片发送和成员/群信息等并行请求的失败。
      logger.warn(`[bridge] Worker API 返回失败 action=${action} msgId=${msgId ?? '-'}: ${failure}`);
    }

    manager.sendToWorker({ type: 'api_response', reqId, ok: true, data: normalizeWorkerApiResult(result) });
  } catch (err: any) {
    logger.warn(`[bridge] Worker API 调用异常 action=${action} msgId=${msgId ?? '-'}: ${err?.message ?? String(err)}`);
    manager.sendToWorker({ type: 'api_response', reqId, ok: false, error: err?.message ?? 'Unknown error' });
  }
}

/**
 * API 分发器 — 将 Yunzai/icqq 风格的 API 调用映射到 AlemonJS 标准 hooks
 *
 * 普通消息可跨平台直发；管理与 OneBot 原生动作必须拥有精确 msgId 上下文。
 */
async function dispatchApi(action: string, params: Record<string, any>, msgId?: string, rawOneBot = false): Promise<any> {
  const getEvent = (_platform?: string) => getEventForApi(msgId);

  if (rawOneBot) {
    const event = getEvent(params.platform);

    if (!event) {
      throw new Error(`无可用事件上下文: ${action}`);
    }
    const client = getOneBotClient(event);

    if (!client) {
      throw new Error(`${action} 仅 OneBot v11 平台可用`);
    }

    const { platform: _platform, ...apiParams } = params;

    return toOneBotApiResponse(await client.send({ action, params: apiParams }));
  }

  switch (action) {
    // ─── 消息发送（不需要事件上下文） ───

    case 'sendGroupMsg': {
      return await sendDirectContents(params.contents ?? [], { isPrivate: false, groupId: params.group_id }, getEvent());
    }

    case 'sendPrivateMsg': {
      return await sendDirectContents(params.contents ?? [], { isPrivate: true, userId: params.user_id }, getEvent());
    }

    // ─── 消息操作（需要事件上下文） ───

    case 'deleteMsg': {
      const event = getEvent();

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const [message] = useMessage(event);

      return await message.delete({ messageId: String(params.message_id) });
    }

    // ─── 群成员操作 ───

    case 'getGroupMemberList': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const [member] = useMember(event);

      return await member.list({ guildId: String(params.group_id) });
    }

    case 'getGroupMemberInfo': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const userId = isOneBotPlatform(event.Platform) ? requireOneBotUserId(params.user_id) : params.user_id;
      const [member] = useMember(event);

      return await member.info({ userId: String(userId), guildId: String(params.group_id) });
    }

    case 'setGroupKick': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const [member] = useMember(event);

      return await member.kick({ userId: String(params.user_id), guildId: String(params.group_id) });
    }

    case 'setGroupBan': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const [member] = useMember(event);

      return await member.mute({ userId: String(params.user_id), guildId: String(params.group_id), duration: params.duration ?? 0 });
    }

    case 'setGroupCard': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const [member] = useMember(event);

      return await member.card({ userId: String(params.user_id), guildId: String(params.group_id), card: params.card ?? '' });
    }

    case 'setGroupAdmin': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const [member] = useMember(event);

      return await member.admin({ userId: String(params.user_id), guildId: String(params.group_id), enable: params.enable ?? true });
    }

    case 'setGroupSpecialTitle': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const [member] = useMember(event);

      return await member.title({ userId: String(params.user_id), guildId: String(params.group_id), title: params.special_title ?? '' });
    }

    // ─── 群操作 ───

    case 'getGroupInfo': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const [guild] = useGuild(event);

      return await guild.info({ guildId: String(params.group_id) });
    }

    case 'getGroupList': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const [guild] = useGuild(event);

      return await guild.list();
    }

    case 'setGroupLeave': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const [guild] = useGuild(event);

      return await guild.leave({ guildId: String(params.group_id) });
    }

    case 'setGroupName': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const [guild] = useGuild(event);

      return await guild.update({ guildId: String(params.group_id), name: params.group_name ?? '' });
    }

    case 'setGroupWholeBan': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const [guild] = useGuild(event);

      return await guild.mute({ guildId: String(params.group_id), enable: params.enable ?? true });
    }

    // ─── Bot 信息 ───

    case 'getLoginInfo': {
      const [me] = useMe();

      return await me.info();
    }

    case 'getFriendList': {
      const [me] = useMe();

      return await me.friends();
    }

    case 'getStrangerInfo': {
      const [user] = useUser();

      return await user.info({ userId: String(params.user_id) });
    }

    // ─── 请求处理（好友申请 / 入群请求） ───

    case 'setFriendAddRequest': {
      const [request] = useRequest();

      return await request.friend({
        flag: String(params.flag),
        approve: params.approve ?? true,
        remark: params.remark ?? ''
      });
    }

    case 'setGroupAddRequest': {
      const [request] = useRequest();

      return await request.guild({
        flag: String(params.flag),
        subType: params.type ?? 'add',
        approve: params.approve ?? true,
        reason: params.reason ?? ''
      });
    }

    // ─── OneBot 特有 API（需要原生 WebSocket 客户端） ───

    case 'sendLike': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const client = getOneBotClient(event);

      if (!client) {
        throw new Error('sendLike 仅 OneBot 平台可用');
      }

      return await client.sendLike({ user_id: Number(params.user_id), times: params.times ?? 10 });
    }

    case 'pokeMember': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const client = getOneBotClient(event);

      if (!client) {
        throw new Error('pokeMember 仅 OneBot 平台可用');
      }

      return await client.send({
        action: 'group_poke',
        params: { group_id: Number(params.group_id), user_id: Number(params.user_id) }
      });
    }

    case 'pokeFriend': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const client = getOneBotClient(event);

      if (!client) {
        throw new Error('pokeFriend 仅 OneBot 平台可用');
      }

      return await client.send({
        action: 'friend_poke',
        params: { user_id: Number(params.user_id) }
      });
    }

    case 'getCookies': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const client = getOneBotClient(event);

      if (!client) {
        throw new Error('getCookies 仅 OneBot 平台可用');
      }

      return await client.send({ action: 'get_cookies', params: { domain: params.domain ?? '' } });
    }

    case 'getCsrfToken': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const client = getOneBotClient(event);

      if (!client) {
        throw new Error('getCsrfToken 仅 OneBot 平台可用');
      }

      return await client.send({ action: 'get_csrf_token', params: {} });
    }

    case 'getMsg': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const client = getOneBotClient(event);

      if (!client) {
        throw new Error('getMsg 仅 OneBot 平台可用');
      }

      return await client.send({ action: 'get_msg', params: { message_id: normalizeOneBotMessageId(params.message_id) } });
    }

    case 'getForwardMsg': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const client = getOneBotClient(event);

      if (!client) {
        throw new Error('getForwardMsg 仅 OneBot 平台可用');
      }

      return await client.getForwardMsg({ id: String(params.id) });
    }

    case 'getChatHistory': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const client = getOneBotClient(event);

      if (!client) {
        return { messages: [] }; // 非 OneBot 平台降级为空
      }

      // Napcat / go-cqhttp 扩展 API: get_group_msg_history / get_friend_msg_history
      if (params.group_id) {
        return await client.send({
          action: 'get_group_msg_history',
          params: {
            group_id: Number(params.group_id),
            ...(params.message_seq === undefined ? {} : { message_seq: normalizeOneBotMessageId(params.message_seq) }),
            count: params.count ?? 1
          }
        });
      }

      return await client.send({
        action: 'get_friend_msg_history',
        params: {
          user_id: requireOneBotUserId(params.user_id),
          ...(params.message_seq === undefined ? {} : { message_seq: normalizeOneBotMessageId(params.message_seq) }),
          count: params.count ?? 1
        }
      });
    }

    case 'getGroupFileUrl': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const client = getOneBotClient(event);

      if (!client) {
        return { url: '' };
      }

      return await client.send({
        action: 'get_group_file_url',
        params: { group_id: Number(params.group_id), file_id: String(params.file_id) }
      });
    }

    case 'getPrivateFileUrl': {
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error('无可用事件上下文');
      }
      const client = getOneBotClient(event);

      if (!client) {
        return { url: '' };
      }

      return await client.send({
        action: 'get_private_file_url',
        params: { user_id: Number(params.user_id), file_id: String(params.file_id) }
      });
    }

    default: {
      // ── 通用 OneBot API 透传 ──
      // 所有未显式处理的 API 直接转发给 OneBot 客户端
      // 覆盖 set_group_essence_msg / ocr_image / upload_group_file 等全部扩展 API
      const event = getEvent(params.platform);

      if (!event) {
        throw new Error(`无可用事件上下文: ${action}`);
      }
      const client = getOneBotClient(event);

      if (!client) {
        throw new Error(`${action} 仅 OneBot 平台可用`);
      }

      // 移除内部使用的 platform 字段，避免传给 OneBot
      const { platform: _p, ...apiParams } = params;

      return await client.send({ action, params: apiParams });
    }
  }
}

/** 仅返回 IPC msgId 精确关联的事件，禁止后台任务借用最近事件。 */
function getEventForApi(msgId?: string): EventsEnum | undefined {
  return msgId ? msgEvents.get(msgId) : undefined;
}

/** 从 AlemonJS 事件中提取跨平台媒体附件 */
function extractMedia(event: any): IPCMedia[] {
  const items: IPCMedia[] = [];

  if (!Array.isArray(event.MessageMedia)) {
    return items;
  }
  for (const m of event.MessageMedia) {
    items.push({
      type: m.Type === 'sticker' || m.Type === 'animation' ? 'sticker' : (m.Type ?? 'file'),
      url: m.Url ?? undefined,
      fileId: m.FileId ?? undefined,
      fileName: m.FileName ?? undefined
    });
  }

  return items;
}

/**
 * 安全提取原始 OneBot 事件
 * 仅当 value 包含 post_type 字段时才认定为 OneBot 事件
 */
function extractRawEvent(event: any, rawE: any): any {
  if (!isOneBotPlatform(event?.Platform ?? rawE?.Platform)) {
    return undefined;
  }

  try {
    const v = event.value ?? rawE?.value;

    if (v && typeof v === 'object' && v.post_type) {
      return JSON.parse(JSON.stringify(v));
    }
  } catch {
    // 序列化失败 → 降级为无 rawEvent
  }

  return undefined;
}

/**
 * 从 AlemonJS 事件中提取 @提及的用户列表
 * 用于跨平台（无 rawEvent）时在 Worker 侧构建 at 消息段
 */
function extractAtUsers(event: any): { userId: string; userName?: string }[] {
  const users: { userId: string; userName?: string }[] = [];
  const seen = new Set<string>();

  const push = (id: any, name: any): void => {
    if (id === null || id === undefined) { return; }

    const userId = String(id).trim();

    if (!userId || seen.has(userId)) { return; }

    seen.add(userId);
    users.push({ userId, userName: name === null || name === undefined ? '' : String(name) });
  };

  try {
    const v = event.value;

    if (v && Array.isArray(v.message)) {
      for (const seg of v.message) {
        if (seg?.type !== 'at') { continue; }

        push(seg.data?.qq ?? seg.qq, seg.data?.text ?? seg.text);
      }
    }

    if (Array.isArray(event.MessageMentions)) {
      for (const m of event.MessageMentions) {
        push(m?.UserId ?? m?.userId ?? m?.id, m?.UserName ?? m?.userName ?? m?.username);
      }
    }

    if (v && Array.isArray(v.mentions)) {
      for (const m of v.mentions) {
        push(m?.id ?? m?.userId, m?.username ?? m?.userName);
      }
    }
  } catch {
    // 提取失败时静默忽略
  }

  return users;
}

function toFlag(v: any): boolean {
  return v === true || v === 1 || v === '1' || v === 'true';
}

function extractAtMeFlag(event: any): boolean {
  if (!event) { return false; }

  const direct = event.IsAtMe ?? event.isAtMe ?? event.AtMe ?? event.atMe;

  if (direct !== null && direct !== undefined && direct !== '') { return toFlag(direct); }

  const v = event.value;

  if (v) {
    if (v.IsAtMe !== undefined) { return toFlag(v.IsAtMe); }

    if (Array.isArray(v.mentions)) {
      for (const m of v.mentions) {
        if (m && (m.bot === true || m.is_you === true)) { return true; }
      }
    }
  }

  return false;
}

/** 将事件送入 Worker；仅由 load 层队列在获得槽位后调用。 */
function dispatchEventToWorker(id: string, e: EventsEnum): void {
  // 按 msgId 精确存储事件引用（解决同平台并发消息上下文错乱）
  msgEvents.set(id, e);
  // msgEvents 独立于 pending 生命周期，用 REPLY_MAX_TIMEOUT 确保不泄漏
  setTimeout(() => cleanMsgEvent(id), REPLY_MAX_TIMEOUT);

  // 为所有事件设置回复上下文
  // useMessage 内部仅检查 event 是对象，平台适配器决定能否实际发送
  const [message] = useMessage(e);

  pending.set(id, {
    message,
    timer: setTimeout(() => cleanPending(id), REPLY_IDLE_TIMEOUT),
    maxTimer: setTimeout(() => cleanPending(id), REPLY_MAX_TIMEOUT)
  });

  // 转发给 Worker — 提取所有 AlemonJS 标准字段
  const atUsers = extractAtUsers(e);
  const rawEvent = extractRawEvent(e, e);
  const interactionId = e.InteractionId ?? e.interactionId ?? '';
  const interactionData = e.InteractionData ?? e.interactionData;
  const interactionTarget = e.Target ?? e.InteractionTarget ?? e.interactionTarget;

  manager.send({
    type: 'event',
    id,
    data: {
      eventName: e.name ?? '',
      platform: e.Platform ?? '',
      botId: e.BotId ?? '',
      messageText: e.MessageText ?? '',
      messageId: e.MessageId ?? '',
      media: extractMedia(e),
      userId: e.UserId ?? '',
      userName: e.UserName ?? '',
      userAvatar: e.UserAvatar ?? '',
      spaceId: e.GuildId ?? e.ChannelId ?? '',
      isPrivate: !e.GuildId,
      isMaster: e.IsMaster ?? false,
      IsMaster: e.IsMaster ?? false,
      atUsers,
      selfMentionId: extractSelfMentionId(e),
      isAtMe: extractAtMeFlag(e),
      interactionId: interactionId ? String(interactionId) : undefined,
      interactionData,
      interactionTarget,
      rawEvent
    }
  });
}

export default (e: EventsEnum, next: Next) => {
  if ((e.name === 'message.create' || e.name === 'private.message.create') && !/^\/\S/.test(e.MessageText ?? '')) {
    next();

    return;
  }

  if (!manager.isReady) {
    next();

    return;
  }

  const eventName: string = e.name ?? '';

  if (!eventName) {
    next();

    return;
  }

  // 与 qq-bot 的 `author.bot` 过滤对齐：拦住 OneBot 网关回推的机器人
  // 自身消息，并将短时间内重复投递的同一消息合并。只影响重复/回声事件，
  // 不会丢弃普通消息、notice 或 request，因此事件型插件仍能完整工作。
  if (!oneBotIngressGuard.accept(e.Platform, e.value)) {
    logger.debug(`[bridge] 忽略 OneBot 回声或重复消息 id=${e.MessageId ?? ''}`);

    return;
  }

  bindReplyListener();
  bindDoneListener();
  bindApiRequestListener();
  bindExitListener();
  bindQueueListener();

  const id = `msg_${++idCounter}_${Date.now()}`;

  workerEventQueue.setConcurrency(getYunzaiEventConcurrency());
  workerEventQueue.enqueue(id, () => dispatchEventToWorker(id, e));
};
