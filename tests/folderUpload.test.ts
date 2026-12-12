import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'

const spawn = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ spawn }))
vi.mock('../src/main/remoteAttach', () => ({
  quote: (text: string) => text,
  sshArgs: () => [],
  sshExecutable: 'fixture',
}))
import { uploadFolderFiles } from '../src/main/folderUpload'

it('按选择顺序发送二进制文件、空文件和 SHA-256，并要求逐项回执', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ttmux-folder-upload-'))
  try {
    const payload = Buffer.from([0, 254, 13, 10])
    const files = [join(directory, '预算.bin'), join(directory, '空.txt')]
    await Promise.all([writeFile(files[0], payload), writeFile(files[1], '')])
    const target = {key: 'fixture', host: 'fixture', root: '/project', session: 'fixture'}
    const progress = vi.fn()
    const packets: Buffer[] = []
    function stub(acknowledgements: string[]) {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      })
      const chunks: Buffer[] = []
      child.stdin.on('data', data => chunks.push(data))
      child.stdin.on('end', () => {
        packets.push(Buffer.concat(chunks))
        child.stdout.end(acknowledgements.map(saved => JSON.stringify({saved}) + '\n').join(''))
        child.stdout.once('end', () => child.emit('close', 0))
      })
      spawn.mockReturnValueOnce(child)
    }
    const upload = () => uploadFolderFiles(target, '/project/current', files, new AbortController().signal, progress)
    stub(['预算.bin', '空.txt'])
    await expect(upload()).resolves.toBe('2 个文件')
    const command = spawn.mock.calls[0][1].at(-1) as string
    expect(JSON.parse(Buffer.from(command.split(' ').at(-1)!, 'base64').toString())).toEqual({
      op: 'upload-files', root: '/project/current',
    })
    const endOfHeader = packets[0].indexOf(10)
    expect(JSON.parse(packets[0].subarray(0, endOfHeader).toString())).toEqual([
      {name: '预算.bin', size: payload.length}, {name: '空.txt', size: 0},
    ])
    expect(packets[0].subarray(endOfHeader + 1)).toEqual(Buffer.concat([
      payload, createHash('sha256').update(payload).digest(), createHash('sha256').digest(),
    ]))
    expect(progress).toHaveBeenLastCalledWith(payload.length, payload.length)

    stub(['预算.bin'])
    await expect(upload()).rejects.toThrow('已上传 1 个文件。远端回执不完整')
    await mkdir(join(directory, 'duplicate'))
    const duplicate = join(directory, 'duplicate', '预算.bin')
    await writeFile(duplicate, '')
    await expect(uploadFolderFiles(target, target.root, [files[0], duplicate], new AbortController().signal, progress))
      .rejects.toThrow('同名')
    expect(spawn).toHaveBeenCalledTimes(2)
  } finally {
    await rm(directory, {recursive: true, force: true})
  }
})
