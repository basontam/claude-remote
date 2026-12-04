import type { ProcessRecord } from './agentProcess'
import { projectPath, type FileDirectory } from '../shared/remoteWorkspace'
import { parseRelayPayload, type RelayPayload } from './usageRelay'

const mountedProject = (path?: string) => path?.replace(/^\/workspace(?=\/|$)/, '/opt/claude-code/workspace')
  .match(/^\/opt\/claude-code\/workspace\/claude\/[^/]+/)?.[0]

export type FileOrigin = { key: string; host: string; options?: string[]; root?: string; attachmentRoot?:string|null; session?: string; identity?: string; manual?: boolean }
export type FileClient = { target: FileOrigin & {root: string}; lifetime: AbortController }

// CIM reports the Windows command line, not PowerShell source. Never execute it.
function argv(s: string) {
  const result: string[] = []
  let arg = '', quoted = false, started = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (!quoted && /\s/.test(c)) {
      if (started) result.push(arg)
      arg = ''; started = false; continue
    }
    started = true
    if (c === '"') { quoted = !quoted; continue }
    if (c === '\\') {
      let n = 1
      while (s[i + 1] === '\\') { i++; n++ }
      if (s[i + 1] === '"') {
        i++; arg += '\\'.repeat(n >> 1)
        if (n % 2) arg += '"'; else quoted = !quoted
      } else arg += '\\'.repeat(n)
    } else arg += c
  }
  if (started) result.push(arg)
  return quoted ? [] : result
}

export function manualOrigin(shellPid: number, records: ProcessRecord[]): FileOrigin | undefined {
  const byId = new Map(records.map(r => [r.ProcessId, r]))
  const candidates = records.filter(r => {
    if (!/^ssh(?:\.exe)?$/i.test(r.Name || '')) return false
    let p = r.ParentProcessId
    const seen = new Set<number>()
    while (p && !seen.has(p)) {
      if (p === shellPid) return true
      seen.add(p)
      const parent = byId.get(p)
      if (!/^(?:pwsh|powershell|cmd|bash|zsh|sh)(?:\.exe)?$/i.test(parent?.Name || '')) break
      p = parent?.ParentProcessId
    }
    return false
  })
  if (candidates.length !== 1) return
  const r = candidates[0], args = argv(r.CommandLine || '')
  if (!/(?:^|[\\/])ssh(?:\.exe)?$/i.test(args.shift() || '')) return
  const options: string[] = []
  let tty = false
  while (args[0]?.startsWith('-')) {
    const a = args.shift()!
    if (a === '--') break
    if (/^-[46]$/.test(a)) { options.push(a); continue }
    if (/^-[tqvACXaYx]+$/.test(a)) { tty ||= a.includes('t'); continue }
    if (a.startsWith('-o')) {
      const opt = a.slice(2) || args.shift() || ''
      if (/^(?:ServerAliveInterval|ServerAliveCountMax|ConnectTimeout)=\d+$/i.test(opt) ||
          /^(?:TCPKeepAlive|BatchMode|IdentitiesOnly)=(?:yes|no)$/i.test(opt)) {
        if (/^IdentitiesOnly=/i.test(opt)) options.push('-o', opt)
        continue
      }
      const m = /^(Port|User|IdentityFile|ProxyJump)=(.+)$/i.exec(opt)
      if (!m) return
      const flag = ({port:'p',user:'l',identityfile:'i',proxyjump:'J'} as Record<string,string>)[m[1].toLowerCase()]
      args.unshift('-' + flag, m[2]); continue
    }
    const m = /^-([pilJ])(.*)$/.exec(a)
    if (!m) return // don't replay arbitrary -o, forwarding, subsystem or config commands
    const v = m[2] || args.shift()
    if (!v || /[\x00-\x1f]/.test(v)) return
    if (m[1] === 'p' && (!/^\d{1,5}$/.test(v) || +v < 1 || +v > 65535)) return
    if (m[1] === 'l' && !/^[\w][\w.-]*$/.test(v)) return
    if (m[1] === 'i' && !/^(?:[a-z]:[\\/]|\/(?!\/)|~[\\/])/i.test(v)) return
    if (m[1] === 'J' && !/^(?:[\w.-]+@)?[\w][\w.-]*(?::\d+)?$/.test(v)) return
    options.push('-' + m[1], v)
  }
  const host = args.shift()
  if (!host || !/^(?:[\w.-]+@)?(?:[\w][\w.-]*|\[[\da-f:]+\]|[\da-f]*:[\da-f:]+)$/i.test(host)) return
  const cmd = args.join(' ')
  if (cmd && !tty && !/^(?:exec )?(?:tmux|claude(?:uk)?)(?: |$)/.test(cmd)) return
  const session = /^(?:exec )?tmux (?:a|attach|attach-session) -t ['"]?=?([\p{L}\p{N}_ -]+?)['"]?$/u.exec(cmd)?.[1]
  return { key: 'ssh:' + r.ProcessId + ':' + r.CreationDate, host, options, session, manual: true }
}

// Only live PTY output is passed here, never scrollback. A report can name a path, not a host.
export function directoryReporter(onPath: (path: string, claudeSessionId?: string) => void, onRelay?: (relay:RelayPayload)=>void) {
  let tail = ''
  return (chunk: string) => {
    const s = tail + chunk
    const re = /\x1b\](7;file:\/\/|777;ttmux;usage;)([^\x07\x1b]{1,12000})(?:\x07|\x1b\\)/g
    let m: RegExpExecArray | null, end = 0
    while ((m = re.exec(s))) {
      end = re.lastIndex
      try {
        const shell = m[1].startsWith('7;')
        const relay = shell ? undefined : parseRelayPayload(Buffer.from(m[2], 'base64').toString())
        if(relay)onRelay?.(relay)
        const path = shell ? decodeURIComponent(new URL('file://' + m[2]).pathname) : relay?.cwd
        if (projectPath(path) && !/^\/[A-Z]:\//i.test(path)) onPath(path, relay?.sid)
      } catch { /* malformed report */ }
    }
    const pos = s.lastIndexOf('\x1b]')
    tail = pos >= end && s.length - pos <= 12000 && !s.slice(pos + 2).includes('\x07')
      ? s.slice(pos) : s.endsWith('\x1b') ? '\x1b' : ''
  }
}

export function managedDirectoryReporter(target: { root?: string; claudeSessionId?: string }, onPath: (path: string) => void, onRelay?: (relay:RelayPayload)=>void) {
  let claudeReported = false
  return directoryReporter((path, sid) => {
    if (sid) {
      if (target.claudeSessionId && target.claudeSessionId !== sid) return
      claudeReported = true
    } else if (target.root || claudeReported) return
    onPath(path)
  },onRelay)
}

export class FileDirectories {
  private entries = new Map<number, { origin: FileOrigin; token: string; lifetime: AbortController; view: FileDirectory; pending?: Promise<void>; retryAt: number }>()
  constructor(private resolve: (o: FileOrigin, hint: string | undefined, signal: AbortSignal) => Promise<{root: string; cwd?: string; loginFallback?: boolean}>) {}
  forget(id: number) { this.entries.get(id)?.lifetime.abort(); this.entries.delete(id) }
  clear() { for (const id of this.entries.keys()) this.forget(id) }
  async locate(id: number, origin?: FileOrigin, hint?: string) {
    if (!origin) { this.forget(id); return null }
    const token = JSON.stringify([origin.key, origin.root, hint, origin.attachmentRoot])
    let e = this.entries.get(id)
    if (!e || e.token !== token) {
      this.forget(id)
      e = { origin, token, lifetime: new AbortController(), view: { key: token, connection: origin.key, host: origin.host }, retryAt: 0 }
      this.entries.set(id, e)
    }
    const entry = e
    if (!e.pending && Date.now() >= e.retryAt) {
      e.pending = this.resolve(origin, hint, e.lifetime.signal).then(result => {
        if (!projectPath(result.root)) throw Error('目录不可用')
        if (this.entries.get(id) !== entry) return
        if (entry.view.root && entry.view.root !== result.root) {
          entry.lifetime.abort()
          entry.lifetime = new AbortController()
        }
        entry.view = { key: JSON.stringify([token, result.root]), connection: origin.key, host: origin.host, root: result.root, cwd: projectPath(result.cwd) ? result.cwd : undefined, loginFallback: result.loginFallback }
        // A tmux pane can change cwd without emitting OSC; a missing project may also appear later.
        entry.retryAt = !result.loginFallback && (result.root === (hint || origin.root) || result.root === mountedProject(origin.root) || result.root === mountedProject(hint)) ? Infinity : Date.now() + 10000
      }).catch(() => {
        if (this.entries.get(id) !== entry) return
        entry.lifetime.abort()
        entry.lifetime = new AbortController()
        entry.view = { key: token, connection: origin.key, host: origin.host, error: '无法读取会话项目目录，请检查 SSH 登录状态、Python 3 和目录权限' }
        entry.retryAt = Date.now() + 30000
      }).finally(() => { entry.pending = undefined })
    }
    await e.pending
    return this.entries.get(id) === e ? e.view : null
  }
  client(id: number, key: string): FileClient {
    const e = this.entries.get(id)
    if (!e?.view.root || e.view.key !== key) throw Error('远端目录已切换或尚未接回')
    return { target: { ...e.origin, root: e.view.root }, lifetime: e.lifetime }
  }
}
