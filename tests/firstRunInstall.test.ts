import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { offerFirstRunInstall } from '../src/main/firstRunInstall'

describe('Windows first-run installation (isolated filesystem)', () => {
  let temp: string, source: string, target: string
  let opts: Parameters<typeof offerFirstRunInstall>[1]
  const choose = vi.fn<Parameters<typeof offerFirstRunInstall>[2]['choose']>()
  const ui = { choose, copying: vi.fn(), installed: vi.fn(async () => {}) }
  const payload = new Map([
    ['ttmux.exe', Buffer.from('exe fixture')],
    ['icudtl.dat', Buffer.from('icu fixture')],
    ['libEGL.dll', Buffer.from('dll fixture')],
    ['resources/app.asar', Buffer.from([0, 255, 3, 10, 127])],
    ['resources/app.asar.unpacked/node_modules/node-pty/build/pty.node', Buffer.from('native fixture')],
    ['locales/zh-CN.pak', Buffer.from('locale fixture')],
  ])
  beforeEach(async () => {
    vi.clearAllMocks()
    choose.mockResolvedValue('install')
    temp = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'ttmux-first-run-')))
    source = join(temp, '解压目录 with spaces', 'ttmux-win32-x64')
    opts = { exe: join(source, 'ttmux.exe'), localAppData: join(temp, 'Local'), userData: join(temp, 'profile') }
    target = join(opts.localAppData, 'Programs', 'ttmux')
    await fs.mkdir(opts.localAppData)
    for (const [path, bytes] of payload) {
      await fs.mkdir(dirname(join(source, path)), {recursive:true})
      await fs.writeFile(join(source, path), bytes)
    }
  })
  afterEach(async () => { await fs.rm(temp, {recursive:true, force:true}) })

  it('publishes the whole runtime and remembers the choice without modifying the source', async () => {
    await offerFirstRunInstall(fs, opts, ui)
    expect(choose).toHaveBeenCalledWith(target)
    for (const [path, bytes] of payload) {
      expect(await fs.readFile(join(target, path))).toEqual(bytes)
      expect(await fs.readFile(join(source, path))).toEqual(bytes)
    }
    expect(ui.installed).toHaveBeenCalledWith(join(target, 'ttmux.exe'))
    await offerFirstRunInstall(fs, opts, ui)
    expect(choose).toHaveBeenCalledTimes(1)
  })
  it('portable remembers the answer without even creating Programs', async () => {
    choose.mockResolvedValue('portable')
    await offerFirstRunInstall(fs, opts, ui)
    await offerFirstRunInstall(fs, opts, ui)
    expect(choose).toHaveBeenCalledTimes(1)
    expect(ui.copying).not.toHaveBeenCalled()
    expect(await fs.readdir(opts.localAppData)).toEqual([])
  })
  it('leaves an existing installation (and its potential running instance) untouched', async () => {
    await fs.mkdir(target, {recursive:true})
    await fs.writeFile(join(target, 'ttmux.exe'), 'existing exe')
    await expect(offerFirstRunInstall(fs, opts, ui)).rejects.toThrow('已存在')
    expect(await fs.readdir(target)).toEqual(['ttmux.exe'])
    expect(await fs.readFile(join(target, 'ttmux.exe'), 'utf8')).toBe('existing exe')
    expect(ui.installed).not.toHaveBeenCalled()
  })
  it('never publishes or remembers an interrupted copy; the next launch can retry', async () => {
    const broken = Object.create(fs) as typeof fs
    broken.cp = async (_src, dest) => {
      await fs.mkdir(dest)
      await fs.writeFile(join(String(dest), 'ttmux.exe'), 'partial')
      throw Error('disk full')
    }
    await expect(offerFirstRunInstall(broken, opts, ui)).rejects.toThrow('disk full')
    expect(await fs.readdir(dirname(target))).toEqual([])
    await offerFirstRunInstall(fs, opts, ui)
    expect(choose).toHaveBeenCalledTimes(2)
    expect(ui.installed).toHaveBeenCalledTimes(1)
  })
  it('does not publish over a target created by another process while copying', async () => {
    const racing = Object.create(fs) as typeof fs
    racing.cp = async (...args) => {
      await fs.cp(...args)
      await fs.mkdir(target)
      await fs.writeFile(join(target, 'keep'), 'other installer')
    }
    await expect(offerFirstRunInstall(racing, opts, ui)).rejects.toThrow('已存在')
    expect(await fs.readdir(target)).toEqual(['keep'])
    expect(await fs.readdir(dirname(target))).toEqual(['ttmux'])
  })
  it('does not prompt an installed app, including a custom installer location', async () => {
    await fs.mkdir(dirname(target), {recursive:true})
    await fs.rename(source, target)
    await offerFirstRunInstall(fs, {...opts, exe:join(target,'ttmux.exe')}, ui)
    await fs.rename(target, source)
    await fs.writeFile(join(source, 'Uninstall ttmux.exe'), '')
    await offerFirstRunInstall(fs, opts, ui)
    expect(choose).not.toHaveBeenCalled()
  })
  it('does not remember an interrupted prompt or copy a source into itself', async () => {
    choose.mockResolvedValueOnce('dismiss')
    await offerFirstRunInstall(fs, opts, ui)
    expect(await fs.readdir(opts.localAppData)).toEqual([])
    await expect(offerFirstRunInstall(fs, {...opts,localAppData:source}, ui)).rejects.toThrow('重叠')
    await expect(fs.lstat(join(source,'Programs'))).rejects.toMatchObject({code:'ENOENT'})
    expect(choose).toHaveBeenCalledTimes(2)
  })
  it('does not copy a neighbouring ServerSync or follow external directory links', async () => {
    const neighbour = join(source, 'ServerSync.exe')
    await fs.writeFile(neighbour, 'not part of ttmux')
    await expect(offerFirstRunInstall(fs, opts, ui)).rejects.toThrow('独立文件夹')
    await fs.unlink(neighbour)
    await fs.symlink(temp, join(source,'resources','external'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(offerFirstRunInstall(fs, opts, ui)).rejects.toThrow()
    await expect(fs.lstat(target)).rejects.toMatchObject({code:'ENOENT'})
  })
})
