import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { toSessionSummary, type Session, type SessionSummary } from './types.js'

/** IndexedDB 存储结构版本；新增或调整存储、索引时递增。 */
const DB_VERSION = 17

/** 文件原件按附件的本地 id 存储，所有引用同一 id 的消息共用一份；用于缩略图、打开查看，以及没有 serverId 时补传。 */
export type StoredFile = {
  id: string
  blob: Blob
}

/** 文件引用留在摘要中，删除会话时通过索引判断原件是否仍被引用。 */
type StoredSessionSummary = SessionSummary & { fileIds: string[] }

export type StoredDraft = {
  id: string
  text: string
  attachments: { id: string; file: File; isImage: boolean }[]
}

interface ChatDB extends DBSchema {
  /** 当前使用的会话，界面读写都在这里 */
  sessions: { key: string; value: Session }
  sessionSummaries: {
    key: string
    value: StoredSessionSummary
    indexes: { fileIds: string }
  }
  /** 当前使用的文件原件 */
  files: { key: string; value: StoredFile }
  /**
   * 历史导入的暂存：导入过程中会话与原件只写入这两个存储，`sessions` / `files` 保持不变；
   * 全部校验通过后在一个事务中替换正式数据并清空暂存，失败时只清空暂存。
   */
  sessionsStaging: { key: string; value: Session }
  filesStaging: { key: string; value: StoredFile }
  /** 尚未发送的输入草稿，独立于会话记录保存 */
  drafts: { key: string; value: StoredDraft }
  /** 云端消息增量读取游标；独立于 Session/Message */
  cloudSyncCursors: {
    key: string
    value: {
      id: string
      serverSequence: number
      updatedAt: string
      /** 最近一次全量快照的时间；旧记录没有该字段，读到时按「需要全量」处理 */
      fullSyncAt?: number
    }
  }
  /** 本地已保存、仍需上传云端的会话版本 */
  cloudSyncQueue: {
    key: string
    value: { id: string; revision: number; updatedAt: number }
  }
  /** 逐消息持久化上传队列；id 使用消息 ID，保证同一消息只有一个任务。 */
  messageSyncQueue: {
    key: string
    value: {
      id: string
      messageId: string
      conversationId: string
      revision: number
      order: number
      updatedAt: number
    }
    indexes: { conversationId: string }
  }
  /**
   * 已确认写入云端的消息。启动补传时据此跳过已上传消息，
   * 避免每次刷新页面都把全部历史重新 upsert 一遍（手机上尤其致命）。
   */
  messageSyncState: {
    key: string
    value: {
      id: string
      messageId: string
      conversationId: string
      syncedAt: number
    }
    indexes: { conversationId: string }
  }
}

let dbPromise: Promise<IDBPDatabase<ChatDB>> | null = null

const storedSummary = (session: Session): StoredSessionSummary => ({
  ...toSessionSummary(session),
  fileIds: [
    ...new Set(
      session.messages.flatMap((message) =>
        message.role === 'user' ? message.files.map((file) => file.id) : []
      )
    ),
  ],
})

const abortTransaction = (tx: { abort(): void }) => {
  try {
    tx.abort()
  } catch {
    // 事务已因请求失败中止。
  }
}

// 每个操作拿到连接后立即创建事务；IndexedDB 按创建顺序执行范围重叠的事务，读取总能看到之前发起的写入。
const getDB = () =>
  (dbPromise ??= openDB<ChatDB>('chat-demo', DB_VERSION, {
    upgrade(db, _oldVersion, _newVersion, tx) {
      // 初始化当前格式需要的存储与索引，不迁移旧消息。
      for (const name of ['sessions', 'files', 'sessionsStaging', 'filesStaging'] as const) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: 'id' })
        }
      }
      if (!db.objectStoreNames.contains('drafts')) {
        db.createObjectStore('drafts', { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains('cloudSyncCursors')) {
        db.createObjectStore('cloudSyncCursors', { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains('cloudSyncQueue')) {
        db.createObjectStore('cloudSyncQueue', { keyPath: 'id' })
      }
      const messageSyncQueue = db.objectStoreNames.contains('messageSyncQueue')
        ? tx.objectStore('messageSyncQueue')
        : db.createObjectStore('messageSyncQueue', { keyPath: 'id' })
      if (!messageSyncQueue.indexNames.contains('conversationId')) {
        messageSyncQueue.createIndex('conversationId', 'conversationId')
      }
      const messageSyncState = db.objectStoreNames.contains('messageSyncState')
        ? tx.objectStore('messageSyncState')
        : db.createObjectStore('messageSyncState', { keyPath: 'id' })
      if (!messageSyncState.indexNames.contains('conversationId')) {
        messageSyncState.createIndex('conversationId', 'conversationId')
      }
      const summaries = db.objectStoreNames.contains('sessionSummaries')
        ? tx.objectStore('sessionSummaries')
        : db.createObjectStore('sessionSummaries', { keyPath: 'id' })
      if (!summaries.indexNames.contains('fileIds')) {
        summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
      }
    },
  }).catch((error: unknown) => {
    // 打开失败后允许界面重试，避免一直复用已拒绝的 Promise。
    dbPromise = null
    throw error
  }))


/** 读取会话的云端增量游标；不存在表示需要首次全量读取。 */
export const getCloudSyncCursor = async (
  id: string
): Promise<{ serverSequence: number; updatedAt: string; fullSyncAt?: number } | undefined> => {
  const value = await (await getDB()).get('cloudSyncCursors', id)
  return value
    ? {
        serverSequence: value.serverSequence,
        updatedAt: value.updatedAt,
        fullSyncAt: value.fullSyncAt,
      }
    : undefined
}

/** 只有会话及附件成功落盘后才调用，避免游标领先于本地数据。 */
export const saveCloudSyncCursor = async (
  id: string,
  cursor: { serverSequence: number; updatedAt: string; fullSyncAt?: number }
): Promise<void> => {
  await (await getDB()).put('cloudSyncCursors', { id, ...cursor })
}

/**
 * 标记会话需要上传。revision 单调递增，用于防止旧上传完成时清除新任务。
 */
export const markCloudSyncPending = async (id: string): Promise<number> => {
  const tx = (await getDB()).transaction('cloudSyncQueue', 'readwrite')
  const store = tx.objectStore('cloudSyncQueue')
  const current = await store.get(id)
  const revision = (current?.revision ?? 0) + 1
  await store.put({ id, revision, updatedAt: Date.now() })
  await tx.done
  return revision
}

/** 读取当前待上传版本 */
export const getCloudSyncPendingRevision = async (
  id: string
): Promise<number | undefined> =>
  (await (await getDB()).get('cloudSyncQueue', id))?.revision

/** 只清除上传开始时对应的版本；期间若产生新修改则保留队列项 */
export const clearCloudSyncPending = async (
  id: string,
  revision: number
): Promise<void> => {
  const tx = (await getDB()).transaction('cloudSyncQueue', 'readwrite')
  const store = tx.objectStore('cloudSyncQueue')
  const current = await store.get(id)
  if (current?.revision === revision) {
    await store.delete(id)
  }
  await tx.done
}

/** 启动时读取持久化队列 */
export const loadCloudSyncPendingIds = async (): Promise<string[]> =>
  (await (await getDB()).getAllKeys('cloudSyncQueue')).map(String)

/** 单条消息的持久化待同步任务。 */
export type MessageSyncQueueItem = {
  id: string
  messageId: string
  conversationId: string
  revision: number
  order: number
  updatedAt: number
}

const messageQueueKey = (conversationId: string, messageId: string) =>
  JSON.stringify([conversationId, messageId])

const normalizeMessageQueueItem = (
  item: MessageSyncQueueItem
): MessageSyncQueueItem => ({
  ...item,
  messageId: item.messageId ?? item.id,
  id: messageQueueKey(item.conversationId, item.messageId ?? item.id),
})

/** 按会话读取任务，并按本地消息创建顺序排列。 */
const migrateLegacyQueueItems = async (
  items: MessageSyncQueueItem[]
): Promise<MessageSyncQueueItem[]> => {
  const legacy = items.filter((item) =>
    !item.messageId || item.id !== messageQueueKey(item.conversationId, item.messageId)
  )
  if (legacy.length === 0) {return items.map(normalizeMessageQueueItem)}

  const tx = (await getDB()).transaction('messageSyncQueue', 'readwrite')
  const store = tx.objectStore('messageSyncQueue')

  try {
    for (const item of legacy) {
      const normalized = normalizeMessageQueueItem(item)
      const existing = await store.get(normalized.id)
      if (!existing) {await store.put(normalized)}
      if (item.id !== normalized.id) {await store.delete(item.id)}
    }
    await tx.done
  } catch (error) {
    abortTransaction(tx)
    throw error
  }

  return items.map(normalizeMessageQueueItem)
}

/** 按会话读取任务，并按本地消息创建顺序排列。 */
export const loadMessageSyncQueue = async (
  conversationId: string
): Promise<MessageSyncQueueItem[]> => {
  const items = await (await getDB()).getAllFromIndex(
    'messageSyncQueue',
    'conversationId',
    conversationId
  )
  return (await migrateLegacyQueueItems(items))
    .sort((a, b) => a.order - b.order || a.updatedAt - b.updatedAt)
}

/** 读取全部尚未完成的消息上传任务，用于启动恢复。 */
export const loadAllMessageSyncQueue = async (): Promise<MessageSyncQueueItem[]> => {
  const items = await (await getDB()).getAll('messageSyncQueue')
  return (await migrateLegacyQueueItems(items))
    .sort((a, b) => a.order - b.order || a.updatedAt - b.updatedAt)
}

/**
 * 启动恢复：旧版本已有的本地消息逐条补入队列，不覆盖已有任务版本。
 * 已确认上传过的消息（messageSyncState 中存在）不再入队，避免每次启动重传全部历史；
 * 内容变化由 saveSession 的差异检测入队，不依赖这里兜底。
 */
export const ensureSessionMessagesQueued = async (
  session: Session
): Promise<void> => {
  const tx = (await getDB()).transaction(
    ['messageSyncQueue', 'messageSyncState'],
    'readwrite'
  )
  const store = tx.objectStore('messageSyncQueue')
  const syncedIds = new Set(
    (
      await tx.objectStore('messageSyncState').index('conversationId').getAll(session.id)
    ).map((item) => item.messageId)
  )
  await Promise.all([
    (async () => {
      try {
        for (let order = 0; order < session.messages.length; order += 1) {
          const message = session.messages[order]
          const key = messageQueueKey(session.id, message.id)
          let current = await store.get(key)

          if (!current) {
            const legacy = await store.get(message.id)
            if (legacy?.conversationId === session.id) {
              await store.put({
                ...normalizeMessageQueueItem(legacy),
                id: key,
                messageId: message.id,
              })
              if (legacy.id !== key) {await store.delete(legacy.id)}
              current = await store.get(key)
            }
          }

          // 已在云端的消息无需重复入队；待改动的消息由 saveSession 负责入队。
          if (!current && syncedIds.has(message.id)) {continue}

          if (!current) {
            await store.put({
              id: key,
              messageId: message.id,
              conversationId: session.id,
              revision: 1,
              order,
              updatedAt: Date.now(),
            })
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 云端已确认的消息 ID；补传前读取，用于跳过已在云端的消息。 */
export const loadSyncedMessageIds = async (
  conversationId: string
): Promise<Set<string>> =>
  new Set(
    (
      await (await getDB()).getAllFromIndex(
        'messageSyncState',
        'conversationId',
        conversationId
      )
    ).map((item) => item.messageId)
  )

/** 记录一批已确认写入云端的消息，供后续启动跳过重复上传。 */
export const markMessagesSynced = async (
  conversationId: string,
  messageIds: readonly string[]
): Promise<void> => {
  if (messageIds.length === 0) {return}

  const tx = (await getDB()).transaction('messageSyncState', 'readwrite')
  const store = tx.objectStore('messageSyncState')
  const syncedAt = Date.now()
  await Promise.all([
    (async () => {
      try {
        for (const messageId of messageIds) {
          await store.put({
            id: messageQueueKey(conversationId, messageId),
            messageId,
            conversationId,
            syncedAt,
          })
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 会话已不存在时清理遗留上传任务，避免每次启动重复读取孤儿任务。 */
export const clearMessageSyncQueue = async (
  conversationId: string
): Promise<void> => {
  const tx = (await getDB()).transaction('messageSyncQueue', 'readwrite')
  const store = tx.objectStore('messageSyncQueue')
  const keys = await store.index('conversationId').getAllKeys(conversationId)
  await Promise.all([
    (async () => {
      try {
        for (const key of keys) {
          await store.delete(key)
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 仅在云端确认成功后调用；revision 不一致时保留更新后的任务。 */
export const clearMessageSyncPending = async (
  conversationId: string,
  messageId: string,
  revision: number
): Promise<boolean> => {
  const tx = (await getDB()).transaction('messageSyncQueue', 'readwrite')
  const store = tx.objectStore('messageSyncQueue')
  const id = messageQueueKey(conversationId, messageId)
  let current = await store.get(id)

  if (!current) {
    const legacy = await store.get(messageId)
    if (legacy?.conversationId === conversationId) {current = legacy}
  }

  const cleared = current?.revision === revision
  if (current && cleared) {
    await store.delete(current.id)
  }
  await tx.done
  return cleared
}

/**
 * 批量清除已确认上传的任务；逐条比对 revision，
 * 上传期间消息又改过（revision 变大）的任务保留，下一轮重传最新内容。
 */
export const clearMessageSyncPendingBatch = async (
  conversationId: string,
  entries: readonly { messageId: string; revision: number }[]
): Promise<void> => {
  if (entries.length === 0) {return}

  const tx = (await getDB()).transaction('messageSyncQueue', 'readwrite')
  const store = tx.objectStore('messageSyncQueue')
  await Promise.all([
    (async () => {
      try {
        for (const entry of entries) {
          const id = messageQueueKey(conversationId, entry.messageId)
          const current = await store.get(id)
          if (current && current.revision === entry.revision) {
            await store.delete(current.id)
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

export const loadSessionSummaries = async (): Promise<SessionSummary[]> =>
  (await (await getDB()).getAll('sessionSummaries')).map(toSessionSummary)

export const loadSession = async (id: string): Promise<Session | undefined> =>
  (await getDB()).get('sessions', id)

export const saveSession = async (
  session: Session,
  files: StoredFile[] = [],
  cursor?: { serverSequence: number; updatedAt: string; fullSyncAt?: number },
  queueForCloudSync = false
): Promise<void> => {
  const summary = storedSummary(session)
  const tx = (await getDB()).transaction(
    ['sessions', 'sessionSummaries', 'files', 'cloudSyncCursors', 'cloudSyncQueue', 'messageSyncQueue'],
    'readwrite'
  )
  await Promise.all([
    (async () => {
      try {
        for (const file of files) {
          await tx.objectStore('files').put(file)
        }
        const sessions = tx.objectStore('sessions')
        const previousSession = await sessions.get(session.id)
        await sessions.put(session)
        await tx.objectStore('sessionSummaries').put(summary)
        if (cursor) {
          await tx.objectStore('cloudSyncCursors').put({ id: session.id, ...cursor })
        }
        if (queueForCloudSync) {
          const queue = tx.objectStore('messageSyncQueue')
          const previousMessages = new Map(
            (previousSession?.messages ?? []).map((message) => [message.id, message])
          )

          for (let order = 0; order < session.messages.length; order += 1) {
            const message = session.messages[order]
            const previous = previousMessages.get(message.id)

            if (!previous || JSON.stringify(previous) !== JSON.stringify(message)) {
              const key = messageQueueKey(session.id, message.id)
              let current = await queue.get(key)

              if (!current) {
                const legacy = await queue.get(message.id)
                if (legacy?.conversationId === session.id) {
                  current = legacy
                  await queue.delete(legacy.id)
                }
              }

              await queue.put({
                id: key,
                messageId: message.id,
                conversationId: session.id,
                revision: (current?.revision ?? 0) + 1,
                order,
                updatedAt: Date.now(),
              })
            }
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 未打开的会话也可重命名，只读取该会话，原子更新详情和列表。 */
export const renameSession = async (id: string, title: string): Promise<void> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const sessions = tx.objectStore('sessions')
        const session = await sessions.get(id)
        if (session) {
          session.title = title
          await sessions.put(session)
          await tx.objectStore('sessionSummaries').put(storedSummary(session))
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 删除会话，仅清理已无会话引用的本地原件；远端文件不删。 */
export const deleteSession = async (sessionId: string): Promise<void> => {
  const tx = (await getDB()).transaction(
    [
      'sessions',
      'sessionSummaries',
      'files',
      'cloudSyncCursors',
      'cloudSyncQueue',
      'messageSyncQueue',
      'messageSyncState',
    ],
    'readwrite'
  )
  await Promise.all([
    (async () => {
      try {
        const summaries = tx.objectStore('sessionSummaries')
        const summary = await summaries.get(sessionId)
        await tx.objectStore('sessions').delete(sessionId)
        await summaries.delete(sessionId)
        await tx.objectStore('cloudSyncCursors').delete(sessionId)
        await tx.objectStore('cloudSyncQueue').delete(sessionId)
        const pendingMessageIds = await tx.objectStore('messageSyncQueue')
          .index('conversationId')
          .getAllKeys(sessionId)
        for (const messageId of pendingMessageIds) {
          await tx.objectStore('messageSyncQueue').delete(messageId)
        }
        const syncedKeys = await tx.objectStore('messageSyncState')
          .index('conversationId')
          .getAllKeys(sessionId)
        for (const key of syncedKeys) {
          await tx.objectStore('messageSyncState').delete(key)
        }
        for (const id of summary?.fileIds ?? []) {
          if ((await summaries.index('fileIds').count(id)) === 0) {
            await tx.objectStore('files').delete(id)
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

const putFiles = async (store: 'files' | 'filesStaging', files: StoredFile[]) => {
  const tx = (await getDB()).transaction(store, 'readwrite')
  await Promise.all([...files.map((file) => tx.store.put(file)), tx.done])
}

export const saveFiles = (files: StoredFile[]): Promise<void> => putFiles('files', files)

export const loadFile = async (id: string): Promise<Blob | undefined> =>
  (await (await getDB()).get('files', id))?.blob

/** 清空导入暂存：开始导入前清除上次中断（如关闭页面）遗留的数据，导入失败后清除本次写入。 */
export const clearStaging = async (): Promise<void> => {
  const tx = (await getDB()).transaction(['sessionsStaging', 'filesStaging'], 'readwrite')
  await Promise.all([
    tx.objectStore('sessionsStaging').clear(),
    tx.objectStore('filesStaging').clear(),
    tx.done,
  ])
}

export const addStagingSession = async (session: Session): Promise<void> => {
  await (await getDB()).add('sessionsStaging', session)
}

export const saveStagingFiles = (files: StoredFile[]): Promise<void> =>
  putFiles('filesStaging', files)

/** 图片位于会话 JSON 之后；全部读完后回填具体 MIME，保留归档给出的 isImage 标识。 */
export const updateStagingFileTypes = async (types: ReadonlyMap<string, string>): Promise<void> => {
  const tx = (await getDB()).transaction('sessionsStaging', 'readwrite')
  await Promise.all([
    (async () => {
      for (let cursor = await tx.store.openCursor(); cursor; cursor = await cursor.continue()) {
        const session = cursor.value
        let changed = false
        for (const message of session.messages) {
          if (message.role !== 'user') {
            continue
          }
          for (const file of message.files) {
            const type = types.get(file.id) ?? ''
            if (file.mimeType !== type) {
              file.mimeType = type
              changed = true
            }
          }
        }
        if (changed) {
          await cursor.update(session)
        }
      }
    })(),
    tx.done,
  ])
}

/**
 * 导入完成后用暂存替换正式数据：同一事务中替换会话、摘要和原件，并清空暂存。
 * 逐条游标复制，同一时间只读取一条记录；事务失败时整体回滚，正式数据不变。
 */
export const commitStaging = async (): Promise<SessionSummary[]> => {
  const summaries: SessionSummary[] = []
  const tx = (await getDB()).transaction(
    [
      'sessions',
      'sessionSummaries',
      'files',
      'sessionsStaging',
      'filesStaging',
      'cloudSyncCursors',
      'messageSyncQueue',
      'messageSyncState',
    ],
    'readwrite'
  )
  const move = async (from: 'sessionsStaging' | 'filesStaging', to: 'sessions' | 'files') => {
    try {
      const target = tx.objectStore(to)
      await target.clear()
      if (to === 'sessions') {
        await tx.objectStore('sessionSummaries').clear()
        await tx.objectStore('cloudSyncCursors').clear()
        await tx.objectStore('messageSyncQueue').clear()
        // 导入的数据是全新的本地记录，之前的上传记录不再适用。
        await tx.objectStore('messageSyncState').clear()
      }
      for (
        let cursor = await tx.objectStore(from).openCursor();
        cursor;
        cursor = await cursor.continue()
      ) {
        await target.put(cursor.value)
        if (to === 'sessions') {
          const summary = storedSummary(cursor.value as Session)
          await tx.objectStore('sessionSummaries').put(summary)
          summaries.push(toSessionSummary(summary))
        }
      }
      await tx.objectStore(from).clear()
    } catch (error) {
      // 同步抛出的错误不会让事务自动回滚，需显式中止，避免只提交清空和部分移入。
      abortTransaction(tx)
      throw error
    }
  }
  await Promise.all([move('sessionsStaging', 'sessions'), move('filesStaging', 'files'), tx.done])
  // 直接返回本次提交的列表，调用方无需在替换成功后再发起可能失败的读取。
  return summaries
}

/** 本地存储失败不打断对话，只在控制台留痕 */
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[storage] ${action} failed`, error)
}


const draftKey = (sessionId: string | null) =>
  sessionId === null ? '__new_chat_draft__' : `session:${sessionId}`

export const loadDrafts = async (): Promise<StoredDraft[]> =>
  (await (await getDB()).getAll('drafts'))

export const saveDraft = async (
  sessionId: string | null,
  draft: Omit<StoredDraft, 'id'>
): Promise<void> => {
  await (await getDB()).put('drafts', { ...draft, id: draftKey(sessionId) })
}

export const deleteDraft = async (sessionId: string | null): Promise<void> => {
  await (await getDB()).delete('drafts', draftKey(sessionId))
}

export const clearDrafts = async (): Promise<void> => {
  await (await getDB()).clear('drafts')
}
