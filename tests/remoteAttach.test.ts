import { describe, it, expect, vi } from 'vitest'
import { attachScript, proofScript, verifyProof, resolveSession, issueLaunchTicket, RemoteAttach, sshExecutable, quote, type AttachDeps } from '../src/main/remoteAttach'
import { binding } from '../src/shared/remoteWorkspace'
import { legacyLaunch } from '../src/shared/remoteWorkspace'
import { execFileSync } from 'child_process'
import { chmodSync, mkdtempSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'

const remote = { host: 'test-host', session: 'Budget Q1' }
const identity = '101:$2:123456'
const sid = '01234567-89ab-4cde-8fab-0123456789ab'
const otherSid = '01234567-89ab-4cde-8fab-0123456789ac'

function engineTicket(host = 'fixture', id = sid, token = 'ab'.repeat(16), canonical = false, entry?: string) {
  const digest = createHash('sha256').update(host + '\n' + id).digest('hex').slice(0, 12)
  const session = `serversync-${host.toLowerCase()}-claude-${digest}`.replace(/[^a-z0-9_]+/g, '-')
  const directory = "/srv/项目 & July's notes"
  const remote = { host, session, root: directory, claudeSessionId: id }
  const wrap = (command: string) => 'exec sh -c ' + quote(command + '; rc=$?; exit $rc') + ' ' + quote('serversync-client:' + token)
  const exact = quote('=' + session)
  const create = canonical ? '-A -s ' + quote('ttmux-claude--' + id) : '-s ' + quote(session)
  const start = wrap('tmux new-session ' + create + ' -c ' + quote(directory) + ' ' + quote(entry ?? 'exec /usr/local/bin/claude-managed --resume ' + quote(id)))
  const script = `if tmux has-session -t ${exact} 2>/dev/null; then ${wrap('tmux attach-session -t ' + exact)}; else mkdir -p ${quote(directory)} && ${start}; fi`
  return { remote, token, command: `ssh -t '${host}' '${script.replaceAll("'", "''")}'` }
}

describe('消息写入适配器', () => {
  const sid = '01234567-89ab-4cde-8fab-0123456789ab'

  function connect(spawn: AttachDeps['spawn']) {
    let token = ''
    const session = 'ttmux-claude--' + sid
    const client = new RemoteAttach({host:'fixture',session,claudeSessionId:sid}, {
      spawn(args, cols, rows) {
        token = args.at(-1)!.match(/serversync-client:([0-9a-f]+)/)![1]
        return spawn(args, cols, rows)
      },
      probe: async args => args.at(-1)!.includes('list-clients') ? token + ' ' + identity : identity + ' ' + session,
    }, () => {}, () => {}, 120, 24)
    client.request()
    return {client, target:() => ({id:1, sid, identity, token:client.status.clientToken!})}
  }

  function fake() {
    const terminals: {write:ReturnType<typeof vi.fn>; exit:(event:{exitCode:number})=>void}[] = []
    const fixture = connect(() => {
      const term = {write:vi.fn(), exit:(_event:{exitCode:number}) => {}}
      terminals.push(term)
      return {write:term.write, kill:vi.fn(), resize:vi.fn(), onData:vi.fn(),
        onExit:vi.fn(listener => { term.exit = listener })}
    })
    return {...fixture, terminals}
  }

  it('先写入包裹后的多行可打印内容，再单独写入回车', async () => {
    vi.useFakeTimers()
    const {client, target, terminals} = fake()
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(client.status.phase).toBe('connected')
      const result = client.submitMessage(target(), '中文🙂\t[]; `$\\\n第二行\n\n末行')
      const writes = terminals[0].write
      const paste = '\x1b[200~中文🙂\t[]; `$\\\r第二行\r\r末行\x1b[201~'
      expect(writes.mock.calls).toEqual([[paste]])
      await vi.advanceTimersByTimeAsync(99)
      expect(writes.mock.calls).toEqual([[paste]])
      await vi.advanceTimersByTimeAsync(1)
      expect(await result).toBe('written')
      expect(writes.mock.calls).toEqual([[paste], ['\r']])
    } finally {
      client.close()
      vi.useRealTimers()
    }
  })

  it.each(['', ' \n\t', '一条消息', '一条多行消息\n第二行'])('无法排除远端原生队列时拒绝立即送出（%j）', async text => {
    const {client,target,terminals}=fake()
    try {
      await vi.waitFor(() => expect(client.status.phase).toBe('connected'))
      await expect(client.submitMessage(target(),text,'sendNow')).resolves.toBe('unavailable')
      expect(terminals[0].write).not.toHaveBeenCalled()
    } finally {
      client.close()
    }
  })

  it('0ms 本地直通插队（submitDirectSteer）写入括号粘贴与白名单插队键，拒绝非法字符/命令/非白名单序列', async () => {
    vi.useFakeTimers()
    const {client,target,terminals}=fake()
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(client.status.phase).toBe('connected')
      const reason=vi.fn()
      await expect(client.submitDirectSteer(target(),'/model','\x18\x13',reason)).resolves.toBe('unavailable')
      expect(reason).toHaveBeenLastCalledWith('斜杠命令或 Shell 输入请使用普通排队。')
      await expect(client.submitDirectSteer(target(),'插队','\x1b[999~',reason)).resolves.toBe('unavailable')
      expect(reason).toHaveBeenLastCalledWith('无效的插队快捷键序列。')
      await expect(client.submitDirectSteer(target(),'[Pasted text #1]','\x18\x13',reason)).resolves.toBe('unavailable')
      expect(terminals[0].write).not.toHaveBeenCalled()

      const pending=client.submitDirectSteer(target(),'马上改方向\n第二行','\x1b[13;5u')
      expect(client.nativeMessagePending).toBe(true)
      expect(terminals[0].write.mock.calls).toEqual([['\x1b[200~马上改方向\r第二行\x1b[201~']])
      await vi.advanceTimersByTimeAsync(119)
      expect(terminals[0].write).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(await pending).toBe('written')
      expect(terminals[0].write.mock.calls).toEqual([['\x1b[200~马上改方向\r第二行\x1b[201~'],['\x1b[13;5u']])
      expect(client.nativeMessagePending).toBe(false)

      // 粘贴后断线不补写插队键
      const lost=client.submitDirectSteer(target(),'中途断线','\x18\x13')
      terminals[0].exit({exitCode:255})
      await vi.advanceTimersByTimeAsync(120)
      expect(await lost).toBe('uncertain')
      expect(terminals[0].write).toHaveBeenCalledTimes(3)
    } finally {
      client.close()
      vi.useRealTimers()
    }
  })

  it('原生排队与插话按键只发送一次，空草稿直接触发 sendNow',async()=>{
    vi.useFakeTimers()
    const {client,target,terminals}=fake()
    try{
      await vi.advanceTimersByTimeAsync(0)
      for(const [text,keys] of [['先排队','\x18\r'],['补充','\x18\x13']]){
        const pending=client.submitDirectSteer(target(),text,keys)
        await vi.advanceTimersByTimeAsync(120)
        expect(await pending).toBe('written')
      }
      expect(client.writePromptKey(target(),'\x18\x13')).toBe(true)
      expect(terminals[0].write.mock.calls.flat()).toEqual([
        '\x1b[200~先排队\x1b[201~','\x18\r','\x1b[200~补充\x1b[201~','\x18\x13','\x18\x13',
      ])
    }finally{client.close();vi.useRealTimers()}
  })

  it('终端草稿清空（clearDraft）仅发送无害的 Ctrl+E/Ctrl+U/Backspace，不发送 Ctrl+C 或 Esc', async () => {
    const {client,target,terminals}=fake()
    try {
      await vi.waitFor(() => expect(client.status.phase).toBe('connected'))
      expect(client.clearDraft(target(),1)).toBe(true)
      expect(client.clearDraft(target(),3)).toBe(true)
      expect(terminals[0].write.mock.calls).toEqual([
        ['\x05\x15'],
        ['\x05\x15\x7f\x05\x15\x7f\x05\x15'],
      ])
      expect(terminals[0].write.mock.calls.flat().join('')).not.toMatch(/[\x03\x1b]/)
    } finally {
      client.close()
    }
  })

  it('问卷每步写入核对连接、tmux 身份和会话；断线后不补回车', async () => {
    const {client,target,terminals}=fake()
    try {
      await vi.waitFor(() => expect(client.status.phase).toBe('connected'))
      const original=target()
      for(const stale of [{token:'previous'}, {identity:'previous'}, {sid:otherSid}])
        expect(client.writePromptKey({...original,...stale}, '\r')).toBe(false)
      expect(client.writePromptKey(original, '\x1b[B')).toBe(true)
      terminals[0].exit({exitCode:255})
      expect(client.writePromptKey(original, '\r')).toBe(false)
      expect(terminals[0].write.mock.calls).toEqual([['\x1b[B']])
    } finally {client.close()}
  })

  it('受保护的远端提交期间拒绝本机并发发送和原始按键', async () => {
    const {client,target,terminals}=fake()
    try {
      await vi.waitFor(() => expect(client.status.phase).toBe('connected'))
      let finish!:(value:'uncertain')=>void
      const submit=vi.fn(()=>new Promise<'uncertain'>(resolve=>{finish=resolve}))
      const first=client.runNativeMessage(target(),submit)
      expect(client.nativeMessagePending).toBe(true)
      client.write('原始键入')
      await expect(client.submitMessage(target(),'并发发送')).resolves.toBe('unavailable')
      await expect(client.runNativeMessage(target(),submit)).resolves.toBe('unavailable')
      expect(submit).toHaveBeenCalledTimes(1)
      expect(terminals[0].write).not.toHaveBeenCalled()
      finish('uncertain')
      await expect(first).resolves.toBe('uncertain')
      client.write('恢复键入')
      expect(terminals[0].write).toHaveBeenCalledOnce()
      expect(terminals[0].write).toHaveBeenCalledWith('恢复键入')
    } finally {client.close()}
  })

  it('控制字符、原始回车及过期连接令牌在第一步之前被拒绝', async () => {
    const {client, target, terminals} = fake()
    try {
      await vi.waitFor(() => expect(client.status.phase).toBe('connected'))
      for (const text of [' \t\n', 'a\0b', 'a\x03b', 'a\x08b', 'a\x0bb', 'a\x0cb',
        'a\r\nb', 'a\x1b[201~b', 'a\x1fb', 'a\x7fb', 'a\x9bb']) {
        await expect(client.submitMessage(target(), text)).resolves.toBe('unavailable')
      }
      await expect(client.submitMessage({...target(), token:'old'}, '正文')).resolves.toBe('unavailable')
      expect(terminals[0].write).not.toHaveBeenCalled()
    } finally {
      client.close()
    }
  })

  it.each([false, true])('粘贴后断线时不补写回车（期间完成重连 %s）', async reconnect => {
    vi.useFakeTimers()
    const {client, target, terminals} = fake()
    try {
      await vi.advanceTimersByTimeAsync(0)
      const originalTarget = target()
      const result = client.submitMessage(originalTarget, '消息')
      expect(terminals[0].write.mock.calls).toEqual([['\x1b[200~消息\x1b[201~']])
      terminals[0].exit({exitCode:255})
      expect(client.status.phase).toBe('waiting')
      if (reconnect) {
        client.request(true)
        await vi.advanceTimersByTimeAsync(0)
        expect(client.status.phase).toBe('connected')
        expect(target().token).not.toBe(originalTarget.token)
      }
      await vi.advanceTimersByTimeAsync(100)
      expect(await result).toBe('uncertain')
      expect(terminals[0].write).toHaveBeenCalledTimes(1)
      if (reconnect) {
        expect(terminals[1].write).not.toHaveBeenCalled()
        await expect(client.submitMessage(originalTarget, '旧令牌重发')).resolves.toBe('unavailable')
        expect(terminals[1].write).not.toHaveBeenCalled()
      }
    } finally {
      client.close()
      vi.useRealTimers()
    }
  })

  it.skipIf(process.platform !== 'win32')('用本机 Windows PTY 验证括号粘贴和后续回车', async () => {
    const {spawn} = await import('node-pty')
    let output = ''
    const child = [
      'process.stdin.setRawMode(true)',
      'process.stdin.setEncoding("utf8")',
      'let input = ""',
      'let paste = false',
      'process.stdin.on("data", data => {',
      '  input += data',
      '  const end = input.indexOf("\\x1b[201~")',
      '  if (!paste && end !== -1) {',
      '    paste = true',
      '    process.stdout.write("PASTE:" + Buffer.from(input.slice(0, end + 6)).toString("hex") + "\\n")',
      '    input = input.slice(end + 6)',
      '  }',
      '  if (paste && input) {',
      '    process.stdout.write("ENTER:" + Buffer.from(input).toString("hex") + "\\n", () => process.exit(0))',
      '    input = ""',
      '  }',
      '})',
      'process.stdout.write("FIXTURE_READY\\n")',
    ].join('\n')
    const {client, target} = connect((_args, cols, rows) => {
      const term = spawn(process.execPath, ['-e', child], {cols, rows})
      term.onData(data => { output += data })
      return term
    })
    try {
      await vi.waitFor(() => {
        expect(client.status.phase).toBe('connected')
        expect(output).toContain('FIXTURE_READY')
      }, {timeout:3000})
      await expect(client.submitMessage(target(), '', 'sendNow')).resolves.toBe('unavailable')
      await expect(client.submitMessage(target(), '本地队头', 'sendNow')).resolves.toBe('unavailable')
      expect(await client.submitMessage(target(), '中文🙂\n第二行')).toBe('written')
      await vi.waitFor(() => {
        const paste = Buffer.from('\x1b[200~中文🙂\r第二行\x1b[201~').toString('hex')
        expect(output).toContain('PASTE:' + paste)
        expect(output).toMatch(/ENTER:0d\b/)
        expect(output.indexOf('PASTE:')).toBeLessThan(output.indexOf('ENTER:'))
        expect(client.status.phase).toBe('paused')
      }, {timeout:2000})
    } finally {
      client.close()
    }
  }, 6000)
})

describe('attach-only transport', () => {
  it('按完整标识选择唯一实例，重连时优先匹配固定身份', () => {
    const id = '01234567-89ab-4cde-8fab-0123456789ab'
    const target = {host:'fixture',session:'serversync-generated',claudeSessionId:id}
    const name = 'sample&notes project--' + id
    const listing = '101:$0:99 sample&notes project--' + otherSid + '\n' + identity + ' ' + name
    expect(resolveSession(target, listing)).toMatchObject({session:name, identity})
    expect(resolveSession({...target, session:'sample&notes project--' + otherSid}, listing)?.identity).toBe(identity)
    expect(resolveSession(target, '101:$0:99 Project A--' + id + '-old')).toBeUndefined()
    expect(() => resolveSession(target, listing + '\n101:$3:77 Other--' + id)).toThrow(/多个/)
    expect(() => resolveSession({...target,identity:'101:$3:77'}, listing)).toThrow(/已更换/)
    expect(resolveSession({...target,identity}, listing)?.session).toBe(name)
    expect(() => resolveSession({...target,identity}, listing + '\n101:$3:77 Other--' + id)).toThrow(/多个/)
    const old = 'serversync-qa-first-claude-7f438ff704ae'
    expect(resolveSession(target, identity + ':0 ' + old)).toBeUndefined()
    expect(resolveSession(target, identity + ':0 ' + old + '\n' + identity + ':1 ' + old)?.session).toBe(old)
    const mixedAlias = engineTicket('QA.First').remote
    expect(resolveSession(mixedAlias, identity + ':0 ' + mixedAlias.session)?.session).toBe(mixedAlias.session)
    expect(() => resolveSession({...target,identity}, identity + ':0 已改名且无 UUID', true)).toThrow(/无法核验/)
    expect(() => resolveSession(target, '101:$0:99 ' + target.session)).toThrow(/无法核验/)
    const restored = '106:$2:123459:1 ttmux-claude--' + sid
    expect(() => resolveSession({...target,identity}, restored)).toThrow(/身份已更换/)
    expect(resolveSession({...target,identity}, restored, true)?.identity).toBe('106:$2:123459')
  })
  it('断网自动重试不会再次使用已消费的冷恢复票据', async () => {
    const {remote:target, command} = engineTicket()
    const ticket = issueLaunchTicket(command)
    const spawn = vi.fn(() => ({onExit:vi.fn(), onData:vi.fn(), kill:vi.fn()}) as any)
    const probe = vi.fn().mockRejectedValueOnce(Object.assign(Error('Connection timed out during banner exchange'),{code:255}))
      .mockResolvedValueOnce('')
    const client = new RemoteAttach(target,{spawn,probe},()=>{},()=>{},80,24,ticket)
    try {
      client.request()
      await vi.waitFor(() => expect(client.status.phase).toBe('waiting'))
      expect(client.status.reason).toContain('SSH 握手超时')
      expect(spawn).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(client.status.phase).toBe('paused'), { timeout: 3000 })
      expect(client.status.reason).toContain('远端已无对应的 tmux')
      expect(client.status.missingTmux).toBe(true)
      expect(spawn).not.toHaveBeenCalled()
    } finally {
      client.close()
    }
  })
  it.each([false, true])('按引擎票据显式冷恢复同一 SID 和带引号目录（引擎已有 -A：%s）', async canonical => {
    const {remote:target, token, command} = engineTicket('fixture', sid, 'cf'.repeat(16), canonical)
    const spawn = vi.fn((_args: string[]) => ({onExit:vi.fn(), onData:vi.fn(), kill:vi.fn()}) as any)
    const probe = vi.fn().mockResolvedValueOnce('').mockResolvedValueOnce(token + ' ' + identity)
    const ticket = issueLaunchTicket(command)
    const client = new RemoteAttach({...target, identity:'101:$0:99'}, {spawn,probe},()=>{},()=>{},80,24,ticket)
    try {
      client.request()
      await vi.waitFor(() => expect(client.status.phase).toBe('connected'))
      const shell = spawn.mock.calls[0][0].at(-1)!
      const expected = 'tmux new-session -A -s ' + quote('ttmux-claude--' + sid) + ' -c ' + quote(target.root) +
        ' ' + quote('exec /usr/local/bin/claude-managed --resume ' + quote(sid)) + '; rc=$?; exit "$rc"'
      expect(shell).toContain(quote(expected))
      expect(shell).not.toMatch(/mkdir|send-keys|attach-session -d/)
      expect(client.target.identity).toBe(identity)
      expect(() => new RemoteAttach(target,{spawn,probe},()=>{},()=>{},80,24,ticket)).toThrow(/失效/)
    } finally { client.close() }
  })
  it('票据核对实际 SID、主机、会话名、目录及受管入口', () => {
    const {remote:target, command} = engineTicket()
    const deps = {spawn:vi.fn(), probe:vi.fn()}
    for (const changed of [{host:'other'}, {session:target.session + 'x'}, {claudeSessionId:otherSid}, {root:'/other'}, {}]) {
      const ticket = issueLaunchTicket(Object.keys(changed).length ? command : command.replace('/usr/local/bin/claude-managed','claude'))
      expect(ticket).toBeDefined()
      expect(() => new RemoteAttach({...target,...changed},deps,()=>{},()=>{},80,24,ticket)).toThrow(/票据|失效/)
      expect(() => new RemoteAttach(target,deps,()=>{},()=>{},80,24,ticket)).toThrow(/失效/)
    }
    expect(deps.spawn).not.toHaveBeenCalled()
  })
  const managed = '/usr/local/bin/claude-managed'
  const wrapper = '/usr/local/bin/run-managed-claude'
  const managedEntry = (executable: string) => `if test -x ${wrapper}; then if command -v sudo >/dev/null 2>&1; then ` +
    `exec sudo -n ${wrapper} ${quote(executable)} --resume ${quote(sid)}; else echo 'Claude runtime wrapper requires sudo' >&2; exit 78; fi; ` +
    "else echo '未找到远端容器入口' >&2; exit 127; fi"
  it.each([
    ['claude-managed', `if test -x ${managed}; then exec ${managed} --resume ${quote(sid)}; else echo '未找到 受控主机的 claude-managed 入口' >&2; exit 127; fi`,
      `exec ${managed} --resume ${quote(sid)}`],
    ['受管 sudo', managedEntry('/usr/local/bin/claude-internal'), `exec sudo -n ${wrapper} '/usr/local/bin/claude-internal' --resume ${quote(sid)}`],
  ])('从真实引擎模板提取 %s 参数，重构冷恢复命令', async (_name, entry, runtime) => {
    const {remote:target,token,command} = engineTicket('fixture',sid,'ab'.repeat(16),true,entry)
    const spawn = vi.fn((_args: string[]) => ({onExit:vi.fn(),onData:vi.fn(),kill:vi.fn()}) as any)
    const probe = vi.fn().mockResolvedValueOnce('').mockResolvedValueOnce(token + ' ' + identity)
    const client = new RemoteAttach(target,{spawn,probe},()=>{},()=>{},80,24,issueLaunchTicket(command))
    try {
      client.request()
      await vi.waitFor(() => expect(client.status.phase).toBe('connected'))
      const create = `tmux new-session -A -s ${quote('ttmux-claude--' + sid)} -c ${quote(target.root)} ${quote(runtime)}; rc=$?; exit "$rc"`
      expect(spawn.mock.calls[0][0].at(-1)).toContain(quote(create))
    } finally { client.close() }
  })
  it.each([managedEntry('/bin/sh'), managedEntry('claude --help'), managedEntry('claude') + '; false'])(
    '拒绝受管模板中的任意程序、附加选项或命令', entry => {
      const {remote:target,command} = engineTicket('fixture',sid,'ab'.repeat(16),true,entry)
      expect(() => new RemoteAttach(target,{spawn:vi.fn(),probe:vi.fn()},()=>{},()=>{},80,24,issueLaunchTicket(command))).toThrow(/票据/)
    })
  it('两端同时显式冷恢复使用同一个 UUID 目标，单端断网后只接回原 tmux', async () => {
    vi.resetModules()
    const second = await import('../src/main/remoteAttach')
    const engines = [engineTicket('QA.First'), engineTicket('qa-second', sid, 'cd'.repeat(16), true)]
    const starts = new Set<string>()
    const live = new Map<string, string>()
    const attempts: string[] = []
    const drop: (() => void)[] = []
    const canonical = 'ttmux-claude--' + sid
    let calls = 0
    let release!: () => void
    const bothListed = new Promise<void>(resolve => { release = resolve })
    const clients = [RemoteAttach, second.RemoteAttach].map((Client, index) => {
      const {remote:target,command} = engines[index]
      const spawn: AttachDeps['spawn'] = args => {
        const shell = args.at(-1)!
        const token = shell.match(/serversync-client:([a-f0-9]{32})/)![1]
        attempts.push(shell)
        if (shell.includes('new-session')) {
          expect(shell).toContain('new-session -A -s ')
          expect(shell).toContain(canonical)
          starts.add(canonical)
        } else expect(shell).toContain(quote('$2'))
        live.set(token, identity)
        return { onData:vi.fn(), write:vi.fn(), resize:vi.fn(), kill:vi.fn(() => { live.delete(token) }),
          onExit:vi.fn(listener => { drop[index] = () => { live.delete(token); listener({exitCode:255}) } }) }
      }
      const probe: AttachDeps['probe'] = async args => {
        const shell = args.at(-1)!
        if (shell.includes('list-clients')) {
          const token = shell.match(/serversync-client:([a-f0-9]{32})/)![1]
          return token + ' ' + live.get(token)
        }
        if (++calls <= 2) {
          if (calls === 2) release()
          await bothListed
          return ''
        }
        return identity + ':1 ' + canonical
      }
      const ticket = [issueLaunchTicket, second.issueLaunchTicket][index](command)
      return new Client(target, {spawn,probe},()=>{},()=>{},80,24,ticket)
    })
    vi.useFakeTimers()
    try {
      clients.forEach(client => client.request())
      await vi.advanceTimersByTimeAsync(0)
      const tokens = clients.map(client => client.status.clientToken)
      expect(clients.map(client => [client.status.phase,client.status.identity])).toEqual([['connected',identity], ['connected',identity]])
      expect(live.size).toBe(2)
      expect(starts.size).toBe(1)
      drop[0]()
      expect(clients[0].status.phase).toBe('waiting')
      expect(clients[1].status.clientToken).toBe(tokens[1])
      await vi.advanceTimersByTimeAsync(1600)
      expect(clients[0].status).toMatchObject({phase:'connected',identity})
      expect(clients[0].status.clientToken).not.toBe(tokens[0])
      expect(live.size).toBe(2)
      expect(attempts).toHaveLength(3)
      expect(attempts[2]).not.toMatch(/new-session|--resume|send-keys|attach-session -d/)
    } finally {
      clients.forEach(client => client.close())
      vi.useRealTimers()
    }
  })
  it.skipIf(process.platform !== 'win32')('starts Windows OpenSSH in a PTY without connecting to a host', async () => {
    const pty = await import('node-pty')
    const term = pty.spawn(sshExecutable, ['-V'], { cols: 80, rows: 24 })
    let output = ''
    term.onData(data => { output += data })
    const exitCode = await new Promise<number>(resolve => term.onExit(event => resolve(event.exitCode)))
    expect(exitCode).toBe(0)
    expect(output).toContain('OpenSSH')
  })
  it('uses the existing UUID session even on the first ServerSync launch request', async () => {
    const { remote:target, token, command } = engineTicket()
    const actual = 'sample&notes project--' + sid
    const ticket = issueLaunchTicket(command)
    expect(ticket).toBeDefined()
    const spawn = vi.fn(() => ({ onData: vi.fn(), onExit: vi.fn(), kill: vi.fn() }) as any)
    const probe = vi.fn().mockResolvedValueOnce(identity + ' ' + actual).mockResolvedValueOnce(token + ' ' + identity)
    const client = new RemoteAttach(target, { spawn, probe }, () => {}, () => {}, 80, 24, ticket)
    try {
      client.request()
      await vi.waitFor(() => expect(client.status.phase).toBe('connected'))
      expect(spawn).toHaveBeenCalledWith(expect.arrayContaining([attachScript({ ...target, session: actual, identity }, token)]), 80, 24)
      expect(spawn.mock.calls).toHaveLength(1)
      expect(client.connectedSession).toBe(actual)
      expect(client.target.session).toBe(target.session)
    } finally {
      client.close()
    }
  })
  it('recognizes a ServerSync launch ticket but saves no bootstrap code in its binding', () => {
    const token = 'abcdef09'.repeat(4)
    const script =
      "if tmux has-session -t '=serversync-budget' 2>/dev/null; then exec sh -c 'tmux attach-session' 'serversync-client:" +
      token +
      "'; else false; fi"
    const cmd = "ssh -t 'example' '" + script.replace(/'/g, "''") + "'"
    expect(legacyLaunch(cmd)?.remote).toEqual({ host: 'example', session: 'serversync-budget' })
    expect(legacyLaunch('ssh example echo ok')).toBeUndefined()
  })
  const shell = process.platform === 'win32' ? join(process.env.ProgramFiles || 'C:/Program Files', 'Git/bin/sh.exe') : '/bin/sh'
  it.skipIf(!existsSync(shell))(
    'executes the attach wrapper against a fake tmux, not a real host',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'ttmux-attach-test-'))
      try {
        const bin = join(dir, 'tmux')
        writeFileSync(
          bin,
          '#!/bin/sh\ncase "$1" in has-session) exit 0;; display-message) printf \'101:$2:123456|%s\\n\' "${FIXTURE_DEAD:-0}";; attach-session) printf "%s" "$3";; *) exit 99;; esac\n',
        )
        chmodSync(bin, 0o700)
        const options = {
          encoding: 'utf8' as const,
          env: { ...process.env, FIXTURE_BIN: dir },
        }
        const target = { ...remote, session: 'sample&notes project--' + sid, claudeSessionId:sid, identity }
        const pathSetup = process.platform === 'win32' ? 'FIXTURE_BIN=$(cygpath -u "$FIXTURE_BIN"); ' : ''
        const execute = (value: typeof target, dead = '0') => execFileSync(shell,
          ['-c', pathSetup + 'export PATH="$FIXTURE_BIN:$PATH"; ' + attachScript(value, 'abcd')],
          {...options, env: {...options.env, FIXTURE_DEAD: dead}})
        expect(execute(target)).toBe('$2')
        expect(() => execute({...target, identity: '100:$2:123456'})).toThrow(expect.objectContaining({ status:45 }))
        expect(() => execute(target, '1')).toThrow(expect.objectContaining({ status:46 }))
        execFileSync(shell, ['-n', '-c', proofScript(target, 'abcd')], options)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
  it('serializes three attempts, promotes manual reconnect, cancels a queued pane on close', async () => {
    const order: string[] = []
    let release = () => {}
    function create(session: string) {
      let token = ''
      return new RemoteAttach(
        { ...remote, session },
        {
          spawn: (args) => {
            order.push(session)
            token = args.at(-1)!.match(/serversync-client:([0-9a-f]+)/)![1]
            return { onData: vi.fn(), onExit: vi.fn(), kill: vi.fn() } as any
          },
          probe: () =>
            new Promise((resolve) => {
              release = () => resolve(token + ' ' + identity)
            }),
        },
        () => {},
        () => {},
        80,
        24,
      )
    }
    const clients = ['A', 'B', 'C', 'D'].map(create)
    try {
      clients.forEach((c) => c.request())
      clients[2].request(true)
      clients[3].close()
      expect(order).toEqual(['A'])
      release()
      await new Promise((r) => setTimeout(r, 0))
      expect(order).toEqual(['A', 'C'])
      release()
      await new Promise((r) => setTimeout(r, 0))
      expect(order).toEqual(['A', 'C', 'B'])
      release()
      await new Promise((r) => setTimeout(r, 0))
      expect(clients.slice(0, 3).every((c) => c.status.phase === 'connected')).toBe(true)
    } finally {
      clients.forEach((c) => c.close())
    }
  })
  it('never creates, detaches another client, or launches Claude; pins the verified incarnation', () => {
    const cmd = attachScript({ ...remote, identity }, 'abc')
    expect(cmd).toContain('has-session')
    expect(cmd).toContain(identity)
    expect(cmd).not.toMatch(/new-session|attach-session -d|claude|send-keys/)
    expect(proofScript(remote, 'abc')).toContain('list-clients')
    expect(verifyProof('other ' + identity, 'abc')).toBeUndefined()
    expect(verifyProof('abc ' + identity, 'abc', '102:$2:123456')).toBeUndefined()
    expect(verifyProof('abc ' + identity, 'abc')).toBe(identity)
    expect(() => binding({ ...remote, host: '-proxy' })).toThrow()
  })
  it('holds input before proof, retries a dropped client once, pauses when same name is replaced', async () => {
    vi.useFakeTimers()
    let exit!: (e: { exitCode: number }) => void
    let finish!: (s: string) => void
    let token = ''
    const write = vi.fn()
    const spawn = vi.fn((args: string[]) => {
      token = args.at(-1)!.match(/serversync-client:([0-9a-f]+)/)![1]
      return {
        onData: vi.fn(),
        onExit: (cb: any) => {
          exit = cb
        },
        kill: vi.fn(),
        write,
        resize: vi.fn(),
      } as any
    })
    const client = new RemoteAttach(
      remote,
      {
        spawn,
        probe: () =>
          new Promise((r) => {
            finish = r
          }),
      },
      () => {},
      () => {},
      80,
      24,
    )
    try {
      client.request()
      client.request(true)
      client.write('draft')
      expect(spawn).toHaveBeenCalledTimes(1)
      expect(write).not.toHaveBeenCalled()
      finish(token + ' ' + identity)
      await vi.advanceTimersByTimeAsync(0)
      expect(client.status.phase).toBe('connected')
      exit({ exitCode: 255 })
      expect(client.status.phase).toBe('waiting')
      await vi.advanceTimersByTimeAsync(1600)
      expect(spawn).toHaveBeenCalledTimes(2)
      expect(spawn.mock.calls[1][0].at(-1)).toContain(identity)
      exit({ exitCode: 45 })
      finish('')
      await vi.advanceTimersByTimeAsync(65000)
      expect(client.status.phase).toBe('paused')
      expect(spawn).toHaveBeenCalledTimes(2)
    } finally {
      client.close()
      vi.useRealTimers()
    }
  })

  it('pauses cleanly without auto-reconnecting when detached by another client in protocol v1', async () => {
    vi.useFakeTimers()
    let onData!: (d: string) => void
    let onExit!: (e: { exitCode: number }) => void
    const spawn = vi.fn(() => ({
      onData: (cb: (d: string) => void) => { onData = cb },
      onExit: (cb: (e: { exitCode: number }) => void) => { onExit = cb },
      kill: vi.fn(),
      write: vi.fn(),
      resize: vi.fn(),
    } as any))
    const sid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const client = new RemoteAttach(
      { ...remote, claudeSessionId: sid },
      {
        spawn,
        probe: vi.fn(async () => '1'),
        protocol: 'v1',
        hostVersion: async () => ({ version: '1', supportsLaunch: true }),
        hostConfirm: async () => ({ confirmed: true, identity, session: 'ttmux-claude--' + sid, detachedPeers: 1, peersDetachComplete: true }),
      },
      () => {},
      () => {},
      80,
      24,
    )
    try {
      client.request(true)
      await vi.advanceTimersByTimeAsync(200)
      expect(client.status.phase).toBe('connected')
      expect(client.peersDetachedOnConfirm).toBe(true)
      onData('\r\n[detached (from session ttmux-claude--' + sid + ')]\r\n')
      onExit({ exitCode: 0 })
      await vi.advanceTimersByTimeAsync(65000)
      expect(client.status.phase).toBe('paused')
      expect(client.status.reason).toContain('其他客户端接管')
      expect(spawn).toHaveBeenCalledTimes(1)
    } finally {
      client.close()
      vi.useRealTimers()
    }
  })
})
