import { prepareConversationContext } from './contextSummary.js'
import { create } from 'zustand'
import { createId } from '../../utils/id.js'
import { ApiError, streamMessage } from '../api/client.js'
import type { ChatModel, CreateMessageRequest } from '../api/types.js'
import { extractFileIds, getFileErrorCode, isRetryableApiError } from '../api/errors.js'
import { cancelUpload, describeUploadError, uploadAttachment, useUploads } from '../attachments.js'
import { useSettings } from '../settings.js'
import { appendBranch, getVisibleMessages, normalizeSession, selectVersion } from './branches.js'
import * as db from './db.js'
import {
  clearAllDrafts,
  clearDraft,
  clearSentDraftIfUnchanged,
  getDraft,
  prepareDraftMessage,
  restoreDrafts,
} from './drafts.js'
import { createLatestReminder } from './latestReminder.js'
import {
  applyEvent,
  canContinueReply,
  getContextRounds,
  settleReply,
  toRequestMessages,
} from './reply.js'
import {
  toSessionSummary,
  type AssistantMessage,
  type FileAttachment,
  type Message,
  type Session,
  type SessionSummary,
  type UserMessage,
} from './types.js'
import {
  backfillSession,
  checkCloudSignIn,
  pauseSessionSync,
  setSessionStreaming,
  syncSession,
  loadCloudSessionSummaries,
  loadCloudSessionSnapshot,
  loadCloudSessionSince,
  loadCloudSessionFiles,
  resumePendingMessageSync } from '../supabase/sync.js'
import {
  beginCloudSync,
  finishCloudSync,
  reportCloudSyncProgress,
  resetCloudSync,
  setCloudSyncContext,
} from '../supabase/syncStatus.js'
import { isSupabaseConfigured } from '../supabase/client.js'

/** deepseek-flash 同时支持深度思考与图片输入 */
const MODEL: ChatModel = 'deepseek-flash'
/** 所有生成请求统一携带的助手身份说明 */
const SYSTEM_PROMPT = '该助手为DeepSeek，由深度求索公司创造。'
/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5
/** 安全审核固定开启，所有请求都走扩展模式 */
const SAFETY_CHECK = { level: 'high' } as const
/** 服务端判定 file_id 失效后，重新补传并重发的最多次数（不含首次请求） */
const FILE_RETRY_LIMIT = 2
/** 退避基数，第 n 次重试等待 2^n 倍；连续失败达到上限就放弃，把原始报错展示出来 */
const FILE_RETRY_BASE_DELAY = 1000

/** 阅读链接始终开启，智能搜索开关控制是否另行声明搜索工具（含边想边搜）。 */
const serverTools = (search: boolean): CreateMessageRequest['tools'] => {
  const tools: CreateMessageRequest['tools'] = [
    { type: 'deepseek_read_url', name: 'deepseek_read_url' },
  ]
  if (search) {
    tools.push({ type: 'deepseek_web_search', name: 'deepseek_web_search' })
  }
  return tools
}

/** 允许自动补标题的请求；手动重命名后取消本轮标题写入，包含主动清空标题的情况。 */
const titleRequests = new Set<AbortController>()

type ChatState = {
  ready: boolean
  initError: boolean
  /** 历史导入或全部删除期间锁定交互，提交成功前仍展示原有记录。 */
  importingHistory: boolean
  /** 仅列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  sessionSaveErrors: Record<string, boolean>
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  /** 正在生成回复的会话 */
  streaming: Record<string, AbortController>
}

export const useChatStore = create<ChatState>(() => ({
  ready: false,
  initError: false,
  importingHistory: false,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  activeId: null,
  streaming: {},
}))

const { getState: get, setState: set } = useChatStore

const sortSessions = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)

const getSession = (id: string) => {
  const cache = get().sessionCache
  return Object.hasOwn(cache, id) ? cache[id] : undefined
}

const getStreamController = (id: string) => {
  const streams = get().streaming
  return Object.hasOwn(streams, id) ? streams[id] : undefined
}

const sameSummary = (a: SessionSummary, b: SessionSummary) =>
  a.title === b.title && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt

const sessionAccess = new Map<string, number>()
const unsavedSessions = new Set<string>()
/** 保存失败时保留原件，重试成功后才释放。 */
const pendingFiles = new Map<string, db.StoredFile[]>()
const sessionSaveTasks = new Map<string, Promise<void>>()
const sessionSaveRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
const sessionSaveRetryAttempts = new Map<string, number>()
const sessionSaveRequestedVersions = new Map<string, number>()
const sessionSaveCallbacks = new Map<
  string,
  Array<{ version: number; callback: () => void }>
>()
const SESSION_SAVE_RETRY_BASE_DELAY = 5000
const SESSION_SAVE_RETRY_MAX_DELAY = 60000

const deletingSessions = new Set<string>()
const deletionTasks = new Set<Promise<boolean>>()
const streamFlushes = new Map<string, () => void>()
let accessSequence = 0
let historyEpoch = 0
let initTask: Promise<void> | undefined
const sessionLoads = new Map<string, { promise: Promise<void> }>()

const touchSession = (id: string) => sessionAccess.set(id, ++accessSequence)

const trimSessionCache = () => {
  const state = get()
  const ids = Object.keys(state.sessionCache)
  if (ids.length <= SESSION_CACHE_LIMIT) {
    return
  }
  const removable = ids
    .filter(
      (id) =>
        id !== state.activeId &&
        !Object.hasOwn(state.streaming, id) &&
        !unsavedSessions.has(id) &&
        !deletingSessions.has(id)
    )
    .sort((a, b) => (sessionAccess.get(a) ?? 0) - (sessionAccess.get(b) ?? 0))
  const evicted = new Set(removable.slice(0, ids.length - SESSION_CACHE_LIMIT))
  for (const id of evicted) {
    sessionAccess.delete(id)
  }
  if (evicted.size > 0) {
    set({
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([id]) => !evicted.has(id))
      ),
    })
  }
}

const updateSession = (id: string, update: (session: Session) => Session) =>
  set((state) => {
    const previous = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
    if (!previous) {
      return state
    }
    const session = update(previous)
    if (session === previous) {
      return state
    }
    return {
      sessionCache: { ...state.sessionCache, [id]: session },
      sessions: sameSummary(previous, session)
        ? state.sessions
        : sortSessions(
            state.sessions.map((summary) =>
              summary.id === id ? toSessionSummary(session) : summary
            )
          ),
    }
  })

const updateReply = (sessionId: string, reply: AssistantMessage) =>
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.id === reply.id
        ? { ...reply, parentId: message.parentId, selectedChildId: message.selectedChildId }
        : message
    ),
  }))


const clearSessionSaveRetry = (sessionId: string) => {
  const timer = sessionSaveRetryTimers.get(sessionId)
  if (timer !== undefined) {
    clearTimeout(timer)
    sessionSaveRetryTimers.delete(sessionId)
  }
}

const clearAllSessionSaveRetries = () => {
  for (const id of sessionSaveRetryTimers.keys()) {
    clearSessionSaveRetry(id)
  }
}

const scheduleSessionSaveRetry = (sessionId: string, epoch: number) => {
  if (
    epoch !== historyEpoch ||
    get().importingHistory ||
    deletingSessions.has(sessionId) ||
    sessionSaveRetryTimers.has(sessionId)
  ) return

  const attempt = sessionSaveRetryAttempts.get(sessionId) ?? 0
  const delay = Math.min(
    SESSION_SAVE_RETRY_BASE_DELAY * 2 ** attempt,
    SESSION_SAVE_RETRY_MAX_DELAY
  )
  sessionSaveRetryAttempts.set(sessionId, attempt + 1)

  const timer = setTimeout(() => {
    sessionSaveRetryTimers.delete(sessionId)
    if (
      epoch !== historyEpoch ||
      get().importingHistory ||
      deletingSessions.has(sessionId) ||
      !getSession(sessionId)
    ) return
    startSessionSave(sessionId)
  }, delay)

  sessionSaveRetryTimers.set(sessionId, timer)
}

const startSessionSave = (sessionId: string) => {
  if (
    sessionSaveTasks.has(sessionId) ||
    deletingSessions.has(sessionId) ||
    get().importingHistory ||
    !getSession(sessionId)
  ) return

  clearSessionSaveRetry(sessionId)
  const epoch = historyEpoch

  let task!: Promise<void>
  task = (async () => {
    try {
      while (
        epoch === historyEpoch &&
        !get().importingHistory &&
        !deletingSessions.has(sessionId)
      ) {
        const snapshot = getSession(sessionId)
        if (!snapshot) return

        const version = sessionSaveRequestedVersions.get(sessionId) ?? 0
        const files = pendingFiles.get(sessionId)

        try {
          await db.saveSession(snapshot, files, undefined, true)
        } catch (error) {
          db.reportStorageError('save session')(error)

          if (epoch === historyEpoch && getSession(sessionId)) {
            set((state) => ({
              sessionSaveErrors: { ...state.sessionSaveErrors, [sessionId]: true },
            }))
            scheduleSessionSaveRetry(sessionId, epoch)
          }
          return
        }

        if (
          epoch !== historyEpoch ||
          get().importingHistory ||
          deletingSessions.has(sessionId) ||
          !getSession(sessionId)
        ) return

        if (pendingFiles.get(sessionId) === files) {
          pendingFiles.delete(sessionId)
        }

        const callbacks = sessionSaveCallbacks.get(sessionId) ?? []
        const completed = callbacks.filter((item) => item.version <= version)
        const remaining = callbacks.filter((item) => item.version > version)

        if (remaining.length > 0) {
          sessionSaveCallbacks.set(sessionId, remaining)
        } else {
          sessionSaveCallbacks.delete(sessionId)
        }

        for (const item of completed) {
          try {
            item.callback()
          } catch (error) {
            console.error('Post-save callback failed:', error)
          }
        }

        const latestSession = getSession(sessionId)
        const latestVersion = sessionSaveRequestedVersions.get(sessionId) ?? 0

        if (latestSession === snapshot && latestVersion === version) {
          unsavedSessions.delete(sessionId)
          sessionSaveRetryAttempts.delete(sessionId)

          set((state) => ({
            sessionSaveErrors: Object.fromEntries(
              Object.entries(state.sessionSaveErrors).filter(([id]) => id !== sessionId)
            ),
          }))

          trimSessionCache()

          void syncSession(snapshot).catch((error: unknown) => {
            console.error('Cloud sync failed:', error)
          })
          return
        }
      }
    } finally {
      if (sessionSaveTasks.get(sessionId) === task) {
        sessionSaveTasks.delete(sessionId)
      }
    }
  })()

  sessionSaveTasks.set(sessionId, task)
}

const persist = (sessionId: string, onSaved?: () => void) => {
  if (!getSession(sessionId)) return

  unsavedSessions.add(sessionId)

  if (deletingSessions.has(sessionId) || get().importingHistory) return

  const version = (sessionSaveRequestedVersions.get(sessionId) ?? 0) + 1
  sessionSaveRequestedVersions.set(sessionId, version)

  if (onSaved) {
    const callbacks = sessionSaveCallbacks.get(sessionId) ?? []
    callbacks.push({ version, callback: onSaved })
    sessionSaveCallbacks.set(sessionId, callbacks)
  }

  clearSessionSaveRetry(sessionId)
  startSessionSave(sessionId)
}

export const retrySaveSessions = () => {
  if (!get().importingHistory) {
    Array.from(unsavedSessions).forEach((id) => persist(id))
  }
}

/** 离开前先合并尚未绘制的增量；隐藏期间浏览器可能暂停动画帧。 */
export const bindChatPersistence = () => {
  const save = () => {
    if (get().importingHistory) {
      return
    }
    for (const [id, flush] of streamFlushes) {
      flush()
      persist(id)
    }
    for (const id of unsavedSessions) {
      if (!streamFlushes.has(id)) {
        persist(id)
      }
    }
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      save()
    }
  }
  // 手机断网时补传会跳过，恢复网络后立刻重试一次。
  const onOnline = () => {
    void backfillLocalSessions()
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', save)
  window.addEventListener('online', onOnline)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', save)
    window.removeEventListener('online', onOnline)
  }
}

/** 按当前开关创建回复：深度思考对应 thinking，智能搜索控制 deepseek_web_search。 */
const createReply = (): AssistantMessage => {
  const { thinking, search } = useSettings.getState()
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model: MODEL,
    thinking,
    search,
    prefix: true,
    status: 'pending',
    blocks: [],
  }
}

/** 仍在生成中的回复（页面关闭或导出时未结束）按「已停止」处理 */
const settleInterrupted = (session: Session): Session => {
  if (
    !session.messages.some(
      (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
    )
  ) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((m) =>
      m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
        ? settleReply(m, 'stopped', session.updatedAt)
        : m
    ),
  }
}

/** 正在运行的补传任务；同一时间只跑一个，避免重复查询云端。 */
let backfillTask: Promise<void> | null = null

/**
 * 把本地会话补传云端：最近的会话优先，逐个对比云端已有的消息 ID，
 * 只上传真正缺失（或上次没传完）的消息，已在云端的只记为已同步。
 *
 * 这是「消息只存在手机本地 IndexedDB」的恢复入口：启动、登录成功、
 * 以及设置里的「立即上传本地记录」都走这里，刷新页面不会丢进度。
 */
export const backfillLocalSessions = (): Promise<void> => {
  if (!isSupabaseConfigured) {
    return Promise.resolve()
  }
  if (backfillTask) {
    return backfillTask
  }

  const epoch = historyEpoch
  backfillTask = (async () => {
    let skipped = false
    let firstError = ''

    try {
      const signIn = await checkCloudSignIn()
      setCloudSyncContext({ signIn: signIn.state, email: signIn.email })

      // 诊断信息先填好：手机打不开控制台，只能靠设置页看到这些数字。
      const summaries = await db.loadSessionSummaries()
      const pending = await db.loadAllMessageSyncQueue()
      setCloudSyncContext({
        localSessions: summaries.length,
        pendingMessages: pending.length,
      })

      // 未登录时上传只会全部失败，等登录成功后 refreshCloudSessions 会再触发。
      if (signIn.state === 'signed-out') {
        skipped = true
        resetCloudSync()
        return
      }

      // 断网时不逐个会话查询云端；保留队列的退避重试，网络恢复后由 online 事件重新补传。
      if (signIn.state === 'offline') {
        skipped = true
        resetCloudSync()
        await resumePendingMessageSync()
        return
      }

      try {
        setCloudSyncContext({
          cloudSessions: (await loadCloudSessionSummaries()).length,
        })
      } catch (error) {
        console.error('Cloud session count failed:', error)
      }

      // 最近的会话排在最前：手机被切到后台或页面被挂起时，新消息已经传完。
      const ordered = [...summaries].sort((a, b) => b.updatedAt - a.updatedAt)
      beginCloudSync(ordered.length)

      for (const summary of ordered) {
        if (epoch !== historyEpoch || get().importingHistory) {
          skipped = true
          return
        }

        const id = summary.id
        const busy = () =>
          deletingSessions.has(id) ||
          unsavedSessions.has(id) ||
          Boolean(getStreamController(id))

        let sessionUploaded = 0
        let sessionRemaining = 0

        if (!busy()) {
          try {
            const session = getSession(id) ?? (await db.loadSession(id))

            if (session && !busy() && epoch === historyEpoch && !get().importingHistory) {
              const outcome = await backfillSession(session)
              sessionUploaded = outcome.uploaded
              sessionRemaining = outcome.remaining
            }
          } catch (error) {
            // 单个会话失败不影响其他会话；失败的消息仍留在本地队列里等待重试。
            firstError ||= error instanceof Error ? error.message : String(error)
            console.error(`Cloud backfill failed (${id}):`, error)
          }
        }

        reportCloudSyncProgress({
          completed: 1,
          uploaded: sessionUploaded,
          remaining: sessionRemaining,
        })
      }

      // 顺带清理没有对应本地会话的遗留上传任务。
      await resumePendingMessageSync()
    } catch (error) {
      firstError ||= error instanceof Error ? error.message : String(error)
      console.error('Cloud backfill failed:', error)
    } finally {
      if (skipped) {
        // 未登录或中途放弃：不留下「正在上传」的假状态。
        resetCloudSync()
      } else {
        finishCloudSync(firstError)
      }
      backfillTask = null
      if (firstError) {
        console.error('Cloud backfill finished with errors:', firstError)
      }
    }
  })()

  return backfillTask
}

export const initChat = (): Promise<void> => {
  if (get().ready) {
    return Promise.resolve()
  }
  if (initTask) {
    return initTask
  }
  const epoch = historyEpoch
  set({ initError: false })
  initTask = (async () => {
    try {
      // 草稿恢复失败不能阻断会话启动。
      await restoreDrafts().catch(db.reportStorageError('restore input drafts'))
      const localSummaries = await db.loadSessionSummaries()
      let summaries = localSummaries

      // 云端读取失败不影响本地聊天启动。
      try {
        const cloudSummaries = await loadCloudSessionSummaries()
        const merged = new Map(localSummaries.map((item) => [item.id, item]))

        // 本地摘要优先；只把云端独有的会话补进列表。
        for (const item of cloudSummaries) {
          if (!merged.has(item.id)) {
            merged.set(item.id, item)
          }
        }
        summaries = [...merged.values()]
      } catch (error) {
        console.error('Cloud session list load failed:', error)
      }

      if (epoch === historyEpoch) {
        set({ ready: true, sessions: sortSessions(summaries) })
        // 后台补传本地会话（最近的优先），不阻塞聊天界面启动。
        void backfillLocalSessions()
      }
    } catch (error) {
      if (epoch === historyEpoch) {
        set({ initError: true })
        db.reportStorageError('read local sessions')(error)
      }
    } finally {
      if (epoch === historyEpoch) {
        initTask = undefined
      }
    }
  })()
  return initTask
}

/** 登录成功后重新合并本地与云端会话列表，并刷新当前会话内容。 */
export const refreshCloudSessions = async (): Promise<void> => {
  if (!isSupabaseConfigured) return
  const epoch = historyEpoch

  try {
    const localSummaries = await db.loadSessionSummaries()
    const cloudSummaries = await loadCloudSessionSummaries()

    if (epoch !== historyEpoch) return

    const merged = new Map(localSummaries.map((item) => [item.id, item]))

    for (const item of cloudSummaries) {
      if (!merged.has(item.id)) {
        merged.set(item.id, item)
      }
    }

    set({ sessions: sortSessions([...merged.values()]) })

    const activeId = get().activeId
    if (activeId) {
      await refreshCloudSession(activeId)
    }

    // 登录成功后先补传本地独有的记录，再恢复未完成的上传任务。
    void backfillLocalSessions()
  } catch (error) {
    console.error('Cloud session refresh failed:', error)
  }
}

/** 同一会话合并并发读取；切换只改变 activeId，旧请求不会把界面切回去。 */
const ensureSessionLoaded = (id: string): Promise<void> => {
  if (getSession(id)) {
    return Promise.resolve()
  }
  const pending = sessionLoads.get(id)
  if (pending) {
    return pending.promise
  }
  const epoch = historyEpoch
  set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
  const load = { promise: Promise.resolve() }
  sessionLoads.set(id, load)
  load.promise = (async () => {
    try {
      let stored = await db.loadSession(id)

      if (!stored) {
        // 本地没有该会话时，全量读取一次，并记录后续增量读取游标。
        const snapshot = await loadCloudSessionSnapshot(id)
        if (!snapshot) {
          throw new Error(`Session ${id} is missing from local and cloud storage`)
        }
        const cloudFiles = await loadCloudSessionFiles(snapshot.session)
        await db.saveSession(snapshot.session, cloudFiles, snapshot.cursor)
        // 这批消息本来就在云端，标记后再落盘，避免随后的 persist 重传整段历史。
        await db.markMessagesSynced(
          id,
          snapshot.session.messages.map((message) => message.id)
        )
        stored = snapshot.session
      }

      if (epoch !== historyEpoch || sessionLoads.get(id) !== load) {
        return
      }
      const summary = get().sessions.find((session) => session.id === id)
      if (!summary) {
        return
      }
      const settled = settleInterrupted(normalizeSession(stored))
      // 读取期间可能已在列表重命名，保留最新元数据，不能让旧读取覆盖它。
      const session = sameSummary(settled, summary) ? settled : { ...settled, ...summary }
      touchSession(id)
      set((state) => ({ sessionCache: { ...state.sessionCache, [id]: session } }))
      if (session !== stored) {
        persist(id)
      }
      trimSessionCache()
    } catch (error) {
      if (epoch === historyEpoch && sessionLoads.get(id) === load) {
        set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true } }))
        db.reportStorageError('read session')(error)
      }
    } finally {
      if (sessionLoads.get(id) === load) {
        sessionLoads.delete(id)
      }
    }
  })()
  return load.promise
}

/** 等所有回复的收尾（落盘）完成 */
const waitForIdle = (sessionId?: string) =>
  new Promise<void>((resolve) => {
    const isIdle = (state: ChatState) =>
      sessionId === undefined
        ? Object.keys(state.streaming).length === 0
        : !Object.hasOwn(state.streaming, sessionId)
    if (isIdle(get())) {
      resolve()
      return
    }
    const unsubscribe = useChatStore.subscribe((state) => {
      if (isIdle(state)) {
        unsubscribe()
        resolve()
      }
    })
  })

const waitForSessionSaves = async (sessionId?: string) => {
  while (true) {
    const tasks = Array.from(sessionSaveTasks.entries())
      .filter(([id]) => sessionId === undefined || id === sessionId)
      .map(([, task]) => task)

    if (tasks.length === 0) return
    await Promise.all(tasks.map((task) => task.catch(() => {})))
  }
}

/**
 * 替换历史对话：先写入暂存，成功后原子替换旧记录；写入为空即删除全部会话与附件。
 * 期间停止生成并禁止修改会话；失败时清除暂存，保留原有记录。
 */
export const replaceHistory = async (write: () => Promise<void>): Promise<number> => {
  if (get().importingHistory) {
    throw new Error('History replacement is already in progress')
  }
  set({ importingHistory: true })
  try {
    for (const controller of Object.values(get().streaming)) {
      controller.abort()
    }
    // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
    await Promise.all(deletionTasks)
    historyEpoch += 1
    clearAllSessionSaveRetries()
    initTask = undefined
    sessionLoads.clear()
    await waitForIdle()
    await waitForSessionSaves()
    await db.clearStaging()
    let summaries: SessionSummary[]
    try {
      await write()
      summaries = await db.commitStaging()
    } catch (error) {
      await db.clearStaging().catch(db.reportStorageError('clear unfinished history replacement'))
      throw error
    }
    sessionAccess.clear()
    unsavedSessions.clear()
    pendingFiles.clear()
    sessionSaveCallbacks.clear()
    sessionSaveRequestedVersions.clear()
    sessionSaveRetryAttempts.clear()
    clearAllSessionSaveRetries()
    await clearAllDrafts()
    set({
      ready: true,
      initError: false,
      sessions: sortSessions(summaries),
      sessionCache: {},
      sessionLoadErrors: {},
      sessionSaveErrors: {},
      activeId: null,
    })
    return summaries.length
  } finally {
    set({ importingHistory: false })
    retrySaveSessions()
    const { activeId, ready } = get()
    // 替换失败时恢复被取消的详情读取，原有记录继续可用。
    if (activeId !== null) {
      void ensureSessionLoaded(activeId)
    } else if (!ready) {
      void initChat()
    }
  }
}

export const newChat = () => {
  if (!get().importingHistory) {
    set({ activeId: null })
    trimSessionCache()
  }
}

export const selectSession = (id: string) => {
  if (!get().importingHistory && get().sessions.some((session) => session.id === id)) {
    touchSession(id)
    set({ activeId: id })

    // 先加载本地缓存，再从云端刷新，避免电脑端一直显示旧消息。
    void ensureSessionLoaded(id).then(() => {
      if (get().activeId !== id) return

      void refreshCloudSession(id).catch((error: unknown) => {
        console.error('Cloud session refresh failed:', error)
      })
    })

    trimSessionCache()
  }
}

/** 从云端强制刷新指定会话，并同步更新本地缓存。 */
/** 按消息 ID 合并本地与云端会话；本地独有消息和分支信息不会被丢弃。 */
const mergeLocalAndCloudSession = (
  local: Session | null,
  cloud: Session,
): Session => {
  if (!local) return cloud

  const messages = new Map<string, Message>()
  const order = new Map<string, number>()
  const localMessages = new Map(local.messages.map((message) => [message.id, message]))
  let index = 0

  // 云端消息为基础；本地会话更新时，保留本地较新的分支选择。
  for (const message of cloud.messages) {
    const localMessage = localMessages.get(message.id)

    const localSelectionAt = localMessage?.selectionUpdatedAt ?? 0
    const cloudSelectionAt = message.selectionUpdatedAt ?? 0
    const localRootSelectionAt = localMessage?.rootSelectionUpdatedAt ?? 0
    const cloudRootSelectionAt = message.rootSelectionUpdatedAt ?? 0

    messages.set(
      message.id,
      localMessage
        ? {
            ...message,
            ...(localSelectionAt > cloudSelectionAt
              ? {
                  selectedChildId: localMessage.selectedChildId,
                  selectionUpdatedAt: localMessage.selectionUpdatedAt,
                }
              : {}),
            ...(localRootSelectionAt > cloudRootSelectionAt
              ? {
                  rootSelectionUpdatedAt: localMessage.rootSelectionUpdatedAt,
                }
              : {}),
          }
        : message
    )
    order.set(message.id, index++)
  }

  // 本地独有消息保留。
  for (const message of local.messages) {
    if (!order.has(message.id)) {
      order.set(message.id, index++)
      messages.set(message.id, message)
    }
  }

  const mergedMessages = [...messages.values()].sort((a, b) => {
    const timeDifference = a.createdAt - b.createdAt
    if (timeDifference !== 0) return timeDifference
    return (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)
  })

  const mergedById = new Map(mergedMessages.map((message) => [message.id, message]))
  const localRoot = local.rootMessageId
    ? local.messages.find((message) => message.id === local.rootMessageId)
    : undefined
  const cloudRoot = cloud.rootMessageId
    ? cloud.messages.find((message) => message.id === cloud.rootMessageId)
    : undefined
  const localRootSelectionAt = localRoot?.rootSelectionUpdatedAt ?? 0
  const cloudRootSelectionAt = cloudRoot?.rootSelectionUpdatedAt ?? 0

  let rootMessageId: string | null
  if (localRootSelectionAt > cloudRootSelectionAt && localRoot) {
    rootMessageId = localRoot.id
  } else if (cloudRootSelectionAt > localRootSelectionAt && cloudRoot) {
    rootMessageId = cloudRoot.id
  } else {
    rootMessageId = cloud.rootMessageId ?? local.rootMessageId ?? null
  }

  if (rootMessageId && !mergedById.has(rootMessageId)) {
    rootMessageId = null
  }

  return {
    ...cloud,
    // 标题和更新时间采用较新的会话元数据；分支选择独立比较选择时间戳。
    title: local.updatedAt > cloud.updatedAt ? local.title : cloud.title,
    createdAt: Math.min(local.createdAt, cloud.createdAt),
    updatedAt: Math.max(local.updatedAt, cloud.updatedAt),
    rootMessageId,
    messages: mergedMessages,
  }
}

/** 从云端补齐指定会话；合并后再落盘，不以云端快照直接覆盖本地。 */
export const refreshCloudSession = async (id: string): Promise<void> => {
  if (!isSupabaseConfigured) return

  if (get().importingHistory) {
    throw new Error('正在导入历史记录，暂时不能刷新会话')
  }
  if (deletingSessions.has(id)) {
    throw new Error('会话正在删除，暂时不能刷新')
  }
  if (getStreamController(id)) return

  const resumeSync = await pauseSessionSync(id)

  try {
    if (get().importingHistory || deletingSessions.has(id) || getStreamController(id)) return

    await waitForSessionSaves(id)
    if (unsavedSessions.has(id)) {
      throw new Error('本地会话仍有未保存内容，暂缓云端刷新')
    }

    const pending = sessionLoads.get(id)
    if (pending) await pending.promise

    const epoch = historyEpoch
    const load = { promise: Promise.resolve() }
    sessionLoads.set(id, load)

    load.promise = (async () => {
      try {
        // 本地没有这份会话时必须读全量（增量结果只是变更集）；
        // 有可信游标时只拉新增与近期更新的消息，刷新不再整段重新下载。
        const storedSession = getSession(id) ?? (await db.loadSession(id)) ?? null
        const cursor = storedSession ? await db.getCloudSyncCursor(id) : undefined
        const snapshot = await loadCloudSessionSince(id, cursor)

        if (!snapshot) throw new Error('云端没有找到该会话')

        const cloudFiles = await loadCloudSessionFiles(snapshot.session)

        if (epoch !== historyEpoch || get().importingHistory) return
        if (deletingSessions.has(id) || getStreamController(id)) return

        await waitForSessionSaves(id)
        if (unsavedSessions.has(id)) {
          throw new Error('读取云端期间本地出现未保存内容，已保留本地数据')
        }

        const localSession = getSession(id) ?? (await db.loadSession(id)) ?? null
        const merged = mergeLocalAndCloudSession(localSession, snapshot.session)
        const session = settleInterrupted(normalizeSession(merged))

        if (epoch !== historyEpoch || get().importingHistory) return
        if (deletingSessions.has(id) || getStreamController(id)) return

        const saveVersion = sessionSaveRequestedVersions.get(id) ?? 0

        // 先保存会话和本轮附件，再推进游标；保存失败时下次会重读本轮数据。
        await db.saveSession(session, cloudFiles, snapshot.cursor)

        // 与云端一致的消息直接记为已同步，避免把整段历史重新上传；
        // 本地独有消息、以及本轮被 settle 改过状态的消息不标记，交给补传。
        // 判据取自云端快照：settleInterrupted 之后本地的状态已经变成 stopped。
        const staleStatusIds = new Set(
          snapshot.session.messages
            .filter(
              (message) =>
                message.role === 'assistant' &&
                (message.status === 'pending' || message.status === 'streaming')
            )
            .map((message) => message.id)
        )
        await db.markMessagesSynced(
          id,
          snapshot.session.messages
            .map((message) => message.id)
            .filter((messageId) => !staleStatusIds.has(messageId))
        )
        void syncSession(session).catch((error: unknown) => {
          console.error('Cloud sync after refresh failed:', error)
        })

        if (epoch !== historyEpoch || get().importingHistory) return

        const latestVersion = sessionSaveRequestedVersions.get(id) ?? 0
        if (latestVersion !== saveVersion || unsavedSessions.has(id)) {
          persist(id)
          return
        }

        const summary = toSessionSummary(session)
        touchSession(id)

        set((state) => ({
          sessions: sortSessions([
            summary,
            ...state.sessions.filter((item) => item.id !== id),
          ]),
          sessionCache: {
            ...state.sessionCache,
            [id]: session,
          },
          sessionLoadErrors: {
            ...state.sessionLoadErrors,
            [id]: false,
          },
        }))

        trimSessionCache()
      } finally {
        if (sessionLoads.get(id) === load) {
          sessionLoads.delete(id)
        }
      }
    })()

    await load.promise
  } finally {
    resumeSync()
  }
}

const activeCloudRefreshes = new Map<string, Promise<void>>()

/** 刷新当前打开的会话。 */
/** 刷新当前打开的会话；不同会话的刷新任务彼此独立。 */
export const refreshActiveCloudSession = async (): Promise<void> => {
  const id = get().activeId
  if (!id) return

  const existing = activeCloudRefreshes.get(id)
  if (existing) return existing

  const task = refreshCloudSession(id).finally(() => {
    if (activeCloudRefreshes.get(id) === task) {
      activeCloudRefreshes.delete(id)
    }
  })

  activeCloudRefreshes.set(id, task)
  return task
}

export const renameSession = (id: string, title: string) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  const controller = getStreamController(id)
  if (controller) {
    titleRequests.delete(controller)
  }
  if (getSession(id)) {
    updateSession(id, (session) => ({ ...session, title }))
    persist(id)
  } else {
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === id ? { ...session, title } : session
      ),
    }))
    void db
      .renameSession(id, title)
      // 未打开的会话没有 persist 流程，重命名后单独把元数据同步到云端。
      .then(() => db.loadSession(id))
      .then((session) => (session ? syncSession(session) : undefined))
      .catch(db.reportStorageError('rename session'))
  }
}

/**
 * 删除会话；本地原件仅在没有其他会话引用时清理。远端文件不删：导入、编辑、重新生成都会复用同一个附件，
 * 同一服务端文件可能被多个会话引用，不维护引用计数。
 */
export const removeSession = (id: string): Promise<boolean> => {
  const task = removeSessionData(id).finally(() => deletionTasks.delete(task))
  deletionTasks.add(task)
  return task
}

const removeSessionData = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  const epoch = historyEpoch
  deletingSessions.add(id)
  clearSessionSaveRetry(id)
  try {
    getStreamController(id)?.abort()
    await waitForIdle(id)
    await waitForSessionSaves(id)
    if (epoch !== historyEpoch) {
      return false
    }
    await db.deleteSession(id)
    if (epoch !== historyEpoch) {
      return true
    }
    sessionLoads.delete(id)
    sessionAccess.delete(id)
    unsavedSessions.delete(id)
    pendingFiles.delete(id)
    sessionSaveCallbacks.delete(id)
    sessionSaveRequestedVersions.delete(id)
    sessionSaveRetryAttempts.delete(id)
    clearSessionSaveRetry(id)
    clearDraft(id)
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: Object.fromEntries(
        Object.entries(state.sessionLoadErrors).filter(([key]) => key !== id)
      ),
      sessionSaveErrors: Object.fromEntries(
        Object.entries(state.sessionSaveErrors).filter(([key]) => key !== id)
      ),
      activeId: state.activeId === id ? null : state.activeId,
    }))
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    return false
  } finally {
    deletingSessions.delete(id)
    // 删除失败时保留会话，并保存停止生成后的最新状态。
    if (getSession(id)) {
      if (get().importingHistory) {
        unsavedSessions.add(id)
      } else {
        persist(id)
      }
    }
  }
}

export const stopReply = (sessionId: string) => getStreamController(sessionId)?.abort()

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * 同步接收成功才清空草稿，附件原件由会话接管；保存失败仍通过保存入口重试。
 */
export const sendMessage = (targetSessionId: string | null) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  const draftSnapshot = getDraft(targetSessionId)
  const prepared = prepareDraftMessage(draftSnapshot, useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  const { text, files } = prepared
  const now = Date.now()
  let sessionId = targetSessionId
  if (
    sessionId !== null &&
    (deletingSessions.has(sessionId) || getStreamController(sessionId) || !getSession(sessionId))
  ) {
    return false
  }
  if (sessionId === null) {
    const session: Session = {
      id: createId(),
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      rootMessageId: null,
    }
    sessionId = session.id
    touchSession(session.id)
    set((state) => ({
      sessions: [toSessionSummary(session), ...state.sessions],
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
  }
  const current = getSession(sessionId)
  if (!current) {
    return false
  }
  const history = getVisibleMessages(current)
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: files.map(({ id, serverId, name, size, isImage, mimeType }) => ({
      id,
      serverId,
      name,
      size,
      isImage,
      mimeType,
    })),
    createdAt: now,
  }
  const reply = createReply()
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  if (files.length > 0) {
    pendingFiles.set(sessionId, [
      ...(pendingFiles.get(sessionId) ?? []),
      ...files.map(({ id, blob }) => ({ id, blob })),
    ])
  }
  persist(sessionId, () => {
    clearSentDraftIfUnchanged(targetSessionId, draftSnapshot)
  })
  void streamReply(sessionId, reply, { history, question })
  return true
}

/** 重新生成当前路径上的回答：在原问题下新增版本，不覆盖旧回答和后续对话。 */
export const regenerateReply = (sessionId: string, messageId?: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  if (question?.role !== 'user' || path[index]?.role !== 'assistant') {
    return
  }
  const history = path.slice(0, index - 1)
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, question.id, [reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question })
}

/** 编辑提问后新增同父版本，保留原文件；旧问题的所有回答与后续对话仍可切回。 */
export const editMessage = (sessionId: string, messageId: string, content: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return false
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const previous = path[index]
  const text = content.trim()
  if (previous?.role !== 'user' || (!text && previous.files.length === 0)) {
    return false
  }
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: previous.files,
    createdAt: Date.now(),
  }
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, path[index - 1]?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index), question })
  return true
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  if (getStreamController(sessionId)) {
    return
  }

  updateSession(sessionId, (session) => {
    const selected = selectVersion(session, messageId)

    if (selected === session) {
      return session
    }

    return {
      ...selected,
      updatedAt: Date.now(),
    }
  })

  persist(sessionId)
}

/** 继续最后一条未完成的回答：保留原消息与开关，仅将新流的内容追加到原块之后。 */
export const continueReply = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const question = path.at(-2)
  const previous = path.at(-1)
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.id !== messageId ||
    !canContinueReply(previous)
  ) {
    return
  }
  const { thinking, search } = useSettings.getState()
  const reply: AssistantMessage = {
    ...previous,
    // 未记录请求配置的回复，续写时使用默认模型和当前开关。
    model: previous.model ?? MODEL,
    thinking: previous.thinking ?? thinking,
    search: previous.search ?? search,
    status: 'pending',
    stopReason: undefined,
    stopDetails: undefined,
    error: undefined,
  }
  updateReply(sessionId, reply)
  updateSession(sessionId, (s) => ({ ...s, updatedAt: Date.now() }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, -2), question, prefix: previous })
}

/** 附件补传失败后重试：保留原回答位置，重新补传并请求 */
export const retryUpload = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const question = path[index - 1]
  const previous = path[index]
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.error?.kind !== 'upload'
  ) {
    return
  }
  const reply: AssistantMessage = { ...previous, status: 'pending', error: undefined }
  updateReply(sessionId, reply)
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index - 1), question })
}

type Request = { history: Message[]; question: UserMessage; prefix?: AssistantMessage }

/** 把补传得到的 serverId 写回会话里所有引用同一附件的消息（编辑、重新生成会共用附件） */
const saveServerIds = (sessionId: string, serverIds: Map<string, string>) => {
  if (serverIds.size === 0) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.role === 'user' && message.files.some((file) => serverIds.has(file.id))
        ? {
            ...message,
            files: message.files.map((file) =>
              serverIds.has(file.id) ? { ...file, serverId: serverIds.get(file.id) ?? null } : file
            ),
          }
        : message
    ),
  }))
  persist(sessionId)
}

/**
 * 附件的服务端 id：已有直接用；正在上传的等待同一任务；否则读取本地原件补传。
 * 本地也没有原件（导入的文档附件只有元数据）时返回 null，该附件只展示、不进入请求。
 */
const ensureServerId = async (apiKey: string, file: FileAttachment): Promise<string | null> => {
  if (file.serverId) {
    return file.serverId
  }
  const task = useUploads.getState().tasks[file.id]
  if (task?.status === 'done') {
    return task.serverId
  }
  const blob = await db.loadFile(file.id)
  if (!blob) {
    return null
  }
  return uploadAttachment(apiKey, file.id, blob, file.name, file.isImage)
}

/** 用会话里的最新消息替换请求快照：重传前会重置附件的 serverId，快照必须跟着更新 */
const refreshRequest = (sessionId: string, request: Request): Request => {
  const session = getSession(sessionId)
  if (!session) {
    return request
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const pick = <T extends Message>(message: T): T =>
    (byId.get(message.id) as T | undefined) ?? message
  return {
    history: request.history.map(pick),
    question: pick(request.question),
    prefix: request.prefix,
  }
}

/**
 * 发送前补齐附件的 serverId。
 * - 本轮提问的附件并行补齐，任一失败则整体失败，已成功的照常写回，重试时复用成功结果；
 * - 历史轮次（仅进入上下文的）中没有 serverId 的附件，多为导入的图片：从最新的消息往前逐张补传，
 *   失败静默跳过，该附件不进入本次请求，下次发送时再试。
 */
const prepareFiles = async (sessionId: string, request: Request, signal: AbortSignal) => {
  const epoch = historyEpoch
  // 服务端判定 file_id 失效时会清掉会话里的 serverId，先用最新消息替换请求快照，
  // 否则快照里仍是旧 id，补传会直接复用它。
  request = refreshRequest(sessionId, request)
  const apiKey = useSettings.getState().apiKey ?? ''
  const serverIds = new Map<string, string>()
  // 停止生成立即生效；上传本身不取消（输入框与其他消息可能共用同一任务），完成后照常写回 serverId
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const uploads = Promise.allSettled(
    request.question.files.map(async (file) => {
      const serverId = await ensureServerId(apiKey, file)
      if (serverId) {
        serverIds.set(file.id, serverId)
      }
    })
  )
  void uploads.then(() => {
    if (epoch === historyEpoch) {
      saveServerIds(sessionId, serverIds)
    }
  })
  const results = await Promise.race([uploads, aborted])
  const failed = results.find((result) => result.status === 'rejected')
  if (failed) {
    throw failed.reason
  }

  const pending = new Map<string, FileAttachment>()
  for (const [user] of getContextRounds(request.history).toReversed()) {
    for (const file of user.files) {
      if (!file.serverId && !serverIds.has(file.id) && !pending.has(file.id)) {
        pending.set(file.id, file)
      }
    }
  }
  for (const file of pending.values()) {
    signal.throwIfAborted()
    try {
      const serverId = await Promise.race([ensureServerId(apiKey, file), aborted])
      if (serverId) {
        serverIds.set(file.id, serverId)
        saveServerIds(sessionId, new Map([[file.id, serverId]]))
      }
    } catch {
      signal.throwIfAborted()
    }
  }

  // 用补齐后的会话重新取历史与提问，保证请求里都是 serverId
  const session = getSession(sessionId)
  const resolve = <T extends Message>(message: T): T =>
    (session?.messages.find((m) => m.id === message.id) as T | undefined) ?? message
  return {
    history: request.history.map(resolve),
    question: resolve(request.question),
    prefix: request.prefix,
  }
}

/** 本次请求实际会用到的服务端 file_id */
const collectServerFileIds = (request: Request): Set<string> => {
  const ids = new Set<string>()
  const add = (files: FileAttachment[]) => {
    for (const file of files) {
      if (file.serverId) {
        ids.add(file.serverId)
      }
    }
  }
  add(request.question.files)
  for (const [user] of getContextRounds(request.history)) {
    add(user.files)
  }
  return ids
}

/**
 * 服务端判定 file_id 失效时，清掉对应附件的 serverId 并丢弃旧的上传任务，
 * 下一次补齐会重新读取本地原件上传。报错里点名了 file_id 就只重置这些，
 * 没点名（如 invalid file_id）则重置本次请求用到的全部附件。
 */
const reuploadInvalidatedFiles = (sessionId: string, request: Request, error: unknown): boolean => {
  if (!(error instanceof ApiError) || !getFileErrorCode(error)) {
    return false
  }
  const mentioned = extractFileIds(error.message)
  // 重试时原始快照里还是上一轮已被清掉的 serverId，先换成会话里的最新消息
  const targets =
    mentioned.length > 0
      ? new Set(mentioned)
      : collectServerFileIds(refreshRequest(sessionId, request))
  const session = getSession(sessionId)
  if (targets.size === 0 || !session) {
    return false
  }
  const localIds: string[] = []
  const messages = session.messages.map((message) => {
    if (message.role !== 'user') {
      return message
    }
    let changed = false
    const files = message.files.map((file) => {
      if (!file.serverId || !targets.has(file.serverId)) {
        return file
      }
      localIds.push(file.id)
      changed = true
      return { ...file, serverId: null }
    })
    return changed ? { ...message, files } : message
  })
  if (localIds.length === 0) {
    return false
  }
  updateSession(sessionId, (current) => ({ ...current, messages }))
  // 上传任务里可能还留着同一个失效的 serverId，清掉后 ensureServerId 才会重新上传
  localIds.forEach(cancelUpload)
  persist(sessionId)
  return true
}

/** 重传前的退避等待；停止生成时立即返回，由调用方按已停止收尾 */
const waitForRetry = (attempt: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    function onAbort() {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      FILE_RETRY_BASE_DELAY * 2 ** attempt
    )
    signal.addEventListener('abort', onAbort, { once: true })
  })

/**
 * 请求并消费流：先补齐附件的 serverId，再发请求；流式增量按动画帧刷新内存，完成、失败或停止后落盘。
 * 补传失败时回复记为 upload 错误，可重试。
 * 服务端判定 file_id 失效时重新补传后重发，退避重试且次数有上限，超过则按原始报错收尾。
 */
const streamReply = async (sessionId: string, initial: AssistantMessage, request: Request) => {
  const controller = new AbortController()
  if (!getSession(sessionId)?.title) {
    titleRequests.add(controller)
  }
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))
  setSessionStreaming(sessionId, true)
  let reply = initial
  let frame = 0
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    updateReply(sessionId, reply)
  }
  streamFlushes.set(sessionId, flush)

  try {
    for (let attempt = 0; ; attempt += 1) {
      /** 附件补齐前出错属于上传失败，请求还没有发出 */
      let preparing = true
      let receivedContent = false
      try {
        const prepared = await prepareFiles(sessionId, request, controller.signal)
        preparing = false
        // 附件就绪后获取本轮信息；续写沿用原回答快照，重新生成的快照独立保存。
        const latestReminder = prepared.prefix
          ? prepared.prefix.latestReminder
          : createLatestReminder(useSettings.getState())
        reply = { ...reply, latestReminder }
        updateReply(sessionId, reply)
        persist(sessionId)
        const contextPreparation = await prepareConversationContext({
        conversationId: sessionId,
        history: prepared.history,
        apiKey: useSettings.getState().apiKey ?? '',
        model: initial.model ?? MODEL,
      })
      const contextHistory = contextPreparation?.history ?? prepared.history
      const contextSummary = contextPreparation?.summaryText ?? null
      const messages = toRequestMessages(
        contextHistory,
          prepared.question,
          prepared.prefix,
          initial.thinking ?? false,
          latestReminder,
          contextSummary ?? undefined
        )
        

const events = streamMessage(
  useSettings.getState().apiKey ?? '',
  {
    model: initial.model ?? MODEL,

    system: SYSTEM_PROMPT,

    messages,
    thinking: { type: initial.thinking ? 'enabled' : 'disabled' },
    safety_check: SAFETY_CHECK,
    tools: serverTools(initial.search ?? false),
    ...(titleRequests.has(controller) ? { title: { enabled: true } } : {}),
  },
  controller.signal
)
        const blockIndexes = new Map<number, number>()
        for await (const event of events) {
          receivedContent ||= event.type === 'content_block_start'
          if (
            event.type === 'message_delta' &&
            (event.delta.stop_reason === 'end_turn' || event.delta.stop_reason === 'max_tokens') &&
            event.delta.title?.trim() &&
            titleRequests.has(controller) &&
            !controller.signal.aborted &&
            !get().importingHistory
          ) {
            const title = event.delta.title.trim()
            updateSession(sessionId, (session) => (session.title ? session : { ...session, title }))
            titleRequests.delete(controller)
          }
          reply = applyEvent(reply, event, Date.now(), blockIndexes)
          if (document.visibilityState === 'hidden') {
            flush()
          } else {
            frame ||= requestAnimationFrame(flush)
          }
        }
        reply = settleReply(reply, 'done', Date.now())
        break
      } catch (error) {
        if (controller.signal.aborted) {
          reply = settleReply(reply, 'stopped', Date.now())
          break
        }
        if (preparing) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'upload',
            message: '',
            localMessage: describeUploadError(error),
            retryable: isRetryableApiError(error),
          })
          break
        }
        // 附件失效：重新补传后重发。收到过内容块（含丢弃的客户端工具）后不自动重发。
        if (
          attempt < FILE_RETRY_LIMIT &&
          !receivedContent &&
          reuploadInvalidatedFiles(sessionId, request, error)
        ) {
          await waitForRetry(attempt, controller.signal)
          if (controller.signal.aborted) {
            reply = settleReply(reply, 'stopped', Date.now())
            break
          }
          continue
        }
        if (error instanceof ApiError && error.kind === 'interrupted' && reply.stopReason) {
          // 已收到 message_delta 的结束原因，只是缺了结尾的 message_stop
          reply = settleReply(reply, 'done', Date.now())
        } else if (error instanceof ApiError) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: error.kind,
            message: error.message,
            status: error.status,
            localMessage: error.localMessage,
          })
        } else {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'protocol',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        break
      }
    }
  } finally {
    titleRequests.delete(controller)
    streamFlushes.delete(sessionId)
    cancelAnimationFrame(frame)
    updateReply(sessionId, reply)
    setSessionStreaming(sessionId, false)
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== sessionId)
      ),
    }))
    persist(sessionId)
  }
}
