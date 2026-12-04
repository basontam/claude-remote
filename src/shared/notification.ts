export interface NotificationTarget {
  workspaceUuid: string
  bufferKey: string
  remote?: string
}

export interface NotificationPane {
  paneId: number
  target: NotificationTarget
  project: string
}

export type BallEventType = 'error' | 'done' | 'attention'

export interface BallEvent {
  id: number
  type: BallEventType
  paneId: number
  target?: NotificationTarget
  sourceId?: string
  agent?: string
  project?: string
  approvalId?: number
  title: string
  detail?: string
  timestamp: number
  read: boolean
}

export type NewNotification = Omit<BallEvent, 'id' | 'timestamp' | 'read'>

export function sameNotificationTarget(a: NotificationTarget, b: NotificationTarget): boolean {
  return a.workspaceUuid === b.workspaceUuid && a.bufferKey === b.bufferKey && a.remote === b.remote
}
