import {mergeEvents,type ConversationEvent,type ConversationHistoryEvent,type ConversationHistoryUpdate,type TranscriptPage} from '../../shared/conversation'
import type {OutgoingMessage} from './ConversationOutbox'

export interface ConversationTimeline {
  records:ConversationEvent[]
  identity:string
  offset:number
  complete:boolean
  more:boolean
  before?:number
  // 只统计实时追加的可读正文，向前翻页不计为未读。
  liveCount:number
  epoch:number
}

export const emptyTimeline = (epoch=0):ConversationTimeline =>
  ({records:[],identity:'',offset:0,complete:false,more:false,liveCount:0,epoch})

function readable(event:ConversationEvent){
  return event.kind==='user'||event.kind==='assistant'||event.kind==='start'||event.kind==='notice'
}

export function applyTail(history:ConversationTimeline,page:TranscriptPage):ConversationTimeline{
  const reset=page.reset||history.identity!==page.identity
  const records=mergeEvents(history.records,reset===page.reset?page:{...page,reset})
  const complete=page.complete??!page.more
  const before=reset||page.before!==undefined?page.before:history.before
  const liveCount=reset?0:history.liveCount+records.slice(history.records.length).filter(readable).length
  if(!reset&&records===history.records&&history.offset===page.offset&&history.before===before&&history.complete===complete&&history.more===page.more)return history
  return {records,identity:page.identity,offset:page.offset,complete,more:page.more,before,liveCount,epoch:history.epoch+Number(reset)}
}

export function prependHistory(history:ConversationTimeline,before:number,page:TranscriptPage):ConversationTimeline|null{
  if(history.before!==before||page.identity!==history.identity||page.reset||
     typeof page.before!=='number'||!Number.isSafeInteger(page.before)||page.before<0||page.before>=before)return null
  const seen=new Set(history.records.map(event=>event.id))
  const older=page.events.filter(event=>!seen.has(event.id)&&!!seen.add(event.id))
  return {...history,before:page.before,records:older.length?[...older,...history.records]:history.records}
}

// 每条用户输入只确认一次，同一轮的两种结束记录只消费第一条。
export function collectHistoryEvents(user:ConversationEvent|undefined,records:ConversationEvent[],commands:ConversationEvent[]=[]){
  const events:ConversationHistoryEvent[]=[]
  for(const record of records){
    if(record.kind==='native-queue'&&record.history==='native_queued'){
      events.push({type:'native-queued',user:record})
    }else if(record.kind==='user'&&record.history==='queued_command'){
      commands=[...commands,record]
      events.push({type:'user-message',user:record})
    }else if(record.kind==='user'&&record.history==='user_message'){
      user=record
      events.push({type:'user-message',user})
    }else if(record.kind==='end'&&(record.history==='end_turn'||record.history==='turn_duration')){
      if(user)events.push({type:'turn-ended',user,end:record})
      for(const command of commands)events.push({type:'turn-ended',user:command,end:record})
      user=undefined
      commands=[]
    }
  }
  return {user,commands,events}
}

function trailingTurnEnded(records:readonly ConversationEvent[]):boolean{
  let ended=false
  for(const record of records){
    if(record.kind==='end'&&(record.history==='end_turn'||record.history==='turn_duration')){
      ended=true
    }else if(record.kind==='user'||record.kind==='start'||record.kind==='thinking'||(record.kind==='assistant'&&record.text.trim().length>0)){
      ended=false
    }
  }
  return ended
}

export function advanceHistory(history:ConversationTimeline,page:TranscriptPage,user:ConversationEvent|undefined,firstRead:boolean,commands:ConversationEvent[]=[]){
  const next=applyTail(history,page),reset=next.epoch!==history.epoch
  const records=next.records===history.records?[]:next.records.slice(reset?0:history.records.length)
  const current=collectHistoryEvents(reset?undefined:user,records,reset?[]:commands)
  const created=reset&&!page.reset&&page.created&&history.identity.startsWith('absent:')
  const shouldNotify=firstRead||reset||current.events.length>0||next.offset!==history.offset||
    next.complete!==history.complete||next.more!==history.more
  const update:Omit<ConversationHistoryUpdate,'pty'|'pane'|'session'|'connection'>|undefined=shouldNotify?
    {mode:created?'created':reset?'baseline':'delta',identity:next.identity,previousIdentity:history.identity,
      fromOffset:reset?page.before??0:history.offset,offset:next.offset,complete:next.complete,more:next.more,
      events:reset&&!created?[]:current.events}:undefined
  const ended=current.events.at(-1)?.type==='turn-ended'||trailingTurnEnded(records)
  return {next,reset,user:current.user,commands:current.commands,update,ended}
}

export function pendingConversationMessage(head:(OutgoingMessage&{digest?:string})|undefined,timeline:ConversationTimeline,session?:string){
  if(!head||head.state==='received'||head.state==='refused'||head.state==='editing'||head.state==='offline-waiting'||head.state==='waiting'&&head.queued)return undefined
  const cursor=head.cursor
  if(!cursor||cursor.identity!==timeline.identity&&cursor.identity!=='absent:'+session)return head
  const text=head.text.replace(/\r\n?/g,'\n')
  const arrived=timeline.records.some(record=>(record.history==='user_message'||record.history==='queued_command')&&
    record.logOffset!==undefined&&record.logOffset>=cursor.offset&&
    (record.historyDigest!==undefined?record.historyDigest===head.digest:
      (record.historyText??record.text).replace(/\r\n?/g,'\n')===text))
  return arrived?undefined:head
}

/**
 * 异步乐观展示：会话模式下用户按下回车后，消息视觉上立即进入对话流，
 * 不再停留在输入框上方等待远端回执；一旦远端 .jsonl 日志同步到位自动无感去重衔接。
 */
export function optimisticConversationMessages(
  items: readonly (OutgoingMessage & { digest?: string })[] | undefined,
  timeline: ConversationTimeline,
  session?: string,
): OutgoingMessage[] {
  if (!items?.length) return []
  const result: OutgoingMessage[] = []
  for (const item of items) {
    if (item.state === 'received' || item.state === 'refused' || item.state === 'editing') continue
    const cursor = item.cursor
    if (cursor && (cursor.identity === timeline.identity || cursor.identity === 'absent:' + session)) {
      const text = item.text.replace(/\r\n?/g, '\n')
      const arrived = timeline.records.some(
        record =>
          (record.history === 'user_message' || record.history === 'queued_command') &&
          record.logOffset !== undefined &&
          record.logOffset >= cursor.offset &&
          (record.historyDigest !== undefined
            ? record.historyDigest === item.digest
            : (record.historyText ?? record.text).replace(/\r\n?/g, '\n') === text),
      )
      if (arrived) continue
    }
    result.push(item)
  }
  return result
}

export interface ConversationBookmark {id?:string;relativeTop:number;scrollTop:number;scrollHeight:number}

export function captureBookmark(scroller:HTMLElement):ConversationBookmark{
  const top=scroller.getBoundingClientRect().top
  for(const article of scroller.querySelectorAll<HTMLElement>('[data-chat-event]')){
    const bounds=article.getBoundingClientRect()
    if(bounds.bottom>top)return {id:article.dataset.chatEvent,relativeTop:bounds.top-top,
      scrollTop:scroller.scrollTop,scrollHeight:scroller.scrollHeight}
  }
  return {relativeTop:0,scrollTop:scroller.scrollTop,scrollHeight:scroller.scrollHeight}
}

export function restoreBookmark(scroller:HTMLElement,bookmark:ConversationBookmark,nodes:Map<string,HTMLElement>){
  const anchor=bookmark.id?nodes.get(bookmark.id):undefined
  if(anchor&&scroller.contains(anchor)){
    scroller.scrollTop+=anchor.getBoundingClientRect().top-scroller.getBoundingClientRect().top-bookmark.relativeTop
  }else{
    scroller.scrollTop=bookmark.scrollTop+(bookmark.id?scroller.scrollHeight-bookmark.scrollHeight:0)
  }
}

