import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openNotificationQueue } from '../src/main/notificationQueue'
import { sameNotificationTarget, type NewNotification } from '../src/shared/notification'
import { detectAgent, detectCodexApproval } from '../src/renderer/utils/agentDetect'

let directory: string
let path: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ttmux-notification-test-'))
  path = join(directory, 'notification-queue.json')
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

const first: NewNotification = {
  type: 'done', paneId: 1, title: '构建已完成', detail: '退出码为 0', sourceId: 'first',
  target: { workspaceUuid: 'work-a', bufferKey: 'pane-a' },
}
const second: NewNotification = {
  ...first, paneId: 2, sourceId: 'second', target: { workspaceUuid: 'work-b', bufferKey: 'pane-b' },
}

describe('通知历史', () => {
  it('重复上报只返回原 ID，重启后也保留原已读状态', () => {
    const queue = openNotificationQueue(path)
    const { event } = queue.add(first)
    expect(queue.markRead(event.id)).toBe(true)
    expect(queue.markRead(event.id)).toBe(false)
    expect(queue.markRead(-1)).toBe(false)

    const restored = openNotificationQueue(path)
    expect(restored.add({ ...first, title: '重试' })).toEqual({ event: { ...event, read: true }, added: false })
    expect(restored.list()).toEqual([{ ...event, read: true }])
  })

  it('保留同文的独立消息，按事件 ID 标读时其他窗格不受影响', () => {
    const queue = openNotificationQueue(path)
    const a = queue.add(first).event
    const b = queue.add(second).event
    expect(a.id).not.toBe(b.id)
    queue.markRead(a.id)
    expect(queue.list().filter(event => !event.read)).toEqual([b])
    expect(queue.markAllRead()).toBe(true)
    expect(openNotificationQueue(path).list().map(event => event.read)).toEqual([true, true])
  })

  it('兼容旧队列，保留旧事件 ID 且不把临时窗格号当作稳定目标', () => {
    const id = Date.now() + 1_000_000
    writeFileSync(path, JSON.stringify([
      { id, title: '历史未读', type: 'done', paneId: 2, notificationId: 17, timestamp: 1 },
      { id: id - 1, title: '历史已读', type: 'done', paneId: 1, timestamp: 2, read: true },
    ]))
    const queue = openNotificationQueue(path)
    expect(queue.list().map(event => [event.id, event.read, event.target])).toEqual([
      [id - 1, true, undefined], [id, false, undefined],
    ])
    expect(queue.add(first).event.id).toBe(id + 1)
    expect(queue.markRead(id)).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf8'))[1]).toMatchObject({ id, notificationId: 17, read: true })
  })
})

it('只匹配同一工作区、窗格和远端会话', () => {
  const target = { workspaceUuid: 'work-a', bufferKey: 'pane-a', remote: 'remote-a' }
  expect(sameNotificationTarget(target, { ...target })).toBe(true)
  expect(sameNotificationTarget(target, { ...target, workspaceUuid: 'work-b' })).toBe(false)
  expect(sameNotificationTarget(target, { ...target, bufferKey: 'pane-b' })).toBe(false)
  expect(sameNotificationTarget(target, { ...target, remote: 'remote-b' })).toBe(false)
})

it('终端提示按窗格节流，多会话的同类提示均可入队', () => {
  expect(detectAgent('Gemini waiting', 1)).toBe('Gemini')
  expect(detectAgent('Gemini waiting', 1)).toBeNull()
  expect(detectAgent('Gemini waiting', 2)).toBe('Gemini')
  expect(detectCodexApproval('Allow shell_command', 1)).toBeTruthy()
  expect(detectCodexApproval('Allow shell_command', 1)).toBeNull()
  expect(detectCodexApproval('Allow shell_command', 2)).toBeTruthy()
})
