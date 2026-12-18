import {activeAgentInfo,activeAgentRefs,activeBackgroundShellInfo} from './agentActivity';
import {groupConversationRecords,mergeContinuationTurns,partitionTurnBlocks,summarizeWorkProcess} from './conversationWork';
export {parseTerminalPromptLines,buildPromptKeystrokes} from './terminalPrompt';
export {activeAgentRefs};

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

function parseTs(value) {
  if (!value) return 0;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? ts : 0;
}

function parseTerminalShellCount(backgroundLabel) {
  if (!backgroundLabel) return 0;
  const m = /(\d+)\s*个后台(?:命令|终端)/.exec(backgroundLabel);
  if (m) return Number(m[1]) || 0;
  if (/后台(?:命令|终端)/.test(backgroundLabel)) return 1;
  return 0;
}

function buildFallbackPatch(before, after) {
  const oldStr = typeof before === 'string' ? before : '';
  const newStr = typeof after === 'string' ? after : '';
  if (!oldStr && !newStr) return '';
  const out = [];
  if (oldStr) {
    for (const ln of oldStr.split('\n').slice(0, 60)) out.push('-' + ln);
  }
  if (newStr) {
    for (const ln of newStr.split('\n').slice(0, 60)) out.push('+' + ln);
  }
  return out.join('\n');
}

function liveWork(events, id, backgroundLabel, results) {
  let text='', action='等待 Claude 响应';
  let turnStart=0;
  let lastEventTs=0;
  let lastEventId=id;
  let lastEventName='';
  const tools=new Map();
  const toolNames=new Map();
  const toolStarts=new Map();
  const runningTools=[];
  const steps=[];
  const processBlocks=[];
  const line=value=>value.trim().replace(/\s+/g,' ').slice(0,240);

  for (const e of events) {
    const ts=parseTs(e.time);
    if (ts && (!turnStart || ts < turnStart)) turnStart=ts;
    if (ts && ts >= lastEventTs) lastEventTs=ts;
    if (e.kind==='assistant' && e.text && e.text.trim()) {
      text=e.text;
      lastEventId=e.id;
      lastEventName='assistant';
      steps.push({id:e.id, name:'', text:e.text.trim(), command:'', running:false, failed:false, startedAt:ts || turnStart});
    } else if (e.kind==='monitor') {
      processBlocks.push({type:'event', event:e});
      steps.push({id:e.id,name:'后台监控',text:e.text,command:e.description || '后台监控',running:false,startedAt:ts});
    } else if (e.kind==='thinking') {
      processBlocks.push({type:'event', event:e});
      action='正在思考';
      lastEventId=e.id;
      lastEventName='thinking';
    } else if (e.kind==='start') {
      processBlocks.push({type:'event', event:e});
      const label=e.name || '工具';
      const summary=e.description || e.text;
      action=summary && summary!==label ? label+' · '+summary : label;
      lastEventId=e.tool || e.id;
      lastEventName=label;
      if (e.tool) {
        tools.set(e.tool, action);
        toolNames.set(e.tool, label);
        toolStarts.set(e.tool, ts || turnStart);
        runningTools.push(e.tool);
      }
      if (steps.length > 0 && !steps[steps.length - 1].command) {
        steps[steps.length - 1].name = label;
        steps[steps.length - 1].command = action;
        steps[steps.length - 1].running = true;
        steps[steps.length - 1].failed = false;
        if (ts) steps[steps.length - 1].startedAt = ts;
      } else {
        steps.push({id:e.tool || e.id, name:label, text:'', command:action, running:true, failed:false, startedAt:ts || turnStart});
      }
    } else if (e.kind==='result' && tools.has(e.tool)) {
      const idx=runningTools.indexOf(e.tool);
      if (idx>=0) runningTools.splice(idx,1);
      const startTs = toolStarts.get(e.tool) || 0;
      const dur = ts && startTs && ts >= startTs ? ts - startTs : 0;
      const rawDetail = (e.text || e.patch || '').trim();
      const detail = rawDetail ? (rawDetail.length > 900 ? rawDetail.slice(0, 900) + '\n…' : rawDetail) : '';
      for (let i=steps.length-1; i>=0; i--) {
        if ((steps[i].id === e.tool || steps[i].command === tools.get(e.tool)) && steps[i].running) {
          steps[i].running = false;
          steps[i].failed = !!e.failed;
          if (detail) steps[i].detail = detail;
          if (ts) steps[i].finishedAt = ts;
          if (dur > 0) steps[i].durationMs = dur;
          break;
        }
      }
      if (runningTools.length>0) {
        const activeTool = runningTools[runningTools.length-1];
        action='正在执行 · '+tools.get(activeTool);
        lastEventId=activeTool;
        lastEventName=toolNames.get(activeTool) || '';
      } else {
        action=(e.failed ? '失败 · ' : '已完成 · ')+tools.get(e.tool);
        lastEventId='after:'+e.tool;
        lastEventName='thinking';
      }
    } else if (e.kind==='agent' && ['completed','failed','stopped'].includes(e.agent?.phase)) {
      action={completed:'子 Agent 已完成',failed:'子 Agent 执行失败',stopped:'子 Agent 已停止'}[e.agent.phase];
      lastEventId=e.id;
      lastEventName='Agent';
    }
  }

  const workSummary = processBlocks.length > 0 && results ? summarizeWorkProcess(processBlocks, results) : undefined;
  let runningCmd='';
  let cmdStartedAt=0;
  let activeToolId=lastEventId;
  let activeToolName=lastEventName;
  if (runningTools.length > 0) {
    const activeTool = runningTools[runningTools.length - 1];
    runningCmd = tools.get(activeTool) || '';
    cmdStartedAt = toolStarts.get(activeTool) || turnStart;
    activeToolId = activeTool;
    activeToolName = toolNames.get(activeTool) || '';
  } else if (backgroundLabel) {
    runningCmd = backgroundLabel;
    cmdStartedAt = lastEventTs || turnStart;
    activeToolId = 'bg:' + backgroundLabel;
    activeToolName = 'Agent';
  } else {
    runningCmd = action === '等待 Claude 响应' ? '' : action;
    cmdStartedAt = lastEventTs || turnStart;
  }

  // Keep up to the most recent 40 steps so tapping to expand shows completed and running work.
  const recentSteps = steps.slice(-40).map((s, idx, arr) => ({
    ...s,
    running: s.running || (idx === arr.length - 1 && runningTools.length === 0 && !backgroundLabel && !s.command),
  }));

  return {
    id:'live:'+id,
    kind:'live-work',
    text:line(text) || 'Claude 正在工作',
    detail:line(action),
    runningCmd:line(runningCmd),
    activeToolId:activeToolId,
    activeToolName:activeToolName,
    cmdStartedAt:cmdStartedAt,
    startedAt:turnStart,
    summaryHeadline:workSummary && (workSummary.totalTools > 0 || processBlocks.some(b=>b.event.kind==='monitor')) ? workSummary.headline : '',
    failedCount:workSummary ? workSummary.failedCount : 0,
    liveSteps:recentSteps,
  };
}

function hasWorkBlock(block) {
  return block.type==='event' && (block.event.kind==='thinking' || block.event.kind==='start');
}

function blockHasEventId(block, eventId) {
  if (!eventId) return false;
  return block.type === 'event' && block.event.id === eventId;
}

function partitionMobileTurn(blocks, results, finalPhaseStartId) {
  const part=partitionTurnBlocks(blocks,results,finalPhaseStartId);
  if (part.collapsible) return part;
  if (!blocks.some(hasWorkBlock) && !finalPhaseStartId) return part;
  const bodyStart=blocks.findIndex(b=>b.type==='event' && (b.event.kind==='thinking' || b.event.kind==='start' || b.event.kind==='assistant'));
  if (bodyStart<0) return part;
  const leading=blocks.slice(0,bodyStart);
  const body=blocks.slice(bodyStart);
  let splitIdx=body.length;
  let sawFinalAssistant=false;
  let sawNonSummaryFinal=false;
  while (splitIdx>0) {
    if (sawFinalAssistant && finalPhaseStartId && splitIdx < body.length && blockHasEventId(body[splitIdx], finalPhaseStartId)) {
      break;
    }
    const candidate=body[splitIdx-1];
    if (candidate.type==='event' && candidate.event.kind==='assistant' && candidate.event.text.trim().length>0) {
      if (sawNonSummaryFinal && candidate.event.thinkingSummary) {
        break;
      }
      sawFinalAssistant=true;
      if (!candidate.event.thinkingSummary) sawNonSummaryFinal=true;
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
  if (process.some(hasWorkBlock) || (sawFinalAssistant && splitIdx > 0 && Boolean(finalPhaseStartId))) {
    return {collapsible:true,leading,process,final};
  }
  return part;
}

function computeTurnStats(turnEvents, results, endTime, endDurationMs = 0) {
  let minTs=Infinity, maxTs=0;
  const byMessage=new Map();
  let anonIdx=0;
  const touch=(ts)=>{ if (ts>0) { if (ts<minTs) minTs=ts; if (ts>maxTs) maxTs=ts; } };
  const addUsage=(u)=>{
    if (!u || typeof u !== 'object') return;
    const total=(u.input || 0) + (u.output || 0) + (u.cacheCreate || 0) + (u.cacheRead || 0);
    if (total <= 0) return;
    const key = u.messageId || ('anon:' + String(anonIdx++));
    const prev = byMessage.get(key) || 0;
    if (total > prev) byMessage.set(key, total);
  };
  for (const e of turnEvents) {
    touch(parseTs(e.time));
    addUsage(e.usage);
    if (e.tool && results) {
      const res = results.get(e.tool);
      if (res) {
        touch(parseTs(res.time));
        addUsage(res.usage);
      }
    }
  }
  if (endTime) touch(parseTs(endTime));
  let totalTokens=0;
  for (const v of byMessage.values()) totalTokens += v;
  const explicitDuration = typeof endDurationMs === 'number' && Number.isFinite(endDurationMs) && endDurationMs > 0 ? endDurationMs : 0;
  const durationMs = explicitDuration > 0 ? explicitDuration : (Number.isFinite(minTs) && maxTs >= minTs ? maxTs - minTs : 0);
  if (!maxTs && !durationMs && !totalTokens) return undefined;
  return {finishedAt:maxTs, durationMs, totalTokens};
}

// 仅在恢复缓存时定位首屏。后续追加不移动窗口，后台任务仍按完整记录归属。
export function initialTurnIndex(records) {
  return Math.max(0, mergeContinuationTurns(groupConversationRecords(records)).length - 6);
}

export function conversationRows(records, active, autoCollapse, overrides, backgroundLabel = '', terminalBusy = false, terminalIdle = false, hasPendingNewTurn = false, firstTurn = 0) {
  const grouped = groupConversationRecords(records);
  const {results} = grouped;
  const displayTurns = mergeContinuationTurns(grouped);
  const rows=[];
  const effectiveTerminalBg = terminalIdle ? '' : backgroundLabel;
  const agentInfo = activeAgentInfo(records, terminalIdle);
  const footerAgents = effectiveTerminalBg.match(/(?:(\d+)\s*个\s*)?后台子\s*Agent\s*运行中/i);
  const agentCount = Math.max(agentInfo?.count || 0, footerAgents ? Number(footerAgents[1] || 1) : 0);
  const shellInfo = terminalIdle ? null : activeBackgroundShellInfo(records);
  const termShellCount = parseTerminalShellCount(effectiveTerminalBg);
  const shellCount = Math.max(shellInfo ? shellInfo.count : 0, termShellCount);
  const shellLabel = shellInfo ? shellInfo.label : '';
  const liveShells = shellInfo && Array.isArray(shellInfo.items) ? shellInfo.items : [];
  const shellStartedAt = shellInfo ? shellInfo.startedAt : 0;
  const agentLabel = agentInfo ? agentInfo.label : '';
  const extraTermBg = effectiveTerminalBg &&
    !agentLabel.includes(effectiveTerminalBg) &&
    !(shellLabel && /后台(?:命令|终端)/.test(effectiveTerminalBg))
    ? effectiveTerminalBg
    : '';
  const bgLabel = [agentLabel, shellLabel, extraTermBg].filter(Boolean).join(' · ');
  const liveAgents = agentInfo && Array.isArray(agentInfo.items) ? agentInfo.items : [];
  const hasActiveBg = Boolean(bgLabel) || shellCount > 0 || (agentInfo ? agentInfo.count > 0 : false);
  let hasLiveWork=false;

  function append(blocks, inProcess = false) {
    for(const block of blocks) {
      if (block.type==='command-divider') {
        const {label,detail,isError}=block.divider;
        rows.push({id:block.id,kind:'command-divider',text:label,detail,isError,revision:block.revision});
        continue;
      }
      const {event}=block;
      const res = event.kind==='start' && event.tool ? results.get(event.tool) : undefined;
      if(event.text || event.kind==='thinking' || event.kind==='start') {
        if (!inProcess && event.kind==='assistant' && event.text) {
          const prev = rows.length > 0 ? rows[rows.length - 1] : undefined;
          if (prev && prev.kind === 'assistant' && !prev.inProcess && prev.thinkingSummary===event.thinkingSummary && prev.text.trim()===event.text.trim()) {
            continue;
          }
        }
        const extra = inProcess ? { inProcess: true } : {};
        if (event.kind==='start') {
          if (res) {
            extra.failed = !!res.failed;
            if (res.text) extra.resultText = res.text;
            if (res.patch) extra.patch = res.patch;
            extra.hasResult = true;
          }
          if (!extra.patch && (event.before || event.after)) {
            const synth = buildFallbackPatch(event.before, event.after);
            if (synth) extra.patch = synth;
          }
        }
        rows.push({...event, ...extra, text:event.text || (event.kind==='thinking' ? '思考内容已隐藏' : (event.name || '工具调用'))});
      }
      if(event.kind==='start' && res?.text) {
        rows.push({...res, ...(inProcess ? { inProcess: true } : {}), pairedWithStart: true});
      }
    }
  }
  const start = Math.min(firstTurn, Math.max(0, displayTurns.length - 1));
  displayTurns.forEach((dt,turnIndex)=>{
    if (turnIndex < start) return;
    const turn = dt.turn;
    const id = dt.head.id;
    const isLast = turnIndex === displayTurns.length - 1;
    const hasPendingTool = isLast && !dt.ended && !(terminalIdle && !hasActiveBg) && turn.some(e=>e.kind==='start' && (!e.tool || !results.has(e.tool)));
    // A partial redraw can lose the busy footer. Keep the same focus row until idle or turn end.
    const hasFocus = isLast && !dt.ended && !terminalIdle && turn.some(e=>e.kind==='assistant' && e.text && e.thinkingSummary);
    const turnActive = (active || hasPendingTool || terminalBusy || hasFocus) && isLast && !dt.ended;
    const blocks = commandBlocks(turn);
    if (!blocks.length) return;
    const isDividerOnly = blocks.every(b=>b.type==='command-divider');
    if (turnActive && !isDividerOnly) {
      // 方案 B：执行过程中直接展现本轮正式中间正文（仅显示 1 个 Claude 发言头），
      // 瞬态英文 -ing 聚焦短语原位更新到胶囊，工具调用与思考步骤统一收口到底部唯一实时胶囊；
      // 回合完成后自动一并折叠进「工作过程」。
      let emittedLiveProse=false;
      let lastLiveProse='';
      let liveFocusPhrase='';
      for (const block of blocks) {
        if (block.type!=='event' || block.event.kind!=='assistant' || block.event.thinkingSummary) lastLiveProse='';
        if (block.type==='command-divider') {
          append([block]);
        } else if (block.type==='event' && (block.event.kind==='user' || block.event.kind==='notice')) {
          append([block]);
        } else if (block.type==='event' && block.event.kind==='assistant' && block.event.text && block.event.text.trim()) {
          if (block.event.thinkingSummary) {
            const normalizedFocus = block.event.text.replace(/\s+·\s+\d+(?:\.\d+)?s\s*$/i,'').trim();
            if (normalizedFocus) liveFocusPhrase = normalizedFocus;
            continue;
          }
          const prose = block.event.text.trim();
          if (prose === lastLiveProse) continue;
          lastLiveProse = prose;
          rows.push({
            ...block.event,
            liveProse:true,
            ...(emittedLiveProse ? { suppressAuthor:true } : {}),
          });
          emittedLiveProse=true;
        }
      }
      hasLiveWork=true;
      const startIdx=records.indexOf(turn[0]);
      const lw=liveWork(startIdx>=0 ? records.slice(startIdx) : turn, id, effectiveTerminalBg, results);
      rows.push({
        ...lw,
        ...(liveFocusPhrase ? { focusPhrase: liveFocusPhrase } : {}),
        agentLabel:bgLabel,
        agentName:agentInfo ? agentInfo.name : '',
        agentCount,
        agentStartedAt:agentInfo ? agentInfo.startedAt : 0,
        liveAgents:liveAgents,
        shellCount:shellCount,
        shellLabel:shellLabel,
        shellStartedAt:shellStartedAt,
        liveShells:liveShells,
      });
      return;
    }
    const part=partitionMobileTurn(blocks,results,dt.finalPhaseStartId);
    const beforeCount=rows.length;
    append(part.leading);
    if(part.collapsible){
      let effectiveEndTime = dt.endTime;
      if (!effectiveEndTime && part.final.length > 0) {
        for (let fi = part.final.length - 1; fi >= 0; fi--) {
          const fb = part.final[fi];
          if (fb.type === 'event' && fb.event.time) { effectiveEndTime = fb.event.time; break; }
        }
      }
      const summary=summarizeWorkProcess(part.process,results,effectiveEndTime);
      const open=overrides[id] ?? !autoCollapse;
      const suffix=[summary.failedCount>0 ? summary.failedCount+' 项失败' : '', summary.durationLabel ? '共 '+summary.durationLabel : ''].filter(Boolean).join(' · ');
      rows.push({id:'process:'+id,kind:'process',turnId:id,expanded:open,text:summary.headline+(suffix ? ' · '+suffix : '')});
      append(open ? part.process : part.process.filter(b=>b.type==='event' && b.event.kind==='user'), open);
      append(part.final);
    }
    // Attach completion stats to EVERY completed turn (matching macOS ConversationPane):
    // earlier turns always retain their finishedAt & token count when new turns start;
    // the latest turn shows stats once genuinely ended (or once a brand-new pending user turn is sent).
    const turnCompleted = !isLast
      ? true
      : (!turnActive && !hasPendingTool && dt.ended && (hasPendingNewTurn || (!terminalBusy && !hasActiveBg)));
    if (turnCompleted && rows.length > beforeCount) {
      const hasAssistant = turn.some(e => e.kind === 'assistant' || e.kind === 'start' || e.kind === 'thinking');
      if (hasAssistant) {
        const stats = computeTurnStats(turn, results, dt.endTime, dt.endDurationMs || 0);
        if (stats) {
          const lastRow = rows[rows.length - 1];
          if (lastRow.kind === 'assistant' || lastRow.kind === 'process') {
            rows[rows.length - 1] = { ...lastRow, turnStats: stats };
          }
        }
      }
    }
  });
  if (terminalBusy && !hasLiveWork) {
    rows.push({
      id:'live:terminal:busy',
      kind:'live-work',
      text:'Claude 正在处理',
      detail:bgLabel || '正在执行',
      runningCmd:bgLabel || '正在执行',
      activeToolId:'terminal:busy',
      activeToolName:shellCount > 0 && !agentCount ? 'Bash' : (bgLabel ? 'Agent' : 'thinking'),
      cmdStartedAt:shellStartedAt || (agentInfo ? agentInfo.startedAt : 0),
      startedAt:0,
      liveSteps:[],
      agentLabel:bgLabel,
      agentName:agentInfo ? agentInfo.name : '',
      agentCount,
      agentStartedAt:agentInfo ? agentInfo.startedAt : 0,
      liveAgents:liveAgents,
      shellCount:shellCount,
      shellLabel:shellLabel,
      shellStartedAt:shellStartedAt,
      liveShells:liveShells,
    });
  } else if (hasActiveBg && !hasLiveWork) {
    rows.push({
      id:'live:agents:background',
      kind:'live-agents',
      text:bgLabel || `${shellCount} 个后台终端运行中`,
      agentLabel:bgLabel,
      agentName:agentInfo ? agentInfo.name : '',
      agentCount,
      agentStartedAt:agentInfo ? agentInfo.startedAt : 0,
      startedAt:(agentInfo && agentInfo.startedAt) || shellStartedAt || 0,
      liveAgents:liveAgents,
      shellCount:shellCount,
      shellLabel:shellLabel,
      shellStartedAt:shellStartedAt,
      liveShells:liveShells,
    });
  }
  return rows;
}
