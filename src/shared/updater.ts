export interface UpdaterState {
  status: 'idle' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error'
  currentVersion: string
  version?: string
  releaseNotes?: string
  releaseDate?: string
  progress?: number
  error?: string
  autoCheck?: { completedAt: number; failed: boolean }
  justUpdated?: boolean
}
