import { create } from 'zustand'
import type { TranslationMessage } from '../../i18n/index.js'
import { createId } from '../../utils/id.js'
import {
  cancelUpload,
  isImage,
  resolveMimeType,
  uploadAttachment,
  useUploads,
  validateFiles,
  type UploadTask,
} from '../attachments.js'
import type { FileAttachment } from './types.js'
import * as db from './db.js'
import { useSettings } from '../settings.js'

export type DraftAttachment = {
  /** 本地标识，也是 IndexedDB 原件与上传任务的 key */
  id: string
  file: File
  isImage: boolean
}

type Draft = { text: string; attachments: DraftAttachment[] }

export const EMPTY_DRAFT: Draft = { text: '', attachments: [] }

/** 草稿只保存在本次页面的内存中，独立于会话详情缓存；null 是新对话的草稿。 */
export const useDrafts = create<{ drafts: Map<string | null, Draft> }>(() => ({
  drafts: new Map(),
}))

export const getDraft = (sessionId: string | null): Draft =>
  useDrafts.getState().drafts.get(sessionId) ?? EMPTY_DRAFT

const writeQueues = new Map<string, Promise<void>>()
const writeVersions = new Map<string, number>()
const keyOf = (sessionId: string | null) =>
  sessionId === null ? '__new_chat_draft__' : `session:${sessionId}`

const persistDraft = (sessionId: string | null, draft: Draft) => {
  const key = keyOf(sessionId)
  const version = (writeVersions.get(key) ?? 0) + 1
  writeVersions.set(key, version)
  const previous = writeQueues.get(key) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(async () => {
    if (writeVersions.get(key) !== version) return
    if (!draft.text && draft.attachments.length === 0) {
      await db.deleteDraft(sessionId)
    } else {
      await db.saveDraft(sessionId, {
        text: draft.text,
        attachments: draft.attachments.map(({ id, file, isImage }) => ({ id, file, isImage })),
      })
    }
  })
  writeQueues.set(key, next)
  void next.catch(db.reportStorageError('save input draft')).finally(() => {
    if (writeQueues.get(key) === next) writeQueues.delete(key)
  })
}

const updateDraft = (sessionId: string | null, update: (draft: Draft) => Draft) =>
  useDrafts.setState((state) => {
    const draft = update(state.drafts.get(sessionId) ?? EMPTY_DRAFT)
    const drafts = new Map(state.drafts)
    if (draft.text || draft.attachments.length > 0) {
      drafts.set(sessionId, draft)
    } else {
      drafts.delete(sessionId)
    }
    persistDraft(sessionId, draft)
    return { drafts }
  })

export const setDraftText = (sessionId: string | null, text: string) =>
  updateDraft(sessionId, (draft) => ({ ...draft, text }))

const upload = (attachment: DraftAttachment, apiKey: string) => {
  // 上传任务负责记录错误，输入框的附件卡片展示失败及重试入口。
  void uploadAttachment(
    apiKey,
    attachment.id,
    attachment.file,
    attachment.file.name,
    attachment.isImage
  ).catch(() => {})
}

/** 整批校验通过后才加入草稿并开始上传。 */
export const addDraftFiles = (
  sessionId: string | null,
  files: File[],
  apiKey: string
): TranslationMessage | null => {
  if (files.length === 0) {
    return null
  }
  const error = validateFiles(files, getDraft(sessionId).attachments.length)
  if (error) {
    return error
  }
  const added = files.map(
    (file): DraftAttachment => ({
      id: createId(),
      file,
      isImage: isImage(resolveMimeType(file)),
    })
  )
  updateDraft(sessionId, (draft) => ({ ...draft, attachments: [...draft.attachments, ...added] }))
  added.forEach((attachment) => upload(attachment, apiKey))
  return null
}

export const retryDraftAttachment = (
  sessionId: string | null,
  attachmentId: string,
  apiKey: string
) => {
  const attachment = getDraft(sessionId).attachments.find((item) => item.id === attachmentId)
  if (attachment) {
    upload(attachment, apiKey)
  }
}

/** 发送按钮和实际提交共用规则：有内容，且全部附件已上传成功。 */
export const prepareDraftMessage = (draft: Draft, tasks: Record<string, UploadTask>) => {
  const text = draft.text.trim()
  if (!text && draft.attachments.length === 0) {
    return null
  }
  const files: (FileAttachment & { serverId: string; blob: Blob })[] = []
  for (const attachment of draft.attachments) {
    const task = tasks[attachment.id]
    if (task?.status !== 'done' || !task.serverId) {
      return null
    }
    files.push({
      id: attachment.id,
      serverId: task.serverId,
      name: attachment.file.name,
      size: attachment.file.size,
      isImage: attachment.isImage,
      mimeType: resolveMimeType(attachment.file),
      blob: attachment.file,
    })
  }
  return { text, files }
}

export const removeDraftAttachment = (sessionId: string | null, attachmentId: string) => {
  const attachment = getDraft(sessionId).attachments.find((item) => item.id === attachmentId)
  if (!attachment) {
    return
  }
  cancelUpload(attachment.id)
  updateDraft(sessionId, (draft) => ({
    ...draft,
    attachments: draft.attachments.filter((item) => item.id !== attachmentId),
  }))
}

/** 发送成功后原件与 serverId 已交给会话，保留上传完成态。 */
export const clearSentDraftIfUnchanged = (
  sessionId: string | null,
  expectedDraft: Draft
): boolean => {
  const current = useDrafts.getState().drafts.get(sessionId) ?? EMPTY_DRAFT
  if (current !== expectedDraft) return false
  updateDraft(sessionId, () => EMPTY_DRAFT)
  return true
}

/** 删除会话或替换历史成功后，释放尚未发送的草稿及上传任务。 */
export const clearDraft = (sessionId: string | null) => {
  getDraft(sessionId).attachments.forEach((attachment) => cancelUpload(attachment.id))
  updateDraft(sessionId, () => EMPTY_DRAFT)
}

export const clearAllDrafts = async (): Promise<void> => {
  const current = useDrafts.getState().drafts
  const keys = new Set([
    ...current.keys(),
    ...[...writeQueues.keys()].map((key) =>
      key === '__new_chat_draft__' ? null : key.slice('session:'.length)
    ),
  ])

  // 先递增版本，使此前排队但尚未执行的旧写入失效。
  for (const sessionId of keys) {
    const key = keyOf(sessionId)
    writeVersions.set(key, (writeVersions.get(key) ?? 0) + 1)
  }

  for (const draft of current.values()) {
    draft.attachments.forEach((attachment) => cancelUpload(attachment.id))
  }

  useDrafts.setState({ drafts: new Map() })

  // 等待已开始的写入完成，再删除数据库中的全部草稿。
  await Promise.all([...writeQueues.values()].map((task) => task.catch(() => {})))
  await db.clearDrafts()
}


/** 页面启动后恢复本地草稿；已有内存草稿优先，不覆盖用户当前输入。 */
export const restoreDrafts = async (): Promise<void> => {
  const saved = await db.loadDrafts()
  for (const item of saved) {
    const sessionId =
      item.id === '__new_chat_draft__'
        ? null
        : item.id.startsWith('session:')
          ? item.id.slice('session:'.length)
          : undefined
    if (sessionId === undefined) continue
    if (useDrafts.getState().drafts.has(sessionId)) continue
    const draft: Draft = {
      text: item.text,
      attachments: item.attachments,
    }
    const drafts = new Map(useDrafts.getState().drafts)
    if (draft.text || draft.attachments.length > 0) {
      drafts.set(sessionId, draft)
      useDrafts.setState({ drafts })
    }
    for (const attachment of draft.attachments) {
      if (!useUploads.getState().tasks[attachment.id]) {
        // 刷新后上传状态在内存中丢失，重新上传原件。
        const apiKey = useSettings.getState().apiKey
        if (apiKey) upload(attachment, apiKey)
      }
    }
  }
}

/** API Key 更新后，恢复时暂未能上传的附件。 */
export const resumeDraftUploads = (apiKey: string | null) => {
  if (!apiKey) return
  for (const draft of useDrafts.getState().drafts.values()) {
    for (const attachment of draft.attachments) {
      if (!useUploads.getState().tasks[attachment.id]) upload(attachment, apiKey)
    }
  }
}
