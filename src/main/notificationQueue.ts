import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { BallEvent, NewNotification } from '../shared/notification'

export function openNotificationQueue(path: string) {
  const saved: unknown = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8').trimStart()) : []
  // 旧文件只保存未读队列，缺少 read 的记录按未读恢复。
  const history = new Map<number, BallEvent>()
  if (Array.isArray(saved)) {
    for (const row of saved) {
      if (!Number.isSafeInteger(row?.id) || typeof row.title !== 'string') continue
      const previous = history.get(row.id)
      history.set(row.id, { ...previous, ...row, read: previous?.read === true || row.read === true })
    }
  }
  let rows = [...history.values()].sort((a, b) => a.id - b.id)
  let nextId = Math.max(Date.now(), (rows.at(-1)?.id ?? 0) + 1)

  function save(next: BallEvent[]) {
    writeFileSync(path + '.new', JSON.stringify(next), { mode: 0o600 })
    renameSync(path + '.new', path)
    rows = next
  }

  return {
    list: () => rows.slice(),
    add(notification: NewNotification) {
      const existing = notification.sourceId && rows.find(row => row.sourceId === notification.sourceId)
      if (existing) return { event: existing, added: false }
      const event = { ...notification, id: nextId, timestamp: Date.now(), read: false }
      save([...rows, event])
      nextId++
      return { event, added: true }
    },
    markRead(id: number) {
      if (!rows.some(row => row.id === id && !row.read)) return false
      save(rows.map(row => row.id === id ? { ...row, read: true } : row))
      return true
    },
    markAllRead() {
      if (!rows.some(row => !row.read)) return false
      save(rows.map(row => row.read ? row : { ...row, read: true }))
      return true
    },
  }
}
