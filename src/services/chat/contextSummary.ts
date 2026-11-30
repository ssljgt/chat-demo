import {
  generateConversationSummary,
  loadConversationSummary,
  saveConversationSummary,
} from '../supabase/summaries.js'
import { loadCloudMessageSequences } from '../supabase/sync.js'
import {
  findCoveredEnd,
  getContextRounds,
  isSummaryHistorySupported,
  pathKey,
} from './contextLogic.js'
import type { Message } from './types.js'

const RECENT_MESSAGE_LIMIT = 1500
const SUMMARY_BATCH_ROUNDS = 40
const SUMMARY_UPDATE_THRESHOLD = 100

type ExistingSummary = {
  summary_text: string
  summary_version: number
  source_path_key?: string
}

type PreparedContext = {
  history: Message[]
  summaryText: string | null
}

function messageText(message: Message): string {
  if (message.role === 'user') {
    const attachments = (message.files ?? [])
      .map(file => `[附件：${file.name}]`)
      .join('\n')

    return [message.content, attachments].filter(Boolean).join('\n')
  }

  return (message.blocks ?? [])
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => 'text' in block ? block.text : '')
    .join('\n')
}

export async function prepareConversationContext(args: {
  conversationId: string
  history: Message[]
  apiKey: string
  model: string
}): Promise<PreparedContext | null> {
  const { conversationId, history, apiKey, model } = args

  if (history.length <= RECENT_MESSAGE_LIMIT || !apiKey) return null

  let cutoff = history.length - RECENT_MESSAGE_LIMIT

  // 不在 user/assistant 一轮的中间切断历史
  if (history[cutoff - 1]?.role === 'user') cutoff--

  if (cutoff <= 0) return null

  const older = history.slice(0, cutoff)
  const recent = history.slice(cutoff)

  // 与原请求共用轮次判定；不支持的旧历史不进行压缩。
  if (!isSummaryHistorySupported(older)) return null


  let existing: ExistingSummary | null = null
  let coveredEnd = 0

  try {
    const loaded = await loadConversationSummary(conversationId)
    if (loaded) existing = loaded as ExistingSummary

    const sequences = await loadCloudMessageSequences(conversationId)

    // 序号不完整时不压缩，避免摘要遗漏尚未同步的消息
    if (older.some(message => !sequences.has(message.id))) return null

    const existingKey = existing?.source_path_key ?? ''

    // 只接受当前分支路径中确实存在的旧摘要前缀
    if (existingKey) {
      coveredEnd = findCoveredEnd(older, existingKey)
    }

    const validExisting = coveredEnd > 0 && !!existing?.summary_text
    const pending = older.slice(coveredEnd)

    if (validExisting && pending.length < SUMMARY_UPDATE_THRESHOLD) {
      return {
        summaryText: existing!.summary_text,
        history: [...pending, ...recent],
      }
    }

    if (!validExisting && older.length < SUMMARY_UPDATE_THRESHOLD) {
      return null
    }

    const pendingRounds = getContextRounds(pending)
    if (pendingRounds.flat().length !== pending.length) return null

    let summaryText = validExisting ? existing!.summary_text : ''

    for (
      let start = 0;
      start < pendingRounds.length;
      start += SUMMARY_BATCH_ROUNDS
    ) {
      const batch = pendingRounds.slice(start, start + SUMMARY_BATCH_ROUNDS)

      const messages = batch.flatMap(([user, assistant]) => [
        { role: 'user' as const, content: messageText(user) },
        { role: 'assistant' as const, content: messageText(assistant) },
      ])

      summaryText = await generateConversationSummary({
        apiKey,
        model,
        ...(summaryText ? { previousSummary: summaryText } : {}),
        messages,
      })
    }

    if (!summaryText.trim()) return null

    const maxSequence = Math.max(
      ...older.map(message => sequences.get(message.id) ?? 0)
    )

    await saveConversationSummary({
      conversationId,
      summaryText,
      coveredThroughSequence: maxSequence,
      sourceMessageCount: older.length,
      sourcePathKey: pathKey(older),
    })

    return {
      summaryText,
      history: recent,
    }
  } catch (error) {
    console.warn('[context-summary] Summary unavailable; using original history.', error)

    // 已有摘要仍匹配当前分支时，可以安全使用它；未覆盖部分继续发送原文
    if (existing?.summary_text && coveredEnd > 0) {
      return {
        summaryText: existing.summary_text,
        history: [...older.slice(coveredEnd), ...recent],
      }
    }

    return null
  }
}
