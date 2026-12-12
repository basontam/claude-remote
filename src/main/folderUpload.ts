import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { basename } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createInterface } from 'node:readline'
import { quote, sshArgs, sshExecutable } from './remoteAttach'
import type { FileOrigin } from './fileDiscovery'
import helper from '../../resources/remote/workspace-upload.py?raw'

export async function uploadFolderFiles(target: FileOrigin, root: string, files: string[], signal: AbortSignal,
  progress: (done: number, total: number) => void): Promise<string> {
  if (!files.length || files.length > 512) throw Error('每次请选择 1 至 512 个文件')
  const entries = await Promise.all(files.map(async path => {
    const info = await lstat(path)
    if (!info.isFile()) throw Error('请选择普通文件')
    return { name: basename(path), size: info.size, dev: info.dev, ino: info.ino, mtime: info.mtimeMs }
  }))
  if (new Set(entries.map(entry => entry.name)).size !== entries.length) throw Error('所选文件含有同名项')
  const total = entries.reduce((n, e) => n + e.size, 0)
  const spec = Buffer.from(JSON.stringify({ op: 'upload-files', root })).toString('base64')
  const child = spawn(sshExecutable, [
    '-o', 'PermitLocalCommand=no', '-o', 'RemoteCommand=none', '-o', 'ClearAllForwardings=yes',
    '-o', 'ForwardAgent=no', ...(target.options || []), ...sshArgs(target.host, false),
    'python3 -I -B -c ' + quote(helper) + ' ' + quote(spec)], { signal, windowsHide: true })
  let errors = '', saved = 0
  child.stderr.setEncoding('utf8').on('data', part => { errors = (errors + part).slice(-2000) })
  const reader = createInterface({ input: child.stdout })
  reader.on('line', line => {
    try {
      if (JSON.parse(line).saved === entries[saved]?.name) saved++
    } catch { /* 每个文件都必须收到匹配的远端回执。 */ }
  })
  const closed = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(Error(errors.trim().split('\n').at(-1) || '上传未完成')))
  })
  async function* chunks() {
    yield Buffer.from(JSON.stringify(entries.map(({name, size}) => ({name, size}))) + '\n')
    let done = 0, last = 0
    progress(0, total)
    for (const [index, file] of files.entries()) {
      const hash = createHash('sha256')
      let size = 0
      const entry = entries[index]
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const opened = await handle.stat()
        if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino || opened.size !== entry.size)
          throw Error('选择的文件已发生变化：' + entry.name)
        while (true) {
          signal.throwIfAborted()
          const buffer = Buffer.allocUnsafe(128 * 1024)
          const { bytesRead } = await handle.read(buffer)
          if (!bytesRead) break
          const chunk = buffer.subarray(0, bytesRead)
          size += bytesRead
          if (size > entry.size) throw Error('文件大小发生变化：' + entry.name)
          hash.update(chunk)
          yield chunk
          done += chunk.length
          if (Date.now() - last > 120 || done === total) { last = Date.now(); progress(done, total) }
        }
        if (size !== entry.size || (await handle.stat()).mtimeMs !== entry.mtime)
          throw Error('上传期间文件已发生变化：' + entry.name)
      } finally { await handle.close() }
      yield hash.digest()
    }
  }
  const [exit, stream] = await Promise.allSettled([closed, pipeline(Readable.from(chunks()), child.stdin, { signal })])
  if (exit.status === 'rejected' || stream.status === 'rejected' || saved !== files.length) {
    const reason = exit.status === 'rejected' ? exit.reason : stream.status === 'rejected' ? stream.reason : '远端回执不完整'
    throw Error((saved ? '已上传 ' + saved + ' 个文件。' : '') + String(reason))
  }
  return saved === 1 ? entries[0].name : saved + ' 个文件'
}
