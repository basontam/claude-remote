import {activeAgentLabel} from './agentActivity';
import {groupConversationRecords,partitionTurnBlocks,summarizeWorkProcess} from './conversationWork';
export {parseTerminalPromptLines,buildPromptKeystrokes} from './terminalPrompt';

import {parseLocalCommandEvent, formatLocalCommandDivider, formatCompactSummaryDivider} from './localCommand';

function commandBlocks(turn) {
  const blocks=[];
  for (let i=0;i<turn.length;i++) {
    const event=turn[i];
    const parsed=parseLocalCommandEvent(event);
    if (!parsed) { blocks.push({type:'event',event}); continue; }
    if (parsed.kind==='caveat') continue;
    let divider;
    if (parsed.kind==='command') {
      const next=turn[i+1] && parseLocalCommandEvent(turn[i+1]);
      const output=next?.kind==='stdout' || next?.kind==='stderr' ? next : undefined;
      if (output) i++;
      divider=formatLocalCommandDivider(parsed,output);
      const compact=turn[i+1] && parseLocalCommandEvent(turn[i+1]);
      if (compact?.kind==='compact') {
        i++;
        divider=divider || formatCompactSummaryDivider(compact,true);
        if (compact.summary) divider={...divider,detail:compact.summary};
      }
    } else if (parsed.kind==='compact') {
      divider=formatCompactSummaryDivider(parsed);
    } else {
      divider=formatLocalCommandDivider(undefined,parsed);
    }
    if (divider) blocks.push({type:'command-divider',divider,id:'cmd:'+event.id,revision:turn[i].id});
  }
  return blocks;
}

function liveWork(events,id) {
  let text='', action='等待 Claude 响应';
  const tools=new Map();
  const runningTools=[];
  for (const e of events) {
    if (e.kind==='assistant' && e.text) text=e.text;
    else if (e.kind==='thinking') action='正在思考';
    else if (e.kind==='start') {
      const label=e.name || '工具';
      action=e.text && e.text!==label ? label+' · '+e.text : label;
      if (e.tool) {
        tools.set(e.tool,action);
        runningTools.push(e.tool);
      }
    } else if (e.kind==='result' && tools.has(e.tool)) {
      const idx=runningTools.indexOf(e.tool);
      if (idx>=0) runningTools.splice(idx,1);
      if (runningTools.length>0) {
        action='正在执行 · '+tools.get(runningTools[runningTools.length-1]);
      } else {
        action=(e.failed ? '失败 · ' : '已完成 · ')+tools.get(e.tool);
      }
    } else if (e.kind==='agent' && ['completed','failed','stopped'].includes(e.agent?.phase)) {
      action={completed:'子 Agent 已完成',failed:'子 Agent 执行失败',stopped:'子 Agent 已停止'}[e.agent.phase];
    }
  }
  const line=value=>value.trim().replace(/\s+/g,' ').slice(0,240);
  return {id:'live:'+id,kind:'live-work',text:line(text) || 'Claude 正在工作',detail:line(action)};
}

function hasWorkBlock(block) {
  return block.type==='event' && (block.event.kind==='thinking' || block.event.kind==='start');
}

function partitionMobileTurn(blocks, results) {
  const part=partitionTurnBlocks(blocks,results);
  if (part.collapsible) return part;
  if (!blocks.some(hasWorkBlock)) return part;
  const bodyStart=blocks.findIndex(b=>b.type==='event' && (b.event.kind==='thinking' || b.event.kind==='start' || b.event.kind==='assistant'));
  if (bodyStart<0) return part;
  const leading=blocks.slice(0,bodyStart);
  const body=blocks.slice(bodyStart);
  let splitIdx=body.length;
  let sawFinalAssistant=false;
  while (splitIdx>0) {
    const candidate=body[splitIdx-1];
    if (candidate.type==='event' && candidate.event.kind==='assistant' && candidate.event.text.trim().length>0) {
      sawFinalAssistant=true;
      splitIdx--;
      continue;
    }
    if (!sawFinalAssistant && (candidate.type==='command-divider' || (candidate.type==='event' && (candidate.event.kind==='notice' || (candidate.event.kind==='assistant' && !candidate.event.text.trim()))))) {
      splitIdx--;
      continue;
    }
    break;
  }
  const process=body.slice(0,splitIdx);
  const final=body.slice(splitIdx);
  if (process.some(hasWorkBlock)) {
    return {collapsible:true,leading,process,final};
  }
  return part;
}

export function conversationRows(records, active, autoCollapse, overrides, backgroundLabel = '') {
  const {turns,results,endedTurns,endTimes} = groupConversationRecords(records);
  const rows=[];
  const agentLabel=activeAgentLabel(records);
  const bgLabel=[agentLabel, backgroundLabel && !agentLabel.includes(backgroundLabel) ? backgroundLabel : ''].filter(Boolean).join(' · ');
  let hasLiveWork=false;
  function append(blocks) {
    for(const block of blocks) {
      if (block.type==='command-divider') {
        const {label,detail,isError}=block.divider;
        rows.push({id:block.id,kind:'command-divider',text:label,detail,isError,revision:block.revision});
        continue;
      }
      const {event}=block;
      if(event.text || event.kind==='thinking') rows.push({...event,text:event.text || '思考内容已隐藏'});
      if(event.kind==='start' && results.get(event.tool)?.text) rows.push(results.get(event.tool));
    }
  }
  turns.forEach((turn,turnIndex)=>{
    const id=turn[0].id;
    const isLast=turnIndex===turns.length-1;
    const hasPendingTool=isLast && !endedTurns.has(id) && turn.some(e=>e.kind==='start' && (!e.tool || !results.has(e.tool)));
    const turnActive=(active || hasPendingTool) && isLast && !endedTurns.has(id);
    const blocks=commandBlocks(turn);
    if (turnActive && !blocks.some(b=>b.type==='command-divider')) {
      append(blocks.filter(b=>b.type==='event' && (b.event.kind==='user' || b.event.kind==='notice')));
      hasLiveWork=true;
      rows.push({...liveWork(records.slice(records.indexOf(turn[0])),id),agentLabel:bgLabel});
      return;
    }
    const part=partitionMobileTurn(blocks,results);
    append(part.leading);
    if(part.collapsible){
      const summary=summarizeWorkProcess(part.process,results,endTimes.get(id));
      const open=overrides[id] ?? !autoCollapse;
      const suffix=[summary.failedCount>0 ? summary.failedCount+' 项失败' : '', summary.durationLabel || ''].filter(Boolean).join(' · ');
      rows.push({id:'process:'+id,kind:'process',turnId:id,expanded:open,text:summary.headline+(suffix ? ' · '+suffix : '')});
      append(open ? part.process : part.process.filter(b=>b.type==='event' && b.event.kind==='user'));
      append(part.final);
    }
  });
  if (bgLabel && !hasLiveWork) rows.push({id:'live:agents:background',kind:'live-agents',text:bgLabel});
  return rows;
}
