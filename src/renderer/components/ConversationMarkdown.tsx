import {memo} from 'react'
import type {Reference} from '../../shared/conversation'
import ChatMarkdown from './ChatMarkdown'
import type {DeliveryReference} from './fileReference'

interface Props {
  value:string;root:string;cwd:string;source?:string;references?:DeliveryReference[]
  open:(ref:DeliveryReference,source:string)=>void
  canLink?:(ref:Reference)=>boolean;linkVersion?:number
  ptyId?:number;directoryKey?:string;connected?:boolean
}

// 分页追加及其他面板状态变化时，已解析过的正文继续复用。
export default memo(function ConversationMarkdown({value,root,cwd,source='',references,open,canLink,linkVersion,ptyId,directoryKey,connected}:Props){
  return <ChatMarkdown value={value} ctx={{root,cwd,canLink,linkVersion,ptyId,directoryKey,connected,open:ref=>{
    const matched=references?.find(candidate=>candidate.root===ref.root&&candidate.path===ref.path)
    open({...ref,alternatives:matched?.alternatives,siblingCandidates:matched?.siblingCandidates},source)
  }}}/>
})
