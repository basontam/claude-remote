export interface RemoteRelayStatus {
  supported: boolean
  installed: boolean
  outdated?: boolean
  host: string
  mode?: 'container' | 'host'
  scope?: string
  passthrough?: 'on' | 'off' | 'unknown'
  tmuxNote?: string
  reason: string
}

export interface RemoteRelaySetRequest {
  host: string
  enabled: boolean
}

export function parseRemoteRelayStatus(stdout: string, host: string): RemoteRelayStatus {
  const raw = JSON.parse(stdout)
  if (!raw || typeof raw !== 'object' || typeof raw.supported !== 'boolean' || typeof raw.installed !== 'boolean') {
    throw new Error('invalid relay status')
  }
  const mode = raw.mode === 'container' || raw.mode === 'host' ? raw.mode : undefined
  const passthrough = raw.passthrough === 'on' || raw.passthrough === 'off' || raw.passthrough === 'unknown' ? raw.passthrough : undefined
  return {
    supported: raw.supported,
    installed: raw.installed,
    ...(typeof raw.outdated === 'boolean' ? { outdated: raw.outdated } : {}),
    host,
    ...(mode ? { mode } : {}),
    ...(typeof raw.scope === 'string' && raw.scope ? { scope: raw.scope } : {}),
    ...(passthrough ? { passthrough } : {}),
    ...(typeof raw.tmuxNote === 'string' && raw.tmuxNote ? { tmuxNote: raw.tmuxNote } : {}),
    reason: typeof raw.reason === 'string' ? raw.reason : '',
  }
}
