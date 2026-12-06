import React,{useMemo,useState} from 'react'
import Markdown,{type Components} from 'react-markdown'
import gfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import {referencePattern,resolveReference,resolveSiblingReference,type Reference} from '../../shared/conversation'
import {implicitValue} from '../utils/implicitPath'
import {highlightCode} from '../utils/codeHighlight'
import {preprocessMathMarkdown} from '../utils/mathMarkdown'

export interface LinkContext {cwd:string;root:string;open:(ref:Reference)=>void;canLink?:(ref:Reference)=>boolean;linkVersion?:number}
export function CopyText({value,label='复制'}:{value:string;label?:string}){
  const [status,setStatus]=useState('')
  return <button className="chat-copy" title={label} aria-label={label} onClick={async()=>{
    try{await window.ttmux.copyText(value);setStatus('已复制')}catch{setStatus('复制失败')}
  }}><svg width="14" height="14" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M6 5V2h11v12h-3"/><rect x="3" y="6" width="10" height="12" rx="1.4"/></svg>{status||label}</button>
}
function resolveChatPath(token:string,cwd:string,root:string){
  return resolveReference(token,cwd,root) ?? resolveSiblingReference(token,root)
}
function fileLink(token:string,body:React.ReactNode,ctx:LinkContext,key?:number){
  const ref=resolveChatPath(token,ctx.cwd,ctx.root)
  if(!ref)return body
  if(ctx.canLink && !ctx.canLink(ref))return body
  return <button key={key} className="chat-path" title={token} onClick={()=>ctx.open(ref)}>{body}</button>
}
export function linkedText(value:string,ctx:LinkContext){
  const parts:React.ReactNode[]=[]
  let from=0
  for(const m of value.matchAll(referencePattern())){
    const i=m.index!
    if(i>0&&/[\w./\\:@%&+-]/.test(value[i-1]))continue
    if(implicitValue(m[0]) || /^[.×+\w]/.test(value[i+m[0].length]||''))continue
    parts.push(value.slice(from,i),fileLink(m[0],m[0],ctx,i))
    from=i+m[0].length
  }
  return [...parts,value.slice(from)]
}
function literal(child:React.ReactNode):string{
  if(typeof child==='string')return child
  if(Array.isArray(child))return child.map(literal).join('')
  return React.isValidElement<{children?:React.ReactNode}>(child)?literal(child.props.children):''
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
    open:(ref:Reference)=>opener.current(ref),
    ...(hasChecker?{canLink:(ref:Reference)=>checker.current?checker.current(ref):true}:{}),
  }
  const links=(children:React.ReactNode)=>React.Children.map(children,item=>typeof item==='string'?linkedText(item,current):item)
  return {
    p:({children})=><p>{links(children)}</p>, li:({children})=><li>{links(children)}</li>,
    strong:({children})=><strong>{links(children)}</strong>, em:({children})=><em>{links(children)}</em>,
    th:({children,style})=><th style={style}>{links(children)}</th>,
    td:({children,style})=><td style={style}>{links(children)}</td>,
    a:({href,children})=>{let target=href||'';try{target=decodeURIComponent(target)}catch{return <>{children}</>}
      if(target && current.root && !resolveChatPath(target,current.cwd,current.root))return <span title="路径超出远端目录范围">{children}（路径超出远端目录范围）</span>
      return <>{target?fileLink(target,children,current):children}</>},
    img:({alt,src})=><>{typeof src==='string'?fileLink(src,alt||src,current):alt}</>,
    code:({children})=>{const val=literal(children);return <code>{!val.includes('\n') && !implicitValue(val) && (/\.[\w]+(?::\d+)?$/.test(val)||val.includes('/'))?fileLink(val,children,current):children}</code>},
    table:({children})=><div className="chat-table"><table>{children}</table></div>,
    pre:({children,node})=>{const child=node?.children?.[0]
      const cls=child?.type==='element'?child.properties.className:null
      const lang=Array.isArray(cls)?String(cls.find(c=>String(c).startsWith('language-'))||'').replace(/^language-/,''):'';const code=literal(children).replace(/\n$/,'')
      const tokens=highlightCode(code,lang)
      return <div className="chat-code"><div className="chat-code-head"><span>{lang||'纯文本'}</span><CopyText value={code} label="复制代码"/></div><pre><code>{tokens.map((tok,i)=>tok.kind==='plain'?tok.text:<span key={i} className={'tok-'+tok.kind}>{tok.text}</span>)}</code></pre></div>},
  }},[ctx.cwd,ctx.root,hasChecker,ctx.linkVersion])
  const processedValue = useMemo(() => preprocessMathMarkdown(value), [value])
  return <div className="chat-md"><Markdown skipHtml urlTransform={url=>/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(url)?'':url} remarkPlugins={[gfm,remarkMath]} rehypePlugins={[[rehypeKatex,{throwOnError:false,strict:'ignore',trust:false}]]} components={components}>{processedValue}</Markdown></div>
}
