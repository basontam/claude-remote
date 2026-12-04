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
export async function prepareGuide(item:QueuedItem,log:string,offset:number,process:string):Promise<QueuedItem> {
  const hash=cryptoFramework.createMd('SHA256');
  await hash.update({data:new util.TextEncoder().encodeInto(item.text.replace(/\r\n?/g,'\n'))});
  const bytes=(await hash.digest()).data;
  return {id:item.id,text:item.text,uncertain:false,guide:'writing',log:log,offset:offset,process:process,
    digest:Array.from(bytes).map((b:number) => b.toString(16).padStart(2,'0')).join('')};
}
export function reconcileGuides(saved:QueuedItem[],events:Message[],log:string,process:string):QueuedItem[] {
  let next=saved;
  for (const event of events) {
    if (!['native_queued','queued_command','user_message'].includes(event.history || '') || event.logOffset===undefined) continue;
    const receipt=event.nativeQueue;
    const item=next.find((v:QueuedItem) => !!v.guide && v.log===log && v.process===process && event.logOffset! >= (v.offset ?? Infinity)
      && (!v.commandId || !receipt?.commandId || v.commandId===receipt.commandId)
      && (!v.deliveryId || !receipt?.deliveryId || v.deliveryId===receipt.deliveryId)
      && (event.historyDigest ? v.digest===event.historyDigest : (event.historyText ?? event.text).replace(/\r\n?/g,'\n')===v.text));
    if (!item) continue;
    if (event.history==='native_queued') {
      const ack=withGuideState(item,'accepted'); ack.commandId=receipt?.commandId; ack.deliveryId=receipt?.deliveryId;
      next=next.map((v:QueuedItem) => v.id===item.id ? ack : v);
    } else next=next.filter((v:QueuedItem) => v.id!==item.id);
  }
  return next;
}
