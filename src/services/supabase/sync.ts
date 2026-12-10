import * as db from '../chat/db.js'

import { supabase, isSupabaseConfigured } from './client.js'
import {
  needsFullSnapshot,
  planBackfill,
  settleUploadStatus,
} from '../chat/syncPlan.js'
import { setSessionProgress } from './syncStatus.js'
import type { Session, Message, SessionSummary } from '../chat/types.js'

/** 同步状态 */
const inFlight = new Map<string, Promise<void>>()
const queuedSessions = new Map<string, Session>()
const lastSyncAt = new Map<string, number>()
const scheduledTasks = new Map<string, ReturnType<typeof setTimeout>>()
const retryTasks = new Map<string, ReturnType<typeof setTimeout>>()
const retryAttempts = new Map<string, number>()
/** 正在强制刷新的会话，暂停普通云端同步 */
const pausedSessions = new Set<string>()
/** 当前页面里真正在生成回复的会话；只有这些需要节流，避免上传半截回复 */
const liveStreams = new Set<string>()

/** 由聊天层在开始/结束流式回复时调用。 */
export const setSessionStreaming = (sessionId: string, streaming: boolean): void => {
  if (streaming) {
    liveStreams.add(sessionId)
  } else {
    liveStreams.delete(sessionId)
  }
}

/** 写入云端同步诊断；诊断失败绝不影响正常同步 */
const writeSyncDiagnostic = async (
  sessionId: string,
  stage: string,
  details: Record<string, unknown> = {},
) => {
  try {
    const { data } = await supabase.auth.getSession()
    const user = data.session?.user
    if (!user) {return}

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

    if (error) {console.warn('[sync diagnostic] write failed:', error.message)}
  } catch (error) {
    console.warn('[sync diagnostic] unexpected failure:', error)
  }
}

/** 流式回复期间的同步间隔 */
const STREAM_SYNC_INTERVAL = 10_000

/** 每次批量上传的消息条数与请求体上限：长会话（几千条）逐条 upsert 会退化成 O(N²)。 */
const UPLOAD_BATCH_SIZE = 25
const UPLOAD_BATCH_MAX_CHARS = 2_000_000

/**
 * 批量 upsert；整批失败时逐条重试，把单条坏消息隔离出来，
 * 已经写入的照样返回，失败项留在队列里等退避重试。
 */
const uploadMessageRows = async (
  rows: Record<string, unknown>[]
): Promise<{ confirmed: string[]; error: unknown }> => {
  try {
    const { data, error } = await supabase
      .from('messages')
      .upsert(rows as never, { onConflict: 'id' })
      .select('id')

    if (error) {throw error}

    return {
      confirmed: ((data ?? []) as { id: string }[]).map((row) => String(row.id)),
      error: null,
    }
  } catch (error) {
    if (rows.length === 1) {return { confirmed: [], error }}

    const confirmed: string[] = []
    let firstError: unknown = null

    for (const row of rows) {
      const single = await uploadMessageRows([row])
      confirmed.push(...single.confirmed)
      firstError ??= single.error
    }

    return { confirmed, error: firstError }
  }
}

/**
 * 将本地消息转换为数据库记录。
 * liveStream 为 true 时保留原始状态（正在生成的回复照实上传）；
 * 否则残留的 pending / streaming 按已停止上传，见 settleUploadStatus。
 */
const getMessagePayload = (message: Message, liveStream: boolean) => {
  if (message.role === 'user') {
    return {
      id: message.id,
      role: message.role,
      content: message.content,
      blocks: null,
      metadata: {
        files: message.files,
        selectionUpdatedAt: message.selectionUpdatedAt,
        rootSelectionUpdatedAt: message.rootSelectionUpdatedAt,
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
      status: liveStream ? message.status : settleUploadStatus(message.status),
      stopReason: message.stopReason,
      stopDetails: message.stopDetails,
      usage: message.usage,
      error: message.error,
      selectionUpdatedAt: message.selectionUpdatedAt,
      rootSelectionUpdatedAt: message.rootSelectionUpdatedAt,
    },
    parent_id: message.parentId ?? null,
    selected_child_id: message.selectedChildId ?? null,
    created_at: message.createdAt,
  }
}

/** 确保会话元数据先于消息写入云端。 */
const syncConversation = async (session: Session) => {
  const { data, error: authError } = await supabase.auth.getUser()

  if (authError) {throw authError}
  if (!data.user) {throw new Error('请先登录云端账号')}

  const { error } = await supabase
    .from('conversations')
    .upsert(
      {
        id: session.id,
        user_id: data.user.id,
        title: session.title,
        created_at: session.createdAt,
        updated_at: session.updatedAt,
        root_message_id: session.rootMessageId ?? null,
      },
      { onConflict: 'id' }
    )

  if (error) {throw error}
}

/** 失败任务保留在 IndexedDB，按指数退避自动重试。 */
const scheduleSessionRetry = (sessionId: string, error: unknown) => {
  if (retryTasks.has(sessionId) || pausedSessions.has(sessionId)) {return}

  const attempt = (retryAttempts.get(sessionId) ?? 0) + 1
  retryAttempts.set(sessionId, attempt)
  const delay = Math.min(5000 * (2 ** (attempt - 1)), 60000)

  void writeSyncDiagnostic(sessionId, 'message_retry_scheduled', {
    attempt,
    delay,
    error: error instanceof Error ? error.message : String(error),
  })

  const timer = setTimeout(() => {
    retryTasks.delete(sessionId)
    void runQueuedSync(sessionId).catch((retryError: unknown) => {
      console.error('Cloud message sync retry failed:', retryError)
    })
  }, delay)

  retryTasks.set(sessionId, timer)
}

/** 按持久化顺序逐条上传；确认成功并清除当前 revision 后才处理下一条。 */
const runQueuedSync = (sessionId: string): Promise<void> => {
  if (pausedSessions.has(sessionId)) {return Promise.resolve()}

  const retryTask = retryTasks.get(sessionId)
  if (retryTask) {
    clearTimeout(retryTask)
    retryTasks.delete(sessionId)
  }

  const existingTask = inFlight.get(sessionId)
  if (existingTask) {return existingTask}

  const task = (async () => {
    // 本轮排空的按消息进度，供设置页显示「正在上传 x/y 条消息」。
    let drainTotal = 0
    let drained = 0

    try {
      while (!pausedSessions.has(sessionId)) {
        const session = await db.loadSession(sessionId)

        if (!session) {
          // 本地会话已删除：清掉遗留任务，避免每次启动都重新读取。
          await db.clearMessageSyncQueue(sessionId)
          queuedSessions.delete(sessionId)
          return
        }

        // 会话元数据只需要在一轮排空开始时写一次，长会话不必每批都 upsert。
        if (drained === 0) {await syncConversation(session)}

        const pending = await db.loadMessageSyncQueue(sessionId)

        if (pending.length === 0) {
          queuedSessions.delete(sessionId)
          retryAttempts.delete(sessionId)
          lastSyncAt.set(sessionId, Date.now())
          return
        }

        if (drainTotal === 0) {drainTotal = pending.length}

        // 流式生成时节流，但任务始终留在 IndexedDB。
        if (liveStreams.has(sessionId)) {
          const lastSync = lastSyncAt.get(sessionId) ?? 0
          const remaining = STREAM_SYNC_INTERVAL - (Date.now() - lastSync)

          if (remaining > 0) {
            if (!scheduledTasks.has(sessionId)) {
              const timer = setTimeout(() => {
                scheduledTasks.delete(sessionId)
                void runQueuedSync(sessionId).catch((error: unknown) => {
                  console.error('Cloud message sync failed:', error)
                })
              }, remaining)
              scheduledTasks.set(sessionId, timer)
            }
            return
          }
        }

        // 一次取一批消息：整段会话只读一次，队列也只读一次。
        // 逐条处理时每条都要重读整段会话、整条队列，长会话会卡到无法完成。
        const liveStream = liveStreams.has(sessionId)
        const byId = new Map(session.messages.map((message) => [message.id, message]))
        const batchItems: Array<{ messageId: string; revision: number; message: Message }> = []
        const rows: Record<string, unknown>[] = []
        let batchChars = 0

        for (const item of pending) {
          if (batchItems.length >= UPLOAD_BATCH_SIZE || batchChars >= UPLOAD_BATCH_MAX_CHARS) {
            break
          }

          const message = byId.get(item.messageId)

          // 本地消息已不存在时，清除其孤立任务。
          if (!message) {
            await db.clearMessageSyncPending(sessionId, item.messageId, item.revision)
            continue
          }

          const row = {
            ...getMessagePayload(message, liveStream),
            conversation_id: sessionId,
          }

          batchItems.push({
            messageId: item.messageId,
            revision: item.revision,
            message,
          })
          rows.push(row)
          batchChars += JSON.stringify(row).length
        }

        if (rows.length === 0) {continue}

        const { confirmed, error: batchError } = await uploadMessageRows(rows)
        const confirmedIds = new Set(confirmed)
        const uploaded = batchItems.filter((item) => confirmedIds.has(item.message.id))

        if (uploaded.length > 0) {
          // 先记下已上传，再清任务：中途失败时任务仍在队列里，下次会重传（upsert 幂等）。
          await db.markMessagesSynced(
            sessionId,
            uploaded.map((item) => item.messageId)
          )
          // revision 不一致说明上传期间消息又变了，任务保留，下一轮重传最新内容。
          await db.clearMessageSyncPendingBatch(
            sessionId,
            uploaded.map((item) => ({ messageId: item.messageId, revision: item.revision }))
          )
          lastSyncAt.set(sessionId, Date.now())
          drained += uploaded.length
          setSessionProgress(drained, drainTotal)
        }

        // 失败项仍在队列里，交给退避重试，绝不跳过。
        if (batchError) {throw batchError}

        const unconfirmed = batchItems.length - uploaded.length
        if (unconfirmed > 0) {
          throw new Error(
            `云端未确认消息写入：${batchItems
              .filter((item) => !confirmedIds.has(item.message.id))
              .slice(0, 3)
              .map((item) => item.messageId)
              .join(', ')}`
          )
        }

        retryAttempts.delete(sessionId)
      }
    } catch (error) {
      void writeSyncDiagnostic(sessionId, 'message_sync_failed', {
        error: error instanceof Error ? error.message : String(error),
      })
      scheduleSessionRetry(sessionId, error)
      throw error
    } finally {
      inFlight.delete(sessionId)

      // 仅在没有失败重试或流式定时任务时继续排空队列。
      if (
        queuedSessions.has(sessionId) &&
        !pausedSessions.has(sessionId) &&
        !retryTasks.has(sessionId) &&
        !scheduledTasks.has(sessionId)
      ) {
        void runQueuedSync(sessionId).catch((error: unknown) => {
          console.error('Cloud message sync failed:', error)
        })
      }
    }
  })()

  inFlight.set(sessionId, task)
  return task
}

/** 同步一个会话：先确保消息任务已持久化，再启动逐条上传。 */
export const syncSession = async (session: Session): Promise<void> => {
  if (!isSupabaseConfigured) {return}

  await db.ensureSessionMessagesQueued(session)
  queuedSessions.set(session.id, session)

  if (pausedSessions.has(session.id)) {return}
  await runQueuedSync(session.id)
}

/**
 * 启动时扫描持久化消息队列，恢复所有未完成上传。
 */
export const resumePendingMessageSync = async (): Promise<void> => {
  if (!isSupabaseConfigured) {return}

  const pending = await db.loadAllMessageSyncQueue()
  const sessionIds = [...new Set(pending.map((item) => item.conversationId))]

  for (const sessionId of sessionIds) {
    try {
      const session = await db.loadSession(sessionId)
      if (!session) {
        void writeSyncDiagnostic(sessionId, 'message_queue_session_missing', {
          pendingCount: pending.filter((item) => item.conversationId === sessionId).length,
        })
        continue
      }

      queuedSessions.set(sessionId, session)
      await runQueuedSync(sessionId)
    } catch (error) {
      void writeSyncDiagnostic(sessionId, 'message_queue_recovery_failed', {
        error: error instanceof Error ? error.message : String(error),
      })
      console.error('Message queue recovery failed:', error)
    }
  }
}

/** 是否存在尚未完成的云端同步。 */
export const hasPendingSessionSync = (sessionId: string): boolean =>
  inFlight.has(sessionId) ||
  queuedSessions.has(sessionId) ||
  scheduledTasks.has(sessionId) ||
  retryTasks.has(sessionId)

/** 暂停指定会话的普通同步，并等待正在执行的单条上传结束。 */
export const pauseSessionSync = async (
  sessionId: string,
): Promise<() => void> => {
  pausedSessions.add(sessionId)

  const scheduledTask = scheduledTasks.get(sessionId)
  if (scheduledTask) {
    clearTimeout(scheduledTask)
    scheduledTasks.delete(sessionId)
  }

  const retryTask = retryTasks.get(sessionId)
  if (retryTask) {
    clearTimeout(retryTask)
    retryTasks.delete(sessionId)
  }

  while (inFlight.has(sessionId)) {
    const task = inFlight.get(sessionId)
    if (!task) {break}
    try {
      await task
    } catch {
      // 失败任务仍保留在 IndexedDB，继续保持暂停。
    }
  }

  let resumed = false
  return () => {
    if (resumed) {return}
    resumed = true
    pausedSessions.delete(sessionId)

    if (queuedSessions.has(sessionId)) {
      void runQueuedSync(sessionId).catch((error: unknown) => {
        console.error('Cloud message sync failed:', error)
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
  if (!isSupabaseConfigured) {return []}
  const files = new Map<string, string>()

  for (const message of session.messages) {
    if (message.role !== 'user') {continue}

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
  if (!isSupabaseConfigured) {return []}
  const { data: authData, error: authError } = await supabase.auth.getUser()
  if (authError) {throw authError}
  if (!authData.user) {return []}

  const { data, error } = await supabase
    .from('conversations')
    .select('id,title,created_at,updated_at')
    .order('updated_at', { ascending: false })

  if (error) {throw error}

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
  /** 最近一次全量快照的时间；缺失时下次读全量 */
  fullSyncAt?: number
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
      selectionUpdatedAt: Number.isFinite(metadata.selectionUpdatedAt)
        ? Number(metadata.selectionUpdatedAt)
        : undefined,
      rootSelectionUpdatedAt: Number.isFinite(metadata.rootSelectionUpdatedAt)
        ? Number(metadata.rootSelectionUpdatedAt)
        : undefined,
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
    selectionUpdatedAt: Number.isFinite(metadata.selectionUpdatedAt)
      ? Number(metadata.selectionUpdatedAt)
      : undefined,
    rootSelectionUpdatedAt: Number.isFinite(metadata.rootSelectionUpdatedAt)
      ? Number(metadata.rootSelectionUpdatedAt)
      : undefined,
  } as Message
}

const loadCloudConversation = async (id: string) => {
  const { data: authData, error: authError } = await supabase.auth.getUser()
  if (authError) {throw authError}
  if (!authData.user) {throw new Error('请先登录云端账号')}

  const { data, error } = await supabase
    .from('conversations')
    .select('id,title,created_at,updated_at,root_message_id')
    .eq('id', id)
    .maybeSingle()

  if (error) {throw error}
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

    if (error) {throw error}
    const batch = data ?? []
    rows.push(...batch)
    if (batch.length < CLOUD_PAGE_SIZE) {break}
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
  if (!isSupabaseConfigured) {return null}

  const conversation = await loadCloudConversation(id)
  if (!conversation) {return null}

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
    // 同一次读取同时算出游标，并把「刚做过全量」记下来，
    // 之后的刷新才能放心只拉增量。
    cursor: { serverSequence, updatedAt, fullSyncAt: Date.now() },
  }
}

/** 保留原全量读取接口，供其他现有调用继续使用。 */
export const loadCloudSession = async (id: string): Promise<Session | null> => {
  const snapshot = await loadCloudSessionSnapshot(id)
  return snapshot?.session ?? null
}

/** 全量快照的最长间隔：即使一直有增量，也定期回补一次，兜住本地落盘缺失。 */
const FULL_SNAPSHOT_INTERVAL = 7 * 24 * 60 * 60 * 1000

/**
 * 刷新会话时按游标选择读取范围：
 * 有可信游标就只拉新增与近期更新的消息，刷新不再整段重新下载；
 * 没有游标、旧游标没做过全量、或距上次全量超过 7 天，才读一次全量。
 *
 * 调用方必须保证本地已存有该会话：增量结果只是变更集，不是完整历史。
 */
export const loadCloudSessionSince = async (
  id: string,
  cursor?: CloudSyncCursor
): Promise<CloudSessionSnapshot | null> => {
  if (needsFullSnapshot(cursor, Date.now(), FULL_SNAPSHOT_INTERVAL)) {
    return loadCloudSessionSnapshot(id)
  }

  return loadCloudSessionDelta(id, cursor)
}

/**
 * 有游标时只取新增消息和近期更新消息；无游标时执行一次全量初始化。
 * 两路查询按 ID 合并，防止同一条消息同时满足两个条件而重复合并。
 */
export const loadCloudSessionDelta = async (
  id: string,
  cursor?: CloudSyncCursor
): Promise<CloudSessionSnapshot | null> => {
  if (!isSupabaseConfigured) {return null}
  if (!cursor) {return loadCloudSessionSnapshot(id)}

  const conversation = await loadCloudConversation(id)
  if (!conversation) {return null}

  const [newRows, updatedRows] = await Promise.all([
    loadCloudRows(id, 'sequence', cursor),
    loadCloudRows(id, 'updated', cursor),
  ])

  const byId = new Map<string, any>()
  for (const row of newRows) {byId.set(row.id, row)}
  for (const row of updatedRows) {byId.set(row.id, row)}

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
    cursor: { serverSequence, updatedAt, fullSyncAt: cursor.fullSyncAt },
  }
}

/** 读取当前用户指定会话的云端消息序号，用于摘要覆盖范围校验。 */
export const loadCloudMessageSequences = async (
  conversationId: string
): Promise<Map<string, number>> => {
  if (!isSupabaseConfigured) {return new Map()}
  const { data: userData, error: userError } = await supabase.auth.getUser()
  if (userError) {throw userError}
  if (!userData.user) {return new Map()}

  const sequences = new Map<string, number>()
  const pageSize = 1000

  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from('messages')
      .select('id,server_sequence')
      .eq('conversation_id', conversationId)
      .order('server_sequence', { ascending: true })
      .range(from, from + pageSize - 1)

    if (error) {throw error}

    for (const row of data ?? []) {
      if (typeof row.server_sequence === 'number') {
        sequences.set(row.id, row.server_sequence)
      }
    }

    if (!data || data.length < pageSize) {break}
  }

  return sequences
}

/** 读取云端会话已有的消息 ID；补传时用它判断哪些本地消息还缺。 */
export const loadCloudMessageIds = async (
  conversationId: string
): Promise<Set<string>> => {
  const ids = new Set<string>()
  if (!isSupabaseConfigured) {return ids}

  for (let from = 0; ; from += CLOUD_PAGE_SIZE) {
    const { data, error } = await supabase
      .from('messages')
      .select('id')
      .eq('conversation_id', conversationId)
      .order('id', { ascending: true })
      .range(from, from + CLOUD_PAGE_SIZE - 1)

    if (error) {throw error}

    const batch = data ?? []
    for (const row of batch) {ids.add(String(row.id))}
    if (batch.length < CLOUD_PAGE_SIZE) {break}
  }

  return ids
}

/** 云端登录状态；offline 表示请求没能完成（断网/超时），不能当成未登录。 */
export type CloudSignInState = 'signed-in' | 'signed-out' | 'offline'

export type CloudSignIn = {
  state: CloudSignInState
  /** 已登录时的邮箱，用于设置页的诊断信息 */
  email: string
}

export const checkCloudSignIn = async (): Promise<CloudSignIn> => {
  if (!isSupabaseConfigured) {return { state: 'signed-out', email: '' }}

  try {
    const { data, error } = await supabase.auth.getUser()

    if (!error) {
      return {
        state: data.user ? 'signed-in' : 'signed-out',
        email: data.user?.email ?? '',
      }
    }

    // auth-js 把网络失败包装成 AuthRetryableFetchError；令牌过期等才算未登录。
    const retryable =
      (error as { name?: string }).name === 'AuthRetryableFetchError' ||
      (error as { status?: number }).status === 0

    return { state: retryable ? 'offline' : 'signed-out', email: '' }
  } catch {
    return { state: 'offline', email: '' }
  }
}

export type BackfillOutcome = {
  /** 本次实际写入云端的消息数 */
  uploaded: number
  /** 对比云端后仍缺失、需要上传的消息数 */
  missing: number
  /** 处理结束后仍未完成的消息数；大于 0 表示上传失败，任务仍保留在队列 */
  remaining: number
}

/**
 * 补传单个会话：先对比云端已有消息 ID，已在云端的只记为已同步，
 * 只上传本地独有（或上次没传完）的消息，最后返回仍有待重试的数量。
 *
 * 这是「手机上只存在本地 IndexedDB 的消息」的恢复入口：只要本地还在，
 * 运行一次即可补齐云端，且不会重复上传已经在云端的消息。
 */
export const backfillSession = async (
  session: Session
): Promise<BackfillOutcome> => {
  const empty: BackfillOutcome = { uploaded: 0, missing: 0, remaining: 0 }
  if (!isSupabaseConfigured) {return empty}

  // 快速路径：本地所有消息都已有上传记录、队列也空了，就不必再去问云端。
  // 这一步只读 IndexedDB，避免每次启动对每个会话都发一次查询。
  if (session.messages.length > 0) {
    const syncedIds = await db.loadSyncedMessageIds(session.id)
    const allSynced = session.messages.every((message) => syncedIds.has(message.id))

    if (allSynced) {
      const queued = await db.loadMessageSyncQueue(session.id)
      if (queued.length === 0) {
        return empty
      }
    }
  }

  const cloudIds = await loadCloudMessageIds(session.id)
  const plan = planBackfill(
    session.messages.map((message) => message.id),
    cloudIds
  )

  // 本地状态仍是 pending / streaming 的消息多半是页面被杀留下的残影，
  // 需要在云端纠正为 stopped，因此不标记为已同步，留给下面的入队逻辑。
  const unsettled = new Set(
    session.messages
      .filter(
        (message) =>
          message.role === 'assistant' &&
          (message.status === 'pending' || message.status === 'streaming')
      )
      .map((message) => message.id)
  )

  // 云端已有的消息直接标记，避免下次启动重复上传。
  await db.markMessagesSynced(
    session.id,
    plan.synced.filter((messageId) => !unsettled.has(messageId))
  )

  // 补传前先入队：缺失的消息、以及上次没传完的任务。
  await db.ensureSessionMessagesQueued(session)
  const before = (await db.loadMessageSyncQueue(session.id)).length

  if (before === 0) {
    return { uploaded: 0, missing: plan.missing.length, remaining: 0 }
  }

  await syncSession(session)

  const remaining = (await db.loadMessageSyncQueue(session.id)).length
  return {
    uploaded: Math.max(0, before - remaining),
    missing: plan.missing.length,
    remaining,
  }
}
