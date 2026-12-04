import type { promises as fsPromises } from 'fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'path'

// The Electron caller passes original-fs so app.asar is copied as a file.
type Disk = typeof fsPromises
type Options = { exe: string; localAppData: string; userData: string }
type InstallUI = {
  choose(destination: string): Promise<'install' | 'portable' | 'dismiss'>
  copying(work: Promise<void>): void
  installed(exe: string): Promise<void>
}

async function exists(fs: Disk, path: string) {
  try { await fs.lstat(path); return true }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e }
}

function contains(parent: string, path: string) {
  const rel = relative(parent, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

// Refuse a mixed folder rather than copying a neighbouring app, project or documents.
// All accepted entries (including the complete resources/app.asar.unpacked tree) are copied.
function packageEntry(name: string, directory: boolean) {
  return directory ? /^(locales|resources|swiftshader)$/i.test(name) :
    /^(ttmux\.exe|chrome_crashpad_handler\.exe|crashpad_handler\.exe|LICENSE(?:\.electron\.txt|S\.chromium\.html)?|version|vk_swiftshader_icd\.json|icudtl\.dat|snapshot_blob\.bin|v8_context_snapshot\.bin|(?:resources|chrome_\d+_percent)\.pak|[\w.-]+\.dll)$/i.test(name)
}

async function install(fs: Disk, source: string, target: string) {
  const parent = dirname(target)
  const conflict = '安装目录已存在，未替换任何文件。本次继续使用当前副本。'
  if (await exists(fs, target)) throw Error(conflict)
  if (contains(source, parent) || contains(target, source)) throw Error('程序目录与安装目录重叠，未复制。')
  const entries = await fs.readdir(source, { withFileTypes: true })
  if (entries.some(e => !packageEntry(e.name, e.isDirectory()))) {
    throw Error('当前目录还包含其他文件。请将完整的 Claude Remote 压缩包解压到独立文件夹后再安装。')
  }
  const required = ['ttmux.exe', 'resources/app.asar', 'icudtl.dat']
  const sizes = await Promise.all(required.map(async name => {
    const stat = await fs.lstat(join(source, name))
    if (!stat.isFile() || stat.size === 0) throw Error('缺少完整的 Claude Remote 程序文件。')
    return stat.size
  }))
  await fs.mkdir(parent, { recursive: true })
  if (relative(parent, await fs.realpath(parent))) throw Error('安装目录已重定向，未复制。')
  const stage = await fs.mkdtemp(join(parent, '.ttmux-install-'))
  const stagedApp = join(stage, 'ttmux')
  try {
    await fs.cp(source, stagedApp, {
      recursive: true, force: false, errorOnExist: true,
      filter: async path => {
        const stat = await fs.lstat(path)
        if (!stat.isDirectory() && !stat.isFile()) throw Error('程序目录包含链接或特殊文件，已停止复制。')
        return true
      },
    })
    for (const [i, name] of required.entries()) {
      if ((await fs.stat(join(stagedApp, name))).size !== sizes[i]) throw Error('复制不完整，未安装。')
    }
    // Windows cannot rename a directory over an existing directory. Never remove the target.
    if (await exists(fs, target)) throw Error(conflict)
    await fs.rename(stagedApp, target)
  } finally {
    await fs.rm(stage, { recursive: true, force: true })
  }
}

export async function offerFirstRunInstall(fs: Disk, opts: Options, ui: InstallUI) {
  if (!isAbsolute(opts.localAppData) || basename(opts.exe).toLowerCase() !== 'ttmux.exe') return
  const marker = join(opts.userData, 'first-run-install-v1')
  if (await exists(fs, marker)) return
  const local = await fs.realpath(opts.localAppData)
  const target = join(local, 'Programs', 'ttmux')
  const source = await fs.realpath(dirname(opts.exe))
  if (!relative(source, target)) return
  // NSIS and Inno installations (including custom install locations) already have an installer.
  if ((await fs.readdir(source)).some(n => /^(Uninstall ttmux|unins\d+)\.exe$/i.test(n))) return

  const choice = await ui.choose(target)
  if (choice === 'dismiss') return
  const remember = async () => {
    try {
      await fs.mkdir(opts.userData, { recursive: true })
      await fs.writeFile(marker, choice + '\n', { mode: 0o600 })
    } catch {
      throw Error((choice === 'install' ? '已安装到 ' + target : '本次使用便携模式') + '，但未能保存首次运行选择。')
    }
  }
  if (choice === 'portable') { await remember(); return }
  const work = install(fs, source, target).then(remember)
  ui.copying(work)
  await work
  await ui.installed(join(target, 'ttmux.exe'))
}
