export type AdvisorRequest =
  | {host:string; op:'read'|'options'}
  | {host:string; op:'save'; model:string|null; revision:string}

export interface AdvisorView {
  snapshot?:boolean
  supported:boolean
  reason:string
  scope?:string
  version?:string
  model?:string|null
  revision?:string
  choices?:string[]
  native?:string
}

export type AdvisorAPI = (request:AdvisorRequest)=>Promise<AdvisorView>
declare global {
  interface Window { ttmuxAdvisor:AdvisorAPI }
}
