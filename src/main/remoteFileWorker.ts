import * as childProcess from 'node:child_process'
import { deflateSync } from 'node:zlib'
import helper from '../../resources/remote/workspace-read.py?raw'
import { quote, sshArgs, sshExecutable } from './remoteAttach'
import type { FileClient, FileOrigin } from './fileDiscovery'

const compressedHelper = deflateSync(helper).toString('base64')
// 首行为压缩后的 workspace-read.py，随后每行一条 NDJSON 请求；与 sessionControlWorker 同构的纯出向只读长连接。
// 保持 "python3 -I -B -c " 前缀以兼容隔离测试桩，并在 serve() 内显式 flush。
const workerBootstrap =
  "import sys,base64,zlib;ns={'__name__':'ttmux_file_worker'};" +
  "exec(compile(zlib.decompress(base64.b64decode(sys.stdin.buffer.readline())),'workspace-read.py','exec'),ns);" +
  "ns['serve']()"

const IDLE_TIMEOUT_MS = 90 * 1000
const REQUEST_TIMEOUT_MS = 15_000
const REUSED_FAST_TIMEOUT_MS = 3_500
// 支持 1 MiB 压缩内联文件 + base64 膨胀与 JSON 封装
const MAX_LINE_BYTES = 4 * 1024 * 1024

interface QueuedFileRequest {
  id: number
  payload: string
  timeoutMs: number
  signal?: AbortSignal
  onAbort?: () => void
  resolve: (data: any) => void
  reject: (error: Error) => void
}

interface FileWorker {
  readonly closed: boolean
  readonly idle: boolean
  readonly lifetime: AbortSignal
  readonly connectionKey: string
  send: (req: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number) => Promise<any>
  close: (error?: Error) => void
}

export class RemoteFileHelperError extends Error {
  constructor(readonly remoteReason: string) {
    super(remoteReason)
    this.name = 'RemoteFileHelperError'
  }
}

const workers = new Map<string, FileWorker>()

function workerMapKey(target: FileOrigin): string {
  return JSON.stringify([target.host, target.options || [], target.key])
}

export function canUsePersistentFileWorker(): boolean {
  try {
    return typeof childProcess.spawn === 'function'
  } catch {
    return false
  }
}

function buildWorkerSshArgs(target: FileOrigin): string[] {
  return [
    '-o', 'PermitLocalCommand=no',
    '-o', 'RemoteCommand=none',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ForwardAgent=no',
    ...(target.options || []),
    ...sshArgs(target.host, false),
    'python3 -I -B -c ' + quote(workerBootstrap),
  ]
}

function openWorker(client: FileClient, mapKey: string): FileWorker {
  const child = childProcess.spawn(sshExecutable, buildWorkerSshArgs(client.target), {
    windowsHide: true,
    signal: client.lifetime.signal,
  })
  const queue: QueuedFileRequest[] = []
  let active: QueuedFileRequest | undefined
  let nextId = 1
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let requestTimer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  let ready = false
  let pendingChunks: Buffer[] = []
  let pendingBytes = 0

  function detachAbort(item: QueuedFileRequest): void {
    if (item.signal && item.onAbort) {
      item.signal.removeEventListener('abort', item.onAbort)
      item.onAbort = undefined
    }
  }

  function close(error = Error('远端文件通道已关闭')): void {
    if (closed) return
    closed = true
    clearTimeout(idleTimer)
    clearTimeout(requestTimer)
    pendingChunks = []
    pendingBytes = 0
    if (workers.get(mapKey) === handle) {
      workers.delete(mapKey)
    }
    if (active) {
      const current = active
      active = undefined
      detachAbort(current)
      current.reject(error)
    }
    while (queue.length > 0) {
      const item = queue.shift()!
      detachAbort(item)
      item.reject(error)
    }
    try {
      child.kill()
    } catch {
      /* ignore */
    }
  }

  function armIdle(): void {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => close(Error('远端文件通道空闲回收')), IDLE_TIMEOUT_MS)
  }

  function pump(): void {
    if (closed || active || queue.length === 0) return
    clearTimeout(idleTimer)
    const item = queue.shift()!
    if (item.signal?.aborted) {
      detachAbort(item)
      item.reject(Error('已取消'))
      pump()
      return
    }
    active = item
    requestTimer = setTimeout(() => close(Error('远端文件读取超时')), ready ? item.timeoutMs : REQUEST_TIMEOUT_MS)
    try {
      child.stdin.write(item.payload)
    } catch (error) {
      close(error instanceof Error ? error : Error('远端文件请求写入失败'))
    }
  }

  function handleLine(line: string): void {
    if (!active || Buffer.byteLength(line) > MAX_LINE_BYTES) {
      close(Error('远端文件响应异常'))
      return
    }
    let parsed: { id?: unknown; ok?: unknown; data?: unknown; error?: unknown }
    try {
      parsed = JSON.parse(line)
    } catch {
      close(Error('远端文件响应格式无效'))
      return
    }
    if (!parsed || typeof parsed !== 'object' || parsed.id !== active.id) {
      close(Error('远端文件响应序号不匹配'))
      return
    }
    if (typeof parsed.ok !== 'boolean') {
      close(Error('远端文件响应格式无效'))
      return
    }
    ready = true
    const current = active
    active = undefined
    clearTimeout(requestTimer)
    detachAbort(current)
    if (parsed.ok === true) {
      current.resolve(parsed.data)
    } else {
      const reason = typeof parsed.error === 'string' ? parsed.error : '远端读取失败'
      current.reject(new RemoteFileHelperError(reason))
    }
    if (queue.length > 0) pump()
    else armIdle()
  }

  child.stdout.on('data', (chunk: Buffer | string) => {
    if (closed) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
    let offset = 0
    while (offset < buf.length) {
      const nl = buf.indexOf(0x0a, offset)
      if (nl === -1) {
        const tail = buf.subarray(offset)
        pendingBytes += tail.length
        if (pendingBytes > MAX_LINE_BYTES) {
          close(Error('远端文件响应超出单行上限'))
          return
        }
        pendingChunks.push(tail)
        return
      }
      const part = buf.subarray(offset, nl)
      if (pendingBytes + part.length > MAX_LINE_BYTES) {
        close(Error('远端文件响应超出单行上限'))
        return
      }
      const full = pendingChunks.length > 0 ? Buffer.concat([...pendingChunks, part]) : part
      pendingChunks = []
      pendingBytes = 0
      offset = nl + 1
      const line = full.toString('utf8').replace(/\r$/, '')
      handleLine(line)
      if (closed) return
    }
  })

  child.stderr.on('data', () => {
    /* 丢弃 stderr 防止子进程缓冲区阻塞 */
  })
  child.on('error', err => close(err instanceof Error ? err : Error('远端文件通道错误')))
  child.stdin.on('error', err => close(err instanceof Error ? err : Error('远端文件输入关闭')))
  child.on('close', () => close())

  const handle: FileWorker = {
    get closed() {
      return closed
    },
    get idle() {
      return !active && queue.length === 0
    },
    lifetime: client.lifetime.signal,
    connectionKey: client.target.key,
    close,
    send(req: Record<string, unknown>, signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS) {
      if (signal?.aborted) return Promise.reject(Error('已取消'))
      if (closed) return Promise.reject(Error('远端文件通道已关闭'))
      const id = nextId++
      const payload = JSON.stringify({ id, req }) + '\n'
      return new Promise<any>((resolve, reject) => {
        const item: QueuedFileRequest = { id, payload, timeoutMs, signal, resolve, reject }
        if (signal) {
          item.onAbort = () => {
            if (active === item) {
              // 正在执行中的请求被取消，关闭当前 worker 避免慢查询（如 find）阻塞后续点击
              close(Error('已取消'))
              return
            }
            const idx = queue.indexOf(item)
            if (idx >= 0) {
              queue.splice(idx, 1)
              detachAbort(item)
              reject(Error('已取消'))
            }
          }
          signal.addEventListener('abort', item.onAbort, { once: true })
        }
        queue.push(item)
        pump()
      })
    },
  }

  try {
    child.stdin.write(compressedHelper + '\n')
  } catch (error) {
    close(error instanceof Error ? error : Error('远端文件初始化失败'))
  }
  if (!closed) armIdle()
  return handle
}

function workerFor(client: FileClient, key: string): FileWorker {
  if (client.lifetime.signal.aborted) throw Error('已取消')
  const current = workers.get(key)
  if (current && !current.closed && current.lifetime === client.lifetime.signal) return current
  current?.close()
  const worker = openWorker(client, key)
  if (!worker.closed) workers.set(key, worker)
  return worker
}

export function warmFileWorker(client: FileClient): void {
  if (!canUsePersistentFileWorker() || client.lifetime.signal.aborted) return
  try {
    workerFor(client, workerMapKey(client.target))
  } catch {
    /* 静默预热失败不影响后续按需建连 */
  }
}

export async function runPersistentFileOp(
  client: FileClient,
  req: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<any> {
  if (signal?.aborted) throw Error('已取消')
  const mapKey = workerMapKey(client.target)
  const previous = workers.get(mapKey)
  const worker = workerFor(client, mapKey)
  const fastOp = req.op === 'open-preview' || req.op === 'inspect' || req.op === 'stat' || req.op === 'list'
  try {
    return await worker.send(req, signal, fastOp ? REUSED_FAST_TIMEOUT_MS : REQUEST_TIMEOUT_MS)
  } catch (error) {
    if (error instanceof RemoteFileHelperError) throw error
    if (signal?.aborted || client.lifetime.signal.aborted) throw Error('已取消')
    // 复用的空闲长连接若因网络抖动断开，自动建新连接无缝重试一次（所有文件读操作幂等）
    const replacement = workers.get(mapKey)
    if (previous === worker && worker.closed && (!replacement || replacement.lifetime === client.lifetime.signal)) {
      return workerFor(client, mapKey).send(req, signal, REQUEST_TIMEOUT_MS)
    }
    throw error
  }
}

export function closeFileWorkersByKey(connectionKey: string): void {
  for (const [mapKey, worker] of workers) {
    if (worker.connectionKey === connectionKey) {
      workers.delete(mapKey)
      worker.close()
    }
  }
}

export function closeIdleFileWorkers(): void {
  for (const worker of workers.values()) {
    if (worker.idle) worker.close()
  }
}

export function closeAllFileWorkers(): void {
  for (const [mapKey, worker] of workers) {
    workers.delete(mapKey)
    worker.close()
  }
}
