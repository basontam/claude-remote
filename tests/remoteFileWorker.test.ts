import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { PassThrough, Writable } from 'node:stream'
import { deflateSync, inflateSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FileClient } from '../src/main/fileDiscovery'

interface MockFileWorkerChild {
  args: string[]
  header: string
  requests: Array<{ id: number; req: Record<string, unknown> }>
  kill: ReturnType<typeof vi.fn>
  crash: () => void
  reply: (id:number,data:unknown) => void
}

const harness = vi.hoisted(() => {
  const handlers = new Map<string, Function>()
  const quitHooks: Function[] = []
  const children: MockFileWorkerChild[] = []
  let responder: (id: number, req: Record<string, unknown>) => Record<string, unknown> | undefined = (id) => ({
    id,
    ok: true,
    data: {},
  })

  const spawn = vi.fn((_file: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough
      stderr: PassThrough
      stdin: Writable
      kill: ReturnType<typeof vi.fn>
    }
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = vi.fn(() => {
      child.stdout.end()
      child.stderr.end()
    })
    let buffer = ''
    let gotHeader = false
    const record: MockFileWorkerChild = {
      args,
      header: '',
      requests: [],
      kill: child.kill,
      crash: () => child.emit('close', 1),
      reply: (id,data) => { child.stdout.write(JSON.stringify({id,ok:true,data}) + '\n') },
    }
    child.stdin = new Writable({
      write(chunk, _enc, done) {
        buffer += chunk.toString('utf8')
        let nl: number
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl)
          buffer = buffer.slice(nl + 1)
          if (!gotHeader) {
            gotHeader = true
            record.header = line
          } else {
            const parsed = JSON.parse(line) as { id: number; req: Record<string, unknown> }
            record.requests.push(parsed)
            const reply = responder(parsed.id, parsed.req)
            if (reply !== undefined) setImmediate(() => {
              if (!child.stdout.writableEnded) {
                child.stdout.write(JSON.stringify(reply) + '\n')
              }
            })
          }
        }
        done()
      },
    })
    children.push(record)
    return child
  })

  return {
    handlers,
    quitHooks,
    children,
    spawn,
    setResponder(fn: typeof responder) {
      responder = fn
    },
  }
})

vi.mock('electron', () => ({
  app: { on: (_name: string, fn: Function) => harness.quitHooks.push(fn) },
  BrowserWindow: { fromWebContents: () => ({}) },
  dialog: { showSaveDialog: vi.fn() },
  shell: { showItemInFolder: vi.fn() },
  ipcMain: { handle: (name: string, fn: Function) => harness.handlers.set(name, fn) },
}))
vi.mock('node:child_process', () => ({
  spawn: harness.spawn,
  execFile: vi.fn(),
}))

import { closeAllFileWorkers, closeIdleFileWorkers, runPersistentFileOp, warmFileWorker } from '../src/main/remoteFileWorker'
import { setupRemoteFiles } from '../src/main/remoteFiles'

afterEach(() => {
  closeAllFileWorkers()
  for (const fn of harness.quitHooks.splice(0)) fn()
  harness.handlers.clear()
  harness.children.length = 0
  harness.spawn.mockClear()
  vi.useRealTimers()
})

function makeClient(key = 'tmux:1:1:$1:100'): FileClient {
  return {
    target: { key, host: 'dev-box.internal', root: '/opt/claude-code/workspace/claude/demo' },
    lifetime: new AbortController(),
  }
}

describe('常驻单向出向 RemoteFileWorker 与秒开预览缓存', () => {
  it('预热后 inspect+preview 仅需 1 次 RPC、0 次额外 SSH，并严格保留安全参数', async () => {
    const client = makeClient()
    const content = Buffer.from('# 远端文档\n\n秒开预览验证内容\n', 'utf8')
    const version = '1:42:1700000000:1700000000'
    const encoded = deflateSync(content).toString('base64')

    harness.setResponder((id, req) => {
      if (req.op === 'open-preview' && req.path === 'docs/readme.md') {
        if (req.cachedVersion === version) {
          return { id, ok: true, data: { kind: 'file', size: content.length, version, unchanged: true } }
        }
        return {
          id,
          ok: true,
          data: { kind: 'file', size: content.length, version, encoding: 'zlib+b64', data: encoded },
        }
      }
      if (req.op === 'search') {
        return { id, ok: true, data: { matches: ['docs/readme.md'], complete: true } }
      }
      return { id, ok: false, error: 'TTMUX_PATH_MISSING' }
    })

    setupRemoteFiles(async () => client, () => {})
    warmFileWorker(client)
    expect(harness.spawn).toHaveBeenCalledTimes(1)

    const worker = harness.children[0]
    expect(worker.args).toContain('-T')
    expect(worker.args).toContain('-a')
    expect(worker.args).toContain('-x')
    expect(worker.args).toContain('ClearAllForwardings=yes')
    expect(worker.args).toContain('PermitLocalCommand=no')
    expect(worker.args).toContain('ForwardAgent=no')
    expect(worker.args).toContain('RemoteCommand=none')
    expect(worker.args.at(-1)).toMatch(/^python3 -I -B -c /)
    expect(inflateSync(Buffer.from(worker.header, 'base64')).toString('utf8')).toContain('def serve(')

    const invoke = harness.handlers.get('remote:files')!
    const event = { sender: { send: vi.fn(), isDestroyed: () => false } }

    // 1. inspect 通过 open-preview 一次拿到元数据 + 内联压缩正文并写入预览缓存
    const inspected = await invoke(event, 1, 'req-1', 'inspect', 'docs/readme.md', 0, client.target.key)
    expect(inspected).toEqual({ kind: 'file', size: content.length, downloadReason: '' })
    expect(worker.requests.length).toBe(1)
    expect(worker.requests[0].req.op).toBe('open-preview')

    // 2. 紧接着触发 preview 直接命中主进程新鲜缓存，零远端请求！
    const localPath = await invoke(event, 1, 'req-2', 'preview', 'docs/readme.md', 0, client.target.key)
    expect(worker.requests.length).toBe(1)
    expect(await readFile(localPath)).toEqual(content)

    // 3. @ 文件搜索复用同一条常驻连接
    const found = await invoke(event, 1, 'req-3', 'search', 'readme', 0, client.target.key)
    expect(found).toEqual({ matches: ['docs/readme.md'], complete: true })
    expect(harness.spawn).toHaveBeenCalledTimes(1)

    // 4. 远端文件不存在错误不破坏常驻连接，后续请求继续复用
    await expect(invoke(event, 1, 'req-4', 'inspect', 'missing.md', 0, client.target.key)).rejects.toThrow('TTMUX_PATH_MISSING')
    expect(harness.spawn).toHaveBeenCalledTimes(1)

    // 5. 再次 inspect 携带 cachedVersion 命中 unchanged: true（零正文回传）
    const inspectedAgain = await invoke(event, 1, 'req-5', 'inspect', 'docs/readme.md', 0, client.target.key)
    expect(inspectedAgain.kind).toBe('file')
    expect(worker.requests.at(-1)?.req.cachedVersion).toBe(version)
    expect(harness.spawn).toHaveBeenCalledTimes(1)
  })

  it('预热后首次响应耗时五秒不重连，已就绪读超时后的并发请求只共用一个替代连接', async () => {
    vi.useFakeTimers()
    const client = makeClient()
    harness.setResponder(() => undefined)
    warmFileWorker(client)
    const first = runPersistentFileOp(client,{op:'list'})
    await vi.advanceTimersByTimeAsync(5000)
    expect(harness.children).toHaveLength(1)
    const original = harness.children[0]
    expect(original.kill).not.toHaveBeenCalled()
    original.reply(1,'ready')
    await expect(first).resolves.toBe('ready')

    const requests = ['a','b','c'].map(path=>runPersistentFileOp(client,{op:'list',path}))
    harness.setResponder((id,req)=>({id,ok:true,data:req.path}))
    await vi.advanceTimersByTimeAsync(3501)
    expect(harness.children).toHaveLength(2)
    expect(original.kill).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(10)
    expect(await Promise.all(requests)).toEqual(['a','b','c'])
    expect(harness.children[1].requests.map(r=>r.req.path)).toEqual(['a','b','c'])
  })

  it('旧生命周期读失败时不能反向替换同键的新通道', async () => {
    const oldClient = makeClient(), newClient = makeClient()
    warmFileWorker(oldClient)
    harness.setResponder(() => undefined)
    const oldRead = runPersistentFileOp(oldClient,{op:'list'})
    const rejected = expect(oldRead).rejects.toThrow()
    const newRead = runPersistentFileOp(newClient,{op:'list'})
    await rejected
    expect(harness.children).toHaveLength(2)
    const newWorker = harness.children[1]
    expect(newWorker.kill).not.toHaveBeenCalled()
    newWorker.reply(1,'new')
    await expect(newRead).resolves.toBe('new')
  })

  it('唤醒只回收空闲文件通道，不打断正在处理和排队的读取', async () => {
    const client = makeClient()
    harness.setResponder(() => undefined)
    warmFileWorker(makeClient('idle'))
    const first = runPersistentFileOp(client,{op:'list'})
    const queued = runPersistentFileOp(client,{op:'inspect'})
    const [idle,busy] = harness.children
    closeIdleFileWorkers()
    expect(idle.kill).toHaveBeenCalledOnce()
    expect(busy.kill).not.toHaveBeenCalled()
    busy.reply(1,'first')
    closeIdleFileWorkers()
    expect(busy.kill).not.toHaveBeenCalled()
    busy.reply(2,'second')
    expect(await Promise.all([first,queued])).toEqual(['first','second'])
    closeIdleFileWorkers()
    expect(busy.kill).toHaveBeenCalledOnce()
  })

  it('复用连接意外断开时自动重建并无感重试一次', async () => {
    const client = makeClient('tmux:2:2:$2:200')
    harness.setResponder((id, req) => ({ id, ok: true, data: { op: req.op, ok: 1 } }))

    const first = await runPersistentFileOp(client, { op: 'list', root: client.target.root, path: '' })
    expect(first).toEqual({ op: 'list', ok: 1 })
    expect(harness.spawn).toHaveBeenCalledTimes(1)

    // 模拟复用长连接在下次写入前断开
    harness.children[0].crash()
    const second = await runPersistentFileOp(client, { op: 'list', root: client.target.root, path: '' })
    expect(second).toEqual({ op: 'list', ok: 1 })
    expect(harness.spawn).toHaveBeenCalledTimes(2)
  })
})
