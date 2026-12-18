// Keep the platform adapter thin. Grouping, receipts, Markdown and references belong to Harmony.
import {conversationRows} from '../../harmonyos/entry/src/main/ets/desktop/interactions';
import {deliveryReference, chatMarkdown, projectFileRoot, messageFiles, messageFileLink, attachmentFiles, findDelivery, projectQueryPath} from '../../harmonyos/entry/src/main/ets/desktop/references';
export {activeAgentRefs,initialTurnIndex} from '../../harmonyos/entry/src/main/ets/desktop/interactions';
export {parseAnsiSegments,hasAnsiCodes} from '../../harmonyos/entry/src/main/ets/desktop/references';
export {fileKind} from 'file-kinds';
import {attachmentMessage, attachmentDisplayName, messageWithAttachments} from 'attachment-format';
export {deliveryReference, attachmentMessage, findDelivery, projectQueryPath, messageWithAttachments, projectFileRoot};
import {formatTurnStatsText, summarizeWorkStep, getToolBadgeMeta, computePatchStats, toolBadgeForName, stripToolPrefix} from 'chat-format';
import {validateSteerText} from 'chat-format';
export function guideError(text) { return validateSteerText(text) || ""; }
export {normalizeSteerText,summarizeApprovalCard,formatCleanPromptDisplay,stripMarkdownPreview} from 'chat-format';
export {reconcileGuides,needsTranscriptRefresh} from 'queue-receipts';
const cache = new Map();
export function project(records, active, fold, overrides, background, busy, cwd, idle = false, pendingNew = false, firstTurn = 0) {
  const root = projectFileRoot(cwd);
  return JSON.stringify(conversationRows(records,active,fold,overrides,background,busy,idle,pendingNew,firstTurn)
    .filter(row => !row.pairedWithStart)
    .map(row => {
      if (row.turnStats) row = {...row,footer:formatTurnStatsText(row.turnStats)};
      if (row.kind === 'monitor') return {...row,summary:row.description || '后台监控'};
      if (['start','thinking','result'].includes(row.kind))
        return {...row,files:row.path ? attachmentFiles(messageFiles("",row.cwd || cwd,root,row.path)) : [],badge:getToolBadgeMeta(row).tag,summary:summarizeWorkStep(row),diffStat:computePatchStats(row.patch)};
      if (row.kind === 'live-work' || row.kind === 'live-agents') {
        const agents = row.kind === 'live-agents';
        const last = [...(row.liveSteps || [])].reverse().find(step => step.running);
        const tool = row.activeToolName || last?.name;
        const shellOnly = agents && row.shellCount > 0 && !row.agentCount;
        const badge = shellOnly ? '终端' : agents ? '子智能体' : tool ? toolBadgeForName(tool).tag : '处理中';
        const command = stripToolPrefix(row.runningCmd || row.detail, row.activeToolName);
        const summary = shellOnly ? (row.shellCount > 1 ? row.shellCount+' 个后台终端' : '后台终端') + (row.liveShells?.[0]?.label ? ' · '+row.liveShells[0].label : '') : agents && row.agentCount ? (row.agentCount > 1 ? row.agentCount+' 个子智能体' : '子智能体') + (row.agentName ? ' · '+row.agentName : '') :
          command && command !== '等待 Claude 响应' ? command : row.text;
        return {...row,badge,summary};
      }
      if (row.kind === 'user') {
        const {body,files} = attachmentPresentation(row.text,row.cwd || cwd);
        return {...row, text:body, attachments:files};
      }
      if (row.kind !== 'assistant') return row;
      const dir = row.cwd || cwd;
      const body = projectMarkdown(row.text,dir,root);
      return {...row,...body};
    }));
}

export {recommendConflictResolution, classifyProtocolError, reclaimCommand, resolveCommand} from '../../harmonyos/entry/src/main/ets/desktop/sessionProtocol';

import {parseTerminalPromptLines, buildPromptKeystrokes} from '../../harmonyos/entry/src/main/ets/desktop/interactions';
import {extractYesNoPair, isRecommendedChoice, formatCleanPromptDisplay} from 'chat-format';
export {buildPromptKeystrokes};

export function questionFromScreen(lines, styledLines) {
  const q = parseTerminalPromptLines(lines, styledLines);
  if (!q) return null;
  const choices = q.options.filter(o => !o.freeText && !o.isSubmit);
  const pair = extractYesNoPair(q,choices);
  const recommended = choices.filter((o,i) => isRecommendedChoice(o,choices,i,q.multiSelect)).map(o => o.index);
  return {...q, display:formatCleanPromptDisplay(q), recommended,
    pair:pair && {yes:pair.yesOpt.index,no:pair.noOpt.index,yesLabel:pair.yesLabel,noLabel:pair.noLabel}};
}

import {updateQuotaMeters, addMeter, serializeCompactMessage} from 'chat-format';
export function cachedPayloads(records) { return records.map(serializeCompactMessage); }
export function quotaSummary(data,sid,previous) {
  const state = {selected:sid, latestLifecycleQuota:previous, addMeter};
  updateQuotaMeters.call(state,data);
  return {meters:state.meters,source:state.quotaSource||'',sampled:state.quotaSampledAt||0,lifecycle:state.latestLifecycleQuota||{}};
}

export {markdownBlocks} from '../../harmonyos/entry/src/main/ets/desktop/references';

export function attachmentPresentation(text,cwd) {
  const {body,files} = attachmentMessage(text,cwd,[]);
  return {body,files:files.map((file,index) => ({...file,displayName:attachmentDisplayName(files,index)}))};
}

export function projectMarkdown(text,dir,root) {
  const key = JSON.stringify([dir,root,text]);
  let body = cache.get(key);
  if (!body) {
    const refs = messageFiles(text,dir,root);
    const blocks = chatMarkdown(text,dir,root);
    const resolve = run => {
      if (run.href && !/^https?:\/\//i.test(run.href)) run.reference = messageFileLink(run.href,dir,root,refs);
    };
    const resolveBlock = block => {
      block.runs.forEach(resolve);
      block.cells.forEach(line => line.forEach(cell => cell.forEach(resolve)));
      block.children?.forEach(resolveBlock);
    };
    blocks.forEach(resolveBlock);
    body = {blocks,references:refs,files:attachmentFiles(refs)};
    if (cache.size >= 160) cache.delete(cache.keys().next().value);
    cache.set(key,body);
  }
  return body;
}
