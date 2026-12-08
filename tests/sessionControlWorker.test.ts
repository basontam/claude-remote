import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { inflateSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RemoteAttach } from '../src/main/remoteAttach'
import type { ControlTarget } from '../src/shared/sessionControls'

interface MockWorkerChild {
  args: string[]
  header: string
  requests: Array<{ id: number; req: Record<string, unknown> }>
  kill: ReturnType<typeof vi.fn>
  crash: () => void
  reply: (id: number, data: Record<string, unknown>) => void
}

const harness = vi.hoisted(() => {
  const handle = vi.fn()
  const children: MockWorkerChild[] = []
  let responder: (id: number, req: Record<string, unknown>) => Record<string, unknown> | undefined = (id) => ({
    id,
    ok: true,
    data: { view: { phase: 'idle', generation: '1:1' }, exclusive: true },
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
    const record: MockWorkerChild = {
      args,
      header: '',
      requests: [],
      kill: child.kill,
      crash: () => child.emit('close', 1),
      reply: (id, data) => { child.stdout.write(JSON.stringify({ id, ok: true, data }) + '\n') },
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
            if (reply !== undefined) {
              setImmediate(() => {
                if (!child.stdout.writableEnded) {
                  child.stdout.write(JSON.stringify(reply) + '\n')
                }
              })
            }
          }
        }
        done()
      },
    })
    children.push(record)
    return child
  })
  return {
    handle,
    spawn,
    children,
    userData: '.',
    setResponder(fn: typeof responder) {
      responder = fn
    },
  }
})

vi.mock('electron', () => ({
  app: { getPath: () => harness.userData },
  ipcMain: { handle: harness.handle },
}))
vi.mock('../src/main/config', () => ({ loadConfig: () => ({}) }))
vi.mock('node:child_process', () => ({
  spawn: harness.spawn,
  execFile: vi.fn(),
}))

import { closeAllHostWorkers, closeControlWorker, closeIdleControlWorker, closeIdleHostWorkers, probeHostConfirm, probeHostEnsure,
  probeHostInspect, probeHostVersion, runPersistentControl, warmupHostSession } from '../src/main/sessionControlWorker'
import { setupSessionControlsIPC, submitNativeSendNow } from '../src/main/sessionControls'

const tempDirs: string[] = []
afterEach(async () => {
  closeAllHostWorkers()
  harness.spawn.mockClear()
  harness.handle.mockClear()
  harness.children.length = 0
  harness.userData = '.'
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function makeClient(sid: string, token: string, identity: string): RemoteAttach {
  return {
    status: { phase: 'connected', identity, clientToken: token },
    target: { host: 'secret-host.internal', claudeSessionId: sid },
    connectedSession: 'ttmux-claude--' + sid,
    lifetime: new AbortController(),
    nativeMessagePending: false,
  } as unknown as RemoteAttach
}

describe('宿主机请求的派发、回执与复用', () => {
  const host = 'demo'
  const sid = '01234567-89ab-4cde-8fab-0123456789ab'

  it('撤销未派发的恢复操作，不影响前后请求或其他窗格', async () => {
    harness.setResponder((id, req) => req.op === 'host-version' ? undefined : { id, data: { returncode: 0, stdout: 'ok' } })
    const first = probeHostVersion(host)
    const abort = new AbortController(), dispatched = vi.fn()
    const cancelled = probeHostEnsure(host, 'managed', sid, '/root', abort.signal, dispatched)
    const next = probeHostInspect(host, 'managed', sid)
    const child = harness.children[0]
    abort.abort()
    await expect(cancelled).rejects.toThrow('已取消')
    closeIdleHostWorkers()
    expect(child.kill).not.toHaveBeenCalled()
    child.reply(1, { version: '1' })
    await first
    await expect(next).resolves.toBe('ok')
    expect(child.requests.map(r => r.req.op)).toEqual(['host-version', 'host-inspect'])
    expect(dispatched).not.toHaveBeenCalled()
    closeIdleHostWorkers()
    expect(child.kill).toHaveBeenCalledOnce()
  })

  it('取消已发送的恢复操作保留未知状态，收到原回执后继续后续请求', async () => {
    harness.setResponder((id, req) => req.op === 'host-ensure' ? undefined : { id, data: { version: '1' } })
    const abort = new AbortController(), dispatched = vi.fn()
    const active = probeHostEnsure(host, 'managed', sid, '/root', abort.signal, dispatched)
    const next = probeHostVersion(host)
    abort.abort()
    await expect(active).rejects.toMatchObject({ deliveryUnknown: true })
    expect(dispatched).toHaveBeenCalledOnce()
    const child = harness.children[0]
    closeIdleHostWorkers()
    expect(child.kill).not.toHaveBeenCalled()
    expect(child.requests).toHaveLength(1)
    child.reply(1, { returncode: 0, stdout: 'old' })
    await expect(next).resolves.toMatchObject({ version: '1' })
    expect(harness.children).toHaveLength(1)
  })

  it.each(['host-confirm', 'host-ensure'])('失去 %s 回执不重放操作', async op => {
    harness.setResponder((id, req) => req.op === 'host-version' ? { id, data: { version: '1' } } : undefined)
    await probeHostVersion(host)
    const request = op === 'host-confirm' ? probeHostConfirm(host, 'managed', sid, sid) : probeHostEnsure(host, 'managed', sid, '/root')
    harness.children[0].crash()
    await expect(request).rejects.toMatchObject({ deliveryUnknown: true })
    expect(harness.children).toHaveLength(1)
  })

  it('保留 ensure 的远端错误，不将其误报为回执丢失', async () => {
    harness.setResponder(id => ({ id, data: { returncode: 4, stdout: 'out', stderr: 'conflict' } }))
    await expect(probeHostEnsure(host, 'managed', sid, '/root')).rejects.toMatchObject({ protocolError: true, code: 4, stderr: 'conflict' })
    harness.setResponder(id => ({ id, ok: false, data: { reason: '被拒绝' } }))
    await expect(probeHostEnsure(host, 'managed', sid, '/root')).rejects.toMatchObject({ protocolError: true, message: '被拒绝' })
  })

  it('同一次失败的多个宿主机读请求共享一次重建', async () => {
    harness.setResponder(id => ({ id, data: { version: '1' } }))
    await probeHostVersion(host)
    harness.setResponder(() => undefined)
    const a = probeHostInspect(host, 'managed', 'a'), b = probeHostInspect(host, 'managed', 'b')
    harness.setResponder((id, req) => ({ id, data: { returncode: 0, stdout: req.sid } }))
    harness.children[0].crash()
    await expect(Promise.all([a, b])).resolves.toEqual(['a', 'b'])
    expect(harness.children).toHaveLength(2)
  })

  it('同一主机不同配置单独预热与缓存，仍复用一个探测通道', async () => {
    harness.setResponder((id, req) => ({ id, data: { version: '1', defaults: { mode: req.config === '/a' ? 'plan' : 'manual' } } }))
    const a = warmupHostSession(host, '/a'), b = warmupHostSession(host, '/b')
    expect(warmupHostSession(host, '/a')).toBe(a)
    expect((await a)?.defaults?.mode).toBe('plan')
    expect((await b)?.defaults?.mode).toBe('manual')
    expect((await probeHostVersion(host, '/a')).defaults?.mode).toBe('plan')
    expect((await probeHostVersion(host, '/b')).defaults?.mode).toBe('manual')
    expect(harness.children.flatMap(w => w.requests.map(r => r.req.config))).toEqual(['/a', '/b'])
  })

  it('接管须显式确认完成，不能从计数推定', async () => {
    for (const flag of [undefined, false, true, 'true']) {
      harness.setResponder(id => ({ id, data: { confirmed: true, detachedPeers: 0, peersDetachComplete: flag } }))
      expect((await probeHostConfirm(host, 'managed', sid, sid)).peersDetachComplete).toBe(flag === true)
    }
  })
})

describe('常驻出向 SSH Control Worker 与 sessionControls IPC', () => {
  it('连续唤醒不切断或重放等待回执的 send-now', async () => {
    const client = makeClient('a', 'b', 'c')
    try {
      harness.setResponder(() => undefined)
      const sending = runPersistentControl(client, { op: 'send-now', text: 'test' })
      for (let i = 0; i < 3; i++) { closeIdleHostWorkers(); closeIdleControlWorker(client) }
      const [worker] = harness.children
      expect(worker.kill).not.toHaveBeenCalled()
      worker.reply(1, { submission:'written' })
      expect(JSON.parse((await sending).stdout)).toEqual({submission:'written'})
      expect(worker.requests.map(r=>r.req.op)).toEqual(['send-now'])
      expect(harness.children).toHaveLength(1)
    } finally { closeControlWorker(client) }
  })

  it('控制读在唤醒时不被打断，断开时所有在途读共用一个替代通道', async () => {
    const client = makeClient('a', 'b', 'c')
    try {
      harness.setResponder(id => ({ id, data: {} }))
      await runPersistentControl(client, { op: 'read' })
      harness.setResponder(() => undefined)
      const requests = ['read', 'approval-read'].map(op => runPersistentControl(client, { op }))
      closeIdleControlWorker(client)
      expect(harness.children[0].kill).not.toHaveBeenCalled()
      harness.setResponder((id, req) => ({ id, data: { op: req.op } }))
      harness.children[0].crash()
      expect((await Promise.all(requests)).map(r => JSON.parse(r.stdout).op)).toEqual(['read', 'approval-read'])
      expect(harness.children).toHaveLength(2)
      closeIdleControlWorker(client)
      expect(harness.children[1].kill).toHaveBeenCalledOnce()
    } finally { closeControlWorker(client) }
  })

  it('多次控制请求复用同一条单向出向 SSH 长连接，保留强安全参数并在断线后自动重建', async () => {
    const sid = '01234567-89ab-4cde-8fab-0123456789ab'
    const client = makeClient(sid, 'ab'.repeat(16), '9:$1:99')
    harness.setResponder((id, req) => ({
      id,
      ok: true,
      data: { echoed: req.op, seq: id },
    }))

    const first = JSON.parse((await runPersistentControl(client, { op: 'read', sid })).stdout)
    const second = JSON.parse((await runPersistentControl(client, { op: 'set-mode', targetMode: 'plan' })).stdout)
    const third = JSON.parse((await runPersistentControl(client, { op: 'select', field: 'effort' })).stdout)

    expect(first).toEqual({ echoed: 'read', seq: 1 })
    expect(second).toEqual({ echoed: 'set-mode', seq: 2 })
    expect(third).toEqual({ echoed: 'select', seq: 3 })
    // 三次请求只启动了 1 条 SSH 子进程
    expect(harness.spawn).toHaveBeenCalledTimes(1)

    const worker = harness.children[0]
    expect(worker.args).toContain('-T')
    expect(worker.args).toContain('-a')
    expect(worker.args).toContain('-x')
    expect(worker.args).toContain('ClearAllForwardings=yes')
    expect(worker.args).toContain('PermitLocalCommand=no')
    expect(worker.args.at(-1)).toContain("ns['\\''serve'\\'']()")
    expect(inflateSync(Buffer.from(worker.header, 'base64')).toString('utf8')).toContain('def serve(')

    // 模拟远端连接中断后自动重建 Worker
    worker.crash()
    const fourth = JSON.parse((await runPersistentControl(client, { op: 'read', sid })).stdout)
    expect(fourth).toEqual({ echoed: 'read', seq: 1 })
    expect(harness.spawn).toHaveBeenCalledTimes(2)

    // P1-6: SSH 重连换新 clientToken 时主动替换旧 Worker，不复用失活长连接
    ;(client.status as { clientToken: string }).clientToken = 'cd'.repeat(16)
    const fifth = JSON.parse((await runPersistentControl(client, { op: 'read', sid })).stdout)
    expect(fifth).toEqual({ echoed: 'read', seq: 1 })
    expect(harness.spawn).toHaveBeenCalledTimes(3)
    expect(harness.children[1].kill).toHaveBeenCalledTimes(1)

    closeControlWorker(client)
    expect(harness.children[2].kill).toHaveBeenCalledTimes(1)
  })

  it('IPC 拦截未确认的高危 bypassPermissions，支持 LKG 哈希兜底与写操作内联快照', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ttmux-worker-ipc-'))
    tempDirs.push(dir)
    harness.userData = dir

    const sid = '11234567-89ab-4cde-8fab-0123456789ab'
    const token = 'cd'.repeat(16)
    const identity = '7:$2:77'
    const scope = 'e'.repeat(64)
    const target: ControlTarget = { id: 5, sid, token, identity }
    const client = makeClient(sid, token, identity)

    setupSessionControlsIPC(id => (id === 5 ? client : undefined), () => {})
    const invoke = harness.handle.mock.calls[0][1]

    // 1. 未确认高危 bypassPermissions 必须在主进程即拦截，零远端调用
    const denied = await invoke({}, target, { op: 'set-mode', targetMode: 'bypassPermissions' })
    expect(denied.reason).toContain('高风险')
    expect(harness.spawn).not.toHaveBeenCalled()

    // 2. 通过 open 写入精确目录 + LKG 目录；确认磁盘不落明文 host
    harness.setResponder((id, req) => {
      if (req.op === 'open') {
        return {
          id,
          ok: true,
          data: {
            scope,
            model: 'claude-opus-4-6',
            menu: { choices: ['Opus', 'Sonnet'], modelTypes: ['Opus 4.6', 'Sonnet 4.6'], selected: 0, checked: 0, revision: 'rev-1' },
          },
        }
      }
      if (req.op === 'set-mode') {
        expect(req.includeSnapshot).toBe(true)
        return {
          id,
          ok: true,
          data: {
            receipt: 'plan',
            mode: 'plan',
            availableModes: ['manual', 'acceptEdits', 'plan'],
            snapshot: {
              view: { phase: 'idle', mode: 'plan', canCycle: true, generation: '5:1', catalogScope: scope, model: 'claude-opus-4-6' },
              exclusive: true,
              sample: {},
              hook: {},
            },
          },
        }
      }
      return { id, ok: true, data: { view: { phase: 'idle', generation: '5:1' }, exclusive: true } }
    })

    await invoke({}, target, { op: 'open', field: 'model' })
    await vi.waitFor(async () => {
      const disk = await readFile(join(dir, 'session-options-v1.json'), 'utf8')
      expect(disk).toContain('Opus')
      expect(disk).not.toContain('secret-host.internal')
      expect(disk).not.toContain(scope)
    })

    // 3. 新连接尚未完成 read（无 scope）时，op=catalog 通过 lkgChoices 返回 SWR 兜底且不污染精确 choices
    const freshClient = makeClient(sid, 'ef'.repeat(16), identity)
    harness.handle.mockClear()
    setupSessionControlsIPC(id => (id === 6 ? freshClient : undefined), () => {})
    const invokeFresh = harness.handle.mock.calls[0][1]
    const lkgReply = await invokeFresh({}, { ...target, id: 6, token: 'ef'.repeat(16) }, { op: 'catalog', field: 'model' })
    expect(lkgReply.choices).toBeUndefined()
    expect(lkgReply.lkgChoices).toEqual(['Opus', 'Sonnet'])
    expect(lkgReply.catalogSource).toBe('lkg')

    // 4. set-mode 写操作内联返回 snapshot.view 与目录，省去二次 read
    const modeReply = await invoke({}, target, { op: 'set-mode', targetMode: 'plan', expectedMode: 'manual' })
    expect(modeReply.receipt).toBe('plan')
    expect(modeReply.mode).toBe('plan')
    expect(modeReply.availableModes).toEqual(['manual', 'acceptEdits', 'plan'])
    expect(modeReply.view?.phase).toBe('idle')
    expect(modeReply.catalogs?.model).toEqual(['Opus', 'Sonnet'])
    expect(harness.spawn).toHaveBeenCalledTimes(1)

    closeControlWorker(client)
    closeControlWorker(freshClient)
  })

  it('复用长连接半开无响应时，读请求在 2.5s 内快速超时并切换新连接重试', async () => {
    vi.useFakeTimers()
    try {
      const sid = '21234567-89ab-4cde-8fab-0123456789ab'
      const client = makeClient(sid, 'aa'.repeat(16), '8:$3:88')
      let callCount = 0
      harness.setResponder((id, req) => {
        callCount++
        return { id, ok: true, data: { echoed: req.op, attempt: callCount } }
      })

      // 先建立并预热第一条常驻连接
      const firstPromise = runPersistentControl(client, { op: 'read', sid })
      await vi.advanceTimersByTimeAsync(10)
      expect(JSON.parse((await firstPromise).stdout)).toEqual({ echoed: 'read', attempt: 1 })
      expect(harness.spawn).toHaveBeenCalledTimes(1)

      // 模拟第一条连接变成半开僵尸（收不到任何响应），后续新连接恢复正常
      const origSpawn = harness.spawn.getMockImplementation()
      harness.children[0].requests.length = 0
      // 阻止第 1 条连接回包：临时拦截 stdout.write（通过覆盖 responder 仅在第二次 spawn 后回包）
      let hangFirst = true
      harness.spawn.mockImplementation((file: string, args: string[]) => {
        hangFirst = false
        return origSpawn!(file, args)
      })
      harness.setResponder((id, req) => {
        if (hangFirst) return undefined as unknown as Record<string, unknown>
        return { id, ok: true, data: { echoed: req.op, recovered: true } }
      })
      // 让第 1 条连接吞掉回包（覆写 stdin write 仅记录不回复）
      const stuckRead = runPersistentControl(client, { op: 'read', sid })
      // 2.5s 快速超时触发重建并在新连接上立即成功，无需等满 10s
      await vi.advanceTimersByTimeAsync(2600)
      const recovered = JSON.parse((await stuckRead).stdout)
      expect(recovered).toEqual({ echoed: 'read', recovered: true })
      expect(harness.spawn).toHaveBeenCalledTimes(2)
      closeControlWorker(client)
    } finally {
      vi.useRealTimers()
    }
  })

  it('send-now 复用已有常驻 SSH Worker（零二次握手），首次 read 仅附带一次 enableExtendedKeys 且崩溃不重试', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ttmux-worker-sendnow-'))
    tempDirs.push(dir)
    harness.userData = dir

    const sid = '31234567-89ab-4cde-8fab-0123456789ab'
    const token = 'ef'.repeat(16)
    const identity = '6:$4:66'
    const target: ControlTarget = { id: 9, sid, token, identity }
    const client = {
      ...makeClient(sid, token, identity),
      runNativeMessage: vi.fn((_target: ControlTarget, submit: () => Promise<'written' | 'unavailable' | 'uncertain'>) => submit()),
    } as unknown as RemoteAttach

    setupSessionControlsIPC(id => (id === 9 ? client : undefined), () => {})
    const invoke = harness.handle.mock.calls[0][1]

    harness.setResponder((id, req) => {
      if (req.op === 'read') {
        return {
          id,
          ok: true,
          data: {
            view: { phase: 'busy', nativeInput: 'busy', sendNow: true, generation: '9:100', extendedKeys: true },
            exclusive: true,
          },
        }
      }
      if (req.op === 'send-now') {
        return { id, ok: true, data: { submission: 'written' } }
      }
      return { id, ok: true, data: {} }
    })

    const firstRead = await invoke({}, target, { op: 'read' })
    expect(firstRead.view.sendNow).toBe(true)
    expect(firstRead.view.extendedKeys).toBe(true)
    expect(harness.children[0].requests[0].req.enableExtendedKeys).toBe(true)

    // send-now 复用同一条常驻 SSH Worker，spawn 仍为 1 次
    const sendResult = await submitNativeSendNow(client, target, '复用常驻连接立即插队')
    expect(sendResult).toBe('written')
    expect(harness.spawn).toHaveBeenCalledTimes(1)
    expect(harness.children[0].requests[1].req).toMatchObject({ op: 'send-now', text: '复用常驻连接立即插队' })

    // 同一 token 的第二次 read 不再重复发送 enableExtendedKeys，但仍保留 extendedKeys: true
    const secondRead = await invoke({}, target, { op: 'read' })
    expect(secondRead.view.extendedKeys).toBe(true)
    expect(harness.children[0].requests[2].req.enableExtendedKeys).toBeUndefined()

    // send-now 中途 Worker 断链必须返回 uncertain 且绝不自动重试
    harness.setResponder(() => {
      setImmediate(() => harness.children[0].crash())
      return undefined as unknown as Record<string, unknown>
    })
    const crashed = await submitNativeSendNow(client, target, '断链不重试')
    expect(crashed).toBe('uncertain')
    expect(harness.spawn).toHaveBeenCalledTimes(1)

    closeControlWorker(client)
  })
})
