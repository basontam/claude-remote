import type {Terminal} from '@xterm/xterm'
import type {ConversationEvent} from '../../shared/conversation'
import {isPromptFrame} from './sessionFooter'

export type PreviewPart={kind:'assistant';text:string}|{kind:'tool';name?:string}
export interface TerminalPreview {
  round:symbol
  prompt?:string
  fromComposer?:boolean
  fromTerminalInput?:boolean
  parts:PreviewPart[]
  stream?:{id:number;text:string}
  summary?:string
  thinking?:string
  active:boolean
  status?:string
}

interface Row {text:string;wrapped:boolean;neutral:boolean;statusMark:boolean}
interface Screen {rows:Row[];size:string;buffer:'normal'|'alternate';busy:boolean;blocked:boolean;status?:string}
const bullet=/^●[ \u00a0]+(\S.*)$/u
const prompt=/^❯(?:[ \u00a0]+(.*))?$/u
const border=/^─{5,}$/u
const spinner=/^[✻✽✢✶✳∗·∴]\s+\S.*(?:…|\.\.\.)(?:\s|$)/u
const spinnerDetail=/^\s+⎿\s+\S/u
const stickyNotice=/^\s*(?:[✘✗✖⚠]\s*(?:auto-update\b|update\b|failed\b|error\b)|new task\?\s*\/clear\b|context\s+(?:left|low)\b|auto-compact(?:ing)?\b|auto-updat(?:e|ing)\b|update (?:available|installed)\b|press (?:ctrl-c|esc) again\b|\d+\s+(?:local\s+)?agents?\b|\d+\s+background\s+(?:tasks?|agents?)\b|running\s+\d+\s+(?:local\s+)?agents?\b|.*↓\s*to\s+(?:view|manage)\b)/iu
const thinking=/^(?:[∴💭]|(?:thinking|reasoning)(?:\b|…))/iu
const approval=/^(?:do you want to proceed\b|allow this tool\b|permission required\b)|(?:^|·\s*|\s{2,})(?:esc to deny|tab to amend|esc to close|esc to cancel)(?:\s*·|$)/i
const tools=/^(Bash|Read|Edit|Write|MultiEdit|NotebookEdit|Glob|Grep|WebFetch|WebSearch|Agent|Task(?:Create|Update|List|Get|Output|Stop)?|TodoWrite|Skill|EnterPlanMode|ExitPlanMode|AskUserQuestion|ToolSearch|LSP)(?=\(|\s*$)/i
// Claude Code 新版折叠工具汇总行（如 "Running 1 shell command..."、"Searched for 1 pattern, ran 5 shell commands"）
// 在终端中常以 2 空格缩进或 ● 紧跟在正文段落后，不带 ⎿；必须识别为工具阶段而非助手正文。
const collapsedToolSummary=/^(?:Running\s+\d+\s+(?:(?:shell|bash|local|background)\s+)?(?:commands?|tasks?|tools?|agents?|searches?|reads?|edits?|processes?)|(?:Read|Searched(?:\s+for)?|Listed|Ran|Edited|Wrote|Called|Updated|Created|Deleted|Checked|Fetched|Web\s+searched)\s+\d+\s+(?:files?|patterns?|shell\s+commands?|bash\s+commands?|commands?|directories|matches|lines?|results?|tools?|agents?|edits?|writes?|pages?|queries)(?:\s*,\s*(?:read|searched(?:\s+for)?|listed|ran|edited|wrote|called|updated|created|deleted|checked|fetched)\s+\d+\s+[\p{L}\w\s-]{1,32})*)(?:\s*(?:\.\.\.|…|\(ctrl\+o\s+to\s+expand\)))?$/iu
// Claude Code 运行中带实时计时/计量后缀的任务描述行（如 "Inventory shared temp directory · 14s"、
// "Run full regression · 1m 23s · ↓ 14.2k tokens"、"Explore repo · 5 tool uses · 18s"），
// 绝不可误当成正式助手正文，否则会随圆点呼吸闪烁或 ⎿ 子行重绘每秒反复挂卸载导致窗口抖动。
const livePrimaryMetric='(?:(?:\\d+\\s*h\\s*)?(?:\\d+\\s*m\\s*)?\\d+(?:\\.\\d+)?\\s*s|\\d+\\s*[hm]|[↓↑]\\s*\\d+(?:\\.\\d+)?\\s*[kKmM]?\\s*tokens?|\\d+\\s+tool\\s+uses?|(?:still\\s+)?running|in\\s+background|ctrl\\+o\\s+to\\s+expand)(?:\\.\\.\\.|…)?'
const liveSecondaryMetric=`(?:${livePrimaryMetric}|\\d+(?:\\.\\d+)?\\s*[kKmM]?\\s*tokens?|thought\\s+for\\s+[^·]+)`
const liveTimedMetricSuffix=new RegExp(`\\s+·\\s+${livePrimaryMetric}(?:\\s+·\\s+${liveSecondaryMetric})*\\s*$`,'iu')
const liveTimedTaskLine=new RegExp(`^[^。！？!?\\r\\n]{1,160}${liveTimedMetricSuffix.source}`,'iu')

function inferCollapsedToolName(text:string):string|undefined {
  if(text.includes(','))return undefined
  if(/\b(?:shell|bash)\s+commands?\b|\bran\s+\d+\s+(?:shell\s+|bash\s+)?commands?\b|\bcommands?\b/i.test(text))return 'Bash'
  if(/\b(?:local\s+)?agents?\b|\bbackground\s+tasks?\b/i.test(text))return 'Agent'
  if(/^Searched\b/i.test(text))return 'Grep'
  if(/^Read\b/i.test(text))return 'Read'
  if(/^(?:Edited|Updated)\b/i.test(text))return 'Edit'
  if(/^(?:Wrote|Created)\b/i.test(text))return 'Write'
  if(/^(?:Fetched|Web\s+searched)\b/i.test(text))return 'WebSearch'
  return undefined
}

function lastIndex<T>(items:readonly T[],matches:(item:T,index:number)=>boolean){
  for(let i=items.length-1;i>=0;i--)if(matches(items[i],i))return i
  return -1
}

// 只读取正在显示的底部 viewport。回滚区、未完成重画和无法定位的输入区均不参与正文提取。
export function readTerminalPreviewScreen(term:Pick<Terminal,'buffer'|'cols'|'rows'>):Screen|undefined {
  const buf=term.buffer.active
  if(buf.viewportY!==buf.baseY)return
  const cell=buf.getNullCell()
  let orphaned=false
  const rows=Array.from({length:term.rows},(_,i)=>{
    const line=buf.getLine(buf.viewportY+i)
    if(!line)return {text:'',wrapped:false,neutral:true,statusMark:false}
    // tmux 局部重画后，xterm 的旧续行标记可能仍在。上行已清空或没有排到
    // 右边界时整段续行都不能拼进新回复。双宽字符换行前允许末列留空。
    if(!line.isWrapped)orphaned=false
    if(orphaned)return {text:'',wrapped:false,neutral:false,statusMark:false}
    const next=i+1<term.rows?buf.getLine(buf.viewportY+i+1):undefined
    if(next?.isWrapped){
      const edge=line.getCell(term.cols-1)
      const fillsEdge=edge&&(edge.getWidth()===0||edge.getChars()||
        next.getCell(0)?.getWidth()===2&&line.getCell(term.cols-2)?.getChars())
      orphaned=!fillsEdge||!line.translateToString(true).trim()
    }
    const text=line.translateToString(!next?.isWrapped||orphaned)
    const first=line.getCell(Math.max(0,text.search(/\S/u)))
    const rgb=first?.getFgColor()??0
    const neutral=!!first&&!first.isDim()&&!first.isInvisible()&&(
      first.isFgDefault()||first.isFgPalette()&&([0,7,8,15].includes(rgb)||rgb>=232&&rgb<=255)||
      first.isFgRGB()&&(rgb>>16)===(rgb>>8&255)&&(rgb>>8&255)===(rgb&255))
    const statusMark=!!first&&!first.isInvisible()&&!first.isInverse()&&!neutral
    if((line.isWrapped||bullet.test(text)||/^ {2}\S/u.test(text)||statusMark&&spinner.test(text))){
      // SGR 8 字符仍在缓冲区里，通过视图可见性校验后才能作为文本输出。
      for(let col=0;col<line.length;col++){
        if(line.getCell(col,cell)?.isInvisible()&&cell.getChars())
          return {text:'',wrapped:line.isWrapped,neutral:false,statusMark:false}
      }
    }
    return {text,wrapped:line.isWrapped,neutral,statusMark}
  })
  // 行数变化只裁切 viewport，列数变化会真正重排软换行。
  const size=[buf.type,term.cols].join(':')
  const input=lastIndex(rows,(row,i)=>i>0 && prompt.test(row.text) &&
    (border.test(rows[i-1].text) || isPromptFrame(rows[i-1].text,rows[i+1]?.text??'',term.cols)))
  if(input<0)return
  const lower=rows.findIndex((row,i)=>i>input&&border.test(row.text))
  if(lower<0)return
  const footer=rows.slice(lower+1).map(row=>row.text)
  const blocked=footer.some(line=>approval.test(line.trim()))||
    rows.slice(0,input-1).some(row=>!row.wrapped&&approval.test(row.text.trim())&&!bullet.test(row.text))
  const body=rows.slice(0,input-1)
  const trimBody=()=>{while(body.length&&!body.at(-1)!.text.trim())body.pop()}
  trimBody()
  // Claude Code 会在上边框正上方常驻非对话提示（如右对齐红字 Auto-update failed、/clear 提示等），
  // 若留在 body 尾部，会同时挡住 spinner 识别并导致 afterAnchor 无法对齐滚屏前缀。
  while(body.length){
    let start=body.length-1
    while(start>0&&body[start].wrapped)start--
    const head=body[start]
    if((!head.neutral||/^\s{4,}/.test(head.text))&&stickyNotice.test(head.text)){
      body.length=start
      trimBody()
      continue
    }
    break
  }
  // 原生 spinner 由带样式的字形起头，位于输入框上方最后一条可见内容行（下方可能附带 `  ⎿  Tip: ...` 瞬态附注）。
  let statusIdx=body.length-1
  while(statusIdx>0){
    let start=statusIdx
    while(start>0&&body[start].wrapped)start--
    if(spinnerDetail.test(body[start].text)){
      statusIdx=start-1
      while(statusIdx>=0&&!body[statusIdx].text.trim())statusIdx--
      continue
    }
    break
  }
  const candidate=statusIdx>=0?body[statusIdx]:undefined
  const status=candidate&&!candidate.wrapped&&candidate.statusMark&&spinner.test(candidate.text)
    ?candidate.text:undefined
  if(status){
    body.length=statusIdx
    trimBody()
  }
  return {rows:body,size,buffer:buf.type,blocked,status:blocked?undefined:status,
    busy:!!status||footer.some(line=>/\besc to interrupt\b|\besc to cancel\b[^·]*\brunning\b/i.test(line))}
}

// 同一屏的前缀可在滚动时从顶部裁掉。必须保留一段可识别的旧行，不能退回整屏提取。
function afterAnchor(anchor:Screen,screen:Screen):Row[]|undefined {
  if(anchor.size!==screen.size)return
  if(!anchor.rows.length)return screen.rows
  for(let n=Math.min(anchor.rows.length,screen.rows.length);n>0;n--){
    const tail=anchor.rows.slice(-n)
    if(tail.some(row=>row.text)&&tail.every((row,i)=>row.text===screen.rows[i].text&&row.wrapped===screen.rows[i].wrapped))
      return screen.rows.slice(n)
  }
}

function readParts(rows:Row[],toolLabels?:Set<string>):Pick<TerminalPreview,'parts'|'thinking'|'summary'> {
  const parts:PreviewPart[]=[]
  let summary:string|undefined
  const thinkingLines:string[]=[]
  let reply:Extract<PreviewPart,{kind:'assistant'}>|undefined
  let inThinking=false
  let gap=false
  for(const [index,row] of rows.entries()){
    const line=row.text
    if(!row.wrapped){
      if(thinking.test(line.trim())){
        reply=undefined
        inThinking=true
        const cleaned=line.trim().replace(/^[∴💭]\s*/u,'').trim()
        if(cleaned)thinkingLines.push(cleaned)
        continue
      }
      if(prompt.test(line)||spinner.test(line)||/^\s*[⎿│╭╰]/u.test(line)){
        reply=undefined
        inThinking=false
        continue
      }
      const trimmedLine=line.trim()
      const label=trimmedLine.replace(/^[◯◦○●]\s+/u,'')
      const timed=liveTimedTaskLine.test(label)
      if(collapsedToolSummary.test(trimmedLine)||timed){
        if(timed)toolLabels?.add(label.replace(liveTimedMetricSuffix,'').trim())
        reply=undefined
        inThinking=false
        gap=false
        parts.push({kind:'tool',name:inferCollapsedToolName(trimmedLine)})
        continue
      }
      const match=bullet.exec(line)
      if(match){
        reply=undefined
        summary=undefined
        inThinking=false
        gap=false
        const text=match[1]
        if(thinking.test(text)){
          inThinking=true
          const cleaned=text.replace(/^[∴💭]\s*/u,'').trim()
          if(cleaned)thinkingLines.push(cleaned)
          continue
        }
        if(approval.test(text))continue
        const name=tools.exec(text)?.[1]
        // 工具参数、折叠结果和非正文标记只作阶段证据；若 `●` 后是自然语言正文而下一行紧跟 `⎿ Resuming agent ...`，不得误杀正文。
        const trimmed=text.trim()
        const collapsed=collapsedToolSummary.test(trimmed)
        const agentMilestone=/^Agent\s+["“].+["”]\s+(?:finished|failed|stopped)\b/i.test(trimmed)
        const nextLine=rows[index+1]?.text??''
        const nextIsDetail=/^\s*⎿/u.test(nextLine)
        const nextIsAgentSubline=nextIsDetail&&/^\s*⎿\s*(?:Resuming|Running|Launched|Spawning|Waiting)\s+agent\b/iu.test(nextLine)
        const looksLikeProseSentence=/[。！？.!?：:]$/.test(trimmed)&&!/^(?:Read|Edit|Write|Bash|Grep|Glob|Agent|Task|WebFetch|WebSearch)\b/.test(trimmed)
        // 终端重绘时详情行会短暂消失，已确认的工具标题在本轮内仍属工具。
        const hasToolDetail=nextIsDetail&&!nextIsAgentSubline&&!looksLikeProseSentence
        if(hasToolDetail)toolLabels?.add(trimmed)
        const tool=name||collapsed||hasToolDetail||toolLabels?.has(trimmed)||agentMilestone||/^(?:[\p{L}\w.:/-]+\(|(?:Read|Searched|Listed|Ran|Edited|Wrote|Called)\b.*(?:ctrl\+o|to expand))/iu.test(text)
        if(tool){
          parts.push({kind:'tool',name:name||(agentMilestone?'Agent':inferCollapsedToolName(trimmed))})
          continue
        }
        if(/\s+·\s+summary\s*$/i.test(text)){
          summary=text.replace(/\s+·\s+summary\s*$/i,'').trim()
          continue
        }
        if(!row.neutral)continue
        reply={kind:'assistant',text:text.slice(0,8000)}
        parts.push(reply)
        continue
      }
    }
    if(inThinking){
      if(!line){inThinking=false;continue}
      if(row.wrapped||/^ {2}/.test(line)){
        const piece=row.wrapped?line:line.slice(2)
        if(piece.trim())thinkingLines.push(piece.trim())
        continue
      }
      inThinking=false
    }
    if(!reply)continue
    if(!line){gap=true;continue}
    if(!row.neutral||!row.wrapped&&!/^ {2}/.test(line)){reply=undefined;continue}
    const piece=(row.wrapped?line:line.slice(2)).replace(/\s+·\s+summary\s*$/i,'')
    reply.text=(reply.text+(row.wrapped?'':gap?'\n\n':'\n')+piece).slice(0,8000)
    gap=false
  }
  const thought=thinkingLines.join('\n').slice(-4000).trim()
  return {parts:parts.slice(-24),thinking:thought||undefined,summary}
}

export class TerminalPreviewTracker {
  private previous?:Screen
  private toolRound?:symbol
  private toolLabels=new Set<string>()
  private streamSequence=0
  private candidate?:{text:string;index:number}
  private anchor?:Screen
  private current?:TerminalPreview
  private knownBuffer?:Screen['buffer']
  private stopped=false

  seed(screen:Screen|undefined){
    return this.previous?this.current:this.draw(screen)
  }

  arm(active=false,text?:string,fromComposer=false){
    if(active&&this.current?.prompt&&!this.current.active&&!this.current.parts.length&&!this.stopped)
      return this.current={...this.current,active:true}
    if(active)this.stopped=false
    if(!this.current||!this.current.active){
      this.anchor=this.previous
      // 只有实际终端提交才允许同文再次预显。重绘、后台唤醒和会话框回显都不算提交。
      const fromTerminalInput=!active&&!fromComposer&&!!text
      if(text)this.stopped=false
      this.current={round:Symbol(),prompt:text?.slice(0,8000),fromComposer,fromTerminalInput,active,parts:[]}
    }else if(active){
      this.current={...this.current,active}
    }
    return this.current
  }

  stop(){
    this.stopped=true
    this.candidate=undefined
    if(this.current)this.current={...this.current,fromTerminalInput:false,active:false,status:undefined,stream:undefined,summary:undefined}
    return this.current
  }

  draw(screen:Screen|undefined){
    if(!screen){
      this.previous=this.anchor=undefined
      this.candidate=undefined
      if(this.current)this.current={...this.current,parts:[],status:undefined,stream:undefined,summary:undefined,thinking:undefined}
      return this.current
    }
    const previous=this.previous
    const sameBuffer=this.knownBuffer===screen.buffer
    this.knownBuffer=screen.buffer
    this.previous=screen
    if(!previous||previous.size!==screen.size){
      if(this.current){
        this.anchor=screen
        if(!sameBuffer)this.candidate=undefined
        this.current={...this.current,parts:[],stream:sameBuffer?this.current.stream:undefined,summary:undefined,thinking:undefined,
          status:sameBuffer&&this.current.active&&!this.stopped?screen.status:undefined}
      }
      return this.current
    }
    const newRows=afterAnchor(previous,screen)
    const promptText=(line:string)=>prompt.exec(line)?.[1]?.trim()||undefined
    const submittedRow=(row:Row)=>!row.wrapped&&!!promptText(row.text)
    const sameTailAs=(base:Screen|undefined,matchIdx:number)=>{
      if(!base)return false
      const tail=screen.rows.slice(matchIdx)
      const baseIdx=lastIndex(base.rows,row=>!row.wrapped&&row.text===screen.rows[matchIdx].text)
      if(baseIdx<0)return false
      const baseTail=base.rows.slice(baseIdx)
      return baseTail.length===tail.length&&baseTail.every((row,i)=>row.text===tail[i].text&&row.wrapped===tail[i].wrapped)
    }
    const newPrompt=newRows&&newRows[lastIndex(newRows,submittedRow)]
    const newExtracted=newRows&&newRows.length?readParts(newRows):undefined
    const hasNewOutput=Boolean(newExtracted&&(newExtracted.parts.length>0||newExtracted.thinking))
    // 后台子智能体运行期间底栏可能持续处于 busy，主回合 Stop 后置 stopped=true；
    // 子智能体完毕主会话自动续跑（无新 ❯ 提示行）时，凭借新出现的 spinner 或新正文/工具行解锁实时预览。
    const resumedAfterStop=this.stopped&&screen.busy&&((!previous.status&&!!screen.status)||hasNewOutput)
    const lastScreenPromptIdx=lastIndex(screen.rows,submittedRow)
    const lastScreenPrompt=lastScreenPromptIdx>=0?promptText(screen.rows[lastScreenPromptIdx].text):undefined
    const lastPreviousPromptIdx=lastIndex(previous.rows,submittedRow)
    const lastPreviousPrompt=lastPreviousPromptIdx>=0?promptText(previous.rows[lastPreviousPromptIdx].text):undefined
    if(newPrompt&&screen.busy&&(!this.stopped||!previous.busy)){
      // 追加到业务区的已提交提示符可以独立锚定新一轮，输入框仍在业务区之外。
      const text=promptText(newPrompt.text)
      const pending=this.current&&!this.current.parts.length&&(!this.current.prompt||!!text&&
        (matchesPrompt(text,this.current.prompt)||this.current.fromComposer&&isPastePlaceholder(text)))?this.current:undefined
      this.current={round:pending?.round??Symbol(),prompt:pending?.prompt,fromComposer:pending?.fromComposer,
        fromTerminalInput:pending?.fromTerminalInput,active:true,parts:[]}
      this.anchor={...screen,status:undefined,rows:screen.rows.slice(0,screen.rows.indexOf(newPrompt))}
      this.stopped=false
    }else if(screen.busy&&!this.current?.active&&(!previous.busy||resumedAfterStop)){
      if(newRows){
        this.anchor=previous
      }else if(lastScreenPrompt&&(lastScreenPrompt!==lastPreviousPrompt||
        (this.current?.prompt&&matchesPrompt(lastScreenPrompt,this.current.prompt)&&!sameTailAs(previous,lastScreenPromptIdx)))){
        // 前缀锚点因整屏重绘或瞬态提示行变化失效时，若底部出现新的已提交提示行，以其前一行重建锚点。
        this.anchor={...screen,status:undefined,rows:screen.rows.slice(0,lastScreenPromptIdx)}
      }else{
        // 无新提示行但已从空闲转入忙碌：以当前屏为锚点防止泄漏旧正文，同时立即可见原生状态与忙碌提示。
        this.anchor=screen
      }
      const pending=!this.current?.active&&!this.current?.parts.length&&!this.stopped?this.current:undefined
      this.current={round:pending?.round??Symbol(),prompt:pending?.prompt,fromComposer:pending?.fromComposer,
        fromTerminalInput:pending?.fromTerminalInput,active:true,parts:[]}
      this.stopped=false
    }
    if(!this.current)return
    let rows=this.anchor&&afterAnchor(this.anchor,screen)
    if(!rows&&!this.stopped&&this.current.prompt&&(screen.busy||this.current.active)){
      // 已知本轮提示词但屏幕滚动越过旧锚点时，若当前屏仍可见匹配的已提交提示行且后续内容已更新，重建锚点恢复提取。
      const matchIdx=lastIndex(screen.rows,row=>{
        if(row.wrapped)return false
        const text=promptText(row.text)
        return !!text&&matchesPrompt(text,this.current!.prompt!)
      })
      if(matchIdx>=0&&!sameTailAs(this.anchor,matchIdx)){
        this.anchor={...screen,status:undefined,rows:screen.rows.slice(0,matchIdx)}
        rows=screen.rows.slice(matchIdx)
      }
    }
    const accepted=rows?lastIndex(rows,submittedRow):-1
    const firstLine=accepted>=0?promptText(rows![accepted].text):undefined
    const submitted=firstLine&&this.current.prompt&&(matchesPrompt(firstLine,this.current.prompt)||
      this.current.fromComposer&&isPastePlaceholder(firstLine))?this.current.prompt:firstLine
    if(screen.blocked){
      this.candidate=undefined
      return this.current={...this.current,parts:[],thinking:undefined,status:undefined,stream:undefined,summary:undefined}
    }
    const changed=this.toolRound!==this.current.round||!!submitted&&submitted!==this.current.prompt
    if(changed){
      this.toolRound=this.current.round
      this.toolLabels.clear()
      this.candidate=undefined
    }
    // 同一轮首次获取正文要求活动证据，未变化的缓冲区只提供锚点。
    const extracted:ReturnType<typeof readParts>=rows&&(screen.busy||this.current.active||submitted||this.current.parts.length)
      ?readParts(rows.slice(accepted+1),this.toolLabels):{parts:[],summary:undefined,thinking:undefined}
    if(this.toolLabels.size>24)this.toolLabels=new Set([...this.toolLabels].slice(-24))
    // 静态圆点行可能是任意工具、子任务或短回复。只有同一段持续追加才提前展示；
    // 空帧、颜色变化及暂时截短的行不能撤销已展示的正文。
    const active=!this.stopped&&(screen.busy||this.current.active&&!(previous.busy&&!screen.busy))
    let stream=changed?undefined:this.current.stream
    const last=extracted.parts.at(-1)
    const index=extracted.parts.length-1
    if(!active||extracted.summary||extracted.thinking||last?.kind==='tool'&&index>=(this.candidate?.index??0)){
      stream=undefined
      this.candidate=undefined
    }else if(last?.kind==='assistant'&&index>=(this.candidate?.index??0)){
      const prior=this.candidate?.index===index?this.candidate.text:undefined
      if(prior&&last.text.length>prior.length&&last.text.startsWith(prior)){
        stream={id:stream?.text===prior?stream.id:++this.streamSequence,text:last.text}
      }
      if(!prior?.startsWith(last.text))this.candidate={text:last.text,index}
    }
    return this.current={...this.current,prompt:submitted??this.current.prompt,...extracted,stream,
      fromComposer:!!this.current.fromComposer&&(!submitted||submitted===this.current.prompt),
      fromTerminalInput:!!this.current.fromTerminalInput&&(!submitted||submitted===this.current.prompt),
      status:!this.stopped&&(screen.status!==this.anchor?.status||screen.status===this.current.status)?screen.status:undefined,
      active}
  }
}

const normalize=(text:string)=>text.replace(/[\s\u00a0\u200b]+/gu,'').normalize()
const stripMarkdown=(text:string)=>normalize(
  text
    .replace(/\s+·\s+summary\s*$/gim,'')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g,'$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g,'$1')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm,'')
    .replace(/^[ \t]*>[ \t]?/gm,'')
    .replace(/[`*_~]+/g,'')
    .replace(/[“”]/g,'"')
    .replace(/[‘’]/g,"'"),
)
const comparable=(a:string,b:string)=>!!a&&!!b&&(a===b||Math.min(a.length,b.length)>=6&&(a.startsWith(b)||b.startsWith(a)))
export const isPastePlaceholder=(text:string)=>/^\[Pasted (?:text|content) #\d+(?: \+\d+ lines?)?\]$/i.test(text)

// ❯ 只标记多行输入的第一行。这里仅关联显示，不作为发送回执。
export function matchesPrompt(candidate:string,expected:string){
  if(!candidate.trim()||!expected.trim())return false
  if(!candidate.includes('\n')&&expected.includes('\n')&&candidate.trim()===expected.split('\n',1)[0].trim())return true
  return comparable(normalize(candidate),normalize(expected))
}
const assistantComparable=(partText:string,eventText:string)=>{
  const pa=normalize(partText),ea=normalize(eventText)
  if(comparable(pa,ea))return true
  const pm=stripMarkdown(partText),em=stripMarkdown(eventText)
  return comparable(pm,em)
}

export function displayTerminalPreview(preview:TerminalPreview,records:readonly ConversationEvent[],after?:ConversationEvent){
  const parts:PreviewPart[]=preview.parts.filter(part=>part.kind==='tool')
  if(preview.active&&preview.stream)parts.push({kind:'assistant',text:preview.stream.text})
  return reconcileTerminalPreview({...preview,parts},records,after)
}

export function reconcileTerminalPreview(preview:TerminalPreview,records:readonly ConversationEvent[],after?:ConversationEvent):PreviewPart[]|undefined {
  const anchor=after?records.indexOf(after):-1
  const recent=records.slice(anchor+1)
  const promptText=preview.prompt?.trim()
  const submitted=promptText?lastIndex(recent,event=>event.kind==='user'&&matchesPrompt(promptText,event.historyText??event.text)):-1
  const round=submitted>=0?recent.slice(submitted+1):recent
  const confirmed=submitted>=0||anchor>=0
  // 若 preview.round 切换（如后台 shell/子代理完毕续跑或重锚）导致 after 落在当前同一轮的中段，
  // 本轮在 anchor 之前已经落盘并渲染的 assistant 正文必须先从 preview.parts 中去重，避免界面出现两句一模一样的正文。
  const lastUserIdx=lastIndex(records,event=>event.kind==='user')
  const sameActiveTurnBeforeAnchor=anchor>=0&&submitted<0&&(
    !promptText
      ? lastUserIdx<=anchor
      : (lastUserIdx>=0&&lastUserIdx<=anchor&&matchesPrompt(promptText,records[lastUserIdx].historyText??records[lastUserIdx].text))
  )
  // 前台 Bash 也会在终端单独显示 description。只匹配本轮完整标题，不能按英文动词或前缀过滤回复。
  const toolLabels=new Set<string>()
  const labelKey=(text:string)=>text.trim().replace(/\s+/gu,' ').normalize()
  if(submitted>=0||sameActiveTurnBeforeAnchor||!promptText||lastUserIdx<0){
    for(let i=lastUserIdx<0&&promptText?anchor+1:lastUserIdx+1;i<records.length;i++){
      const event=records[i]
      const label=event.kind==='start'?event.description:event.kind==='agent'?event.agent?.name:undefined
      if(label?.trim())toolLabels.add(labelKey(label))
    }
  }
  const parts=preview.parts.filter(part=>part.kind!=='assistant'||!toolLabels.has(labelKey(part.text)))
  const consumeAssistant=(eventText:string,startIdx:number):number=>{
    let i=parts.findIndex((part,index)=>index>=startIdx&&part.kind==='assistant'&&assistantComparable(part.text,eventText))
    if(i<0&&startIdx>0){
      i=parts.findIndex((part,index)=>index<startIdx&&part.kind==='assistant'&&assistantComparable(part.text,eventText))
    }
    if(i<0)return -1
    const part=parts[i]
    if(part.kind==='assistant'){
      const written=normalize(eventText)
      const partNorm=normalize(part.text)
      if(partNorm.startsWith(written)&&partNorm!==written){
        let offset=0,size=0
        for(const char of part.text){
          offset+=char.length
          size+=normalize(char).length
          if(size>=written.length)break
        }
        const tail=part.text.slice(offset).trimStart()
        if(tail){
          parts[i]={kind:'assistant',text:tail}
          return i
        }
      }
    }
    parts.splice(i,1)
    return i
  }
  if(sameActiveTurnBeforeAnchor&&parts.length>0){
    const priorTurn=records.slice(lastUserIdx+1,anchor+1)
    let priorAt=0
    for(const event of priorTurn){
      if(event.kind==='assistant'){
        const matchedIdx=consumeAssistant(event.text,priorAt)
        if(matchedIdx>=0)priorAt=matchedIdx
      }else if(event.kind==='start'&&confirmed){
        const ti=parts.findIndex((part,index)=>index>=priorAt&&part.kind==='tool'&&(!part.name||part.name.toLowerCase()===event.name?.toLowerCase()))
        if(ti>=0){priorAt=ti;parts.splice(ti,1)}
      }
    }
  }
  // 仅当末尾存在终结 end（其后不再有子智能体/后台任务触发的续写正文或工具）时才结束实时预览；
  // 中间过渡 end_turn 之后若已有新续写，继续对后续事件逐项对齐消费。
  let lastEndIdx=-1
  for(let k=round.length-1;k>=0;k--){
    if(round[k].kind==='end'){lastEndIdx=k;break}
  }
  const hasWorkAfterLastEnd=lastEndIdx>=0&&round.slice(lastEndIdx+1).some(
    e=>e.kind==='assistant'||e.kind==='start'||e.kind==='thinking',
  )
  let at=0,matchedReply=false
  for(let idx=0;idx<round.length;idx++){
    const event=round[idx]
    if(event.kind==='end'){
      if(!hasWorkAfterLastEnd && idx===lastEndIdx && (submitted>=0||matchedReply||!preview.active))return
      continue
    }
    if(event.kind==='assistant'){
      const matchedIdx=consumeAssistant(event.text,at)
      if(matchedIdx>=0){
        matchedReply=true
        if(matchedIdx>=at)at=matchedIdx
      }
      continue
    }
    if(event.kind==='start'&&confirmed){
      const i=parts.findIndex((part,index)=>index>=at&&part.kind==='tool'&&(!part.name||part.name.toLowerCase()===event.name?.toLowerCase()))
      if(i>=0){
        at=i
        parts.splice(i,1)
      }
    }
  }
  if(!preview.active&&parts.length===0&&!preview.thinking&&!preview.status)return
  return parts
}

export function filterDuplicateLiveAssistantParts(
  parts:readonly PreviewPart[],
  existingTurnEvents?:readonly ConversationEvent[],
):Array<Extract<PreviewPart,{kind:'assistant'}>> {
  const existingAssistant=existingTurnEvents?.filter(e=>e.kind==='assistant'&&e.text.trim().length>0)??[]
  const out:Array<Extract<PreviewPart,{kind:'assistant'}>>=[]
  for(const part of parts){
    if(part.kind!=='assistant')continue
    if(!part.text.trim())continue
    const partStripped=stripMarkdown(part.text)
    if(existingAssistant.some(ev=>{
      const evStripped=stripMarkdown(ev.text)
      return partStripped===evStripped||(partStripped.length<=evStripped.length&&assistantComparable(part.text,ev.text))
    })){
      continue
    }
    const prev=out.at(-1)
    if(prev&&assistantComparable(prev.text,part.text)&&stripMarkdown(part.text).length<=stripMarkdown(prev.text).length){
      continue
    }
    out.push(part)
  }
  return out
}
