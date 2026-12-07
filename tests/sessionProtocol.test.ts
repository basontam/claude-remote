import { describe, expect, it, vi } from 'vitest'
import { RemoteAttach, type AttachDeps } from '../src/main/remoteAttach'
import {
  attachCommand,
  classifyProtocolError,
  confirmedCommand,
  ensureCommand,
  isLowercaseUuid,
  launchCommand,
  newSessionCommand,
  normalizeHostDirectory,
  reclaimCommand,
  recommendConflictResolution,
  resolveCommand,
  SESSION_ENTRY,
  versionCommand,
} from '../src/main/sessionProtocol'

const sid = '01234567-89ab-4cde-8fab-0123456789ab'
const identity = '10001:$9:1796130000'
const canonical = 'ttmux-claude--' + sid

describe('共享会话协议 v1 命令构造与错误分类', () => {
  it('按绝对路径构造 version/ensure/attach/confirmed，宿主机目录按单参数安全转义', () => {
    const dir = "/opt/claude-code/workspace/claude/alpha&beta sample's dir"
    expect(versionCommand()).toBe('/usr/local/bin/serversync-session version')
    const ensure = ensureCommand('managed', sid.toUpperCase(), dir)
    expect(ensure).toBe(
      `${SESSION_ENTRY} ensure 'managed' '${sid}' '/opt/claude-code/workspace/claude/alpha&beta sample'\\''s dir'`,
    )
    expect(ensure).not.toMatch(/\bsudo\b|\bclaude\s+--resume\b|\btmux\b/)

    const tok = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    expect(attachCommand('managed', sid, tok)).toBe(`${SESSION_ENTRY} attach 'managed' '${sid}' '${tok}'`)
    expect(confirmedCommand('managed', sid, tok)).toBe(`${SESSION_ENTRY} confirmed 'managed' '${sid}' '${tok}'`)
  })

  it('规范化受管宿主机目录并拒绝路径穿越、控制字符与越界目录', () => {
    expect(normalizeHostDirectory(undefined, 'managed')).toBe('/opt/claude-code/workspace')
    expect(normalizeHostDirectory('/workspace/claude/project_alpha&notes', 'managed')).toBe(
      '/opt/claude-code/workspace/claude/project_alpha&notes',
    )
    expect(normalizeHostDirectory('/opt/claude-code/workspace/proj/', 'managed')).toBe(
      '/opt/claude-code/workspace/proj',
    )
    for (const bad of ['relative/dir', '/opt/claude-code/workspace/../etc', '/etc/passwd', '/opt/claude-code/workspace/a\nb']) {
      expect(() => normalizeHostDirectory(bad, 'managed')).toThrow()
    }
  })

  it('精确识别 conflict / unmapped / uncertain / absent，禁止错误降级', () => {
    const conflict = classifyProtocolError('ServerSync: Session conflict; PIDs [101, 202]. No second Claude was started.')
    expect(conflict.missingTmux).toBe(false)
    expect(conflict.transient).toBe(false)
    expect(conflict.reason).toContain('conflict')
    expect(conflict.reason).toContain('[101, 202]')
    expect(conflict.blockKind).toBe('conflict')
    expect(conflict.blockPids).toEqual([101, 202])

    const unmapped = classifyProtocolError('ServerSync: Session unmapped; PIDs [303]. No second Claude was started.')
    expect(unmapped.missingTmux).toBe(false)
    expect(unmapped.reason).toContain('unmapped')
    expect(unmapped.blockKind).toBe('unmapped')
    expect(unmapped.blockPids).toEqual([303])

    const uncertain = classifyProtocolError('ServerSync: Session uncertain; PIDs [404]. No second Claude was started.')
    expect(uncertain.missingTmux).toBe(false)
    expect(uncertain.reason).toContain('uncertain')
    expect(uncertain.blockKind).toBe('uncertain')
    expect(uncertain.blockPids).toEqual([404])

    expect(reclaimCommand('managed', sid.toUpperCase(), 303, '15998286')).toBe(
      `${SESSION_ENTRY} reclaim 'managed' '${sid}' '303' '15998286'`,
    )
    expect(() => reclaimCommand('managed', sid, 1, '123')).toThrow()
    expect(() => reclaimCommand('managed', sid, 303, 'bad-start')).toThrow()

    expect(resolveCommand('managed', sid.toUpperCase(), 101, [{ pid: 202, start: '999' }])).toBe(
      `${SESSION_ENTRY} resolve 'managed' '${sid}' '101' '202:999'`,
    )
    expect(resolveCommand('managed', sid, 0, [{ pid: 101, start: '111' }, { pid: 202, start: '222' }])).toBe(
      `${SESSION_ENTRY} resolve 'managed' '${sid}' '0' '101:111' '202:222'`,
    )
    expect(() => resolveCommand('managed', sid, 101, [{ pid: 101, start: '111' }])).toThrow()
    expect(() => resolveCommand('managed', sid, 0, [])).toThrow()

    const recBusy = recommendConflictResolution([
      { pid: 101, status: 'busy', updatedAt: 1000, target: { key: 'k', sid: '$1', win: '@1', pane: '%1', dead: '0', name: canonical } },
      { pid: 202, status: 'idle', updatedAt: 5000, target: null, switched: true },
    ])
    expect(recBusy.keepPid).toBe(101)
    expect(recBusy.terminatePids).toEqual([202])

    const recNewerSwitched = recommendConflictResolution([
      { pid: 101, status: 'idle', updatedAt: 1000, target: { key: 'k', sid: '$1', win: '@1', pane: '%1', dead: '0', name: canonical } },
      { pid: 202, status: 'idle', updatedAt: 5000, target: null, switched: true },
    ])
    expect(recNewerSwitched.keepPid).toBe(0)
    expect(recNewerSwitched.terminatePids).toEqual([101, 202])

    const absent = classifyProtocolError('ServerSync: Session absent; PIDs []. No second Claude was started.')
    expect(absent.missingTmux).toBe(true)
    expect(absent.transient).toBe(false)
  })
})

describe('RemoteAttach 共享会话协议 v1 状态机', () => {
  const activeReport = JSON.stringify({
    state: 'active',
    instances: [{ pid: 66116, start: '123', target: { key: '/tmp/tmux-1000/default,10001,9', sid: '$9', win: '@9', pane: '%9', dead: '0', name: canonical } }],
    unidentified: [],
  })

  it('手动点「继续」严格按 version -> ensure -> attach -> confirmed 执行；断网重连只走 attach + confirmed', async () => {
    vi.useFakeTimers()
    const probes: string[] = []
    const spawns: string[] = []
    const exits: Array<(e: { exitCode: number }) => void> = []
    const hostDir = '/opt/claude-code/workspace/claude/project_alpha&notes'

    const deps: AttachDeps = {
      protocol: 'v1',
      probe: vi.fn(async (args) => {
        const cmd = args.at(-1)!
        probes.push(cmd)
        if (cmd === `${SESSION_ENTRY} version`) return '1\n'
        if (cmd.startsWith(`${SESSION_ENTRY} ensure `)) return activeReport
        if (cmd.startsWith(`${SESSION_ENTRY} confirmed `)) return ''
        if (cmd.includes('list-clients')) return `${identity}\t${canonical}\n`
        throw Error('unexpected probe: ' + cmd)
      }),
      spawn: vi.fn((args) => {
        spawns.push(args.at(-1)!)
        return {
          write: vi.fn(),
          resize: vi.fn(),
          kill: vi.fn(),
          onData: vi.fn(),
          onExit: vi.fn((cb: (e: { exitCode: number }) => void) => { exits.push(cb) }),
        }
      }),
    }

    const client = new RemoteAttach(
      { host: 'demo-host', session: '任意中文工作区名', root: hostDir, claudeSessionId: sid },
      deps,
      () => {},
      () => {},
      120,
      36,
    )
    try {
      // 1. 用户手动点「继续」
      client.requestContinue(hostDir)
      await vi.advanceTimersByTimeAsync(10)

      expect(client.status.phase).toBe('connected')
      expect(client.status.identity).toBe(identity)
      expect(client.connectedSession).toBe(canonical)
      expect(isLowercaseUuid(client.status.clientToken)).toBe(true)
      const firstToken = client.status.clientToken!

      // 验证严格调用顺序与单参数目录转义
      expect(probes[0]).toBe(`${SESSION_ENTRY} version`)
      expect(probes[1]).toBe(`${SESSION_ENTRY} ensure 'managed' '${sid}' '${hostDir}'`)
      expect(spawns[0]).toBe(`${SESSION_ENTRY} attach 'managed' '${sid}' '${firstToken}'`)
      expect(probes[2]).toBe(`${SESSION_ENTRY} confirmed 'managed' '${sid}' '${firstToken}'`)
      expect(probes.join('\n') + spawns.join('\n')).not.toMatch(/claude\s+--resume|tmux\s+new-session|attach-session\s+-d/)

      // 2. 模拟网络断开（exit 255）触发自动重连：必须只调 attach + confirmed，绝不再调 ensure 或 new
      probes.length = 0
      exits[0]({ exitCode: 255 })
      expect(client.status.phase).toBe('waiting')
      await vi.advanceTimersByTimeAsync(1600)

      expect(client.status.phase).toBe('connected')
      const secondToken = client.status.clientToken!
      expect(isLowercaseUuid(secondToken)).toBe(true)
      expect(secondToken).not.toBe(firstToken)
      expect(probes[0]).toBe(`${SESSION_ENTRY} version`)
      expect(probes.some(c => c.includes(' ensure ') || c.includes(' new '))).toBe(false)
      expect(spawns[1]).toBe(`${SESSION_ENTRY} attach 'managed' '${sid}' '${secondToken}'`)
      expect(probes[1]).toBe(`${SESSION_ENTRY} confirmed 'managed' '${sid}' '${secondToken}'`)
    } finally {
      client.close()
      vi.useRealTimers()
    }
  })

  function terminal() {
    return { write: vi.fn(), resize: vi.fn(), kill: vi.fn(), onData: vi.fn(), onExit: vi.fn() }
  }
  const target = { host: 'demo-host', session: canonical, claudeSessionId: sid }
  const proof = { confirmed: true, identity, session: canonical }

  it.each(['rpc', 'ssh'])('版本探测断线后只恢复一次，%s 收到统一的宿主机目录', async transport => {
    vi.useFakeTimers()
    const network = Object.assign(Error('Connection timed out'), { code: 255 })
    const paths: string[] = []
    const probe = vi.fn(async (args: string[]) => {
      const cmd = args.at(-1)!
      if (cmd === versionCommand()) throw network
      if (cmd.includes(' ensure ')) { paths.push(cmd); return activeReport }
      throw Error('unexpected: ' + cmd)
    })
    const hostVersion = vi.fn().mockRejectedValueOnce(network).mockResolvedValue({version: '1', supportsLaunch: true})
    const hostEnsure: AttachDeps['hostEnsure'] = async (_rt, _id, dir, _signal, sent) => {
      if (transport === 'ssh') throw Error('not dispatched')
      sent(); paths.push(dir); return activeReport
    }
    const client = new RemoteAttach(target, { protocol:'v1', spawn:terminal, probe, hostVersion, hostEnsure, hostConfirm:async()=>proof }, ()=>{}, ()=>{}, 80, 24)
    try {
      client.requestContinue('/workspace/claude/demo')
      await vi.advanceTimersByTimeAsync(1)
      expect(client.status.phase).toBe('waiting')
      expect(paths).toEqual([])
      await vi.advanceTimersByTimeAsync(1800)
      expect(client.status.phase).toBe('connected')
      const dir = '/opt/claude-code/workspace/claude/demo'
      expect(paths).toEqual([transport === 'rpc' ? dir : ensureCommand('managed', sid, dir)])
    } finally { client.close(); vi.useRealTimers() }
  })

  it.each(['rpc', 'ssh'])('恢复已派发而 %s 回执丢失时只查询状态，不再创建', async transport => {
    vi.useFakeTimers()
    const hostInspect = vi.fn(async () => activeReport)
    const hostEnsure = vi.fn<NonNullable<AttachDeps['hostEnsure']>>(async (_rt, _id, _dir, _signal, sent) => {
      if (transport === 'ssh') throw Error('not dispatched')
      sent(); throw Object.assign(Error('no reply'), {deliveryUnknown:true})
    })
    const probe = vi.fn(async () => { throw Object.assign(Error('Connection timed out'), {code:255}) })
    const client = new RemoteAttach(target, { protocol:'v1', spawn:terminal, probe, hostEnsure, hostInspect,
      hostVersion:async()=>({version:'1',supportsLaunch:true}), hostConfirm:async()=>proof }, ()=>{}, ()=>{}, 80, 24)
    try {
      client.requestContinue('/workspace/demo')
      await vi.advanceTimersByTimeAsync(2200)
      expect(client.status.phase).toBe('connected')
      expect(hostInspect).toHaveBeenCalledOnce()
      expect(hostEnsure).toHaveBeenCalledOnce()
      expect(probe).toHaveBeenCalledTimes(transport === 'rpc' ? 0 : 1)
    } finally { client.close(); vi.useRealTimers() }
  })

  it.each([false, undefined, true])('慢握手也能接入，只有显式完成才跳过接管回退：%s', async complete => {
    vi.useFakeTimers()
    const start = Date.now(), term = terminal()
    const client = new RemoteAttach(target, { protocol:'v1', spawn:()=>term, probe:async()=>'1',
      hostConfirm:async()=>({...proof, confirmed:Date.now()-start >= 5000, detachedPeers:0, peersDetachComplete:complete}) }, ()=>{}, ()=>{}, 80, 24)
    try {
      client.request()
      await vi.advanceTimersByTimeAsync(4900)
      expect(client.status.phase).toBe('connecting')
      await vi.advanceTimersByTimeAsync(600)
      expect(client.status.phase).toBe('connected')
      expect(client.peersDetachedOnConfirm).toBe(complete === true)
      await vi.advanceTimersByTimeAsync(20000)
      expect(term.kill).not.toHaveBeenCalled()
    } finally { client.close(); vi.useRealTimers() }
  })

  it('到期终止未经核验的 PTY，迟到的确认和退出不改写暂停状态', async () => {
    vi.useFakeTimers()
    let reply!: (value:typeof proof)=>void
    const term = terminal()
    const client = new RemoteAttach(target, { protocol:'v1', spawn:()=>term, probe:async()=>'1',
      hostConfirm:()=>new Promise(resolve=>{reply=resolve}) }, ()=>{}, ()=>{}, 80, 24)
    try {
      client.request()
      await vi.advanceTimersByTimeAsync(20001)
      expect(client.status.phase).toBe('paused')
      expect(term.kill).toHaveBeenCalledOnce()
      reply(proof); term.onExit.mock.calls[0][0]({exitCode:255})
      await vi.advanceTimersByTimeAsync(3000)
      expect(client.status.phase).toBe('paused')
      expect(client.connectedSession).toBeUndefined()
    } finally { client.close(); vi.useRealTimers() }
  })

  it('不同主机最多并行两个握手，同主机即使提升优先级仍要等候', async () => {
    vi.useFakeTimers()
    const started: number[] = [], release: Array<()=>void> = []
    const clients = ['host-a','HOST-A','host-b','host-c'].map((host, i) => new RemoteAttach({...target, host}, {
      protocol:'v1', spawn:terminal, hostConfirm:async()=>proof,
      probe:()=>new Promise(resolve=>{started.push(i); release[i]=()=>resolve('1')}) }, ()=>{}, ()=>{}, 80, 24))
    try {
      clients.forEach(c=>c.request()); clients[1].request(true)
      expect(started).toEqual([0,2])
      release[2](); await vi.advanceTimersByTimeAsync(100)
      expect(started).toEqual([0,2,3])
      release[0](); await vi.advanceTimersByTimeAsync(100)
      expect(started).toEqual([0,2,3,1])
      release[1](); release[3](); await vi.advanceTimersByTimeAsync(100)
      expect(clients.every(c=>c.status.phase === 'connected')).toBe(true)
    } finally { clients.forEach(c=>c.close()); vi.useRealTimers() }
  })

  it('自动恢复遇到 absent 时只停止并提示「继续」，绝不自动调用 ensure', async () => {
    const probes: string[] = []
    let onDataCb: ((d: string) => void) | undefined
    let onExitCb: ((e: { exitCode: number }) => void) | undefined

    const deps: AttachDeps = {
      protocol: 'v1',
      probe: vi.fn(async (args) => {
        const cmd = args.at(-1)!
        probes.push(cmd)
        if (cmd === `${SESSION_ENTRY} version`) return '1\n'
        throw Object.assign(Error('not confirmed'), { code: 1 })
      }),
      spawn: vi.fn(() => ({
        write: vi.fn(),
        resize: vi.fn(),
        kill: vi.fn(),
        onData: vi.fn(cb => { onDataCb = cb }),
        onExit: vi.fn(cb => { onExitCb = cb }),
      })),
    }

    const client = new RemoteAttach(
      { host: 'demo-host', session: canonical, root: '/opt/claude-code/workspace', claudeSessionId: sid },
      deps,
      () => {},
      () => {},
      120,
      36,
    )
    try {
      client.request()
      await vi.waitFor(() => expect(onExitCb).toBeDefined())
      onDataCb?.('ServerSync: Session absent; PIDs []. No second Claude was started. Inspect existing terminals.\r\n')
      onExitCb?.({ exitCode: 1 })
      await vi.waitFor(() => expect(client.status.phase).toBe('paused'))
      expect(client.status.missingTmux).toBe(true)
      expect(probes.some(c => c.includes(' ensure ') || c.includes(' new '))).toBe(false)
    } finally {
      client.close()
    }
  })

  it.each([
    ['version 不兼容', '2\n', '版本不兼容'],
    ['conflict', 'ServerSync: Session conflict; PIDs [11, 22]. No second Claude was started.', 'conflict'],
    ['unmapped', 'ServerSync: Session unmapped; PIDs [33]. No second Claude was started.', 'unmapped'],
    ['uncertain', 'ServerSync: Session uncertain; PIDs [44]. No second Claude was started.', 'uncertain'],
  ])('遇到 %s 时立即停止并显示原因，绝不回退启动新进程', async (_label, payload, expectedText) => {
    const spawn = vi.fn()
    const deps: AttachDeps = {
      protocol: 'v1',
      probe: vi.fn(async (args) => {
        const cmd = args.at(-1)!
        if (cmd === `${SESSION_ENTRY} version`) {
          return _label === 'version 不兼容' ? payload : '1\n'
        }
        if (cmd.startsWith(`${SESSION_ENTRY} ensure `)) {
          throw Object.assign(Error('failed'), { code: 1, stderr: payload })
        }
        throw Error('unexpected: ' + cmd)
      }),
      spawn,
    }

    const client = new RemoteAttach(
      { host: 'demo-host', session: canonical, root: '/opt/claude-code/workspace', claudeSessionId: sid },
      deps,
      () => {},
      () => {},
      120,
      36,
    )
    try {
      client.requestContinue('/opt/claude-code/workspace')
      await vi.waitFor(() => expect(client.status.phase).toBe('paused'))
      expect(client.status.reason).toContain(expectedText)
      expect(client.status.missingTmux).toBeUndefined()
      expect(spawn).not.toHaveBeenCalled()
    } finally {
      client.close()
    }
  })

  it('双端同时点「继续」共用唯一会话，一端断网重连不中断另一端且不再调 ensure', async () => {
    vi.useFakeTimers()
    let ensureCalls = 0
    const liveClients = new Set<string>()
    const drops: Array<() => void> = []

    const makeDeps = (): AttachDeps => ({
      protocol: 'v1',
      probe: vi.fn(async (args) => {
        const cmd = args.at(-1)!
        if (cmd === `${SESSION_ENTRY} version`) return '1\n'
        if (cmd.startsWith(`${SESSION_ENTRY} ensure `)) {
          ensureCalls++
          return activeReport
        }
        const confirmed = cmd.match(/confirmed 'managed' '([^']+)' '([^']+)'/)
        if (confirmed) {
          if (liveClients.has(confirmed[2])) return ''
          throw Object.assign(Error('pending'), { code: 1 })
        }
        if (cmd.includes('list-clients')) return `${identity}\t${canonical}\n`
        throw Error('unexpected: ' + cmd)
      }),
      spawn: vi.fn((args) => {
        const cmd = args.at(-1)!
        const tok = cmd.match(/attach 'managed' '[^']+' '([^']+)'/)![1]
        liveClients.add(tok)
        let exitCb: ((e: { exitCode: number }) => void) | undefined
        drops.push(() => {
          liveClients.delete(tok)
          exitCb?.({ exitCode: 255 })
        })
        return {
          write: vi.fn(),
          resize: vi.fn(),
          kill: vi.fn(() => { liveClients.delete(tok) }),
          onData: vi.fn(),
          onExit: vi.fn((cb: (e: { exitCode: number }) => void) => { exitCb = cb }),
        }
      }),
    })

    const c1 = new RemoteAttach({ host: 'demo-host', session: 'Windows 工作区', root: '/opt/claude-code/workspace', claudeSessionId: sid }, makeDeps(), () => {}, () => {}, 120, 36)
    const c2 = new RemoteAttach({ host: 'demo-host', session: 'Mac 工作区', root: '/opt/claude-code/workspace', claudeSessionId: sid }, makeDeps(), () => {}, () => {}, 120, 36)
    try {
      c1.requestContinue('/opt/claude-code/workspace')
      c2.requestContinue('/opt/claude-code/workspace')
      await vi.advanceTimersByTimeAsync(20)

      expect(c1.status.phase).toBe('connected')
      expect(c2.status.phase).toBe('connected')
      expect(c1.status.identity).toBe(identity)
      expect(c2.status.identity).toBe(identity)
      expect(liveClients.size).toBe(2)
      expect(ensureCalls).toBe(2)

      // c1 断网重连，c2 全程保持 connected，且重连不再调用 ensure
      const c2Token = c2.status.clientToken
      drops[0]()
      expect(c1.status.phase).toBe('waiting')
      expect(c2.status.phase).toBe('connected')
      await vi.advanceTimersByTimeAsync(1600)

      expect(c1.status.phase).toBe('connected')
      expect(c2.status.phase).toBe('connected')
      expect(c2.status.clientToken).toBe(c2Token)
      expect(liveClients.size).toBe(2)
      expect(ensureCalls).toBe(2)
    } finally {
      c1.close()
      c2.close()
      vi.useRealTimers()
    }
  })

  it('用户显式确认接管 unmapped 进程时，先核对 inspect 再执行 reclaim 并继续恢复连接', async () => {
    vi.useFakeTimers()
    const probes: string[] = []
    let reclaimed = false

    const deps: AttachDeps = {
      protocol: 'v1',
      probe: vi.fn(async (args) => {
        const cmd = args.at(-1)!
        probes.push(cmd)
        if (cmd === `${SESSION_ENTRY} inspect 'managed' '${sid}'`) {
          return JSON.stringify({
            state: 'unmapped',
            instances: [{ pid: 209104, start: '15998286', target: null, status: 'idle', orphan: true }],
            unidentified: [],
          })
        }
        if (cmd === `${SESSION_ENTRY} reclaim 'managed' '${sid}' '209104' '15998286'`) {
          reclaimed = true
          return JSON.stringify({ state: 'absent', instances: [], unidentified: [] })
        }
        if (cmd === `${SESSION_ENTRY} version`) return '1\n'
        if (cmd.startsWith(`${SESSION_ENTRY} ensure `)) {
          expect(reclaimed).toBe(true)
          return activeReport
        }
        if (cmd.startsWith(`${SESSION_ENTRY} confirmed `)) return ''
        if (cmd.includes('list-clients')) return `${identity}\t${canonical}\n`
        throw Error('unexpected probe: ' + cmd)
      }),
      spawn: vi.fn(() => ({
        write: vi.fn(),
        resize: vi.fn(),
        kill: vi.fn(),
        onData: vi.fn(),
        onExit: vi.fn(),
      })),
    }

    const client = new RemoteAttach(
      { host: 'demo-host', session: canonical, root: '/opt/claude-code/workspace', claudeSessionId: sid },
      deps,
      () => {},
      () => {},
      120,
      36,
    )
    try {
      client.status = { phase: 'paused', blockKind: 'unmapped', blockPids: [209104] }
      const res = await client.reclaimAndContinue(209104, '/opt/claude-code/workspace')
      expect(res).toEqual({ ok: true })
      await vi.advanceTimersByTimeAsync(20)
      expect(client.status.phase).toBe('connected')
      expect(probes[0]).toBe(`${SESSION_ENTRY} inspect 'managed' '${sid}'`)
      expect(probes[1]).toBe(`${SESSION_ENTRY} reclaim 'managed' '${sid}' '209104' '15998286'`)
      expect(probes[2]).toBe(`${SESSION_ENTRY} version`)
      expect(probes[3]).toBe(`${SESSION_ENTRY} ensure 'managed' '${sid}' '/opt/claude-code/workspace'`)
    } finally {
      client.close()
      vi.useRealTimers()
    }
  })

  it('确认后 PID 改变时要求重新确认，旧请求不会结束新进程', async () => {
    const probe = vi.fn(async () => JSON.stringify({
      state: 'unmapped', instances: [{ pid: 304, start: '201', target: null }], unidentified: [],
    }))
    const client = new RemoteAttach({ host: 'demo-host', session: canonical, claudeSessionId: sid },
      { protocol: 'v1', probe, spawn: vi.fn() }, () => {}, () => {}, 120, 36)
    try {
      client.status = { phase: 'paused', blockKind: 'unmapped', blockPids: [303] }
      expect((await client.reclaimAndContinue(303)).ok).toBe(false)
      expect(client.status.blockPids).toEqual([304])
      expect((await client.reclaimAndContinue(303)).ok).toBe(false)
      expect(probe).toHaveBeenCalledTimes(1)
    } finally {
      client.close()
    }
  })

  it('reclaimAndContinue 遇到多进程 conflict 时拒绝接管并保留 blockKind/blockPids', async () => {
    const probes: string[] = []
    const deps: AttachDeps = {
      protocol: 'v1',
      probe: vi.fn(async (args) => {
        const cmd = args.at(-1)!
        probes.push(cmd)
        if (cmd === `${SESSION_ENTRY} inspect 'managed' '${sid}'`) {
          return JSON.stringify({
            state: 'conflict',
            instances: [{ pid: 11, start: '100', target: null }, { pid: 22, start: '200', target: null }],
            unidentified: [],
          })
        }
        throw Error('unexpected probe: ' + cmd)
      }),
      spawn: vi.fn(),
    }

    const client = new RemoteAttach(
      { host: 'demo-host', session: canonical, root: '/opt/claude-code/workspace', claudeSessionId: sid },
      deps,
      () => {},
      () => {},
      120,
      36,
    )
    try {
      client.status = { phase: 'paused', blockKind: 'unmapped', blockPids: [209104] }
      const res = await client.reclaimAndContinue(209104, '/opt/claude-code/workspace')
      expect(res.ok).toBe(false)
      expect(client.status.phase).toBe('paused')
      expect(client.status.blockKind).toBe('conflict')
      expect(client.status.blockPids).toEqual([11, 22])
      expect(probes).toEqual([`${SESSION_ENTRY} inspect 'managed' '${sid}'`])
    } finally {
      client.close()
    }
  })

  it('新建会话走 launch 直连快速路径（跳过 ensure/独立探针），断网重连严格回落为 attach', async () => {
    vi.useFakeTimers()
    const probes: string[] = []
    const spawns: string[] = []
    const exits: Array<(e: { exitCode: number }) => void> = []
    const hostVersion = vi.fn(async () => ({ version: '1', supportsLaunch: true }))
    const hostConfirm = vi.fn(async () => ({ confirmed: true, identity, session: canonical }))

    const tok = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    expect(launchCommand('managed', sid, tok, '/opt/claude-code/workspace', '会话 7')).toBe(
      `${SESSION_ENTRY} launch 'managed' '${sid}' '${tok}' '/opt/claude-code/workspace' '--name=会话 7'`,
    )
    expect(newSessionCommand('managed', sid, '/opt/claude-code/workspace', '会话 7')).toBe(
      `${SESSION_ENTRY} new 'managed' '${sid}' '/opt/claude-code/workspace' '--name=会话 7'`,
    )

    const deps: AttachDeps = {
      protocol: 'v1',
      probe: vi.fn(async (args) => {
        probes.push(args.at(-1)!)
        throw Error('should not invoke cold probe on fast path: ' + args.at(-1))
      }),
      hostVersion,
      hostConfirm,
      spawn: vi.fn((args) => {
        spawns.push(args.at(-1)!)
        return {
          write: vi.fn(),
          resize: vi.fn(),
          kill: vi.fn(),
          onData: vi.fn(),
          onExit: vi.fn((cb: (e: { exitCode: number }) => void) => { exits.push(cb) }),
        }
      }),
    }

    const client = new RemoteAttach(
      { host: 'demo-host', session: canonical, claudeSessionId: sid },
      deps,
      () => {},
      () => {},
      120,
      36,
      undefined,
      undefined,
      { title: '会话 7' },
    )
    try {
      client.request(true)
      await vi.advanceTimersByTimeAsync(250)

      expect(client.status.phase).toBe('connected')
      expect(client.status.identity).toBe(identity)
      expect(client.connectedSession).toBe(canonical)
      // 零次冷 SSH probe（version/ensure/confirmed/metadata 全走常驻通道或直连）
      expect(probes).toEqual([])
      expect(hostVersion).toHaveBeenCalledTimes(1)
      expect(hostConfirm).toHaveBeenCalledTimes(1)
      expect(spawns).toHaveLength(1)
      expect(spawns[0]).toBe(`${SESSION_ENTRY} launch 'managed' '${sid}' '${client.status.clientToken}' '/opt/claude-code/workspace' '--name=会话 7'`)

      // 模拟断网（exit 255）自动重连：绝不再调 launch，必须严格走 attach
      exits[0]({ exitCode: 255 })
      expect(client.status.phase).toBe('waiting')
      await vi.advanceTimersByTimeAsync(1800)
      expect(client.status.phase).toBe('connected')
      expect(spawns).toHaveLength(2)
      expect(spawns[1]).toBe(`${SESSION_ENTRY} attach 'managed' '${sid}' '${client.status.clientToken}'`)
    } finally {
      client.close()
      vi.useRealTimers()
    }
  })

  it('新建前的版本探测断线，重试后只创建一次原 UUID', async () => {
    vi.useFakeTimers()
    const offline = Object.assign(new Error('Connection timed out'), { code: 255 })
    const hostVersion = vi.fn().mockRejectedValueOnce(offline)
      .mockResolvedValue({ version: '1', supportsLaunch: true })
    const spawn = vi.fn(() => ({
      write: vi.fn(), resize: vi.fn(), kill: vi.fn(), onData: vi.fn(), onExit: vi.fn(),
    }))
    const client = new RemoteAttach({ host: 'demo-host', session: canonical, claudeSessionId: sid }, {
      protocol: 'v1', hostVersion, probe: vi.fn().mockRejectedValue(offline), spawn,
      hostConfirm: vi.fn(async () => ({ confirmed: true, identity, session: canonical })),
    }, () => {}, () => {}, 120, 36, undefined, undefined, { title: '重试会话' })
    try {
      client.request()
      await vi.advanceTimersByTimeAsync(10)
      expect(client.status.phase).toBe('waiting')
      expect(spawn).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1800)
      expect(client.status.phase).toBe('connected')
      expect(spawn).toHaveBeenCalledTimes(1)
      expect(spawn).toHaveBeenCalledWith(expect.arrayContaining([
        launchCommand('managed', sid, client.status.clientToken!, '/opt/claude-code/workspace', '重试会话'),
      ]), 120, 36)
    } finally {
      client.close()
      vi.useRealTimers()
    }
  })

  it('远端不支持 launch 时，新建会话自动回退到 serversync-session new -> attach', async () => {
    vi.useFakeTimers()
    const probes: string[] = []
    const spawns: string[] = []
    const deps: AttachDeps = {
      protocol: 'v1',
      hostVersion: vi.fn(async () => ({ version: '1', supportsLaunch: false })),
      hostConfirm: vi.fn(async () => ({ confirmed: true, identity, session: canonical })),
      probe: vi.fn(async (args) => {
        const cmd = args.at(-1)!
        probes.push(cmd)
        if (cmd.startsWith(`${SESSION_ENTRY} new `)) return activeReport
        throw Error('unexpected probe: ' + cmd)
      }),
      spawn: vi.fn((args) => {
        spawns.push(args.at(-1)!)
        return { write: vi.fn(), resize: vi.fn(), kill: vi.fn(), onData: vi.fn(), onExit: vi.fn() }
      }),
    }

    const client = new RemoteAttach(
      { host: 'legacy-host', session: canonical, claudeSessionId: sid },
      deps,
      () => {},
      () => {},
      120,
      36,
      undefined,
      undefined,
      { title: '旧版主机测试' },
    )
    try {
      client.request(true)
      await vi.advanceTimersByTimeAsync(250)
      expect(client.status.phase).toBe('connected')
      expect(probes).toEqual([`${SESSION_ENTRY} new 'managed' '${sid}' '/opt/claude-code/workspace' '--name=旧版主机测试'`])
      expect(spawns[0]).toBe(`${SESSION_ENTRY} attach 'managed' '${sid}' '${client.status.clientToken}'`)
    } finally {
      client.close()
      vi.useRealTimers()
    }
  })

  it('resolveConflictAndContinue 支持先只读 inspect 刷新进程列表，再二次确认调用 resolve 并自动恢复连接', async () => {
    vi.useFakeTimers()
    const probes: string[] = []
    let resolved = false
    const conflictInspect = JSON.stringify({
      state: 'conflict',
      instances: [
        { pid: 1001, start: '100', status: 'idle', updatedAt: 2000, canonical: true, target: { key: 'k', sid: '$9', win: '@9', pane: '%9', dead: '0', name: canonical } },
        { pid: 2002, start: '200', status: 'idle', updatedAt: 1500, switched: true, detachedTmux: true, target: null },
      ],
      unidentified: [],
    })
    const deps: AttachDeps = {
      protocol: 'v1',
      probe: vi.fn(async (args) => {
        const cmd = args.at(-1)!
        probes.push(cmd)
        if (cmd === `${SESSION_ENTRY} inspect 'managed' '${sid}'`) return conflictInspect
        if (cmd === `${SESSION_ENTRY} resolve 'managed' '${sid}' '1001' '2002:200'`) {
          resolved = true
          return activeReport
        }
        if (cmd === `${SESSION_ENTRY} version`) return '1\n'
        if (cmd.startsWith(`${SESSION_ENTRY} ensure `)) {
          expect(resolved).toBe(true)
          return activeReport
        }
        if (cmd.startsWith(`${SESSION_ENTRY} confirmed `)) return ''
        if (cmd.includes('list-clients')) return `${identity}\t${canonical}\n`
        throw Error('unexpected probe: ' + cmd)
      }),
      spawn: vi.fn(() => ({
        write: vi.fn(), resize: vi.fn(), kill: vi.fn(), onData: vi.fn(), onExit: vi.fn(),
      })),
    }
    const client = new RemoteAttach(
      { host: 'demo-host', session: canonical, root: '/opt/claude-code/workspace', claudeSessionId: sid },
      deps,
      () => {},
      () => {},
      120,
      36,
    )
    try {
      client.status = { phase: 'paused', blockKind: 'conflict', blockPids: [1001, 2002] }
      const prep = await client.resolveConflictAndContinue(-1, [], '/opt/claude-code/workspace')
      expect(prep).toEqual({ ok: true })
      expect(client.status.phase).toBe('paused')
      expect(client.status.blockInstances).toHaveLength(2)

      const res = await client.resolveConflictAndContinue(1001, [2002], '/opt/claude-code/workspace')
      expect(res).toEqual({ ok: true })
      await vi.advanceTimersByTimeAsync(20)
      expect(client.status.phase).toBe('connected')
      expect(probes).toContain(`${SESSION_ENTRY} resolve 'managed' '${sid}' '1001' '2002:200'`)
    } finally {
      client.close()
      vi.useRealTimers()
    }
  })
})
