export type NotchWorkPhase =
  | 'working'
  | 'thinking'
  | 'tool'
  | 'agents'
  | 'approval'
  | 'question'
  | 'finished'
  | 'idle'

export interface NotchSessionStatus {
  paneId: number
  sessionId: string
  title: string
  project?: string
  host?: string
  phase: NotchWorkPhase
  shortTitle: string
  detail: string
  toolName?: string
  toolTag?: string
  startedAtMs?: number
  turnStartedAtMs?: number
  stepCount: number
  activeSubagents: number
  isFocused: boolean
  updatedAtMs: number
}

export interface NotchStatusPayload {
  version: 1
  appPid: number
  updatedAtMs: number
  sessions: NotchSessionStatus[]
}
