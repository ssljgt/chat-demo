import { create } from 'zustand'

/** 补传任务当前阶段；error 表示有会话上传失败，任务仍留在本地队列里可重试。 */
export type CloudSyncPhase = 'idle' | 'running' | 'done' | 'error'

/** 云端登录状态；offline 表示请求没完成（断网/超时），不能当成未登录。 */
export type CloudSyncSignIn = 'unknown' | 'signed-in' | 'signed-out' | 'offline'

/**
 * 本地记录补传云端的状态，只用于界面展示。
 * 真正的队列与重试在 IndexedDB 与 sync.ts 里，刷新页面不会丢。
 * 手机上无法打开控制台，所以这里同时保留登录状态与各计数，供设置页展示和复制。
 */
export const useCloudSyncStatus = create(() => ({
  phase: 'idle' as CloudSyncPhase,
  /** 需要检查的会话数 */
  total: 0,
  /** 已检查完的会话数 */
  completed: 0,
  /** 本次实际上传的消息数（累计） */
  uploaded: 0,
  /** 仍未传完的消息数（累计） */
  remaining: 0,
  /** 最近一次失败原因（只保留第一条，避免刷屏） */
  error: '',
  finishedAt: 0,

  /** 以下为诊断用的上下文 */
  signIn: 'unknown' as CloudSyncSignIn,
  email: '',
  localSessions: 0,
  pendingMessages: 0,
  cloudSessions: 0,
  /** 当前会话已上传 / 待上传的消息条数，0 表示不在逐条上传 */
  sessionUploaded: 0,
  sessionTotal: 0,
}))

/** 上传过程中按批更新消息级进度，避免长会话看着像卡死在「0/7」。 */
export const setSessionProgress = (uploaded: number, total: number) =>
  useCloudSyncStatus.setState({ sessionUploaded: uploaded, sessionTotal: total })

export const setCloudSyncContext = (patch: {
  signIn?: CloudSyncSignIn
  email?: string
  localSessions?: number
  pendingMessages?: number
  cloudSessions?: number
}) => useCloudSyncStatus.setState(patch)

export const beginCloudSync = (total: number) =>
  useCloudSyncStatus.setState({
    phase: 'running',
    total,
    completed: 0,
    uploaded: 0,
    remaining: 0,
    error: '',
    finishedAt: 0,
    sessionUploaded: 0,
    sessionTotal: 0,
  })

/** 未登录或没有可补传内容时回到初始状态，界面只显示说明文字。 */
export const resetCloudSync = () =>
  useCloudSyncStatus.setState({
    phase: 'idle',
    total: 0,
    completed: 0,
    uploaded: 0,
    remaining: 0,
    error: '',
    finishedAt: 0,
    sessionUploaded: 0,
    sessionTotal: 0,
  })

/** 每处理完一个会话累加一次，供界面显示进度。 */
export const reportCloudSyncProgress = (delta: {
  completed: number
  uploaded: number
  remaining: number
}) =>
  useCloudSyncStatus.setState((state) => ({
    completed: state.completed + delta.completed,
    uploaded: state.uploaded + delta.uploaded,
    remaining: state.remaining + delta.remaining,
  }))

export const finishCloudSync = (error: string) =>
  useCloudSyncStatus.setState((state) => ({
    phase: error ? 'error' : 'done',
    completed: state.total,
    error,
    finishedAt: Date.now(),
    sessionUploaded: 0,
    sessionTotal: 0,
  }))
