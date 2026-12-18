import { Message } from '../desktop/interactions';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';
export interface QueuedItem { id: string; text: string; uncertain: boolean; guide?:string; log?:string; offset?:number; process?:string;
  digest?:string; commandId?:string; deliveryId?:string }
export function newItem(text: string): QueuedItem {
  return {id:util.generateRandomUUID(),text:text,uncertain:false};
}
export function restoreQueue(json: string): QueuedItem[] {
  const saved = JSON.parse(json || '[]') as (string | QueuedItem)[];
  return saved.map((item: string | QueuedItem) => typeof item === 'string' ? newItem(item) : item.guide === 'writing' ? withGuideState(item,'uncertain') : item);
}

export function withGuideState(item:QueuedItem,phase:string):QueuedItem {
  return {id:item.id,text:item.text,uncertain:phase==='uncertain',guide:phase,log:item.log,offset:item.offset,process:item.process,
    digest:item.digest,commandId:item.commandId,deliveryId:item.deliveryId};
}
export async function messageDigest(text:string):Promise<string> {
  const hash=cryptoFramework.createMd('SHA256');
  await hash.update({data:new util.TextEncoder().encodeInto(text.replace(/\r\n?/g,'\n'))});
  const bytes=(await hash.digest()).data;
  return Array.from(bytes).map((b:number) => b.toString(16).padStart(2,'0')).join('');
}
export async function prepareGuide(item:QueuedItem,log:string,offset:number,process:string):Promise<QueuedItem> {
  return {id:item.id,text:item.text,uncertain:false,guide:'writing',log:log,offset:offset,process:process,
    digest:await messageDigest(item.text)};
}
export function matchesReceipt(event:Message,text:string,digest?:string):boolean {
  return event.historyDigest!==undefined ? digest===event.historyDigest :
    (event.historyText ?? event.text).replace(/\r\n?/g,'\n')===text.replace(/\r\n?/g,'\n');
}
// Earlier snapshots lost the origin of task events. Re-read only affected
// transcripts, leaving ordinary quoted XML and the saved local queue intact.
export function needsTranscriptRefresh(records:Message[]):boolean {
  return records.some((m:Message) => m.kind==='user' && !!m.text &&
    ((!m.history && m.text.trimStart().startsWith('<task-notification>') && m.text.includes('<event>')) ||
      /^\r?\n\r?\n<pasted_content id="[a-fA-F0-9]{4}">\r?\n/.test(m.text)));
}
export function reconcileGuides(saved:QueuedItem[],events:Message[],log:string,process:string,sid:string=''):QueuedItem[] {
  let next=saved;
  for (const event of events) {
    if (!['native_queued','queued_command','user_message'].includes(event.history || '') || event.logOffset===undefined) continue;
    const receipt=event.nativeQueue;
    const item=next.find((v:QueuedItem) => !!v.guide && (v.log===log || (sid.length>0 && v.log==='absent:'+sid)) && v.process===process && event.logOffset! >= (v.offset ?? Infinity)
      && (!v.commandId || !receipt?.commandId || v.commandId===receipt.commandId)
      && (!v.deliveryId || !receipt?.deliveryId || v.deliveryId===receipt.deliveryId)
      && matchesReceipt(event,v.text,v.digest));
    if (!item) continue;
    if (event.history==='native_queued') {
      const ack=withGuideState(item,'accepted'); ack.commandId=receipt?.commandId; ack.deliveryId=receipt?.deliveryId;
      next=next.map((v:QueuedItem) => v.id===item.id ? ack : v);
    } else next=next.filter((v:QueuedItem) => v.id!==item.id);
  }
  return next;
}
