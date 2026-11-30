
import { supabase } from './client.js'
import { readArchive } from '../chat/history/zipReader.js'
import { toLocalSession } from '../chat/history/toLocal.js'
import type { SessionFile } from '../chat/history/format.js'

const TARGET_ID = '15b73f7b-c728-4cc2-bf2a-eee4293a86e8'
const BATCH_SIZE = 100

type Progress = (message: string) => void

type SourceFile = {
  id: string
  file_name: string
}

type SourceMessage = {
  id: number
  status?: string
  thinking_enabled?: boolean
  search_enabled?: boolean
  accumulated_token_usage?: unknown
  inserted_at?: string
  fragments?: Array<{
    type: string
    files?: SourceFile[]
    [key: string]: unknown
  }>
}

async function readBytes(stream: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = []
  let length = 0

  for await (const chunk of stream) {
    chunks.push(chunk)
    length += chunk.length
  }

  const result = new Uint8Array(length)
  let offset = 0

  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }

  return result
}

function mapId(id: string | number | null | undefined) {
  return id == null ? null : `${TARGET_ID}:${String(id)}`
}

function safeName(name: string) {
  return (
    name
      .normalize('NFC')
      .replace(/[^\w.\-() ]/g, '_')
      .slice(-160) || 'attachment'
  )
}

function getContentType(name: string) {
  const ext = name.split('.').pop()?.toLowerCase()

  const types: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
  }

  return types[ext ?? ''] ?? 'application/octet-stream'
}

export async function migrateEthanArchive(
  file: File,
  onProgress: Progress,
) {
  const { data: authData, error: authError } =
    await supabase.auth.getUser()

  if (authError) throw authError

  const user = authData.user

  if (!user) {
    throw new Error('请先登录 Supabase 云端账号')
  }

  onProgress('正在读取 ZIP 文件……')

  let source: SessionFile | null = null
  let local: ReturnType<typeof toLocalSession> | null = null

  const storagePaths = new Map<string, string>()
  const sourceFiles = new Map<string, SourceFile>()

  let uploadedFiles = 0
  const jsonPaths: string[] = []

  for await (const entry of readArchive(file)) {
    let entryPath = entry.path
      .normalize('NFC')
      .split(String.fromCharCode(92))
      .join('/')

    while (entryPath.startsWith('./')) {
      entryPath = entryPath.slice(2)
    }

    if (entryPath.toLowerCase().endsWith('.json')) {
      jsonPaths.push(entryPath)
    }

    const markerIndex = entryPath.lastIndexOf('chat_sessions/')
    const relativeEntryPath =
      markerIndex >= 0 ? entryPath.slice(markerIndex) : entryPath

    // 读取目标会话 JSON
if (entryPath.split('/').pop() === `${TARGET_ID}.json`) {
      const bytes = await readBytes(entry.stream)

      source = JSON.parse(
        new TextDecoder().decode(bytes),
      ) as SessionFile

      if (source.id !== TARGET_ID) {
        throw new Error('ZIP 中的会话 ID 不匹配')
      }

      local = toLocalSession(source)

      for (const message of source.messages) {
        for (const fragment of message.fragments) {
          if (fragment.type !== 'FILE') continue

          for (const item of fragment.files) {
            sourceFiles.set(item.id, item)
          }
        }
      }

      onProgress(
        `已读取会话：${source.title ?? 'Ethan'}，共 ${source.messages.length} 条原始消息`,
      )

      continue
    }

    // 跳过其他 ZIP 条目
    if (!source || !local) {
      await readBytes(entry.stream)
      continue
    }

    // 只处理本会话中有明确映射的图片
const fileId = local.images.get(relativeEntryPath)

    if (!fileId) {
      await readBytes(entry.stream)
      continue
    }

    const bytes = await readBytes(entry.stream)
    const sourceFile = sourceFiles.get(fileId)

    if (!sourceFile) {
      throw new Error(`找不到图片附件元数据：${fileId}`)
    }

    const fileName = sourceFile.file_name || fileId

    const storagePath =
      `${user.id}/${TARGET_ID}/${fileId}_${safeName(fileName)}`

    const { error } = await supabase.storage
      .from('chat-attachments')
      .upload(storagePath, new Blob([bytes]), {
        contentType: getContentType(fileName),
        upsert: true,
      })

    if (error) {
      throw new Error(
        `附件上传失败：${fileName}：${error.message}`,
      )
    }

    storagePaths.set(fileId, storagePath)
    uploadedFiles++

    onProgress(
      `已上传图片 ${uploadedFiles} 个：${fileName}`,
    )
  }

if (!source || !local) {
  throw new Error(
    `没有找到目标会话文件。ZIP 中读取到的 JSON 路径：${jsonPaths.slice(0, 30).join(' | ') || '没有读取到任何 JSON 文件'}`
  )
}

  const session = local.session

  if (session.id !== TARGET_ID) {
    throw new Error('会话 ID 与目标不一致，已停止迁移')
  }

  onProgress('正在整理消息和原始片段……')

  const idMap = new Map(
    session.messages.map((message) => [
      message.id,
      mapId(message.id)!,
    ]),
  )

  const originalMessages = new Map(
    source.messages.map((message) => [
      String(message.id),
      message as SourceMessage,
    ]),
  )

  // 先写入会话记录
  const { error: conversationError } = await supabase
    .from('conversations')
    .upsert(
      {
        id: TARGET_ID,
        user_id: user.id,
        title: session.title || 'Ethan',
        created_at: session.createdAt,
        updated_at: session.updatedAt,
        root_message_id: mapId(session.rootMessageId),
      },
      { onConflict: 'id' },
    )

  if (conversationError) {
    throw new Error(
      `会话写入失败：${conversationError.message}`,
    )
  }

  // 整理所有消息
  const rows = session.messages.map((message) => {
    const original = originalMessages.get(message.id)
    const sourceFragments = original?.fragments ?? []

    const common = {
      id: idMap.get(message.id)!,
      conversation_id: TARGET_ID,
      parent_id: idMap.get(message.parentId ?? '') ?? null,
      selected_child_id:
        idMap.get(message.selectedChildId ?? '') ?? null,
      created_at: message.createdAt,
      server_sequence: session.messages.indexOf(message) + 1,
    }

    if (message.role === 'user') {
  const files = message.files.map((item) => {
  const sourceFile = sourceFiles.get(item.id)

  return {
    ...item,
    storagePath:
      storagePaths.get(item.id) ??
      (sourceFile
        ? `${user.id}/${TARGET_ID}/${item.id}_${safeName(sourceFile.file_name || item.id)}`
        : null),
  }
})

      return {
        ...common,
        role: 'user',
        content: message.content,
        blocks: null,
        metadata: {
          files,
          originalId: message.id,
          originalStatus: original?.status ?? null,
          thinking_enabled:
            original?.thinking_enabled ?? null,
          search_enabled:
            original?.search_enabled ?? null,
          accumulated_token_usage:
            original?.accumulated_token_usage ?? null,
          inserted_at: original?.inserted_at ?? null,
          sourceFragments,
        },
      }
    }

    return {
      ...common,
      role: 'assistant',
      content: message.blocks
        .map((block) =>
          block.type === 'text' ? block.text : '',
        )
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
        originalId: message.id,
        originalStatus: original?.status ?? null,
        thinking_enabled:
          original?.thinking_enabled ?? null,
        search_enabled:
          original?.search_enabled ?? null,
        accumulated_token_usage:
          original?.accumulated_token_usage ?? null,
        inserted_at: original?.inserted_at ?? null,
        sourceFragments,
      },
    }
  })

  onProgress(
    `图片上传完成（${uploadedFiles} 个），开始写入 ${rows.length} 条消息……`,
  )

  // 分批写入，避免单次请求过大
  for (
    let start = 0;
    start < rows.length;
    start += BATCH_SIZE
  ) {
    const batch = rows.slice(start, start + BATCH_SIZE)

    const { error } = await supabase
      .from('messages')
      .upsert(batch, { onConflict: 'id' })

    if (error) {
      throw new Error(
        `消息写入失败（${start + 1}–${start + batch.length}）：${error.message}`,
      )
    }

    onProgress(
      `消息写入进度：${Math.min(
        start + batch.length,
        rows.length,
      )} / ${rows.length}`,
    )
  }

  return {
    conversationId: TARGET_ID,
    messageCount: rows.length,
    attachmentCount: uploadedFiles,
  }
}
