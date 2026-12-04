export const syncStorageKey='ttmux.workbench.v1'
export function savedSessionPair(host:string,sessionId?:string):{local:string;remote:string}|undefined{
  if(!sessionId)return
  try{
    const pair=JSON.parse(localStorage.getItem(syncStorageKey)||'{}').pairs?.[JSON.stringify([host,sessionId])]
    if(typeof pair?.local==='string'&&typeof pair.remote==='string'&&pair.local&&pair.remote)return pair
  }catch{}
}
