import { execFile } from 'node:child_process'
import type { RemoteQuotaWindow } from '../shared/remoteQuota'
import { quote, sshArgs, sshExecutable } from './remoteAttach'

export interface LifecycleSample {
  binding: string
  matched: boolean
  fiveHour: RemoteQuotaWindow | null
  sevenDay: RemoteQuotaWindow | null
}

const maxOutput = 32 * 1024
const reader = `
import json, os, signal, stat

ROOT = "/opt/claude-code/runtime/lifecycle/"
signal.alarm(8)

def read(name, limit):
    try:
        fd = os.open(ROOT + name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as file:
            info = os.fstat(file.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
                return None
            data = file.read(limit + 1)
        if len(data) <= limit:
            return json.loads(data.decode("utf-8"))
    except (OSError, ValueError, RecursionError):
        return None

def pick(obj, names):
    if type(obj) is not dict:
        return None
    clean = {}
    for key in names.split():
        value = obj.get(key)
        if (type(value) is str and len(value) <= 96 or type(value) is bool or
                type(value) in (int, float) and abs(value) <= 10**12):
            clean[key] = value
    return clean

def status():
    return pick(read("status.json", 8192),
                "schema_version state auth_ready container_id binding_sha256 observed_at")

before = status()
raw = read("quota-status.json", 32768)
after = status()
quota = pick(raw, "schema_version runtime_binding_sha256 published_at")
entry = raw.get("entry") if quota is not None else None
clean = pick(entry, "provider source billing_mode status observed_at")
if clean is not None:
    windows = entry.get("windows")
    if type(windows) is list and len(windows) <= 16:
        clean["windows"] = [pick(window, "duration_minutes kind resets_at status used_percent")
                            for window in windows]
    quota["entry"] = clean
print(json.dumps({"quota": quota, "before": before, "after": after}, allow_nan=False, separators=(",", ":")))
`
const command = 'python3 -IB -c ' + quote(reader)
const hostPattern = /^(?:[a-z0-9_][\w.-]*@)?(?:[a-z0-9_][\w.-]*|\[[a-f0-9:]+\]|[a-f0-9]*:[a-f0-9:]+)$/i

export function validQuotaHost(host: unknown): host is string {
  return typeof host === 'string' && host.length <= 255 && !/\s/.test(host) && hostPattern.test(host)
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

function digest(value: unknown): string | undefined {
  if (typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase()
}

function isoTime(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length > 40) return
  const date = /^(\d{4})-(\d\d)-(\d\d)T\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.exec(value)
  if (!date) return
  const [, y, m, d] = date
  const year = Number(y), month = Number(m), day = Number(d)
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  if (!days || day < 1 || day > days) return
  const at = Date.parse(value)
  if (Number.isFinite(at)) return at
}

function readyStatus(value: unknown) {
  const status = record(value)
  if (status?.schema_version !== 1 || status.state !== 'ready' || status.auth_ready !== true ||
      isoTime(status.observed_at) === undefined) return
  const binding = digest(status.binding_sha256), container = digest(status.container_id)
  if (binding && container) return { binding, container }
}

function readWindow(windows: unknown[], kind: 'five_hour' | 'seven_day', sampledAt: number): RemoteQuotaWindow | null {
  const candidates = windows.map(record).filter(window => window?.kind === kind)
  if (candidates.length !== 1) return null
  const window = candidates[0]!
  const used = window.used_percent
  const resetsAt = isoTime(window.resets_at)
  if (window.duration_minutes !== (kind === 'five_hour' ? 300 : 10080) ||
      window.status !== 'available' || typeof used !== 'number' || !Number.isFinite(used) ||
      used < 0 || used > 100 || resetsAt === undefined) return null
  return { remainingPercent: 100 - used, resetsAt: resetsAt / 1000, sampledAt, source: '服务器快照' }
}

export function parseLifecycleQuota(quota: unknown, statusBefore: unknown, statusAfter: unknown): LifecycleSample | undefined {
  const snapshot = record(quota)
  if (snapshot?.schema_version !== 1 || isoTime(snapshot.published_at) === undefined) return
  const binding = digest(snapshot.runtime_binding_sha256)
  const entry = record(snapshot.entry)
  if (!binding || entry?.provider !== 'claude' || entry.source !== 'claude_cli_usage' ||
      entry.billing_mode !== 'subscription' || entry.status !== 'available') return
  const sampledAt = isoTime(entry.observed_at)
  const windows: unknown = entry.windows
  if (sampledAt === undefined || !Array.isArray(windows) || windows.length > 16) return
  const fiveHour = readWindow(windows, 'five_hour', sampledAt)
  const sevenDay = readWindow(windows, 'seven_day', sampledAt)
  if (!fiveHour && !sevenDay) return
  const before = readyStatus(statusBefore), after = readyStatus(statusAfter)
  // 两次核验都通过才允许作为实时值。保留已核验格式的历史样本及其原采样时间。
  const matched = before?.binding === binding && after?.binding === binding && before.container === after.container
  return { binding, matched, fiveHour, sevenDay }
}

export async function fetchLifecycleQuota(host: string): Promise<LifecycleSample | undefined> {
  if (!validQuotaHost(host)) return
  return new Promise(resolve => {
    try {
      execFile(sshExecutable, ['-n', '-o', 'UpdateHostKeys=no', ...sshArgs(host, false), command],
        { timeout: 12000, maxBuffer: maxOutput, encoding: 'utf8', windowsHide: true }, (error, stdout) => {
          if (error || typeof stdout !== 'string' || Buffer.byteLength(stdout) > maxOutput) return resolve(undefined)
          try {
            const reply = record(JSON.parse(stdout))
            resolve(reply && parseLifecycleQuota(reply.quota, reply.before, reply.after))
          } catch { resolve(undefined) }
        })
    } catch { resolve(undefined) }
  })
}
