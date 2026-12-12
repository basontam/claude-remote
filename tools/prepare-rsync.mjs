import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const packages = JSON.parse(readFileSync(new URL('./prepare-rsync.lock.json', import.meta.url), 'utf8'))
const repository = 'https://repo.msys2.org'
const mirror = 'https://mirror.msys2.org'
const dist = join(root, 'dist')
const output = join(dist, 'rsync')

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('请用 Windows x64 的 Node.js 准备 rsync 分发资源。')
}
const system32 = join(process.env.SystemRoot, 'System32')
const tar = join(system32, 'tar.exe')

async function download(path, expectedHash, scratch) {
  const failures = []
  for (const server of [repository, mirror]) {
    const url = server + path
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(90_000) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const content = Buffer.from(await response.arrayBuffer())
      const hash = createHash('sha256').update(content).digest('hex')
      if (hash !== expectedHash) throw new Error(`SHA256 不符，实际值为 ${hash}`)
      const archive = join(scratch, basename(path))
      writeFileSync(archive, content)
      return archive
    } catch (error) {
      failures.push(`${url}：${error.message}`)
    }
  }
  throw new Error(failures.join('\n'))
}

function extract(archive, member, destination) {
  const bytes = execFileSync(tar, ['-xOf', archive, member], {
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  })
  if (!bytes.length) throw new Error(`归档成员为空：${member}`)
  mkdirSync(dirname(destination), { recursive: true })
  writeFileSync(destination, bytes)
}

async function preparePackage(pkg, scratch, staged) {
  const binary = await download(
    `/msys/x86_64/${pkg.name}-${pkg.version}-x86_64.pkg.tar.zst`, pkg.sha256, scratch,
  )
  const licenses = join(staged, 'licenses', pkg.name)
  extract(binary, `usr/bin/${pkg.executable}`, join(staged, pkg.executable))
  for (const member of pkg.packageLicenses ?? []) {
    const target = pkg.name === 'rsync' ? join(staged, 'LICENSE') : join(licenses, basename(member))
    extract(binary, member, target)
  }

  if (pkg.upstreamArchive) {
    const source = await download(`/msys/sources/${pkg.sourceArchive}`, pkg.sourceSha256, scratch)
    const upstream = join(scratch, basename(pkg.upstreamArchive))
    extract(source, pkg.upstreamArchive, upstream)
    for (const member of pkg.sourceLicenses) extract(upstream, member, join(licenses, basename(member)))
  }
}

function sameContents(staged) {
  if (!existsSync(output)) return false
  const list = dir => readdirSync(dir, { recursive: true }).sort()
  const expected = list(staged)
  if (JSON.stringify(expected) !== JSON.stringify(list(output))) return false
  return expected.every(name => {
    const current = join(output, name)
    const stat = lstatSync(current)
    if (lstatSync(join(staged, name)).isDirectory()) return stat.isDirectory()
    return stat.isFile() && readFileSync(current).equals(readFileSync(join(staged, name)))
  })
}

mkdirSync(dist, { recursive: true })
if (!lstatSync(dist).isDirectory()) throw new Error('dist 必须是当前工作树内的目录。')
const scratch = mkdtempSync(join(dist, '.rsync-'))
const staged = join(scratch, 'ready')
const previous = join(scratch, 'previous')
try {
  const results = await Promise.allSettled(packages.map(pkg => preparePackage(pkg, scratch, staged)))
  const failures = results.filter(result => result.status === 'rejected')
  if (failures.length) throw new Error(failures.map(result => result.reason.message).join('\n'))

  copyFileSync(new URL('./prepare-rsync.runtime-licenses.txt', import.meta.url),
    join(staged, 'licenses', 'msys2-runtime', 'COPYING.LIB-and-NEWLIB.txt'))
  const rows = packages.map(pkg =>
    `| \`${pkg.executable}\` | ${pkg.name} ${pkg.version} | [包信息](https://packages.msys2.org/packages/${pkg.name}?repo=msys&variant=x86_64) | [对应源码](${repository}/msys/sources/${pkg.sourceArchive}) |`)
  writeFileSync(join(staged, 'SOURCES.md'), [
    '# rsync 与依赖的对应源码',
    '',
    '二进制取自 MSYS2 官方 MSYS x86_64 仓库。下列归档对应随包文件的确切版本，包含 MSYS2 打包脚本、补丁和上游源码。',
    '',
    '| 文件 | MSYS2 包版本 | 官方包信息 | 对应源码归档 |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    'rsync 内置 zlib 的源码随 rsync 源码归档提供。MSYS2 运行时归档中的源码标签为 `cygwin-3.6.12`。',
    'rsync 自身许可见 `LICENSE`，其他许可和版权声明位于 `licenses/`。',
    '分发时请随二进制保留本清单，并确保接收者可持续免费获取这些版本的对应源码。',
    '',
  ].join('\n'))

  if (existsSync(output) && !lstatSync(output).isDirectory()) {
    throw new Error('dist/rsync 必须是当前工作树内的目录。')
  }

  const replace = !sameContents(staged)
  if (replace && existsSync(output)) renameSync(output, previous)
  let installed = false
  let version
  try {
    if (replace) {
      renameSync(staged, output)
      installed = true
    }
    version = execFileSync(join(output, 'rsync.exe'), ['--version'], {
      cwd: root,
      env: { ...process.env, PATH: system32, LC_ALL: 'C.UTF-8' },
      encoding: 'utf8',
      windowsHide: true,
    }).split(/\r?\n/, 1)[0]
  } catch (error) {
    if (installed) renameSync(output, staged)
    if (existsSync(previous)) renameSync(previous, output)
    throw error
  }
  rmSync(previous, { recursive: true, force: true })
  console.log(`已准备 ${relative(root, output)}：${version}`)
} finally {
  // 若回滚本身失败，保留上一份产物供恢复。
  if (!existsSync(previous)) rmSync(scratch, { recursive: true, force: true })
}
