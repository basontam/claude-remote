import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const image = process.argv[2]
const arch = 'arm64'
const file = `Claude-Remote-${version}-macOS-${arch}.dmg`
if (!image || basename(image) !== file) throw Error(`需要与当前版本匹配的 ${file}`)

const hash = createHash('sha256')
let size = 0
for await (const chunk of createReadStream(image)) {
  hash.update(chunk)
  size += chunk.length
}
if (!size) throw Error('磁盘映像为空')
const manifest = { version, arch, file, sha256: hash.digest('hex'), size }
try {
  const notes = await readFile(new URL(`../macos/release-notes/${version}.md`, import.meta.url), 'utf8')
  if (notes.trim()) manifest.releaseNotes = notes.trim()
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}
const dest = join(dirname(image), 'latest-mac.json')
const tmp = `${dest}.${process.pid}.tmp`
try {
  await writeFile(tmp, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  await rename(tmp, dest)
} finally {
  await rm(tmp, { force: true })
}
