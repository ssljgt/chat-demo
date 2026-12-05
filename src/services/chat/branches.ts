import type { Message, Session } from './types.js'

/** 将线性消息列表规范化为单分支，保留消息 ID、内容及时间。 */
const resolveBranchSelections = (session: Session): Session => {
  const children = new Map<string | null, Message[]>()

  for (const message of session.messages) {
    const parentId = message.parentId ?? null
    const siblings = children.get(parentId)
    if (siblings) siblings.push(message)
    else children.set(parentId, [message])
  }

  const pathLengths = new Map<string, number>()

  // 迭代式后序遍历：每条消息的最长路径只计算一次，避免递归和重复遍历。
  const longestPath = (startId: string): number => {
    const cached = pathLengths.get(startId)
    if (cached !== undefined) return cached

    const stack: { id: string; expanded: boolean }[] = [
      { id: startId, expanded: false },
    ]
    const visiting = new Set<string>()

    while (stack.length > 0) {
      const frame = stack.pop()!
      if (pathLengths.has(frame.id)) continue

      const descendants = children.get(frame.id) ?? []

      if (!frame.expanded) {
        if (visiting.has(frame.id)) continue

        visiting.add(frame.id)
        stack.push({ id: frame.id, expanded: true })

        for (let i = descendants.length - 1; i >= 0; i--) {
          const childId = descendants[i].id
          if (!pathLengths.has(childId) && !visiting.has(childId)) {
            stack.push({ id: childId, expanded: false })
          }
        }
      } else {
        let best = 0

        for (const child of descendants) {
          const length = pathLengths.get(child.id)
          if (length !== undefined) {
            best = Math.max(best, length)
          }
        }

        pathLengths.set(frame.id, 1 + best)
        visiting.delete(frame.id)
      }
    }

    return pathLengths.get(startId) ?? 1
  }

  const messages = session.messages.map((message) => {
    const descendants = children.get(message.id) ?? []
    if (descendants.length === 0) return message

    const selectedIsValid =
      Number.isFinite(message.selectionUpdatedAt) &&
      descendants.some((child) => child.id === message.selectedChildId)

    if (selectedIsValid) return message

    let bestChild = descendants[0]
    let bestLength = longestPath(bestChild.id)

    for (const child of descendants.slice(1)) {
      const length = longestPath(child.id)
      if (length > bestLength) {
        bestChild = child
        bestLength = length
      }
    }

    return {
      ...message,
      selectedChildId: bestChild.id,
    }
  })

  const roots = children.get(null) ?? []
  const explicitlySelectedRoots = roots
    .filter((message) =>
      Number.isFinite(message.rootSelectionUpdatedAt) &&
      (message.rootSelectionUpdatedAt ?? 0) > 0
    )
    .sort((a, b) =>
      (b.rootSelectionUpdatedAt ?? 0) - (a.rootSelectionUpdatedAt ?? 0)
    )

  let rootMessageId: string | null = null

  if (explicitlySelectedRoots.length > 0) {
    rootMessageId = explicitlySelectedRoots[0].id
  } else if (roots.length > 0) {
    let bestRoot = roots[0]
    let bestLength = longestPath(bestRoot.id)

    for (const root of roots.slice(1)) {
      const length = longestPath(root.id)
      if (length > bestLength) {
        bestRoot = root
        bestLength = length
      }
    }
    rootMessageId = bestRoot.id
  }

  return { ...session, rootMessageId, messages }
}

/** 将线性消息列表规范化，并在没有有效用户选择记录时选择后续路径最长的分支。 */
export const normalizeSession = (original: Session): Session => {
  const session =
    original.rootMessageId !== undefined
      ? original
      : {
          ...original,
          rootMessageId: original.messages[0]?.id ?? null,
          messages: original.messages.map((message, index, messages) => ({
            ...message,
            parentId: messages[index - 1]?.id ?? null,
            selectedChildId: messages[index + 1]?.id,
          })),
        }

  return resolveBranchSelections(session)
}

/** 展示内容与请求上下文共用当前选中的分支路径。 */
export const getVisibleMessages = (original: Session): Message[] => {
  const session = normalizeSession(original)
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const path: Message[] = []
  let id = session.rootMessageId ?? null

  while (id) {
    const message = byId.get(id)
    if (!message) break
    path.push(message)
    byId.delete(id)
    id = message.selectedChildId ?? null
  }

  return path
}

export type MessageVersions = { ids: string[]; index: number }

/** 一次遍历收集兄弟版本；版本列表未变化时复用旧对象与索引，避免流式正文更新重绘历史消息。 */
export const buildMessageVersions = (
  session: Session,
  previous: ReadonlyMap<string, MessageVersions>
): ReadonlyMap<string, MessageVersions> => {
  const groups = new Map<string | null | undefined, string[]>()
  for (const message of session.messages) {
    const key = session.rootMessageId === undefined ? message.id : message.parentId
    const ids = groups.get(key)
    if (ids) {
      ids.push(message.id)
    } else {
      groups.set(key, [message.id])
    }
  }

  const versions = new Map<string, MessageVersions>()
  let unchanged = previous.size === session.messages.length
  for (const ids of groups.values()) {
    const cachedIds = previous.get(ids[0])?.ids
    const stableIds =
      cachedIds?.length === ids.length && ids.every((id, index) => id === cachedIds[index])
        ? cachedIds
        : ids
    ids.forEach((id, index) => {
      const cached = previous.get(id)
      const version =
        cached?.ids === stableIds && cached.index === index ? cached : { ids: stableIds, index }
      versions.set(id, version)
      if (version !== cached) {
        unchanged = false
      }
    })
  }
  return unchanged ? previous : versions
}

/** 新消息挂在指定父节点下，并选择新分支；原节点与其后续对话保持不变。 */
export const appendBranch = (
  original: Session,
  parentId: string | null,
  messages: Message[]
): Session => {
  const session = normalizeSession(original)
  const first = messages[0]
  if (!first) {
    return session
  }
  return {
    ...session,
    rootMessageId: parentId === null ? first.id : session.rootMessageId,
    messages: [
      ...session.messages.map((message) =>
        message.id === parentId
          ? {
              ...message,
              selectedChildId: first.id,
              selectionUpdatedAt: Date.now(),
            }
          : message
      ),
      ...messages.map((message, index) => ({
        ...message,
        parentId: messages[index - 1]?.id ?? parentId,
        selectedChildId: messages[index + 1]?.id,
        ...(parentId === null && index === 0
          ? { rootSelectionUpdatedAt: Date.now() }
          : {}),
      })),
    ],
  }
}

/** 仅允许切换当前路径上某一节点的兄弟版本，恢复该版本已选中的后续分支。 */
export const selectVersion = (original: Session, messageId: string): Session => {
  const session = normalizeSession(original)
  const message = session.messages.find((item) => item.id === messageId)
  if (!message || !getVisibleMessages(session).some((item) => item.parentId === message.parentId)) {
    return original
  }
  return {
    ...session,
    rootMessageId: message.parentId === null ? message.id : session.rootMessageId,
    messages: session.messages.map((item) => {
      if (message.parentId === null && item.id === message.id) {
        return { ...item, rootSelectionUpdatedAt: Date.now() }
      }
      if (message.parentId !== null && item.id === message.parentId) {
        return {
          ...item,
          selectedChildId: message.id,
          selectionUpdatedAt: Date.now(),
        }
      }
      return item
    }),
  }
}
