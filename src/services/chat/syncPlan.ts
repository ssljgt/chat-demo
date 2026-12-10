import type { ReplyStatus } from './types.js'

/** 补传规划结果：云端已有的消息只需记为已同步，缺失的才需要上传。 */
export type BackfillPlan = {
  /** 云端已有，可直接记为已同步，避免重复上传 */
  synced: string[]
  /** 云端缺失，需要逐条上传 */
  missing: string[]
}

/**
 * 按本地消息顺序对比云端已有 ID，得出需要上传的消息。
 * 本地顺序即消息创建顺序，补传时保持该顺序，父消息总在子消息之前。
 */
export const planBackfill = (
  localIds: readonly string[],
  cloudIds: ReadonlySet<string>
): BackfillPlan => {
  const synced: string[] = []
  const missing: string[] = []
  const seen = new Set<string>()

  for (const id of localIds) {
    if (seen.has(id)) {
      continue
    }
    seen.add(id)
    if (cloudIds.has(id)) {
      synced.push(id)
    } else {
      missing.push(id)
    }
  }

  return { synced, missing }
}

/**
 * 上传时使用的回复状态：页面关闭或刷新后残留的 pending / streaming 只是中断残留，
 * 按「已停止」上传，避免云端把它永久记为生成中，也让本地队列不再被流式节流挡住。
 * 正在生成中的回复不会走到这里（同步会先被节流）。
 */
export const settleUploadStatus = (status: ReplyStatus): ReplyStatus =>
  status === 'pending' || status === 'streaming' ? 'stopped' : status
