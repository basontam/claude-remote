import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, writeFile, readFile, readdir, symlink, mkdir, rm, realpath } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

const electron = vi.hoisted(() => ({
  handlers: new Map<string, Function>(),
  save: vi.fn(),
  pick: vi.fn(),
  quit: [] as Function[],
}))
vi.mock('electron', () => ({
  app: { on: (_name: string, f: Function) => electron.quit.push(f) },
  BrowserWindow: { fromWebContents: () => ({}) },
  dialog: { showSaveDialog: electron.save, showOpenDialog: electron.pick },
  ipcMain: { handle: (n: string, f: Function) => electron.handlers.set(n, f) },
}))
import { discoverDirectory, resolveClientForRoot, setupRemoteFiles } from '../src/main/remoteFiles'

describe('resolveClientForRoot 受管跨项目边界校验', () => {
  const makeClient = (root: string) => ({
    target: { key: 'fixture', root, host: 'demo-host', session: 'demo' },
    lifetime: new AbortController(),
  })

  it('受管项目会话允许只读切换到同级受管兄弟项目，并规范化 /workspace 前缀', () => {
    const client = makeClient('/opt/claude-code/workspace/claude/project_alpha&notes')
    expect(resolveClientForRoot(client)).toBe(client)
    expect(resolveClientForRoot(client, '/workspace/claude/project_alpha&notes')).toBe(client)
    const sibling = resolveClientForRoot(client, '/workspace/claude/project_sibling')
    expect(sibling.target.root).toBe('/opt/claude-code/workspace/claude/project_sibling')
    expect(sibling.lifetime).toBe(client.lifetime)
  })

  it('拒绝非受管会话切换、目录穿越、父级目录和嵌套子路径覆盖', () => {
    const managed = makeClient('/opt/claude-code/workspace/claude/project_alpha&notes')
    for (const bad of [
      '/etc',
      '/opt/claude-code/workspace',
      '/opt/claude-code/workspace/claude',
      '/opt/claude-code/workspace/claude/..',
      '/opt/claude-code/workspace/claude/project_sibling/model',
      '/opt/claude-code/workspace/other/proj',
      '/workspace/claude/bad\\name',
    ]) {
      expect(() => resolveClientForRoot(managed, bad)).toThrow('路径无效或超出远端目录范围')
    }
    const unmanaged = makeClient('/home/alice/repo')
    expect(() => resolveClientForRoot(unmanaged, '/opt/claude-code/workspace/claude/project_sibling')).toThrow(
      '路径无效或超出远端目录范围',
    )
  })

  it('允许打开主进程设置中显式绑定的 Claude 工作区路径，并继续拦截其他未授权路径', () => {
    const client = makeClient('/opt/claude-code/workspace/claude/project_alpha')
    const bound = resolveClientForRoot(client, '/workspace/claude', '/workspace/claude')
    expect(bound.target.root).toBe('/opt/claude-code/workspace/claude')

    const nested = resolveClientForRoot(
      client,
      '/workspace/claude/team/subproj',
      '/opt/claude-code/workspace/claude/team/subproj/',
    )
    expect(nested.target.root).toBe('/opt/claude-code/workspace/claude/team/subproj')

    expect(() => resolveClientForRoot(client, '/etc', '/workspace/claude')).toThrow('路径无效或超出远端目录范围')
    expect(() => resolveClientForRoot(client, '/workspace/claude/..', '/workspace/claude/..')).toThrow('路径无效或超出远端目录范围')
    expect(() => resolveClientForRoot(client, '/', '/')).toThrow('路径无效或超出远端目录范围')
  })
})

it('在选择文件或启动远端命令之前拦截无效路径，取消选择时直接返回', async () => {
  const check = vi.fn()
  const lifetime = new AbortController()
  const event = {sender: {send: vi.fn(), isDestroyed: () => false}}
  setupRemoteFiles(async () => ({
    target: {key: 'fixture', root: '/workspace/claude/demo', host: 'fixture', session: 'demo'},
    lifetime,
  }), check)
  const files = electron.handlers.get('remote:files')!
  const create = electron.handlers.get('remote:create-folder')!
  electron.pick.mockClear()
  await expect(files(event, 1, 'upload', 'upload', '../outside', 0, 'fixture')).rejects.toThrow('路径无效')
  await expect(files(event, 1, 'delete', 'delete-file', 'nested/..', 0, 'fixture')).rejects.toThrow('路径无效')
  await expect(create(event, 1, 'fixture', '', 'a/b')).rejects.toThrow('名称无效')
  expect(electron.pick).not.toHaveBeenCalled()
  electron.pick.mockResolvedValueOnce({canceled: true, filePaths: []})
  await expect(files(event, 1, 'cancel', 'upload', 'nested', 0, 'fixture')).resolves.toBeNull()
  expect(electron.pick.mock.calls[0][1].properties).toContain('multiSelections')
  expect(check).toHaveBeenCalledTimes(4)
})

// 仅在临时目录中通过本地替身运行内置脚本。
describe.skipIf(process.platform === 'win32')('remote file transfer through isolated stdio', () => {
  it('uploads and deletes in the opened directory, preserves binary bytes and rejects unsafe or partial transfers', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'ttmux-files-test-')))
    const root = join(dir, 'project'),
      bin = join(dir, 'bin'),
      saved = join(dir, 'saved.bin')
    await mkdir(bin)
    await mkdir(root)
    await writeFile(
      join(bin, 'ssh'),
      '#!/bin/sh\nfor arg do last=$arg; done\ncase "$last" in "python3 -I -B -c "*) exec /bin/sh -c "$last";; *) exit 1;; esac\n',
      { mode: 0o700 },
    )
    vi.stubEnv('PATH', bin + ':' + process.env.PATH)
    const checked = vi.fn(),
      event = { sender: { send: vi.fn(), isDestroyed: () => false } }
    const client = {
      target: { key: 'fixture', root, host: 'fixture', session: 'sample' },
      status: { phase: 'connected' },
      lifetime: new AbortController(),
    }
    setupRemoteFiles(async (id, key) => {
      if (client.status.phase !== 'connected' || id !== 1 || key !== 'fixture') throw Error('尚未接回')
      return client
    }, checked)
    const call = (op: string, path: string) =>
      electron.handlers.get('remote:files')!(event, 1, 'sample', op, path, 0, 'fixture')
    try {
      const signal = new AbortController().signal
      const ssh = {key:'manual', host:'fixture', manual:true}
      expect(await discoverDirectory(client.target, undefined, signal)).toMatchObject({root})
      expect(await discoverDirectory(ssh, root, signal)).toMatchObject({root, loginFallback:false})
      expect(await discoverDirectory(ssh, undefined, signal)).toMatchObject({loginFallback:true})
      await writeFile(join(bin,'tmux'), '#!/bin/sh\nprintf "%s %s\\n" \'15:$3:1234\' "$TTMUX_TEST_DIR"\n', {mode:0o700})
      vi.stubEnv('TTMUX_TEST_DIR',root)
      const managed = { key:'bound', host:'fixture', session:'demo', identity:'15:$3:1234' }
      expect(await discoverDirectory(managed, undefined, signal)).toMatchObject({root})
      const work = join(dir, '会话 目录')
      await mkdir(work)
      expect(await discoverDirectory({...managed,root}, work, signal)).toMatchObject({root:work})
      expect(await discoverDirectory({...managed,root}, join(dir, 'container-only'), signal)).toMatchObject({root})
      expect(await discoverDirectory({...managed,root:join(dir,'moved')}, undefined, signal)).toMatchObject({root})
      const alias = join(dir, 'linked-project')
      await symlink(work, alias)
      expect(await discoverDirectory(ssh, alias, signal)).toMatchObject({root:work})
      await expect(discoverDirectory({...managed,identity:'16:$3:1234'}, undefined, signal)).rejects.toThrow()
      const payload = Buffer.from([0, 254, 13, 10, 65])
      await writeFile(join(root, "July's 预算.bin"), payload)
      await symlink(dir, join(root, 'outside'))
      const createFolder = (path:string,name:string) => electron.handlers.get('remote:create-folder')!(event,1,'fixture',path,name)
      await createFolder('', "设计's 📁")
      expect(await readdir(root)).toContain("设计's 📁")
      await expect(createFolder('', "设计's 📁")).rejects.toThrow('同名')
      await expect(createFolder('', "July's 预算.bin")).rejects.toThrow('同名')
      await expect(createFolder('', '../other')).rejects.toThrow('名称无效')
      await expect(createFolder('outside', 'other')).rejects.toThrow()
      const localFile = join(dir, "测试's 📄.bin")
      await writeFile(localFile, payload)
      electron.pick.mockResolvedValue({canceled:false,filePaths:[localFile]})
      expect(await call('upload', "设计's 📁")).toBe("测试's 📄.bin")
      const uploaded = join(root, "设计's 📁", "测试's 📄.bin")
      expect(await readFile(uploaded)).toEqual(payload)
      await writeFile(localFile,'changed')
      await expect(call('upload', "设计's 📁")).rejects.toThrow('同名')
      expect(await readFile(uploaded)).toEqual(payload)
      expect(await readdir(join(root, "设计's 📁"))).toEqual(["测试's 📄.bin"])
      expect(await readdir(root)).not.toContain("测试's 📄.bin")
      await writeFile(join(root, "测试's 📄.bin"), 'root copy')
      await expect(call('delete-file', "设计's 📁")).rejects.toThrow('普通文件')
      await expect(call('delete-file', 'outside')).rejects.toThrow('普通文件')
      await expect(call('delete-file', "outside/测试's 📄.bin")).rejects.toThrow()
      await expect(call('delete-file', '')).rejects.toThrow()
      await expect(call('delete-file', '../saved.bin')).rejects.toThrow()
      expect(await call('delete-file', "设计's 📁/测试's 📄.bin")).toBe(true)
      expect(await readdir(join(root, "设计's 📁"))).toEqual([])
      expect(await readFile(join(root, "测试's 📄.bin"), 'utf8')).toBe('root copy')
      await expect(call('delete-file', "设计's 📁/测试's 📄.bin")).rejects.toThrow('不存在')
      const secondFile = join(dir, '空文件 📄.md')
      await writeFile(secondFile, '')
      electron.pick.mockResolvedValueOnce({canceled:false,filePaths:[localFile,secondFile]})
      expect(await call('upload', "设计's 📁")).toBe('2 个文件')
      expect(await readFile(join(root, "设计's 📁", '空文件 📄.md'), 'utf8')).toBe('')
      expect(await readFile(uploaded, 'utf8')).toBe('changed')
      const thirdFile = join(dir, '不应部分上传.md')
      await writeFile(thirdFile, 'check')
      electron.pick.mockResolvedValueOnce({canceled:false,filePaths:[thirdFile,secondFile]})
      await expect(call('upload', "设计's 📁")).rejects.toThrow('同名')
      expect(await readdir(join(root, "设计's 📁"))).not.toContain('不应部分上传.md')
      electron.pick.mockResolvedValueOnce({canceled:true,filePaths:[]})
      expect(await call('upload', '')).toBeNull()
      const page = await call('list', '')
      expect(page.entries).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'outside', kind: 'unsupported' })]),
      )
      await expect(call('list', 'outside')).rejects.toThrow()
      await expect(call('list', '..')).rejects.toThrow()
      electron.save.mockResolvedValue({ filePath: saved, canceled: false })
      await call('download', "July's 预算.bin")
      expect(await readFile(saved)).toEqual(payload)
      // Mutate the source AFTER stat and before the transfer.
      electron.save.mockImplementationOnce(async () => {
        await writeFile(join(root, "July's 预算.bin"), 'changed')
        return { filePath: saved, canceled: false }
      })
      await expect(call('download', "July's 预算.bin")).rejects.toThrow()
      expect(await readFile(saved)).toEqual(payload)
      await writeFile(join(root, 'large.bin'), Buffer.alloc(8 * 1024 * 1024))
      let interrupted = false
      event.sender.send.mockImplementation((_channel, req, received, total) => {
        if (received > 0 && received < total && !interrupted) {
          interrupted = true
          electron.handlers.get('remote:cancel')!(event, req)
        }
      })
      await expect(call('download', 'large.bin')).rejects.toThrow()
      expect(interrupted).toBe(true)
      expect(await readFile(saved)).toEqual(payload)
      electron.save.mockImplementationOnce(async () => {
        electron.handlers.get('remote:cancel')!(event, 'sample')
        return { filePath: saved, canceled: false }
      })
      await expect(call('download', "July's 预算.bin")).rejects.toThrow()
      expect(await readFile(saved)).toEqual(payload)
      expect((await readdir(dir)).some((p) => p.endsWith('.part'))).toBe(false)
      client.status.phase = 'waiting'
      await expect(call('list', '')).rejects.toThrow('尚未接回')
      expect(checked).toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
      await rm(dir, { recursive: true, force: true })
    }
  }, 90000)
})
