import {it, expect, vi} from 'vitest'
import {mkdtemp, mkdir, symlink, truncate, writeFile, realpath, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
vi.mock('electron', () => ({app:{}, BrowserWindow:{}, dialog:{}, shell:{}, ipcMain:{}}))
vi.mock('../src/main/workbench', () => ({textHashPolicy:vi.fn()}))
import {readRemoteHtmlResource} from '../src/main/remoteFiles'
import {closeAllFileWorkers} from '../src/main/remoteFileWorker'

it.skipIf(process.platform === 'win32')('reads static assets using only the isolated bundled helper, validating size and path',async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(),'html-helper-'))), root=join(dir,'root'), bin=join(dir,'bin'), lifetime=new AbortController()
  const client={target:{host:'test.invalid',key:'html-fixture',root},lifetime}
  try {
    await mkdir(root);await mkdir(bin)
    await writeFile(join(bin,'ssh'),'#!/bin/sh\nfor arg do last=$arg; done\ncase "$last" in "python3 -I -B -c "*) exec /bin/sh -c "$last";; *) exit 1;; esac\n',{mode:0o700})
    vi.stubEnv('PATH',bin+':'+process.env.PATH)
    await mkdir(join(root,'交付'));await writeFile(join(root,'交付','图 表.html'),'<p>好</p>')
    const image=Buffer.alloc(320*1024,255);await writeFile(join(root,'交付','large.png'),image)
    const read=(p:string)=>readRemoteHtmlResource(client,p,lifetime.signal)
    expect((await read('交付/图 表.html')).toString()).toBe('<p>好</p>')
    expect((await read('交付/large.png')).equals(image)).toBe(true)
    await symlink(join(dir,'bin'),join(root,'交付','outside'))
    await expect(read('交付/outside/ssh')).rejects.toThrow()
    await expect(read('../bin/ssh')).rejects.toThrow()
    await truncate(join(root,'交付','large.png'),8*1024*1024+1)
    await expect(read('交付/large.png')).rejects.toThrow('8 MiB')
    lifetime.abort();await expect(read('交付/图 表.html')).rejects.toThrow()
  } finally {lifetime.abort();closeAllFileWorkers();vi.unstubAllEnvs();await rm(dir,{recursive:true,force:true})}
})
