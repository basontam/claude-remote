import { execFile, spawn } from 'node:child_process'
import { access, lstat, mkdtemp, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const appName = 'Claude Remote'
const bundleId = 'com.ttmux.app'
let startupMarker = process.env.CLAUDE_REMOTE_UPDATE_ACK
let recovered = process.env.CLAUDE_REMOTE_UPDATE_RECOVERED === '1'
delete process.env.CLAUDE_REMOTE_UPDATE_ACK
delete process.env.CLAUDE_REMOTE_UPDATE_RECOVERED

// Called only when the actual workspace renderer has mounted and its first session load succeeds.
export async function completeMacUpdateStartup() {
  const marker = startupMarker
  const wasRecovered = recovered
  startupMarker = undefined
  recovered = false
  if (marker) {
    const app = dirname(dirname(dirname(await realpath(process.execPath))))
    const stage = dirname(marker)
    if (app.endsWith('.app') && dirname(stage) === dirname(app) && /^\.claude-remote-update-[\w-]+$/.test(basename(stage))
        && /^ready-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(basename(marker))) {
      const info = await lstat(stage)
      if (info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0) {
        await writeFile(marker, String(process.pid), { flag: 'wx', mode: 0o600 })
      }
    }
  }
  return wasRecovered
}

async function verifyBundle(candidate: string, installed: string, version: string) {
  const plist = join(candidate, 'Contents', 'Info.plist')
  for (const [key, expected] of Object.entries({
    CFBundleIdentifier: bundleId, CFBundleShortVersionString: version, CFBundleExecutable: appName,
  })) {
    const { stdout } = await run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist])
    if (stdout.trim() !== expected) throw Error('更新包的应用标识或版本不匹配')
  }
  const executable = join(candidate, 'Contents', 'MacOS', appName)
  const { stdout: format } = await run('/usr/bin/file', ['-b', executable])
  if (process.arch !== 'arm64' || !/Mach-O 64-bit executable arm64\b/.test(format)) {
    throw Error('更新包与本机处理器架构不匹配')
  }

  const codesign = '/usr/bin/codesign'
  const identifier = '=identifier "' + bundleId + '"'
  await run(codesign, ['--verify', '--strict', '-R', identifier, installed])
  // Preserve the current signer's designated requirement when replacing a certificate-signed app.
  const { stderr: signer } = await run(codesign, ['-d', '--verbose=4', installed])
  let requirement = identifier
  if (!/^Signature=adhoc$/m.test(signer)) {
    const { stdout, stderr } = await run(codesign, ['-d', '-r-', installed])
    const rule = /^designated => (.+)$/m.exec(stdout + '\n' + stderr)
    if (!rule) throw Error('无法确认当前安装的签名身份')
    requirement = '=' + rule[1]
  }
  await run(codesign, ['--verify', '--deep', '--strict', '-R', requirement, candidate])
}

async function copyFromImage(dmgPath: string, candidate: string) {
  const mount = await mkdtemp(join(tmpdir(), 'claude-remote-image-'))
  try {
    await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, dmgPath], { timeout: 180_000 })
    try {
      const source = join(mount, appName + '.app')
      if (!(await lstat(source)).isDirectory()) throw Error('磁盘映像缺少 Claude Remote.app')
      await run('/usr/bin/ditto', [source, candidate])
    } finally {
      try { await run('/usr/bin/hdiutil', ['detach', mount]) }
      catch { await run('/usr/bin/hdiutil', ['detach', mount, '-force']) }
    }
  } finally {
    // Never recursively remove a directory which may still be a mounted filesystem.
    await rmdir(mount)
  }
}

function startHelper(path: string, stage: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(path, [String(process.pid), stage], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let error = '', output = ''
    const timer = setTimeout(() => { child.kill(); reject(Error('更新助手启动超时')) }, 15_000)
    child.stderr.setEncoding('utf8').on('data', chunk => { error = (error + chunk).slice(-2000) })
    child.once('error', cause => { clearTimeout(timer); reject(cause) })
    child.once('close', () => { clearTimeout(timer); reject(Error(error.trim() || '更新助手提前退出')) })
    child.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk
      if (!output.includes('READY\n')) return
      clearTimeout(timer)
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
      resolve()
    })
  })
}

export async function prepareMacUpdate(
  { dmgPath, version }: { dmgPath: string; version: string },
  installedExecutable = process.execPath,
) {
  if (process.platform !== 'darwin') throw Error('此更新仅适用于 macOS')
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('无效的更新版本')
  const exe = await realpath(installedExecutable)
  const app = dirname(dirname(dirname(exe)))
  if (!app.endsWith('.app') || exe !== join(app, 'Contents', 'MacOS', appName)) {
    throw Error('请先从磁盘映像将 Claude Remote 拖入「应用程序」并从那里启动')
  }
  const helper = join(app, 'Contents', 'Resources', 'macos', 'update-helper')
  await access(helper, constants.X_OK)
  let stage: string
  try { stage = await mkdtemp(join(dirname(app), '.claude-remote-update-')) }
  catch (error) {
    if (['EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw Error('当前安装位置无法写入。请将 Claude Remote 拖到可写的「应用程序」目录并从那里启动')
    }
    throw error
  }
  const candidate = join(stage, appName + '.app')
  let handedOff = false
  const dispose = async () => { if (!handedOff) await rm(stage, { recursive: true, force: true }) }
  try {
    await copyFromImage(dmgPath, candidate)
    await verifyBundle(candidate, app, version)
    return {
      dispose,
      launch: async () => {
        if (handedOff) throw Error('更新助手已启动')
        await startHelper(helper, stage)
        handedOff = true
      },
    }
  } catch (error) {
    await dispose()
    throw error
  }
}
