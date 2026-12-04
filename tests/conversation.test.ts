import {describe,expect,it} from 'vitest'
import {terminalReady,type RemoteBinding,type RemoteStatus} from '../src/shared/remoteWorkspace'
import {fileKind} from '../src/renderer/components/FileTypeIcon'
import {mergeEvents,resolveReference,referencePattern,type ConversationEvent} from '../src/shared/conversation'
import {localDigest} from '../src/main/deliveryVerification'
import {mkdtemp,writeFile,rm} from 'fs/promises'
import {tmpdir} from 'os'
import {join} from 'path'
import {createHash} from 'crypto'

const root='/opt/claude-code/workspace/project',cwd='/workspace/project/sources'
describe('目录与交付物类型',()=>{
 const cases:Record<string,string[]>={
  git:['.gitignore','.gitattributes'],claude:['CLAUDE.MD'],markdown:['AGENTS.md','notes.mdx'],
  word:['报告.DOCX','doc.dotm','演讲稿.pages'],sheet:['预算.XLSX','报表.xlsm','表.numbers','结果.csv'],
  slides:['演示.PPTX','报告.ppsx','会谈.key'],windows:['SETUP.EXE'],msi:['Client.msix','setup.msi'],dmg:['工作台.DMG'],
  linux:['工具.AppImage','工具.deb','工具.rpm'], mac:['安装.pkg'], android:['client.apk'], ios:['client.ipa'],
  binary:['core.wasm'],archive:['build.tar.gz','source.zip'],library:['libfoo.so.3.1','core.dll'],disk:['app.iso'],
  design:['logo.fig'],font:['font.woff2'],pdf:['report.pdf'],image:['screenshot.png'],media:['a.mp4'],
  database:['store.sqlite3'],code:['source.rs'],ts:['types.d.ts'],js:['run.mjs'],text:['结果.txt'],build:['Dockerfile'],other:['$null','README','unknown.abcxyz'],
 }
 for(const [type,names] of Object.entries(cases))for(const name of names)it(name,()=>expect(fileKind(name)).toBe(type))
 it('同名目录和特殊条目优先按种类识别',()=>{expect(fileKind('sample.xlsx','dir')).toBe('folder');expect(fileKind('setup.exe','unsupported')).toBe('unsupported')})
})
describe('远端输入按当前终端绑定解锁',()=>{
 const remote:RemoteBinding={host:'test',session:'test',identity:'6:$4:2'}
 const ok:RemoteStatus={phase:'connected',identity:remote.identity,clientToken:'abc'}
 it('当前 PTY 已经过接回校验才解锁',()=>{
   expect(terminalReady({ptyId:1,remote,remoteStatus:ok})).toBe(true)
   for(const phase of ['paused','connecting','waiting'] as const)expect(terminalReady({ptyId:1,remote,remoteStatus:{...ok,phase}})).toBe(false)
   expect(terminalReady({ptyId:null,remote,remoteStatus:ok})).toBe(false)
   expect(terminalReady({ptyId:1,remote,remoteStatus:{...ok,identity:'9:$5:4'}})).toBe(false)
   expect(terminalReady({ptyId:1,remote,remoteStatus:{phase:'connected'}})).toBe(false)
 })
 it('本地终端按本地 PTY 的就绪状态解锁',()=>{expect(terminalReady({ptyId:1})).toBe(true);expect(terminalReady({ptyId:null})).toBe(false)})
})
describe('远端引用绑定',()=>{
 it('按事件目录解析中文、有空格和行号',()=>{expect(resolveReference('报告 终稿.xlsx',cwd,root)).toEqual({path:'sources/报告 终稿.xlsx'});expect(resolveReference('../src/test.ts:7:2',cwd,root)).toEqual({path:'src/test.ts',line:7})})
 it('识别容器和宿主机路径',()=>{for(const base of ['/workspace/project',root])expect(resolveReference(base+'/文件.md',cwd,root)).toEqual({path:'文件.md'})})
 it('拒绝本地路径、跨项目、网络地址和越界',()=>{for(const path of ['../../sys/file','file:///etc/shadow','C:\\Windows\\file.txt','//host/doc','https://example.com/a.pdf','/workspace/projectX/name','/workspace/project/../else','\\\\pc\\file'])expect(resolveReference(path,cwd,root)).toBeNull()})
 it('识别报错文件和目录',()=>{expect([...('trace src/main.ts:3 、 output/').matchAll(referencePattern())].map(m=>m[0])).toEqual(['src/main.ts:3','output/'])})
 it('重放记录去重，历史轮换重新加载',()=>{const ev={id:'one',kind:'assistant',text:'hi',cwd,time:''} as ConversationEvent;const p={identity:'i',offset:80,reset:false,more:false,events:[ev]};expect(mergeEvents([ev],p)).toEqual([ev]);expect(mergeEvents([ev],{...p,reset:true,events:[]})).toEqual([])})
})
it('文件字节校验、仅远端与非法本地映射',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'ttmux-digest-'));const signal=new AbortController().signal
 try{await writeFile(join(dir,'ok.txt'),'sample\n')
   expect(await localDigest(dir,'ok.txt',signal)).toBe(createHash('sha256').update('sample\n').digest('hex'))
   await writeFile(join(dir,'ok.txt'),Buffer.from('a'.repeat(65535)+'\r\nend\r','latin1'))
   expect(await localDigest(dir,'ok.txt',signal,true)).toBe(createHash('sha256').update('a'.repeat(65535)+'\nend\r').digest('hex'))
   expect(await localDigest(dir,'missing.txt',signal)).toBeNull()
   for(const name of ['../outside','a:b','CON','x.','foo\\bar'])await expect(localDigest(dir,name,signal)).rejects.toThrow()
 }finally{await rm(dir,{recursive:true,force:true})}
})
