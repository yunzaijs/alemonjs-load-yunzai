/** QQ 的提及 ID 可能与应用 ID 不同。只有 is_you 能指明哪一项是自身。 */
export function extractSelfMentionId(event: any): string | undefined {
  const mentions = event.value?.mentions;

  if (event.Platform !== 'qq-bot' || !Array.isArray(mentions)) {
    return undefined;
  }
  const self = mentions.find(m => m?.is_you === true);
  const id = String(self?.id ?? self?.userId ?? '').trim();

  return id === '' ? undefined : id;
}

/** Bot 监听器先于 dealMsg 收到事件，预填 e.at 时跳过自身和全体，保留原始 at 段。 */
export function extractFirstAtTarget(message: any[], selfId: number, selfMentionId?: string | number): string | number | undefined {
  for (const s of message) {
    if (s.type !== 'at') {
      continue;
    }
    const qq = s.data?.qq ?? s.qq;

    if (qq === null || qq === undefined || qq === 'all' || String(qq) === String(selfId) || qq === selfMentionId) {
      continue;
    }

    return qq;
  }

  return undefined;
}
