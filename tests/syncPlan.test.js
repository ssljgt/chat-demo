import test from 'node:test'
import assert from 'node:assert/strict'
import {
  needsFullSnapshot,
  planBackfill,
  settleUploadStatus,
} from '../src/services/chat/syncPlan.ts'

test('只上传云端缺失的消息，已在云端的记为已同步', () => {
  const plan = planBackfill(['a', 'b', 'c', 'd'], new Set(['a', 'c']))
  assert.deepEqual(plan.synced, ['a', 'c'])
  assert.deepEqual(plan.missing, ['b', 'd'])
})

test('缺失消息保持本地创建顺序，父消息先于子消息', () => {
  const local = ['u1', 'a1', 'u2', 'a2', 'u3']
  const plan = planBackfill(local, new Set())
  assert.deepEqual(plan.missing, local)
  assert.deepEqual(plan.synced, [])
})

test('云端为空时全部补传，全部在云端时无需上传', () => {
  assert.deepEqual(planBackfill(['a'], new Set()).missing, ['a'])
  assert.deepEqual(planBackfill(['a'], new Set(['a'])).missing, [])
})

test('重复的消息 ID 只规划一次，避免重复 upsert', () => {
  const plan = planBackfill(['a', 'a', 'b'], new Set())
  assert.deepEqual(plan.missing, ['a', 'b'])
})

test('空会话不产生补传任务', () => {
  assert.deepEqual(planBackfill([], new Set()), { synced: [], missing: [] })
})

test('中断残留的 pending / streaming 按已停止上传', () => {
  assert.equal(settleUploadStatus('pending'), 'stopped')
  assert.equal(settleUploadStatus('streaming'), 'stopped')
  assert.equal(settleUploadStatus('done'), 'done')
  assert.equal(settleUploadStatus('error'), 'error')
  assert.equal(settleUploadStatus('stopped'), 'stopped')
})

test('没有游标时需要读一次全量', () => {
  assert.equal(needsFullSnapshot(undefined, 1_000_000, 60_000), true)
})

test('旧版本游标没有全量时间，按需要全量处理', () => {
  assert.equal(needsFullSnapshot({ serverSequence: 10 }, 1_000_000, 60_000), true)
})

test('刚做过全量时只拉增量', () => {
  const now = 1_000_000
  assert.equal(needsFullSnapshot({ serverSequence: 10, fullSyncAt: now - 1000 }, now, 60_000), false)
})

test('全量过期后重新读全量', () => {
  const now = 1_000_000
  assert.equal(needsFullSnapshot({ serverSequence: 10, fullSyncAt: now - 60_000 }, now, 60_000), true)
  assert.equal(needsFullSnapshot({ serverSequence: 10, fullSyncAt: now - 59_000 }, now, 60_000), false)
})

test('全量时间异常时按需要全量处理', () => {
  assert.equal(needsFullSnapshot({ serverSequence: 0, fullSyncAt: Number.NaN }, 1_000_000, 60_000), true)
})
