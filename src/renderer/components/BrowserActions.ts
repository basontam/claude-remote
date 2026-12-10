import { createContext } from 'react'

export type BrowserTarget = {kind:'web'; url:string} | {
  kind:'html'; preview:{id:string; url:string; partition:string}; title:string; identity:string; showSource:()=>void
}
export type BrowserRequest = {seq:number; target?:BrowserTarget}
export type OpenBrowser = (sourcePaneId:number, target?:BrowserTarget)=>boolean
export const BrowserActions = createContext<((target?:BrowserTarget)=>boolean) | null>(null)
