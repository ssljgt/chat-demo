import test from 'node:test'
import assert from 'node:assert/strict'
import {
  getContextRounds,
  pathKey,
  findCoveredEnd,
  isSummaryHistorySupported,
} from '../src/services/chat/contextLogic.ts'

const user = (id, content = '问题') => ({
  id,
  role: 'user',
  content,
  files: [],
})

const assistant = (id, content = '回答') => ({
  id,
  role: 'assistant',
  status: 'done',
  stopReason: 'end_turn',
  blocks: [{ type: 'text', text: content }],
})

test('识别有效的 user/assistant 轮次', () => {
  const history = [
    user('u1'),
    assistant('a1'),
    user('u2'),
    assistant('a2'),
  ]
  assert.equal(getContextRounds(history).length, 2)
  assert.equal(isSummaryHistorySupported(history), true)
})

test('拒绝不完整轮次和空回答', () => {
  assert.equal(isSummaryHistorySupported([user('u1')]), false)
  assert.equal(
    isSummaryHistorySupported([user('u1'), assistant('a1', '')]),
    false,
  )
})

test('拒绝包含附件的旧历史', () => {
  const message = user('u1')
  message.files = [{ id: 'file1' }]
  assert.equal(isSummaryHistorySupported([message, assistant('a1')]), false)
})

test('拒绝包含工具块的旧历史', () => {
  const reply = assistant('a1')
  reply.blocks.push({ type: 'tool_use', id: 'tool1' })
  assert.equal(isSummaryHistorySupported([user('u1'), reply]), false)
})

test('只匹配摘要所覆盖的同一分支前缀', () => {
  const branchA = [
    user('u1'), assistant('a1'),
    user('u2'), assistant('a2'),
  ]
  const branchB = [
    user('u1'), assistant('a1'),
    user('u3'), assistant('a3'),
  ]

  const key = pathKey(branchA.slice(0, 2))
  assert.equal(findCoveredEnd(branchB, key), 2)
  assert.equal(findCoveredEnd(branchB.slice(2), key), 0)
})

test('不同分支不能复用完整路径摘要', () => {
  const branchA = [user('u1'), assistant('a1'), user('u2'), assistant('a2')]
  const branchB = [user('u1'), assistant('a1'), user('u3'), assistant('a3')]
  assert.notEqual(pathKey(branchA), pathKey(branchB))
})
