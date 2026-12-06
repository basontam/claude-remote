import { deliveryMessage, deliveryReference, referenceKey, findDelivery, projectQueryPath, type DeliveryReference } from '../../../src/renderer/components/fileReference'
export {findDelivery, projectQueryPath, deliveryReference}
export function projectFileRoot(cwd:string):string {
  return managedSiblingProjectRoot(cwd) || cwd
}
function withMessageContext(clicked:DeliveryReference,refs:DeliveryReference[]):DeliveryReference {
  const full=refs.find(ref=>referenceKey(ref)===referenceKey(clicked))
  return full ? {...full,line:clicked.line} : clicked
}
export function messageFileLink(raw:string,cwd:string,root:string,refs:DeliveryReference[]) {
  const clicked=deliveryReference(raw,cwd,root)
  return clicked ? withMessageContext(clicked,refs) : undefined
}
export function fileLabel(path:string):string {
  return path.split('/').filter(Boolean).pop() || path
}
export function messageFiles(text:string, cwd:string, root:string, toolPath?:string) {
  const body = (toolPath ? '[文件](<'+encodeURI(toolPath)+'>)\n' : '') + text
  return deliveryMessage(body.replace(/(^|\s)@(?=[\w.\u0080-\uffff])/g,'$1'),cwd || root,root).refs.filter(ref=>!!ref.path)
}
const ATTACHMENT_EXTS = new Set([
  'pdf','ppt','pptx','pptm','key','odp',
  'doc','docx','docm','odt','rtf','pages',
  'xls','xlsx','xlsm','xlsb','csv','ods','numbers',
  'epub','html','htm',
  'png','jpg','jpeg','gif','webp','bmp','heic','heif','svg',
  'mp4','mov','webm','mp3','wav','m4a',
  'zip','tar','gz','tgz','7z','rar',
  'hap','apk','dmg','exe','msi','ipa',
])
export function isDeliverableAttachment(ref:DeliveryReference):boolean {
  const raw = (ref.spelling || ref.path || '').trim()
  if (!raw || raw.endsWith('/')) return false
  const name = fileLabel(ref.path)
  if (!name || name.startsWith('.') || /\s--?[a-z0-9]/i.test(name)) return false
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot >= name.length - 1) return false
  return ATTACHMENT_EXTS.has(name.slice(dot + 1).toLowerCase())
}
export function attachmentFiles(refs:DeliveryReference[]):DeliveryReference[] {
  return refs.filter(isDeliverableAttachment)
}

import {unified} from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import {preprocessMathMarkdown} from '../../../src/renderer/utils/mathMarkdown'
const parser=unified().use(remarkParse).use(remarkGfm).use(remarkMath)
function display(node:any):string {
  if (node.type==='math' || node.type==='inlineMath') return node.value || ''
  if (typeof node.value==='string') return node.value
  if (node.type==='break') return '\n'
  if (node.type==='image') return node.alt || ''
  const children=(node.children || []).map(display)
  if (node.type==='list') return children.map((s:string,i:number)=>(node.ordered ? ((node.start ?? 1)+i)+'. ' : '• ')+s).join('\n')
  return children.join(['table','listItem','blockquote'].includes(node.type)?'\n':node.type==='tableRow'?'　':'')
}
export function markdownBlocks(text:string,cwd:string,root:string) {
  const refs=messageFiles(text,cwd,root)
  return parser.parse(text).children.map((node:any)=>{
    const raw=text.slice(node.position.start.offset,node.position.end.offset)
    return {kind:node.type,depth:node.depth || 0,text:display(node),refs:messageFiles(raw,cwd,root).map(ref=>withMessageContext(ref,refs))}
  })
}

import { highlightCode } from '../../../src/renderer/utils/codeHighlight'
import { managedSiblingProjectRoot, referencePattern, resolveReference, resolveSiblingReference } from '../../../src/shared/conversation'
import { implicitValue, isCommandWithArgs } from '../../../src/renderer/utils/implicitPath'
// Native text spans share the same Markdown and GFM parser as the document reader.
type Style = {bold?:boolean; italic?:boolean; strike?:boolean; code?:boolean; math?:boolean; href?:string; token?:string}
type Run = Style & {text:string}
type Block = {kind:string; language:string; align:string[]; depth:number; prefix:string; indent:number; quote:boolean; runs:Run[]; cells:Run[][][]}
// Only infer alignment when the Markdown author left the column unspecified.
const missingValue=/^(?:[-–—−]+|N\/A|暂无|无数据)?$/i
function numericValue(text:string):boolean {
  const value=text.trim().normalize('NFKC').replace(/\u2212/g,'-').replace(/^\((.+)\)$/,'$1')
  const currency=/^([+-]?)\s*(?:[$¥€£]|CNY|RMB|USD|HKD)\s*/i
  const unit=/\s*(?:%|‰|个百分点|(?:万亿|亿|万|千)?(?:美元|港元|人民币|元|人|件|次|个|份|股|笔|吨)|万亿|亿|万|千|倍|bps?|KB|MB|GB|TB|ms|秒)$/i
  const number=value.replace(currency,'$1').replace(unit,'')
  return /^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(number)
}
function tableAlign(explicit:(string|null)[],cells:Run[][][]):string[] {
  const body=cells.slice(1)
  return explicit.map((alignment,col)=>{
    if(alignment) return alignment
    const values=body.map(row=>(row[col] || []).map(run=>run.text).join('').trim()).filter(text=>!missingValue.test(text))
    return values.length && values.every(numericValue) ? 'right' : 'left'
  })
}
export function chatMarkdown(text:string,cwd='',root=''):Block[] {
  const tree=parser.parse(preprocessMathMarkdown(text))
  const definitions=new Map<string,string>()
  function collect(n:any) {
    if(n.type==='definition') definitions.set(n.identifier,n.url)
    for(const c of n.children || []) collect(c)
  }
  collect(tree)
  const local=(s:string)=>!!deliveryReference(s,cwd,root)
  function linked(value:string,style:Style):Run[] {
    const runs:Run[]=[]
    let from=0
    for(const m of value.matchAll(referencePattern())) {
      const i=m.index!
      if ((i>0 && /[\w./\\:@%&+-]/.test(value[i-1])) || /^[.×+\w]/.test(value[i+m[0].length]||'') || implicitValue(m[0]) || !local(m[0])) continue
      if(i>from) runs.push({...style,text:value.slice(from,i)})
      runs.push({...style,text:fileLabel(m[0]),href:m[0]})
      from=i+m[0].length
    }
    if(from<value.length) runs.push({...style,text:value.slice(from)})
    return runs
  }
  function inline(n:any,style:Style={},autoFiles=true):Run[] {
    if(n.type==='html') return []
    if(n.type==='inlineMath') return [{...style,math:true,text:n.value || ''}]
    if(autoFiles && n.type==='text' && !style.href) return linked(n.value,style)
    if(autoFiles && n.type==='inlineCode' && !style.href && !implicitValue(n.value) && !isCommandWithArgs(n.value) && !/^\.\/[^/.\s]+$/.test(n.value.trim()) && /[./]/.test(n.value) && local(n.value)) return [{...style,text:fileLabel(n.value),code:true,href:n.value}]
    if(n.type==='break') return [{...style,text:'\n'}]
    if(n.type==='image' || n.type==='imageReference') return [{...style,text:n.alt || '图片',href:local(n.url || definitions.get(n.identifier) || '') ? n.url || definitions.get(n.identifier) : undefined}]
    if(typeof n.value==='string') {
      const label=n.value
      const labelRef=style.href && label.includes('/') && (resolveReference(label,cwd,root) || resolveSiblingReference(label,root))
      const target=labelRef && (resolveReference(style.href!,cwd,root) || resolveSiblingReference(style.href!,root))
      const isFilePath=labelRef && target && labelRef.root===target.root && labelRef.path===target.path
      return [{...style,code:style.code || n.type==='inlineCode',text:isFilePath ? fileLabel(label) : label}]
    }
    const next={...style}
    if(n.type==='strong') next.bold=true
    if(n.type==='emphasis') next.italic=true
    if(n.type==='delete') next.strike=true
    if(n.type==='link' || n.type==='linkReference') {
      try { const url=decodeURIComponent(n.url || definitions.get(n.identifier) || ''); if(url && !/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(url) && local(url)) next.href=url } catch { /* malformed link keeps its label */ }
    }
    return (n.children || []).flatMap((c:any)=>inline(c,next,autoFiles))
  }
  const out:Block[]=[]
  function visit(n:any,indent=0,prefix='',quote=false) {
    if(n.type==='definition' || n.type==='html') return
    if(n.type==='blockquote') {n.children.forEach((c:any,i:number)=>visit(c,indent,i?'':prefix,true));return}
    if(n.type==='list') {
      n.children.forEach((item:any,i:number)=>{
        const marker=item.checked==null ? (n.ordered ? String((n.start ?? 1)+i)+'.' : '•') : item.checked ? '☑' : '☐'
        item.children.forEach((c:any,j:number)=>visit(c,indent+(c.type==='list'?1:0),j?'':marker,quote))
      })
      return
    }
    if(n.type==='math') {
      out.push({kind:'math',language:'latex',align:[],depth:0,indent,prefix,quote,runs:[{text:n.value || '',math:true}],cells:[]})
      return
    }
    const cells=n.type==='table' ? n.children.map((r:any)=>r.children.map((c:any)=>inline(c,{},!numericValue(display(c))))) : []
    const runs = n.type==='code' ? highlightCode(n.value,n.lang).map(t=>({text:t.text,token:t.kind})) : cells.length?[]:inline(n)
    out.push({kind:n.type,language:n.lang || '纯文本',align:cells.length ? tableAlign(n.align,cells) : [],depth:n.depth || 0,indent,prefix,quote,runs,cells})
  }
  tree.children.forEach(n=>visit(n))
  return out
}
