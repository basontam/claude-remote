import { describe, expect, it, vi } from 'vitest'
import { directoryReporter, managedDirectoryReporter, FileDirectories, manualOrigin } from '../src/main/fileDiscovery'
import { legacyLaunch } from '../src/shared/remoteWorkspace'
import { quote } from '../src/main/remoteAttach'

const rec = (CommandLine: string, ProcessId = 11, ParentProcessId = 10) =>
  ({ Name:'ssh.exe', CommandLine, ProcessId, ParentProcessId, CreationDate:'start' })
describe('automatic remote Files', () => {
  it('identifies this shell session and retains literal Windows SSH routing arguments', () => {
    const cmd = '"C:\\Program Files\\OpenSSH\\ssh.exe" -t -p2222 -o ServerAliveInterval=30 -i "C:\\Keys\\项目 key" dev@work'
    expect(manualOrigin(10,[rec(cmd),rec('ssh other',13,99)])).toMatchObject({
      host:'dev@work', options:['-p','2222','-i','C:\\Keys\\项目 key'],
    })
    expect(manualOrigin(10,[rec('ssh -J relay -t work tmux attach -t =budget')])).toMatchObject({session:'budget',options:['-J','relay']})
    expect(manualOrigin(10,[rec('ssh -oPort=2345 -l dev example')])?.options).toEqual(['-p','2345','-l','dev'])
  })
  it('does not adopt another terminal, Git transport, ambiguous clients, tunnels or arbitrary SSH options', () => {
    expect(manualOrigin(10,[rec('ssh other',13,99)])).toBeUndefined()
    expect(manualOrigin(10,[rec('ssh a'),rec('ssh b',12)])).toBeUndefined()
    for (const line of ['ssh -N -L 3000:db:3000 x','ssh -o "ProxyCommand=foo" x','ssh x git-upload-pack repo','ssh -T x']) {
      expect(manualOrigin(10,[rec(line)])).toBeUndefined()
    }
  })
  it('extracts ServerSync host-side project without evaluating shell quoting', () => {
    const root = "/srv/工作/July's notes"
    const script = "if tmux has-session -t '=demo' 2>/dev/null; then exec sh -c 'attach' 'serversync-client:" +
      'ab'.repeat(16) + "'; else mkdir -p " + quote(root) + " && exec sh -c 'start'; fi"
    const cmd = "ssh -t 'example' '" + script.replaceAll("'","''") + "'"
    expect(legacyLaunch(cmd)?.remote.root).toBe(root)
    const sid = '11111111-aaaa-bbbb-cccc-123456789abc'
    expect(legacyLaunch(cmd, '/actual project', sid)?.remote).toMatchObject({root:'/actual project',claudeSessionId:sid})
    expect(legacyLaunch(cmd, 'C:\\local')?.remote.root).toBe(root)
  })
  it('only accepts a path from a live directory report, including fragmented UTF-8 and usage frames', () => {
    const seen = vi.fn(), feed = directoryReporter(seen)
    feed('text\x1b]7;file://remote/srv/July%20'); feed('work\x07')
    const frame = Buffer.from(JSON.stringify({v:1,kind:'status',sid:'abc',cwd:'/srv/预算'})).toString('base64')
    feed('\x1b]777;ttmux;usage;' + frame + '\x1b'); feed('\\')
    feed('\x1b]7;file://local/C:/Users/person\x07')
    expect(seen.mock.calls).toEqual([['/srv/July work',undefined],['/srv/预算','abc']])
  })
  it('follows the bound Claude session, not shell startup frames or another Claude SID', () => {
    const seen = vi.fn(), feed = managedDirectoryReporter({root:'/configured', claudeSessionId:'bound'},seen)
    const frame = (sid:string, cwd:string) => '\x1b]777;ttmux;usage;' + Buffer.from(JSON.stringify({v:1,kind:'status',sid,cwd})).toString('base64') + '\x07'
    feed('\x1b]7;file://host/home/test\x07')
    feed(frame('other','/wrong'))
    feed(frame('bound','/projects/active'))
    feed('\x1b]7;file://host/home/test\x07')
    expect(seen.mock.calls).toEqual([['/projects/active']])
  })
  it('rechecks fallback roots and invalidates file handles after discovery without new terminal output', async () => {
    vi.useFakeTimers()
    try {
      const resolve = vi.fn().mockResolvedValueOnce({root:'/home/test',loginFallback:true}).mockResolvedValue({root:'/projects/active'})
      const dirs = new FileDirectories(resolve), origin = {key:'one',host:'test',manual:true}
      const home = await dirs.locate(2,origin,'/projects/active'), client = dirs.client(2,home!.key)
      vi.advanceTimersByTime(10001)
      const next = await dirs.locate(2,origin,'/projects/active')
      expect(next?.root).toBe('/projects/active')
      expect(client.lifetime.signal.aborted).toBe(true)
      expect(() => dirs.client(2,home!.key)).toThrow()
    } finally { vi.useRealTimers() }
  })
  it('保留实际 cwd，即使同步目录已配置，并撤销旧目录句柄', async () => {
    const root='/opt/claude-code/workspace/claude/Yunan_Trip_Plan'
    const hint='/workspace/claude/Yunan_Trip_Plan/handoff'
    const resolve=vi.fn(async (origin,hint) => hint ? {root,cwd:root+'/handoff'} : {root:origin.attachmentRoot})
    const dirs=new FileDirectories(resolve)
    const origin={key:'one',host:'test',root:'/workspace',attachmentRoot:'/projects/A'}
    const first=await dirs.locate(2,origin)
    const client=dirs.client(2,first!.key)
    const actual=await dirs.locate(2,origin,hint)
    expect(resolve).toHaveBeenLastCalledWith(origin,hint,expect.any(AbortSignal))
    expect(actual).toMatchObject({root,cwd:root+'/handoff'})
    expect(client.lifetime.signal.aborted).toBe(true)
    expect((await dirs.locate(2,origin,hint))?.key).toBe(actual?.key)
    expect(resolve).toHaveBeenCalledTimes(2)
  })
  it('deduplicates probes and revokes old file operations when the same pane switches SSH or cwd', async () => {
    const resolve = vi.fn(async (o, hint) => ({root: hint || '/srv/' + o.host}))
    const dirs = new FileDirectories(resolve), a = {key:'A',host:'alpha'}, b = {key:'B',host:'beta'}
    const [first] = await Promise.all([dirs.locate(7,a),dirs.locate(7,a)])
    const old = dirs.client(7,first!.key)
    await dirs.locate(7,a); expect(resolve).toHaveBeenCalledTimes(1)
    const second = await dirs.locate(7,b)
    expect(old.lifetime.signal.aborted).toBe(true)
    expect(() => dirs.client(7,first!.key)).toThrow()
    await dirs.locate(7,b,'/srv/next')
    expect(() => dirs.client(7,second!.key)).toThrow()
    expect(await dirs.locate(7)).toBeNull()
  })
})
