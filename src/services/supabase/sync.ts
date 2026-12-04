
import { supabase, isSupabaseConfigured } from './client.js'
import type { Session, Message, SessionSummary } from '../chat/types.js'

/** 已成功同步的消息快照，用于避免重复上传 */
const syncedMessages = new Map<string, string>()

/** 同步状态 */
const inFlight = new Map<string, Promise<void>>()
const queuedSessions = new Map<string, Session>()
const lastSyncAt = new Map<string, number>()
const scheduledTasks = new Map<string, ReturnType<typeof setTimeout>>()
const retryTasks = new Map<string, ReturnType<typeof setTimeout>>()
const retryAttempts = new Map<string, number>()
/** 正在强制刷新的会话，暂停普通云端同步 */
const pausedSessions = new Set<string>()

/** 写入云端同步诊断；诊断失败绝不影响正常同步 */
const writeSyncDiagnostic = async (
  sessionId: string,
  stage: string,
  details: Record<string, unknown> = {},
) => {
  try {
    const { data } = await supabase.auth.getSession()
    const user = data.session?.user
    if (!user) return

    const { error } = await supabase.from('audit_logs').insert({
      id: crypto.randomUUID(),
      user_id: user.id,
      action: 'sync_diagnostic',
      entity_type: 'conversation',
      entity_id: sessionId,
      details: {
        stage,
        timestamp: new Date().toISOString(),
        ...details,
      },
    })

    if (error) console.warn('[sync diagnostic] write failed:', error.message)
  } catch (error) {
    console.warn('[sync diagnostic] unexpected failure:', error)
  }
}

/** 流式回复期间的同步间隔 */
const STREAM_SYNC_INTERVAL = 10_000

/** 判断会话是否仍有正在生成的回复 */
const isSessionStreaming = (session: Session) =>
  session.messages.some(
    (message) =>
      message.role === 'assistant' &&
      (message.status === 'pending' || message.status === 'streaming')
  )

/** 将本地消息转换为数据库记录 */
const getMessagePayload = (message: Message) => {
  if (message.role === 'user') {
    return {
      id: message.id,
      role: message.role,
      content: message.content,
      blocks: null,
      metadata: {
        files: message.files,
      },
      parent_id: message.parentId ?? null,
      selected_child_id: message.selectedChildId ?? null,
      created_at: message.createdAt,
    }
  }

  return {
    id: message.id,
    role: message.role,
    content: message.blocks
      .map((block) => block.type === 'text' ? block.text : '')
      .join(''),
    blocks: message.blocks,
    metadata: {
      serverMessageId: message.serverMessageId,
      model: message.model,
      thinking: message.thinking,
      search: message.search,
      latestReminder: message.latestReminder,
      prefix: message.prefix,
      status: message.status,
      stopReason: message.stopReason,
      stopDetails: message.stopDetails,
      usage: message.usage,
      error: message.error,
    },
    parent_id: message.parentId ?? null,
    selected_child_id: message.selectedChildId ?? null,
    created_at: message.createdAt,
  }
}

/** 将一个会话快照同步到 Supabase */
const syncSnapshot = async (session: Session) => {
  if (!isSupabaseConfigured) return

  const messageCount = session.messages.length
  await writeSyncDiagnostic(session.id, 'sync_started', { messageCount })

  const { data, error: authError } = await supabase.auth.getUser()

  if (authError) {
    await writeSyncDiagnostic(session.id, 'auth_failed', {
      messageCount, error: authError.message,
    })
    throw authError
  }

  const user = data.user
  if (!user) {
    await writeSyncDiagnostic(session.id, 'auth_missing_user', { messageCount })
    throw new Error('请先登录云端账号')
  }

  await writeSyncDiagnostic(session.id, 'auth_success', { messageCount })

  const { error: conversationError } = await supabase
    .from('conversations')
    .upsert(
      {
        id: session.id,
        user_id: user.id,
        title: session.title,
        created_at: session.createdAt,
        updated_at: session.updatedAt,
        root_message_id: session.rootMessageId ?? null,
      },
      { onConflict: 'id' }
    )

  if (conversationError) {
    await writeSyncDiagnostic(session.id, 'conversation_upsert_failed', {
      messageCount, error: conversationError.message,
    })
    throw conversationError
  }

  await writeSyncDiagnostic(session.id, 'conversation_upsert_success', {
    messageCount,
  })

  const changedMessages = session.messages
    .map((message) => ({
      message,
      payload: getMessagePayload(message),
    }))
    .filter(({ message, payload }) => {
      const key = `${user.id}:${session.id}:${message.id}`
      return syncedMessages.get(key) !== JSON.stringify(payload)
    })

  if (changedMessages.length === 0) {
    await writeSyncDiagnostic(session.id, 'sync_success_no_changes', {
      messageCount,
    })
    return
  }

  const rows = changedMessages.map(({ payload }) => ({
    ...payload,
    conversation_id: session.id,
  }))

  const { error: messageError } = await supabase
    .from('messages')
    .upsert(rows, { onConflict: 'id' })

  if (messageError) {
    await writeSyncDiagnostic(session.id, 'messages_upsert_failed', {
      messageCount,
      changedCount: changedMessages.length,
      error: messageError.message,
    })
    throw messageError
  }

  for (const { message, payload } of changedMessages) {
    const key = `${user.id}:${session.id}:${message.id}`
    syncedMessages.set(key, JSON.stringify(payload))
  }

  await writeSyncDiagnostic(session.id, 'sync_success', {
    messageCount,
    uploadedCount: changedMessages.length,
  })
}

/** 执行排队中的同步任务 */
const runQueuedSync = (sessionId: string): Promise<void> => {
  if (pausedSessions.has(sessionId)) {
    return Promise.resolve()
  }

  const retryTask = retryTasks.get(sessionId)
  if (retryTask) {
    clearTimeout(retryTask)
    retryTasks.delete(sessionId)
  }

  const existingTask = inFlight.get(sessionId)

  if (existingTask) {
    // 前一个任务失败不能阻断后续队列；失败快照仍保留在 queuedSessions。
    return existingTask
      .catch(() => undefined)
      .then(() => runQueuedSync(sessionId))
  }

  const session = queuedSessions.get(sessionId)

  if (!session) {
    return Promise.resolve()
  }

  const scheduledTask = scheduledTasks.get(sessionId)

  if (!isSessionStreaming(session)) {
    if (scheduledTask) {
      clearTimeout(scheduledTask)
      scheduledTasks.delete(sessionId)
    }
  } else {
    const lastSync = lastSyncAt.get(sessionId) ?? 0
    const remaining = STREAM_SYNC_INTERVAL - (Date.now() - lastSync)

    if (remaining > 0) {
      if (!scheduledTask) {
        const timer = setTimeout(() => {
          scheduledTasks.delete(sessionId)
          void runQueuedSync(sessionId).catch((error: unknown) => {
            console.error('Cloud sync failed:', error)
          })
        }, remaining)

        scheduledTasks.set(sessionId, timer)
      }

      return Promise.resolve()
    }
  }

  queuedSessions.delete(sessionId)

  let succeeded = false

  const task = syncSnapshot(session)
    .then(() => {
      lastSyncAt.set(sessionId, Date.now())
      succeeded = true
      retryAttempts.delete(sessionId)
      const retryTask = retryTasks.get(sessionId)
      if (retryTask) {
        clearTimeout(retryTask)
        retryTasks.delete(sessionId)
      }
    })
    .catch((error: unknown) => {
      // 上传失败时保留最新快照，等待下一次明确的重试。
      if (!queuedSessions.has(sessionId)) {
        queuedSessions.set(sessionId, session)
      }

      void writeSyncDiagnostic(sessionId, 'sync_failed', {
        messageCount: session.messages.length,
        error: error instanceof Error ? error.message : String(error),
      })

      // 失败后自动重试，间隔逐步增加，最长 60 秒。
      if (!retryTasks.has(sessionId) && !pausedSessions.has(sessionId)) {
        const attempt = (retryAttempts.get(sessionId) ?? 0) + 1
        retryAttempts.set(sessionId, attempt)
        const delay = Math.min(5000 * (2 ** (attempt - 1)), 60000)

        void writeSyncDiagnostic(sessionId, 'retry_scheduled', {
          attempt,
          delay,
        })

        const timer = setTimeout(() => {
          retryTasks.delete(sessionId)
          void runQueuedSync(sessionId).catch((retryError: unknown) => {
            console.error('Cloud sync retry failed:', retryError)
          })
        }, delay)

        retryTasks.set(sessionId, timer)
      }

      throw error
    })
    .finally(() => {
      inFlight.delete(sessionId)

      // 只有本次上传成功，才自动继续处理后续排队快照。
      if (queuedSessions.has(sessionId) && !pausedSessions.has(sessionId)) {
        // 成功或失败后都允许继续处理队列；失败快照由 catch 保留。
        if (succeeded) {
          void runQueuedSync(sessionId).catch((error: unknown) => {
            console.error('Cloud sync failed:', error)
          })
        }
      }
    })

  inFlight.set(sessionId, task)

  return task
}

/** 同步一个会话；流式期间节流，回复结束后立即同步 */
export const syncSession = (session: Session): Promise<void> => {
  if (!isSupabaseConfigured) return Promise.resolve()
  // 即使正在暂停，也要保留最新快照，不能丢弃本地修改。
  queuedSessions.set(session.id, session)

  if (pausedSessions.has(session.id)) {
    return Promise.resolve()
  }

  return runQueuedSync(session.id)
}

/** 是否存在尚未完成的云端同步。 */
export const hasPendingSessionSync = (sessionId: string): boolean =>
  inFlight.has(sessionId) ||
  queuedSessions.has(sessionId) ||
  scheduledTasks.has(sessionId)

/** 暂停指定会话的普通同步，并等待正在执行的同步结束。 */
export const pauseSessionSync = async (
  sessionId: string,
): Promise<() => void> => {
  pausedSessions.add(sessionId)

  const scheduledTask = scheduledTasks.get(sessionId)
  if (scheduledTask) {
    clearTimeout(scheduledTask)
    scheduledTasks.delete(sessionId)
  }

  // 保留 queuedSessions。上传失败也不能解除暂停，否则读取期间可能发生旧快照上传。
  while (inFlight.has(sessionId)) {
    const task = inFlight.get(sessionId)
    if (!task) break
    try {
      await task
    } catch {
      // 上传失败时保留队列快照；继续保持暂停，让调用方仍可安全读取云端。
    }
  }

  let resumed = false
  return () => {
    if (resumed) return
    resumed = true
    pausedSessions.delete(sessionId)

    if (queuedSessions.has(sessionId)) {
      void runQueuedSync(sessionId).catch((error: unknown) => {
        console.error('Cloud sync failed:', error)
      })
    }
  }
}

/**
 * 从 Supabase Storage 下载会话中的附件原件。
 * 单个文件不存在时跳过，不影响整个会话刷新。
 */
export const loadCloudSessionFiles = async (
  session: Session,
): Promise<Array<{ id: string; blob: Blob }>> => {
  if (!isSupabaseConfigured) return []
  const files = new Map<string, string>()

  for (const message of session.messages) {
    if (message.role !== 'user') continue

    for (const file of message.files) {
      const storagePath = (
        file as typeof file & { storagePath?: string | null }
      ).storagePath

      if (storagePath && !files.has(file.id)) {
        files.set(file.id, storagePath)
      }
    }
  }

  const downloaded: Array<{ id: string; blob: Blob }> = []

  for (const [id, storagePath] of files.entries()) {
    const { data, error } = await supabase.storage
      .from('chat-attachments')
      .download(storagePath)

    if (error) {
      const statusCode = (error as { statusCode?: string }).statusCode

      if (statusCode === '404' || /object not found/i.test(error.message)) {
        console.warn('云端附件不存在，已跳过：', storagePath)
        continue
      }

      throw new Error(`图片下载失败：${storagePath}：${error.message}`)
    }

    if (!data) {
      console.warn('云端附件为空，已跳过：', storagePath)
      continue
    }

    downloaded.push({ id, blob: data })
  }

  return downloaded
}

/** 读取当前账号的云端会话列表。 */
export const loadCloudSessionSummaries = async (): Promise<SessionSummary[]> => {
  if (!isSupabaseConfigured) return []
  const { data: authData, error: authError } = await supabase.auth.getUser()
  if (authError) throw authError
  if (!authData.user) return []

  const { data, error } = await supabase
    .from('conversations')
    .select('id,title,created_at,updated_at')
    .order('updated_at', { ascending: false })

  if (error) throw error

  return (data ?? []).map((row) => ({
    id: row.id,
    title: row.title ?? '未命名会话',
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }))
}

type CloudSyncCursor = {
  serverSequence: number
  updatedAt: string
}

type CloudSessionSnapshot = {
  session: Session
  cursor: CloudSyncCursor
}

const CLOUD_PAGE_SIZE = 1000
const CLOUD_UPDATE_OVERLAP_MS = 120_000

const mapCloudMessage = (row: any): Message => {
  const metadata = row.metadata ?? {}

  if (row.role === 'user') {
    return {
      id: row.id,
      role: 'user',
      content: row.content ?? '',
      files: Array.isArray(metadata.files) ? metadata.files : [],
      createdAt: Number(row.created_at),
      parentId: row.parent_id ?? null,
      selectedChildId: row.selected_child_id ?? undefined,
    }
  }

  return {
    id: row.id,
    role: 'assistant',
    createdAt: Number(row.created_at),
    model: metadata.model ?? null,
    thinking: metadata.thinking,
    search: metadata.search,
    latestReminder: metadata.latestReminder,
    prefix: metadata.prefix ?? false,
    status: metadata.status ?? 'done',
    blocks: Array.isArray(row.blocks) ? row.blocks : [],
    stopReason: metadata.stopReason,
    stopDetails: metadata.stopDetails,
    usage: metadata.usage,
    error: metadata.error,
    parentId: row.parent_id ?? null,
    selectedChildId: row.selected_child_id ?? undefined,
  } as Message
}

const loadCloudConversation = async (id: string) => {
  const { data: authData, error: authError } = await supabase.auth.getUser()
  if (authError) throw authError
  if (!authData.user) throw new Error('请先登录云端账号')

  const { data, error } = await supabase
    .from('conversations')
    .select('id,title,created_at,updated_at,root_message_id')
    .eq('id', id)
    .maybeSingle()

  if (error) throw error
  return data
}

const loadCloudRows = async (
  id: string,
  mode: 'all' | 'sequence' | 'updated',
  cursor?: CloudSyncCursor
): Promise<any[]> => {
  const rows: any[] = []

  for (let from = 0; ; from += CLOUD_PAGE_SIZE) {
    let query = supabase
      .from('messages')
      .select('id,role,content,blocks,metadata,parent_id,selected_child_id,created_at,server_sequence,updated_at')
      .eq('conversation_id', id)

    if (mode === 'sequence' && cursor) {
      query = query.gt('server_sequence', cursor.serverSequence)
    } else if (mode === 'updated' && cursor) {
      const overlap = new Date(
        Math.max(0, Date.parse(cursor.updatedAt) - CLOUD_UPDATE_OVERLAP_MS)
      ).toISOString()
      query = query.gt('updated_at', overlap)
    }

    const { data, error } = await query
      .order('server_sequence', { ascending: true })
      .range(from, from + CLOUD_PAGE_SIZE - 1)

    if (error) throw error
    const batch = data ?? []
    rows.push(...batch)
    if (batch.length < CLOUD_PAGE_SIZE) break
  }

  return rows
}

const makeCloudSession = (conversation: any, rows: any[]): Session => ({
  id: conversation.id,
  title: conversation.title ?? '未命名会话',
  createdAt: Number(conversation.created_at),
  updatedAt: Number(conversation.updated_at),
  rootMessageId: conversation.root_message_id ?? null,
  messages: rows.map(mapCloudMessage),
})

/** 首次全量读取：游标直接从同一批消息记录计算，避免全量读取期间产生游标竞态。 */
export const loadCloudSessionSnapshot = async (
  id: string
): Promise<CloudSessionSnapshot | null> => {
  if (!isSupabaseConfigured) return null

  const conversation = await loadCloudConversation(id)
  if (!conversation) return null

  const rows = await loadCloudRows(id, 'all')
  let serverSequence = 0
  let updatedAt = '1970-01-01T00:00:00.000Z'

  for (const row of rows) {
    serverSequence = Math.max(serverSequence, Number(row.server_sequence) || 0)
    if (row.updated_at && Date.parse(row.updated_at) > Date.parse(updatedAt)) {
      updatedAt = row.updated_at
    }
  }

  return {
    session: makeCloudSession(conversation, rows),
    cursor: { serverSequence, updatedAt },
  }
}

/** 保留原全量读取接口，供其他现有调用继续使用。 */
export const loadCloudSession = async (id: string): Promise<Session | null> => {
  const snapshot = await loadCloudSessionSnapshot(id)
  return snapshot?.session ?? null
}

/**
 * 有游标时只取新增消息和近期更新消息；无游标时执行一次全量初始化。
 * 两路查询按 ID 合并，防止同一条消息同时满足两个条件而重复合并。
 */
export const loadCloudSessionDelta = async (
  id: string,
  cursor?: CloudSyncCursor
): Promise<CloudSessionSnapshot | null> => {
  if (!isSupabaseConfigured) return null
  if (!cursor) return loadCloudSessionSnapshot(id)

  const conversation = await loadCloudConversation(id)
  if (!conversation) return null

  const [newRows, updatedRows] = await Promise.all([
    loadCloudRows(id, 'sequence', cursor),
    loadCloudRows(id, 'updated', cursor),
  ])

  const byId = new Map<string, any>()
  for (const row of newRows) byId.set(row.id, row)
  for (const row of updatedRows) byId.set(row.id, row)

  const rows = [...byId.values()].sort(
    (a, b) => Number(a.server_sequence) - Number(b.server_sequence)
  )

  let serverSequence = cursor.serverSequence
  let updatedAt = cursor.updatedAt

  for (const row of rows) {
    serverSequence = Math.max(serverSequence, Number(row.server_sequence) || 0)
    if (row.updated_at && Date.parse(row.updated_at) > Date.parse(updatedAt)) {
      updatedAt = row.updated_at
    }
  }

  return {
    session: makeCloudSession(conversation, rows),
    cursor: { serverSequence, updatedAt },
  }
}

/** 读取当前用户指定会话的云端消息序号，用于摘要覆盖范围校验。 */
export const loadCloudMessageSequences = async (
  conversationId: string
): Promise<Map<string, number>> => {
  if (!isSupabaseConfigured) return new Map()
  const { data: userData, error: userError } = await supabase.auth.getUser()
  if (userError) throw userError
  if (!userData.user) return new Map()

  const sequences = new Map<string, number>()
  const pageSize = 1000

  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from('messages')
      .select('id,server_sequence')
      .eq('conversation_id', conversationId)
      .order('server_sequence', { ascending: true })
      .range(from, from + pageSize - 1)

    if (error) throw error

    for (const row of data ?? []) {
      if (typeof row.server_sequence === 'number') {
        sequences.set(row.id, row.server_sequence)
      }
    }

    if (!data || data.length < pageSize) break
  }

  return sequences
}
