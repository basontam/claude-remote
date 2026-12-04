import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join,resolve } from 'node:path'

const revision='a225ae50aee3d7ebb59139203cb84e8a6a3ff4bf'
const src=process.env.MUTAGEN_SOURCE || mkdtempSync(join(tmpdir(),'ttmux-mutagen-src-'))
if(!process.env.MUTAGEN_SOURCE)execFileSync('git',['clone','--branch','v0.18.1','--depth','1','https://github.com/mutagen-io/mutagen.git',src],{stdio:'inherit'})
const git=(args)=>execFileSync('git',['-C',src,...args],{encoding:'utf8'}).trim()
if(git(['rev-parse','HEAD'])!==revision || git(['status','--porcelain','--untracked-files=no']))throw Error('Mutagen 源码版本或工作树与分发要求不符')
const builder=join(mkdtempSync(join(tmpdir(),'ttmux-mutagen-builder-')),'build.exe')
execFileSync('go',['build','-o',builder,'scripts/build.go'],{cwd:src,stdio:'inherit',env:{...process.env,GOFLAGS:''}})
execFileSync(builder,['--mode=slim'],{cwd:src,stdio:'inherit',env:{...process.env,GOFLAGS:'-trimpath -buildvcs=false'}})
const output=resolve('dist/mutagen')
mkdirSync(output,{recursive:true})
for(const name of ['mutagen.exe','mutagen-agents.tar.gz'])copyFileSync(join(src,'build',name),join(output,name))
copyFileSync(join(src,'LICENSE'),join(output,'LICENSE'))
