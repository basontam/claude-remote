import type {Reference} from '../../shared/conversation'
import {managedSiblingProjectRoot,resolveReference,resolveSiblingReference} from '../../shared/conversation'
import {unified} from 'unified'
import remarkParse from 'remark-parse'
import gfm from 'remark-gfm'
import type {Nodes} from 'mdast'
import {implicitValue,isCommandWithArgs} from '../utils/implicitPath'
let copied: {host:string;path:string}|undefined
export async function copyRemoteReference(host:string,path:string){
  await window.ttmux.copyText(path)
  copied={host,path}
}
export function copiedRemoteReference(text:string){return copied?.path===text?copied:undefined}

function mountRelative(raw:string,root:string){
  return /^(?:\.\/)?claude\/[^/]+(?:\/|$)/.test(raw) &&
    /^\/(?:opt\/claude-code\/)?workspace(?:\/claude(?:\/|$)|\/?$)/.test(root)
}

export function mentionedProjectFromMountPath(root:string,relPath:string):{root:string;path:string}|null{
  const normRoot=root.replace(/^\/workspace(?=\/|$)/,'/opt/claude-code/workspace').replace(/\/+$/,'')
  const parts=relPath.split('/').filter(Boolean)
  if(normRoot==='/opt/claude-code/workspace' && parts[0]==='claude' && parts.length>=3){
    return {root:`/opt/claude-code/workspace/claude/${parts[1]}`,path:parts.slice(2).join('/')}
  }
  if(normRoot==='/opt/claude-code/workspace/claude' && parts.length>=2){
    return {root:`/opt/claude-code/workspace/claude/${parts[0]}`,path:parts.slice(1).join('/')}
  }
  return null
}

// 当绑定暂时只提供挂载总目录时，搜索范围由精确引用中的项目段决定。
export function projectQueryPath(root:string,path:string,name:string){
  const mount=root.replace(/^\/workspace(?=\/|$)/,'/opt/claude-code/workspace').replace(/\/+$/,'')
  const parts=path.split('/')
  if(mount==='/opt/claude-code/workspace' && parts[0]==='claude' && parts.length>=3)
    return ['claude',parts[1],name].join('/')
  if(mount==='/opt/claude-code/workspace/claude' && parts.length>=2)return [parts[0],name].join('/')
  return name
}

export function referenceKey(ref:Pick<Reference,'root'|'path'>){
  return ref.root?ref.root+'\0'+ref.path:ref.path
}

export function extractBashWorkspaceRefs(command:string,cwd:string,root:string):Reference[] {
  if(!command || !root)return []
  const refs:Reference[]=[]
  const seen=new Set<string>()
  const re=/(?:\/opt\/claude-code)?\/workspace\/claude\/(?!\.)[^/\s"'`;&|<>()]+(?:\/[^\s"'`;&|<>()]+)*/g
  for(const m of command.matchAll(re)){
    const raw=m[0].replace(/[.,;:!?)]+$/,'')
    const ref=deliveryReference(raw,cwd,root)
    if(ref){
      const k=(ref.root||'')+'\0'+ref.path
      if(!seen.has(k)){seen.add(k);refs.push(ref)}
      continue
    }
    const proj=managedSiblingProjectRoot(raw)
    if(proj){
      const k=proj+'\0'
      if(!seen.has(k)){seen.add(k);refs.push({root:proj,path:''})}
    }
  }
  return refs
}

export function deliveryReference(raw:string,cwd:string,root:string):Reference|null {
  if (!root || !raw || /^(?:[a-z][\w+.-]*:|\/\/|~)/i.test(raw)) return null
  const clean=(path:string)=>path.replace(/\/{2,}/g,'/').replace(/(?:\/\.)+(?=\/|$)/g,'')
  if (raw.startsWith('/')) return resolveReference(clean(raw),cwd,root) ?? resolveSiblingReference(clean(raw),root)
  if (mountRelative(raw,root)) return resolveReference(clean('/workspace/'+raw.replace(/^\.\//,'')),cwd,root) ?? resolveSiblingReference(clean(raw),root)
  const base=cwd || root
  if (!base.startsWith('/') || base.startsWith('//') || base.split('/').includes('..')) return null
  return resolveReference(clean(base+'/'+raw),cwd,root)
}

export interface DeliveryChoice { root?:string; path:string }
export interface DeliveryReference extends Reference {
  alternatives?:string[]
  siblingCandidates?:DeliveryChoice[]
  spelling?:string
}

// 回复有时从某个工作目录名开始写路径。仅列举消息 cwd 的同名祖先，以及项目根这一明确基准。
function overlappingPaths(raw:string,cwd:string,root:string,exact:string):string[] {
  if(raw.startsWith('/') || mountRelative(raw,root) || !raw.includes('/') || raw.split('/').includes('..'))return []
  const from=deliveryReference('.',cwd,root),local=deliveryReference(raw,root,root)
  if(!from||!local?.path)return []
  const first=local.path.split('/')[0],parts=from.path.split('/').filter(Boolean)
  const candidates=new Set<string>()
  if(first===root.split('/').filter(Boolean).at(-1))candidates.add(local.path.split('/').slice(1).join('/'))
  parts.forEach((part,i)=>{
    if(part===first)candidates.add([...parts.slice(0,i),local.path].join('/'))
  })
  if(candidates.size)candidates.add(local.path)
  candidates.delete(exact)
  return [...candidates]
}

export function missingDelivery(error:unknown){
  const message=String(error),errno=/\[Errno (\d+)\]/i.exec(message)
  return message.endsWith('TTMUX_PATH_MISSING') || (!message.includes('远端路径检查失败：') && (errno?errno[1]==='2':/no such file or directory|\benoent\b/i.test(message)))
}

class AmbiguousDelivery extends Error {
  constructor(readonly paths:string[], readonly choiceItems?:DeliveryChoice[]){super('项目内有多个匹配路径，请使用完整项目路径')}
}

export type ProjectMatches = {matches:string[];complete:boolean}

function formatChoiceLabel(choice:DeliveryChoice){
  if(!choice.root)return choice.path
  const project=choice.root.split('/').filter(Boolean).pop()||''
  return [project,choice.path].filter(Boolean).join('/')
}

// 精确引用缺失后才查询文件名。查询不完整时不能认定唯一或不存在。
export async function findDelivery<T>(reference:DeliveryReference,inspect:(path:string,root?:string)=>Promise<T>,
  find?:(name:string,root?:string)=>Promise<ProjectMatches>):Promise<{root?:string;path:string;info:T}|{choices:string[];choiceItems?:DeliveryChoice[];complete:boolean}>{
  const callInspect=(path:string,root?:string)=>root?inspect(path,root):inspect(path)
  const callFind=(name:string,root?:string)=>root?find!(name,root):find!(name)
  try{return await locateDelivery(reference,inspect)}catch(error){
    if(error instanceof AmbiguousDelivery)return {choices:error.paths,...(error.choiceItems?{choiceItems:error.choiceItems}:{}),complete:true}
    if(!find)throw error
    if(!reference.path || !String(error).endsWith('TTMUX_PATH_MISSING'))throw error
    const name=reference.path.split('/').at(-1)!
    let result:ProjectMatches={matches:[],complete:true}
    try{
      result=await callFind(name,reference.root)
    }catch(findError){
      if(reference.root || !reference.siblingCandidates?.length)throw findError
    }
    if(!result.complete && !result.matches.length)throw Error('项目查询未完成，请使用完整路径')
    if(!result.complete || result.matches.length>1){
      const choiceItems=reference.root?result.matches.map(p=>({root:reference.root,path:p})):undefined
      const choices=choiceItems?choiceItems.map(formatChoiceLabel):result.matches
      return {choices,...(choiceItems?{choiceItems}:{}),complete:result.complete}
    }
    if(result.matches.length===1){
      const path=result.matches[0]
      const info=await callInspect(path,reference.root)
      return {...(reference.root?{root:reference.root}:{}),path,info}
    }
    // 当前项目未命中时，如同一条消息明确提及了兄弟受管项目，仅在对应兄弟项目内补充按文件名查询。
    if(!reference.root && reference.siblingCandidates?.length){
      const siblingRoots=[...new Set(reference.siblingCandidates.map(item=>item.root).filter((item):item is string=>!!item))]
      const matches:DeliveryChoice[]=[]
      let allComplete=true
      for(const siblingRoot of siblingRoots){
        try{
          const sibResult=await callFind(name,siblingRoot)
          if(!sibResult.complete)allComplete=false
          for(const match of sibResult.matches)matches.push({root:siblingRoot,path:match})
        }catch{
          // 跳过不可访问的候选兄弟项目，继续检查其余候选
        }
      }
      if(!allComplete && !matches.length)throw Error('项目查询未完成，请使用完整路径')
      if(!allComplete || matches.length>1)
        return {choices:matches.map(formatChoiceLabel),choiceItems:matches,complete:allComplete}
      if(matches.length===1){
        const hit=matches[0]
        return {root:hit.root,path:hit.path,info:await callInspect(hit.path,hit.root)}
      }
    }
    throw error
  }
}

export async function locateDelivery<T>(reference:DeliveryReference,inspect:(path:string,root?:string)=>Promise<T>){
  const callInspect=(path:string,root?:string)=>root?inspect(path,root):inspect(path)
  const exact=reference.path
  try{
    const info=await callInspect(exact,reference.root)
    return {...(reference.root?{root:reference.root}:{}),path:exact,info}
  }catch(error){
    if(!missingDelivery(error))throw error
    if(reference.alternatives?.length){
      const found:{path:string;info:T}[]=[]
      for(const path of reference.alternatives){
        let info:T
        try{info=await callInspect(path,reference.root)}catch(e){if(missingDelivery(e))continue;throw e}
        found.push({path,info})
      }
      if(found.length===1)return {...(reference.root?{root:reference.root}:{}),path:found[0].path,info:found[0].info}
      if(found.length>1){
        const choiceItems=reference.root?found.map(item=>({root:reference.root,path:item.path})):undefined
        throw new AmbiguousDelivery(choiceItems?choiceItems.map(formatChoiceLabel):found.map(item=>item.path),choiceItems)
      }
    }
    if(!reference.root && reference.siblingCandidates?.length){
      const found:{root:string;path:string;info:T}[]=[]
      for(const candidate of reference.siblingCandidates){
        if(!candidate.root)continue
        let info:T
        try{info=await callInspect(candidate.path,candidate.root)}catch(e){if(missingDelivery(e))continue;throw e}
        found.push({root:candidate.root,path:candidate.path,info})
      }
      if(found.length===1)return {root:found[0].root,path:found[0].path,info:found[0].info}
      if(found.length>1){
        const choiceItems=found.map(item=>({root:item.root,path:item.path}))
        throw new AmbiguousDelivery(choiceItems.map(formatChoiceLabel),choiceItems)
      }
    }
    throw error
  }
}

const parser=unified().use(remarkParse).use(gfm)
const pathToken=/(?<![\p{L}\p{N}_./\\:@%&~-])(?:\/{1,2}|\.{1,2}\/)?[\p{L}\p{N}_.@&+-]+(?:\/[\p{L}\p{N}_.@&+-]+)*\/?(?:(?::|#L)[1-9]\d*(?::\d+)?)?/gu
const looksLikePath=(value:string)=>value.includes('/') || /\.[\w]+(?:(?::|#L)\d+(?::\d+)?)?$/.test(value)
const WORKSPACE_EMBED_RE=/(?:\/opt\/claude-code)?\/workspace(?=\/|$)/
const CJK_PROSE_PREFIX_RE=/^([\p{Script=Han}]+[为到见看在把将给用从于的和与及了是即])([A-Za-z0-9][A-Za-z0-9_.@+-]*(?:\/[\p{L}\p{N}_.@&+-]+)*\/?(?:(?::|#L)[1-9]\d*(?::\d+)?)?)$/u

function trimEmbeddedProsePrefix(raw:string,turnToolNames?:Set<string>):{offset:number;raw:string}{
  // 1. 中文紧跟容器绝对路径（如「存为/workspace/claude/.../a.md」）时剥离前缀正文。
  if(!raw.startsWith('/')){
    const wsMatch=WORKSPACE_EMBED_RE.exec(raw)
    if(wsMatch && wsMatch.index>0){
      return {offset:wsMatch.index,raw:raw.slice(wsMatch.index)}
    }
  }
  // 2. 若整段以中文正文连接 ASCII 路径/文件名，且命中常见介词/动词尾字或同轮工具文件名，则剥离中文正文。
  if(!raw.startsWith('/')){
    if(turnToolNames?.size){
      const m=/^([\p{Script=Han}]+)([A-Za-z0-9_][\w.-]*\.[A-Za-z0-9]+(?:(?::|#L)[1-9]\d*(?::\d+)?)?)$/u.exec(raw)
      if(m){
        const cleanBase=m[2].replace(/(?::|#L)\d+(?::\d+)?$/,'')
        if(turnToolNames.has(cleanBase))return {offset:m[1].length,raw:m[2]}
      }
    }
    const pm=CJK_PROSE_PREFIX_RE.exec(raw)
    if(pm && looksLikePath(pm[2])){
      return {offset:pm[1].length,raw:pm[2]}
    }
  }
  return {offset:0,raw}
}

// 只处理 Markdown 的文字、行内代码和链接，保留围栏代码、转义和原始显示文本。
export function deliveryMessage(value:string,cwd:string,root:string,turnToolRefs?:Reference[]) {
  const turnToolNames=new Set<string>()
  if(turnToolRefs?.length){
    for(const tr of turnToolRefs){
      const base=tr.path.split('/').filter(Boolean).pop()
      if(base)turnToolNames.add(base)
    }
  }
  const refs=new Map<string,DeliveryReference>()
  const base=deliveryReference('.',cwd,root)
  const renderCwd=[root.replace(/\/+$/,''),base?.path].filter(Boolean).join('/')
  if(!root)return {markdown:value,refs:[],cwd:renderCwd}
  const edits:{start:number;end:number;text:string}[]=[]
  const siblingMentions:{root:string;dir?:string}[]=[]
  const seenMentions=new Set<string>()
  const relativeRaws=new Map<string,string[]>()
  const relativeDirs:string[]=[]
  const seenRelDirs=new Set<string>()
  const recordSibling=(sibRoot:string,sibPath:string)=>{
    if(!seenMentions.has(sibRoot)){seenMentions.add(sibRoot);siblingMentions.push({root:sibRoot})}
    const slash=sibPath.lastIndexOf('/')
    if(slash>0){
      const dir=sibPath.slice(0,slash)
      const dirKey=sibRoot+'\0'+dir
      if(!seenMentions.has(dirKey)){seenMentions.add(dirKey);siblingMentions.push({root:sibRoot,dir})}
    }
  }
  const add=(raw:string)=>{
    const ref=deliveryReference(raw,cwd,root)
    if(ref){
      const key=referenceKey(ref)
      if(ref.root){
        recordSibling(ref.root,ref.path)
        const prior=refs.get(key)
        refs.set(key,{...ref,spelling:prior?.spelling||raw})
      }else{
        const mountProj=mentionedProjectFromMountPath(root,ref.path)
        if(mountProj)recordSibling(mountProj.root,mountProj.path)
        let alternatives=overlappingPaths(raw,cwd,root,ref.path)
        const prior=refs.get(key)
        // 同一条消息也可能显式引用精确绝对路径，保留各写法都允许的候选。
        if(prior)alternatives=alternatives.filter(p=>prior.alternatives?.includes(p))
        if(!raw.startsWith('/')&&!mountRelative(raw,root)){
          const list=relativeRaws.get(key)??[]
          if(!list.includes(raw))list.push(raw)
          relativeRaws.set(key,list)
          if(raw.endsWith('/')){
            const cleanedDir=raw.replace(/^\.\//,'').replace(/\/+$/,'')
            if(cleanedDir && !cleanedDir.split('/').includes('..') && !seenRelDirs.has(cleanedDir)){
              seenRelDirs.add(cleanedDir)
              relativeDirs.push(cleanedDir)
            }
          }
        }
        const spelling=mountRelative(raw,root)?raw:prior?.spelling
        refs.set(key,alternatives.length?{...ref,alternatives,spelling:spelling||raw}:spelling?{...ref,spelling}:ref)
      }
    }
    return ref
  }
  const encodeSeg=(s:string)=>encodeURIComponent(s).replace(/[()']/g,c=>'%'+c.charCodeAt(0).toString(16))
  // Markdown 先对中文和空格作 URL 编码。同项目使用相对链接，跨项目使用容器绝对路径，让含中文的目录也能通过 URL 检查。
  function link(ref:Reference|null){
    if(!ref)return ''
    if(ref.root){
      const project=ref.root.split('/').filter(Boolean).pop()!
      const rel=ref.path?ref.path.split('/').filter(Boolean).map(encodeSeg).join('/'):''
      return '/workspace/claude/'+encodeSeg(project)+(rel?'/'+rel:'')+(ref.line?'#L'+ref.line:'')
    }
    const from=(base?.path||'').split('/').filter(Boolean),to=ref.path.split('/').filter(Boolean)
    let common=0
    while(common<from.length&&common<to.length&&from[common]===to[common])common++
    const relative=[...from.slice(common).map(()=>'..'),...to.slice(common)]
    return './'+relative.map(encodeSeg).join('/')+(ref.line?'#L'+ref.line:'')
  }
  const label=(text:string)=>text.replace(/[\\[\]_*`]/g,'\\$&')
  function visit(node:Nodes) {
    const start=node.position?.start.offset,end=node.position?.end.offset
    if(start==null || end==null)return
    if(node.type==='link'||node.type==='image'||node.type==='definition'){
      let url=node.url
      try{url=decodeURIComponent(url)}catch{return}
      if(!url||/^(?:[a-z][\w+.-]*:|#)/i.test(url))return
      const ref=add(url)
      if(!ref)return
      if(node.type==='definition'){
        const source=value.slice(start,end),split=source.indexOf(']:')
        if(split!==-1)edits.push({start:start+split+2,end,text:' <'+link(ref)+'>'})
      }else{
        // 保留原链接中的文字和强调，避免代码形式的标签再次生成嵌套按钮。
        const content=node.type==='image'?label(node.alt||url):node.children.map(child=>
          child.type==='inlineCode'?label(child.value):value.slice(child.position!.start.offset,child.position!.end.offset)).join('')
        edits.push({start,end,text:'['+content+']('+link(ref)+')'})
      }
      return
    }
    if(node.type==='inlineCode'){
      if(!looksLikePath(node.value)||implicitValue(node.value)||isCommandWithArgs(node.value))return
      const ref=add(node.value),existing=resolveReference(node.value,renderCwd,root)??resolveSiblingReference(node.value,root)
      if(ref?.root!==existing?.root || ref?.path!==existing?.path || ref?.line!==existing?.line)
        edits.push({start,end,text:'['+label(node.value)+']('+link(ref)+')'})
      return
    }
    if(node.type==='text'){
      const source=value.slice(start,end)
      // 裸写的含空格交付文件名（如带引号的报告/脚本/图片/网页）在引号标明边界或整段为文件名时自动链接。
      const spaced=/^(?:[./\p{L}\p{N}_@&+-]+ )+[./\p{L}\p{N}_@&+ -]+\.(?:html?|md|markdown|pdf|docx?|xlsx?|pptx?|csv|tsv|png|jpe?g|webp|svg|py|tsx?|jsx?|json|txt)$/iu
      const spans=[...source.matchAll(/["'“‘]([^"'“”‘’\r\n]+)["'”’]/gu)]
        .filter(m=>spaced.test(m[1])).map(m=>({start:m.index!+1,raw:m[1]}))
      if(spaced.test(source.trim()))spans.push({start:source.indexOf(source.trim()),raw:source.trim()})
      const localEdits=spans.map(({start:offset,raw})=>({start:start+offset,end:start+offset+raw.length,text:'['+label(raw)+']('+link(add(raw))+')'}))
      for(const match of source.matchAll(pathToken)){
        if(spans.some(span=>match.index!>=span.start && match.index!<span.start+span.raw.length))continue
        const stripped=match[0].replace(/\.+$/,'')
        const trimmed=trimEmbeddedProsePrefix(stripped,turnToolNames)
        const raw=trimmed.raw
        const tokenStart=match.index!+trimmed.offset
        if(!looksLikePath(raw))continue
        const suffix=source[tokenStart+raw.length],percent=suffix==='%'||suffix==='％'
        if(implicitValue(percent?raw+'%':raw))continue
        const ref=add(raw)
        if(!ref)continue
        localEdits.push({start:start+tokenStart,end:start+tokenStart+raw.length,text:'['+raw+']('+link(ref)+')'})
      }
      edits.push(...localEdits.sort((a,b)=>a.start-b.start))
    }else if('children' in node)node.children.forEach(visit)
  }
  visit(parser.parse(value))
  // 若当前会话根是受管项目的深层子目录（如 .../RH_demo/web），将所属项目根（.../RH_demo）加入候选，
  // 便于引用构建到上级项目目录的产物（如 `黎曼猜想互动_v2.html`）。
  const normRoot=root.replace(/^\/workspace(?=\/|$)/,'/opt/claude-code/workspace').replace(/\/+$/,'')
  const enclosingProject=managedSiblingProjectRoot(root)
  if(enclosingProject && enclosingProject!==normRoot){
    recordSibling(enclosingProject,'')
  }
  // 将同轮次工具已真实读写或执行命令涉及的路径补充为候选目录/精确文件，确保回复中只写裸文件名（如 mc_stoploss.py）时也能直达。
  if(turnToolRefs?.length){
    for(const toolRef of turnToolRefs){
      if(toolRef.root){
        recordSibling(toolRef.root,toolRef.path)
        continue
      }
      if(!toolRef.path)continue
      const mountProj=mentionedProjectFromMountPath(root,toolRef.path)
      if(mountProj)recordSibling(mountProj.root,mountProj.path)
      const slash=toolRef.path.lastIndexOf('/')
      if(slash>0){
        const dir=toolRef.path.slice(0,slash)
        if(dir && !dir.split('/').includes('..') && !seenRelDirs.has(dir)){
          seenRelDirs.add(dir)
          relativeDirs.push(dir)
        }
      }
    }
  }
  if(siblingMentions.length || relativeDirs.length || turnToolRefs?.length){
    for(const [key,raws] of relativeRaws){
      const item=refs.get(key)
      if(!item||item.root||mentionedProjectFromMountPath(root,item.path))continue
      const extraAlts=[...(item.alternatives??[])]
      const siblingCandidates:DeliveryChoice[]=[]
      const seen=new Set<string>()
      const pushSibling=(sibRoot:string,path:string)=>{
        const ck=sibRoot+'\0'+path
        if(seen.has(ck))return
        seen.add(ck)
        siblingCandidates.push({root:sibRoot,path})
      }
      for(const raw of raws){
        const isBareFile=!raw.includes('/') && !raw.endsWith('/')
        const cleanRaw=raw.replace(/^\.\//,'').replace(/\/+$/,'').replace(/(?::|#L)\d+(?::\d+)?$/,'')
        // 若同轮次工具已直接读写过同名文件，优先关联其精确路径。
        if(turnToolRefs?.length){
          for(const toolRef of turnToolRefs){
            if(!toolRef.path)continue
            const matched=isBareFile
              ? toolRef.path.split('/').at(-1)===cleanRaw
              : toolRef.path===cleanRaw || toolRef.path.endsWith('/'+cleanRaw)
            if(!matched)continue
            if(toolRef.root){
              pushSibling(toolRef.root,toolRef.path)
            }else if(toolRef.path!==item.path && !extraAlts.includes(toolRef.path)){
              extraAlts.push(toolRef.path)
            }
          }
        }
        // 同条消息中明确提到了相对子目录（如 `02_工作底稿/测算/`）时，将裸文件名优先拼入该子目录候选。
        if(isBareFile && relativeDirs.length){
          for(const relDir of relativeDirs){
            const joined=`${relDir}/${raw}`
            const localCand=deliveryReference(joined,cwd,root)
            if(localCand && !localCand.root && localCand.path && localCand.path!==item.path && !extraAlts.includes(localCand.path)){
              extraAlts.push(localCand.path)
            }
            for(const mention of siblingMentions){
              if(mention.dir)continue
              const sibCand=resolveReference(joined,mention.root,mention.root)
              if(sibCand?.path)pushSibling(mention.root,sibCand.path)
            }
          }
        }
        for(const mention of siblingMentions){
          const baseDir=mention.dir?mention.root+'/'+mention.dir:mention.root
          const candidate=resolveReference(raw,baseDir,mention.root)
          if(candidate?.path)pushSibling(mention.root,candidate.path)
        }
      }
      if(extraAlts.length || siblingCandidates.length){
        refs.set(key,{
          ...item,
          ...(extraAlts.length?{alternatives:extraAlts}:{}),
          ...(siblingCandidates.length?{siblingCandidates}:{}),
        })
      }
    }
  }
  const chunks:string[]=[]
  let offset=0
  for(const {start,end,text} of edits){
    chunks.push(value.slice(offset,start),text)
    offset=end
  }
  chunks.push(value.slice(offset))
  return {markdown:chunks.join(''),refs:[...refs.values()],cwd:renderCwd}
}
