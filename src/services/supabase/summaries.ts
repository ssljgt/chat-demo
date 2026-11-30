import { supabase } from './client.js'
import { API_ORIGIN, request } from '../api/client.js'

export type ConversationSummary = {
  id: string
  user_id: string
  conversation_id: string
  summary_text: string
  covered_through_sequence: number
  source_message_count: number
  summary_version: number
  source_path_key: string
  updated_at: string
  created_at: string
}

/** 读取当前登录用户的会话摘要 */
export async function loadConversationSummary(
  conversationId: string
): Promise<ConversationSummary | null> {
  const { data: userData, error: userError } = await supabase.auth.getUser()
  if (userError) throw userError
  if (!userData.user) return null

  const { data, error } = await supabase
    .from('conversation_summaries')
    .select('*')
    .eq('user_id', userData.user.id)
    .eq('conversation_id', conversationId)
    .maybeSingle()

  if (error) throw error
  return data as ConversationSummary | null
}

/** 保存或更新摘要，不修改原始消息 */
export async function saveConversationSummary(input: {
  conversationId: string
  summaryText: string
  coveredThroughSequence: number
  sourceMessageCount: number
  sourcePathKey: string
}): Promise<ConversationSummary> {
  const { data: userData, error: userError } = await supabase.auth.getUser()
  if (userError) throw userError
  if (!userData.user) throw new Error('保存摘要前请先登录')

  const { data: existing, error: readError } = await supabase
    .from('conversation_summaries')
    .select('summary_version')
    .eq('user_id', userData.user.id)
    .eq('conversation_id', input.conversationId)
    .maybeSingle()

  if (readError) throw readError

  const { data, error } = await supabase
    .from('conversation_summaries')
    .upsert(
      {
        user_id: userData.user.id,
        conversation_id: input.conversationId,
        summary_text: input.summaryText,
        covered_through_sequence: input.coveredThroughSequence,
        source_message_count: input.sourceMessageCount,
        source_path_key: input.sourcePathKey,
        summary_version: (existing?.summary_version ?? 0) + 1,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id,conversation_id' }
    )
    .select('*')
    .single()

  if (error) throw error
  return data as ConversationSummary
}


/** 调用 DeepSeek 将已完成的历史轮次压缩为可继续对话的摘要。 */
export async function generateConversationSummary(input: {
  apiKey: string
  model: string
  previousSummary?: string
  messages: Array<{ role: 'user' | 'assistant'; content: string }>
}): Promise<string> {
  const source = input.messages
    .map((message) => `${message.role === 'user' ? '用户' : '助手'}：${message.content}`)
    .join('\n\n')

  if (!source.trim()) {
    throw new Error('没有可供摘要的历史消息')
  }

  const response = await request(`${API_ORIGIN}/anthropic/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': input.apiKey,
    },
    body: JSON.stringify({
      model: input.model,
      max_tokens: 3000,
      system: [
        '你负责压缩长期对话历史，供后续 AI 对话继续使用。',
        '保留明确事实、用户偏好、项目进度、已作出的决定、未完成事项和重要约束。',
        '区分用户事实与助手推测，不确定的信息必须标记为不确定。',
        '保留必要的人名、文件名、函数名、路径、日期、数字和技术细节。',
        '删除寒暄、重复内容和已经过时的临时信息。',
        '不要编造，不要把建议写成已经完成的事实。',
        '输出简洁、结构化的中文摘要。',
      ].join('\n'),
      messages: [
        {
          role: 'user',
          content: [
            input.previousSummary
              ? `已有摘要（请在此基础上合并更新，不要丢失仍然有效的信息）：\n${input.previousSummary}\n\n新增历史：`
              : '请压缩以下历史对话：',
            source,
          ].join('\n'),
        },
      ],
    }),
  })

  const body = (await response.json()) as {
    content?: Array<{ type?: string; text?: string }>
  }

  const summary = (body.content ?? [])
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()

  if (!summary) {
    throw new Error('摘要生成接口没有返回有效文本')
  }

  return summary
}


export type SummaryCheckpoint = {
  id: string
  user_id: string
  conversation_id: string
  checkpoint_number: number
  covered_through_sequence: number
  source_message_count: number
  summary_text: string
  source_path_key: string
  created_at: string
}

/** 读取会话检查点，最新的排在前面 */
export async function loadSummaryCheckpoints(
  conversationId: string
): Promise<SummaryCheckpoint[]> {
  const { data: userData, error: userError } =
    await supabase.auth.getUser()

  if (userError) throw userError
  if (!userData.user) return []

  const { data, error } = await supabase
    .from('conversation_summary_checkpoints')
    .select('*')
    .eq('user_id', userData.user.id)
    .eq('conversation_id', conversationId)
    .order('checkpoint_number', { ascending: false })

  if (error) throw error
  return (data ?? []) as SummaryCheckpoint[]
}

/** 保存检查点，不覆盖其他检查点 */
export async function saveSummaryCheckpoint(input: {
  conversationId: string
  checkpointNumber: number
  summaryText: string
  coveredThroughSequence: number
  sourceMessageCount: number
  sourcePathKey: string
}): Promise<SummaryCheckpoint> {
  const { data: userData, error: userError } =
    await supabase.auth.getUser()

  if (userError) throw userError
  if (!userData.user) {
    throw new Error('保存检查点前请先登录')
  }

  const { data, error } = await supabase
    .from('conversation_summary_checkpoints')
    .upsert(
      {
        user_id: userData.user.id,
        conversation_id: input.conversationId,
        checkpoint_number: input.checkpointNumber,
        summary_text: input.summaryText,
        covered_through_sequence: input.coveredThroughSequence,
        source_message_count: input.sourceMessageCount,
        source_path_key: input.sourcePathKey,
      },
      {
        onConflict: 'user_id,conversation_id,checkpoint_number,source_path_key',
      }
    )
    .select('*')
    .single()

  if (error) throw error
  return data as SummaryCheckpoint
}
