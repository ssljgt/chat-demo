import type { AssistantMessage, Message, UserMessage } from './types.js'

export const getReplyText = (reply: AssistantMessage): string =>
  reply.blocks.map(block => block.type === 'text' ? block.text : '').join('')

const isUsableReply = (message: Message): message is AssistantMessage =>
  message.role === 'assistant' &&
  (message.status === 'done' || message.status === 'stopped') &&
  message.stopReason !== 'refusal' &&
  !message.blocks.some(block => block.type === 'text' && block.isTemplate) &&
  getReplyText(message) !== ''

export const getContextRounds = (history: Message[]): [UserMessage, AssistantMessage][] => {
  const rounds: [UserMessage, AssistantMessage][] = []
  for (let i = 0; i + 1 < history.length; i++) {
    const [user, reply] = [history[i], history[i + 1]]
    if (user.role === 'user' && isUsableReply(reply)) {
      rounds.push([user, reply])
      i++
    }
  }
  return rounds
}

export function pathKey(messages: Message[]): string {
  const value = messages.map(message => message.id).join('\u001f')
  let hash = 2166136261
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `${messages.length}:${(hash >>> 0).toString(16)}`
}

export function findCoveredEnd(messages: Message[], targetKey: string): number {
  let hash = 2166136261
  for (let index = 0; index < messages.length; index++) {
    if (index > 0) {
      hash ^= 0x001f
      hash = Math.imul(hash, 16777619)
    }

    const id = messages[index].id
    for (let i = 0; i < id.length; i++) {
      hash ^= id.charCodeAt(i)
      hash = Math.imul(hash, 16777619)
    }

    const end = index + 1
    if (end % 2 === 0 && `${end}:${(hash >>> 0).toString(16)}` === targetKey) {
      return end
    }
  }
  return 0
}

export function isSummaryHistorySupported(messages: Message[]): boolean {
  if (messages.some(message =>
    message.role === 'user'
      ? (message.files ?? []).length > 0
      : message.blocks.some(block => block.type !== 'text' && block.type !== 'thinking')
  )) return false

  const rounds = getContextRounds(messages)
  if (rounds.flat().length !== messages.length) return false
  if (rounds.some(([user]) => !user.content && (user.files ?? []).length === 0)) return false
  return true
}

export function splitSummaryHistory(
  history: Message[],
  recentLimit: number,
): { older: Message[]; recent: Message[] } | null {
  if (history.length <= recentLimit) return null

  let cutoff = history.length - recentLimit

  // 不在 user/assistant 一轮的中间切断历史
  if (history[cutoff - 1]?.role === 'user') cutoff--

  if (cutoff <= 0) return null

  return {
    older: history.slice(0, cutoff),
    recent: history.slice(cutoff),
  }
}

export function shouldGenerateSummary(
  olderCount: number,
  pendingCount: number,
  hasValidExisting: boolean,
  updateThreshold: number,
): boolean {
  return hasValidExisting
    ? pendingCount >= updateThreshold
    : olderCount >= updateThreshold
}
