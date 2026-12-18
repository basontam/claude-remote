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
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|avif|heic|heif)(?:[?#].*)?$/i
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
import {parseDiff, type DiffRow, type ParsedDiff} from '../../../src/renderer/utils/diffRender'
import {parseAnsiSegments, hasAnsiCodes, type AnsiSegment} from '../../../src/renderer/utils/ansiRender'
import {splitDisclosureBlocks} from '../../../src/renderer/utils/markdownDisclosure'
import {parseDelimitedTable, tryParseStructuredJson} from '../../../src/renderer/utils/csvRender'
export {parseDiff, parseAnsiSegments, hasAnsiCodes}
export type {DiffRow, ParsedDiff, AnsiSegment}

const parser=unified().use(remarkParse).use(remarkGfm).use(remarkMath)
function display(node:any):string {
  if (node.type==='math' || node.type==='inlineMath') return node.value || ''
  if (typeof node.value==='string') return node.value
  if (node.type==='break') return '\n'
  if (node.type==='image') return node.alt || ''
  if (node.type==='footnoteReference') return '[' + (node.label || node.identifier || '') + ']'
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
import { parseBoxDiagram } from '../../../src/renderer/utils/boxDiagram'
import { managedSiblingProjectRoot, referencePattern, resolveReference, resolveSiblingReference } from '../../../src/shared/conversation'
import { implicitValue, isCommandWithArgs } from '../../../src/renderer/utils/implicitPath'

// Native text spans share the same Markdown and GFM parser as the document reader.
type Style = {bold?:boolean; italic?:boolean; strike?:boolean; code?:boolean; math?:boolean; footnote?:boolean; href?:string; token?:string}
type Run = Style & {text:string}
export interface JsonNodeItem {
  id: string
  parentId: string
  depth: number
  key: string
  valueText: string
  valueKind: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'
  childCount: number
}
type Block = {
  kind:string
  language:string
  align:string[]
  depth:number
  prefix:string
  indent:number
  quote:boolean
  runs:Run[]
  cells:Run[][][]
  rawText?:string
  taskChecked?:boolean
  alertKind?:string
  alertTitle?:string
  summary?:string
  defaultOpen?:boolean
  bodyMarkdown?:string
  imageAlt?:string
  imageHref?:string
  diffRows?:DiffRow[]
  diffAdded?:number
  diffRemoved?:number
  tableMeta?:string
  jsonSummary?:string
  jsonNodes?:JsonNodeItem[]
  children?:Block[]
}

const CALLOUT_TITLES: Record<string, { kind: string; title: string }> = {
  NOTE: { kind: 'note', title: '说明' },
  TIP: { kind: 'tip', title: '建议' },
  IMPORTANT: { kind: 'important', title: '重要' },
  WARNING: { kind: 'warning', title: '警告' },
  CAUTION: { kind: 'caution', title: '警示' },
}
const CALLOUT_MARKER_RE = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+([^\r\n]*))?(?:\r?\n|$)/i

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

const MAX_JSON_NODES = 400
function flattenJsonNodes(rootVal: unknown): JsonNodeItem[] {
  const out: JsonNodeItem[] = []
  let seq = 0
  function walk(val: unknown, key: string, parentId: string, depth: number) {
    if (out.length >= MAX_JSON_NODES) return
    const id = 'j' + String(++seq)
    if (val === null) {
      out.push({ id, parentId, depth, key, valueText: 'null', valueKind: 'null', childCount: 0 })
      return
    }
    if (Array.isArray(val)) {
      out.push({ id, parentId, depth, key, valueText: `[${val.length} 项]`, valueKind: 'array', childCount: val.length })
      for (let i = 0; i < val.length && out.length < MAX_JSON_NODES; i++) {
        walk(val[i], '[' + String(i) + ']', id, depth + 1)
      }
      return
    }
    if (typeof val === 'object') {
      const entries = Object.entries(val as Record<string, unknown>)
      out.push({ id, parentId, depth, key, valueText: `{${entries.length} 键}`, valueKind: 'object', childCount: entries.length })
      for (let i = 0; i < entries.length && out.length < MAX_JSON_NODES; i++) {
        walk(entries[i][1], entries[i][0], id, depth + 1)
      }
      return
    }
    if (typeof val === 'string') {
      out.push({ id, parentId, depth, key, valueText: JSON.stringify(val), valueKind: 'string', childCount: 0 })
    } else if (typeof val === 'number') {
      out.push({ id, parentId, depth, key, valueText: String(val), valueKind: 'number', childCount: 0 })
    } else if (typeof val === 'boolean') {
      out.push({ id, parentId, depth, key, valueText: String(val), valueKind: 'boolean', childCount: 0 })
    }
  }
  walk(rootVal, '', '', 0)
  return out
}

function parseMarkdownSlice(text:string,cwd:string,root:string):Block[] {
  const source=preprocessMathMarkdown(text)
  const tree=parser.parse(source)
  const definitions=new Map<string,string>()
  function collect(n:any) {
    if(n.type==='definition') definitions.set(n.identifier,n.url)
    for(const c of n.children || []) collect(c)
  }
  collect(tree)
  const local=(s:string)=>!!deliveryReference(s,cwd,root)
  const WEB_URL_RE=/^https?:\/\/\S+$/i
  const INLINE_WEB_URL_RE=/https?:\/\/[^\s<>"'`，。；：、！？）】》」』]+/gi
  function cleanWebUrl(raw:string):{url:string;trailing:string} {
    let url=raw, trailing=''
    while(url.length>8) {
      const last=url[url.length-1]
      if(/[.,;:!?]/.test(last)) { trailing=last+trailing; url=url.slice(0,-1); continue }
      if(last===')' && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) { trailing=last+trailing; url=url.slice(0,-1); continue }
      if(last===']' && (url.match(/\[/g)?.length ?? 0) < (url.match(/\]/g)?.length ?? 0)) { trailing=last+trailing; url=url.slice(0,-1); continue }
      break
    }
    return {url,trailing}
  }
  function linkFilesInPlain(value:string,style:Style):Run[] {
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
  function linked(value:string,style:Style):Run[] {
    const runs:Run[]=[]
    let from=0
    for(const m of value.matchAll(INLINE_WEB_URL_RE)) {
      const i=m.index!
      const {url,trailing}=cleanWebUrl(m[0])
      if(!WEB_URL_RE.test(url)) continue
      if(i>from) runs.push(...linkFilesInPlain(value.slice(from,i),style))
      runs.push({...style,text:url,href:url})
      if(trailing) runs.push({...style,text:trailing})
      from=i+m[0].length
    }
    if(from===0) return linkFilesInPlain(value,style)
    if(from<value.length) runs.push(...linkFilesInPlain(value.slice(from),style))
    return runs
  }
  function inline(n:any,style:Style={},autoFiles=true):Run[] {
    if(n.type==='html') return []
    if(n.type==='inlineMath') return [{...style,math:true,text:n.value || ''}]
    if(n.type==='footnoteReference') return [{...style,footnote:true,text:'[' + String(n.label || n.identifier || '') + ']'}]
    if(autoFiles && n.type==='text' && !style.href) return linked(n.value,style)
    if(n.type==='inlineCode' && !style.href && WEB_URL_RE.test((n.value || '').trim())) return [{...style,text:n.value,code:true,href:n.value.trim()}]
    if(autoFiles && n.type==='inlineCode' && !style.href && !implicitValue(n.value) && !isCommandWithArgs(n.value) && !/^\.\/[^/.\s]+$/.test(n.value.trim()) && /[./]/.test(n.value) && local(n.value)) return [{...style,text:fileLabel(n.value),code:true,href:n.value}]
    if(n.type==='break') return [{...style,text:'\n'}]
    if(n.type==='image' || n.type==='imageReference') return [{...style,text:n.alt || '图片',href:local(n.url || definitions.get(n.identifier) || '') ? n.url || definitions.get(n.identifier) : undefined}]
    if(typeof n.value==='string') {
      const label=n.value
      const labelRef=style.href && !WEB_URL_RE.test(style.href) && label.includes('/') && (resolveReference(label,cwd,root) || resolveSiblingReference(label,root))
      const target=labelRef && (resolveReference(style.href!,cwd,root) || resolveSiblingReference(style.href!,root))
      const isFilePath=labelRef && target && labelRef.root===target.root && labelRef.path===target.path
      return [{...style,code:style.code || n.type==='inlineCode',text:isFilePath ? fileLabel(label) : label}]
    }
    const next={...style}
    if(n.type==='strong') next.bold=true
    if(n.type==='emphasis') next.italic=true
    if(n.type==='delete') next.strike=true
    if(n.type==='link' || n.type==='linkReference') {
      const rawUrl=(n.url || definitions.get(n.identifier) || '').trim()
      if(WEB_URL_RE.test(rawUrl)) {
        if(n.type==='link' && n.children?.length===1 && n.children[0].type==='text') {
          const text=String(n.children[0].value || '')
          let decoded=rawUrl
          try { decoded=decodeURIComponent(rawUrl) } catch {}
          if(text && (text===rawUrl || text===decoded)) {
            return linked(text, style)
          }
        }
        next.href=rawUrl
      } else {
        try { const url=decodeURIComponent(rawUrl); if(url && !/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(url) && local(url)) next.href=url } catch { /* malformed link keeps its label */ }
      }
    }
    return (n.children || []).flatMap((c:any)=>inline(c,next,autoFiles))
  }

  function extractBlockquoteCallout(node:any): { kind: string; title: string; restChildren: any[] } | null {
    const kids = node.children || []
    if (!kids.length || kids[0].type !== 'paragraph') return null
    const pKids = kids[0].children || []
    if (!pKids.length || pKids[0].type !== 'text' || typeof pKids[0].value !== 'string') return null
    const m = CALLOUT_MARKER_RE.exec(pKids[0].value)
    if (!m) return null
    const meta = CALLOUT_TITLES[m[1].toUpperCase()]
    if (!meta) return null
    const customTitle = (m[2] || '').trim()
    const restText = pKids[0].value.slice(m[0].length)
    const nextPKids: any[] = []
    if (restText) nextPKids.push({ ...pKids[0], value: restText })
    let startIdx = 1
    if (!restText && pKids[1] && pKids[1].type === 'break') startIdx = 2
    for (let i = startIdx; i < pKids.length; i++) nextPKids.push(pKids[i])
    const restChildren: any[] = []
    if (nextPKids.length) restChildren.push({ ...kids[0], children: nextPKids })
    for (let i = 1; i < kids.length; i++) restChildren.push(kids[i])
    return { kind: meta.kind, title: customTitle || meta.title, restChildren }
  }

  const out:Block[]=[]
  function visit(n:any,target:Block[],indent=0,prefix='',quote=false,taskChecked?:boolean) {
    if(n.type==='definition' || n.type==='html') return
    if (n.type==='code' || (n.type==='paragraph' && n.position)) {
      const raw = n.type==='code' ? n.value : source.slice(n.position.start.offset,n.position.end.offset)
      const bands = parseBoxDiagram(raw)
      if (bands) {
        for (const band of bands) {
          const rows = band.kind==='table' ? band.rows : [band.columns.map(col => col.join('\n').trim())]
          const cells = rows.map(row => row.map(value => [{text:value}]))
          target.push({kind:'table',language:'',align:tableAlign(Array(rows[0].length).fill(null),cells),
            depth:0,indent,prefix,quote,runs:[],cells})
        }
        return
      }
    }
    if(n.type==='footnoteDefinition') {
      const idLabel = '[' + String(n.label || n.identifier || '') + ']'
      const fnBlocks: Block[] = []
      for (const c of n.children || []) visit(c, fnBlocks, 0, '', false)
      const fnRuns: Run[] = []
      fnBlocks.forEach((b, idx) => {
        if (idx > 0 && fnRuns.length) fnRuns.push({ text: '\n' })
        fnRuns.push(...b.runs)
      })
      target.push({ kind: 'footnote', language: '', align: [], depth: 0, indent, prefix: idLabel, quote: false, runs: fnRuns, cells: [] })
      return
    }
    if(n.type==='blockquote') {
      const callout = extractBlockquoteCallout(n)
      if (callout) {
        const inner: Block[] = []
        callout.restChildren.forEach((c:any) => visit(c, inner, 0, '', false))
        target.push({
          kind: 'callout',
          language: '',
          align: [],
          depth: 0,
          indent,
          prefix,
          quote: false,
          runs: [],
          cells: [],
          alertKind: callout.kind,
          alertTitle: callout.title,
          children: inner,
        })
        return
      }
      n.children.forEach((c:any,i:number)=>visit(c,target,indent,i?'':prefix,true))
      return
    }
    if(n.type==='list') {
      n.children.forEach((item:any,i:number)=>{
        const isTask = item.checked !== null && item.checked !== undefined
        const marker=isTask ? (item.checked ? '☑' : '☐') : (n.ordered ? String((n.start ?? 1)+i)+'.' : '•')
        item.children.forEach((c:any,j:number)=>visit(c,target,indent+(c.type==='list'?1:0),j?'':marker,quote,j===0 && isTask ? Boolean(item.checked) : undefined))
      })
      return
    }
    if(n.type==='math') {
      target.push({kind:'math',language:'latex',align:[],depth:0,indent,prefix,quote,runs:[{text:n.value || '',math:true}],cells:[]})
      return
    }
    // 独立图片段落（如 ![架构图](docs/arch.png)）升级为内嵌图片块，支持缩略图与点击全屏查看
    if(n.type==='paragraph' && !prefix && !quote && n.children?.length===1 && (n.children[0].type==='image' || n.children[0].type==='imageReference')) {
      const imgNode = n.children[0]
      const rawUrl = (imgNode.url || definitions.get(imgNode.identifier) || '').trim()
      let decoded = rawUrl
      try { decoded = decodeURIComponent(rawUrl) } catch {}
      if (decoded && IMAGE_EXT_RE.test(decoded) && !/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(decoded) && local(decoded)) {
        target.push({
          kind: 'image',
          language: '',
          align: [],
          depth: 0,
          indent,
          prefix: '',
          quote: false,
          runs: [{ text: imgNode.alt || fileLabel(decoded), href: decoded }],
          cells: [],
          imageAlt: imgNode.alt || fileLabel(decoded),
          imageHref: decoded,
        })
        return
      }
    }
    if(n.type==='code') {
      const lang = String(n.lang || '').trim()
      const lower = lang.toLowerCase()
      const rawCode = String(n.value || '')
      if (lower === 'mermaid') {
        target.push({
          kind: 'mermaid',
          language: 'mermaid',
          align: [],
          depth: 0,
          indent,
          prefix,
          quote,
          rawText: rawCode,
          runs: highlightCode(rawCode, 'mermaid').map(t => ({ text: t.text, token: t.kind })),
          cells: [],
        })
        return
      }
      if (lower === 'diff' || lower === 'patch') {
        const parsed = parseDiff(rawCode)
        target.push({
          kind: 'diff',
          language: lang || 'diff',
          align: [],
          depth: 0,
          indent,
          prefix,
          quote,
          rawText: rawCode,
          runs: [{ text: rawCode }],
          cells: [],
          diffRows: parsed.rows,
          diffAdded: parsed.added,
          diffRemoved: parsed.removed,
        })
        return
      }
      let extraCells: Run[][][] = []
      let extraAlign: string[] = []
      let tableMeta: string | undefined
      if (lower === 'csv' || lower === 'tsv') {
        const csv = parseDelimitedTable(rawCode, lower === 'tsv' ? '\t' : ',')
        if (csv) {
          const allRows = [csv.headers, ...csv.rows]
          extraCells = allRows.map(r => r.map(cell => [{ text: cell }]))
          extraAlign = tableAlign(Array(csv.columnCount).fill(null), extraCells)
          tableMeta = `${csv.totalRows} 行 · ${csv.columnCount} 列`
        }
      }
      let jsonSummary: string | undefined
      let jsonNodes: JsonNodeItem[] | undefined
      if (lower === 'json' || lower === 'jsonc') {
        const parsedJson = tryParseStructuredJson(rawCode)
        if (parsedJson) {
          jsonSummary = parsedJson.summary
          jsonNodes = flattenJsonNodes(parsedJson.value)
        }
      }
      const runs = highlightCode(rawCode, lang).map(t => ({ text: t.text, token: t.kind }))
      target.push({
        kind: 'code',
        language: lang || '纯文本',
        align: extraAlign,
        depth: 0,
        indent,
        prefix,
        quote,
        rawText: rawCode,
        runs,
        cells: extraCells,
        tableMeta,
        jsonSummary,
        jsonNodes,
      })
      return
    }
    const cells=n.type==='table' ? n.children.map((r:any)=>r.children.map((c:any)=>inline(c,{},!numericValue(display(c))))) : []
    const runs = cells.length ? [] : inline(n)
    target.push({
      kind:n.type,
      language:n.lang || '纯文本',
      align:cells.length ? tableAlign(n.align,cells) : [],
      depth:n.depth || 0,
      indent,
      prefix,
      quote,
      taskChecked,
      runs,
      cells,
    })
  }
  tree.children.forEach((n:any)=>visit(n,out))
  return out
}

export function chatMarkdown(text:string,cwd='',root=''):Block[] {
  const segments = splitDisclosureBlocks(text)
  const out: Block[] = []
  for (const seg of segments) {
    if (seg.type === 'details') {
      out.push({
        kind: 'details',
        language: '',
        align: [],
        depth: 0,
        indent: 0,
        prefix: '',
        quote: false,
        runs: [],
        cells: [],
        summary: seg.summary,
        defaultOpen: seg.defaultOpen,
        bodyMarkdown: seg.body,
        children: chatMarkdown(seg.body, cwd, root),
      })
    } else {
      out.push(...parseMarkdownSlice(seg.content, cwd, root))
    }
  }
  return out
}
