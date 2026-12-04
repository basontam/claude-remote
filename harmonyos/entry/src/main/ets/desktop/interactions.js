import {activeAgentLabel} from './agentActivity';
import {groupConversationRecords,isTurnCompleted,partitionTurnBlocks,summarizeWorkProcess} from './conversationWork';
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
  for (const e of events) {
    if (e.kind==='assistant' && e.text) text=e.text;
    else if (e.kind==='thinking') action='正在思考';
    else if (e.kind==='start') {
      const label=e.name || '工具';
      action=e.text && e.text!==label ? label+' · '+e.text : label;
      tools.set(e.tool,action);
    } else if (e.kind==='result' && tools.has(e.tool)) {
      action=(e.failed ? '失败 · ' : '已完成 · ')+tools.get(e.tool);
    } else if (e.kind==='agent' && ['completed','failed','stopped'].includes(e.agent?.phase)) {
      action={completed:'子 Agent 已完成',failed:'子 Agent 执行失败',stopped:'子 Agent 已停止'}[e.agent.phase];
    }
  }
  const line=value=>value.trim().replace(/\s+/g,' ').slice(0,240);
  return {id:'live:'+id,kind:'live-work',text:line(text) || 'Claude 正在工作',detail:line(action)};
}

export function conversationRows(records, active, autoCollapse, overrides) {
  const {turns,results,endedTurns,endTimes} = groupConversationRecords(records);
  const rows=[];
  const agentLabel=activeAgentLabel(records);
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
    const completed=isTurnCompleted({turn,turnIndex,totalTurns:turns.length,ended:endedTurns.has(id),results,hasLiveActivity:active && !endedTurns.has(id)});
    const blocks=commandBlocks(turn);
    if (active && turnIndex===turns.length-1 && !endedTurns.has(id) && !blocks.some(b=>b.type==='command-divider')) {
      append(blocks.filter(b=>b.type==='event' && (b.event.kind==='user' || b.event.kind==='notice')));
      hasLiveWork=true;
      rows.push({...liveWork(records.slice(records.indexOf(turn[0])),id),agentLabel});
      return;
    }
    const part=partitionTurnBlocks(blocks,results);
    append(part.leading);
    if(part.collapsible){
      const summary=summarizeWorkProcess(part.process,results,endTimes.get(id));
      const open=overrides[id] ?? (!autoCollapse || !completed);
      rows.push({id:'process:'+id,kind:'process',turnId:id,expanded:open,text:summary.headline+(summary.durationLabel?' · '+summary.durationLabel:'')});
      append(open ? part.process : part.process.filter(b=>b.type==='event' && b.event.kind==='user'));
      append(part.final);
    }
  });
  if (agentLabel && !hasLiveWork) rows.push({id:'live:agents:background',kind:'live-agents',text:agentLabel});
  return rows;
}
