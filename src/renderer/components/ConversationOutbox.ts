import type {ConversationEvent,ConversationHistoryUpdate} from '../../shared/conversation'

export interface OutgoingMessage {
  id:number
  text:string
  identity:string
  queued:boolean
  waited?:boolean
  state:'waiting'|'offline-waiting'|'editing'|'writing'|'awaiting'|'native-queued'|'received'|'uncertain'|'refused'
  after:number
  offlineAt?:number
  forceToken?:string
  editText?:string
  cursor?:{identity:string;offset:number}
  userId?:string
  busySince?:number
  digest?:string
  commandId?:string
  deliveryId?:string
}

// 只用于合并展示。CLI 自动折行增加的换行不属于原文，绝不据此确认送达或清空输入。
export function terminalDraftOwner(items:readonly OutgoingMessage[],identity:string|undefined,draft?:string){
  if(!identity||!draft)return
  const rows=draft.split('\n')
  return items.find(item=>{
    if(item.identity!==identity||!['writing','awaiting','uncertain'].includes(item.state))return false
    const text=item.text.replace(/\r\n?/g,'\n')
    let offset=0
    for(const [i,row] of rows.entries()){
      // 终端在空格处软折行时，上一行的行尾分隔符可能已被裁掉。
      if(i>0 && row && !row.startsWith(' ') && text[offset]===' ' && text.startsWith(row,offset+1))offset++
      if(!text.startsWith(row,offset)||(!row&&text[offset]!=='\n'))return false
      offset+=row.length
      if(text[offset]==='\n')offset++
    }
    return offset===text.length
  })
}

// 展示层与发件箱使用同一回执规则。只有正式记录能确认送达，不凭终端片段或前缀猜测。
export function matchesReceipt(item:OutgoingMessage,user:ConversationEvent){
  const command=user.nativeQueue
  if(item.commandId&&command?.commandId&&item.commandId!==command.commandId)return false
  if(item.deliveryId&&command?.deliveryId&&item.deliveryId!==command.deliveryId)return false
  if(user.historyDigest!==undefined)return user.historyDigest===item.digest
  return (user.historyText??user.text).replace(/\r\n?/g,'\n')===item.text.replace(/\r\n?/g,'\n')
}

// 串行写同一个终端。远端排队、实际收到用户消息、完成回合分别由不同回执确认。
export class ConversationOutbox {
  private sequence=0
  private listeners=new Set<()=>void>()
  private cursor?:{identity:string;offset:number;complete:boolean;connection?:string}
  private lastWrite=0
  private accepted=new Set<string>()
  private receiptTimer?:ReturnType<typeof setTimeout>
  private snapshot:{items:OutgoingMessage[];receipt:string;baseline?:string;writer?:number}={items:[],receipt:''}
  get=()=>this.snapshot
  subscribe=(listener:()=>void)=>{this.listeners.add(listener);return ()=>{this.listeners.delete(listener)}}
  private publish(items:OutgoingMessage[],receipt=this.snapshot.receipt){
    this.snapshot={...this.snapshot,items,receipt,baseline:this.cursor?.complete?this.cursor.connection:undefined}
    for(const notify of this.listeners)notify()
  }
  private change(id:number,patch:Partial<OutgoingMessage>){
    this.publish(this.snapshot.items.map(item=>item.id===id?{...item,...patch}:item))
  }
  enqueue(text:string,identity:string,busy:boolean){
    const items=this.snapshot.items
    if(!items.length)this.accepted.clear()
    const id=++this.sequence
    const waited=items.some(item=>item.state!=='received')
    this.publish([...items,{id,text,identity,queued:busy||waited,waited,state:'waiting',after:Date.now()}],'')
    return id
  }
  enqueueOffline(text:string,identity=''){
    const items=this.snapshot.items
    if(!items.length)this.accepted.clear()
    const id=++this.sequence
    const now=Date.now()
    this.publish([...items,{id,text,identity,queued:true,waited:true,state:'offline-waiting',after:now,offlineAt:now}],'')
    return id
  }
  /**
   * SSH 重连恢复后处理离线待发消息：
   * - 60 秒内且同一会话身份 -> 自动转为 waiting 有序发出；
   * - 超过 60 秒或身份变化 -> 转为 refused 由用户确认后重试，防止误发过时指令。
   */
  reconcileReconnect(identity:string,now=Date.now(),maxAutoResumeMs=60000){
    if(!identity)return
    const needsReconcile=this.snapshot.items.some(item=>
      item.state==='offline-waiting' || (item.state==='waiting' && item.identity && item.identity!==identity),
    )
    if(!needsReconcile)return
    const next=this.snapshot.items.map(item=>{
      if(item.state==='offline-waiting'){
        const sameIdentity=!item.identity || item.identity===identity
        const fresh=item.offlineAt!=null && now-item.offlineAt<=maxAutoResumeMs
        if(sameIdentity && fresh){
          return {...item,identity,state:'waiting' as const,after:now,offlineAt:undefined}
        }
        return {...item,identity,state:'refused' as const,after:now,offlineAt:undefined}
      }
      if(item.state==='waiting' && item.identity && item.identity!==identity){
        return {...item,identity,state:'refused' as const,forceToken:undefined,after:now}
      }
      return item
    })
    this.publish(next)
  }
  next(){
    const {writer,items}=this.snapshot
    if(writer)return
    // 已交给 CLI 的消息保留回执跟踪，不重复粘贴，也不阻止用户主动插话。
    const forced=items.find(item=>item.state==='waiting'&&item.forceToken)
    if(forced)return forced
    if(items.some(item=>['awaiting','uncertain','native-queued'].includes(item.state)))return
    const first=items.find(item=>item.state!=='received')
    return first?.state==='waiting'?first:undefined
  }
  requestImmediate(identity:string,token:string){
    const pending=(item:OutgoingMessage)=>item.identity===identity&&item.state==='waiting'&&!item.forceToken
    if(!this.snapshot.items.some(pending))return false
    const after=Date.now()
    this.publish(this.snapshot.items.map(item=>pending(item)?{...item,forceToken:token,after}:item))
    return true
  }
  queueBeforeSteer(item:OutgoingMessage){
    return !!item.forceToken&&this.snapshot.items.some(other=>other.id>item.id&&other.state==='waiting'&&
      other.identity===item.identity&&other.forceToken===item.forceToken)
  }
  edit(id:number){
    const item=this.snapshot.items.find(entry=>entry.id===id)
    if(item?.state==='waiting'||item?.state==='offline-waiting'||item?.state==='refused')
      this.change(id,{state:'editing',editText:item.text,forceToken:undefined})
  }
  updateEdit(id:number,text:string){
    if(this.snapshot.items.some(item=>item.id===id&&item.state==='editing'))this.change(id,{editText:text})
  }
  submitEdit(id:number,offline=false,identity?:string){
    const item=this.snapshot.items.find(entry=>entry.id===id)
    const text=item?.editText?.trim().replace(/\r\n?/g,'\n')
    if(item?.state!=='editing'||!text)return false
    const waited=this.snapshot.items.some(entry=>entry.id<id&&entry.state!=='received')
    const now=Date.now()
    // 占位始终留在原处。若后项的立即送出尚未开始，恢复前项时撤销过期的送出意图。
    this.publish(this.snapshot.items.map(entry=>entry===item?
      {...item,identity:(!offline&&identity)?identity:item.identity,state:offline?'offline-waiting':'waiting',queued:true,waited,text,editText:undefined,after:now,...(offline?{offlineAt:now}:{offlineAt:undefined})}:
      entry.id>id&&entry.state==='waiting'&&entry.forceToken?{...entry,forceToken:undefined}:entry),'')
    return true
  }
  begin(id:number,identity:string,nativeBusy=false){
    const item=this.next()
    if(item?.id!==id||item.identity!==identity||!this.cursor?.complete)return false
    if(nativeBusy&&!item.forceToken)return false
    // 很短的回复可能没有回合结束记录。新取得的空闲终端和已收件记录足以继续。
    this.snapshot={...this.snapshot,items:this.snapshot.items.filter(previous=>previous.state!=='received')}
    this.snapshot={...this.snapshot,writer:id}
    this.change(id,{state:'writing',cursor:{identity:this.cursor.identity,offset:this.cursor.offset}})
    return true
  }
  observeBusy(id:number){
    const item=this.snapshot.items.find(item=>item.id===id)
    if(item&&!item.busySince&&['awaiting','writing','received','native-queued'].includes(item.state))this.change(id,{busySince:Date.now()})
  }
  observeQueueWait(id:number,sampledAt:number){
    const item=this.snapshot.items.find(item=>item.id===id)
    if(item?.state==='waiting'&&!item.waited&&!item.forceToken&&sampledAt>=item.after)
      this.change(id,{queued:true,waited:true})
  }
  finishIdle(id:number){
    const item=this.snapshot.items.find(item=>item.id===id)
    if(item?.userId&&item.busySince){
      this.lastWrite=Date.now()
      this.publish(this.snapshot.items.filter(item=>item.id!==id))
    }
  }
  threshold(item:OutgoingMessage){return Math.max(this.lastWrite,item.queued||item.forceToken?item.after:0)}
  async prepareLongMessage(id:number,text:string){
    if(text.length<=64000)return true
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text.replace(/\r\n?/g,'\n')))
    if(!this.snapshot.items.some(item=>item.id===id&&item.state==='writing'))return false
    this.change(id,{digest:Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('')})
    return true
  }
  written(id:number,result:'written'|'unavailable'|'uncertain'){
    if(this.snapshot.writer===id)this.snapshot={...this.snapshot,writer:undefined}
    this.lastWrite=Date.now()
    const item=this.snapshot.items.find(item=>item.id===id)
    if(item?.state!=='writing'){this.publish(this.snapshot.items);return}
    if(result==='unavailable')this.refuse(id)
    else if(result==='uncertain')this.stopBatch(id,{state:'uncertain'})
    else this.change(id,{state:'awaiting'})
  }
  unconfirmed(id:number){
    const item=this.snapshot.items.find(item=>item.id===id)
    if(item&&['writing','awaiting'].includes(item.state))this.change(id,{state:'uncertain'})
  }
  private stopBatch(id:number,patch:Partial<OutgoingMessage>){
    // 前一条发送失败后，后续消息留在本地，不能绕过失败项单独触发插话。
    this.publish(this.snapshot.items.map(item=>item.id===id?{...item,...patch}:
      item.state==='waiting'&&item.forceToken?{...item,forceToken:undefined}:item))
  }
  refuse(id:number){this.stopBatch(id,{state:'refused',cursor:undefined,busySince:undefined,digest:undefined})}
  retry(id:number){
    const item=this.snapshot.items.find(item=>item.id===id)
    if(item?.state==='refused'&&item.text)this.change(id,{state:'waiting',after:Date.now(),forceToken:undefined,
      waited:this.snapshot.items.some(entry=>entry.id<id&&entry.state!=='received')})
  }
  remove(id:number){
    const item=this.snapshot.items.find(item=>item.id===id)
    if(item && ['waiting','offline-waiting','editing','refused','uncertain','awaiting'].includes(item.state)){
      if(item.state==='uncertain'||item.state==='awaiting')this.lastWrite=Date.now()
      this.publish(this.snapshot.items.filter(item=>item.id!==id))
    }
  }
  history(update:ConversationHistoryUpdate,identity:string){
    this.cursor={identity:update.identity,offset:update.offset,complete:update.complete&&!update.more,connection:update.connection}
    let items=this.snapshot.items
    let deliveredFromQueue=false
    if(update.mode==='created' && update.previousIdentity==='absent:'+update.session){
      items=items.map(item=>item.cursor?.identity===update.previousIdentity&&item.identity===identity?
        {...item,cursor:{identity:update.identity,offset:0}}:item)
    }
    if(update.mode!=='baseline')for(const event of update.events){
      const user=event.user
      const offset=user.logOffset??update.fromOffset
      if(event.type==='turn-ended'){
        const found=items.find(item=>item.userId===user.id && item.identity===identity && item.cursor?.identity===update.identity)
        if(found){items=items.filter(item=>item!==found);this.lastWrite=Date.now()}
        continue
      }
      const native=event.type==='native-queued'
      const key=JSON.stringify([update.identity,event.type,user.id])
      if(this.accepted.has(key))continue
      const command=user.nativeQueue
      const candidates=items.filter(item=>item.cursor && item.identity===identity&&item.cursor.identity===update.identity&&
        offset>=item.cursor.offset && (item.state==='writing'||item.state==='awaiting'||item.state==='uncertain'||!native&&item.state==='native-queued') &&
        matchesReceipt(item,user))
      const found=candidates.find(item=>item.commandId&&item.commandId===command?.commandId||
        item.deliveryId&&item.deliveryId===command?.deliveryId)??candidates[0]
      if(!found)continue
      this.accepted.add(key)
      items=items.map(item=>item===found?{...item,state:native?'native-queued':'received',userId:native?undefined:user.id,
        commandId:command?.commandId??item.commandId,deliveryId:command?.deliveryId??item.deliveryId}:item)
      if(!native&&(found.waited||found.state==='native-queued'||user.history==='queued_command'))deliveredFromQueue=true
    }
    if(deliveredFromQueue){
      clearTimeout(this.receiptTimer)
      this.receiptTimer=setTimeout(()=>{if(this.snapshot.receipt)this.publish(this.snapshot.items,'')},4000)
    }
    if(items!==this.snapshot.items || this.snapshot.baseline!==(this.cursor.complete?update.connection:undefined))
      this.publish(items,deliveredFromQueue?'排队消息已发送':this.snapshot.receipt)
  }
}
