import { createHash } from 'crypto'
import { lstat, open, realpath } from 'fs/promises'
import { isAbsolute, join, relative, sep } from 'path'

export async function localDigest(root:string,rel:string,signal:AbortSignal,textMode=false){
  if(typeof root!=='string'||!isAbsolute(root)||!rel||rel.split('/').some(p=>!p||p==='.'||p==='..'||/[\\:*?"<>|\x00-\x1f]/.test(p)||/[. ]$/.test(p)||/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p)))throw Error('该路径不能安全地映射到本地同步目录')
  const base=await realpath(root)
  let path=base
  try{
    for(const part of rel.split('/')){
      path=join(path,part)
      if((await lstat(path)).isSymbolicLink())throw Error('本地路径经过符号链接，无法校验')
    }
    const resolved=relative(base,await realpath(path))
    if(isAbsolute(resolved)||resolved==='..'||resolved.startsWith('..'+sep))throw Error('超出同步目录')
    const file=await open(path,'r')
    try{
      const stat=await file.stat({bigint:true})
      if(!stat.isFile())throw Error('本地对应路径不是普通文件')
      const hash=createHash('sha256')
      let cr=''
      for await(const chunk of file.createReadStream({autoClose:false,signal})){
        if(!textMode){hash.update(chunk);continue}
        const text=cr+chunk.toString('latin1')
        cr=text.endsWith('\r')?'\r':''
        hash.update((cr?text.slice(0,-1):text).replaceAll('\r\n','\n'),'latin1')
      }
      if(cr)hash.update(cr)
      const end=await lstat(path,{bigint:true})
      if(end.ino!==stat.ino||end.dev!==stat.dev||end.mtimeNs!==stat.mtimeNs||end.ctimeNs!==stat.ctimeNs)throw Error('本地文件在校验期间发生变化')
      return hash.digest('hex')
    }finally{await file.close()}
  }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error}
}
