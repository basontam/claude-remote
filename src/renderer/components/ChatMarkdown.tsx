import React,{useMemo,useState} from 'react'
import Markdown,{type Components} from 'react-markdown'
import gfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import 'katex/contrib/mhchem'
import './RichMarkdown.css'
import {referencePattern,resolveReference,resolveSiblingReference,type Reference} from '../../shared/conversation'
import {implicitValue,isCommandWithArgs} from '../utils/implicitPath'
import {highlightCode} from '../utils/codeHighlight'
import {preprocessMathMarkdown} from '../utils/mathMarkdown'
import {CalloutCard,extractCalloutFromBlockquote} from '../utils/markdownCallouts'
import {splitDisclosureBlocks} from '../utils/markdownDisclosure'
import {parseDelimitedTable,tryParseStructuredJson} from '../utils/csvRender'
import {parseBoxDiagram,remarkBoxDiagrams} from '../utils/boxDiagram'
import BoxDiagram from './BoxDiagram'
import FileTypeIcon from './FileTypeIcon'
import {BrowserActions} from './BrowserActions'
import MermaidBlock from './MermaidBlock'
import DiffBlock from './DiffBlock'
import CsvTableBlock from './CsvTableBlock'
import JsonTreeBlock from './JsonTreeBlock'
import InlineChatImage,{isPreviewableImagePath,loadLocalCachedImageUrl,loadRemotePreviewImageUrl} from './InlineChatImage'

export interface LinkContext {
  cwd:string
  root:string
  open:(ref:Reference)=>void
  canLink?:(ref:Reference)=>boolean
  linkVersion?:number
  ptyId?:number
  directoryKey?:string
  connected?:boolean
}

export function CopyText({value,label='复制',iconOnly=false}:{value:string;label?:string;iconOnly?:boolean}){
  const [status,setStatus]=useState('')
  const copied=status==='已复制'
  const tip=status||label
  return <button type="button" className={iconOnly?'chat-copy chat-copy-icon':'chat-copy'} title={tip} aria-label={tip} data-copied={copied?'true':undefined} onClick={async()=>{
    try{
      await window.ttmux.copyText(value)
      setStatus('已复制')
      setTimeout(()=>setStatus(''),1600)
    }catch{setStatus('复制失败')}
  }}>
    {copied
      ?<svg width="14" height="14" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4.5 10.5 8.2 14.2 15.8 6.5"/></svg>
      :<svg width="14" height="14" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M6 5V2h11v12h-3"/><rect x="3" y="6" width="10" height="12" rx="1.4"/></svg>}
    {!iconOnly && tip}
  </button>
}

const WEB_URL_RE = /^https?:\/\/\S+$/i
const INLINE_WEB_URL_RE = /https?:\/\/[^\s<>"'`，。；：、！？）】》」』]+/gi

function cleanWebUrl(raw: string): { url: string; trailing: string } {
  let url = raw
  let trailing = ''
  while (url.length > 8) {
    const last = url[url.length - 1]
    if (/[.,;:!?]/.test(last)) {
      trailing = last + trailing
      url = url.slice(0, -1)
      continue
    }
    if (last === ')' && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) {
      trailing = last + trailing
      url = url.slice(0, -1)
      continue
    }
    if (last === ']' && (url.match(/\[/g)?.length ?? 0) < (url.match(/\]/g)?.length ?? 0)) {
      trailing = last + trailing
      url = url.slice(0, -1)
      continue
    }
    break
  }
  return { url, trailing }
}

function WebLink({url,children}:{url:string;children:React.ReactNode}) {
  const openBrowser=React.useContext(BrowserActions)
  const open=(e:React.MouseEvent<HTMLAnchorElement>)=>{
    e.preventDefault()
    openBrowser?.({kind:'web',url})
  }
  return <a className="chat-web-link" href={url} title={url} onClick={open} onAuxClick={e=>{if(e.button===1)open(e)}}>{children}</a>
}

const EXTENSIONLESS_FILE_RE = /^(?:makefile|dockerfile|cmakelists\.txt|jenkinsfile|license|readme|changelog|procfile|gemfile|rakefile|vagrantfile|\.[a-z0-9._-]+)$/i

function resolveChatPath(token:string,cwd:string,root:string){
  return resolveReference(token,cwd,root) ?? resolveSiblingReference(token,root)
}

function isDirectoryTarget(token:string,ref:Reference):boolean{
  const clean=token.split(/[?#]/)[0].replace(/:\d+(?::\d+)?$/,'')
  if(clean.endsWith('/'))return true
  if(!ref.path)return true
  if(ref.line)return false
  const base=ref.path.split('/').filter(Boolean).pop()||''
  if(!base)return true
  return !base.includes('.') && !EXTENSIONLESS_FILE_RE.test(base)
}

function formatTooltipPath(token:string,ref:Reference):string{
  const trimmed=token.trim()
  if(trimmed && !trimmed.startsWith('./') && !trimmed.startsWith('../'))return trimmed
  const base=ref.root?[ref.root.split('/').pop(),ref.path].filter(Boolean).join('/'):ref.path
  return (base || trimmed) + (ref.line && !base.endsWith(':'+ref.line) ? `:${ref.line}` : '')
}

function isSameFilePathLabel(labelText:string,token:string,ref:Reference,ctx:LinkContext):boolean{
  const trimmed=labelText.trim()
  if(!trimmed)return true
  if(trimmed===token.trim())return true
  if(!trimmed.includes('/') && !trimmed.includes('\\'))return false
  const parsed=resolveChatPath(trimmed,ctx.cwd,ctx.root)
  if(parsed && parsed.root===ref.root && parsed.path===ref.path)return true
  const base=ref.path.split('/').filter(Boolean).pop()||''
  const cleanLabel=trimmed.replace(/\/+$/,'').replace(/(?::|#L)\d+(?::\d+)?$/,'')
  return !!base && (cleanLabel===ref.path || cleanLabel.endsWith('/'+base))
}

function fileLink(token:string,body:React.ReactNode,ctx:LinkContext,key?:number,allowCustomTitle=false){
  const ref=resolveChatPath(token,ctx.cwd,ctx.root)
  if(!ref)return body
  if(ctx.canLink && !ctx.canLink(ref))return body
  const rawBodyText=literal(body).trim()
  const isDir=isDirectoryTarget(rawBodyText || token,ref)
  const baseName=ref.path.split('/').filter(Boolean).pop()||ref.root?.split('/').filter(Boolean).pop()||'项目目录'
  const keepCustom=allowCustomTitle && rawBodyText && !isSameFilePathLabel(rawBodyText,token,ref,ctx)
  const displayNode=keepCustom
    ? body
    : isDir
      ? (rawBodyText ? rawBodyText.replace(/\/+$/,'') : ref.path.replace(/\/+$/,'') || baseName)
      : (baseName + (ref.line ? `:${ref.line}` : ''))
  const tooltip=rawBodyText && rawBodyText.includes('/') ? rawBodyText : formatTooltipPath(token,ref)
  return (
    <button key={key} type="button" className="chat-path chat-path-inline" title={tooltip} onClick={()=>ctx.open(ref)}>
      <FileTypeIcon name={baseName} kind={isDir?'dir':'file'}/>
      <span>{displayNode}</span>
    </button>
  )
}

function linkFileRefsInPlain(value:string,ctx:LinkContext,keyPrefix:string):React.ReactNode[]{
  const parts:React.ReactNode[]=[]
  let from=0
  for(const m of value.matchAll(referencePattern())){
    const i=m.index!
    if(i>0&&/[\w./\\:@%&+-]/.test(value[i-1]))continue
    if(implicitValue(m[0]) || /^[.×+\w]/.test(value[i+m[0].length]||''))continue
    if(i>from)parts.push(value.slice(from,i))
    parts.push(fileLink(m[0],m[0],ctx,i))
    from=i+m[0].length
  }
  if(from<value.length)parts.push(value.slice(from))
  return parts.length?parts:[<React.Fragment key={keyPrefix}>{value}</React.Fragment>]
}

export function linkedText(value:string,ctx?:LinkContext){
  const parts:React.ReactNode[]=[]
  const plain=(text:string,key:string)=>ctx?linkFileRefsInPlain(text,ctx,key):[text]
  let from=0
  for(const m of value.matchAll(INLINE_WEB_URL_RE)){
    const i=m.index!
    const {url,trailing}=cleanWebUrl(m[0])
    if(!WEB_URL_RE.test(url))continue
    if(i>from)parts.push(...plain(value.slice(from,i),`pre-${i}`))
    parts.push(<WebLink key={`url-${i}`} url={url}>{url}</WebLink>)
    if(trailing)parts.push(trailing)
    from=i+m[0].length
  }
  if(from===0)return plain(value,'all')
  if(from<value.length)parts.push(...plain(value.slice(from),`tail-${from}`))
  return parts
}

function literal(child:React.ReactNode):string{
  if(typeof child==='string')return child
  if(Array.isArray(child))return child.map(literal).join('')
  return React.isValidElement<{children?:React.ReactNode}>(child)?literal(child.props.children):''
}

function renderCodeBlock(code: string, lang: string) {
  const lower = lang.trim().toLowerCase()
  if (['', 'text', 'txt', 'plain', 'plaintext', 'ascii'].includes(lower)) {
    const bands = parseBoxDiagram(code)
    if (bands) return <BoxDiagram bands={bands} source={code} copy={<CopyText value={code} label="复制原文" />} />
  }
  if (lower === 'mermaid') {
    return <MermaidBlock code={code} />
  }
  if (lower === 'diff' || lower === 'patch') {
    return <DiffBlock code={code} />
  }
  if ((lower === 'csv' || lower === 'tsv') && parseDelimitedTable(code, lower === 'tsv' ? '\t' : ',')) {
    return <CsvTableBlock code={code} lang={lang} variant="chat" />
  }
  if ((lower === 'json' || lower === 'jsonc') && tryParseStructuredJson(code)) {
    return <JsonTreeBlock code={code} lang={lang} variant="chat" />
  }
  const tokens = highlightCode(code, lang)
  return (
    <div className="chat-code">
      <div className="chat-code-head">
        <span>{lang || '纯文本'}</span>
        <CopyText value={code} label="复制代码" />
      </div>
      <pre>
        <code>
          {tokens.map((tok, i) =>
            tok.kind === 'plain' ? tok.text : (
              <span key={i} className={'tok-' + tok.kind}>
                {tok.text}
              </span>
            ),
          )}
        </code>
      </pre>
    </div>
  )
}

function ChatMarkdownInner({value,components}:{value:string;components:Components}){
  const segments = useMemo(() => splitDisclosureBlocks(value), [value])
  const urlTransform = (url: string) => {
    const trimmed = url.trim()
    if (WEB_URL_RE.test(trimmed)) return trimmed
    if (/^#[\w.-]+$/.test(trimmed)) return trimmed
    if (/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(trimmed)) return ''
    return trimmed
  }
  return <>
    {segments.map((seg, idx) => {
      if (seg.type === 'details') {
        return (
          <details key={`det-${idx}`} className="chat-disclosure" open={seg.defaultOpen || undefined}>
            <summary className="chat-disclosure-summary">
              <span className="chat-disclosure-caret" aria-hidden="true">▸</span>
              <span>{seg.summary}</span>
            </summary>
            <div className="chat-disclosure-body">
              <ChatMarkdownInner value={seg.body} components={components} />
            </div>
          </details>
        )
      }
      const processed = preprocessMathMarkdown(seg.content)
      return (
        <Markdown
          key={`md-${idx}`}
          skipHtml
          urlTransform={urlTransform}
          remarkPlugins={[gfm, remarkMath, remarkBoxDiagrams]}
          rehypePlugins={[[rehypeKatex, { throwOnError: false, strict: 'ignore', trust: false }]]}
          components={components}
        >
          {processed}
        </Markdown>
      )
    })}
  </>
}

export default function ChatMarkdown({value,ctx}:{value:string;ctx:LinkContext}){
  const opener=React.useRef(ctx.open)
  opener.current=ctx.open
  const checker=React.useRef(ctx.canLink)
  checker.current=ctx.canLink
  const hasChecker=!!ctx.canLink
  const components=React.useMemo<Components>(()=>{
    const current:LinkContext={
      cwd:ctx.cwd,
      root:ctx.root,
      ptyId:ctx.ptyId,
      directoryKey:ctx.directoryKey,
      connected:ctx.connected,
      open:(ref:Reference)=>opener.current(ref),
      ...(hasChecker?{canLink:(ref:Reference)=>checker.current?checker.current(ref):true}:{}),
    }
    const links=(children:React.ReactNode)=>React.Children.map(children,item=>typeof item==='string'?linkedText(item,current):item)
    return {
      p:({children})=><p>{links(children)}</p>,
      li:({children,...rest})=><li {...rest}>{links(children)}</li>,
      strong:({children})=><strong>{links(children)}</strong>,
      em:({children})=><em>{links(children)}</em>,
      th:({children,style})=><th style={style}>{links(children)}</th>,
      td:({children,style})=><td style={style}>{links(children)}</td>,
      input:({type,checked})=>
        type==='checkbox'
          ? <input type="checkbox" className="chat-task-checkbox" checked={!!checked} disabled readOnly aria-label="任务项" />
          : null,
      blockquote:({children})=>{
        const callout = extractCalloutFromBlockquote(children)
        if (callout) return <CalloutCard callout={callout} />
        return <blockquote>{children}</blockquote>
      },
      a:({href,children,...rest})=>{
        const rawHref=(href||'').trim()
        if(rawHref.startsWith('#')){
          const targetId=rawHref.slice(1)
          return (
            <a
              {...rest}
              href={rawHref}
              className="chat-footnote-link"
              onClick={e=>{
                e.preventDefault()
                const scope=e.currentTarget.closest('.chat-md')
                if(!scope)return
                const escaped=typeof CSS!=='undefined'&&CSS.escape?CSS.escape(targetId):targetId.replace(/["\\]/g,'\\$&')
                const el=scope.querySelector<HTMLElement>(`#${escaped}`)
                el?.scrollIntoView({behavior:'smooth',block:'nearest'})
              }}
            >
              {children}
            </a>
          )
        }
        if(WEB_URL_RE.test(rawHref)){
          const text=literal(children)
          let decoded=rawHref
          try{decoded=decodeURIComponent(rawHref)}catch{}
          if(text && (text===rawHref || text===decoded)){
            const m=new RegExp(INLINE_WEB_URL_RE.source,'i').exec(text)
            if(m && m.index===0){
              const {url}=cleanWebUrl(m[0])
              const suffix=text.slice(url.length)
              if(suffix && WEB_URL_RE.test(url))return <><WebLink url={url}>{url}</WebLink>{suffix}</>
            }
          }
          return <WebLink url={rawHref}>{children}</WebLink>
        }
        let target=rawHref
        try{target=decodeURIComponent(target)}catch{return <>{children}</>}
        if(target && current.root && !resolveChatPath(target,current.cwd,current.root))return <span title="路径超出远端目录范围">{children}（路径超出远端目录范围）</span>
        return <>{target?fileLink(target,children,current,undefined,true):children}</>
      },
      img:({alt,src})=>{
        if(typeof src!=='string'||!src.trim())return <>{alt}</>
        let target=src.trim()
        try{target=decodeURIComponent(target)}catch{}
        const ref=resolveChatPath(target,current.cwd,current.root)
        const allowed=!!ref && (!current.canLink || current.canLink(ref))
        if(allowed && isPreviewableImagePath(target)){
          if(current.ptyId && current.directoryKey && current.connected){
            const reqRoot=ref.root || current.root
            const cacheKey=`remote:${current.directoryKey}:${reqRoot || ''}:${ref.path}`
            return (
              <InlineChatImage
                alt={alt}
                title={target}
                cacheKey={cacheKey}
                load={()=>loadRemotePreviewImageUrl({
                  ptyId:current.ptyId!,
                  directoryKey:current.directoryKey!,
                  relPath:ref.path,
                  projectRoot:reqRoot,
                })}
                onOpenInspector={()=>current.open(ref)}
                fallbackText={alt || target.split('/').pop() || target}
              />
            )
          }
          if(!current.ptyId && target.startsWith('/') && typeof window.ttmux?.fs?.readFileBuffer==='function'){
            const cacheKey=`local:${target}`
            return (
              <InlineChatImage
                alt={alt}
                title={target}
                cacheKey={cacheKey}
                load={()=>loadLocalCachedImageUrl(target)}
                onOpenInspector={()=>current.open(ref)}
                fallbackText={alt || target.split('/').pop() || target}
              />
            )
          }
        }
        return <>{fileLink(target,alt||target,current)}</>
      },
      code:({children})=>{
        const val=literal(children)
        const trimmed=val.trim()
        if(WEB_URL_RE.test(trimmed))return <code><WebLink url={trimmed}>{children}</WebLink></code>
        const looksPath=!val.includes('\n') && !implicitValue(val) && !isCommandWithArgs(val) && (/\.[\w]+(?:(?::|#L)\d+(?::\d+)?)?$/.test(val)||val.includes('/')||EXTENSIONLESS_FILE_RE.test(trimmed))
        if(looksPath){
          const linked=fileLink(val,children,current)
          if(linked!==children)return <>{linked}</>
        }
        return <code>{children}</code>
      },
      table:({children})=><div className="chat-table"><table>{children}</table></div>,
      pre:({children,node})=>{
        const child=node?.children?.[0]
        const cls=child?.type==='element'?child.properties.className:null
        const lang=Array.isArray(cls)?String(cls.find(c=>String(c).startsWith('language-'))||'').replace(/^language-/,''):''
        const code=literal(children).replace(/\n$/,'')
        return renderCodeBlock(code,lang)
      },
    }
  },[ctx.cwd,ctx.root,ctx.ptyId,ctx.directoryKey,ctx.connected,hasChecker,ctx.linkVersion])

  return (
    <div className="chat-md">
      <ChatMarkdownInner value={value} components={components} />
    </div>
  )
}
