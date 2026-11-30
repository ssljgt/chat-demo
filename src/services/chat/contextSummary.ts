import {
  generateConversationSummary,
  loadConversationSummary,
  saveConversationSummary,
  loadSummaryCheckpoints,
  saveSummaryCheckpoint,
} from '../supabase/summaries.js'
import { loadCloudMessageSequences } from '../supabase/sync.js'
import {
  findCoveredEnd,
  getContextRounds,
  isSummaryHistorySupported,
  pathKey,
  splitSummaryHistory,
} from './contextLogic.js'
import type { Message } from './types.js'

const RECENT_MESSAGE_LIMIT = 5
const SUMMARY_BATCH_ROUNDS = 40
const SUMMARY_UPDATE_THRESHOLD = 2

// 测试阶段为 10 条消息；正式阶段改为 1500。
const CHECKPOINT_INTERVAL = 10

function isSummaryTemporarilyDisabled(): boolean {
  return true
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

async function summarizeRounds(args: {
  apiKey: string
  model: string
  previousSummary?: string
  rounds: Array<[Message, Message]>
}): Promise<string> {
  let summary = args.previousSummary ?? ''

  for (
    let start = 0;
    start < args.rounds.length;
    start += SUMMARY_BATCH_ROUNDS
  ) {
    const batch = args.rounds.slice(start, start + SUMMARY_BATCH_ROUNDS)
    const messages = batch.flatMap(([user, assistant]) => [
      { role: 'user' as const, content: messageText(user) },
      { role: 'assistant' as const, content: messageText(assistant) },
    ])

    summary = await generateConversationSummary({
      apiKey: args.apiKey,
      model: args.model,
      ...(summary ? { previousSummary: summary } : {}),
      messages,
    })
  }

  return summary.trim()
}

export async function prepareConversationContext(args: {
  conversationId: string
  history: Message[]
  apiKey: string
  model: string
}): Promise<PreparedContext | null> {
  const { conversationId, history, apiKey, model } = args

  // 临时关闭摘要压缩，保留完整原始对话历史。
  if (isSummaryTemporarilyDisabled()) return null

  if (history.length <= RECENT_MESSAGE_LIMIT || !apiKey) return null

  const split = splitSummaryHistory(history, RECENT_MESSAGE_LIMIT)
  if (!split) return null

  const { older, recent } = split
  if (!isSummaryHistorySupported(older)) return null

  try {
    const sequences = await loadCloudMessageSequences(conversationId)

    if (older.some(message => !sequences.has(message.id))) return null

    const [checkpoints, existingDelta] = await Promise.all([
      loadSummaryCheckpoints(conversationId),
      loadConversationSummary(conversationId),
    ])

    // 仅使用当前历史路径上的检查点。
    let checkpoint = null as (typeof checkpoints)[number] | null
    let checkpointEnd = 0

    for (const candidate of checkpoints) {
      const end = findCoveredEnd(older, candidate.source_path_key)
      if (end > checkpointEnd) {
        checkpoint = candidate
        checkpointEnd = end
      }
    }

    // 找到不超过当前历史长度、且确实位于完整问答轮次边界的检查点。
    let targetEnd = 0
    for (
      let end = CHECKPOINT_INTERVAL;
      end <= older.length;
      end += CHECKPOINT_INTERVAL
    ) {
      const prefix = older.slice(0, end)
      if (
        prefix.length % 2 === 0 &&
        getContextRounds(prefix).flat().length === prefix.length
      ) {
        targetEnd = end
      }
    }

    let checkpointChanged = false

    if (targetEnd > checkpointEnd) {
      const checkpointRounds = getContextRounds(
        older.slice(checkpointEnd, targetEnd)
      )

      if (
        checkpointRounds.length === 0 ||
        checkpointRounds.flat().length !== targetEnd - checkpointEnd
      ) {
        return null
      }

      const newCheckpointText = await summarizeRounds({
        apiKey,
        model,
        ...(checkpoint?.summary_text
          ? { previousSummary: checkpoint.summary_text }
          : {}),
        rounds: checkpointRounds,
      })

      if (!newCheckpointText) return null

      const coveredMessages = older.slice(0, targetEnd)
      const maxSequence = Math.max(
        ...coveredMessages.map(message => sequences.get(message.id) ?? 0)
      )

      checkpoint = await saveSummaryCheckpoint({
        conversationId,
        checkpointNumber: targetEnd / CHECKPOINT_INTERVAL,
        summaryText: newCheckpointText,
        coveredThroughSequence: maxSequence,
        sourceMessageCount: targetEnd,
        sourcePathKey: pathKey(coveredMessages),
      })

      checkpointEnd = targetEnd
      checkpointChanged = true
    }

    // 检查点一旦前进，旧增量必须作废并从新检查点之后重新计算。
    let deltaText = ''
    let deltaEnd = checkpointEnd

    if (!checkpointChanged && existingDelta?.summary_text) {
      const existingEnd = findCoveredEnd(
        older,
        existingDelta.source_path_key
      )

      if (existingEnd > checkpointEnd) {
        deltaText = existingDelta.summary_text
        deltaEnd = existingEnd
      }
    }

    const pending = older.slice(deltaEnd)

    if (pending.length >= SUMMARY_UPDATE_THRESHOLD) {
      const pendingRounds = getContextRounds(pending)

      if (
        pendingRounds.length === 0 ||
        pendingRounds.flat().length !== pending.length
      ) {
        return null
      }

      const updatedDelta = await summarizeRounds({
        apiKey,
        model,
        ...(deltaText ? { previousSummary: deltaText } : {}),
        rounds: pendingRounds,
      })

      if (!updatedDelta) return null

      deltaText = updatedDelta
      deltaEnd = older.length

      const coveredMessages = older.slice(checkpointEnd, deltaEnd)
      const maxSequence = Math.max(
        ...coveredMessages.map(message => sequences.get(message.id) ?? 0)
      )

      await saveConversationSummary({
        conversationId,
        summaryText: deltaText,
        coveredThroughSequence: maxSequence,
        sourceMessageCount: coveredMessages.length,
        sourcePathKey: pathKey(older.slice(0, deltaEnd)),
      })
    }

    const combinedSummary = [
      checkpoint?.summary_text
        ? `[固定检查点摘要]\n${checkpoint.summary_text}`
        : '',
      deltaText
        ? `[检查点之后的增量摘要]\n${deltaText}`
        : '',
    ].filter(Boolean).join('\n\n')

    return {
      summaryText: combinedSummary || null,
      history: [...older.slice(deltaEnd), ...recent],
    }
  } catch (error) {
    console.warn(
      '[context-summary] Summary unavailable; using original history.',
      error
    )
    return null
  }
}
