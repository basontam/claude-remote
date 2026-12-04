import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { connect as connectTcp, createServer, type AddressInfo } from 'node:net'
import { once } from 'node:events'
import { spawn as spawnPty } from 'node-pty'
import { expect, it, vi } from 'vitest'
import { legacyLaunch } from '../src/shared/remoteWorkspace'
import type { RemoteBinding } from '../src/shared/remoteWorkspace'
import * as desktop from '../src/main/remoteAttach'
import creator from '../resources/remote/new-claude-session.py?raw'

// 先编译 ServerSync.Core，再设置 TTMUX_TEST_SSH 为已有的 SSH 别名。
const base = process.env.TTMUX_TEST_SSH
const { quote, sshArgs, sshExecutable } = desktop
it.skipIf(!base)('两个独立客户端通过不同 SSH 别名冷启动、断开和接回同一实例', async () => {
  const ssh = (args: string[]) => execFileSync(sshExecutable, args, { encoding: 'utf8', windowsHide: true, timeout: 20000 }).trim()
  const settings = ssh(['-G', '-T', '--', base!])
  const aliases = ['qa.First', 'qa-second']
  const home = mkdtempSync(join(tmpdir(), 'ttmux-history-'))
  const cfg = join(home, 'ssh.config')
  const sid = randomUUID()
  const canonical = 'ttmux-claude--' + sid
  const root = '/tmp/ttmux-history-' + sid
  const connection = settings.split(/\r?\n/).filter(line => /^(hostname|port|user|identityfile|hostkeyalias) /.test(line))
  writeFileSync(cfg, ['Host ' + aliases.join(' '), ...connection].join('\n') + '\n')
  const isolated = (args: string[]) => [
    '-F', cfg, ...args.slice(0, -1),
    'export TERM=xterm TMUX_TMPDIR=' + quote(root) + ' QA_ROOT=' + quote(root) +
      ' PATH=' + quote(root + '/bin') + ':"$PATH"; unset TMUX; ' + args.at(-1),
  ]
  const run = (cmd: string) => ssh(isolated([...sshArgs(aliases[0], false), cmd]))
  const clients: desktop.RemoteAttach[] = []
  // 只有客户端 A 的测试终端经过本机 TCP 转发，关闭该连接可复现传输中断。
  const hostname = /^hostname (.+)$/m.exec(settings)![1].trim()
  const port = Number(/^port (\d+)$/m.exec(settings)![1])
  const hostKey = /^hostkeyalias (.+)$/m.exec(settings)?.[1].trim() ?? (port === 22 ? hostname : '[' + hostname + ']:' + port)
  let interrupt!: () => void
  const proxy = createServer(local => {
    const upstream = connectTcp(port, hostname)
    interrupt = () => { local.destroy(); upstream.destroy() }
    local.on('error', () => local.destroy()).on('close', () => upstream.destroy())
    upstream.on('error', () => upstream.destroy()).on('close', () => local.destroy())
    local.pipe(upstream).pipe(local)
  })
  let created = false
  try {
    proxy.listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    const viaProxy = ['-o','Hostname=127.0.0.1','-o','Port=' + (proxy.address() as AddressInfo).port,'-o','HostKeyAlias=' + hostKey]
    run('umask 077; mkdir ' + quote(root))
    created = true
    const files: Record<string, string> = {
      'bin/tmux': '#!/bin/sh\nexec /usr/bin/tmux -f "$QA_ROOT/tmux.conf" "$@"',
      'tmux.conf': 'set -g default-shell ' + root + '/shell',
      'shell': '#!/bin/sh\ncase "$2" in "exec /usr/local/bin/claude-managed --resume "*) exec /bin/sh -c "exec $QA_ROOT/runtime ${2#exec /usr/local/bin/claude-managed }";; esac\nexec /bin/sh "$@"',
      'runtime': '#!/bin/sh\nif [ "$1" = --help ]; then echo "--name --session-id"; exit; fi\nprintf "%s\\n" "$$ $*" >> "$QA_ROOT/starts"; exec cat >> "$QA_ROOT/input"',
    }
    run('mkdir "$QA_ROOT/bin" && ' + Object.entries(files).map(([path, body]) =>
      'printf "%s\\n" ' + quote(body) + ' > ' + quote(root + '/' + path)).join(' && ') +
      ' && chmod 700 "$QA_ROOT/bin/tmux" "$QA_ROOT/shell" "$QA_ROOT/runtime"')

    const engine = String.raw`$ErrorActionPreference='Stop'
$assembly=[Reflection.Assembly]::LoadFrom($env:QA_CORE)
$type=[ServerSync.Core.Terminal.TtmuxLauncher]
$method=$type.GetMethod('AttachmentProbe',[Reflection.BindingFlags]'NonPublic,Static')
$ws=[ServerSync.Core.Models.Workspace]::new()
$ws.RemotePath=$env:QA_ROOT
$ws.ClaudeCommand='claude-managed'
$ws.ClaudeSessionId=$env:QA_SESSION
$rows=foreach($aliasName in $env:QA_ALIASES.Split(',')){
    $ws.SshHost=$aliasName
    $token=[guid]::NewGuid().ToString('N')
    $cmd=$type::BuildRemoteCommand($ws,$token)
    $name=[regex]::Match($cmd,"has-session -t ''=([a-z0-9_-]+)''").Groups[1].Value
    @{cmd=$cmd;probe=$method.Invoke($null,@($name,$token,$env:QA_SESSION));token=$token}
}
ConvertTo-Json -InputObject @($rows) -Compress`
    const generated: { cmd: string; probe: string; token: string }[] = JSON.parse(execFileSync('pwsh',
      ['-NoProfile','-Command',engine], {encoding:'utf8', windowsHide:true, env:{...process.env,
        QA_CORE:resolve('engine/ServerSync.Core/bin/Debug/net8.0/ServerSync.Core.dll'),
        QA_ROOT:root, QA_SESSION:sid, QA_ALIASES:aliases.join(',')}}))
    const targets = generated.map(row => legacyLaunch(row.cmd, root, sid)!.remote)
    expect(targets[0].session).not.toBe(targets[1].session)
    vi.resetModules()
    const second = await import('../src/main/remoteAttach')
    const apps = [desktop, second]
    let cold = 0
    let release!: () => void
    const bothListed = new Promise<void>(done => { release = done })
    function connect(index: number, target: RemoteBinding, launch: boolean, barrier = false) {
      const app = apps[index]
      const ticket = launch ? app.issueLaunchTicket(generated[index].cmd) : undefined
      const client = new app.RemoteAttach(target, {
        spawn: (args, cols, rows) => spawnPty(sshExecutable, [...(index === 0 ? viaProxy : []), ...isolated(args)], {cols, rows}),
        probe: async (args, signal) => {
          const result = await app.probe(isolated(args), signal)
          if (barrier && cold < 2 && args.at(-1)!.includes('tmux list-panes -a')) {
            expect(result.trim()).toBe('')
            if (++cold === 2) release()
            await bothListed
          }
          return result
        },
      }, () => {}, () => {}, 90, 28, ticket)
      clients.push(client)
      client.request()
      return client
    }
    const connected = (c: desktop.RemoteAttach) => vi.waitFor(() =>
      expect([c.status.phase, c.status.reason]).toEqual(['connected', undefined]), {timeout:20000, interval:100})
    const clientCount = (name: string) => run('tmux list-clients -t ' + quote('=' + name) + ' -F "#{client_pid}"').split('\n').filter(Boolean).length
    const pane = () => run('tmux display-message -p -t ' + quote('=' + canonical + ':') + ' "#{pane_pid}"')
    const [a,b] = targets.map((target,i) => connect(i,target,true,true))
    await Promise.all([connected(a),connected(b)])
    const identity = a.target.identity
    expect(b.target.identity).toBe(identity)
    expect([a.connectedSession,b.connectedSession]).toEqual([canonical,canonical])
    expect(clientCount(canonical)).toBe(2)
    const pid = pane()
    expect(run('cat "$QA_ROOT/starts"')).toBe(pid + ' --resume ' + sid)
    for (const row of generated) expect(run(row.probe)).toBe('attached:' + row.token)

    const firstToken = a.status.clientToken
    interrupt()
    await vi.waitFor(() => {
      expect([a.status.phase,a.status.reason]).toEqual(['connected',undefined])
      expect(a.status.clientToken).not.toBe(firstToken)
    }, {timeout:20000, interval:100})
    expect(a.target.identity).toBe(identity)
    expect(pane()).toBe(pid)
    expect(clientCount(canonical)).toBe(2)
    a.close()
    await vi.waitFor(() => expect(clientCount(canonical)).toBe(1), {timeout:10000})
    b.write('surviving-client\r')
    await vi.waitFor(() => expect(run('cat "$QA_ROOT/input"')).toContain('surviving-client'), {timeout:10000})
    const again = connect(0,{...targets[0],identity},false)
    await connected(again)
    expect(again.target.identity).toBe(identity)
    b.close()
    await vi.waitFor(() => expect(clientCount(canonical)).toBe(1), {timeout:10000})
    expect(pane()).toBe(pid)
    again.close()
    await vi.waitFor(() => expect(clientCount(canonical)).toBe(0), {timeout:10000})
    expect(pane()).toBe(pid)
    console.log('双别名冷启动、分别断开和重连通过，远端进程',pid,'，tmux 身份',identity)

    // 复原旧客户端创建的名称和原始启动参数，覆盖大小写和点号不可逆的别名。
    run('tmux kill-session -t ' + quote('=' + canonical))
    const old = targets[0].session
    run('tmux new-session -d -s ' + quote(old) + ' ' + quote("exec /usr/local/bin/claude-managed --resume '" + sid + "'"))
    const legacy = connect(1,targets[1],true)
    await connected(legacy)
    expect(legacy.connectedSession).toBe(old)
    expect(run(generated[1].probe)).toBe('attached:' + generated[1].token)
    const create = 'python3 -I -c ' + quote(creator.replaceAll('\r\n','\n').replace('WRAPPER = "/usr/local/bin/claude-managed"', 'WRAPPER = "' + root + '/runtime"')) + ' ' + quote(sid) + ' 测试'
    run(create)
    expect(run('tmux list-sessions -F "#{session_name}"')).toBe(old)
    legacy.close()
    const stale = connect(0,{...targets[0],identity},false)
    await vi.waitFor(() => expect(stale.status.phase).toBe('paused'), {timeout:10000})
    expect(stale.status.reason).toContain('已更换')
    run('tmux new-session -d -s ' + quote('old--' + sid) + ' "sleep 120"')
    const ambiguous = connect(1,targets[1],true)
    await vi.waitFor(() => expect(ambiguous.status.reason).toContain('多个'), {timeout:10000})
    expect(run('wc -l < "$QA_ROOT/starts"')).toBe('2')
    console.log('旧哈希名跨别名接回、新建重试复用、替换和多匹配保护均通过')

    run('tmux kill-server')
    const newSession = desktop.probe(isolated([...sshArgs(aliases[1],false),create]),new AbortController().signal)
    const history = connect(0,targets[0],true)
    await Promise.all([newSession,connected(history)])
    expect(history.connectedSession).toBe(canonical)
    expect(run('tmux list-sessions -F "#{session_name}"')).toBe(canonical)
    expect(run('wc -l < "$QA_ROOT/starts"')).toBe('3')
    console.log('新建与历史恢复并发通过，仅启动一个进程')
  } finally {
    for (const client of clients) client.close()
    proxy.close()
    if (created) run('tmux kill-server 2>/dev/null; rm -rf -- ' + quote(root))
    rmSync(home, {recursive:true, force:true})
  }
}, 120000)
