import { CHAT_BODY_SIZE, ChatMarkdown } from '../components/ChatMarkdown';
import { DiffViewCard } from '../components/DiffViewCard';
import { AnsiTextView } from '../components/AnsiTextView';
import { Attachment, AttachmentMessage, pickAttachments, selectedName, messageWithAttachments, attachmentMessage, attachmentDisplayName, cacheThumbnail } from '../services/Attachments';
import { FileRef, Choice, deliveryReference, fileLabel, messageFileLink, messageFiles, attachmentFiles, ReadBlock, markdownBlocks, parseDiff, ParsedDiff } from '../desktop/references';
import { fileAction, galleryImage, officeFile } from '../services/FileActions';
import { PreviewLines } from '../services/PreviewLines';
import { conversationRows, initialTurnIndex, activeAgentRefs, ActiveAgentRef, ActiveAgentItem, ActiveShellItem, parseTerminalPromptLines, Question, QuestionAction, Option, Tab, Message, LiveStep, TurnStats } from '../desktop/interactions';
import { newItem, restoreQueue, QueuedItem, prepareGuide, reconcileGuides, withGuideState, messageDigest, matchesReceipt, needsTranscriptRefresh } from '../services/Outbox';
import { fileIcon } from '../services/FileType';
import { FrameCallback } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { attachMathRasterizer, detachMathRasterizer, handleMathRasterConsole } from '../services/MathCache';
import { pasteboard } from '@kit.BasicServicesKit';
import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { validateMessage, normalizeSteerText, validateSteerText, writablePrompt, isPeerDetachedError, isSshTransportError, isPreSendDropError, browseRootPath, Remote, Page, Host, Identity, Session, Approval, Screen, WORKSPACE, CLAUDE_WORKSPACE, ControlData, FileItem, FilePreview, SessionConflict, LifecycleQuota, ExistsBatchItem, BackgroundDetachEvent, SteerResult } from '../services/Remote';
import { settingTitle, settingLabel, settingMenu, settingHint, modeChoices, readOptions, saveOptions } from '../services/SessionPicker';
import { ProcessInstance } from '../desktop/sessionProtocol';
import { LocalStore, LocalDbStats } from '../services/LocalStore';
import { appLog, LogEntry } from '../services/AppLog';
import { backgroundKeepAlive } from '../services/BackgroundKeepAlive';
import { taskNotifier } from '../services/Notifier';
import { harmonyPush } from '../services/PushService';
import { describeLiveTool, liveViewActivity, LiveWorkPhase } from '../services/LiveViewActivity';

interface MessageFileCache {body:string;cwd:string;path?:string;refs:FileRef[]}
interface ReaderState {path:string;root:string;preview:FilePreview;line:number;reading:boolean;offset:number}
interface UsageMeter { label:string; percent:number; resetText?:string }
interface HistoryPageSize { rows:number; turns:number }
interface PendingOpenRequest { session: Session; forceConnect: boolean }

const ACCENT_ORANGE: string = '#EA7C24';
const ACCENT_BRAND: string = '#C97552';
const ACCENT_SHELL: string = '#2563EB';

function pad2Num(n: number): string {
  return n < 10 ? '0' + String(n) : String(n);
}

function formatClockElapsed(startMs: number | undefined, nowMs: number): string {
  const base = startMs && startMs > 0 ? startMs : nowMs;
  const sec = Math.max(0, Math.floor((nowMs - base) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return pad2Num(m) + ':' + pad2Num(s);
}

function formatStepDurationMs(ms?: number): string {
  if (!ms || ms < 100) return '';
  if (ms < 1000) return '<1s';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return String(sec) + 's';
  return String(Math.floor(sec / 60)) + 'm' + String(sec % 60) + 's';
}

interface DiffStat {
  added: number;
  removed: number;
}

function computePatchStats(patch?: string): DiffStat {
  let added = 0;
  let removed = 0;
  if (!patch) return { added: 0, removed: 0 };
  const lines = patch.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (ln.startsWith('+') && !ln.startsWith('+++')) added++;
    else if (ln.startsWith('-') && !ln.startsWith('---')) removed++;
  }
  return { added: added, removed: removed };
}

interface CleanPromptDisplay {
  title: string;
  summaryLines: string[];
  detailLines: string[];
}

function isLikelyCodeLine(line: string): boolean {
  const t = line.trim();
  if (!t) return false;
  if (/^(?:```|diff --git|@@\s|---|\+\+\+|\$ |cd |python|node |bash |sh |npm |git |curl |sed |awk |grep |cat |rm |cp |mv |mkdir |chmod |import |export |const |let |var |function |def |class |return |\{|\}|\[|\])/.test(t)) {
    return true;
  }
  if (/^\d+\s*[│|]/.test(t) || /^[+-]\s*\S/.test(t)) return true;
  if ((t.includes('&&') || t.includes('||') || t.includes('<<') || t.includes('=>') || t.includes('::')) && t.length > 24) return true;
  if (/\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._/-]+/.test(t) && t.length > 42) return true;
  return false;
}

function formatCleanPromptDisplay(q: Question): CleanPromptDisplay {
  let title = (q.title || '').replace(/^[│┃\s]+/, '').trim();
  const ctx = (q.contextLines || []).map((l: string) => l.replace(/^[│┃]\s?/, '').trimEnd()).filter((l: string) => l.trim().length > 0);
  if (q.isSubmitTab && !q.multiSelect && q.options.some((o: Option) => !!o.isSubmit)) {
    return { title:'确认提交答案', summaryLines:ctx, detailLines:[] };
  }
  const summaryLines: string[] = [];
  const detailLines: string[] = [];
  let toolName = '';
  for (let i = 0; i < ctx.length; i++) {
    const line = ctx[i].trim();
    if (i === 0 && /^(?:Bash|Edit|Write|MultiEdit|Read|WebFetch|WebSearch|NotebookEdit|Agent|MCP)(?:\s+(?:command|file|tool))?$/i.test(line)) {
      toolName = line.split(/\s+/)[0];
      continue;
    }
    if (isLikelyCodeLine(line) || line.length > 110 || detailLines.length > 0) {
      detailLines.push(ctx[i]);
    } else if (summaryLines.length < 2) {
      summaryLines.push(line);
    } else {
      detailLines.push(ctx[i]);
    }
  }
  if (/^do you want to proceed\??$/i.test(title)) {
    if (/^bash$/i.test(toolName) || /终端|bash/i.test(q.badge || '')) title = '是否允许执行终端命令？';
    else if (/^edit|multiedit$/i.test(toolName)) title = '是否允许编辑文件？';
    else if (/^write$/i.test(toolName)) title = '是否允许写入文件？';
    else if (/^webfetch|websearch$/i.test(toolName)) title = '是否允许访问网络？';
    else title = '是否允许继续执行？';
  } else {
    const editMatch = /^do you want to (?:make this edit to|edit|overwrite|create) (.+?)\??$/i.exec(title);
    if (editMatch) {
      title = '是否允许修改文件 ' + editMatch[1].trim() + '？';
    }
  }
  if (!summaryLines.length && detailLines.length > 0) {
    const firstCmd = detailLines[0].trim().replace(/\s+/g, ' ');
    if (firstCmd.length > 0) {
      summaryLines.push((/^bash$/i.test(toolName) ? '命令：' : '内容：') + (firstCmd.length > 64 ? firstCmd.slice(0, 64) + '…' : firstCmd));
    }
  }
  return { title: title || '请确认是否继续', summaryLines: summaryLines, detailLines: detailLines };
}

interface YesNoOptionPair {
  yesOpt: Option;
  noOpt: Option;
  yesLabel: string;
  noLabel: string;
}

function extractYesNoPair(q: Question, choices: Option[]): YesNoOptionPair | undefined {
  if (q.multiSelect || (q.tabs && q.tabs.length > 1)) return undefined;
  if (choices.length !== 2) return undefined;
  if (choices.some((o: Option) => !!(o.description && o.description.trim().length > 0))) return undefined;
  const isYes = (s: string): boolean => /^(?:yes|y|是(?:\s*\(Y\))?|允许|同意|批准|确认|继续)(?:\b|$)/i.test(s.trim());
  const isNo = (s: string): boolean => /^(?:no|n|否(?:\s*\(N\))?|拒绝|不同意|取消)(?:\b|$)/i.test(s.trim());
  const a = choices[0];
  const b = choices[1];
  if (isYes(a.label) && isNo(b.label)) {
    return {
      yesOpt: a,
      noOpt: b,
      yesLabel: /^yes(?:\b|$)/i.test(a.label.trim()) || /^是/.test(a.label.trim()) ? '是' : a.label.trim(),
      noLabel: /^no(?:\b|$)/i.test(b.label.trim()) || /^否/.test(b.label.trim()) ? '否' : b.label.trim()
    };
  }
  if (isNo(a.label) && isYes(b.label)) {
    return {
      yesOpt: b,
      noOpt: a,
      yesLabel: /^yes(?:\b|$)/i.test(b.label.trim()) || /^是/.test(b.label.trim()) ? '是' : b.label.trim(),
      noLabel: /^no(?:\b|$)/i.test(a.label.trim()) || /^否/.test(a.label.trim()) ? '否' : a.label.trim()
    };
  }
  return undefined;
}

function summarizeApprovalCard(a: Approval): CleanPromptDisplay {
  const tool = (a.tool || '').trim();
  let title = '是否允许执行 ' + (tool || '工具操作') + '？';
  if (tool === 'Bash') title = '是否允许执行终端命令？';
  else if (tool === 'Edit' || tool === 'MultiEdit' || tool === 'NotebookEdit') title = '是否允许编辑文件？';
  else if (tool === 'Write') title = '是否允许写入文件？';
  else if (tool === 'Read') title = '是否允许读取文件？';
  else if (tool === 'WebFetch' || tool === 'WebSearch') title = '是否允许联网查询？';
  const summaryLines: string[] = [];
  const rawJson = JSON.stringify(a.toolInput, null, 2);
  const inputObj = a.toolInput as Record<string, Object>;
  if (inputObj) {
    const desc = typeof inputObj['description'] === 'string' ? (inputObj['description'] as string).trim() : '';
    const filePath = typeof inputObj['file_path'] === 'string' ? (inputObj['file_path'] as string).trim() : '';
    const cmd = typeof inputObj['command'] === 'string' ? (inputObj['command'] as string).trim().replace(/\s+/g, ' ') : '';
    if (desc) summaryLines.push(desc);
    if (filePath) summaryLines.push('文件：' + filePath.replace(/^\/(?:opt\/claude-code\/)?workspace\/claude\//, '').replace(/^\/workspace\//, ''));
    else if (!desc && cmd) summaryLines.push('命令：' + (cmd.length > 68 ? cmd.slice(0, 68) + '…' : cmd));
  }
  return { title: title, summaryLines: summaryLines, detailLines: rawJson ? [rawJson] : [] };
}

function formatLocalTzLabel(): string {
  const offsetMin = -new Date().getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return 'UTC' + sign + String(h) + (m ? ':' + pad2Num(m) : '');
}

function formatLocalResetTime(epochSec?: number): string {
  if (typeof epochSec !== 'number' || !Number.isFinite(epochSec) || epochSec <= 0) return '';
  const target = new Date(epochSec * 1000);
  const now = new Date();
  const diffSec = Math.max(0, Math.round(epochSec - now.getTime() / 1000));
  let remain = '';
  if (diffSec < 60) remain = '即将重置';
  else if (diffSec < 3600) remain = '剩余 ' + String(Math.ceil(diffSec / 60)) + ' 分钟';
  else if (diffSec < 86400) {
    const hrs = Math.floor(diffSec / 3600);
    const mins = Math.floor((diffSec % 3600) / 60);
    remain = mins > 0 ? ('剩余 ' + String(hrs) + ' 小时 ' + String(mins) + ' 分') : ('剩余 ' + String(hrs) + ' 小时');
  } else {
    const days = Math.floor(diffSec / 86400);
    const hrs = Math.floor((diffSec % 86400) / 3600);
    remain = hrs > 0 ? ('剩余 ' + String(days) + ' 天 ' + String(hrs) + ' 小时') : ('剩余 ' + String(days) + ' 天');
  }
  const sameDay = target.getFullYear() === now.getFullYear() && target.getMonth() === now.getMonth() && target.getDate() === now.getDate();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const isTomorrow = target.getFullYear() === tomorrow.getFullYear() && target.getMonth() === tomorrow.getMonth() && target.getDate() === tomorrow.getDate();
  const hm = pad2Num(target.getHours()) + ':' + pad2Num(target.getMinutes());
  const datePart = sameDay ? ('今天 ' + hm) : isTomorrow ? ('明天 ' + hm) : (String(target.getMonth() + 1) + '月' + String(target.getDate()) + '日 ' + hm);
  return datePart + ' 重置（' + remain + '）';
}

function formatClockTime(epochSec: number): string {
  if (!epochSec || epochSec <= 0) return '';
  const d = new Date(epochSec * 1000);
  return pad2Num(d.getHours()) + ':' + pad2Num(d.getMinutes()) + ':' + pad2Num(d.getSeconds());
}

function formatTurnStatsText(stats: TurnStats): string {
  const parts: string[] = [];
  if (stats.finishedAt > 0) {
    const d = new Date(stats.finishedAt);
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    const hm = pad2Num(d.getHours()) + ':' + pad2Num(d.getMinutes());
    parts.push(sameDay ? hm : (pad2Num(d.getMonth() + 1) + '-' + pad2Num(d.getDate()) + ' ' + hm));
  }
  if (stats.totalTokens > 0) {
    let tok = '';
    if (stats.totalTokens >= 1000000) tok = (stats.totalTokens / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
    else if (stats.totalTokens >= 1000) tok = (stats.totalTokens / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    else tok = String(stats.totalTokens);
    parts.push('消耗 ' + tok + ' tokens');
  }
  return parts.join(' · ');
}

function isRecommendedChoice(opt: Option, all: Option[], idx: number, multiSelect: boolean): boolean {
  if (opt.isSubmit) return true;
  const label = opt.label || '';
  if (/推荐|recommended|^yes\b|^是$|允许|同意|批准|确认|继续|proceed|approve|allow/i.test(label)) return true;
  if (multiSelect) return !!opt.checked;
  const anyExplicit = all.some((o: Option) => o.isSubmit || /推荐|recommended|^yes\b|^是$|允许|同意|批准|确认|继续|proceed|approve|allow/i.test(o.label || ''));
  if (!anyExplicit && all.length <= 3 && idx === 0 && !/拒绝|取消|否|^no\b|deny|cancel|reject/i.test(label)) return true;
  return false;
}

class HistoryLayoutFrame extends FrameCallback {
  private readonly done:() => void;
  constructor(done:() => void) { super(); this.done=done; }
  onIdle():void { this.done(); }
}

@Component
struct MacWorkMotion {
  @Prop marker: string = '';
  @Prop tint: string = '#D97757';
  @Prop boxSize: number = 18;
  @State d0x: number = 0;
  @State d0y: number = 0;
  @State d0d: number = 4.6;
  @State d0o: number = 1;
  @State d1x: number = 0;
  @State d1y: number = 0;
  @State d1d: number = 3.8;
  @State d1o: number = 0.86;
  @State d2x: number = 0;
  @State d2y: number = 0;
  @State d2d: number = 3.1;
  @State d2o: number = 0.74;
  private pulseTimer: number = -1;
  private startAt: number = 0;

  private updateDots(phase: number): void {
    const p = ((phase % 1) + 1) % 1;
    const twoPi = Math.PI * 2;
    const third = twoPi / 3;
    const orbitR = this.boxSize * 0.31;
    const baseD = this.boxSize * 0.27;
    const tx = 0.68 + 0.42 * Math.sin(twoPi * p);
    const ty = 0.52 * Math.cos(twoPi * p);
    const tz = twoPi * p;
    const cosTx = Math.cos(tx);
    const sinTx = Math.sin(tx);
    const cosTy = Math.cos(ty);
    const sinTy = Math.sin(ty);
    const cosTz = Math.cos(tz);
    const sinTz = Math.sin(tz);

    const xs: number[] = [0, 0, 0];
    const ys: number[] = [0, 0, 0];
    const ds: number[] = [0, 0, 0];
    const os: number[] = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      const a = twoPi * p + i * third;
      const breathe = 1 - 0.14 * Math.sin(twoPi * 2 * p + i * third);
      const x0 = breathe * Math.cos(a);
      const y0 = breathe * Math.sin(a);
      const y1 = y0 * cosTx;
      const z1 = y0 * sinTx;
      const x2 = x0 * cosTy + z1 * sinTy;
      const z2 = -x0 * sinTy + z1 * cosTy;
      const rx = x2 * cosTz - y1 * sinTz;
      const ry = x2 * sinTz + y1 * cosTz;
      const persp = 1 / (1 - z2 * 0.22);
      const depth01 = (z2 + 1) * 0.5;
      xs[i] = rx * orbitR * persp;
      ys[i] = ry * orbitR * persp;
      ds[i] = baseD * (0.62 + 0.54 * depth01);
      os[i] = 0.72 + 0.28 * depth01;
    }
    this.d0x = xs[0]; this.d0y = ys[0]; this.d0d = ds[0]; this.d0o = os[0];
    this.d1x = xs[1]; this.d1y = ys[1]; this.d1d = ds[1]; this.d1o = os[1];
    this.d2x = xs[2]; this.d2y = ys[2]; this.d2d = ds[2]; this.d2o = os[2];
  }

  aboutToAppear(): void {
    this.startAt = Date.now();
    this.updateDots(0.28);
    this.pulseTimer = setInterval(() => {
      const elapsed = Date.now() - this.startAt;
      this.updateDots((elapsed % 2600) / 2600);
    }, 33);
  }

  aboutToDisappear(): void {
    if (this.pulseTimer >= 0) {
      clearInterval(this.pulseTimer);
      this.pulseTimer = -1;
    }
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      Circle().width(this.d0d).height(this.d0d).fill(this.tint).opacity(this.d0o).translate({ x: this.d0x, y: this.d0y })
      Circle().width(this.d1d).height(this.d1d).fill(this.tint).opacity(this.d1o).translate({ x: this.d1x, y: this.d1y })
      Circle().width(this.d2d).height(this.d2d).fill(this.tint).opacity(this.d2o).translate({ x: this.d2x, y: this.d2y })
    }
    .id(this.marker)
    .width(this.boxSize)
    .height(this.boxSize)
    .flexShrink(0)
    .accessibilityLevel('no')
  }
}

function toolBadgeForName(name?: string, kind?: string): ToolBadgeMeta {
  if (kind === 'thinking' || name === 'thinking') return { tag: '思考', color: '#8E8E93' };
  const n = (name || '').trim();
  if (n === 'Bash') return { tag: '终端', color: '#4B83E8' };
  if (n === 'Read') return { tag: '读取', color: '#39966E' };
  if (n === 'Edit' || n === 'MultiEdit' || n === 'NotebookEdit') return { tag: '编辑', color: '#D4843E' };
  if (n === 'Write') return { tag: '写入', color: '#D4843E' };
  if (n === 'Grep' || n === 'Glob' || n === 'ToolSearch') return { tag: '检索', color: '#8465E0' };
  if (n === 'Agent' || n === 'Task' || n === 'TaskStop' || n === 'SendMessage') return { tag: '子智能体', color: ACCENT_BRAND };
  if (n === 'WebFetch' || n === 'WebSearch') return { tag: '联网', color: '#2F95C7' };
  return { tag: n || '运行', color: ACCENT_BRAND };
}

function stripToolPrefix(raw: string, toolName?: string): string {
  let s = (raw || '').trim();
  s = s.replace(/^(?:正在执行|已完成|失败)\s*·\s*/, '');
  if (toolName) {
    const prefix = toolName + ' · ';
    if (s.startsWith(prefix)) s = s.slice(prefix.length).trim();
  }
  return s;
}

@Component
struct LiveWorkCard {
  @Prop @Watch('onRowChanged') row: Message = { id: '', kind: 'live-work', text: '' };
  @Prop working: boolean = true;
  @Prop bodySize: number = 16;
  @Prop lineHeight: number = 24;
  @Prop compact: boolean = false;
  @State nowMs: number = Date.now();
  @State expanded: boolean = false;
  @State openStepId: string = '';
  private mountMs: number = Date.now();
  private lastCmdKey: string = '';
  private cmdBaseMs: number = Date.now();
  private tickTimer: number = -1;

  aboutToAppear(): void {
    this.mountMs = Date.now();
    this.nowMs = this.mountMs;
    this.syncCommandClock();
    this.tickTimer = setInterval(() => {
      this.nowMs = Date.now();
      this.syncCommandClock();
    }, 1000);
  }

  aboutToDisappear(): void {
    if (this.tickTimer >= 0) {
      clearInterval(this.tickTimer);
      this.tickTimer = -1;
    }
  }

  private onRowChanged(): void {
    this.syncCommandClock();
  }

  private isShellOnlyLiveAgents(): boolean {
    return this.row.kind === 'live-agents' && (this.row.shellCount || 0) > 0 && !(this.row.agentCount && this.row.agentCount > 0);
  }

  private currentCmdKey(): string {
    if (this.row.kind === 'live-agents') {
      if (this.isShellOnlyLiveAgents()) {
        return 'shells:' + (this.row.shellLabel || this.row.text || '') + ':' + String(this.row.shellCount || 0);
      }
      return 'agents:' + (this.row.agentName || this.row.text || '') + ':' + String(this.row.agentCount || 0) + ':' + String(this.row.shellCount || 0);
    }
    return (this.row.activeToolId || '') + '|' + (this.row.runningCmd || this.row.detail || this.row.text || '');
  }

  private syncCommandClock(): void {
    const key = this.currentCmdKey();
    if (key === this.lastCmdKey) return;
    this.lastCmdKey = key;
    const now = Date.now();
    const serverStart = this.row.kind === 'live-agents'
      ? (this.isShellOnlyLiveAgents()
        ? (this.row.shellStartedAt || this.row.startedAt || 0)
        : (this.row.agentStartedAt || this.row.shellStartedAt || this.row.startedAt || 0))
      : (this.row.cmdStartedAt || 0);
    if (serverStart > 0 && serverStart <= now + 5000 && now - serverStart < 12 * 3600 * 1000) {
      this.cmdBaseMs = Math.min(serverStart, now);
    } else {
      this.cmdBaseMs = now;
    }
  }

  private baseStart(ts?: number): number {
    return ts && ts > 0 ? ts : this.mountMs;
  }

  private subagentTitle(): string {
    const count = this.row.agentCount || 0;
    return count > 1 ? String(count) + ' 个子智能体' : '子智能体';
  }

  private shellTitle(): string {
    const count = this.row.shellCount || 0;
    return count > 1 ? String(count) + ' 个后台终端' : '后台终端';
  }

  private firstShellName(): string {
    const shells = this.row.liveShells || [];
    if (shells.length > 0 && shells[0].label) return shells[0].label;
    return '';
  }

  private activeBadge(): ToolBadgeMeta {
    if (this.row.kind === 'live-agents') {
      if (this.isShellOnlyLiveAgents()) return { tag: '终端', color: ACCENT_SHELL };
      return { tag: '子智能体', color: ACCENT_BRAND };
    }
    if (this.row.activeToolName) return toolBadgeForName(this.row.activeToolName);
    const steps = this.row.liveSteps || [];
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i].running) return toolBadgeForName(steps[i].name);
    }
    return { tag: '处理中', color: ACCENT_BRAND };
  }

  private activeSummaryLine(): string {
    if (this.row.kind === 'live-agents') {
      if (this.isShellOnlyLiveAgents()) {
        const first = this.firstShellName();
        return this.shellTitle() + (first ? ' · ' + first : '');
      }
      if (this.row.agentCount && this.row.agentCount > 0) {
        return this.subagentTitle() + (this.row.agentName ? ' · ' + this.row.agentName : '');
      }
      return (this.row.text || '后台任务').replace(/\s*运行中$/, '');
    }
    const rawCmd = stripToolPrefix(this.row.runningCmd || this.row.detail || '', this.row.activeToolName);
    if (rawCmd && rawCmd !== '等待 Claude 响应') return rawCmd;
    return this.row.text || 'Claude 正在处理';
  }

  private isMonoActive(): boolean {
    const n = this.row.activeToolName || '';
    return n === 'Bash' || n === 'Read' || n === 'Edit' || n === 'Write' || n === 'MultiEdit' || n === 'Grep' || n === 'Glob';
  }

  private canExpand(): boolean {
    const steps = this.row.liveSteps || [];
    const agents = this.row.liveAgents || [];
    const shells = this.row.liveShells || [];
    return steps.length > 0 || agents.length > 0 || shells.length > 0 || (this.row.shellCount || 0) > 0 ||
      (this.row.kind === 'live-work' && Boolean((this.row.agentCount && this.row.agentCount > 0) || this.row.agentLabel));
  }

  build() {
    Column({ space: 6 }) {
      // Antigravity-style fixed-height in-place live focus pill for transient English -ing phrases.
      if (this.row.focusPhrase) {
        Row() {
          Text(this.row.focusPhrase)
            .id('liveFocusPill')
            .fontSize(this.compact ? 11.5 : 12.5)
            .fontColor($r('sys.color.font_secondary'))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
        }.width('100%')
          .height(this.compact ? 28 : 32)
          .padding({ left: 12, right: 12 })
          .borderRadius(999)
          .backgroundColor($r('sys.color.comp_background_tertiary'))
          .alignItems(VerticalAlign.Center)
      }
      // Unified single-line active capsule: 3-dot orbit + active action + subagent/shell/failure pills + single ticking timer.
      Row({ space: 6 }) {
        if (this.working) {
          MacWorkMotion({ marker: this.row.kind === 'live-agents' ? 'agentWorkPulse' : 'mainWorkPulse', tint: '#D97757', boxSize: this.compact ? 16 : 18 })
        } else {
          Image($r('app.media.claude_mark')).width(this.compact ? 14 : 16).height(this.compact ? 14 : 16).flexShrink(0)
        }
        Text(this.activeBadge().tag)
          .fontSize(this.compact ? 10 : 11)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.activeBadge().color)
          .padding({ left: 6, right: 6, top: 2, bottom: 2 })
          .borderRadius(5)
          .backgroundColor($r('sys.color.comp_background_primary'))
          .flexShrink(0)
        Text(this.activeSummaryLine())
          .fontSize(this.compact ? 12 : 13)
          .fontFamily(this.isMonoActive() ? 'monospace' : 'sans-serif')
          .fontColor($r('sys.color.font_primary'))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
        if ((this.row.shellCount || 0) > 0) {
          Text(String(this.row.shellCount || 0) + ' 后台终端')
            .fontSize(10)
            .fontWeight(FontWeight.Medium)
            .fontColor(ACCENT_SHELL)
            .padding({ left: 5, right: 5, top: 1.5, bottom: 1.5 })
            .borderRadius(999)
            .backgroundColor($r('sys.color.comp_background_primary'))
            .flexShrink(0)
        }
        if (this.row.kind === 'live-work' && (this.row.agentCount || 0) > 0 && this.row.activeToolName !== 'Agent') {
          Text((this.row.agentCount || 0) > 1 ? String(this.row.agentCount) + ' 子智能体' : '子智能体')
            .fontSize(10)
            .fontWeight(FontWeight.Medium)
            .fontColor(ACCENT_BRAND)
            .padding({ left: 5, right: 5, top: 1.5, bottom: 1.5 })
            .borderRadius(999)
            .backgroundColor($r('sys.color.comp_background_primary'))
            .flexShrink(0)
        }
        if ((this.row.failedCount || 0) > 0) {
          Text(String(this.row.failedCount) + ' 失败')
            .fontSize(10)
            .fontWeight(FontWeight.Medium)
            .fontColor('#D97706')
            .padding({ left: 5, right: 5, top: 1.5, bottom: 1.5 })
            .borderRadius(999)
            .backgroundColor($r('sys.color.comp_background_primary'))
            .flexShrink(0)
        }
        Text(formatClockElapsed(this.cmdBaseMs, this.nowMs))
          .fontSize(this.compact ? 11 : 12)
          .fontFamily('monospace')
          .fontWeight(FontWeight.Medium)
          .fontColor(ACCENT_BRAND)
          .flexShrink(0)
        if (this.row.summaryHeadline) {
          Text(this.row.summaryHeadline)
            .fontSize(10)
            .fontColor($r('sys.color.font_secondary'))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .constraintSize({ maxWidth: 112 })
            .padding({ left: 5, right: 5, top: 1.5, bottom: 1.5 })
            .borderRadius(999)
            .backgroundColor($r('sys.color.comp_background_primary'))
            .flexShrink(1)
        } else if (this.row.liveSteps && this.row.liveSteps.length > 1) {
          Text(String(this.row.liveSteps.length) + '步')
            .fontSize(10)
            .fontColor($r('sys.color.font_secondary'))
            .padding({ left: 5, right: 5, top: 1.5, bottom: 1.5 })
            .borderRadius(999)
            .backgroundColor($r('sys.color.comp_background_primary'))
            .flexShrink(0)
        }
        if (this.canExpand()) {
          SymbolGlyph(this.expanded ? $r('sys.symbol.chevron_down') : $r('sys.symbol.chevron_right'))
            .fontSize(11)
            .fontColor([$r('sys.color.font_secondary')])
            .flexShrink(0)
        }
      }.width('100%').alignItems(VerticalAlign.Center)
        .padding({ left: 10, right: 10, top: this.compact ? 7 : 9, bottom: this.compact ? 7 : 9 })
        .borderRadius(11)
        .backgroundColor($r('sys.color.comp_background_tertiary'))
        .border((this.row.failedCount || 0) > 0 ? { width: 0.8, color: '#D97706' } : { width: 0 })
        .onClick(() => { if (this.canExpand()) this.expanded = !this.expanded; })

      if (this.expanded && this.canExpand()) {
        Column({ space: 4 }) {
          if (this.row.liveShells && this.row.liveShells.length > 0) {
            ForEach(this.row.liveShells, (sh: ActiveShellItem) => {
              Row({ space: 6 }) {
                Circle().width(6).height(6).fill(ACCENT_SHELL).flexShrink(0)
                Text('后台终端')
                  .fontSize(10).fontWeight(FontWeight.Medium).fontColor(ACCENT_SHELL)
                  .padding({ left: 5, right: 5, top: 1.5, bottom: 1.5 })
                  .borderRadius(4).backgroundColor($r('sys.color.comp_background_primary')).flexShrink(0)
                Text((sh.label || sh.command || '运行中') + ' · 运行中')
                  .fontSize(this.compact ? 11.5 : 12.5)
                  .fontColor($r('sys.color.font_primary'))
                  .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
                Text(formatClockElapsed(this.baseStart(sh.startedAt || this.row.shellStartedAt || this.row.startedAt), this.nowMs))
                  .fontSize(11).fontFamily('monospace').fontWeight(FontWeight.Medium).fontColor(ACCENT_BRAND).flexShrink(0)
              }.width('100%').alignItems(VerticalAlign.Center)
                .padding({ left: 8, right: 8, top: 5, bottom: 5 })
                .borderRadius(8)
                .backgroundColor($r('sys.color.comp_background_tertiary'))
            }, (sh: ActiveShellItem) => 'sh:' + sh.key + ':' + (sh.taskId || '') + ':' + sh.phase)
          } else if ((this.row.shellCount || 0) > 0) {
            Row({ space: 6 }) {
              Circle().width(6).height(6).fill(ACCENT_SHELL).flexShrink(0)
              Text('后台终端')
                .fontSize(10).fontWeight(FontWeight.Medium).fontColor(ACCENT_SHELL)
                .padding({ left: 5, right: 5, top: 1.5, bottom: 1.5 })
                .borderRadius(4).backgroundColor($r('sys.color.comp_background_primary')).flexShrink(0)
              Text(this.shellTitle() + ' · 运行中')
                .fontSize(this.compact ? 11.5 : 12.5)
                .fontColor($r('sys.color.font_primary'))
                .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
              Text(formatClockElapsed(this.baseStart(this.row.shellStartedAt || this.row.startedAt), this.nowMs))
                .fontSize(11).fontFamily('monospace').fontWeight(FontWeight.Medium).fontColor(ACCENT_BRAND).flexShrink(0)
            }.width('100%').alignItems(VerticalAlign.Center)
              .padding({ left: 8, right: 8, top: 5, bottom: 5 })
              .borderRadius(8)
              .backgroundColor($r('sys.color.comp_background_tertiary'))
          }
          if (this.row.liveAgents && this.row.liveAgents.length > 0) {
            ForEach(this.row.liveAgents, (ag: ActiveAgentItem) => {
              Row({ space: 6 }) {
                Circle().width(6).height(6).fill(ACCENT_BRAND).flexShrink(0)
                Text('子智能体')
                  .fontSize(10).fontWeight(FontWeight.Medium).fontColor(ACCENT_BRAND)
                  .padding({ left: 5, right: 5, top: 1.5, bottom: 1.5 })
                  .borderRadius(4).backgroundColor($r('sys.color.comp_background_primary')).flexShrink(0)
                Text(ag.name + (ag.activity ? ' · ' + ag.activity : (ag.phase === 'queued' ? ' · 排队中' : '')))
                  .fontSize(this.compact ? 11.5 : 12.5)
                  .fontColor($r('sys.color.font_primary'))
                  .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
                Text(formatClockElapsed(this.baseStart(ag.startedAt || this.row.agentStartedAt || this.row.startedAt), this.nowMs))
                  .fontSize(11).fontFamily('monospace').fontWeight(FontWeight.Medium).fontColor(ACCENT_BRAND).flexShrink(0)
              }.width('100%').alignItems(VerticalAlign.Center)
                .padding({ left: 8, right: 8, top: 5, bottom: 5 })
                .borderRadius(8)
                .backgroundColor($r('sys.color.comp_background_tertiary'))
            }, (ag: ActiveAgentItem) => 'ag:' + ag.key + ':' + ag.phase + ':' + (ag.activity || ''))
          } else if (this.row.kind === 'live-work' && ((this.row.agentCount && this.row.agentCount > 0) || (this.row.agentLabel && !(this.row.shellCount && this.row.shellCount > 0)))) {
            Row({ space: 6 }) {
              Circle().width(6).height(6).fill(ACCENT_BRAND).flexShrink(0)
              Text('子智能体')
                .fontSize(10).fontWeight(FontWeight.Medium).fontColor(ACCENT_BRAND)
                .padding({ left: 5, right: 5, top: 1.5, bottom: 1.5 })
                .borderRadius(4).backgroundColor($r('sys.color.comp_background_primary')).flexShrink(0)
              Text(this.subagentTitle() + (this.row.agentName ? ' · ' + this.row.agentName : ''))
                .fontSize(this.compact ? 11.5 : 12.5)
                .fontColor($r('sys.color.font_primary'))
                .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
              Text(formatClockElapsed(this.baseStart(this.row.agentStartedAt || this.row.startedAt), this.nowMs))
                .fontSize(11).fontFamily('monospace').fontWeight(FontWeight.Medium).fontColor(ACCENT_BRAND).flexShrink(0)
            }.width('100%').alignItems(VerticalAlign.Center)
              .padding({ left: 8, right: 8, top: 5, bottom: 5 })
              .borderRadius(8)
              .backgroundColor($r('sys.color.comp_background_tertiary'))
          }
          if (this.row.liveSteps && this.row.liveSteps.length > 0) {
            ForEach(this.row.liveSteps, (step: LiveStep) => {
              Column({ space: 4 }) {
                Row({ space: 6 }) {
                  if (step.running) {
                    Circle().width(6).height(6).fill(ACCENT_BRAND).flexShrink(0)
                  } else if (step.failed) {
                    SymbolGlyph($r('sys.symbol.xmark')).fontSize(10).fontColor(['#D9534F']).flexShrink(0)
                  } else {
                    SymbolGlyph($r('sys.symbol.checkmark')).fontSize(10).fontColor(['#34986B']).flexShrink(0)
                  }
                  if (step.name) {
                    Text(toolBadgeForName(step.name).tag)
                      .fontSize(10)
                      .fontWeight(FontWeight.Medium)
                      .fontColor(step.running ? toolBadgeForName(step.name).color : $r('sys.color.font_secondary'))
                      .padding({ left: 5, right: 5, top: 1.5, bottom: 1.5 })
                      .borderRadius(4)
                      .backgroundColor($r('sys.color.comp_background_primary'))
                      .flexShrink(0)
                  }
                  Text(step.command ? stripToolPrefix(step.command, step.name) : (step.text || '处理中'))
                    .fontSize(this.compact ? 11.5 : 12.5)
                    .fontFamily(step.command ? 'monospace' : 'sans-serif')
                    .fontColor(step.running ? $r('sys.color.font_primary') : $r('sys.color.font_secondary'))
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .layoutWeight(1)
                  if (step.running) {
                    Text(formatClockElapsed(this.baseStart(step.startedAt || this.cmdBaseMs), this.nowMs))
                      .fontSize(11)
                      .fontFamily('monospace')
                      .fontWeight(FontWeight.Medium)
                      .fontColor(ACCENT_BRAND)
                      .flexShrink(0)
                  } else if (step.durationMs && step.durationMs >= 100) {
                    Text(formatStepDurationMs(step.durationMs))
                      .fontSize(10.5)
                      .fontFamily('monospace')
                      .fontColor($r('sys.color.font_secondary'))
                      .flexShrink(0)
                  }
                }.width('100%').alignItems(VerticalAlign.Center)
                  .padding({ left: 8, right: 8, top: 5, bottom: 5 })
                  .borderRadius(8)
                  .backgroundColor($r('sys.color.comp_background_tertiary'))
                  .onClick(() => {
                    if (step.detail) {
                      this.openStepId = this.openStepId === step.id ? '' : step.id;
                    }
                  })
                if (step.detail && this.openStepId === step.id) {
                  Text(step.detail)
                    .fontSize(11)
                    .fontFamily('monospace')
                    .lineHeight(16)
                    .fontColor(step.failed ? '#D9534F' : $r('sys.color.font_secondary'))
                    .copyOption(CopyOptions.InApp)
                    .width('100%')
                    .padding({ left: 8, right: 8, top: 6, bottom: 6 })
                    .borderRadius(7)
                    .backgroundColor($r('sys.color.comp_background_primary'))
                }
              }.width('100%')
            }, (step: LiveStep, idx: number) => step.id + ':' + String(idx) + ':' + String(step.running) + ':' + String(step.failed) + ':' + String(this.openStepId === step.id))
          }
        }.width('100%').padding({ left: 8 })
          .border({ width: { left: 2 }, color: $r('sys.color.comp_divider') })
      }
    }.id('liveWork').width('100%').alignItems(HorizontalAlign.Start).padding({ right: 16 })
  }
}

interface ToolBadgeMeta {
  tag: string;
  color: string;
}

function getToolBadgeMeta(m: Message): ToolBadgeMeta {
  if (m.kind === 'thinking') return { tag: '思考', color: '#8E8E93' };
  if (m.kind === 'result') return { tag: (m.failed || m.isError) ? '失败' : '输出', color: (m.failed || m.isError) ? '#D9534F' : '#7A869A' };
  const n = (m.name || '').trim();
  if (n === 'Bash') return { tag: '终端', color: '#4B83E8' };
  if (n === 'Read') return { tag: '读取', color: '#39966E' };
  if (n === 'Edit' || n === 'MultiEdit' || n === 'NotebookEdit') return { tag: '编辑', color: '#D4843E' };
  if (n === 'Write') return { tag: '写入', color: '#D4843E' };
  if (n === 'Grep' || n === 'Glob') return { tag: '检索', color: '#8465E0' };
  if (n === 'Agent' || n === 'Task' || n === 'TaskStop') return { tag: '子智能体', color: ACCENT_BRAND };
  if (n === 'WebFetch' || n === 'WebSearch') return { tag: '联网', color: '#2F95C7' };
  return { tag: n || '工具', color: '#7A869A' };
}

function summarizeWorkStep(m: Message): string {
  if (m.kind === 'start' && m.path) {
    const clean = m.path.replace(/^\/(?:opt\/claude-code\/)?workspace\/claude\//, '').replace(/^\/workspace\//, '');
    const parts = clean.split('/').filter((s: string) => s.length > 0);
    return parts.length > 3 ? '…/' + parts.slice(-3).join('/') : clean;
  }
  const raw = (m.text || '').trim();
  if (!raw) return m.name || '已执行';
  const oneLine = raw.replace(/\s+/g, ' ');
  return oneLine.length > 110 ? oneLine.slice(0, 110) + '…' : oneLine;
}

@Component
struct WorkStepCard {
  @Prop item: Message = { id: '', kind: 'start', text: '' };
  @Prop compact: boolean = false;
  @Prop wide: boolean = false;
  @State open: boolean = false;
  @State copiedTag: string = '';

  private hasDetails(): boolean {
    if (this.item.kind === 'thinking') {
      const t = (this.item.text || '').trim();
      return t.length > 48 || t.includes('\n');
    }
    if (this.item.kind === 'result') {
      const t = (this.item.text || '').trim();
      return t.length > 48 || t.includes('\n');
    }
    const cmd = (this.item.text || '').trim();
    return Boolean(this.item.resultText || this.item.patch || cmd.includes('\n') || cmd.length > 56);
  }

  private dotColor(): string {
    if (this.item.failed || this.item.isError) return '#D9534F';
    if (this.item.kind === 'thinking') return '#9A9AA0';
    if (this.item.name === 'Agent' || this.item.name === 'Task') return ACCENT_BRAND;
    if (this.item.hasResult || this.item.kind === 'start') return '#34986B';
    return '#9A9AA0';
  }

  private isMonoSummary(): boolean {
    if (this.item.kind === 'thinking') return false;
    const n = this.item.name || '';
    return n === 'Bash' || n === 'Read' || n === 'Edit' || n === 'Write' || n === 'MultiEdit' || n === 'Glob' || n === 'Grep' || !!this.item.path;
  }

  private async copyText(label: string, text: string): Promise<void> {
    try {
      await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text));
      this.copiedTag = label;
      setTimeout(() => { if (this.copiedTag === label) this.copiedTag = ''; }, 1500);
    } catch { /* ignore */ }
  }

  private parsedPatch(): ParsedDiff {
    return parseDiff(this.item.patch || '');
  }

  private diffStats(): DiffStat {
    return computePatchStats(this.item.patch);
  }

  build() {
    Column({ space: 6 }) {
      Row({ space: 6 }) {
        Circle()
          .width(6)
          .height(6)
          .fill(this.dotColor())
          .flexShrink(0)
        Text(getToolBadgeMeta(this.item).tag)
          .fontSize(this.compact ? 10 : 11)
          .fontWeight(FontWeight.Medium)
          .fontColor(getToolBadgeMeta(this.item).color)
          .padding({ left: 6, right: 6, top: 2, bottom: 2 })
          .borderRadius(5)
          .backgroundColor($r('sys.color.comp_background_primary'))
          .flexShrink(0)
        Text(summarizeWorkStep(this.item))
          .fontSize(this.compact ? 12 : 13)
          .fontFamily(this.isMonoSummary() ? 'monospace' : 'sans-serif')
          .fontColor(this.item.kind === 'thinking' ? $r('sys.color.font_secondary') : $r('sys.color.font_primary'))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
        if (this.item.patch && (this.diffStats().added > 0 || this.diffStats().removed > 0)) {
          Row({ space: 3 }) {
            if (this.diffStats().added > 0) {
              Text('+' + String(this.diffStats().added))
                .fontSize(10.5).fontFamily('monospace').fontWeight(FontWeight.Medium)
                .fontColor($r('app.color.syntax_diff_add'))
            }
            if (this.diffStats().removed > 0) {
              Text('-' + String(this.diffStats().removed))
                .fontSize(10.5).fontFamily('monospace').fontWeight(FontWeight.Medium)
                .fontColor($r('app.color.syntax_diff_del'))
            }
          }.padding({ left: 5, right: 5, top: 1.5, bottom: 1.5 })
            .borderRadius(4).backgroundColor($r('sys.color.comp_background_primary')).flexShrink(0)
        }
        if (this.item.failed || this.item.isError) {
          Text('失败')
            .fontSize(10)
            .fontWeight(FontWeight.Medium)
            .fontColor('#D9534F')
            .flexShrink(0)
        } else if (this.item.kind === 'start' && this.item.hasResult) {
          SymbolGlyph($r('sys.symbol.checkmark'))
            .fontSize(11)
            .fontColor(['#34986B'])
            .flexShrink(0)
        }
        if (this.hasDetails()) {
          SymbolGlyph(this.open ? $r('sys.symbol.chevron_down') : $r('sys.symbol.chevron_right'))
            .fontSize(11)
            .fontColor([$r('sys.color.font_secondary')])
            .flexShrink(0)
        }
      }.width('100%').alignItems(VerticalAlign.Center)
        .onClick(() => { if (this.hasDetails()) this.open = !this.open; })

      if (this.open && this.hasDetails()) {
        if (this.item.kind === 'thinking') {
          Text(this.item.text || '')
            .fontSize(this.compact ? 12 : 13)
            .lineHeight(this.compact ? 18 : 20)
            .fontColor($r('sys.color.font_secondary'))
            .copyOption(CopyOptions.InApp)
            .width('100%')
            .padding({ left: 8, top: 2, bottom: 2 })
            .border({ width: { left: 2 }, color: $r('sys.color.comp_divider') })
        } else if (this.item.kind === 'result') {
          Column({ space: 4 }) {
            Row() {
              Text((this.item.failed || this.item.isError) ? '错误输出' : '执行输出')
                .fontSize(11).fontColor((this.item.failed || this.item.isError) ? '#D9534F' : $r('sys.color.font_secondary')).layoutWeight(1)
              Text(this.copiedTag === 'res' ? '已复制' : '复制')
                .fontSize(11).fontColor($r('sys.color.font_secondary'))
                .padding({ left: 6, right: 2, top: 2, bottom: 2 })
                .onClick(() => { void this.copyText('res', this.item.text || ''); })
            }.width('100%')
            Scroll() {
              AnsiTextView({
                text: this.item.text || '',
                fontSize: this.compact ? 11 : 12,
                lineHeight: this.compact ? 16 : 18,
                failed: this.item.failed === true || this.item.isError === true
              })
            }.width('100%').constraintSize({ maxHeight: this.compact ? 140 : this.wide ? 260 : 190 }).scrollBar(BarState.Auto)
              .padding(8).borderRadius(8).backgroundColor($r('sys.color.comp_background_primary'))
          }.width('100%')
        } else {
          if ((this.item.text || '').trim().length > 0 && ((this.item.text || '').includes('\n') || (this.item.text || '').trim().length > 56)) {
            Column({ space: 4 }) {
              Row() {
                Text(this.item.name === 'Bash' ? '命令' : '参数')
                  .fontSize(11).fontColor($r('sys.color.font_secondary')).layoutWeight(1)
                Text(this.copiedTag === 'cmd' ? '已复制' : '复制')
                  .fontSize(11).fontColor($r('sys.color.font_secondary'))
                  .padding({ left: 6, right: 2, top: 2, bottom: 2 })
                  .onClick(() => { void this.copyText('cmd', this.item.text || ''); })
              }.width('100%')
              Scroll() {
                Text((this.item.text || '').trim())
                  .fontSize(this.compact ? 11 : 12).lineHeight(this.compact ? 16 : 18).fontFamily('monospace')
                  .fontColor($r('sys.color.font_primary')).copyOption(CopyOptions.InApp).width('100%')
              }.width('100%').constraintSize({ maxHeight: 150 }).scrollBar(BarState.Auto)
                .padding(8).borderRadius(8).backgroundColor($r('sys.color.comp_background_primary'))
            }.width('100%')
          }
          if (this.item.patch) {
            DiffViewCard({
              rows: this.parsedPatch().rows,
              rawText: this.item.patch,
              title: this.item.path ? fileLabel(this.item.path) : '代码变更',
              added: this.diffStats().added,
              removed: this.diffStats().removed,
              bodySize: this.compact ? 13 : 15,
              available: this.wide ? 540 : 340,
              compact: this.compact
            })
          }
          if (this.item.resultText) {
            Column({ space: 4 }) {
              Row() {
                Text(this.item.failed ? '错误输出' : '输出')
                  .fontSize(11).fontColor(this.item.failed ? '#D9534F' : $r('sys.color.font_secondary')).layoutWeight(1)
                Text(this.copiedTag === 'out' ? '已复制' : '复制')
                  .fontSize(11).fontColor($r('sys.color.font_secondary'))
                  .padding({ left: 6, right: 2, top: 2, bottom: 2 })
                  .onClick(() => { void this.copyText('out', this.item.resultText || ''); })
              }.width('100%')
              Scroll() {
                AnsiTextView({
                  text: this.item.resultText,
                  fontSize: this.compact ? 11 : 12,
                  lineHeight: this.compact ? 16 : 18,
                  failed: this.item.failed === true
                })
              }.width('100%').constraintSize({ maxHeight: this.compact ? 140 : this.wide ? 260 : 190 }).scrollBar(BarState.Auto)
                .padding(8).borderRadius(8).backgroundColor($r('sys.color.comp_background_primary'))
            }.width('100%')
          }
        }
      }
    }.width('100%').alignItems(HorizontalAlign.Start)
      .padding({ left: 10, right: 10, top: this.compact ? 6 : 7, bottom: this.compact ? 6 : 7 })
      .borderRadius(9)
      .backgroundColor($r('sys.color.comp_background_tertiary'))
      .border({ width: { left: 2.5 }, color: this.dotColor() })
  }
}

@Component
struct ConnectionLabel {
  @Prop online:boolean = false;
  @Prop label:string = '';
  @Prop prefix:string = '';
  @Prop labelSize:number = 12;
  @Prop marker:string = '';
  private isAlertState(): boolean {
    return !this.online && (this.label === '未连接' || this.label === '待连接' || this.label === '等待网络' || this.label.startsWith('未连接') || this.label.startsWith('已在其他设备接管'));
  }
  build() {
    Row({space:5}) {
      if (this.prefix) { Text(this.prefix).fontSize(this.labelSize).maxLines(1).fontColor($r('sys.color.font_secondary')).flexShrink(1) }
      if (this.online) { Circle().id(this.marker).width(7).height(7).fill('#2A8668').flexShrink(0).accessibilityLevel('no') }
      Text(this.label).fontSize(this.labelSize).maxLines(1)
        .fontColor(this.isAlertState() ? ACCENT_ORANGE : $r('sys.color.font_secondary'))
    }
  }
}
@Component
struct CommandDivider {
  @Prop label: string = '';
  @Prop detail: string = '';
  @Prop failed: boolean = false;
  @State open: boolean = false;

  build() {
    Column({space:6}) {
      Row({space:8}) {
        Divider().layoutWeight(1).color($r('sys.color.comp_divider'))
        Row({space:4}) {
          Text(this.label).fontSize(12).textAlign(TextAlign.Center)
            .fontColor(this.failed ? $r('app.color.syntax_number') : $r('sys.color.font_secondary')).flexShrink(1)
          if (this.detail) {
            SymbolGlyph(this.open ? $r('sys.symbol.chevron_down') : $r('sys.symbol.chevron_right'))
              .fontSize(11).fontColor([$r('sys.color.font_secondary')])
          }
        }.constraintSize({maxWidth:'78%',minHeight:this.detail ? 40 : 24})
          .accessibilityGroup(true).accessibilityText(this.label + (this.detail ? (this.open ? '，收起详情' : '，展开详情') : ''))
          .onClick(() => { if (this.detail) this.open=!this.open; })
        Divider().layoutWeight(1).color($r('sys.color.comp_divider'))
      }.width('100%')
      if (this.open && this.detail) {
        Scroll() {
          Text(this.detail).width('100%').fontSize(13).fontFamily('monospace').lineHeight(20)
            .fontColor($r('sys.color.font_secondary')).copyOption(CopyOptions.InApp).padding(10)
        }.width('100%').constraintSize({maxHeight:220}).scrollBar(BarState.Auto)
          .backgroundColor($r('sys.color.comp_background_tertiary')).borderRadius(8)
      }
    }.width('100%')
  }
}
@Entry
@Component
struct Index {
  private core: Remote = new Remote(getContext(this) as common.UIAbilityContext);
  private localDb: LocalStore = new LocalStore(getContext(this) as common.UIAbilityContext);
  @StorageProp('edgeTop') edgeTop: number = 0;
  @StorageProp('edgeBottom') edgeBottom: number = 0;
  @StorageProp('edgeLeft') edgeLeft: number = 0;
  @StorageProp('edgeRight') edgeRight: number = 0;
  @StorageProp('winWidthVp') winWidthVp: number = 0;
  @StorageProp('winHeightVp') winHeightVp: number = 0;
  @StorageProp('folded') folded: boolean = false;
  @StorageProp('appForeground') @Watch('onViewVisibilityChanged') appForeground: boolean = true;
  @StorageProp('appResumeSeq') @Watch('onAppResume') appResumeSeq: number = 0;
  @StorageProp('networkOnline') networkOnline: boolean = true;
  @StorageProp('networkChangeSeq') @Watch('onNetworkChange') networkChangeSeq: number = 0;
  @StorageProp('networkLostSeq') @Watch('onNetworkLost') networkLostSeq: number = 0;
  @StorageProp('notifyOpenSid') @Watch('onNotifyOpenSid') notifyOpenSid: string = '';
  @StorageProp('unreadBadgeTotal') unreadBadgeTotal: number = 0;
  @StorageProp('unreadBadgeVersion') unreadBadgeVersion: number = 0;
  @StorageProp('pushTokenStatus') pushTokenStatus: string = '等待获取';
  @StorageProp('pushTokenPreview') pushTokenPreview: string = '';
  @StorageProp('pushTokenSeq') @Watch('onPushTokenReady') pushTokenSeq: number = 0;
  @State remotePushConfigured: boolean = false;
  @State pushCopyFeedback: string = '';
  private lastRegisteredPushKey: string = '';
  private pushSyncInflight: boolean = false;
  @State showSplash: boolean = true;
  @State splashOpacity: number = 1;
  @State promptDetailOpen: boolean = false;
  @State approvalDetailOpenId: string = '';
  @State fileActionStatus: string = '';
  @State manualRefreshing: boolean = false;
  private lastSavedSyncAt: number = 0;
  private lastControlAt: number = 0;
  private sendChain: Promise<void> = Promise.resolve();
  private fileActionRunning: boolean = false;
  private notifySid: string = '';
  private wasWorkingForNotify: boolean = false;
  private lastNotifiedEndKey: string = '';
  private pendingNotifyTimer: number = -1;
  @State widthVp: number = 0;
  @State heightVp: number = 0;
  @State logFilter: string = 'ALL';
  @State logEntries: LogEntry[] = [];
  @State dbStats: LocalDbStats = { sessions: 0, messages: 0 };
  @State quotaSource: string = '';
  @State quotaSampledAt: number = 0;
  private latestLifecycleQuota?: LifecycleQuota = undefined;
  private lastPersistedOffset: number = -1;
  private nextAgentCheck: number = 0;
  @State rail: boolean = true;
  private readonly restingComposerHeight: number = 50;
  @State presentSheet: boolean = true;
  private sheetResizeTimer: number = -1;
  @State @Watch('onViewVisibilityChanged') workspace: boolean = true;
  @State @Watch('onViewVisibilityChanged') panel: string = '';
  private afterPairing: string = '';
  @State host: Host = { name: '', address: '', port: '22', user: '', pin: '' };
  @State devices: Host[] = [];
  @State deviceKey: Identity = { id: '', publicKey: '' };
  @State nameValue: string = '';
  @State addr: string = '';
  @State port: string = '22';
  @State user: string = '';
  @State password: string = '';
  @State fingerprint: string = '';
  @State titleValue: string = '';
  @State path: string = WORKSPACE;
  @State claudeWorkspacePath: string = '';
  @State workspacePathInput: string = '';
  @State pickingWorkspaceDir: boolean = false;
  private workspaceBindReturn: string = 'settings';
  private fileListSource: string = 'default';
  @State keyword: string = '';
  @State catalog: Session[] = [];
  private catalogScroller: Scroller = new Scroller();
  private firstCatalogRow: number = 0;
  @State saved: Session[] = [];
  @State sidebarTarget?: Session = undefined;
  @State @Watch('onViewVisibilityChanged') selected: string = '';
  @State titleText: string = '';
  @State messages: Message[] = [];
  @State liveWorkRow?: Message = undefined;
  @State approvals: Approval[] = [];
  @State live: boolean = false;
  @State connecting: boolean = false;
  @State creatingSession: boolean = false;
  @State ready: boolean = false;
  @State connectedSids: string[] = [];
  @State connectingSid: string = '';
  @State takenOverSids: string[] = [];
  private wantAttachedSelected: boolean = false;
  private pendingOpenRequest?: PendingOpenRequest = undefined;
  @State busy: boolean = false;
  @State issue: string = '';
  private refreshError:string = '';
  @State draft: string = '';
  @State queue: QueuedItem[] = [];
  @State attachments:Attachment[]=[];
  @State activeAttachment?:Attachment=undefined;
  private parsedAttachments:Map<string,AttachmentMessage>=new Map();
  private sentThumbCache: Map<string, string> = new Map();
  private sentThumbPending: Set<string> = new Set();
  private sentThumbFailed: Set<string> = new Set();
  @State sentThumbVersion: number = 0;
  @State uploading:string='';
  @State uploadBytes:number=0;
  private uploadId:string='';
  private stopUploads:boolean=false;
  @State chosenQueueId: string = '';
  @State question?: Question = undefined;
  @State unparsedPromptLines: string[] = [];
  @State answerDraft: string = '';
  @State copiedReplyId: string = '';
  private lastUserSendAt: number = 0;
  private questionMissCount: number = 0;
  @State foldWork: boolean = true;
  private records: Message[] = [];
  private sentEchoes: Message[] = [];
  @State earlierBoundary: number = 0;
  @State firstTurn: number = 0;
  private hasEarlier(): boolean {
    return this.firstTurn > 0 || this.earlierBoundary > 0;
  }
  @State loadingEarlier: boolean = false;
  @State earlierError: string = '';
  private firstChatItem: number = 0;
  private lastChatItem: number = 0;
  private chatHeight: number = 0;
  @State atChatBottom: boolean = true;
  private pendingScrollToBottom: boolean = false;
  private bottomScrollTimer: number = -1;
  private bottomSettleTimer: number = -1;
  private scrollingToLatestUntil: number = 0;
  private suppressAutoLoadUntil: number = 0;
  private lastPromptLogKey: string = '';
  private historyInFlight: boolean = false;
  private overrides: Record<string,boolean> = {};
  @State screen: Screen = {};
  @State meters:UsageMeter[] = [];
  @State filePath: string = '';
  @State fileRows: FileItem[] = [];
  @State moreFiles: boolean = false;
  @State openedFile: string = '';
  @State preview: FilePreview = {};
  @State previewing: boolean = false;
  private fileRoot: string = '';
  private openedRoot: string = '';
  private previewScroller: Scroller = new Scroller();
  private fileScroller:Scroller = new Scroller();
  private matchScroller:Scroller = new Scroller();
  private firstFileRow:number = 0;
  private firstMatchRow:number = 0;
  private sheetScroller: Scroller = new Scroller();
  private sheetOffset: number = 0;
  private refCache: Map<string,MessageFileCache> = new Map();
  private fileExistsCache: Map<string, boolean> = new Map();
  private fileExistsPending: Set<string> = new Set();
  @State fileExistsVersion: number = 0;
  private lastFalseReprobeAt: number = 0;
  @State sourceLines: PreviewLines = new PreviewLines('');
  @State reading: boolean = false;
  @State readBlocks: ReadBlock[] = [];
  private readerScroller:Scroller = new Scroller();
  private history:ReaderState[] = [];
  @State inlineMatches:boolean=false;
  @State targetLine: number = 0;
  @State fileQuery: string = '';
  @State candidates: Choice[] = [];
  private candidateLine: number = 0;
  @State searchNote: string = '';
  @State field: string = '';
  @State choiceData: ControlData = {};
  @State risk: boolean = false;
  private pickerToken: string = '';
  @State private applyingSetting: string = '';
  @State exclusive: boolean = false;
  @State conflict?: SessionConflict = undefined;
  @State confirmConflictAction: boolean = false;
  private autoDetachNextAt: number = 0;
  private timer: number = -1;
  private bgKeepaliveTimer: number = -1;
  private reconnectTimer: number = -1;
  private networkDebounceTimer: number = -1;
  private reconnectAttempt: number = 0;
  private manualDisconnect: boolean = false;
  private lastLinkCheckAt: number = 0;
  private polling: boolean = false;
  private pageShownOnce: boolean = false;
  private idleCallback?: () => void;
  private connectPromise?: Promise<boolean> = undefined;
  private resumePromise?: Promise<boolean> = undefined;
  private scroller: Scroller = new Scroller();
  private mathWebCtrl: webview.WebviewController = new webview.WebviewController();
  private hostId(h: Host): string { return JSON.stringify([h.address, h.port, h.user]); }
  private storage(k: string): string { return this.hostId(this.host) + '-' + k; }
  private syncConnectedSids(): void {
    this.connectedSids = this.core.attachedSids();
  }
  private isSessionConnected(sid: string): boolean {
    return !!sid && this.live && this.connectedSids.includes(sid);
  }
  private isTakenOver(sid: string): boolean {
    return !!sid && this.takenOverSids.includes(sid);
  }
  private clearTakenOver(sid: string): void {
    if (!sid || !this.takenOverSids.includes(sid)) return;
    this.takenOverSids = this.takenOverSids.filter((id: string) => id !== sid);
  }
  private markTakenOver(sid: string): void {
    if (!sid) return;
    this.core.forgetAttached(sid);
    this.syncConnectedSids();
    if (!this.takenOverSids.includes(sid)) {
      this.takenOverSids = this.takenOverSids.concat([sid]);
    }
    if (this.selected === sid) {
      this.wantAttachedSelected = false;
      this.ready = false;
      this.exclusive = false;
      this.screen = {};
      this.question = undefined;
      this.approvals = [];
      if (this.issue === this.refreshError || isPeerDetachedError(this.issue) || this.issue.includes('远端会话已结束或已切换')) {
        this.issue = '';
      }
      this.refreshError = '';
    }
    appLog.info('Session', 'Detached by peer sid=' + sid.slice(0, 8));
  }
  private persistLastSelected(sid: string): void {
    if (!this.host.address) return;
    void this.core.save(this.storage('last-selected'), sid);
  }
  aboutToAppear(): void {
    liveViewActivity.onBinding = async (sid: string, activityId: number, active: boolean): Promise<void> => {
      await this.core.bindLiveView(harmonyPush.getDeviceId(), sid, activityId, active);
    };
    this.core.onBackgroundDetached = (events: BackgroundDetachEvent[]) => {
      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        if (ev.peerDetached) {
          this.markTakenOver(ev.sid);
        } else {
          this.core.forgetAttached(ev.sid);
          this.syncConnectedSids();
          if (this.selected === ev.sid) {
            this.ready = false;
            this.exclusive = false;
            this.screen = {};
            this.question = undefined;
            this.approvals = [];
          }
        }
      }
    };
    this.devices = JSON.parse(this.core.get('hosts') || '[]') as Host[];
    const current = this.core.get('current');
    const h = this.devices.find((v: Host) => this.hostId(v) === current) || this.devices[0];
    if (h) this.choose(h);
    this.deviceKey = JSON.parse(this.core.get('key') || '{"id":"","publicKey":""}') as Identity;
    this.foldWork = this.core.get('foldWork') !== 'off';
    this.rail = this.core.get('rail') !== 'closed';
    this.startPolling();
    setTimeout(() => {
      try {
        this.getUIContext().animateTo({ duration: 240, curve: Curve.EaseOut }, () => {
          this.splashOpacity = 0;
        });
      } catch {
        this.splashOpacity = 0;
      }
      setTimeout(() => { this.showSplash = false; }, 260);
    }, 580);
    if (this.host.pin && this.deviceKey.id) {
      const lastSid = this.core.get(this.storage('last-selected'));
      const restoreTarget = lastSid ? this.saved.find((item: Session) => item.id === lastSid) : undefined;
      if (restoreTarget) {
        void this.restoreLastSessionOnLaunch(restoreTarget);
      } else {
        void this.ensureHostConnected(false, true);
      }
    }
  }
  private async restoreLastSessionOnLaunch(target: Session): Promise<void> {
    this.connectingSid = target.id;
    this.wantAttachedSelected = true;
    try {
      const hydrated = await this.hydrateFromCache(target, false);
      if (hydrated) this.workspace = false;
      const ok = await this.ensureHostConnected(hydrated, true);
      if (!ok) return;
      if (this.selected && this.selected !== target.id) return;
      await this.run(() => this.resumeSaved(target, false, hydrated));
    } finally {
      if (this.connectingSid === target.id) this.connectingSid = '';
    }
  }
  private isViewingSessionForeground(sid: string): boolean {
    if (!sid || !this.appForeground || this.selected !== sid) return false;
    if (this.panel) return false;
    if (this.effWidthVp() < 600 && this.workspace) return false;
    return true;
  }
  private clearVisibleSessionBadge(): void {
    if (this.selected && this.isViewingSessionForeground(this.selected)) {
      void taskNotifier.clearSessionUnread(this.selected);
    }
  }
  private onViewVisibilityChanged(): void {
    this.clearVisibleSessionBadge();
  }
  private sessionUnreadCount(sid: string): number {
    // Reference unreadBadgeVersion so ArkUI re-evaluates badge counts reactively.
    const _v = this.unreadBadgeVersion;
    if (_v < 0) return 0;
    return taskNotifier.getSessionUnread(sid);
  }
  private formatBadgeCount(count: number): string {
    return count > 99 ? '99+' : String(count);
  }
  private onPushTokenReady(): void {
    void this.syncPushRegistration(false);
  }
  private async syncPushRegistration(force: boolean = false): Promise<void> {
    if (!this.live || this.pushSyncInflight) return;
    const token = harmonyPush.getToken();
    if (!token) return;
    const hostKey = this.hostId(this.host);
    if (!hostKey) return;
    const regKey = hostKey + ':' + token;
    if (!force && regKey === this.lastRegisteredPushKey) return;
    this.pushSyncInflight = true;
    try {
      const res = await this.core.registerPushDevice(harmonyPush.getDeviceId(), token);
      if (res.registered) {
        this.lastRegisteredPushKey = regKey;
        this.remotePushConfigured = res.pushConfigured;
        appLog.info('Push', 'Registered device on host pushConfigured=' + String(res.pushConfigured) + ' devices=' + String(res.deviceCount));
      }
    } catch (e) {
      appLog.warn('Push', 'Remote push registration skipped: ' + ((e as Error).message || String(e)));
    } finally {
      this.pushSyncInflight = false;
    }
  }
  private onNotifyOpenSid(): void {
    const sid = this.notifyOpenSid;
    if (!sid) return;
    AppStorage.setOrCreate('notifyOpenSid', '');
    void taskNotifier.clearSessionUnread(sid);
    this.panel = '';
    if (sid === this.selected) {
      this.workspace = false;
      return;
    }
    const match = this.saved.find((s: Session) => s.id === sid);
    if (match) this.openSavedImmediate(match);
  }
  private resetNotifyState(): void {
    if (this.pendingNotifyTimer >= 0) {
      clearTimeout(this.pendingNotifyTimer);
      this.pendingNotifyTimer = -1;
    }
    this.wasWorkingForNotify = false;
    this.notifySid = '';
    liveViewActivity.clear();
  }
  private isTerminalAuthoritativeIdle(): boolean {
    return this.ready && !this.conflict?.busyExternal && (this.screen.phase === 'idle' || this.screen.phase === 'draft') && this.screen.nativeInput !== 'busy' && !this.screen.backgroundTasks;
  }
  private syncLiveView(): void {
    const sid = this.selected;
    if (!sid || !this.live) {
      liveViewActivity.clear();
      return;
    }
    const title = this.titleText || 'Claude Remote';
    const live = this.liveWorkRow;
    const stepCount = live?.liveSteps ? live.liveSteps.length : 0;
    const subagents = live?.agentCount ?? 0;
    const shells = live?.shellCount ?? 0;
    const terminalIdle = this.isTerminalAuthoritativeIdle();

    let phase: LiveWorkPhase = 'idle';
    let shortTitle = '工作中';
    let detail = '';
    let actionId = '';
    let startedAtMs: number | undefined = undefined;

    if (this.approvals.length > 0 || this.screen.phase === 'approval' || (this.screen.pendingApprovalCount ?? 0) > 0) {
      phase = 'approval';
      shortTitle = '待审批';
      const tool = this.approvals.length > 0 ? this.approvals[0].tool : '';
      detail = tool ? '请求使用 ' + tool.slice(0, 40) : 'Claude 正在等待工具授权';
      actionId = 'approval:' + tool;
    } else if (this.question || this.screen.phase === 'menu') {
      phase = 'question';
      shortTitle = '待选择';
      detail = this.question?.title ? this.question.title.slice(0, 56) : 'Claude 正在等待你的选择';
      actionId = 'question:' + (this.question?.id || 'menu');
    } else if (live && (live.kind === 'live-agents' || subagents > 0)) {
      if (shells > 0 && subagents === 0) {
        phase = 'shells';
        shortTitle = shells > 1 ? String(shells) + '个终端' : '后台终端';
        detail = (live.shellLabel || live.text || '后台终端运行中').slice(0, 64);
        actionId = 'shells:' + live.id + ':' + String(shells);
        startedAtMs = live.shellStartedAt || live.startedAt;
      } else {
        phase = 'agents';
        shortTitle = subagents > 1 ? String(subagents) + '个代理' : '子代理';
        detail = (live.agentLabel || live.text || '子代理运行中').slice(0, 64);
        actionId = 'agents:' + live.id;
        startedAtMs = live.agentStartedAt || live.startedAt;
      }
    } else if (terminalIdle) {
      phase = 'idle';
    } else if (live && live.activeToolName && live.activeToolName !== 'thinking') {
      phase = 'tool';
      let startPath: string | undefined = undefined;
      if (live.activeToolId) {
        for (let i = this.records.length - 1; i >= 0; i--) {
          const rec = this.records[i];
          if (rec.kind === 'start' && rec.tool === live.activeToolId) {
            startPath = rec.path;
            break;
          }
        }
      }
      const desc = describeLiveTool(live.activeToolName, live.runningCmd || live.text, startPath);
      shortTitle = desc.shortTitle;
      detail = desc.detail;
      actionId = 'tool:' + (live.activeToolId || live.id);
      startedAtMs = live.cmdStartedAt || live.startedAt;
    } else if (live && (live.activeToolName === 'thinking' || (live.text || '').indexOf('思考') >= 0)) {
      phase = 'thinking';
      shortTitle = '思考中';
      detail = (live.text || '正在思考').slice(0, 60);
      actionId = 'thinking:' + live.id;
      startedAtMs = live.cmdStartedAt || live.startedAt;
    } else if (live || this.screen.phase === 'busy' || this.screen.nativeInput === 'busy' || Boolean(this.screen.backgroundTasks) || Boolean(this.conflict?.busyExternal)) {
      phase = 'working';
      shortTitle = '工作中';
      detail = (live?.runningCmd || live?.text || this.screen.backgroundTasks || 'Claude 正在处理任务').slice(0, 60);
      actionId = 'working:' + (live?.id || this.screen.phase || 'busy');
      startedAtMs = live?.cmdStartedAt || live?.startedAt;
    }

    // Prevent resumed historical sessions from flashing an ancient turn timestamp while a fresh prompt is starting.
    const now = Date.now();
    if (this.lastUserSendAt > 0 && (this.sentEchoes.length > 0 || now - this.lastUserSendAt < 30_000)) {
      if (!startedAtMs || startedAtMs < this.lastUserSendAt - 2000) {
        startedAtMs = this.lastUserSendAt;
      }
    }

    liveViewActivity.sync({
      sid: sid,
      sessionTitle: title,
      phase: phase,
      detail: detail,
      shortTitle: shortTitle,
      actionId: actionId,
      startedAtMs: startedAtMs,
      stepCount: stepCount,
      activeSubagents: subagents,
      activeShells: shells
    });
  }
  private evaluateTaskCompletionNotification(): void {
    const sid = this.selected;
    if (!sid || !this.ready) return;
    const workingNow = Boolean(this.liveWorkRow) || this.screen.phase === 'busy' || this.screen.nativeInput === 'busy' || Boolean(this.screen.backgroundTasks);
    if (workingNow) {
      if (this.pendingNotifyTimer >= 0) {
        clearTimeout(this.pendingNotifyTimer);
        this.pendingNotifyTimer = -1;
      }
      this.notifySid = sid;
      this.wasWorkingForNotify = true;
      return;
    }
    if (!this.wasWorkingForNotify || this.notifySid !== sid) return;
    if (this.question || this.approvals.length > 0) return;
    if (!this.isTerminalAuthoritativeIdle()) return;
    let finishedMsg: Message | undefined = undefined;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i].kind === 'user') break;
      if (this.messages[i].turnStats) {
        finishedMsg = this.messages[i];
        break;
      }
    }
    const lastId = finishedMsg ? finishedMsg.id : (this.messages.length > 0 ? this.messages[this.messages.length - 1].id : 'idle');
    const endKey = finishedMsg && finishedMsg.turnStats
      ? (sid + ':' + finishedMsg.id + ':' + String(finishedMsg.turnStats.finishedAt))
      : (sid + ':term-idle:' + lastId);
    if (endKey === this.lastNotifiedEndKey) {
      this.wasWorkingForNotify = false;
      return;
    }
    if (this.pendingNotifyTimer >= 0) return;
    const targetSid = sid;
    const targetTitle = this.titleText || 'Claude Remote';
    const preview = finishedMsg && finishedMsg.kind === 'assistant' ? (finishedMsg.text || '') : '任务已完成，点击查看结果';
    const statsText = finishedMsg && finishedMsg.turnStats ? formatTurnStatsText(finishedMsg.turnStats) : '';
    const emitCompletion = (): void => {
      if (this.selected !== targetSid || !this.wasWorkingForNotify) return;
      const stillWorking = Boolean(this.liveWorkRow) || this.screen.phase === 'busy' || this.screen.nativeInput === 'busy' || Boolean(this.screen.backgroundTasks);
      if (stillWorking || this.question || this.approvals.length > 0 || !this.isTerminalAuthoritativeIdle()) return;
      this.wasWorkingForNotify = false;
      this.lastNotifiedEndKey = endKey;
      const viewingForeground = this.isViewingSessionForeground(targetSid);
      if (this.remotePushConfigured && !this.appForeground) {
        // Cloud Push V3 already notifies & increments launcher badge via remote Stop hook; keep in-app unread in sync without double alert.
        taskNotifier.incrementSessionUnread(targetSid, false);
        appLog.info('Notify', 'Deferred duplicate local alert to cloud push sid=' + targetSid.slice(0, 8));
      } else {
        const addBadge = !viewingForeground;
        void taskNotifier.notifyTaskCompleted(this.core.context, targetSid, targetTitle, preview, statsText, addBadge);
      }
      liveViewActivity.sync({
        sid: targetSid,
        sessionTitle: targetTitle,
        phase: 'finished',
        detail: statsText ? '回合已结束 · ' + statsText : '回合已结束',
        shortTitle: '已结束',
        actionId: 'finished:' + endKey,
        stepCount: 0,
        activeSubagents: 0
      });
    };
    const settleDelayMs = !this.appForeground ? 0 : 400;
    if (settleDelayMs === 0) {
      emitCompletion();
      return;
    }
    this.pendingNotifyTimer = setTimeout(() => {
      this.pendingNotifyTimer = -1;
      emitCompletion();
    }, settleDelayMs);
  }
  private clearReconnectTimer(): void {
    if (this.reconnectTimer >= 0) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = -1;
    }
  }
  private canAutoReconnect(): boolean {
    if (this.manualDisconnect || !this.host.pin || !this.deviceKey.id) return false;
    return !['form', 'trust', 'keys', 'authorize', 'forget'].includes(this.panel);
  }
  private scheduleReconnect(reason: string, immediate: boolean = false): void {
    if (!this.canAutoReconnect()) return;
    if (this.connectPromise || this.resumePromise) return;
    this.clearReconnectTimer();
    const delays: number[] = [1000, 2000, 4000, 8000, 15000, 30000];
    const delay = immediate ? 0 : !this.networkOnline ? 15000 : delays[Math.min(this.reconnectAttempt, delays.length - 1)];
    appLog.info('SSH', 'Schedule reconnect reason=' + reason + ' attempt=' + String(this.reconnectAttempt + 1) + ' delayMs=' + String(delay));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = -1;
      if (this.live || !this.canAutoReconnect()) return;
      this.reconnectAttempt += 1;
      void this.ensureAliveAfterResume(true, 'auto:' + reason);
    }, delay);
  }
  private onNetworkLost(): void {
    if (this.networkLostSeq <= 0) return;
    appLog.warn('Net', 'Network lost seq=' + String(this.networkLostSeq) + ' live=' + String(this.live));
    this.clearReconnectTimer();
    if (this.networkDebounceTimer >= 0) {
      clearTimeout(this.networkDebounceTimer);
      this.networkDebounceTimer = -1;
    }
    if (this.live || this.core.owner) {
      void this.core.abort();
      this.live = false;
      this.ready = false;
      this.exclusive = false;
      this.connectedSids = [];
    }
  }
  private onNetworkChange(): void {
    if (this.networkChangeSeq <= 0) return;
    appLog.info('Net', 'Network changed/available seq=' + String(this.networkChangeSeq) + ' live=' + String(this.live));
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();
    if (this.networkDebounceTimer >= 0) {
      clearTimeout(this.networkDebounceTimer);
      this.networkDebounceTimer = -1;
    }
    this.networkDebounceTimer = setTimeout(() => {
      this.networkDebounceTimer = -1;
      if (!this.canAutoReconnect()) return;
      void this.ensureAliveAfterResume(!this.live, 'net-change');
    }, 350);
  }
  private headerStatusLabel(): string {
    if (!this.host.name) return '远端工作区';
    if (this.creatingSession) return '正在新建会话…';
    if (this.selected && this.connectingSid === this.selected) return '连接中…';
    if (this.selected && this.isTakenOver(this.selected) && !this.isSessionConnected(this.selected)) return '已在其他设备接管 · 点此重连';
    if (this.live) {
      if (this.selected && !this.isSessionConnected(this.selected) && !this.conflict) return '未连接 · 点此重连';
      return '已连接';
    }
    if (this.connecting) return '重连中…';
    if (!this.networkOnline) return '等待网络';
    return '未连接 · 点此重连';
  }
  private hostStatusLabel(): string {
    if (!this.host.user) return 'SSH 连接';
    if (this.live) return '已连接';
    if (this.connecting) return '重连中…';
    if (!this.networkOnline) return '等待网络';
    return '待连接';
  }
  private startPolling(): void {
    this.stopBgKeepalive();
    if (this.timer < 0) this.timer = setInterval(() => {
      if (this.busy || this.polling) return;
      if (!this.liveWorkRow && !this.wasWorkingForNotify && !this.sentEchoes.length &&
          !this.conflict?.busyExternal && Date.now() - this.lastControlAt < 900) return;
      if (!this.live) {
        if (this.canAutoReconnect() && !this.connecting && !this.resumePromise && this.reconnectTimer < 0) {
          this.scheduleReconnect('poll-offline', this.reconnectAttempt === 0);
        }
        return;
      }
      if (this.selected && this.selected === this.core.sid && this.core.identity && (this.wasWorkingForNotify || ((!this.panel || this.panel==='usage') && !this.previewing))) this.refresh();
      else if (this.conflict && this.selected === this.conflict.session.id && !this.panel && !this.previewing) {
        this.pollConflict();
        if (this.connectedSids.length > 0) void this.core.drainBackground();
      }
      else if (this.selected && !this.core.boundTo(this.selected) && !this.conflict && !this.isTakenOver(this.selected) && this.wantAttachedSelected && this.canAutoReconnect() &&
        !this.connecting && !this.resumePromise && (!this.panel || this.panel==='usage') && !this.previewing &&
        Date.now() - this.lastLinkCheckAt >= 5000) {
        this.lastLinkCheckAt = Date.now();
        void this.ensureAliveAfterResume(false, 'rebind-session');
      }
      else if (this.connectedSids.length > 0) {
        void this.core.drainBackground();
        if (Date.now() - this.lastLinkCheckAt >= 15000) this.checkLink();
      }
      else if (Date.now() - this.lastLinkCheckAt >= 15000) this.checkLink();
    }, 350);
  }
  private startBgKeepalive(): void {
    if (this.bgKeepaliveTimer >= 0) return;
    let ticks = 0;
    this.bgKeepaliveTimer = setInterval(() => {
      ticks += 1;
      if (this.polling || this.busy) return;
      if (!this.live) {
        if (this.canAutoReconnect() && !this.connecting && !this.resumePromise && this.reconnectTimer < 0 && this.networkOnline) {
          this.scheduleReconnect('bg-offline', false);
        }
        return;
      }
      if (this.wasWorkingForNotify && this.selected && this.selected === this.core.sid && this.core.identity) {
        void this.refresh();
      } else if (ticks % 3 === 0) {
        if (this.selected && this.selected === this.core.sid && this.core.identity) {
          void this.refresh();
        } else {
          void this.core.keepalive().then((ok: boolean) => {
            if (!ok && !this.connecting && !this.resumePromise && this.canAutoReconnect()) {
              appLog.warn('SSH', 'Background keepalive failed, triggering auto-reconnect');
              this.live = false;
              this.ready = false;
              this.exclusive = false;
              void this.ensureAliveAfterResume(true, 'bg-keepalive');
            }
          });
        }
      }
    }, 3000);
  }
  private stopBgKeepalive(): void {
    if (this.bgKeepaliveTimer >= 0) {
      clearInterval(this.bgKeepaliveTimer);
      this.bgKeepaliveTimer = -1;
    }
  }
  private async ensureHostConnected(preserveCursor: boolean = false, silent: boolean = false, forceReconnect: boolean = false): Promise<boolean> {
    if (!this.host.pin || !this.deviceKey.id) return false;
    if (!forceReconnect && await this.core.online().catch((): boolean => false)) {
      this.live = true;
      this.manualDisconnect = false;
      this.reconnectAttempt = 0;
      this.clearReconnectTimer();
      backgroundKeepAlive.setDesired(true);
      void this.syncPushRegistration(false);
      return true;
    }
    if (this.connectPromise) return this.connectPromise;
    const targetHost = this.host;
    const targetKey = this.deviceKey;
    const targetId = this.hostId(targetHost);
    this.connecting = true;
    this.connectPromise = (async (): Promise<boolean> => {
      let lastErr = '';
      if (forceReconnect) {
        await this.core.abort();
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await this.core.connect(targetHost, targetKey, preserveCursor);
          if (this.hostId(this.host) === targetId) {
            this.live = true;
            this.manualDisconnect = false;
            this.reconnectAttempt = 0;
            this.lastLinkCheckAt = Date.now();
            this.clearReconnectTimer();
            if (this.issue === this.refreshError || isSshTransportError(this.issue) || /SSH|连接|断开/.test(this.issue)) this.issue = '';
            backgroundKeepAlive.setDesired(true);
            void this.syncPushRegistration(false);
            if (!this.selected || this.workspace) this.maybeWarmSyncSavedList();
          }
          return this.hostId(this.host) === targetId;
        } catch (e) {
          lastErr = (e as Error).message || 'SSH 自动连接失败';
          appLog.warn('SSH', 'Connect attempt ' + String(attempt + 1) + ' failed: ' + lastErr);
          const transient = isSshTransportError(lastErr);
          if (attempt === 0 && transient && this.hostId(this.host) === targetId) {
            await new Promise<void>((resolve) => setTimeout(resolve, 450));
            continue;
          }
          break;
        }
      }
      if (this.hostId(this.host) === targetId) {
        this.live = false;
        if (!silent) {
          this.issue = lastErr || 'SSH 自动连接失败';
        }
      }
      return false;
    })().finally(() => {
      this.connecting = false;
      this.connectPromise = undefined;
      if (!this.live && this.hostId(this.host) === targetId && this.canAutoReconnect()) {
        this.scheduleReconnect('connect-retry', false);
      }
    });
    return this.connectPromise;
  }
  private async reattachInPlace(s: Session): Promise<boolean> {
    if (this.isTakenOver(s.id)) return false;
    try {
      await this.core.open(s, false, true);
      this.syncConnectedSids();
      if (this.selected !== s.id) return false;
      this.clearTakenOver(s.id);
      this.wantAttachedSelected = true;
      this.conflict = undefined;
      this.confirmConflictAction = false;
      this.autoDetachNextAt = 0;
      this.ready = true;
      this.fileRoot = this.core.projectRoot;
      return true;
    } catch {
      this.syncConnectedSids();
      const detected = this.core.lastConflict;
      if (detected && detected.session.id === s.id && this.selected === s.id) {
        this.conflict = detected;
        this.ready = false;
        this.exclusive = false;
      }
      return false;
    }
  }
  private ensureAliveAfterResume(forceReconnect: boolean = false, reason: string = 'resume'): Promise<boolean> {
    if (this.resumePromise) return this.resumePromise;
    this.resumePromise = (async (): Promise<boolean> => {
      if (!this.host.pin || !this.deviceKey.id || this.manualDisconnect) return false;
      try {
        const sshOk = forceReconnect ? false : await this.core.keepalive();
        if (sshOk) {
          this.live = true;
          this.reconnectAttempt = 0;
          this.lastLinkCheckAt = Date.now();
          this.clearReconnectTimer();
          backgroundKeepAlive.setDesired(true);
          if (this.selected && !this.core.boundTo(this.selected) && !this.isTakenOver(this.selected) && this.wantAttachedSelected) {
            if (this.core.isAttached(this.selected)) {
              this.core.switchToAttached(this.selected);
              this.syncConnectedSids();
              this.ready = true;
            } else {
              const target = this.saved.find((item: Session) => item.id === this.selected) || this.conflict?.session;
              if (target) await this.reattachInPlace(target);
            }
          }
          if (this.selected && this.core.boundTo(this.selected) && !this.polling && !this.busy && (!this.panel || this.panel === 'usage') && !this.previewing) {
            await this.refresh();
          } else if (this.connectedSids.length > 0) {
            await this.core.drainBackground();
          }
          return true;
        }
        appLog.info('SSH', 'Auto-reconnecting reason=' + reason + ' selected=' + (this.selected ? this.selected.slice(0, 8) : 'none'));
        this.live = false;
        this.ready = false;
        this.exclusive = false;
        this.connectedSids = [];
        const reconnected = await this.ensureHostConnected(!!this.selected, true, true);
        if (!reconnected) return false;
        if (this.selected && !this.isTakenOver(this.selected) && this.wantAttachedSelected) {
          const target = this.saved.find((item: Session) => item.id === this.selected) || this.conflict?.session;
          if (target) {
            const ok = await this.reattachInPlace(target);
            if (ok && !this.polling && !this.busy && (!this.panel || this.panel === 'usage') && !this.previewing) {
              await this.refresh();
            }
            return ok;
          }
        }
        return true;
      } catch {
        return false;
      } finally {
        this.resumePromise = undefined;
      }
    })();
    return this.resumePromise;
  }
  private onAppResume(): void {
    if (this.appResumeSeq > 0) {
      void taskNotifier.clearAllUnread();
      this.reconnectAttempt = 0;
      this.clearReconnectTimer();
      this.startPolling();
      void this.ensureAliveAfterResume(false, 'foreground').then((ok: boolean) => {
        if (ok && (!this.selected || this.workspace)) this.maybeWarmSyncSavedList();
      });
    }
  }
  private async pollConflict(): Promise<void> {
    const c = this.conflict;
    if (!c || this.selected !== c.session.id) return;
    this.polling = true;
    try {
      const page = await this.core.peekMessages(c.session.id, c.session.cwd || WORKSPACE);
      const follow = !this.messages.length || (!(this.widthVp < 600 && this.workspace) && this.scroller.isAtEnd());
      this.applyLivePage(page);
      this.updateRows();
      if (follow && page.events.length) this.scrollToLatest(false);
      if (c.busyExternal) {
        const report = await this.core.inspectSession(c.session.id);
        const readyToTakeOver = report.state === 'active' || report.state === 'absent' ||
          (report.state === 'unmapped' && report.instances.length === 1 && report.instances[0].status === 'idle');
        if (readyToTakeOver && this.conflict?.session.id === c.session.id) {
          this.polling = false;
          this.idleCallback?.();
          this.idleCallback = undefined;
          await this.run(() => this.attach(c.session, false, true));
          return;
        }
      }
    } catch {
      await this.checkLink();
    } finally {
      if (this.polling) {
        this.polling = false;
        this.idleCallback?.();
        this.idleCallback = undefined;
      }
    }
  }
  private async checkLink():Promise<void> {
    this.lastLinkCheckAt = Date.now();
    const owner=this.core.owner;
    const online=await this.core.keepalive();
    if (!online && (owner===this.core.owner || !this.core.owner)) {
      if (this.canAutoReconnect()) {
        const recovered = await this.ensureAliveAfterResume(true, 'check-link');
        if (recovered) return;
      }
      this.live=false; this.meters=[]; this.ready=false; this.exclusive=false; this.connectedSids=[]; this.question=undefined; this.approvals=[];
      if (this.canAutoReconnect()) this.scheduleReconnect('check-link', false);
    }
  }
  onPageHide(): void {
    if (this.timer >= 0) { clearInterval(this.timer); this.timer = -1; }
    this.startBgKeepalive();
  }
  onPageShow(): void {
    this.startPolling();
    if (!this.pageShownOnce) {
      this.pageShownOnce = true;
      return;
    }
    if (this.canAutoReconnect()) {
      this.reconnectAttempt = 0;
      this.clearReconnectTimer();
      void this.ensureAliveAfterResume(false, 'page-show');
    }
  }
  aboutToDisappear(): void {
    if (this.timer >= 0) { clearInterval(this.timer); this.timer = -1; }
    this.clearReconnectTimer();
    if (this.networkDebounceTimer >= 0) { clearTimeout(this.networkDebounceTimer); this.networkDebounceTimer = -1; }
    this.clearBottomScrollTimers();
    this.stopBgKeepalive();
    this.resetNotifyState();
    detachMathRasterizer();
  }
  private clearBottomScrollTimers(): void {
    if (this.bottomScrollTimer !== -1) { clearTimeout(this.bottomScrollTimer); this.bottomScrollTimer = -1; }
    if (this.bottomSettleTimer !== -1) { clearTimeout(this.bottomSettleTimer); this.bottomSettleTimer = -1; }
  }
  private totalChatItems(): number {
    let count = 0;
    if (this.hasEarlier()) count += 1;
    count += this.messages.length;
    if (this.liveWorkRow) count += 1;
    count += this.approvals.length;
    if (this.question && !this.approvals.length) {
      count += 1;
    } else if (!this.question && !this.approvals.length && !settingMenu(this.screen) && (this.screen.phase === 'menu' || this.screen.phase === 'approval')) {
      count += 1;
    }
    return count;
  }
  private updateBottomState(last?: number): void {
    if (Date.now() < this.scrollingToLatestUntil) return;
    const total = this.totalChatItems();
    if (total <= 1) {
      if (!this.atChatBottom) this.atChatBottom = true;
      return;
    }
    let atEnd = false;
    try {
      atEnd = this.scroller.isAtEnd();
    } catch {
      atEnd = (last !== undefined ? last : this.lastChatItem) >= total - 1;
    }
    if (atEnd !== this.atChatBottom) {
      this.atChatBottom = atEnd;
    }
  }
  private scrollToLatest(animated: boolean = false): void {
    const total = this.totalChatItems();
    if (total <= 0) {
      this.atChatBottom = true;
      return;
    }
    const lastIdx = total - 1;
    this.scrollingToLatestUntil = Date.now() + (animated ? 420 : 180);
    this.atChatBottom = true;
    try {
      this.scroller.scrollToIndex(lastIdx, animated, ScrollAlign.END);
    } catch { /* scroller may not be attached yet */ }
    this.clearBottomScrollTimers();
    this.bottomScrollTimer = setTimeout(() => {
      this.bottomScrollTimer = -1;
      const curTotal = this.totalChatItems();
      if (curTotal <= 0) return;
      try {
        this.scroller.scrollToIndex(curTotal - 1, false, ScrollAlign.END);
        this.scroller.scrollEdge(Edge.Bottom);
      } catch { /* ignore */ }
      this.atChatBottom = true;
    }, animated ? 260 : 60);
  }
  private scheduleInitialScrollToBottom(sid: string): void {
    this.pendingScrollToBottom = true;
    this.atChatBottom = true;
    this.clearBottomScrollTimers();
    this.bottomScrollTimer = setTimeout(() => {
      this.bottomScrollTimer = -1;
      if (this.selected === sid && this.pendingScrollToBottom) {
        this.scrollToLatest(false);
      }
    }, 45);
    this.bottomSettleTimer = setTimeout(() => {
      this.bottomSettleTimer = -1;
      if (this.selected === sid && this.pendingScrollToBottom) {
        this.scrollToLatest(false);
      }
    }, 200);
  }
  private scrollToEarliestLoaded(): void {
    if (!this.selected || !this.messages.length) return;
    this.pendingScrollToBottom = false;
    this.scrollingToLatestUntil = 0;
    this.clearBottomScrollTimers();
    this.suppressAutoLoadUntil = Date.now() + 900;
    const firstMsgIdx = this.hasEarlier() ? 1 : 0;
    try {
      this.scroller.scrollToIndex(firstMsgIdx, true, ScrollAlign.START);
    } catch { /* ignore */ }
    if (this.totalChatItems() > 1) {
      this.atChatBottom = false;
    }
  }
  onBackPress(): boolean {
    if (this.sidebarTarget) { this.sidebarTarget=undefined; return true; }
    if (this.previewing) { this.closePreview(); return true; }
    if (this.panel) {
      const parent = this.parentPanel();
      if (parent) {
        if (this.panel === 'files' && this.pickingWorkspaceDir) this.pickingWorkspaceDir = false;
        this.switchPanel(parent);
        this.issue = '';
        return true;
      }
      this.closePanel();
      return true;
    }
    if (this.busy) return true;
    if (!this.workspace && this.effWidthVp() < 600) { this.workspace = true; return true; }
    return false;
  }
  private isTallSheet(name: string): boolean {
    return name === 'manage' || name === 'files' || name === 'matches';
  }
  private switchPanel(next: string): void {
    const heightChanged = !!this.panel && !!next && (next === 'choices' || this.isTallSheet(this.panel) !== this.isTallSheet(next));
    if (heightChanged) {
      this.presentSheet = false;
      this.panel = next;
      clearTimeout(this.sheetResizeTimer);
      this.sheetResizeTimer = setTimeout(() => { this.presentSheet = true; }, 60);
    } else {
      this.panel = next;
    }
  }
  private dismiss(): void { this.panel = ''; this.issue = ''; this.password = ''; this.pickingWorkspaceDir = false; }
  private choose(h: Host): void {
    this.meters=[]; this.host = h; this.saved = JSON.parse(this.core.get(this.storage('sessions')) || '[]') as Session[];
    this.claudeWorkspacePath = (this.core.get(this.storage('claude-workspace')) || '').trim();
    this.workspacePathInput = this.claudeWorkspacePath ? this.displayedPath(this.claudeWorkspacePath, '') : '';
    this.pickingWorkspaceDir = false;
    this.live = false; this.ready = false; this.connectedSids = []; this.connectingSid = ''; this.takenOverSids = []; this.wantAttachedSelected = false; this.pendingOpenRequest = undefined;
    this.selected = ''; this.titleText = ''; this.messages = []; this.liveWorkRow = undefined; this.sentEchoes=[]; this.earlierError = '';
    this.draft = ''; this.queue = []; this.attachments=[]; this.parsedAttachments.clear(); this.screen = {}; this.catalog = []; this.approvals = []; this.exclusive = false;
    this.conflict = undefined; this.confirmConflictAction = false;
  }
  private async remember(h: Host): Promise<void> {
    const id = this.hostId(h);
    this.devices = this.devices.filter((v: Host) => this.hostId(v) !== id).concat([h]);
    await this.core.save('hosts', JSON.stringify(this.devices)); await this.core.save('current', id);
  }
  private async run(job: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true; this.issue = '';
    try {
      if (this.polling) {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = (): void => {
            if (done) return;
            done = true;
            if (this.idleCallback === finish) this.idleCallback = undefined;
            resolve();
          };
          this.idleCallback = finish;
          setTimeout(finish, 2500);
        });
      }
      await job();
    } catch (e) {
      const msg = (e as Error).message || String(e);
      if (isPeerDetachedError(msg)) {
        if (this.selected) this.markTakenOver(this.selected);
        return;
      }
      if (isSshTransportError(msg) && this.canAutoReconnect()) {
        appLog.warn('SSH', 'Action hit transport error, auto-reconnecting: ' + msg);
        this.live = false;
        this.ready = false;
        this.exclusive = false;
        this.connectedSids = [];
        const safeAutoRetry = isPreSendDropError(msg);
        const recovered = await this.ensureAliveAfterResume(true, 'action-drop');
        if (recovered && safeAutoRetry) {
          try {
            await job();
            this.issue = '';
            return;
          } catch (retryErr) {
            const retryMsg = (retryErr as Error).message || String(retryErr);
            this.issue = retryMsg;
            appLog.error('Action', retryMsg);
            return;
          }
        }
        this.issue = recovered ? 'SSH 连接已自动恢复，请重新操作' : 'SSH 已断开，正在后台自动重连…';
        appLog.error('Action', msg);
        return;
      }
      this.issue = msg;
      appLog.error('Action', msg);
    }
    finally {
      this.busy = false;
      const queued = this.pendingOpenRequest;
      if (queued) {
        this.pendingOpenRequest = undefined;
        setTimeout(() => { this.openSavedImmediate(queued.session, queued.forceConnect); }, 0);
      }
    }
  }
  private updateQuotaMeters(data: ControlData): void {
    const usage = data.sample;
    const lc = data.lifecycleQuota;
    if (lc && lc.limits) this.latestLifecycleQuota = lc;
    const effectiveLc = lc && lc.limits ? lc : this.latestLifecycleQuota;

    const values: UsageMeter[] = [];
    const now = Date.now();
    const sampleTs = usage && usage.sid === this.selected ? (usage.sample_ts || 0) : 0;
    const sampleMs = sampleTs * 1000;
    const sampleValid = !!usage && usage.sid === this.selected && sampleMs > 0 && sampleMs <= now + 15000;

    if (sampleValid && usage?.ctx?.used_pct !== undefined) {
      this.addMeter(values, '上下文', usage.ctx.used_pct);
    }

    const lcTs = effectiveLc?.sampled_ts || 0;
    const sampleHasLimits = sampleValid && (usage?.limits?.five_hour?.used_pct !== undefined || usage?.limits?.seven_day?.used_pct !== undefined);
    const lcHasLimits = !!effectiveLc?.limits && (effectiveLc.limits.five_hour?.used_pct !== undefined || effectiveLc.limits.seven_day?.used_pct !== undefined);

    const useLc = lcHasLimits && (!sampleHasLimits || lcTs >= sampleTs);
    const activeLimits = useLc ? effectiveLc?.limits : sampleHasLimits ? usage?.limits : undefined;

    if (activeLimits) {
      this.addMeter(values, '5 小时额度', activeLimits.five_hour?.used_pct, activeLimits.five_hour?.resets_at);
      this.addMeter(values, '7 天额度', activeLimits.seven_day?.used_pct, activeLimits.seven_day?.resets_at);
      this.quotaSource = useLc ? (effectiveLc?.source || '服务器快照') : '会话状态行';
      this.quotaSampledAt = useLc ? lcTs : sampleTs;
    } else if (!values.length) {
      this.quotaSource = '';
      this.quotaSampledAt = 0;
    }
    this.meters = values;
  }
  private async refreshQuotaNow(): Promise<void> {
    if (!this.live) {
      const ok = await this.ensureHostConnected(!!this.selected, true);
      if (!ok) return;
    }
    if (this.selected && this.core.boundTo(this.selected)) {
      await this.refresh();
      return;
    }
    const lc = await this.core.fetchLifecycleQuota();
    if (lc && lc.limits) {
      this.updateQuotaMeters({ lifecycleQuota: lc });
    }
  }
  private refreshSettingsStats(): void {
    this.logEntries = appLog.entries(this.logFilter);
    void this.localDb.getStats().then((st: LocalDbStats) => { this.dbStats = st; });
  }
  private refreshLogs(filter?: string): void {
    if (filter !== undefined) this.logFilter = filter;
    this.logEntries = appLog.entries(this.logFilter);
  }
  private async refresh(snapshot?:ControlData, forceScrollLatest: boolean = false): Promise<void> {
    this.polling = true;
    try {
      const checkAgents = this.core.cursor > 0 && (forceScrollLatest || Date.now() >= this.nextAgentCheck);
      const pendingReconcile: ActiveAgentRef[] = checkAgents ? activeAgentRefs(this.records) : [];
      let page = await this.core.messages(pendingReconcile.length > 0 ? pendingReconcile : undefined);
      if (checkAgents) this.nextAgentCheck = Date.now() + 45000;
      const previousPhase = this.screen.phase;
      const previousInput = this.screen.nativeInput;
      const previousBackground = this.screen.backgroundTasks;
      const wasReady = this.ready;
      const next=reconcileGuides(this.queue,this.applyLivePage(page),page.identity,this.core.identity,this.selected);
      if (next!==this.queue) { this.queue=next; await this.saveQueue(); }
      const follow = forceScrollLatest || !this.messages.length || (!(this.widthVp<600 && this.workspace) && (this.pendingScrollToBottom || this.scroller.isAtEnd()));
      let extraReads = 0;
      while (page.more && extraReads < 2 && this.selected === this.core.sid) {
        extraReads += 1;
        page = await this.core.messages();
        const nextMore = reconcileGuides(this.queue, this.applyLivePage(page), page.identity, this.core.identity, this.selected);
        if (nextMore !== this.queue) { this.queue = nextMore; await this.saveQueue(); }
      }
      const published = (page.events.length > 0 || extraReads > 0) && !page.more && !snapshot;
      if (published) this.updateRows();
      let data = snapshot || await this.core.control('read');
      if (this.issue===this.refreshError) this.issue='';
      this.refreshError='';
      this.lastLinkCheckAt = Date.now();
      this.lastControlAt = this.lastLinkCheckAt;
      this.ready = true; this.screen = data.view || {}; this.exclusive = data.exclusive === true;
      if (!this.exclusive && (this.screen.attachedClients || 0) > 1) {
        appLog.info('Peers', 'sid=' + this.selected.slice(0, 8) + ' clients=' + String(this.screen.attachedClients) +
          ' idle=' + String(this.screen.peerIdleSeconds ?? -1) + ' canControl=' + String(this.screen.canControl === true));
      }
      // 单人串行接力：若另一端（如公司 Mac）已静默且允许接管，自动 detach 闲置视图以立刻获得独占控制权（不中断远端进程）。
      if (!this.exclusive && this.screen.canControl === true && Date.now() >= this.autoDetachNextAt) {
        this.autoDetachNextAt = Date.now() + 8000;
        const taken = await this.core.detachQuietPeers();
        if (taken && taken.view) {
          data = taken;
          this.screen = taken.view;
          this.exclusive = taken.exclusive === true;
        }
      }
      const prevQuestion = this.question;
      const prevQuestionId = prevQuestion?.id;
      // A native settings menu owns its own sheet and never becomes a chat question.
      const picker = settingMenu(this.screen);
      const parsedQuestion = !picker && data.promptLines ? parseTerminalPromptLines(data.promptLines, data.promptStyledLines) : undefined;
      let question = parsedQuestion;
      if (parsedQuestion) {
        this.questionMissCount = 0;
      } else if (!picker && prevQuestion && (this.screen.phase === 'menu' || this.screen.phase === 'approval') && this.questionMissCount < 1) {
        // Hold the active AskUserQuestion card across a single transient redraw frame so input/selection never flickers.
        this.questionMissCount += 1;
        question = prevQuestion;
      } else {
        this.questionMissCount = 0;
      }
      if (question?.id !== prevQuestionId) {
        this.answerDraft = '';
        this.promptDetailOpen = false;
      }
      if (question && question.id !== prevQuestionId) {
        this.lastPromptLogKey = question.id;
        appLog.info('Prompt', 'Detected ' + question.kind + ' options=' + String(question.options.length) +
          ' tabs=' + String(question.tabs ? question.tabs.length : 0) + ' activeTab=' + String(question.activeTabIndex ?? -1) +
          ' title=' + question.title.slice(0, 60));
      } else if (!picker && !question && data.promptLines && data.promptLines.length > 0 && (this.screen.phase === 'menu' || this.screen.phase === 'approval')) {
        const tailText = data.promptLines.slice(-8).map((s: string) => s.trim()).filter((s: string) => s.length > 0).join(' | ');
        const missKey = 'miss:' + (this.screen.phase || '') + ':' + tailText.slice(0, 80);
        if (missKey !== this.lastPromptLogKey) {
          this.lastPromptLogKey = missKey;
          appLog.warn('Prompt', 'Unparsed ' + (this.screen.phase || 'menu') + ' promptLines tail=' + tailText.slice(0, 160));
        }
      }
      this.question = question;
      this.unparsedPromptLines = (!picker && !question && data.promptLines && (this.screen.phase === 'menu' || this.screen.phase === 'approval'))
        ? data.promptLines.map((s: string) => s.trim()).filter((s: string) => s.length > 0).slice(-8)
        : [];
      if ((!published && (!wasReady || snapshot || forceScrollLatest || page.reset || page.events.length || extraReads)) ||
          previousPhase !== this.screen.phase || previousInput !== this.screen.nativeInput ||
          previousBackground !== this.screen.backgroundTasks || question?.id !== prevQuestionId) this.updateRows();
      if (page.events.length > 0) {
        this.lastFalseReprobeAt = Date.now();
        this.verifyVisibleFileRefs(true);
      } else if (this.hasMissingFileRefs() && Date.now() - this.lastFalseReprobeAt >= 8000) {
        this.lastFalseReprobeAt = Date.now();
        this.verifyVisibleFileRefs(true);
      }
      const shouldSnapBottom = this.pendingScrollToBottom || (follow && (page.events.length > 0 || (!!question && question.id !== prevQuestionId)));
      if (shouldSnapBottom) {
        this.pendingScrollToBottom = false;
        this.scrollToLatest(false);
      } else {
        this.updateBottomState();
      }
      this.updateQuotaMeters(data);
      this.approvals = this.screen.pendingApprovalCount ? (await this.core.control('approval-read')).approvals || [] : [];
      this.evaluateTaskCompletionNotification();
      this.syncLiveView();
      if (this.queue.length && !this.queue.some((v:QueuedItem) => !!v.guide || v.uncertain) && !this.question && writablePrompt(this.screen,this.exclusive)) {
        const first = this.queue[0];
        let claimed = false;
        try {
          await this.sendVisible(first.text,async () => {
            const remaining = this.queue.slice(1);
            await this.core.save(this.storage('queue-' + this.selected),JSON.stringify(remaining));
            this.queue = remaining;
            claimed = true;
          });
        } catch (e) {
          if (claimed) {
            this.draft = first.text + (this.draft ? '\n' + this.draft : '');
            await this.core.save(this.storage('draft-' + this.selected),this.draft);
            this.issue = '发送回执未确认，请核对后从草稿重发。';
          } else {
            this.issue = (e as Error).message;
          }
          await this.checkLink();
        }
      }
    } catch(e) {
      const msg = (e as Error).message || '';
      if (isPeerDetachedError(msg)) {
        if (this.selected) this.markTakenOver(this.selected);
        return;
      }
      if (msg.includes('远端会话已结束或已切换')) {
        const sshAlive = await this.core.online().catch((): boolean => false);
        if (sshAlive) {
          if (this.selected) this.markTakenOver(this.selected);
          return;
        }
      }
      const dropped = isSshTransportError(msg);
      if (dropped && this.canAutoReconnect() && !this.resumePromise) {
        appLog.warn('SSH', 'Refresh hit transport drop: ' + msg);
        this.polling = false;
        this.idleCallback?.();
        this.idleCallback = undefined;
        const recovered = await this.ensureAliveAfterResume(true, 'refresh-drop');
        if (recovered) return;
      }
      this.syncConnectedSids();
      this.ready=this.core.boundTo(this.selected); this.exclusive=false; this.screen={}; this.question=undefined; this.approvals=[];
      this.refreshError=msg; this.issue=this.refreshError;
      await this.checkLink();
    }
    finally {
      if (this.polling) {
        this.polling = false;
        this.idleCallback?.();
        this.idleCallback = undefined;
      }
    }
  }
  private async hydrateFromCache(s: Session, keepComposer: boolean): Promise<boolean> {
    const sameSession = this.selected === s.id;
    const hostKey = this.hostId(this.host);
    void this.localDb.saveSessionMeta(hostKey, s.id, s.summary || '', s.cwd || '', s.conversationExcerpt || '', s.mtime || 0);
    const cached = await this.localDb.loadSession(hostKey, s.id);
    if (!cached || !cached.records.length || needsTranscriptRefresh(cached.records)) return false;
    this.selected = s.id;
    this.titleText = s.summary || '会话';
    this.records = cached.records;
    this.sentEchoes = [];
    this.earlierBoundary = cached.earliestBefore;
    this.firstTurn = initialTurnIndex(this.records);
    this.earlierError = '';
    this.firstChatItem = 0;
    this.overrides = {};
    this.refCache.clear();
    if (!sameSession) {
      this.resetFileExistsCache();
      this.resetNotifyState();
      this.lastUserSendAt = 0;
      this.questionMissCount = 0;
    }
    this.parsedAttachments.clear();
    this.lastPersistedOffset = cached.tailOffset;
    this.nextAgentCheck = 0;
    if (!(keepComposer && sameSession)) {
      this.attachments = JSON.parse(this.core.get(this.storage('attachments-' + s.id)) || '[]') as Attachment[];
      this.draft = this.core.get(this.storage('draft-' + s.id));
    }
    this.queue = restoreQueue(this.core.get(this.storage('queue-' + s.id)));
    if (!this.core.boundTo(s.id) || !this.core.transcript) {
      this.core.restoreCursor(s.id, cached.transcriptId, cached.tailOffset, s.cwd || WORKSPACE);
    }
    this.ready = this.core.boundTo(s.id);
    this.updateRows();
    this.workspace = false;
    this.dismiss();
    this.scheduleInitialScrollToBottom(s.id);
    return true;
  }
  private async attach(s: Session, create: boolean, keepComposer: boolean = false, alreadyHydrated: boolean = false): Promise<void> {
    const sameSession = this.selected === s.id;
    const savedDraft = this.draft;
    const savedAttachments = this.attachments;
    this.clearTakenOver(s.id);
    this.wantAttachedSelected = true;
    this.connectingSid = s.id;
    const hydrated = !create && (alreadyHydrated ? (this.selected === s.id && this.records.length > 0) : await this.hydrateFromCache(s, keepComposer));
    if (create) {
      void this.localDb.saveSessionMeta(this.hostId(this.host), s.id, s.summary || '', s.cwd || '', s.conversationExcerpt || '', s.mtime || 0);
      this.creatingSession = true;
      this.selected = s.id;
      this.titleText = s.summary || '新会话';
      this.records = []; this.sentEchoes = []; this.messages = []; this.liveWorkRow = undefined;
      this.firstTurn = 0; this.earlierBoundary = 0; this.earlierError = ''; this.firstChatItem = 0; this.overrides = {};
      this.question = undefined; this.unparsedPromptLines = []; this.approvals = [];
      this.ready = false; this.exclusive = false; this.screen = {};
      this.workspace = false;
      this.dismiss();
    }
    try { await this.core.open(s, create, hydrated); }
    catch (e) {
      this.creatingSession = false;
      if (this.connectingSid === s.id) this.connectingSid = '';
      this.syncConnectedSids();
      const detected = this.core.lastConflict;
      if (detected && detected.session.id === s.id) {
        this.conflict = detected;
        this.confirmConflictAction = false;
        this.ready = false; this.exclusive = false; this.meters = []; this.screen = {}; this.approvals = []; this.question = undefined;
        if (!sameSession && !hydrated) {
          this.records = []; this.sentEchoes = []; this.firstTurn = 0; this.earlierBoundary = 0; this.firstChatItem = 0; this.overrides = {};
          this.messages = []; this.parsedAttachments.clear(); this.refCache.clear(); this.lastPersistedOffset = -1;
          this.attachments = JSON.parse(this.core.get(this.storage('attachments-' + s.id)) || '[]') as Attachment[];
          this.draft = this.core.get(this.storage('draft-' + s.id));
          this.queue = restoreQueue(this.core.get(this.storage('queue-' + s.id)));
        }
        this.selected = s.id; this.titleText = s.summary || '会话';
        this.persistLastSelected(s.id);
        const conflictIdx = this.saved.findIndex((item: Session) => item.id === s.id);
        if (conflictIdx < 0) {
          this.saved = [s].concat(this.saved);
        } else {
          const nextSaved = this.saved.slice();
          nextSaved[conflictIdx] = s;
          this.saved = nextSaved;
        }
        await this.core.save(this.storage('sessions'), JSON.stringify(this.saved));
        this.workspace = false; this.dismiss();
        try {
          const page = await this.core.peekMessages(s.id, s.cwd || WORKSPACE);
          this.applyLivePage(page);
          this.updateRows();
          if (page.events.length) this.scroller.scrollEdge(Edge.Bottom);
        } catch { /* Read-only preview is best-effort when resolving conflicts. */ }
        return;
      }
      if (!this.core.boundTo(this.selected)) {
        this.ready=false; this.exclusive=false; this.screen={}; this.approvals=[]; this.question=undefined;
      }
      throw e as Error;
    }
    this.creatingSession = false;
    if (this.connectingSid === s.id) this.connectingSid = '';
    this.syncConnectedSids();
    this.conflict = undefined; this.confirmConflictAction = false; this.autoDetachNextAt = 0;
    this.ready=false; this.exclusive=false; this.screen={}; this.approvals=[];
    this.fileRoot = this.core.projectRoot;
    if (!hydrated) {
      this.meters=[]; this.refCache.clear();
      if (!sameSession) {
      this.resetFileExistsCache();
      this.resetNotifyState();
      this.lastUserSendAt = 0;
      this.questionMissCount = 0;
    }
      this.records = []; this.sentEchoes=[]; this.firstTurn = 0; this.earlierBoundary = 0; this.earlierError = ''; this.firstChatItem = 0; this.overrides = {}; this.question = undefined;
      this.selected = s.id; this.titleText = s.summary || '会话'; this.messages = []; this.liveWorkRow = undefined;
      this.parsedAttachments.clear(); this.lastPersistedOffset = -1;
      this.nextAgentCheck = 0;
      if (keepComposer && sameSession) {
        this.draft = savedDraft;
        this.attachments = savedAttachments;
      } else {
        this.attachments=JSON.parse(this.core.get(this.storage('attachments-' + s.id)) || '[]') as Attachment[];
        this.draft = this.core.get(this.storage('draft-' + s.id));
      }
      this.queue = restoreQueue(this.core.get(this.storage('queue-' + s.id)));
    } else {
      this.question = undefined;
      this.selected = s.id; this.titleText = s.summary || '会话';
    }
    this.persistLastSelected(s.id);
    const existingIdx = this.saved.findIndex((item: Session) => item.id === s.id);
    if (existingIdx < 0) {
      this.saved = [s].concat(this.saved);
    } else {
      const nextSaved = this.saved.slice();
      nextSaved[existingIdx] = s;
      this.saved = nextSaved;
    }
    await this.core.save(this.storage('sessions'), JSON.stringify(this.saved));
    this.ready = true; this.workspace = false; this.dismiss();
    if (!hydrated || this.pendingScrollToBottom) {
      this.pendingScrollToBottom = true;
    }
    await this.refresh();
    if (!this.messages.length && !this.liveWorkRow && this.earlierBoundary > 0) {
      await this.loadEarlierInternal();
      this.scrollToLatest(false);
    }
    await this.restoreDraftThumbnails();
  }
  private async toggle(): Promise<void> {
    if (this.effWidthVp() < 600) { this.workspace = !this.workspace; return; }
    this.rail = !this.rail; await this.core.save('rail', this.rail ? 'open' : 'closed');
  }
  private async pairing(): Promise<void> {
    const h: Host = {name: this.nameValue.trim() || this.addr.trim(), address: this.addr.trim(), port: this.port, user: this.user.trim(), pin: ''};
    const fp = await this.core.probe(h);
    const known = this.devices.find((v: Host) => this.hostId(v) === this.hostId(h));
    if (known && known.pin && known.pin !== fp) throw Error('服务器指纹与已信任的记录不符，连接已停止');
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    backgroundKeepAlive.setDesired(false);
    await this.core.close(); this.choose(known || h); this.fingerprint = fp;
    this.panel = known?.pin ? 'keys' : 'trust';
  }
  private async connect(): Promise<void> {
    this.manualDisconnect = false;
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();
    if (this.connectPromise) {
      const ok = await this.connectPromise;
      if (!ok) throw Error(this.issue || 'SSH 连接失败');
    } else {
      await this.core.connect(this.host, this.deviceKey);
      this.live = true;
      this.lastLinkCheckAt = Date.now();
      backgroundKeepAlive.setDesired(true);
      void this.syncPushRegistration(false);
    }
    const action=this.afterPairing; this.afterPairing='';
    this.dismiss(); this.workspace = true;
    if (action) await this.sessionPanel(action);
  }
  private addMeter(values:UsageMeter[],label:string,pct?:number,resetsAt?:number):void {
    if (typeof pct==='number' && pct>=0 && pct<=100) {
      values.push({ label:label, percent:pct, resetText:formatLocalResetTime(resetsAt) });
    }
  }
  private refs(m:Message):FileRef[] {
    const body=this.bodyOf(m).body, cwd=m.cwd || this.core.root;
    const cached = this.refCache.get(m.id);
    if (cached && cached.body===body && cached.cwd===cwd && cached.path===m.path) return cached.refs;
    const refs = messageFiles(body,cwd,this.core.projectRoot,m.path);
    this.refCache.set(m.id,{body:body,cwd:cwd,path:m.path,refs:refs});
    return refs;
  }
  private resetFileExistsCache(): void {
    this.fileExistsCache.clear();
    this.fileExistsPending.clear();
    this.lastFalseReprobeAt = 0;
    this.fileExistsVersion += 1;
  }
  private refExistKey(ref: FileRef): string {
    return (ref.root || this.core.projectRoot || '') + '|' + (ref.path || '');
  }
  private isRefExisting(ref: FileRef): boolean {
    return this.fileExistsCache.get(this.refExistKey(ref)) === true;
  }
  private isMessageHrefExisting(href: string, m: Message): boolean {
    if (/^https?:\/\/\S+$/i.test(href)) return true;
    const ref = messageFileLink(href, m.cwd || this.core.root, this.core.projectRoot, this.refs(m));
    if (!ref) return false;
    return this.isRefExisting(ref);
  }
  private hasMissingFileRefs(): boolean {
    let missing = false;
    this.fileExistsCache.forEach((ok: boolean) => {
      if (!ok) missing = true;
    });
    return missing;
  }
  private verifyVisibleFileRefs(recheckMissing: boolean = false): void {
    const sid = this.selected;
    const baseRoot = this.core.projectRoot;
    if (!this.live || !sid || !baseRoot) return;
    const grouped: Map<string, ExistsBatchItem[]> = new Map();
    const enqueuedItems: Map<string, ExistsBatchItem> = new Map();
    const enqueue = (targetRoot: string, key: string, paths: string[], name: string): void => {
      const dedupeKey = targetRoot + '::' + key;
      const existing = enqueuedItems.get(dedupeKey);
      if (existing) {
        for (let k = 0; k < paths.length; k++) {
          if (existing.paths.length < 8 && !existing.paths.includes(paths[k])) existing.paths.push(paths[k]);
        }
        return;
      }
      const list = grouped.get(targetRoot) || [];
      if (list.length >= 60) return;
      const entry: ExistsBatchItem = { key: key, paths: paths.slice(0, 8), name: name };
      enqueuedItems.set(dedupeKey, entry);
      list.push(entry);
      grouped.set(targetRoot, list);
    };
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.kind !== 'assistant' || !m.text) continue;
      const list = this.refs(m);
      for (let j = 0; j < list.length; j++) {
        const ref = list[j];
        if (!ref.path) continue;
        const key = this.refExistKey(ref);
        if (this.fileExistsPending.has(key)) continue;
        const cached = this.fileExistsCache.get(key);
        if (cached === true) continue;
        if (cached === false && !recheckMissing) continue;
        const primaryRoot = ref.root || baseRoot;
        const paths: string[] = [ref.path];
        if (ref.alternatives) {
          for (let a = 0; a < ref.alternatives.length; a++) {
            if (!paths.includes(ref.alternatives[a])) paths.push(ref.alternatives[a]);
          }
        }
        const name = fileLabel(ref.path);
        enqueue(primaryRoot, key, paths, name);
        if (!ref.root && ref.siblingCandidates) {
          for (let s = 0; s < ref.siblingCandidates.length; s++) {
            const sib = ref.siblingCandidates[s];
            if (sib.root && sib.path) {
              enqueue(sib.root, key, [sib.path], fileLabel(sib.path));
            }
          }
        }
      }
    }
    if (grouped.size === 0) return;
    grouped.forEach((items: ExistsBatchItem[], targetRoot: string) => {
      for (let i = 0; i < items.length; i++) {
        this.fileExistsPending.add(items[i].key);
      }
      void this.core.existsBatch(items, targetRoot).then((res: Record<string, boolean>) => {
        for (let i = 0; i < items.length; i++) {
          this.fileExistsPending.delete(items[i].key);
        }
        if (this.selected !== sid) return;
        let changed = false;
        for (let i = 0; i < items.length; i++) {
          const k = items[i].key;
          const ok = res[k] === true;
          const prev = this.fileExistsCache.get(k);
          const merged = prev === true || ok;
          if (prev !== merged) {
            this.fileExistsCache.set(k, merged);
            changed = true;
          }
        }
        if (changed) {
          this.fileExistsVersion += 1;
        }
      }).catch(() => {
        for (let i = 0; i < items.length; i++) {
          this.fileExistsPending.delete(items[i].key);
        }
      });
    });
  }
  private attachmentRefs(m:Message):FileRef[] {
    if (m.kind !== 'assistant') return [];
    return attachmentFiles(this.refs(m)).filter((ref: FileRef) => this.isRefExisting(ref));
  }
  private triggerWorkspaceFiles(): void {
    appLog.info('Files', 'Tap workspace files');
    if (!this.host.pin) { this.startHostForm(); return; }
    if (!this.deviceKey.id) { this.panel = 'keys'; this.issue = ''; return; }
    this.fileRoot = CLAUDE_WORKSPACE;
    this.filePath = '';
    this.fileRows = [];
    this.moreFiles = false;
    this.fileQuery = '';
    this.searchNote = '';
    this.firstFileRow = 0;
    this.issue = '';
    this.pickingWorkspaceDir = false;
    this.fileListSource = 'default';
    this.panel = 'files';
    void this.run(() => this.openWorkspaceFiles());
  }
  private async ensureRemoteBrowseReady(): Promise<boolean> {
    if (!this.host.pin) { this.startHostForm(); return false; }
    if (!this.live || !(await this.core.online().catch((): boolean => false))) {
      this.live = false;
      if (!this.deviceKey.id) { this.switchPanel('keys'); return false; }
      const ok = await this.ensureHostConnected(!!this.selected, false);
      if (!ok) throw Error(this.issue || 'SSH 连接失败，请检查网络连接');
    }
    return true;
  }
  private async saveClaudeWorkspacePath(raw: string): Promise<boolean> {
    const trimmed = raw.trim();
    if (!trimmed) {
      this.claudeWorkspacePath = '';
      this.workspacePathInput = '';
      await this.core.save(this.storage('claude-workspace'), '');
      this.getUIContext().getPromptAction().showToast({ message: '已清除 Claude 工作区路径' });
      return true;
    }
    const normalized = browseRootPath(trimmed);
    this.claudeWorkspacePath = normalized;
    this.workspacePathInput = this.displayedPath(normalized, '');
    await this.core.save(this.storage('claude-workspace'), normalized);
    this.getUIContext().getPromptAction().showToast({ message: '已绑定 Claude 工作区路径' });
    return true;
  }
  private async openBoundClaudeWorkspace(): Promise<void> {
    if (!this.claudeWorkspacePath) {
      this.workspaceBindReturn = 'tools';
      this.workspacePathInput = '';
      this.pickingWorkspaceDir = false;
      this.switchPanel('claudeWorkspace');
      return;
    }
    if (!(await this.ensureRemoteBrowseReady())) return;
    this.pickingWorkspaceDir = false;
    this.fileListSource = 'bound';
    this.fileRoot = this.claudeWorkspacePath;
    this.filePath = '';
    this.fileRows = [];
    this.moreFiles = false;
    this.fileQuery = '';
    this.searchNote = '';
    this.firstFileRow = 0;
    this.issue = '';
    this.switchPanel('files');
    await this.browse('', false, this.claudeWorkspacePath);
  }
  private async openWorkspaceDirPicker(): Promise<void> {
    if (!(await this.ensureRemoteBrowseReady())) return;
    let initialRoot = CLAUDE_WORKSPACE;
    const candidate = this.workspacePathInput.trim() || this.claudeWorkspacePath;
    if (candidate) {
      try { initialRoot = browseRootPath(candidate); } catch { initialRoot = CLAUDE_WORKSPACE; }
    }
    this.pickingWorkspaceDir = true;
    this.fileListSource = 'pick';
    this.fileRoot = initialRoot;
    this.filePath = '';
    this.fileRows = [];
    this.moreFiles = false;
    this.fileQuery = '';
    this.searchNote = '';
    this.firstFileRow = 0;
    this.issue = '';
    this.switchPanel('files');
    try {
      await this.browse('', false, initialRoot);
    } catch (e) {
      if (initialRoot !== CLAUDE_WORKSPACE) {
        try { await this.browse('', false, CLAUDE_WORKSPACE); return; } catch { /* fallback to WORKSPACE */ }
      }
      if (initialRoot !== WORKSPACE) {
        await this.browse('', false, WORKSPACE);
      } else {
        throw e as Error;
      }
    }
  }
  private canGoUpInFileList(): boolean {
    if (this.filePath) return true;
    if (!this.pickingWorkspaceDir) return false;
    const clean = this.fileRoot.replace(/\/+$/, '');
    const idx = clean.lastIndexOf('/');
    return idx > 0;
  }
  private async goUpInFileList(): Promise<void> {
    if (this.filePath) {
      await this.browse(this.filePath.split('/').slice(0, -1).join('/'), false, this.fileRoot);
      return;
    }
    if (this.pickingWorkspaceDir) {
      const clean = this.fileRoot.replace(/\/+$/, '');
      const idx = clean.lastIndexOf('/');
      if (idx > 0) {
        await this.browse('', false, clean.slice(0, idx));
      }
    }
  }
  private async confirmPickedWorkspaceDir(): Promise<void> {
    const chosen = this.filePath ? this.fileRoot.replace(/\/+$/, '') + '/' + this.filePath : this.fileRoot;
    await this.saveClaudeWorkspacePath(chosen);
    this.pickingWorkspaceDir = false;
    if (this.workspaceBindReturn === 'tools') {
      this.workspaceBindReturn = 'settings';
      await this.openBoundClaudeWorkspace();
    } else {
      this.switchPanel('settings');
    }
  }
  private async openWorkspaceFiles():Promise<void> {
    if (!(await this.ensureRemoteBrowseReady())) return;
    this.pickingWorkspaceDir = false;
    this.fileListSource = 'default';
    try {
      await this.browse('', false, CLAUDE_WORKSPACE);
    } catch (e) {
      appLog.warn('Files', 'Fallback from CLAUDE_WORKSPACE to WORKSPACE: ' + ((e as Error).message || String(e)));
      await this.browse('', false, WORKSPACE);
    }
  }
  private async openRemoteFiles():Promise<void> {
    const preferred = this.core.projectRoot === WORKSPACE ? CLAUDE_WORKSPACE : this.core.projectRoot;
    this.pickingWorkspaceDir = false;
    this.fileListSource = 'remote';
    this.fileRoot = preferred;
    this.filePath = '';
    this.fileRows = [];
    this.moreFiles = false;
    this.fileQuery = '';
    this.searchNote = '';
    this.firstFileRow = 0;
    this.issue = '';
    this.switchPanel('files');
    try {
      await this.browse('', false, preferred);
    } catch (e) {
      if (preferred === CLAUDE_WORKSPACE) {
        await this.browse('', false, WORKSPACE);
      } else {
        throw e as Error;
      }
    }
  }
  private async browse(path: string, more: boolean = false, root:string = this.core.projectRoot): Promise<void> {
    const page = await this.core.files(path, more ? this.fileRows.length : 0,root);
    if (!more) {
      this.firstFileRow=0;
      if (this.panel==='files' && !this.previewing) this.fileScroller.scrollEdge(Edge.Top);
    }
    this.fileRoot=root; this.fileQuery=''; this.searchNote='';
    this.filePath = path; this.fileRows = more ? this.fileRows.concat(page.entries) : page.entries;
    this.moreFiles = page.more; this.panel = 'files';
    appLog.info('Files', 'Listed ' + this.displayedPath(root, path) + ' entries=' + String(page.entries.length));
  }
  private async locate(ref:FileRef,baseRoot:string=this.core.projectRoot,lookup:boolean=true):Promise<void> {
    const result = await this.core.locate(ref,baseRoot,lookup);
    if (result.choices) {
      this.firstMatchRow=0;
      this.candidates = result.choiceItems || result.choices.map((path:string):Choice => ({path:path,root:ref.root || baseRoot}));
      this.candidateLine=ref.line || 0;
      this.searchNote=result.complete ? '' : '仅显示已找到的匹配';
      if (this.previewing) this.inlineMatches=true; else this.panel='matches'; return;
    }
    if (!result.path || !result.info) throw Error('未找到该文件');
    const root = result.root || baseRoot;
    if (result.info.kind === 'dir') {
      await this.browse(result.path,false,root);
      if (this.previewing) { this.previewing=false; this.history=[]; }
    }
    else if (result.info.kind === 'file') await this.readFile(result.path,ref.line || 0,root);
    else throw Error('该路径无法打开');
  }
  private async searchFiles():Promise<void> {
    const query=this.fileQuery.trim();
    if (!query) return;
    const result = await this.core.search(query,this.fileRoot);
    this.firstMatchRow=0;
    this.candidates=result.matches.map((p:string):Choice => ({path:p,root:this.fileRoot}));
    this.candidateLine=0;
    this.searchNote=result.complete ? (result.matches.length ? '' : '未找到匹配文件') : '仅显示已找到的匹配';
    this.panel='matches';
  }
  private async readFile(path: string, line:number = 0, root:string = this.fileRoot): Promise<void> {
    let next:FilePreview;
    if (officeFile(path)) next={error:'可使用其他应用打开此文档'};
    else {
      try { next=await this.core.preview(path,root); }
      catch(e) { next={error:'暂时无法预览：' + (e as Error).message}; }
    }
    if (this.previewing) {
      this.history.push({path:this.openedFile,root:this.openedRoot,preview:this.preview,line:this.targetLine,reading:this.reading,
        offset:(this.reading ? this.readerScroller : this.previewScroller).currentOffset()?.yOffset || 0});
    } else {
      this.history=[];
      this.sheetOffset=this.panel && this.panel!=='files' && this.panel!=='matches' ? this.sheetScroller.currentOffset()?.yOffset || 0 : 0;
    }
    this.inlineMatches=false;
    this.preview=next;
    this.sourceLines=new PreviewLines(next.text || '');
    this.targetLine=line>0 && line<=this.sourceLines.totalCount() ? line : 0;
    this.openedFile=path; this.openedRoot=root;
    this.reading=/\.(md|markdown)$/i.test(path) && next.text !== undefined && !line;
    this.readBlocks=[];
    if (this.reading) this.prepareReader();
    if (this.history.length && line) setTimeout(():void => { this.previewScroller.scrollToIndex(this.targetLine-1,false,ScrollAlign.START); },80);
    this.getUIContext().animateTo({duration:230,curve:Curve.EaseOut},() => { this.previewing=true; });
    if (line && !this.targetLine && this.preview.text !== undefined) this.issue='引用行号超出文件范围';
  }
  private prepareReader():void {
    if (!this.readBlocks.length && this.preview.text) {
      const parent=this.openedFile.split('/').slice(0,-1).join('/');
      this.readBlocks=markdownBlocks(this.preview.text,this.openedRoot + (parent ? '/' + parent : ''),this.openedRoot);
    }
  }
  private closePreview():void {
    if (this.busy) return;
    this.issue='';
    if (this.inlineMatches) { this.inlineMatches=false; return; }
    const prior=this.history.pop();
    if (prior) {
      this.openedFile=prior.path; this.openedRoot=prior.root; this.preview=prior.preview; this.targetLine=prior.line;
      this.sourceLines=new PreviewLines(prior.preview.text || ''); this.reading=prior.reading; this.readBlocks=[];
      if (this.reading) this.prepareReader();
      setTimeout(():void => { (this.reading ? this.readerScroller : this.previewScroller).scrollTo({xOffset:0,yOffset:prior.offset}); },70);
      return;
    }
    this.getUIContext().animateTo({duration:210,curve:Curve.EaseOut},() => { this.previewing=false; });
  }
  private async actOnFile(action:string):Promise<void> {
    if (this.fileActionRunning) return;
    this.fileActionRunning = true;
    this.issue = '';
    this.fileActionStatus = action === 'open' ? '正在准备打开文件…' : action === 'share' ? '正在准备分享…' : '正在准备下载…';
    try {
      if (!(await this.core.online().catch((): boolean => false))) {
        this.fileActionStatus = '正在恢复远端连接…';
        const ok = await this.ensureAliveAfterResume();
        if (!ok) throw Error('远端连接已断开，请重试');
      }
      const note = await fileAction(this.core, action, this.openedFile, this.openedRoot, (status: string) => {
        this.fileActionStatus = status;
      });
      if (note) this.getUIContext().getPromptAction().showToast({ message: note });
    } catch (e) {
      const msg = (e as Error).message || '文件操作失败';
      if (isSshTransportError(msg) && this.canAutoReconnect()) {
        this.fileActionStatus = '连接已断开，正在自动重连…';
        const recovered = await this.ensureAliveAfterResume(true, 'file-action-drop');
        if (recovered) {
          try {
            const note = await fileAction(this.core, action, this.openedFile, this.openedRoot, (status: string) => {
              this.fileActionStatus = status;
            });
            if (note) this.getUIContext().getPromptAction().showToast({ message: note });
            return;
          } catch (retryErr) {
            this.issue = (retryErr as Error).message || '文件操作失败';
            return;
          }
        }
      }
      this.issue = msg;
    } finally {
      this.fileActionRunning = false;
      this.fileActionStatus = '';
    }
  }
  private openSetting(field: string): void {
    if (this.busy) return;
    const hint = !this.ready || !this.core.boundTo(this.selected) || this.conflict
      ? '请先接回当前会话。' : settingHint(this.screen, field, this.exclusive);
    if (hint) {
      this.issue = hint;
      return;
    }
    this.issue = '';
    this.risk = false;
    this.field = field;
    this.pickerToken = this.core.token;
    this.choiceData = field === 'mode' ? {} : readOptions(this.core.get(this.optionsKey(field)),field,this.screen);
    this.switchPanel('choices');
    if (field !== 'mode' && !this.choiceData.menu) void this.run(() => this.options(field));
  }
  private optionsKey(field: string): string {
    const model = field === 'effort' ? this.screen.model || this.selected : '';
    return this.storage('options-v1-' + field + '-' + model);
  }
  private rememberOptions(field: string, data: ControlData): void {
    this.core.save(this.optionsKey(field),saveOptions(data,this.screen)).catch(() => {
      appLog.warn('Control','无法保存会话选项');
    });
  }
  private pickerConnected(): boolean {
    if (this.panel !== 'choices' && !this.applyingSetting) return false;
    if (this.core.boundTo(this.selected) && this.pickerToken === this.core.token) return true;
    this.dismiss();
    this.issue = '会话连接已变化，请重新选择。';
    return false;
  }
  private async options(field: string): Promise<void> {
    if (!this.pickerConnected()) return;
    try {
      const data = await this.core.control('open', {'field':field,'adoptOnly':settingMenu(this.screen) === field});
      if (!this.pickerConnected()) return;
      if (!data.menu?.revision || !data.menu.choices.length) throw Error('未取得有效选项，请重试。');
      this.choiceData = data;
      this.rememberOptions(field,data);
    } catch (e) {
      if (!this.pickerConnected()) return;
      await this.refresh();
      if (!this.pickerConnected()) return;
      this.issue = settingMenu(this.screen) === field ? '远端选项仍打开，请重试。' : (e as Error).message || '未能读取远端选项。';
    }
  }
  private async menuAction(i: number): Promise<void> {
    if (!this.pickerConnected()) return;
    const data = this.choiceData;
    const offered = data.menu;
    if (!offered || (i >= 0 && !offered.choices[i])) throw Error('远端选项已过期');
    if (!offered.revision && i < 0) { this.dismiss(); return; }
    this.applyingSetting = i < 0 ? '正在关闭远端菜单…' : '正在切换至 ' + settingLabel(this.field,offered.choices[i]) + '…';
    this.dismiss();
    try {
      const result = await this.submitOption(data,i);
      if (!this.pickerConnected()) return;
      if (i >= 0 && (!result.receipt || (this.field === 'effort' && result.receipt !== offered.choices[i]))) {
        throw Error('切换回执不匹配');
      }
      await this.refresh(result.snapshot);
    } catch (e) {
      if (!this.pickerConnected()) return;
      if (!offered.revision) this.rememberOptions(this.field,{});
      await this.refresh();
      this.issue = (e as Error).message || '选项操作未确认，请重新打开核对。';
    } finally {
      this.applyingSetting = '';
    }
  }
  private async submitOption(data: ControlData, i: number): Promise<ControlData> {
    const menu = data.menu;
    if (!menu) throw Error('远端选项已过期');
    if (!menu.revision) {
      if (data.scope && this.screen.catalogScope === data.scope) {
        const request: Record<string,Object> = { 'field':this.field, 'scope':data.scope, 'choices':menu.choices,
          'label':menu.choices[i], 'includeSnapshot':true };
        if (this.field === 'effort' && data.model) request['model'] = data.model;
        if (menu.modelTypes) request['modelTypes'] = menu.modelTypes;
        return this.core.control('select',request);
      }
      const fresh = await this.core.control('open',{'field':this.field});
      if (!this.pickerConnected() || !fresh.menu?.revision) throw Error('未取得有效选项');
      if (fresh.menu.choices[i] !== menu.choices[i] || fresh.menu.modelTypes?.[i] !== menu.modelTypes?.[i] ||
          (this.field === 'effort' && fresh.model && data.model && fresh.model !== data.model)) {
        await this.submitOption(fresh,-1);
        throw Error('远端选项已更新，请重新选择');
      }
      return this.submitOption(fresh,i);
    }
    const args: Record<string,Object> = {'field':this.field,'revision':menu.revision};
    if (i >= 0) {
      args['index'] = i; args['expectedLabel'] = menu.choices[i]; args['totalChoices'] = menu.choices.length;
      if (menu.modelTypes && menu.modelTypes.length > i) args['expectedModelType'] = menu.modelTypes[i];
      if (data.navIndices) args['targetNav'] = data.navIndices[i];
      if (data.totalNav) args['totalNav'] = data.totalNav;
    }
    if (data.priorReceipt) args['priorReceipt'] = data.priorReceipt;
    if (i >= 0 && this.field === 'model' && menu.modelTypes && typeof menu.checked === 'number' && menu.modelTypes[menu.checked]) {
      args['checkedModelType'] = menu.modelTypes[menu.checked];
    }
    args['includeSnapshot'] = i >= 0;
    return this.core.control(i >= 0 ? 'apply' : 'cancel',args);
  }
  private async setMode(mode: string): Promise<void> {
    if (!this.pickerConnected()) return;
    if (mode === 'bypassPermissions' && !this.risk) { this.risk = true; return; }
    const confirmed = this.risk && mode === 'bypassPermissions';
    this.risk = false;
    this.applyingSetting = '正在切换至 ' + settingLabel('mode',mode) + '…';
    this.dismiss();
    try {
      const result = await this.core.control('set-mode', {
        'targetMode':mode, 'expectedMode':this.screen.mode || '', 'confirmedHighRisk':confirmed, 'includeSnapshot':true
      });
      if (this.pickerConnected()) await this.refresh(result.snapshot);
    } finally {
      this.applyingSetting = '';
    }
  }
  private parentPanel(): string {
    if (this.panel === 'logs' || this.panel === 'claudeWorkspace') return this.workspaceBindReturn === 'tools' && this.panel === 'claudeWorkspace' ? 'tools' : 'settings';
    if (this.panel === 'files' && this.pickingWorkspaceDir) return 'claudeWorkspace';
    if (this.panel === 'usage') return 'tools';
    return '';
  }
  private closePanel(): void {
    if (this.panel === 'choices') {
      if (this.busy) return;
      if (this.field === 'mode' || !this.choiceData.menu?.revision) {
        this.risk = false; this.dismiss();
      } else {
        this.run(() => this.menuAction(-1));
      }
      return;
    }
    this.afterPairing=''; this.risk = false; this.dismiss();
  }
  private async syncSavedMetadataFromCatalog(list: Session[]): Promise<void> {
    if (!list.length || !this.saved.length) return;
    const byId: Map<string, Session> = new Map();
    for (let i = 0; i < list.length; i++) {
      byId.set(list[i].id, list[i]);
    }
    let changed = false;
    const updated: Session[] = this.saved.map((item: Session): Session => {
      const fresh = byId.get(item.id);
      if (!fresh) return item;
      if (fresh.summary !== item.summary || fresh.conversationExcerpt !== item.conversationExcerpt ||
          fresh.cwd !== item.cwd || fresh.mtime !== item.mtime) {
        changed = true;
        return {
          id: item.id,
          summary: fresh.summary || item.summary,
          cwd: fresh.cwd || item.cwd,
          conversationExcerpt: fresh.conversationExcerpt !== undefined ? fresh.conversationExcerpt : item.conversationExcerpt,
          hasConversation: fresh.hasConversation !== undefined ? fresh.hasConversation : item.hasConversation,
          mtime: fresh.mtime !== undefined ? fresh.mtime : item.mtime
        };
      }
      return item;
    });
    if (changed) {
      this.saved = updated;
      await this.core.save(this.storage('sessions'), JSON.stringify(this.saved));
      const cur = updated.find((s: Session) => s.id === this.selected);
      if (cur && cur.summary) this.titleText = cur.summary;
    }
  }
  private maybeWarmSyncSavedList(): void {
    if (!this.live || !this.saved.length || this.busy || this.polling) return;
    if (Date.now() - this.lastSavedSyncAt < 30000) return;
    this.lastSavedSyncAt = Date.now();
    void this.core.list().then((list: Session[]) => {
      void this.syncSavedMetadataFromCatalog(list);
    }).catch(() => { /* best-effort background metadata refresh */ });
  }
  private async manualRefreshConversation(targetSession?: Session): Promise<void> {
    const sid = targetSession ? targetSession.id : this.selected;
    if (!sid || this.manualRefreshing) return;
    if (targetSession && targetSession.id !== this.selected) {
      if (this.core.isAttached(targetSession.id) && !this.isTakenOver(targetSession.id)) {
        await this.switchToAlreadyAttached(targetSession, true);
        return;
      }
      this.openSavedImmediate(targetSession, true);
      return;
    }
    if (this.isTakenOver(sid) || (!this.core.boundTo(sid) && !this.conflict)) {
      const target = targetSession || this.saved.find((item: Session) => item.id === sid);
      if (target) this.openSavedImmediate(target, true);
      return;
    }
    this.manualRefreshing = true;
    this.issue = '';
    try {
      const ok = await this.ensureAliveAfterResume(false, 'manual-refresh');
      if (!ok) {
        this.issue = '远端连接暂不可用，正在重连…';
        return;
      }
      if (this.core.boundTo(this.selected)) {
        const snap = await this.core.detachPeersForce();
        await this.refresh(snap, true);
      } else if (this.conflict && this.conflict.session.id === this.selected) {
        const page = await this.core.peekMessages(this.conflict.session.id, this.conflict.session.cwd || WORKSPACE);
        this.applyLivePage(page);
        this.updateRows();
        this.scrollToLatest(true);
      }
      this.maybeWarmSyncSavedList();
    } catch (e) {
      const msg = (e as Error).message || '刷新失败';
      if (isPeerDetachedError(msg)) {
        this.markTakenOver(this.selected);
      } else {
        this.issue = msg;
      }
    } finally {
      this.manualRefreshing = false;
    }
  }
  private async switchToAlreadyAttached(s: Session, forceDetachPeers: boolean = false): Promise<void> {
    const switched = this.core.switchToAttached(s.id);
    if (!switched) {
      this.openSavedImmediate(s, true);
      return;
    }
    this.clearTakenOver(s.id);
    this.wantAttachedSelected = true;
    this.conflict = undefined;
    this.confirmConflictAction = false;
    this.fileRoot = this.core.projectRoot;
    this.persistLastSelected(s.id);
    const hydrated = await this.hydrateFromCache(s, this.selected === s.id);
    if (!hydrated) {
      this.selected = s.id;
      this.titleText = s.summary || '会话';
      this.records = [];
      this.sentEchoes = [];
      this.messages = [];
      this.liveWorkRow = undefined;
      this.firstTurn = 0; this.earlierBoundary = 0;
      this.earlierError = '';
      this.firstChatItem = 0;
      this.overrides = {};
      this.question = undefined;
      this.approvals = [];
      this.screen = {};
      this.refCache.clear();
      this.resetFileExistsCache();
      this.resetNotifyState();
      this.parsedAttachments.clear();
      this.lastPersistedOffset = -1;
      this.nextAgentCheck = 0;
      this.attachments = JSON.parse(this.core.get(this.storage('attachments-' + s.id)) || '[]') as Attachment[];
      this.draft = this.core.get(this.storage('draft-' + s.id));
      this.queue = restoreQueue(this.core.get(this.storage('queue-' + s.id)));
      this.updateRows();
    }
    this.ready = true;
    this.workspace = false;
    this.dismiss();
    this.syncConnectedSids();
    this.pendingScrollToBottom = true;
    if (!this.polling && !this.busy) {
      if (forceDetachPeers) {
        const snap = await this.core.detachPeersForce();
        await this.refresh(snap, true);
      } else {
        await this.refresh(undefined, true);
      }
    }
  }
  private openSavedImmediate(s: Session, forceConnect: boolean = false): void {
    this.sidebarTarget = undefined;
    void taskNotifier.clearSessionUnread(s.id);
    if (this.busy) {
      if (this.connectingSid === s.id) {
        if (this.selected === s.id) this.workspace = false;
        return;
      }
      this.pendingOpenRequest = { session: s, forceConnect: forceConnect };
      this.connectingSid = s.id;
      return;
    }
    if (!forceConnect && this.live && this.core.isAttached(s.id) && !this.isTakenOver(s.id) && this.conflict?.session.id !== s.id) {
      if (this.selected === s.id && this.core.boundTo(s.id)) {
        const wasInSidebar = this.workspace;
        this.workspace = false;
        this.ready = true;
        if (wasInSidebar && !this.polling) {
          this.pendingScrollToBottom = true;
          void this.refresh(undefined, true);
        }
        return;
      }
      void this.switchToAlreadyAttached(s, false);
      return;
    }
    this.clearTakenOver(s.id);
    this.wantAttachedSelected = true;
    this.connectingSid = s.id;
    this.persistLastSelected(s.id);
    void this.run(async () => {
      try {
        const keepComposer = this.selected === s.id;
        const hydrated = await this.hydrateFromCache(s, keepComposer);
        if (hydrated) this.workspace = false;
        await this.resumeSaved(s, keepComposer, hydrated);
      } finally {
        if (this.connectingSid === s.id) this.connectingSid = '';
      }
    });
  }
  private async resumeSaved(s:Session, keepComposer: boolean = false, alreadyHydrated: boolean = false):Promise<void> {
    const hydrated = alreadyHydrated ? (this.selected === s.id && this.records.length > 0) : await this.hydrateFromCache(s, keepComposer);
    if (!(await this.core.online())) {
      this.live=false;
      this.connectedSids = [];
      if (!this.host.pin || !this.deviceKey.id) throw Error('此主机缺少已保存的配对信息，请在设置中检查设备密钥');
      const ok = await this.ensureHostConnected(hydrated, false);
      if (!ok) throw Error(this.issue || 'SSH 连接失败');
    }
    await this.attach(s,false,keepComposer,hydrated);
  }
  private async ensureSessionBound(): Promise<boolean> {
    if (this.live && this.core.boundTo(this.selected)) return true;
    if (this.live && this.core.isAttached(this.selected) && !this.isTakenOver(this.selected)) {
      this.core.switchToAttached(this.selected);
      this.syncConnectedSids();
      this.ready = true;
      return true;
    }
    const target = this.conflict?.session || this.saved.find((item: Session) => item.id === this.selected);
    if (!target) throw Error('请先选择或接回会话');
    this.clearTakenOver(target.id);
    this.wantAttachedSelected = true;
    await this.resumeSaved(target, true);
    return this.live && this.core.boundTo(this.selected);
  }
  private async resolveCurrentConflict(): Promise<void> {
    const c = this.conflict;
    if (!c) return;
    await this.core.resolveSessionConflict(c);
    this.confirmConflictAction = false;
    await this.attach(c.session, false, true);
  }
  private async takeoverQuietPeers(): Promise<void> {
    const taken = await this.core.detachQuietPeers();
    if (taken && taken.view) {
      this.screen = taken.view;
      this.exclusive = taken.exclusive === true;
      await this.refresh(taken);
      return;
    }
    await this.refresh();
  }
  private describeConflictInstance(inst: ProcessInstance): string {
    const statusLabel = inst.status === 'busy' ? '运行中' : inst.status === 'idle' ? '空闲' : '状态未知';
    const roleLabel = inst.canonical ? '受管主终端' : inst.switched ? '切换残留' : inst.target ? '已映射终端' : '未映射进程';
    const attachLabel = (inst.attachedClients === 0 || inst.detachedTmux || inst.orphan)
      ? '无终端附着' : inst.quietClients ? '对端已静默' : '';
    const parts: string[] = ['PID ' + String(inst.pid), statusLabel, roleLabel];
    if (attachLabel) parts.push(attachLabel);
    return parts.join(' · ');
  }
  private async closeSaved(s:Session):Promise<void> {
    await this.core.detachSession(s.id);
    this.clearTakenOver(s.id);
    void taskNotifier.clearSessionUnread(s.id);
    this.syncConnectedSids();
    const next=this.saved.filter((item:Session) => item.id!==s.id);
    await this.core.save(this.storage('sessions'),JSON.stringify(next));
    this.saved=next;
    if (this.selected===s.id) {
      this.wantAttachedSelected = false;
      this.persistLastSelected('');
      this.meters=[]; this.ready=false; this.selected=''; this.titleText=''; this.exclusive=false;
      this.conflict=undefined; this.confirmConflictAction=false;
      this.records=[]; this.messages=[]; this.liveWorkRow=undefined; this.queue=[]; this.attachments=[]; this.firstTurn=0; this.earlierBoundary=0; this.earlierError=''; this.sentEchoes=[];
      this.screen={}; this.question=undefined; this.approvals=[]; this.draft=''; this.workspace=true;
      this.atChatBottom=true; this.pendingScrollToBottom=false; this.lastPromptLogKey=''; this.clearBottomScrollTimers();
      this.resetFileExistsCache();
    }
    this.sidebarTarget=undefined; this.dismiss();
  }
  private async sessionPanel(action:string): Promise<void> {
    this.afterPairing=action;
    if (!this.host.pin) { this.startHostForm(); return; }
    if (!this.live || !await this.core.online()) {
      this.live=false;
      if (!this.deviceKey.id) { this.panel='keys'; return; }
      const ok = await this.ensureHostConnected(false, false);
      if (!ok) { this.panel='keys'; throw Error(this.issue || 'SSH 连接失败'); }
    }
    this.afterPairing='';
    if (action==='create') { this.titleValue=''; this.path=WORKSPACE; this.panel='create'; return; }
    this.keyword = ''; this.firstCatalogRow = 0; this.catalog = [];
    this.panel = 'manage'; this.catalog = await this.core.list();
    await this.syncSavedMetadataFromCatalog(this.catalog);
  }
  private applyLivePage(page:Page):Message[] {
    const sid = this.selected;
    const hostKey = this.hostId(this.host);
    if (page.reset) {
      this.sentEchoes=[];
      this.records=[]; this.refCache.clear(); this.parsedAttachments.clear(); this.firstTurn=0; this.earlierBoundary=0;
      this.lastPersistedOffset = -1;
      this.nextAgentCheck = 0;
    }
    if (page.before!==undefined) this.earlierBoundary=page.before;
    let added: Message[] = [];
    if (page.events.length) {
      const existing = new Set<string>(this.records.map((r: Message) => r.id));
      for (const m of page.events) {
        if (existing.has(m.id)) continue;
        if (m.kind==='user' && m.logOffset!==undefined) {
          const index=this.sentEchoes.findIndex((echo:Message) => matchesReceipt(m,echo.text,echo.historyDigest) && m.logOffset! >= (echo.logOffset ?? 0));
          if (index>=0) this.sentEchoes.splice(index,1);
        }
        if (m.kind === 'agent') this.nextAgentCheck = 0;
        existing.add(m.id);
        added.push(m);
      }
      if (added.length) {
        this.records = this.records.concat(added);
      }
    }
    if (sid && page.identity) {
      if (page.reset) {
        this.lastPersistedOffset = page.offset;
        void this.localDb.replaceSession(hostKey, sid, page.identity, page.offset, this.earlierBoundary, this.records);
      } else if (added.length > 0 || page.offset !== this.lastPersistedOffset) {
        this.lastPersistedOffset = page.offset;
        void this.localDb.appendEvents(hostKey, sid, page.identity, page.offset, page.before, added);
      }
    }
    return added;
  }
  private historyLayout():Promise<void> {
    return new Promise<void>((done) => {
      this.getUIContext().postFrameCallback(new HistoryLayoutFrame(done));
    });
  }
  private historyPageSize():HistoryPageSize {
    let height=0, rows=0, prompts=0;
    // Index zero is the loading control while earlier history is available.
    for (let index=Math.max(1,this.firstChatItem);index<=this.lastChatItem && index<=this.messages.length;index++) {
      const row=this.scroller.getItemRect(index);
      if (row.height<=0) continue;
      height+=row.height+12;
      rows++;
      if (this.messages[index-1].kind==='user') prompts++;
    }
    const screens=height ? 2*this.chatHeight/height : 2;
    return {rows:Math.max(1,Math.ceil(screens*(rows || 6))), turns:Math.max(1,Math.min(64,Math.ceil(screens*(prompts || 1))))};
  }
  private pickStableAnchor(): string | undefined {
    const startIdx = Math.max(0, this.firstChatItem - (this.hasEarlier() ? 1 : 0));
    for (let i = startIdx; i < this.messages.length; i++) {
      const k = this.messages[i].kind;
      if (k === 'user' || k === 'assistant' || k === 'command-divider') return this.messages[i].id;
    }
    return this.messages[startIdx]?.id;
  }
  private async loadEarlierInternal(): Promise<void> {
    if (this.firstTurn > 0) {
      const anchor = this.pickStableAnchor();
      this.firstTurn = Math.max(0, this.firstTurn - 6);
      this.updateRows();
      await this.restoreHistoryAnchor(this.selected, anchor);
      return;
    }
    let before = this.earlierBoundary;
    if (!before) return;
    const sid = this.selected;
    if (!sid) return;
    if (!(await this.core.online().catch((): boolean => false))) {
      const ok = await this.ensureAliveAfterResume();
      if (!ok || sid !== this.selected) throw Error('远端连接已断开，请重试');
      before = this.earlierBoundary;
      if (!before) return;
    }
    const turns = 2;
    const oldRowCount = this.messages.length;
    const seen = new Set<string>(this.records.map((m: Message) => m.id));
    let added: Message[] = [];
    let fetchError: string = '';
    for (let round = 0; round < 3 && before > 0; round++) {
      try {
        const page = await this.core.earlier(before, turns);
        const unique = page.events.filter((m: Message) => {
          if (seen.has(m.id)) return false;
          seen.add(m.id);
          return true;
        });
        added = unique.concat(added);
        before = page.before!;
        const candidateRows = conversationRows(
          added.concat(this.records),
          this.isConversationActive(),
          this.foldWork,
          this.overrides,
          this.screen.backgroundTasks || '',
          this.screen.phase === 'busy' || this.screen.nativeInput === 'busy'
        );
        if (candidateRows.length > oldRowCount) break;
      } catch (e) {
        fetchError = (e as Error).message || '加载历史消息失败';
        break;
      }
    }
    if (sid !== this.selected) return;
    if (added.length > 0 || before !== this.earlierBoundary) {
      const anchor = this.pickStableAnchor();
      this.records = added.concat(this.records);
      this.earlierBoundary = before;
      this.earlierError = fetchError;
      if (this.core.transcript) {
        void this.localDb.prependEvents(this.hostId(this.host), sid, this.core.transcript, before, added);
      }
      this.updateRows();
      appLog.info('History', 'Loaded earlier rows=+' + String(this.messages.length - oldRowCount) +
        ' events=' + String(added.length) + ' before=' + String(before));
      await this.restoreHistoryAnchor(sid, anchor);
    } else if (fetchError) {
      this.earlierError = fetchError;
      throw Error(fetchError);
    }
  }
  private async restoreHistoryAnchor(sid:string, anchor?:string):Promise<void> {
    await this.historyLayout();
    if (anchor) {
      const index = this.messages.findIndex((m: Message) => m.id === anchor);
      if (sid === this.selected && index >= 0) {
        this.scroller.scrollToIndex(index + (this.hasEarlier() ? 1 : 0), false, ScrollAlign.START);
        await this.historyLayout();
        if (this.chatHeight > 0) {
          this.scroller.scrollBy(0, -Math.min(140, this.chatHeight / 4));
          await this.historyLayout();
        }
      }
    }
  }
  private async loadEarlier(fromRefresh: boolean = false):Promise<void> {
    if (this.historyInFlight) return;
    if (fromRefresh && Date.now() < this.suppressAutoLoadUntil) {
      setTimeout(() => { this.loadingEarlier = false; }, 0);
      return;
    }
    if (!this.hasEarlier()) {
      setTimeout(() => { this.loadingEarlier = false; }, 0);
      return;
    }
    this.historyInFlight = true;
    this.loadingEarlier = true;
    this.earlierError = '';
    try {
      await this.loadEarlierInternal();
    } catch (e) {
      const msg = (e as Error).message || String(e);
      this.earlierError = msg;
      appLog.error('History', msg);
    } finally {
      this.historyInFlight = false;
      this.loadingEarlier = false;
    }
  }
  private async openExternalWebUrl(url: string): Promise<void> {
    const target = url.trim();
    const ctx = this.core.context as common.UIAbilityContext;
    try {
      await ctx.openLink(target, { appLinkingOnly: false });
      return;
    } catch {
      try {
        await ctx.startAbility({ action: 'ohos.want.action.viewData', uri: target });
        return;
      } catch {
        throw Error('无法打开网址链接，请确认系统浏览器可用');
      }
    }
  }
  private async openMessageLink(url:string,m:Message):Promise<void> {
    if (/^https?:\/\/\S+$/i.test(url.trim())) {
      await this.openExternalWebUrl(url);
      return;
    }
    const ref=messageFileLink(url,m.cwd || this.core.root,this.core.projectRoot,this.refs(m));
    if (ref) await this.locate(ref);
  }
  private isConversationActive(): boolean {
    return !!this.question || this.screen.phase === 'busy' || this.screen.phase === 'approval' || !!this.conflict?.busyExternal;
  }
  private isWorkingVisually(): boolean {
    return this.live && ((this.ready && !this.question && !this.approvals.length) || !!this.conflict?.busyExternal);
  }
  private updateRows(): void {
    const terminalBusy = this.screen.phase === 'busy' || this.screen.nativeInput === 'busy';
    const terminalIdle = this.isTerminalAuthoritativeIdle();
    const rows = conversationRows(this.records, this.isConversationActive(), this.foldWork, this.overrides, this.screen.backgroundTasks || '', terminalBusy, terminalIdle, this.sentEchoes.length > 0, this.firstTurn);
    let liveRow: Message | undefined = undefined;
    if (rows.length > 0 && (rows[rows.length - 1].kind === 'live-work' || rows[rows.length - 1].kind === 'live-agents')) {
      liveRow = rows.pop();
    }
    for (const item of this.queue) {
      if (!item.guide || item.uncertain) continue;
      const echo:Message={id:'guide-'+item.id,kind:'user',text:item.text};
      const index=rows.findIndex((m:Message) => m.logOffset!==undefined && m.logOffset >= (item.offset ?? Infinity));
      rows.splice(index<0 ? rows.length : index,0,echo);
    }
    this.liveWorkRow = liveRow;
    this.messages = rows.filter((m: Message) => !m.pairedWithStart).concat(this.sentEchoes);
    this.verifyVisibleFileRefs(false);
    this.syncLiveView();
  }
  private async respond(action: QuestionAction): Promise<void> {
    const initial = this.question;
    if (!initial || this.approvals.length) throw Error('当前问题已变化');
    if (!this.exclusive && this.screen.canControl === true) {
      await this.takeoverQuietPeers();
    }
    const prompt = this.question;
    if (!prompt || !this.exclusive || this.approvals.length || prompt.id !== initial.id) throw Error('当前问题已变化');
    let after: ControlData | undefined = undefined;
    try { after = await this.core.answer(prompt, action, this.screen.generation || ''); }
    finally { await this.refresh(after); }
  }
  private async sendFallbackPromptKey(key: string): Promise<void> {
    if (!this.exclusive && this.screen.canControl === true) {
      await this.takeoverQuietPeers();
    }
    if (!this.exclusive) throw Error('当前会话正在共享，请先获取控制权');
    let after: ControlData | undefined = undefined;
    try { after = await this.core.sendPromptKey(key, this.screen.generation || ''); }
    finally { await this.refresh(after); }
  }
  private async saveQueue(): Promise<void> {
    await this.core.save(this.storage('queue-' + this.selected),JSON.stringify(this.queue));
  }
  private async guide(targetItemId?: string): Promise<void> {
    const id = targetItemId || this.chosenQueueId;
    const pending = this.queue.filter((v:QueuedItem) => !v.guide && !v.uncertain);
    if (!pending.some((v:QueuedItem) => v.id === id)) return;
    const sid = this.selected;
    const identity = this.core.identity;
    for (let i = 0; i < pending.length; i++) {
      const item = pending[i];
      if (this.selected !== sid || this.core.identity !== identity ||
          !this.queue.some((v:QueuedItem) => v.id === item.id && !v.guide && !v.uncertain)) {
        throw Error('会话或队列已变化');
      }
      await this.submitGuide(item, i + 1 < pending.length);
    }
    await this.refresh();
  }
  private async submitGuide(item: QueuedItem, queueOnly: boolean): Promise<void> {
    let state = await this.core.control('read');
    if (!state.exclusive && state.view?.canControl === true) {
      await this.takeoverQuietPeers();
      state = await this.core.control('read');
    }
    if (!state.exclusive) {
      appLog.warn('Steer', 'Not exclusive clients=' + String(state.view?.attachedClients || 0) +
        ' idle=' + String(state.view?.peerIdleSeconds ?? -1) + ' canControl=' + String(state.view?.canControl === true));
      throw Error('另一台设备正在连接，请先点击「独占接管」后再插话');
    }
    if (writablePrompt(state.view, state.exclusive === true)) {
      let claimed = false;
      try {
        const sent = await this.sendVisible(item.text, async () => {
          const remaining = this.queue.filter((v: QueuedItem) => v.id !== item.id);
          await this.core.save(this.storage('queue-' + this.selected), JSON.stringify(remaining));
          this.queue = remaining;
          claimed = true;
        });
        if (sent) {
          this.dismiss();
          return;
        }
      } catch (e) {
        if (claimed) {
          this.draft = item.text + (this.draft ? '\n' + this.draft : '');
          await this.core.save(this.storage('draft-' + this.selected), this.draft);
          throw Error('发送回执未确认，消息已放回输入框草稿');
        }
        throw e as Error;
      }
    }
    const steerText = normalizeSteerText(item.text);
    const invalidReason = validateSteerText(steerText);
    if (invalidReason) {
      appLog.warn('Steer', 'Rejected steer text len=' + String(item.text.length) + ' trimmedLen=' + String(steerText.length) + ' reason=' + invalidReason);
      throw Error(invalidReason);
    }
    const steerItem: QueuedItem = steerText === item.text ? item : { id: item.id, text: steerText, uncertain: item.uncertain };
    if (state.view?.phase === 'approval' || state.view?.phase === 'menu' || (state.promptLines && parseTerminalPromptLines(state.promptLines, state.promptStyledLines))) {
      await this.refresh(state);
      throw Error('远端正在等待选择或确认，请先在对话底部处理后再发送');
    }
    // Terminal may be mid-redraw on a single poll frame; retry one quick read before declining.
    if (state.view?.phase === 'busy' && state.view?.nativeInput !== 'busy') {
      await new Promise<void>((resolve) => setTimeout(resolve, 350));
      state = await this.core.control('read');
      if (writablePrompt(state.view, state.exclusive === true)) {
        const sent = await this.sendVisible(item.text, async () => {
          const remaining = this.queue.filter((v: QueuedItem) => v.id !== item.id);
          await this.core.save(this.storage('queue-' + this.selected), JSON.stringify(remaining));
          this.queue = remaining;
        });
        if (sent) {
          this.dismiss();
          return;
        }
      }
    }
    if (!state.exclusive || state.view?.phase !== 'busy' || state.view?.nativeInput !== 'busy' || !state.view?.generation) {
      appLog.warn('Steer', 'Unavailable exclusive=' + String(state.exclusive === true) +
        ' phase=' + String(state.view?.phase || '') +
        ' nativeInput=' + String(state.view?.nativeInput || '') +
        ' sendNow=' + String(state.view?.sendNow === true) +
        ' bg=' + String(state.view?.backgroundTasks || '') +
        ' gen=' + String(state.view?.generation || ''));
      if (state.view?.phase === 'draft') {
        throw Error('远端终端输入框已有草稿，请先清空后再插话');
      }
      throw Error('远端正在重绘或输入框暂不可插话，消息已保留在队列，请稍后重试');
    }
    if (!this.core.transcript) this.applyLivePage(await this.core.messages());
    const marked = await prepareGuide(steerItem, this.core.transcript, this.core.cursor, this.core.identity);
    this.queue = this.queue.map((v: QueuedItem) => v.id === item.id ? marked : v);
    try { await this.saveQueue(); } catch (e) {
      this.queue = this.queue.map((v: QueuedItem) => v.id === item.id ? steerItem : v);
      throw Error((e as Error).message);
    }
    this.dismiss();
    this.lastUserSendAt = Date.now();
    this.updateRows();
    this.scrollToLatest(false);
    let res: SteerResult;
    if (state.view.sendNow === true) {
      res = await this.core.steer(steerText, state.view.generation, queueOnly);
      if (res.status === 'unavailable' && (!res.reason || /队列为空|账本|部署|版本|核实|不可打印字符/.test(res.reason))) {
        // Fallback to Mac-aligned direct PTY steer when remote ledger/deployment preflight rejects a valid busy empty prompt.
        appLog.info('Steer', 'Falling back to direct PTY steer after send-now refusal: ' + (res.reason || ''));
        res = await this.core.directSteer(steerText, state.view.generation, state.view.sendNowHint, state.view.extendedKeys === true, queueOnly);
      }
    } else {
      res = await this.core.directSteer(steerText, state.view.generation, state.view.sendNowHint, state.view.extendedKeys === true, queueOnly);
    }
    this.queue = this.queue.map((v: QueuedItem) => v.id !== item.id || v.guide === 'accepted' ? v : res.status === 'unavailable' ? steerItem : withGuideState(marked, res.status));
    await this.saveQueue();
    this.updateRows();
    if (res.status === 'unavailable') {
      throw Error(res.reason || '远端未接受立即插话，消息仍在队列中');
    }
    if (res.status !== 'written') throw Error('远端回执待核对');
  }
  private async withdraw(targetItemId?: string): Promise<void> {
    const id = targetItemId || this.chosenQueueId;
    const item = this.queue.find((v: QueuedItem) => v.id === id);
    if (!item) return;
    this.draft = this.draft ? this.draft + '\n' + item.text : item.text;
    await this.core.save(this.storage('draft-' + this.selected), this.draft);
    this.queue = this.queue.filter((v: QueuedItem) => v.id !== item.id);
    await this.saveQueue();
    this.dismiss();
  }
  private async removeQueuedItem(targetItemId: string): Promise<void> {
    const item = this.queue.find((v: QueuedItem) => v.id === targetItemId);
    if (!item) return;
    this.queue = this.queue.filter((v: QueuedItem) => v.id !== item.id);
    await this.saveQueue();
    this.dismiss();
  }
  private async saveAttachments():Promise<void> {
    const stable=this.attachments.map((a:Attachment):Attachment => ({path:a.path,name:a.name,photo:a.photo,thumb:a.thumb}));
    await this.core.save(this.storage('attachments-' + this.selected),JSON.stringify(stable));
  }
  private async restoreDraftThumbnails():Promise<void> {
    const prefix=this.core.root.replace(/^\/opt\/claude-code\/workspace(?=\/|$)/,'/workspace') + '/';
    let changed=false;
    for (const old of this.attachments) {
      if (old.thumb || !old.photo || !old.path.startsWith(prefix)) continue;
      try {
        const preview=await this.core.preview(old.path.slice(prefix.length),this.core.root);
        if (!preview.image) continue;
        const thumb=await cacheThumbnail(this.core.context,preview.image);
        this.sentThumbCache.set(old.path, thumb);
        const next:Attachment={path:old.path,name:old.name,photo:true,thumb:thumb};
        this.attachments=this.attachments.map((a:Attachment) => a.path===old.path ? next : a);
        changed=true;
      } catch { /* Legacy drafts still carry a usable remote file reference when a thumbnail is unavailable. */ }
    }
    if (changed) {
      await this.saveAttachments();
    }
  }
  private async addAttachments(photos:boolean):Promise<void> {
    if (!this.ready) {
      const ok = await this.ensureSessionBound();
      if (!ok) throw Error('请先在上方处理会话冲突或重新接回');
    }
    const session=this.core.token;
    this.dismiss();
    const uris=await pickAttachments(this.core.context,photos);
    this.stopUploads=false;
    for (const uri of uris) {
      if (this.stopUploads || this.core.token!==session) break;
      const id=util.generateRandomUUID(); const name=selectedName(uri);
      this.uploadId=id; this.uploading=name; this.uploadBytes=0;
      const timer=setInterval(async ():Promise<void> => {
        const bytes=await this.core.uploadProgress(id);
        if (this.uploadId===id) this.uploadBytes=bytes;
      },350);
      try {
        const path=await this.core.upload(uri,name,id);
        let thumb='';
        const isImage=photos || galleryImage(name);
        if (isImage) {
          try {
            thumb=await cacheThumbnail(this.core.context,uri);
            if (thumb) this.sentThumbCache.set(path, thumb);
          }
          catch { /* The complete remote file remains usable for image formats without a thumbnail decoder. */ }
        }
        this.attachments=this.attachments.concat([{name:name,path:path,photo:isImage,thumb:thumb,localUri:isImage ? uri : undefined}]);
        await this.saveAttachments();
      } catch(e) {
        if (this.stopUploads) return;
        throw Error('上传 ' + name + ' 失败。' + (e as Error).message);
      } finally {
        clearInterval(timer); this.uploading=''; this.uploadId='';
      }
    }
  }
  private bodyOf(m:Message):AttachmentMessage {
    if (m.kind!=='user') return {body:m.text,files:[]};
    const cached=this.parsedAttachments.get(m.id);
    if (cached) return cached;
    const parsed:AttachmentMessage=attachmentMessage(m.text,this.core.root,[]);
    this.parsedAttachments.set(m.id,parsed); return parsed;
  }
  private queuedBody(item:QueuedItem):AttachmentMessage {
    return this.bodyOf({id:'queue-'+item.id,kind:'user',text:item.text});
  }
  private openAttachment(a:Attachment):Promise<void> {
    const ref=deliveryReference(a.path,this.core.root,this.core.projectRoot);
    if (!ref) throw Error('附件路径不在受管工作区内');
    return this.locate(ref);
  }
  @Builder
  thumbnail(a:Attachment) {
    Stack({alignContent:Alignment.TopEnd}) {
      Button() {
        Stack() {
          Image(fileIcon(a.name,'file')).width(25).height(25).objectFit(ImageFit.Contain)
          if (a.thumb || a.localUri) {
            Image(a.thumb || a.localUri).width(32).height(32).borderRadius(7).objectFit(ImageFit.Cover)
          }
        }.width(34).height(34).borderRadius(8).backgroundColor($r('sys.color.comp_background_tertiary'))
      }.id('attachment-' + a.name).width(42).height(42).padding(0).backgroundColor(Color.Transparent).accessibilityText(a.name)
       .enabled(!this.busy).onClick(() => { this.activeAttachment=a; this.panel='attachment'; })
      Button() {
        Stack() {
          Circle().width(16).height(16).fill($r('sys.color.font_primary'))
            .stroke($r('app.color.conversation_surface')).strokeWidth(1)
          SymbolGlyph($r('sys.symbol.xmark')).fontSize(9).fontWeight(FontWeight.Bold).fontColor([$r('app.color.conversation_surface')])
        }
      }.id('removeAttachment-' + a.name).width(24).height(24).padding(0).align(Alignment.TopEnd)
       .backgroundColor(Color.Transparent).accessibilityText('取消添加 ' + a.name)
       .enabled(!this.busy || !!this.uploading)
       .onClick(() => { this.removeAttachment(a.path).catch((e:Error) => { this.issue=e.message; }); })
    }.width(42).height(42)
  }
  private resolveAttachmentThumb(a: Attachment): string {
    if (!a.photo) return '';
    const cached = this.sentThumbCache.get(a.path) || a.thumb || a.localUri || '';
    if (cached) return cached;
    if (this.live && !this.sentThumbPending.has(a.path)) {
      this.sentThumbPending.add(a.path);
      void this.loadSentAttachmentThumb(a);
    }
    return '';
  }
  private async loadSentAttachmentThumb(a: Attachment): Promise<void> {
    try {
      const ref = deliveryReference(a.path, this.core.root, this.core.projectRoot);
      if (!ref || !ref.path) return;
      const preview = await this.core.preview(ref.path, ref.root || this.core.root);
      if (!preview.image) return;
      const thumb = await cacheThumbnail(this.core.context, preview.image);
      if (thumb) {
        this.sentThumbCache.set(a.path, thumb);
        this.sentThumbVersion += 1;
      }
    } catch { /* fallback to icon placeholder */ }
    finally {
      this.sentThumbPending.delete(a.path);
    }
  }
  private resolveMarkdownImage(href: string, cwd: string, root: string): string {
    const clean = (href || '').trim();
    if (!clean) return '';
    const ref = deliveryReference(clean, cwd || this.core.root, root || this.core.projectRoot);
    if (!ref || !ref.path) return '';
    const key = 'mdimg:' + (ref.root || root || this.core.root) + ':' + ref.path;
    const cached = this.sentThumbCache.get(key) || '';
    if (cached) return cached;
    if (this.live && !this.sentThumbPending.has(key) && !this.sentThumbFailed.has(key)) {
      this.sentThumbPending.add(key);
      void this.loadMarkdownImage(key, ref.path, ref.root || root || this.core.root);
    }
    return '';
  }
  private async loadMarkdownImage(key: string, relPath: string, rootDir: string): Promise<void> {
    try {
      const preview = await this.core.preview(relPath, rootDir);
      if (preview.image) {
        this.sentThumbCache.set(key, preview.image);
        this.sentThumbVersion += 1;
      } else {
        this.sentThumbFailed.add(key);
      }
    } catch {
      this.sentThumbFailed.add(key);
    } finally {
      this.sentThumbPending.delete(key);
    }
  }
  private async removeAttachment(path:string):Promise<void> {
    const removed = this.attachments.find((v:Attachment) => v.path === path);
    this.attachments=this.attachments.filter((v:Attachment) => v.path!==path);
    this.sentThumbCache.delete(path);
    await this.saveAttachments();
    if (removed && removed.path.includes('/.tmp/')) {
      void this.core.deleteUploadedAttachment(removed.path);
    }
  }
  private async sendVisible(text:string, claim?:()=>Promise<void>):Promise<boolean> {
    const digest=text.length>64000 ? await messageDigest(text) : undefined;
    const offset=this.core.cursor;
    if (!await this.core.send(text,claim)) return false;
    if (!text.trimStart().startsWith('/')) {
      this.lastUserSendAt = Date.now();
      this.sentEchoes.push({id:'sent-'+util.generateRandomUUID(),kind:'user',text:text.replace(/\r\n?/g,'\n'),logOffset:offset,historyDigest:digest});
      this.updateRows(); this.scrollToLatest(false);
    }
    return true;
  }
  private removeOptimisticEcho(echoId: string): void {
    if (!echoId) return;
    const idx = this.sentEchoes.findIndex((m: Message) => m.id === echoId);
    if (idx >= 0) {
      this.sentEchoes.splice(idx, 1);
      this.updateRows();
    }
  }
  private triggerSend(): void {
    if (!this.draft.trim() && !this.attachments.length) {
      if (this.screen.phase === 'busy') {
        void this.run(async () => {
          if (!this.exclusive && this.screen.canControl === true) await this.takeoverQuietPeers();
          await this.core.control('interrupt');
        });
      }
      return;
    }
    const targetSid = this.selected;
    if (!targetSid) return;
    const prevDraft = this.draft;
    const prevAttachments = this.attachments.slice();
    const payload = messageWithAttachments(prevDraft, prevAttachments);
    try {
      validateMessage(payload);
    } catch (e) {
      this.issue = (e as Error).message || String(e);
      return;
    }
    this.issue = '';
    const isSlash = payload.trimStart().startsWith('/');
    const echoId = isSlash ? '' : 'sent-' + util.generateRandomUUID();
    const offset = this.core.cursor;
    // 0ms 乐观发出：立刻清空输入框并上屏用户气泡，后台异步完成连接/接管/投递。
    this.attachments = [];
    this.draft = '';
    void this.saveAttachments();
    void this.core.save(this.storage('draft-' + targetSid), '');
    if (echoId) {
      this.lastUserSendAt = Date.now();
      this.sentEchoes.push({
        id: echoId,
        kind: 'user',
        text: payload.replace(/\r\n?/g, '\n'),
        logOffset: offset,
      });
      this.updateRows();
      this.scrollToLatest(false);
    }
    this.sendChain = this.sendChain.then(async () => {
      try {
        await this.deliverOptimisticMessage(targetSid, payload, echoId);
      } catch (e) {
        const msg = (e as Error).message || String(e);
        appLog.error('Send', 'Optimistic delivery failed: ' + msg);
        if (this.selected === targetSid) {
          this.removeOptimisticEcho(echoId);
          if (!this.draft && !this.attachments.length) {
            this.draft = prevDraft;
            this.attachments = prevAttachments;
            void this.saveAttachments();
            void this.core.save(this.storage('draft-' + targetSid), prevDraft);
          }
          if (isPeerDetachedError(msg)) {
            this.markTakenOver(targetSid);
          } else {
            this.issue = msg;
          }
        }
      }
    });
  }
  private async deliverOptimisticMessage(
    targetSid: string,
    payload: string,
    echoId: string,
  ): Promise<void> {
    if (echoId && payload.length>64000) {
      const digest=await messageDigest(payload);
      const echo=this.sentEchoes.find((m:Message) => m.id===echoId);
      if (echo) echo.historyDigest=digest;
    }
    if (this.polling) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          if (this.idleCallback === finish) this.idleCallback = undefined;
          resolve();
        };
        this.idleCallback = finish;
        setTimeout(finish, 1800);
      });
    }
    if (this.selected !== targetSid) return;
    if (!this.live || !this.core.boundTo(targetSid)) {
      const ok = await this.ensureSessionBound();
      if (!ok) {
        throw Error(this.conflict ? '远端存在未处理的冲突进程，请先在上方卡片确认清理，草稿已恢复' : '当前会话尚未接回，草稿已恢复');
      }
    }
    if (this.selected !== targetSid) return;
    if (!this.exclusive && this.screen.canControl === true) {
      await this.takeoverQuietPeers();
    }
    if (this.selected !== targetSid) return;
    if (this.queue.length > 0) {
      this.removeOptimisticEcho(echoId);
      this.queue = this.queue.concat([newItem(payload)]);
      await this.saveQueue();
      return;
    }
    const fastIdle = this.exclusive
      && this.screen.phase === 'idle'
      && !this.screen.openMenuField
      && !this.approvals.length
      && !this.question
      && !this.screen.pendingApprovalCount
      && (Date.now() - this.lastControlAt) < 2500;
    const sent = await this.core.send(payload, undefined, fastIdle);
    if (this.selected !== targetSid) return;
    if (!sent) {
      this.removeOptimisticEcho(echoId);
      this.queue = this.queue.concat([newItem(payload)]);
      await this.saveQueue();
      return;
    }
    this.lastControlAt = 0;
    if (!payload.trimStart().startsWith('/')) {
      this.notifySid = targetSid;
      this.wasWorkingForNotify = true;
    }
    setTimeout(() => {
      if (this.selected === targetSid && this.live && !this.polling) {
        void this.refresh();
      }
    }, 180);
  }
  @Builder
  attachmentLink(a:Attachment, displayName?:string) {
    if (a.photo) {
      Row({space:8}) {
        Stack({alignContent: Alignment.Center}) {
          Image(fileIcon(a.name,'file')).width(22).height(22).objectFit(ImageFit.Contain)
          if (this.resolveAttachmentThumb(a)) {
            Image(this.resolveAttachmentThumb(a))
              .width(this.isCompactLandscape() ? 36 : 42)
              .height(this.isCompactLandscape() ? 36 : 42)
              .borderRadius(7)
              .objectFit(ImageFit.Cover)
          }
        }.width(this.isCompactLandscape() ? 36 : 42)
          .height(this.isCompactLandscape() ? 36 : 42)
          .borderRadius(7)
          .backgroundColor($r('sys.color.comp_background_primary'))
          .clip(true)
          .flexShrink(0)
        Text(displayName || '图片')
          .fontSize(this.isCompactLandscape() ? 12.5 : 13.5)
          .fontWeight(FontWeight.Medium)
          .fontColor($r('sys.color.font_primary'))
          .maxLines(1)
          .textOverflow({overflow:TextOverflow.Ellipsis})
      }.constraintSize({maxWidth:'100%'})
        .padding({left:5,right:10,top:5,bottom:5})
        .margin({left:6,top:4})
        .borderRadius(10)
        .backgroundColor($r('sys.color.comp_background_tertiary'))
        .border({width:0.6,color:$r('sys.color.comp_divider')})
        .alignItems(VerticalAlign.Center)
        .onClick(() => this.run(() => this.openAttachment(a)))
    } else {
      Row({space:6}) {
        Image(fileIcon(a.name,'file')).width(this.isCompactLandscape() ? 16 : 18).height(this.isCompactLandscape() ? 16 : 18).flexShrink(0)
        Text(displayName || a.name)
          .fontSize(this.isCompactLandscape() ? 12.5 : 13.5)
          .fontWeight(FontWeight.Medium)
          .fontColor($r('sys.color.font_primary'))
          .maxLines(2)
          .textOverflow({overflow:TextOverflow.Ellipsis})
      }.constraintSize({maxWidth:'100%'})
        .padding({left:8,right:10,top:6,bottom:6})
        .margin({left:6,top:4})
        .borderRadius(10)
        .backgroundColor($r('sys.color.comp_background_tertiary'))
        .border({width:0.6,color:$r('sys.color.comp_divider')})
        .alignItems(VerticalAlign.Center)
        .onClick(() => this.run(() => this.openAttachment(a)))
    }
  }
  @Builder
  small(label: string, fn: () => void) {
    Button(label, {type: ButtonType.Normal})
      .fontSize(this.isCompactLandscape() ? 13 : 14)
      .fontWeight(FontWeight.Medium)
      .fontColor($r('sys.color.font_primary'))
      .backgroundColor($r('sys.color.comp_background_tertiary'))
      .height(this.isCompactLandscape() ? 36 : 40)
      .padding({left: 14, right: 14})
      .borderRadius(10)
      .onClick(fn)
  }
  @Builder
  primary(label: string, fn: () => void) {
    Button(label, {type: ButtonType.Capsule})
      .fontSize(this.isCompactLandscape() ? 14 : 15)
      .fontWeight(FontWeight.Medium)
      .width('100%')
      .height(this.isCompactLandscape() ? 40 : 44)
      .fontColor($r('sys.color.comp_background_primary'))
      .backgroundColor($r('sys.color.font_primary'))
      .onClick(fn)
  }
  @Builder
  backButton(label:string, action:()=>void) {
    Button({type:ButtonType.Circle}) {
      SymbolGlyph($r('sys.symbol.chevron_backward'))
        .fontSize(this.isCompactLandscape() ? 18 : 20)
        .fontColor([$r('sys.color.font_primary')])
    }.width(this.isCompactLandscape() ? 34 : 38).height(this.isCompactLandscape() ? 34 : 38)
      .padding(0).backgroundColor($r('sys.color.comp_background_tertiary'))
      .accessibilityText(label).onClick(action)
  }
  @Builder
  sideButton(showBadge: boolean = false) {
    Button({type:ButtonType.Circle}) {
      Badge({
        count: showBadge ? this.unreadBadgeTotal : 0,
        maxCount: 99,
        position: BadgePosition.RightTop,
        style: {
          color: Color.White,
          fontSize: 10,
          fontWeight: FontWeight.Medium,
          badgeSize: 16,
          badgeColor: $r('sys.color.ohos_id_color_badge_red'),
          borderColor: $r('sys.color.comp_background_primary'),
          borderWidth: 1
        }
      }) {
        Row() { Rect().width(2).height(13).margin({left: 4.5}).fill($r('sys.color.font_primary')) }
          .width(20).height(16).border({width:1.5,color:$r('sys.color.font_primary'),radius:3})
      }
    }.width(this.isCompactLandscape() ? 34 : 38).height(this.isCompactLandscape() ? 34 : 38)
      .padding(0).backgroundColor(Color.Transparent)
      .accessibilityText(this.effWidthVp() >= 600 && this.rail ? '收起侧边栏' : '展开侧边栏').onClick(() => this.toggle())
  }
  private effWidthVp(): number {
    return this.widthVp > 0 ? this.widthVp : this.winWidthVp;
  }
  private effHeightVp(): number {
    return this.heightVp > 0 ? this.heightVp : this.winHeightVp;
  }
  private isCompactLandscape(): boolean {
    const w = this.effWidthVp();
    const h = this.effHeightVp();
    if (h <= 0 || w <= 0) return false;
    return (this.folded && w > h) || (h < 500 && w > h);
  }
  private sidebarPadLeft(): number {
    if (this.effWidthVp() < 600) return Math.max(this.edgeLeft, this.edgeRight) + 14;
    return Math.max(14, this.edgeLeft + 8);
  }
  private sidebarPadRight(): number {
    if (this.effWidthVp() < 600) return Math.max(this.edgeLeft, this.edgeRight) + 14;
    return Math.min(36, Math.max(14, this.edgeLeft > 0 ? this.edgeLeft + 8 : 14));
  }
  private sidebarTotalWidth(): number {
    const padL = this.sidebarPadLeft();
    const padR = this.sidebarPadRight();
    const w = this.effWidthVp();
    const usable = Math.max(0, w - this.edgeLeft - this.edgeRight);
    const minContent = this.isCompactLandscape() ? 210 : 220;
    const targetContent = Math.min(280, Math.max(minContent, Math.round(usable * 0.34)));
    const maxTotal = Math.max(minContent + padL + padR, Math.round(w * 0.46));
    return Math.min(maxTotal, padL + padR + targetContent);
  }
  private bottomBarHeight(): number {
    return this.isCompactLandscape() ? 42 : this.restingComposerHeight;
  }
  private bottomBarGap(): number {
    return this.isCompactLandscape() ? 6 : 8;
  }
  private chatBodySize(): number {
    return this.isCompactLandscape() ? 13 : CHAT_BODY_SIZE;
  }
  private chatLineHeight(): number {
    return this.isCompactLandscape() ? 20 : 24;
  }
  private choiceOptions(q: Question): Option[] {
    return q.options.filter((o: Option) => !o.freeText && !o.isSubmit &&
      !(q.isSubmitTab && q.canCancel && /^(cancel|取消)$/i.test(o.label)));
  }
  private freeTextOptions(q: Question): Option[] {
    return q.options.filter((o: Option) => o.freeText);
  }
  private submitOptions(q: Question): Option[] {
    return q.options.filter((o: Option) => !!o.isSubmit && !o.freeText);
  }
  private useRowChoices(q: Question): boolean {
    const choices = this.choiceOptions(q);
    if (choices.length < 1 || choices.length > 3) return false;
    return !choices.some((o: Option) => !!o.description || (o.label || '').length > 14);
  }
  private bottomStatusText(): string {
    if (this.issue) return this.issue;
    if (this.applyingSetting) return this.applyingSetting;
    if (!this.live && !this.connecting && this.host.name) return '未连接';
    return '';
  }
  @Builder
  footerAction(label:string,icon:Resource,marker:string,action:() => void) {
    Button({type:ButtonType.Normal}) {
      Row({space:this.isCompactLandscape() ? 4 : 6}) {
        SymbolGlyph(icon).id(marker==='workspaceSettings' ? 'settingsSymbol' : marker==='workspaceFiles' ? 'filesSymbol' : 'newSessionSymbol')
          .fontSize(this.isCompactLandscape() ? 16 : 18).fontColor([$r('app.color.workspace_icon')])
        Text(label).fontSize(this.chatBodySize()).fontWeight(FontWeight.Medium).maxLines(1)
      }.alignItems(VerticalAlign.Center).justifyContent(FlexAlign.Center)
    }.id(marker).height(this.bottomBarHeight()).constraintSize({minWidth: this.isCompactLandscape() ? 52 : 58})
      .padding({left:this.isCompactLandscape() ? 6 : 8,right:this.isCompactLandscape() ? 6 : 8})
      .borderRadius(12).backgroundColor(Color.Transparent).accessibilityText(label).onClick(action)
  }
  @Builder
  savedSessionMenu(s:Session) {
    Column() {
      ForEach([this.isSessionConnected(s.id) ? '进入会话' : '恢复会话','关闭会话'],(label:string,index:number) => {
        if (index===1) { Divider().margin({left:12,right:12}).color($r('sys.color.comp_divider')) }
        Button({type:ButtonType.Normal}) {
          Text(label).fontSize(15).fontColor($r('sys.color.font_primary'))
        }.width('100%').height(44).padding(0).backgroundColor(Color.Transparent)
         .onClick(() => {
           this.sidebarTarget=undefined;
           if (index===0) this.openSavedImmediate(s, !this.isSessionConnected(s.id));
           else this.run(() => this.closeSaved(s));
         })
      })
    }.id('savedSessionMenu').width(148).padding({top:4,bottom:4})
  }
  @Builder
  sidebar() {
    Column() {
      Row({space: this.isCompactLandscape() ? 6 : 8}) {
        Image($r('app.media.app_icon')).width(this.isCompactLandscape() ? 20 : 25).height(this.isCompactLandscape() ? 20 : 25)
        Text('Claude Remote').fontWeight(FontWeight.Bold).fontSize(this.isCompactLandscape() ? 15 : 18).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis}).layoutWeight(1)
        if (this.effWidthVp() >= 600) { this.sideButton(false) }
      }.width('100%').height(this.isCompactLandscape() ? 44 : 56).alignItems(VerticalAlign.Center)
      Row() {
        Text('远端工作区').fontSize(this.isCompactLandscape() ? 18 : 23).fontWeight(FontWeight.Bold).layoutWeight(1)
        Button({type:ButtonType.Circle}) {
          SymbolGlyph($r('sys.symbol.plus'))
            .fontSize(this.isCompactLandscape() ? 16 : 18)
            .fontWeight(FontWeight.Medium)
            .fontColor([$r('sys.color.font_primary')])
        }.id('workspaceAddSession')
          .width(this.isCompactLandscape() ? 32 : 36).height(this.isCompactLandscape() ? 32 : 36)
          .padding(0).backgroundColor($r('sys.color.comp_background_tertiary'))
          .accessibilityText('恢复会话').onClick(() => this.run(() => this.sessionPanel('manage')))
      }.width('100%').margin({top:this.isCompactLandscape() ? 2 : 10,bottom:this.isCompactLandscape() ? 6 : 12}).alignItems(VerticalAlign.Center)
      Row({space:this.isCompactLandscape() ? 8 : 10}) {
        SymbolGlyph($r('sys.symbol.externaldrive')).id('hostSymbol').fontSize(this.isCompactLandscape() ? 20 : 24).fontColor([$r('app.color.workspace_icon')])
        Column({space:2}) {
          Text(this.host.name || '配置主机').maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis}).fontSize(this.isCompactLandscape() ? 14 : 16).fontWeight(FontWeight.Medium)
          ConnectionLabel({online:this.live,label:this.hostStatusLabel(),prefix:this.host.user ? this.host.user + ' ·' : '',labelSize:this.isCompactLandscape() ? 11 : 12,marker:'hostOnlineDot'})
        }.layoutWeight(1).alignItems(HorizontalAlign.Start)
        Image($r('app.media.host_chevron')).id('hostChevron').width(this.isCompactLandscape() ? 18 : 22).height(this.isCompactLandscape() ? 18 : 22)
          .objectFit(ImageFit.Contain).flexShrink(0).accessibilityLevel('no')
      }.width('100%').padding({left:this.isCompactLandscape() ? 10 : 13,right:this.isCompactLandscape() ? 10 : 13,top:this.isCompactLandscape() ? 8 : 12,bottom:this.isCompactLandscape() ? 8 : 12})
      .borderRadius(this.isCompactLandscape() ? 14 : 17).backgroundBlurStyle(BlurStyle.Thick)
      .onClick(() => { this.panel = this.devices.length ? 'hosts' : 'form'; this.issue = ''; })
      Row({space:6}) {
        Text('此设备的会话').fontSize(this.isCompactLandscape() ? 12 : 13).fontWeight(FontWeight.Medium)
        Text(String(this.saved.length)).fontSize(this.isCompactLandscape() ? 12 : 13).fontColor($r('sys.color.font_secondary'))
      }.width('100%').margin({top:this.isCompactLandscape() ? 10 : 16,bottom:this.isCompactLandscape() ? 4 : 5}).alignItems(VerticalAlign.Center)
      List({space:this.isCompactLandscape() ? 4 : 4}) {
        ForEach(this.saved,(s: Session) => {
          ListItem() {
            Column({space:this.isCompactLandscape() ? 3 : 4}) {
              Row({space:4}) {
                Text(s.summary || s.id).layoutWeight(1).maxLines(this.isCompactLandscape() ? 1 : 2).textOverflow({overflow:TextOverflow.Ellipsis})
                  .fontSize(this.isCompactLandscape() ? 14 : 16).fontWeight(FontWeight.Medium)
                if (this.sessionUnreadCount(s.id) > 0) {
                  Text(this.formatBadgeCount(this.sessionUnreadCount(s.id)))
                    .id('sessionUnreadBadge-' + s.id)
                    .fontSize(10)
                    .fontWeight(FontWeight.Medium)
                    .fontColor(Color.White)
                    .textAlign(TextAlign.Center)
                    .height(16)
                    .constraintSize({ minWidth: 16 })
                    .padding({ left: 4.5, right: 4.5 })
                    .borderRadius(8)
                    .backgroundColor($r('sys.color.ohos_id_color_badge_red'))
                    .border({ width: 1, color: $r('app.color.workspace_surface') })
                }
                if (this.isSessionConnected(s.id)) {
                  ConnectionLabel({online:true,label:'已连接',labelSize:this.isCompactLandscape() ? 10 : 11,marker:'sessionOnlineDot'})
                } else if (this.connectingSid === s.id) {
                  Text('连接中…').fontSize(this.isCompactLandscape() ? 10 : 11).fontColor($r('sys.color.font_secondary'))
                } else if (this.isTakenOver(s.id)) {
                  Text('其他设备接管').fontSize(this.isCompactLandscape() ? 10 : 11).fontColor(ACCENT_ORANGE)
                }
                Button({type:ButtonType.Circle}) {
                  if (this.connectingSid === s.id) {
                    LoadingProgress().width(14).height(14).color($r('app.color.conversation_link'))
                  } else {
                    SymbolGlyph(this.isSessionConnected(s.id) ? $r('sys.symbol.arrow_clockwise') : $r('sys.symbol.link'))
                      .fontSize(this.isCompactLandscape() ? 13 : 14)
                      .fontColor([this.isSessionConnected(s.id) ? $r('sys.color.font_secondary') : $r('app.color.conversation_link')])
                  }
                }.width(this.isCompactLandscape() ? 28 : 30).height(this.isCompactLandscape() ? 28 : 30).padding(0)
                  .backgroundColor(Color.Transparent)
                  .accessibilityText(this.isSessionConnected(s.id) ? '刷新会话' : '重新连接')
                  .onClick(() => {
                    if (this.isSessionConnected(s.id)) {
                      void this.manualRefreshConversation(s);
                    } else {
                      this.openSavedImmediate(s, true);
                    }
                  })
                Button({type:ButtonType.Circle}) {
                  Row({space:2.5}) {
                    Circle().width(3).height(3).fill($r('sys.color.font_secondary'))
                    Circle().width(3).height(3).fill($r('sys.color.font_secondary'))
                    Circle().width(3).height(3).fill($r('sys.color.font_secondary'))
                  }
                }.width(this.isCompactLandscape() ? 28 : 34).height(this.isCompactLandscape() ? 28 : 34).padding(0)
                  .backgroundColor(Color.Transparent)
                  .id(this.isSessionConnected(s.id) && this.selected===s.id ? 'activeSidebarActions' : ('sidebarActions-' + s.id))
                  .accessibilityText('会话操作')
                  .bindMenu([
                    { value: this.isSessionConnected(s.id) ? '进入会话' : '恢复会话', action: () => { this.openSavedImmediate(s, !this.isSessionConnected(s.id)); } },
                    { value: '关闭会话', action: () => { this.run(() => this.closeSaved(s)); } }
                  ])
              }.width('100%').alignItems(VerticalAlign.Center)
              if (s.conversationExcerpt) {
                Text(s.conversationExcerpt).maxLines(this.isCompactLandscape() ? 1 : 2).textOverflow({overflow:TextOverflow.Ellipsis})
                  .fontSize(this.isCompactLandscape() ? 12 : 13).fontColor($r('sys.color.font_secondary'))
              }
              Text(s.cwd || WORKSPACE).fontSize(this.isCompactLandscape() ? 10 : 11).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis}).fontColor($r('sys.color.font_secondary'))
            }.width('100%').alignItems(HorizontalAlign.Start).padding(this.isCompactLandscape() ? 8 : 10).borderRadius(12)
            .backgroundColor(this.selected === s.id ? $r('sys.color.comp_background_tertiary') : Color.Transparent)
            .id('savedRow-'+s.id).onClick(() => { this.openSavedImmediate(s); })
          }
        },(s: Session) => s.id + ':' + (this.isSessionConnected(s.id) ? '1' : '0') + ':' + (this.connectingSid === s.id ? '1' : '0') + ':' + (this.isTakenOver(s.id) ? '1' : '0') + ':' + (this.selected === s.id ? '1' : '0') + ':' + String(this.sessionUnreadCount(s.id)) + ':' + (s.summary || ''))
        if (!this.saved.length) { ListItem() {
          Text('还没有会话').width('100%').textAlign(TextAlign.Center).fontSize(this.isCompactLandscape() ? 13 : 14).fontColor($r('sys.color.font_secondary')).padding(this.isCompactLandscape() ? 14 : 20)
        } }
      }.layoutWeight(1).width('100%').padding({right:8}).scrollBar(BarState.On).scrollBarWidth(4).edgeEffect(EdgeEffect.Spring)
      Row() {
        this.footerAction('新建会话',$r('sys.symbol.square_and_pencil'),'workspaceNewSession',() => this.run(() => this.sessionPanel('create')))
        Blank()
        this.footerAction('文件',$r('sys.symbol.folder'),'workspaceFiles',() => { this.triggerWorkspaceFiles(); })
        Blank()
        this.footerAction('设置',$r('sys.symbol.gearshape'),'workspaceSettings',() => { this.refreshSettingsStats(); this.panel='settings'; this.issue=''; })
      }.width('100%').height(this.bottomBarHeight()).alignItems(VerticalAlign.Center)
    }.alignItems(HorizontalAlign.Start).height('100%')
     .padding({
       left: this.sidebarPadLeft(),
       right: this.sidebarPadRight(),
       top: this.edgeTop,
       bottom: this.bottomBarGap() + this.edgeBottom
     })
     .width(this.effWidthVp() >= 600 ? this.sidebarTotalWidth() : '100%')
     .backgroundColor($r('app.color.workspace_surface'))
  }
  @Builder
  conflictCard(c: SessionConflict) {
    Column() {
      Column({space:8}) {
        Row({space:8}) {
          Text(c.busyExternal ? '其他终端执行中' : c.kind === 'conflict' ? '多进程冲突' : c.kind === 'unmapped' ? '未映射残留进程' : '会话状态待核验')
            .fontSize(12).fontWeight(FontWeight.Medium).fontColor($r('app.color.syntax_number'))
            .padding({left:8,right:8,top:3,bottom:3}).borderRadius(6)
            .backgroundColor($r('sys.color.comp_background_primary'))
          Text(c.busyExternal ? '实时同步中，完成后自动接回' : '草稿已安全保留')
            .fontSize(12).fontColor($r('sys.color.font_secondary')).layoutWeight(1)
        }.width('100%')
        Text(c.busyExternal
          ? '其他终端正在执行该会话，上方内容会持续实时同步；任务结束后本机将自动接回操作权。'
          : c.reason)
          .fontSize(13).lineHeight(19).fontColor($r('sys.color.font_primary')).width('100%')
        if (c.instances.length > 0) {
          Column({space:3}) {
            ForEach(c.instances, (inst: ProcessInstance) => {
              Text(this.describeConflictInstance(inst))
                .fontSize(12).fontFamily('monospace').fontColor($r('sys.color.font_secondary')).width('100%')
            }, (inst: ProcessInstance) => String(inst.pid) + ':' + (inst.start || '') + ':' + (inst.status || ''))
          }.width('100%')
        }
        if (this.confirmConflictAction && c.terminatePids.length > 0) {
          Text('确认' + (c.planReason || '清理冲突进程') + '（将向 PID ' + c.terminatePids.join(', ') + ' 发送优雅退出信号 SIGTERM）？')
            .fontSize(12).lineHeight(18).fontColor($r('app.color.syntax_number')).width('100%')
          Row({space:8}) {
            Button('确认清理并接回').fontSize(14).height(38).layoutWeight(1)
              .fontColor($r('sys.color.comp_background_primary')).backgroundColor($r('app.color.syntax_number'))
              .enabled(!this.busy).onClick(() => this.run(() => this.resolveCurrentConflict()))
            this.small('取消', () => { this.confirmConflictAction = false; })
          }.width('100%')
        } else {
          Row({space:8}) {
            Button('重新检测并接回').fontSize(14).height(38).layoutWeight(1)
              .fontColor($r('sys.color.comp_background_primary')).backgroundColor($r('sys.color.font_primary'))
              .enabled(!this.busy).onClick(() => this.run(() => this.attach(c.session, false, true)))
            if ((c.kind === 'conflict' || c.kind === 'unmapped') && c.terminatePids.length > 0) {
              this.small(c.kind === 'conflict' ? '清理冲突并接回' : '结束残留并接管', () => { this.confirmConflictAction = true; })
            }
          }.width('100%')
        }
      }.id('sessionConflictCard').width('100%').padding(12).borderRadius(14)
        .backgroundColor($r('sys.color.comp_background_tertiary'))
    }.width('100%').padding({left:8+(this.rail && this.effWidthVp()>=600 ? 0 : this.edgeLeft),right:8+this.edgeRight,top:4,bottom:4})
  }
  private hasChoiceDescriptions(q: Question): boolean {
    return this.choiceOptions(q).some((o: Option) => !!(o.description && o.description.trim().length > 0));
  }
  private activeTabIndex(q: Question): number {
    if (q.activeTabIndex !== undefined && q.activeTabIndex >= 0) return q.activeTabIndex;
    if (!q.tabs || !q.tabs.length) return -1;
    return q.tabs.findIndex((t: Tab) => t.active);
  }
  private isLastPromptPage(q: Question): boolean {
    if (!q.tabs || q.tabs.length <= 1) return true;
    if (q.isSubmitTab) return true;
    const idx = this.activeTabIndex(q);
    return idx >= 0 && idx >= q.tabs.length - 1;
  }
  private submitQuestionPrimary(q: Question): void {
    const freeOpts = this.freeTextOptions(q);
    if (this.answerDraft.trim().length > 0 && freeOpts.length > 0) {
      void this.run(() => this.respond({ type: 'text', index: freeOpts[0].index, text: this.answerDraft }));
      return;
    }
    const subOpts = this.submitOptions(q);
    if (subOpts.length > 0) {
      void this.run(() => this.respond({ type: 'submit', index: subOpts[0].index }));
      return;
    }
    if (q.multiSelect || q.isSubmitTab) {
      void this.run(() => this.respond({ type: 'submit' }));
      return;
    }
    if (!this.isLastPromptPage(q)) {
      void this.run(() => this.respond({ type: 'nextTab' }));
      return;
    }
    void this.run(() => this.respond({ type: 'select', index: Math.max(0, q.selectedIndex) }));
  }
  @Builder
  fallbackPromptCard() {
    Column({space:10}) {
      Row({space:8}) {
        Text('待处理')
          .fontSize(11).fontWeight(FontWeight.Medium).fontColor(ACCENT_BRAND)
          .padding({left:8,right:8,top:3,bottom:3}).borderRadius(999)
          .backgroundColor($r('sys.color.comp_background_primary'))
        Text('远端终端正在等待选择或确认')
          .fontSize(13).fontWeight(FontWeight.Medium).fontColor($r('sys.color.font_primary')).layoutWeight(1)
      }.width('100%').alignItems(VerticalAlign.Center)
      if (this.unparsedPromptLines.length > 0) {
        Text(this.unparsedPromptLines.join('\n'))
          .fontSize(12).lineHeight(18).fontFamily('monospace')
          .fontColor($r('sys.color.font_secondary'))
          .width('100%').padding(8).borderRadius(8)
          .backgroundColor($r('sys.color.comp_background_primary'))
          .maxLines(8).textOverflow({overflow: TextOverflow.Ellipsis})
      }
      Row({space:10}) {
        Button('跳过', {type: ButtonType.Normal})
          .layoutWeight(1).height(38).fontSize(14).fontWeight(FontWeight.Medium)
          .fontColor($r('sys.color.font_primary')).backgroundColor($r('sys.color.comp_background_primary')).borderRadius(10)
          .onClick(() => this.run(() => this.sendFallbackPromptKey('\x1b')))
        Button('刷新', {type: ButtonType.Normal})
          .layoutWeight(1).height(38).fontSize(14).fontWeight(FontWeight.Medium)
          .fontColor($r('sys.color.font_primary')).backgroundColor($r('sys.color.comp_background_primary')).borderRadius(10)
          .onClick(() => this.run(() => this.refresh()))
        Button('确认', {type: ButtonType.Normal})
          .layoutWeight(1).height(38).fontSize(14).fontWeight(FontWeight.Medium)
          .fontColor('#FFFFFF').backgroundColor(ACCENT_BRAND).borderRadius(10)
          .onClick(() => this.run(() => this.sendFallbackPromptKey('\r')))
      }.width('100%')
    }.id('fallbackPromptCard').width('100%').alignItems(HorizontalAlign.Start).padding(12)
      .borderRadius(14).backgroundColor($r('sys.color.comp_background_tertiary'))
      .enabled((this.exclusive || this.screen.canControl === true) && !this.busy)
  }
  @Builder
  questionCard(q: Question) {
    Column({space:10}) {
      Row({space:8}) {
        Text(q.badge || '交互确认')
          .fontSize(11).fontWeight(FontWeight.Medium).fontColor(ACCENT_BRAND)
          .padding({left:8,right:8,top:3,bottom:3}).borderRadius(999)
          .backgroundColor($r('sys.color.comp_background_primary'))
        if (q.multiSelect) {
          Text('可多选').fontSize(11).fontColor($r('sys.color.font_secondary'))
        }
        if (q.tabs && q.tabs.length > 1) {
          Blank()
          Row({space:4}) {
            Button({type: ButtonType.Circle}) {
              SymbolGlyph($r('sys.symbol.chevron_left'))
                .fontSize(13).fontWeight(FontWeight.Medium)
                .fontColor([this.activeTabIndex(q) > 0 ? $r('sys.color.font_primary') : $r('sys.color.font_tertiary')])
            }.id('promptPrevTab').width(28).height(28).padding(0)
              .backgroundColor($r('sys.color.comp_background_primary'))
              .enabled(this.activeTabIndex(q) > 0)
              .accessibilityText('上一题')
              .onClick(() => this.run(() => this.respond({type:'prevTab'})))
            Text(String(Math.max(1, this.activeTabIndex(q) + 1)) + ' / ' + String(q.tabs.length))
              .fontSize(11.5).fontColor($r('sys.color.font_secondary')).padding({left:2,right:2})
            Button({type: ButtonType.Circle}) {
              SymbolGlyph($r('sys.symbol.chevron_right'))
                .fontSize(13).fontWeight(FontWeight.Medium)
                .fontColor([this.activeTabIndex(q) < q.tabs.length - 1 ? $r('sys.color.font_primary') : $r('sys.color.font_tertiary')])
            }.id('promptNextTab').width(28).height(28).padding(0)
              .backgroundColor($r('sys.color.comp_background_primary'))
              .enabled(this.activeTabIndex(q) < q.tabs.length - 1)
              .accessibilityText('下一题')
              .onClick(() => this.run(() => this.respond({type:'nextTab'})))
          }.alignItems(VerticalAlign.Center)
        }
      }.width('100%').alignItems(VerticalAlign.Center)
      if (q.tabs && q.tabs.length > 1) {
        Scroll() {
          Row({space:6}) {
            ForEach(q.tabs, (tab: Tab, idx: number) => {
              Row({space:4}) {
                if (tab.done) {
                  SymbolGlyph($r('sys.symbol.checkmark'))
                    .fontSize(11)
                    .fontColor([tab.active ? '#FFFFFF' : ACCENT_BRAND])
                }
                Text(tab.label)
                  .fontSize(this.isCompactLandscape() ? 11 : 12)
                  .fontWeight(tab.active ? FontWeight.Medium : FontWeight.Normal)
                  .fontColor(tab.active ? '#FFFFFF' : $r('sys.color.font_secondary'))
              }.padding({left:10,right:10,top:5,bottom:5})
                .borderRadius(999)
                .backgroundColor(tab.active ? ACCENT_BRAND : $r('sys.color.comp_background_primary'))
                .alignItems(VerticalAlign.Center)
                .onClick(() => {
                  if (!tab.active) {
                    void this.run(() => this.respond({ type: 'gotoTab', index: idx }));
                  }
                })
            }, (tab: Tab, idx: number) => q.signature + ':tab:' + idx + ':' + tab.label + ':' + String(tab.done) + ':' + String(tab.active))
          }
        }.scrollable(ScrollDirection.Horizontal).scrollBar(BarState.Off).width('100%')
      }
      Text(formatCleanPromptDisplay(q).title)
        .fontSize(this.isCompactLandscape() ? 14 : 16)
        .lineHeight(this.isCompactLandscape() ? 20 : 23)
        .fontWeight(FontWeight.Bold)
        .fontColor($r('sys.color.font_primary'))
        .width('100%')
      if (formatCleanPromptDisplay(q).summaryLines.length > 0) {
        Text(formatCleanPromptDisplay(q).summaryLines.join('\n'))
          .fontSize(this.isCompactLandscape() ? 12.5 : 13.5)
          .lineHeight(this.isCompactLandscape() ? 18 : 20)
          .fontColor($r('sys.color.font_secondary'))
          .width('100%')
      }
      if (formatCleanPromptDisplay(q).detailLines.length > 0) {
        Column({space:6}) {
          Row({space:4}) {
            Text(this.promptDetailOpen ? '收起命令 / 代码详情' : '查看命令 / 代码详情')
              .fontSize(12).fontColor($r('sys.color.font_secondary'))
            SymbolGlyph(this.promptDetailOpen ? $r('sys.symbol.chevron_up') : $r('sys.symbol.chevron_down'))
              .fontSize(11).fontColor([$r('sys.color.font_secondary')])
          }.padding({top:2,bottom:2}).alignItems(VerticalAlign.Center)
            .onClick(() => { this.promptDetailOpen = !this.promptDetailOpen; })
          if (this.promptDetailOpen) {
            Scroll() {
              Text(formatCleanPromptDisplay(q).detailLines.join('\n'))
                .fontSize(11.5).lineHeight(17).fontFamily('monospace')
                .fontColor($r('sys.color.font_secondary')).copyOption(CopyOptions.InApp).width('100%')
            }.width('100%').constraintSize({maxHeight:150}).scrollBar(BarState.Auto)
              .padding(8).borderRadius(8).backgroundColor($r('sys.color.comp_background_primary'))
          }
        }.width('100%').alignItems(HorizontalAlign.Start)
      }
      if (this.choiceOptions(q).length > 0) {
        if (extractYesNoPair(q, this.choiceOptions(q))) {
          Row({space:10}) {
            if (q.canCancel) {
              Button('取消', {type: ButtonType.Normal})
                .layoutWeight(1)
                .height(this.isCompactLandscape() ? 36 : 40)
                .fontSize(this.isCompactLandscape() ? 13 : 14)
                .fontWeight(FontWeight.Medium)
                .fontColor($r('sys.color.font_primary'))
                .backgroundColor($r('sys.color.comp_background_primary'))
                .borderRadius(10)
                .onClick(() => this.run(() => this.respond({type:'cancel'})))
            }
            Button(extractYesNoPair(q, this.choiceOptions(q))!.noLabel, {type: ButtonType.Normal})
              .layoutWeight(1)
              .height(this.isCompactLandscape() ? 36 : 40)
              .fontSize(this.isCompactLandscape() ? 13 : 14)
              .fontWeight(FontWeight.Medium)
              .fontColor($r('sys.color.font_primary'))
              .backgroundColor($r('sys.color.comp_background_primary'))
              .borderRadius(10)
              .onClick(() => this.run(() => this.respond({type:'select', index: extractYesNoPair(q, this.choiceOptions(q))!.noOpt.index})))
            Button(extractYesNoPair(q, this.choiceOptions(q))!.yesLabel, {type: ButtonType.Normal})
              .layoutWeight(1)
              .height(this.isCompactLandscape() ? 36 : 40)
              .fontSize(this.isCompactLandscape() ? 13 : 14)
              .fontWeight(FontWeight.Medium)
              .fontColor('#FFFFFF')
              .backgroundColor(ACCENT_BRAND)
              .borderRadius(10)
              .onClick(() => this.run(() => this.respond({type:'select', index: extractYesNoPair(q, this.choiceOptions(q))!.yesOpt.index})))
          }.width('100%').padding({left:6, right:6, top:2})
        } else {
          // Multi-option / multi-question radio & checkbox circular dot cards.
          Column({space:8}) {
            ForEach(this.choiceOptions(q), (o: Option, idx: number) => {
              Row({space:10}) {
                Stack({alignContent: Alignment.Center}) {
                  if (q.multiSelect ? !!o.checked : (o.selected || isRecommendedChoice(o, this.choiceOptions(q), idx, q.multiSelect))) {
                    Circle().width(20).height(20).fill(ACCENT_BRAND)
                    if (q.multiSelect) {
                      SymbolGlyph($r('sys.symbol.checkmark')).fontSize(11).fontWeight(FontWeight.Bold).fontColor(['#FFFFFF'])
                    } else {
                      Circle().width(7).height(7).fill('#FFFFFF')
                    }
                  } else {
                    Circle().width(20).height(20).fill(Color.Transparent)
                      .stroke($r('sys.color.comp_divider')).strokeWidth(1.6)
                  }
                }.width(22).height(22).flexShrink(0)
                Column({space:3}) {
                  Row({space:6}) {
                    Text(o.label)
                      .fontSize(this.isCompactLandscape() ? 13 : 14)
                      .fontWeight((o.selected || o.checked || isRecommendedChoice(o, this.choiceOptions(q), idx, q.multiSelect)) ? FontWeight.Medium : FontWeight.Normal)
                      .fontColor($r('sys.color.font_primary'))
                      .layoutWeight(1)
                      .maxLines(2).textOverflow({overflow: TextOverflow.Ellipsis})
                    if (!q.multiSelect && isRecommendedChoice(o, this.choiceOptions(q), idx, q.multiSelect) && !/推荐|recommended/i.test(o.label || '')) {
                      Text('推荐')
                        .fontSize(10).fontWeight(FontWeight.Medium).fontColor(ACCENT_BRAND)
                        .padding({left:6,right:6,top:2,bottom:2}).borderRadius(999)
                        .backgroundColor('#1FC97552').flexShrink(0)
                    }
                  }.width('100%').alignItems(VerticalAlign.Center)
                  if (o.description) {
                    Text(o.description)
                      .fontSize(this.isCompactLandscape() ? 11.5 : 12.5)
                      .lineHeight(this.isCompactLandscape() ? 16 : 18)
                      .fontColor($r('sys.color.font_secondary'))
                      .width('100%')
                      .maxLines(4).textOverflow({overflow: TextOverflow.Ellipsis})
                  }
                }.layoutWeight(1).alignItems(HorizontalAlign.Start)
              }.width('100%').alignItems(VerticalAlign.Top)
                .padding({left:12, right:12, top:10, bottom:10})
                .borderRadius(12)
                .backgroundColor($r('sys.color.comp_background_primary'))
                .border({
                  width: (q.multiSelect ? !!o.checked : o.selected) ? 1.2 : 0.6,
                  color: (q.multiSelect ? !!o.checked : o.selected) ? ACCENT_BRAND : $r('sys.color.comp_divider')
                })
                .onClick(() => this.run(() => this.respond({type: q.multiSelect ? 'toggle' : 'select', index: o.index})))
            }, (o: Option) => q.signature + ':dot:' + o.index + ':' + String(o.checked) + ':' + String(o.selected))
          }.width('100%')
        }
      }
      // Type something 单独一行（全宽输入框，支持软键盘回车直接提交，也可由底部下一步/提交按钮提交）
      ForEach(this.freeTextOptions(q), (o: Option) => {
        Row() {
          TextInput({text: this.answerDraft, placeholder: o.label || 'Type something...'})
            .id('promptFreeTextInput')
            .width('100%')
            .height(this.isCompactLandscape() ? 36 : 40)
            .fontSize(14)
            .backgroundColor($r('sys.color.comp_background_primary'))
            .borderRadius(10)
            .enterKeyType(EnterKeyType.Send)
            .onChange((value: string) => { this.answerDraft = value; })
            .onSubmit(() => {
              if (this.answerDraft.trim().length > 0) {
                void this.run(() => this.respond({type:'text', index:o.index, text:this.answerDraft}));
              }
            })
        }.width('100%')
      }, (o: Option) => q.signature + ':free:' + o.index)
      // 跳过 + 下一步（最后一页为“提交”）两个按钮单独一行，且等宽
      if (!extractYesNoPair(q, this.choiceOptions(q))) {
        Row({space:10}) {
          Button(this.isLastPromptPage(q) ? '取消' : '跳过', {type: ButtonType.Normal})
            .id('promptSkipButton')
            .layoutWeight(1)
            .height(this.isCompactLandscape() ? 36 : 40)
            .fontSize(14).fontWeight(FontWeight.Medium)
            .fontColor($r('sys.color.font_primary'))
            .backgroundColor($r('sys.color.comp_background_primary'))
            .borderRadius(10)
            .onClick(() => this.run(() => this.respond({type: this.isLastPromptPage(q) ? 'cancel' : 'skip'})))
          Button(q.isSubmitTab && !q.multiSelect ? '提交答案' : this.isLastPromptPage(q) ? '提交' : '下一步', {type: ButtonType.Normal})
            .id('promptPrimaryButton')
            .layoutWeight(1)
            .height(this.isCompactLandscape() ? 36 : 40)
            .fontSize(14).fontWeight(FontWeight.Medium)
            .fontColor('#FFFFFF')
            .backgroundColor(ACCENT_BRAND)
            .borderRadius(10)
            .onClick(() => { this.submitQuestionPrimary(q); })
        }.width('100%')
      }
    }.id('questionPromptCard').width('100%').alignItems(HorizontalAlign.Start).padding(12)
      .borderRadius(14).backgroundColor($r('sys.color.comp_background_tertiary'))
      .enabled((this.exclusive || this.screen.canControl === true) && !this.busy)
  }
  @Builder
  chat() {
    Column() {
      Row({space:8}) {
        if (this.effWidthVp() < 600 || !this.rail) { this.sideButton(true) }
        Column({space:2}) {
          Text(this.titleText || 'Claude Remote').fontSize(this.isCompactLandscape() ? 15 : 17).fontWeight(FontWeight.Bold).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
          ConnectionLabel({online:this.live && (!this.selected || this.isSessionConnected(this.selected)),label:this.headerStatusLabel(),prefix:this.host.name ? this.host.name + ' ·' : '',labelSize:this.isCompactLandscape() ? 11 : 12,marker:'headerOnlineDot'})
            .onClick(() => {
              if (this.selected && !this.isSessionConnected(this.selected) && this.connectingSid !== this.selected) {
                const cur = this.saved.find((item: Session) => item.id === this.selected);
                if (cur) {
                  this.openSavedImmediate(cur, true);
                  return;
                }
              }
              if (!this.live && !this.connecting && this.host.pin && this.deviceKey.id) {
                this.manualDisconnect = false;
                this.reconnectAttempt = 0;
                this.clearReconnectTimer();
                void this.ensureAliveAfterResume(true, 'manual-tap');
              }
            })
        }.alignItems(HorizontalAlign.Start).justifyContent(FlexAlign.Center).layoutWeight(1).height('100%')
          .gesture(
            TapGesture({ count: 2 }).onAction(() => {
              this.scrollToEarliestLoaded();
            })
          )
        if (this.selected) {
          Button({type:ButtonType.Circle}) {
            if (this.manualRefreshing) {
              LoadingProgress().width(16).height(16)
            } else {
              SymbolGlyph($r('sys.symbol.arrow_clockwise'))
                .fontSize(this.isCompactLandscape() ? 16 : 18)
                .fontColor([$r('sys.color.font_primary')])
            }
          }.id('refreshConversationBtn').width(this.isCompactLandscape() ? 32 : 36).height(this.isCompactLandscape() ? 32 : 36)
            .padding(0).backgroundColor(Color.Transparent).accessibilityText('刷新会话记录')
            .enabled(!this.manualRefreshing && !this.busy)
            .onClick(() => { void this.manualRefreshConversation(); })
          Button({type:ButtonType.Circle}) {
            Row({space:3}) {
              Circle().width(3.5).height(3.5).fill($r('sys.color.font_primary'))
              Circle().width(3.5).height(3.5).fill($r('sys.color.font_primary'))
              Circle().width(3.5).height(3.5).fill($r('sys.color.font_primary'))
            }
          }.id('activeSessionMenu').width(this.isCompactLandscape() ? 34 : 38).height(this.isCompactLandscape() ? 34 : 38)
            .padding(0).backgroundColor(Color.Transparent).accessibilityText('会话操作')
            .bindMenu([
              {value:'刷新最新记录',action:() => { void this.manualRefreshConversation(); }},
              {value:'关闭会话',action:() => {
                const session=this.saved.find((s:Session) => s.id===this.selected);
                if (session) this.run(() => this.closeSaved(session));
              }}
            ])
        }
      }.id('conversationHeader').alignItems(VerticalAlign.Center)
        .padding({left:12+(this.rail && this.effWidthVp()>=600 ? 0 : this.edgeLeft),right:12+this.edgeRight,top:this.edgeTop})
        .height((this.isCompactLandscape() ? 44 : 56)+this.edgeTop).width('100%').backgroundBlurStyle(BlurStyle.Thin)
      if (this.selected) {
        Stack({alignContent:Alignment.BottomEnd}) {
        Refresh({refreshing:$$this.loadingEarlier}) {
        List({space:0,initialIndex:Math.max(0, this.totalChatItems() - 1),scroller:this.scroller}) {
          if (this.hasEarlier()) { ListItem() {
            Column({space:4}) {
              Row({space:6}) {
                if (this.loadingEarlier) {
                  LoadingProgress().width(16).height(16)
                  Text('正在加载历史消息…').height(40).fontSize(14).fontColor($r('sys.color.font_secondary'))
                } else {
                  this.small(this.earlierError ? '重试加载更早的消息' : '加载更早的消息', () => { this.loadEarlier(false); })
                }
              }.width('100%').justifyContent(FlexAlign.Center)
              if (this.earlierError && !this.loadingEarlier) {
                Text(this.earlierError).fontSize(12).fontColor($r('app.color.syntax_number')).textAlign(TextAlign.Center).width('100%')
              }
            }.width('100%').margin({top:4,bottom:8})
          } }
          ForEach(this.messages, (m: Message) => {
            ListItem() {
              Column({space:4}) {
                if (m.kind==='command-divider') {
                  CommandDivider({label:m.text,detail:m.detail || '',failed:m.isError===true})
                } else if (m.kind === 'process') {
                  Row({space:6}) {
                    Text(m.text).fontSize(this.isCompactLandscape() ? 12 : 13).fontColor($r('sys.color.font_secondary'))
                      .maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis}).flexShrink(1)
                    SymbolGlyph(m.expanded ? $r('sys.symbol.chevron_down') : $r('sys.symbol.chevron_right'))
                      .fontSize(this.isCompactLandscape() ? 11 : 12).fontColor([$r('sys.color.font_secondary')])
                  }.padding({left:10,right:10,top:this.isCompactLandscape() ? 5 : 7,bottom:this.isCompactLandscape() ? 5 : 7}).borderRadius(10)
                    .backgroundColor($r('sys.color.comp_background_tertiary'))
                    .constraintSize({minHeight:this.isCompactLandscape() ? 32 : 36,maxWidth:'100%'}).accessibilityGroup(true)
                    .accessibilityText(m.text + (m.expanded ? '，点击收起工作明细' : '，点击展开工作明细'))
                    .onClick(() => { if (m.turnId) this.overrides[m.turnId] = !m.expanded; this.updateRows(); })
                } else if (m.kind === 'monitor') {
                  Column({space:4}) {
                    Text(m.description || '后台监控').fontSize(12).fontWeight(FontWeight.Medium)
                    Text(m.text).fontSize(13).copyOption(CopyOptions.InApp)
                  }.width('100%').alignItems(HorizontalAlign.Start).padding(10).borderRadius(10)
                    .backgroundColor($r('sys.color.comp_background_tertiary'))
                } else if (m.kind === 'thinking' || m.kind === 'start' || m.kind === 'result') {
                  WorkStepCard({ item: m, compact: this.isCompactLandscape(), wide: this.effWidthVp() >= 600 })
                } else if (m.kind === 'assistant' && m.inProcess) {
                  Column({ space: 4 }) {
                    if (m.text) {
                      ChatMarkdown({
                        source:m.text,
                        cwd:m.cwd || this.core.root,
                        root:this.core.projectRoot,
                        bodySize:Math.max(12, this.chatBodySize() - 2),
                        linkVersion:this.fileExistsVersion,
                        imageVersion:this.sentThumbVersion,
                        canLink:(href:string):boolean => this.isMessageHrefExisting(href,m),
                        openLink:(href:string) => this.run(() => this.openMessageLink(href,m)),
                        resolveImage:(href:string):string => this.resolveMarkdownImage(href, m.cwd || this.core.root, this.core.projectRoot)
                      })
                    }
                  }.width('100%').alignItems(HorizontalAlign.Start)
                    .padding({ left: 10, right: 6, top: 3, bottom: 3 })
                    .border({ width: { left: 2 }, color: $r('sys.color.comp_divider') })
                } else {
                if (m.kind !== 'user' && !m.suppressAuthor) {
                  Row({space:5}) { Image($r('app.media.claude_mark')).width(this.isCompactLandscape() ? 15 : 18).height(this.isCompactLandscape() ? 15 : 18); Text(m.kind === 'assistant' ? 'Claude' : m.name || m.kind).fontSize(this.isCompactLandscape() ? 11 : 12) }
                }
                if (m.kind==='assistant' && m.text) {
                  ChatMarkdown({
                    source:m.text,
                    cwd:m.cwd || this.core.root,
                    root:this.core.projectRoot,
                    bodySize:this.chatBodySize(),
                    linkVersion:this.fileExistsVersion,
                    imageVersion:this.sentThumbVersion,
                    canLink:(href:string):boolean => this.isMessageHrefExisting(href,m),
                    openLink:(href:string) => this.run(() => this.openMessageLink(href,m)),
                    resolveImage:(href:string):string => this.resolveMarkdownImage(href, m.cwd || this.core.root, this.core.projectRoot)
                  })
                } else if (this.bodyOf(m).body) {
                  Text(this.bodyOf(m).body).copyOption(CopyOptions.InApp).fontSize(this.chatBodySize()).lineHeight(this.chatLineHeight()).padding(m.kind === 'user' ? (this.isCompactLandscape() ? 9 : 12) : 0)
                    .borderRadius(this.isCompactLandscape() ? 12 : 15).backgroundColor(m.kind === 'user' ? $r('sys.color.comp_background_tertiary') : Color.Transparent)
                }
                if (this.bodyOf(m).files.length) {
                  Flex({wrap:FlexWrap.Wrap,justifyContent:FlexAlign.End}) {
                    ForEach(this.bodyOf(m).files,(a:Attachment,i:number) => {
                      this.attachmentLink(a, attachmentDisplayName(this.bodyOf(m).files, i))
                    },(a:Attachment,i:number) => a.path + ':' + i + ':' + String(this.sentThumbVersion))
                  }.width('100%')
                }
                if (m.kind === 'assistant') {
                  ForEach(this.attachmentRefs(m),(ref:FileRef) => {
                    Row({space:6}) {
                      Image(fileIcon(ref.path,'file')).width(this.isCompactLandscape() ? 15 : 17).height(this.isCompactLandscape() ? 15 : 17)
                      Text(fileLabel(ref.path) + (ref.line ? ':' + ref.line : '')).fontSize(this.isCompactLandscape() ? 12 : 14).maxLines(2)
                    }.padding(this.isCompactLandscape() ? 6 : 7).borderRadius(9).backgroundColor($r('sys.color.comp_background_tertiary'))
                     .onClick(() => this.run(() => this.locate(ref)))
                  },(ref:FileRef) => (ref.root || '') + '/' + ref.path + ':' + (ref.line || 0))
                }
                }
                if (m.turnStats || (m.kind === 'assistant' && !m.inProcess && !m.liveProse && m.text.trim().length > 0)) {
                  Column({space:0}) {
                    Divider().color($r('sys.color.comp_divider')).strokeWidth(0.5).margin({top:10,bottom:6})
                    Row({space:8}) {
                      if (m.kind === 'assistant' && m.text.trim().length > 0) {
                        Button({type: ButtonType.Normal}) {
                          SymbolGlyph(this.copiedReplyId === m.id ? $r('sys.symbol.checkmark') : $r('sys.symbol.doc_text_on_doc_text'))
                            .fontSize(14)
                            .fontColor([this.copiedReplyId === m.id ? '#2A8668' : $r('sys.color.font_secondary')])
                        }.id('copyReplyBtn-' + m.id)
                          .width(24).height(24).padding(0).borderRadius(6)
                          .backgroundColor(Color.Transparent)
                          .accessibilityText('复制回复')
                          .onClick(() => {
                            const replyId = m.id;
                            const replyText = m.text;
                            void pasteboard.getSystemPasteboard().setData(
                              pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, replyText)
                            ).then(() => {
                              this.copiedReplyId = replyId;
                              setTimeout(() => { if (this.copiedReplyId === replyId) this.copiedReplyId = ''; }, 1600);
                            }).catch(() => {});
                          })
                      }
                      if (m.turnStats) {
                        Text(formatTurnStatsText(m.turnStats))
                          .id('turnStatsFooter')
                          .fontSize(this.isCompactLandscape() ? 11 : 12)
                          .fontColor($r('sys.color.font_secondary'))
                          .layoutWeight(1)
                      }
                    }.width('100%').alignItems(VerticalAlign.Center)
                  }.width('100%')
                }
              }.width('100%').alignItems(m.kind === 'user' ? HorizontalAlign.End : HorizontalAlign.Start)
                .padding({
                  right: 16,
                  top: (m.kind === 'thinking' || m.kind === 'start' || m.kind === 'result' || m.inProcess) ? 2 : 6,
                  bottom: (m.kind === 'thinking' || m.kind === 'start' || m.kind === 'result' || m.inProcess) ? 2 : 6
                })
            }
          },(m: Message) => m.id + ':' + this.chatBodySize() + (m.kind==='command-divider' ? (m.revision || '') : m.kind === 'process' ? String(m.expanded) + ':' + m.text : m.id.startsWith('guide-') ? String(this.queue.some((v:QueuedItem) => 'guide-'+v.id===m.id && v.uncertain)) : '') + (m.turnStats ? ':' + m.turnStats.finishedAt + ':' + m.turnStats.totalTokens : '') + (m.kind === 'assistant' && this.refs(m).length > 0 ? ':f' + String(this.fileExistsVersion) : '') + ((m.kind === 'user' && this.bodyOf(m).files.length > 0) || (m.kind === 'assistant' && m.text.includes('![')) ? ':t' + String(this.sentThumbVersion) : '') + (m.inProcess ? ':p' : '') + (m.liveProse ? ':lp' : '') + (m.suppressAuthor ? ':sa' : '') + (this.effWidthVp() >= 600 ? ':W' : ':N'))
          if (this.liveWorkRow) {
            ListItem() {
              Column() {
                LiveWorkCard({
                  row: this.liveWorkRow,
                  working: this.isWorkingVisually(),
                  bodySize: this.chatBodySize(),
                  lineHeight: this.chatLineHeight(),
                  compact: this.isCompactLandscape()
                })
              }.width('100%').padding({top:6,bottom:6})
            }
          }
          ForEach(this.approvals,(a: Approval) => { ListItem() {
            Column({space:10}) {
              Row({space:8}) {
                Text('工具审批')
                  .fontSize(11).fontWeight(FontWeight.Medium).fontColor(ACCENT_BRAND)
                  .padding({left:8,right:8,top:3,bottom:3}).borderRadius(999)
                  .backgroundColor($r('sys.color.comp_background_primary'))
                Text(a.tool).fontSize(12).fontColor($r('sys.color.font_secondary')).layoutWeight(1)
                  .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
              }.width('100%').alignItems(VerticalAlign.Center)
              Text(summarizeApprovalCard(a).title)
                .fontSize(this.isCompactLandscape() ? 14 : 16).lineHeight(this.isCompactLandscape() ? 20 : 23)
                .fontWeight(FontWeight.Bold).fontColor($r('sys.color.font_primary')).width('100%')
              if (summarizeApprovalCard(a).summaryLines.length > 0) {
                Text(summarizeApprovalCard(a).summaryLines.join('\n'))
                  .fontSize(this.isCompactLandscape() ? 12.5 : 13.5).lineHeight(this.isCompactLandscape() ? 18 : 20)
                  .fontColor($r('sys.color.font_secondary')).width('100%')
              }
              if (summarizeApprovalCard(a).detailLines.length > 0) {
                Column({space:6}) {
                  Row({space:4}) {
                    Text(this.approvalDetailOpenId === a.id ? '收起详细参数' : '查看详细参数')
                      .fontSize(12).fontColor($r('sys.color.font_secondary'))
                    SymbolGlyph(this.approvalDetailOpenId === a.id ? $r('sys.symbol.chevron_up') : $r('sys.symbol.chevron_down'))
                      .fontSize(11).fontColor([$r('sys.color.font_secondary')])
                  }.padding({top:2,bottom:2}).alignItems(VerticalAlign.Center)
                    .onClick(() => { this.approvalDetailOpenId = this.approvalDetailOpenId === a.id ? '' : a.id; })
                  if (this.approvalDetailOpenId === a.id) {
                    Scroll() {
                      Text(summarizeApprovalCard(a).detailLines.join('\n')).fontSize(11.5).lineHeight(17).fontFamily('monospace')
                        .fontColor($r('sys.color.font_secondary')).copyOption(CopyOptions.InApp).width('100%')
                    }.width('100%').constraintSize({maxHeight:150}).scrollBar(BarState.Auto)
                      .padding(8).borderRadius(8).backgroundColor($r('sys.color.comp_background_primary'))
                  }
                }.width('100%').alignItems(HorizontalAlign.Start)
              }
              Row({space:10}) {
                Button('拒绝', {type: ButtonType.Normal}).layoutWeight(1).height(this.isCompactLandscape() ? 36 : 40)
                  .fontSize(this.isCompactLandscape() ? 13 : 14).fontWeight(FontWeight.Medium)
                  .fontColor($r('sys.color.font_primary')).backgroundColor($r('sys.color.comp_background_primary')).borderRadius(10)
                  .enabled(this.exclusive || this.screen.canControl === true)
                  .onClick(() => this.run(async () => {
                    if (!this.exclusive && this.screen.canControl === true) await this.takeoverQuietPeers();
                    const result = await this.core.control('approval-respond',{'requestId':a.id,'action':'deny'});
                    if (result.receipt !== 'deny' || result.id !== a.id) throw Error('未收到匹配的审批回执，请刷新后核对');
                    await this.refresh();
                  }))
                Button('允许一次', {type: ButtonType.Normal}).layoutWeight(1).height(this.isCompactLandscape() ? 36 : 40)
                  .fontSize(this.isCompactLandscape() ? 13 : 14).fontWeight(FontWeight.Medium)
                  .fontColor('#FFFFFF').backgroundColor(ACCENT_BRAND).borderRadius(10)
                  .enabled(this.exclusive || this.screen.canControl === true)
                  .onClick(() => this.run(async () => {
                    if (!this.exclusive && this.screen.canControl === true) await this.takeoverQuietPeers();
                    const result = await this.core.control('approval-respond',{'requestId':a.id,'action':'allow'});
                    if (result.receipt !== 'allow' || result.id !== a.id) throw Error('未收到匹配的审批回执，请刷新后核对');
                    await this.refresh();
                  }))
              }.width('100%').padding({left:6, right:6})
            }.id('approvalPromptCard').padding(12).margin({right:16,top:6,bottom:6}).alignItems(HorizontalAlign.Start)
              .borderRadius(14).backgroundColor($r('sys.color.comp_background_tertiary'))
          } },(a: Approval) => a.id)
          if (this.question && !this.approvals.length) { ListItem() {
            Column() { this.questionCard(this.question) }.width('100%').padding({right:16,top:6,bottom:6})
          } } else if (!this.question && !this.approvals.length && !settingMenu(this.screen) && (this.screen.phase === 'menu' || this.screen.phase === 'approval')) { ListItem() {
            Column() { this.fallbackPromptCard() }.width('100%').padding({right:16,top:6,bottom:6})
          } }
        }.id('chatHistoryList').width('100%').height('100%')
         .onAppear(() => { if (this.pendingScrollToBottom) this.scrollToLatest(false); })
         .onAreaChange((_old:Area,area:Area) => { this.chatHeight=Number(area.height); })
         .onScrollStart(() => { this.pendingScrollToBottom = false; })
         .onDidScroll((_offset:number, _state:ScrollState) => { this.updateBottomState(); })
         .onScrollStop(() => { this.updateBottomState(); })
         .onReachEnd(() => { this.atChatBottom = true; })
         .onScrollIndex((first:number,last:number) => { this.firstChatItem=first; this.lastChatItem=last; this.updateBottomState(last); })
        }.width('100%').height('100%').refreshOffset(64).pullToRefresh(this.loadingEarlier || (this.hasEarlier() && !this.busy))
         .onRefreshing(() => { this.loadEarlier(true); }).padding({left:14+(this.rail && this.effWidthVp()>=600 ? 0 : this.edgeLeft),right:this.edgeRight,top:14,bottom:14})
        if (!this.atChatBottom && this.totalChatItems() > 1) {
          if (this.question || this.approvals.length > 0) {
            Button({type:ButtonType.Capsule}) {
              Row({space:5}) {
                Circle().width(6).height(6).fill(ACCENT_BRAND)
                Text(this.approvals.length > 0 ? '待审批' : '待选择')
                  .fontSize(this.isCompactLandscape() ? 12 : 13)
                  .fontWeight(FontWeight.Medium)
                  .fontColor($r('sys.color.font_primary'))
                SymbolGlyph($r('sys.symbol.arrow_down'))
                  .fontSize(this.isCompactLandscape() ? 13 : 14)
                  .fontWeight(FontWeight.Medium)
                  .fontColor([ACCENT_BRAND])
              }.alignItems(VerticalAlign.Center).padding({left:12,right:11})
            }.id('scrollToLatestActionButton')
              .height(this.isCompactLandscape() ? 34 : 38)
              .padding(0)
              .backgroundColor(Color.Transparent)
              .backgroundBlurStyle(BlurStyle.Thick)
              .border({width:0.6,color:$r('sys.color.comp_divider'),radius:19})
              .shadow(ShadowStyle.OUTER_DEFAULT_SM)
              .margin({right:14+this.edgeRight,bottom:12})
              .accessibilityText('回到最新待回复消息')
              .onClick(() => { this.scrollToLatest(true); })
          } else {
            Button({type:ButtonType.Circle}) {
              SymbolGlyph($r('sys.symbol.arrow_down'))
                .fontSize(this.isCompactLandscape() ? 16 : 18)
                .fontWeight(FontWeight.Medium)
                .fontColor([$r('sys.color.font_primary')])
            }.id('scrollToLatestButton')
              .width(this.isCompactLandscape() ? 36 : 40)
              .height(this.isCompactLandscape() ? 36 : 40)
              .padding(0)
              .backgroundColor(Color.Transparent)
              .backgroundBlurStyle(BlurStyle.Thick)
              .border({width:0.6,color:$r('sys.color.comp_divider'),radius:20})
              .shadow(ShadowStyle.OUTER_DEFAULT_SM)
              .margin({right:14+this.edgeRight,bottom:12})
              .accessibilityText('回到最新消息')
              .onClick(() => { this.scrollToLatest(true); })
          }
        }
        }.layoutWeight(1).width('100%')
        if (this.conflict && this.selected === this.conflict.session.id) {
          this.conflictCard(this.conflict)
        } else if (this.selected && this.isTakenOver(this.selected) && !this.isSessionConnected(this.selected)) {
          Row({space:8}) {
            Text('该会话已在其他设备接管，本端已自动离线')
              .fontSize(12).fontColor(ACCENT_ORANGE).layoutWeight(1).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
            Button(this.connectingSid === this.selected ? '连接中…' : '重新连接').fontSize(12).height(30).padding({left:10,right:10})
              .fontColor($r('sys.color.comp_background_primary')).backgroundColor($r('app.color.conversation_link'))
              .enabled(this.connectingSid !== this.selected)
              .onClick(() => {
                const cur = this.saved.find((item: Session) => item.id === this.selected);
                if (cur) this.openSavedImmediate(cur, true);
              })
          }.width('100%').padding({left:14+(this.rail && this.effWidthVp()>=600 ? 0 : this.edgeLeft),right:14+this.edgeRight,top:4,bottom:2}).alignItems(VerticalAlign.Center)
        } else if (this.ready && !this.exclusive && (this.screen.attachedClients || 0) > 1) {
          Row({space:8}) {
            Text('另一台设备同时在线，点击可立即独占接管')
              .fontSize(12).fontColor($r('sys.color.font_secondary')).layoutWeight(1).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
            Button('独占接管').fontSize(12).height(30).padding({left:10,right:10})
              .fontColor($r('sys.color.font_primary')).backgroundColor($r('sys.color.comp_background_tertiary'))
              .enabled(!this.busy).onClick(() => this.run(async () => {
                const taken = await this.core.detachPeersForce();
                await this.refresh(taken);
              }))
          }.width('100%').padding({left:14+(this.rail && this.effWidthVp()>=600 ? 0 : this.edgeLeft),right:14+this.edgeRight,top:4,bottom:2}).alignItems(VerticalAlign.Center)
        }
        if (this.queue.some((v: QueuedItem) => !v.guide || v.uncertain)) {
          // Docked Queue Tray directly above the composer (mirrors macOS design):
          // theme-matched surface with 3 compact 1-tap actions: steer now, edit in composer, remove from queue.
          Column({ space: 6 }) {
            ForEach(this.queue.filter((v: QueuedItem) => !v.guide || v.uncertain), (item: QueuedItem) => {
              Row({ space: 6 }) {
                Text(item.uncertain ? '待核对' : '待发')
                  .fontSize(10.5)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(item.uncertain ? ACCENT_ORANGE : ACCENT_BRAND)
                  .padding({ left: 6, right: 6, top: 2, bottom: 2 })
                  .borderRadius(6)
                  .backgroundColor($r('sys.color.comp_background_primary'))
                  .flexShrink(0)
                Text(this.queuedBody(item).body || (this.queuedBody(item).files.length > 0 ? '[附件 ' + String(this.queuedBody(item).files.length) + ' 项]' : item.text))
                  .id('queuedText-' + item.id)
                  .fontSize(this.isCompactLandscape() ? 12.5 : 13.5)
                  .fontColor($r('sys.color.font_primary'))
                  .maxLines(2)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .layoutWeight(1)
                Row({ space: 2 }) {
                  if (!item.uncertain) {
                    Button({ type: ButtonType.Circle }) {
                      SymbolGlyph($r('sys.symbol.paperplane'))
                        .fontSize(15)
                        .fontColor([!this.busy && this.ready ? ACCENT_BRAND : $r('sys.color.font_secondary')])
                    }.id('queuedSteer-' + item.id)
                      .width(32).height(32).padding(0)
                      .backgroundColor($r('sys.color.comp_background_primary'))
                      .enabled(!this.busy && this.ready && !item.uncertain)
                      .accessibilityText('立即插话发送')
                      .onClick(() => this.run(() => this.guide(item.id)))
                  }
                  Button({ type: ButtonType.Circle }) {
                    SymbolGlyph($r('sys.symbol.square_and_pencil'))
                      .fontSize(15)
                      .fontColor([$r('sys.color.font_primary')])
                  }.id('queuedEdit-' + item.id)
                    .width(32).height(32).padding(0)
                    .backgroundColor($r('sys.color.comp_background_primary'))
                    .accessibilityText('编辑待发消息')
                    .onClick(() => this.run(() => this.withdraw(item.id)))
                  Button({ type: ButtonType.Circle }) {
                    SymbolGlyph($r('sys.symbol.trash'))
                      .fontSize(15)
                      .fontColor(['#D9534F'])
                  }.id('queuedRemove-' + item.id)
                    .width(32).height(32).padding(0)
                    .backgroundColor($r('sys.color.comp_background_primary'))
                    .accessibilityText('移出队列')
                    .onClick(() => this.run(() => this.removeQueuedItem(item.id)))
                }.alignItems(VerticalAlign.Center).flexShrink(0)
              }.width('100%')
                .alignItems(VerticalAlign.Center)
                .padding({ left: 10, right: 8, top: 7, bottom: 7 })
                .borderRadius(14)
                .backgroundColor($r('sys.color.comp_background_tertiary'))
                .border({ width: 0.6, color: $r('sys.color.comp_divider'), radius: 14 })
            }, (item: QueuedItem) => item.id + ':' + String(item.uncertain) + ':' + item.text)
          }.id('dockedQueueTray')
            .width('100%')
            .padding({ left: 10 + (this.rail && this.effWidthVp() >= 600 ? 0 : this.edgeLeft), right: 10 + this.edgeRight, top: 4, bottom: 2 })
        }
        if (this.uploading) {
          Row({space:8}) {
            LoadingProgress().width(18).height(18)
            Text('上传 ' + this.uploading + (this.uploadBytes ? ' · ' + Math.ceil(this.uploadBytes/1024) + ' KB' : '')).fontSize(13).layoutWeight(1).maxLines(1)
            this.small('取消', () => { this.stopUploads=true; this.core.cancelUpload(this.uploadId); })
          }.width('100%').padding({left:12,right:12})
        }
        if (this.attachments.length) {
          Scroll() {
            Row({space:4}) {
              ForEach(this.attachments,(a:Attachment) => { this.thumbnail(a) },(a:Attachment) => a.path + (a.thumb || ''))
            }
          }.id('draftAttachments').width('100%').height(42).align(Alignment.Start)
            .padding({left:10+(this.rail && this.effWidthVp()>=600 ? 0 : this.edgeLeft),right:10+this.edgeRight})
            .scrollable(ScrollDirection.Horizontal).scrollBar(BarState.Off)
        }
        Row({space:4}) {
          Button({type:ButtonType.Circle}) {
            SymbolGlyph($r('sys.symbol.plus'))
              .fontSize(this.isCompactLandscape() ? 18 : 20)
              .fontWeight(FontWeight.Medium)
              .fontColor([$r('sys.color.font_primary')])
          }.id('composerTools').width(this.isCompactLandscape() ? 36 : 40).height(this.isCompactLandscape() ? 36 : 40)
            .padding(0).backgroundColor(Color.Transparent).accessibilityText('会话工具')
            .onClick(() => { this.panel = 'tools'; })
          TextArea({text:this.draft,placeholder:'发消息给 Claude'}).id('messageInput').layoutWeight(1).minLines(1)
            .fontSize(this.chatBodySize()).placeholderFont({size:this.chatBodySize(),weight:FontWeight.Normal}).lineHeight(this.isCompactLandscape() ? '18fp' : '22fp')
            .borderRadius(0).padding({left:4,right:4,top:this.isCompactLandscape() ? 8 : 10,bottom:this.isCompactLandscape() ? 8 : 10}).barState(BarState.Auto)
            // Limit the viewport, keeping every visual line in the native editable layout.
            .constraintSize({minHeight:this.isCompactLandscape() ? 36 : 42,maxHeight:this.isCompactLandscape() ? 'calc(72fp + 16vp)' : 'calc(88fp + 20vp)'}).backgroundColor(Color.Transparent)
            .onChange((value: string) => { this.draft = value; this.core.save(this.storage('draft-' + this.selected),value); })
          Button({type:ButtonType.Circle}) {
            Stack() {
              Circle().width(this.isCompactLandscape() ? 28 : 32).height(this.isCompactLandscape() ? 28 : 32).fill($r('sys.color.font_primary'))
              if (this.screen.phase === 'busy' && !this.draft && !this.attachments.length) {
                Rect().width(this.isCompactLandscape() ? 10 : 12).height(this.isCompactLandscape() ? 10 : 12).radius(2).fill($r('sys.color.comp_background_primary'))
              } else {
                SymbolGlyph($r('sys.symbol.arrow_up')).fontSize(this.isCompactLandscape() ? 15 : 18).fontWeight(FontWeight.Bold).fontColor([$r('sys.color.comp_background_primary')])
              }
            }
          }.id('composerSend').width(this.isCompactLandscape() ? 36 : 40).height(this.isCompactLandscape() ? 36 : 40)
            .padding(0).backgroundColor(Color.Transparent)
            .enabled(!!this.selected && (this.draft.trim().length>0 || this.attachments.length>0 || (!this.busy && this.ready && (this.exclusive || this.screen.canControl === true) && this.screen.phase==='busy')))
            .accessibilityText(this.screen.phase === 'busy' && !this.draft && !this.attachments.length ? '停止生成' : '发送消息')
            .onClick(() => { this.triggerSend(); })
        }.id('conversationComposer').padding({top:2,bottom:2,left:4,right:4}).alignItems(VerticalAlign.Center)
        .margin({left:8+(this.rail && this.effWidthVp()>=600 ? 0 : this.edgeLeft),right:8+this.edgeRight,top:this.bottomBarGap(),bottom:this.bottomBarGap()})
        .borderRadius(this.isCompactLandscape() ? 21 : 25).backgroundColor($r('sys.color.comp_background_primary'))
        .border({width:0.6,color:$r('sys.color.comp_divider'),radius:this.isCompactLandscape() ? 21 : 25})
        .constraintSize({minHeight:this.bottomBarHeight()})
      } else {
        Column({space:this.isCompactLandscape() ? 10 : 12}) {
          Image($r('app.media.app_icon')).width(this.isCompactLandscape() ? 32 : 42).height(this.isCompactLandscape() ? 32 : 42)
          Text('选择或新建会话').fontSize(this.isCompactLandscape() ? 14 : 16).fontWeight(FontWeight.Medium)
          Row({space:this.isCompactLandscape() ? 8 : 10}) {
            ForEach(['选择会话','新建会话'],(label:string,index:number) => {
              Button(label,{type:ButtonType.Capsule}).id(index===0 ? 'welcomeChoose' : 'welcomeCreate')
                .layoutWeight(1).height(this.isCompactLandscape() ? 34 : 40).fontSize(this.isCompactLandscape() ? 13 : 14)
                .fontColor($r('sys.color.font_primary')).backgroundColor($r('sys.color.comp_background_tertiary'))
                .onClick(() => this.run(() => this.sessionPanel(index===0 ? 'manage' : 'create')))
            })
          }.width('100%').constraintSize({maxWidth:this.isCompactLandscape() ? 204 : 240}).padding({left:8,right:8})
        }.layoutWeight(1).width('100%').justifyContent(FlexAlign.Center)
      }
    }.layoutWeight(1).height('100%').padding({bottom:this.edgeBottom}).backgroundColor($r('app.color.conversation_surface'))
  }
  private head(): string {
    if (this.panel === 'choices') return this.risk ? '启用完全访问？' : settingTitle(this.field);
    if (this.panel === 'files' && this.pickingWorkspaceDir) return '选择工作区目录';
    const labels: Record<string,string> = {'form':'配置主机','hosts':'远端主机','trust':'主机指纹','keys':'设备密钥','authorize':'公钥授权','manage':'恢复会话','create':'新建会话','usage':'上下文与额度','queuedItem':'消息操作','tools':'会话工具','attachment':'附件','settings':'设置','claudeWorkspace':'Claude 工作区路径','logs':'运行日志','matches':'匹配的文件','files':'远端文件','preview':'文件预览','forget':'移除本机记录'};
    return labels[this.panel] || '';
  }
  @Builder
  toolRow(label: string, value: string, arrow: string, action: () => void) {
    Row({space:8}) {
      Text(label).fontSize(this.isCompactLandscape() ? 14 : 16).layoutWeight(1)
      if (arrow === 'down') {
        Row({space:5}) {
          Text(value || '请选择')
            .fontSize(this.isCompactLandscape() ? 12 : 14)
            .fontColor($r('sys.color.font_secondary'))
            .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
            .constraintSize({maxWidth: this.isCompactLandscape() ? 140 : 180})
          SymbolGlyph($r('sys.symbol.chevron_down'))
            .fontSize(this.isCompactLandscape() ? 12 : 13)
            .fontColor([$r('sys.color.font_secondary')])
        }.padding({left:10,right:8,top:this.isCompactLandscape() ? 4 : 6,bottom:this.isCompactLandscape() ? 4 : 6})
          .borderRadius(9)
          .backgroundColor($r('sys.color.comp_background_tertiary'))
          .alignItems(VerticalAlign.Center)
      } else {
        if (value) {
          Text(value).fontSize(this.isCompactLandscape() ? 12 : 14).fontColor($r('sys.color.font_secondary'))
            .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
            .constraintSize({maxWidth: this.isCompactLandscape() ? 140 : 170})
        }
        if (arrow === 'right') {
          SymbolGlyph($r('sys.symbol.chevron_right'))
            .fontSize(this.isCompactLandscape() ? 13 : 14)
            .fontColor([$r('sys.color.font_secondary')])
        }
      }
    }.width('100%').height(this.isCompactLandscape() ? 40 : 46).padding({left:4,right:4}).alignItems(VerticalAlign.Center).onClick(action)
  }
  private startHostForm():void {
    this.nameValue=''; this.addr=''; this.user=''; this.port='22'; this.panel='form';
  }
  private async selectHost(h:Host):Promise<void> {
    if (this.hostId(h)!==this.hostId(this.host)) {
      this.manualDisconnect = true;
      this.clearReconnectTimer();
      backgroundKeepAlive.setDesired(false);
      await this.core.close();
      this.choose(h);
    }
    await this.core.save('current',this.hostId(h));
    if (this.host.pin && this.deviceKey.id) {
      this.manualDisconnect = false;
      await this.connect();
      return;
    }
    this.panel='keys';
  }
  @Builder
  hostGroup() {
    Row() {
      Text('主机').fontSize(13).fontColor($r('sys.color.font_secondary')).layoutWeight(1)
      Button('添加主机').id('addHost').height(36).padding({left:8,right:8}).fontSize(14).backgroundColor(Color.Transparent)
        .fontColor($r('sys.color.font_primary')).onClick(() => this.startHostForm())
    }.width('100%').padding({left:12,right:5})
    if (this.devices.length) {
      Column() {
        ForEach(this.devices,(h:Host,index:number) => {
          if (index>0) { Divider().margin({left:52,right:16}).color($r('sys.color.comp_divider')) }
          Row({space:8}) {
            Row({space:12}) {
              SymbolGlyph($r('sys.symbol.externaldrive')).fontSize(20).width(24).fontColor([$r('app.color.workspace_icon')])
              Column({space:2}) {
                Text(h.name).fontSize(16).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
                Text(h.user + '@' + h.address + (h.port==='22' ? '' : ':'+h.port)).fontSize(12).fontColor($r('sys.color.font_secondary'))
                  .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
              }.layoutWeight(1).alignItems(HorizontalAlign.Start)
              if (this.hostId(h)===this.hostId(this.host)) {
                SymbolGlyph($r('sys.symbol.checkmark')).fontSize(16).fontColor([$r('app.color.workspace_icon')]).accessibilityText('当前主机')
              } else { SymbolGlyph($r('sys.symbol.chevron_right')).fontSize(15).fontColor([$r('sys.color.font_secondary')]) }
            }.layoutWeight(1).constraintSize({minHeight:60}).onClick(() => this.run(() => this.selectHost(h)))
            if (this.hostId(h)===this.hostId(this.host)) {
              Button('···').id('hostActions').width(36).height(44).padding(0).fontColor($r('sys.color.font_primary')).backgroundColor(Color.Transparent)
                .accessibilityText('当前主机操作').bindMenu([{value:'移除此主机',action:() => { this.panel='forget'; }}])
            }
          }.width('100%').padding({left:16,right:10})
        },(h:Host) => this.hostId(h) + ':' + this.hostId(this.host))
      }.width('100%').borderRadius(16).backgroundColor($r('sys.color.comp_background_tertiary')).clip(true)
    }
  }
  @Builder
  content() {
    Column({space:12}) {
      if (this.panel==='settings' || this.panel==='hosts') {
        this.hostGroup()
        if (this.panel==='settings') {
          Text('通用').fontSize(13).fontColor($r('sys.color.font_secondary')).padding({left:12,top:6})
          Column() {
            Row({space:12}) {
              SymbolGlyph($r('sys.symbol.key')).fontSize(20).width(24).fontColor([$r('app.color.workspace_icon')])
              Text('设备密钥').layoutWeight(1).fontSize(16)
              SymbolGlyph($r('sys.symbol.chevron_right')).fontSize(15).fontColor([$r('sys.color.font_secondary')])
            }.id('settingKeys').width('100%').constraintSize({minHeight:54}).padding({left:16,right:16}).onClick(() => { this.panel='keys'; })
            Divider().margin({left:52,right:16}).color($r('sys.color.comp_divider'))
            Row({space:12}) {
              SymbolGlyph($r('sys.symbol.folder')).fontSize(20).width(24).fontColor([$r('app.color.workspace_icon')])
              Column({space:2}) {
                Text('Claude 工作区路径').fontSize(16)
                Text(this.claudeWorkspacePath ? this.displayedPath(this.claudeWorkspacePath, '') : '未绑定 · 可在会话 + 中快速打开')
                  .fontSize(12).fontColor($r('sys.color.font_secondary'))
                  .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
              }.layoutWeight(1).alignItems(HorizontalAlign.Start)
              SymbolGlyph($r('sys.symbol.chevron_right')).fontSize(15).fontColor([$r('sys.color.font_secondary')])
            }.id('settingClaudeWorkspace').width('100%').constraintSize({minHeight:54}).padding({left:16,right:16})
              .onClick(() => {
                this.workspaceBindReturn = 'settings';
                this.workspacePathInput = this.claudeWorkspacePath ? this.displayedPath(this.claudeWorkspacePath, '') : '';
                this.pickingWorkspaceDir = false;
                this.panel = 'claudeWorkspace';
                this.issue = '';
              })
            Divider().margin({left:52,right:16}).color($r('sys.color.comp_divider'))
            Row({space:12}) {
              SymbolGlyph($r('sys.symbol.list_bullet')).fontSize(20).width(24).fontColor([$r('app.color.workspace_icon')])
              Text('完成后折叠工作过程').layoutWeight(1).fontSize(16).padding({top:8,bottom:8})
              Toggle({type:ToggleType.Switch,isOn:this.foldWork}).onChange((v:boolean) => { this.foldWork=v; this.core.save('foldWork',v ? 'on' : 'off'); this.updateRows(); })
            }.id('settingFold').width('100%').constraintSize({minHeight:54}).padding({left:16,right:16})
            Divider().margin({left:52,right:16}).color($r('sys.color.comp_divider'))
            Row({space:12}) {
              SymbolGlyph($r('sys.symbol.doc_text')).fontSize(20).width(24).fontColor([$r('app.color.workspace_icon')])
              Text('运行日志').layoutWeight(1).fontSize(16)
              Text(String(appLog.count()) + ' 条').fontSize(13).fontColor($r('sys.color.font_secondary'))
              SymbolGlyph($r('sys.symbol.chevron_right')).fontSize(15).fontColor([$r('sys.color.font_secondary')])
            }.id('settingLogs').width('100%').constraintSize({minHeight:54}).padding({left:16,right:16})
              .onClick(() => { this.refreshLogs('ALL'); this.panel='logs'; this.issue=''; })
            Divider().margin({left:52,right:16}).color($r('sys.color.comp_divider'))
            Row({space:10}) {
              SymbolGlyph($r('sys.symbol.bell')).fontSize(20).width(24).fontColor([$r('app.color.workspace_icon')])
              Column({space:2}) {
                Text('华为云推送').fontSize(16)
                Text(this.pushCopyFeedback
                  ? this.pushCopyFeedback
                  : (this.remotePushConfigured ? '远端已就绪 · ' : (this.pushTokenStatus + (this.pushTokenPreview ? ' · ' : ''))) + (this.pushTokenPreview || '未获取令牌'))
                  .fontSize(12).fontColor($r('sys.color.font_secondary'))
                  .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
              }.layoutWeight(1).alignItems(HorizontalAlign.Start)
              if (this.pushTokenPreview) {
                Button('复制', {type:ButtonType.Normal})
                  .id('copyPushTokenBtn')
                  .height(30).padding({left:10,right:10}).borderRadius(8).fontSize(12)
                  .fontColor($r('sys.color.font_primary')).backgroundColor($r('sys.color.comp_background_secondary'))
                  .onClick(() => {
                    void harmonyPush.copyTokenToClipboard().then((ok: boolean) => {
                      this.pushCopyFeedback = ok ? '已复制 Push Token' : '暂无 Token';
                      setTimeout(() => { this.pushCopyFeedback = ''; }, 2400);
                    });
                  })
              }
              Button('刷新', {type:ButtonType.Normal})
                .id('refreshPushTokenBtn')
                .height(30).padding({left:10,right:10}).borderRadius(8).fontSize(12)
                .fontColor($r('sys.color.font_primary')).backgroundColor($r('sys.color.comp_background_secondary'))
                .onClick(() => {
                  void harmonyPush.obtainToken(true).then(() => this.syncPushRegistration(true));
                })
            }.id('settingHuaweiPush').width('100%').constraintSize({minHeight:54}).padding({left:16,right:16})
            Divider().margin({left:52,right:16}).color($r('sys.color.comp_divider'))
            Row({space:12}) {
              SymbolGlyph($r('sys.symbol.clock')).fontSize(20).width(24).fontColor([$r('app.color.workspace_icon')])
              Text('本地会话缓存').layoutWeight(1).fontSize(16)
              Text(String(this.dbStats.sessions) + ' 会话 · ' + String(this.dbStats.messages) + ' 条')
                .fontSize(12).fontColor($r('sys.color.font_secondary'))
            }.id('settingCacheStats').width('100%').constraintSize({minHeight:50}).padding({left:16,right:16})
          }.width('100%').borderRadius(16).backgroundColor($r('sys.color.comp_background_tertiary')).clip(true)
        }
      } else if (this.panel === 'claudeWorkspace') {
        Text('绑定远端 Claude 工作区路径后，点击会话中的「+ → 选择工作区」可直接打开该目录。')
          .fontSize(13).fontColor($r('sys.color.font_secondary')).width('100%')
        TextInput({ text: this.workspacePathInput, placeholder: '/workspace/claude' })
          .id('claudeWorkspaceInput')
          .onChange((v: string) => { this.workspacePathInput = v; })
        this.primary('浏览远端目录并选择', () => this.run(() => this.openWorkspaceDirPicker()))
        Row({ space: 10 }) {
          Button('保存路径', { type: ButtonType.Normal })
            .layoutWeight(1).height(44).fontSize(15).borderRadius(12)
            .fontColor($r('sys.color.font_primary')).backgroundColor($r('sys.color.comp_background_tertiary'))
            .onClick(() => this.run(async () => {
              await this.saveClaudeWorkspacePath(this.workspacePathInput);
              if (this.workspaceBindReturn === 'tools' && this.claudeWorkspacePath) {
                this.workspaceBindReturn = 'settings';
                await this.openBoundClaudeWorkspace();
              } else {
                this.switchPanel('settings');
              }
            }))
          if (this.claudeWorkspacePath) {
            Button('清除绑定', { type: ButtonType.Normal })
              .height(44).padding({ left: 16, right: 16 }).fontSize(15).borderRadius(12)
              .fontColor(ACCENT_ORANGE).backgroundColor($r('sys.color.comp_background_tertiary'))
              .onClick(() => this.run(async () => {
                await this.saveClaudeWorkspacePath('');
              }))
          }
        }.width('100%')
      } else if (this.panel === 'forget') {
        Text('移除 ' + this.host.name + ' 的主机配置和信任指纹？服务器上的公钥与会话将保留。')
        this.primary('移除本机记录', () => this.run(async () => {
          this.manualDisconnect = true;
          this.clearReconnectTimer();
          backgroundKeepAlive.setDesired(false);
          await this.core.close();
          const id = this.hostId(this.host); this.devices = this.devices.filter((h: Host) => this.hostId(h) !== id);
          await this.core.save('hosts',JSON.stringify(this.devices)); await this.core.save(this.storage('sessions'),'[]');
          const empty: Host = {name:'',address:'',port:'22',user:'',pin:''};
          this.choose(this.devices[0] || empty); await this.core.save('current',this.hostId(this.host)); this.dismiss();
        }))
      } else if (this.panel === 'form') {
        TextInput({text:this.nameValue,placeholder:'主机名称（选填）'}).onChange((s: string) => { this.nameValue = s; })
        TextInput({text:this.addr,placeholder:'服务器地址'}).onChange((s: string) => { this.addr = s; })
        TextInput({text:this.port,placeholder:'端口'}).type(InputType.Number).onChange((s: string) => { this.port = s; })
        TextInput({text:this.user,placeholder:'SSH 登录账户'}).onChange((s: string) => { this.user = s; })
        this.primary('检查主机指纹', () => this.run(() => this.pairing()))
      } else if (this.panel === 'trust') {
        Text(this.host.user + '@' + this.host.address + ' · ' + this.host.port)
        Text('请与服务器管理员提供的 SHA256 指纹核对。').fontSize(14)
        Text(this.fingerprint).fontFamily('monospace').copyOption(CopyOptions.InApp)
        this.primary('信任此指纹', () => this.run(async () => {
          this.host.pin = this.fingerprint; await this.remember(this.host); this.panel = 'keys';
        }))
      } else if (this.panel === 'keys' || this.panel === 'authorize') {
        if (!this.deviceKey.id) {
          this.primary('生成 Ed25519 密钥对', () => this.run(async () => { this.deviceKey = await this.core.makeKey('Ed25519',false,''); }))
          this.small('生成 RSA 4096 密钥对', () => this.run(async () => { this.deviceKey = await this.core.makeKey('RSA 4096',false,''); }))
          TextInput({text:this.password,placeholder:'导入私钥的口令（如有）'}).type(InputType.Password).onChange((v: string) => { this.password = v; })
          this.small('从文件导入私钥', () => this.run(async () => { this.deviceKey = await this.core.makeKey('', true,this.password); this.password = ''; }))
        } else {
          Column({space:8}) {
            Row({space:8}) {
              Text('OpenSSH 公钥').fontSize(15).fontWeight(FontWeight.Medium).layoutWeight(1)
              Button('复制公钥').id('copyPublicKey').fontSize(14).height(40).backgroundColor(Color.Transparent)
                .fontColor($r('sys.color.font_primary')).onClick(() => this.run(async () => {
                  await this.core.copyKey(this.deviceKey);
                  this.getUIContext().getPromptAction().showToast({message:'公钥已复制'});
                }))
            }.width('100%')
            Scroll() {
              Text(this.deviceKey.publicKey).fontSize(13).lineHeight(20).fontFamily('monospace')
                .wordBreak(WordBreak.BREAK_ALL).width('100%').copyOption(CopyOptions.InApp)
            }.width('100%').constraintSize({maxHeight:132}).scrollBar(BarState.Auto)
          }.id('publicKeyCard').width('100%').alignItems(HorizontalAlign.Start).padding({left:16,right:16,top:6,bottom:14})
           .borderRadius(16).backgroundColor($r('sys.color.comp_background_tertiary'))
          if (this.panel === 'authorize') {
            Text('将上方公钥写入 ' + this.host.user + '@' + this.host.address + ' 的 authorized_keys。').fontSize(14)
            TextInput({text:this.password,placeholder:'服务器登录密码'}).type(InputType.Password).onChange((v: string) => { this.password = v; })
            this.primary('授权此公钥并连接', () => this.run(async () => {
              try { await this.core.authorize(this.host,this.deviceKey,this.password); } finally { this.password = ''; }
              await this.connect();
            }))
          } else if (this.host.pin) {
            this.primary('使用设备密钥连接', () => this.run(() => this.connect()))
            Button('用服务器密码授权公钥').width('100%').height(44).fontSize(14)
              .backgroundColor(Color.Transparent).fontColor($r('sys.color.font_secondary')).onClick(() => { this.panel='authorize'; })
          }
        }
      } else if (this.panel === 'create') {
        TextInput({text:this.titleValue,placeholder:'会话标题'}).onChange((v: string) => { this.titleValue = v; })
        TextInput({text:this.path,placeholder:'远端工作目录'}).onChange((v: string) => { this.path = v; })
        this.primary('创建并连接', () => this.run(async () => {
          const s: Session = { id: util.generateRandomUUID(), summary: this.titleValue.trim() || '新会话', cwd: this.path };
          await this.attach(s,true);
        }))
      } else if (this.panel === 'queuedItem') {
        this.toolRow('立即插话发送','','none', () => this.run(() => this.guide()))
        this.toolRow('撤回到输入框','','none', () => this.run(() => this.withdraw()))
        this.toolRow('移出队列','','none', () => this.run(() => this.removeQueuedItem(this.chosenQueueId)))
      } else if (this.panel === 'usage') {
        if (!this.meters.length) {
          Text('等待远端回传用量…').fontSize(14).fontColor($r('sys.color.font_secondary'))
        }
        ForEach(this.meters,(meter:UsageMeter) => {
          Column({space:5}) {
            Row() {
              Text(meter.label).fontSize(this.isCompactLandscape() ? 13 : 14).fontWeight(FontWeight.Medium).layoutWeight(1)
              Text(Math.round(meter.percent)+'%').fontSize(this.isCompactLandscape() ? 13 : 14).fontWeight(FontWeight.Medium)
                .fontColor(meter.percent >= 90 ? ACCENT_ORANGE : $r('sys.color.font_primary'))
            }.width('100%')
            Progress({value:meter.percent,total:100,type:ProgressType.Linear}).width('100%')
              .color(meter.percent >= 90 ? ACCENT_ORANGE : $r('sys.color.font_primary'))
              .backgroundColor($r('sys.color.comp_background_tertiary'))
            if (meter.resetText) {
              Text(meter.resetText).fontSize(12).fontColor($r('sys.color.font_secondary')).width('100%')
            }
          }.width('100%').padding({top:4,bottom:8}).accessibilityGroup(true)
            .accessibilityText(meter.label+'已使用 '+Math.round(meter.percent)+'%' + (meter.resetText ? '，' + meter.resetText : ''))
        },(meter:UsageMeter) => meter.label + ':' + meter.percent + ':' + (meter.resetText || ''))
        Row({space:8}) {
          Text((this.quotaSource ? this.quotaSource : '本机时区 ' + formatLocalTzLabel()) +
            (this.quotaSampledAt > 0 ? ' · 更新于 ' + formatClockTime(this.quotaSampledAt) + ' (' + formatLocalTzLabel() + ')' : ''))
            .fontSize(11).fontColor($r('sys.color.font_secondary')).layoutWeight(1).maxLines(2)
          Button({type:ButtonType.Normal}) {
            Row({space:4}) {
              SymbolGlyph($r('sys.symbol.arrow_clockwise')).fontSize(13).fontColor([$r('sys.color.font_primary')])
              Text('刷新').fontSize(12).fontColor($r('sys.color.font_primary'))
            }
          }.height(32).padding({left:10,right:10}).borderRadius(8)
            .backgroundColor($r('sys.color.comp_background_tertiary'))
            .enabled(!this.busy)
            .onClick(() => this.run(() => this.refreshQuotaNow()))
        }.width('100%').alignItems(VerticalAlign.Center).padding({top:4})
      } else if (this.panel==='attachment' && this.activeAttachment) {
        Text(this.activeAttachment.photo ? attachmentDisplayName(this.attachments, Math.max(0, this.attachments.findIndex((x:Attachment) => x.path === this.activeAttachment?.path))) : this.activeAttachment.name)
          .width('100%').fontSize(16).fontWeight(FontWeight.Medium)
        this.toolRow('预览','','none',() => this.run(() => this.openAttachment(this.activeAttachment!)))
        this.toolRow('移除附件','','none',() => this.run(async () => { await this.removeAttachment(this.activeAttachment!.path); this.dismiss(); }))
      } else if (this.panel === 'tools') {
        Row({space:10}) {
          ForEach(['照片','文件'],(label:string,i:number) => {
            Button() {
              Column({space:this.isCompactLandscape() ? 4 : 6}) {
                SymbolGlyph(i===0 ? $r('sys.symbol.picture_on_square') : $r('sys.symbol.folder')).fontSize(this.isCompactLandscape() ? 19 : 23).fontColor([$r('sys.color.font_primary')])
                Text(label).fontSize(this.isCompactLandscape() ? 12 : 14)
              }
            }.id(i===0 ? 'pickPhotos' : 'pickFiles').layoutWeight(1).height(this.isCompactLandscape() ? 48 : 58).type(ButtonType.Normal).borderRadius(15)
              .backgroundColor($r('sys.color.comp_background_tertiary')).enabled(this.ready)
              .onClick(() => this.run(() => this.addAttachments(i===0)))
          })
        }.width('100%')
        this.toolRow('选择工作区', this.claudeWorkspacePath ? this.displayedPath(this.claudeWorkspacePath, '') : '去绑定', 'right', () => {
          if (!this.claudeWorkspacePath) {
            this.workspaceBindReturn = 'tools';
            this.workspacePathInput = '';
            this.pickingWorkspaceDir = false;
            this.panel = 'claudeWorkspace';
            this.issue = '';
            return;
          }
          void this.run(() => this.openBoundClaudeWorkspace());
        })
        this.toolRow('远端文件','','right', () => this.run(() => this.openRemoteFiles()))
        this.toolRow('模型',settingMenu(this.screen) === 'model' ? '继续选择' : this.screen.model || '默认','down', () => this.openSetting('model'))
        this.toolRow('思考强度',settingMenu(this.screen) === 'effort' ? '继续选择' : settingLabel('effort',this.screen.effort || ''),'down', () => this.openSetting('effort'))
        this.toolRow('权限模式',settingLabel('mode',this.screen.mode || ''),'down', () => this.openSetting('mode'))
        this.toolRow('上下文与额度','','right', () => { this.panel = 'usage'; void this.refreshQuotaNow(); })
      } else if (this.panel === 'logs') {
        this.logsList()
      }
    }.width('100%').alignItems(HorizontalAlign.Start).padding({bottom:18})
  }
  @Builder
  filePage() {
    Column({space:8}) {
      Row({space:10}) {
        this.backButton('返回', () => this.closePreview())
        Text(fileLabel(this.openedFile)).layoutWeight(1).fontSize(this.isCompactLandscape() ? 15 : 16).fontWeight(FontWeight.Medium).maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis})
        Button({type:ButtonType.Circle}) {
          Row({space:3}) {
            Circle().width(3.5).height(3.5).fill($r('sys.color.font_primary'))
            Circle().width(3.5).height(3.5).fill($r('sys.color.font_primary'))
            Circle().width(3.5).height(3.5).fill($r('sys.color.font_primary'))
          }
        }.id('fileActions').width(this.isCompactLandscape() ? 34 : 38).height(this.isCompactLandscape() ? 34 : 38)
          .padding(0).backgroundColor($r('sys.color.comp_background_tertiary')).accessibilityText('文件操作').bindMenu([
          {value:galleryImage(this.openedFile) ? '保存到图库' : '下载', action:() => { void this.actOnFile('download'); }},
          {value:'用其他应用打开',action:() => { void this.actOnFile('open'); }},
          {value:'分享',action:() => { void this.actOnFile('share'); }},
          {value:'引用到对话',action:() => {
            const path=this.openedRoot===this.core.root ? this.openedFile : this.openedRoot + '/' + this.openedFile;
            this.draft += (this.draft ? ' ' : '') + '@' + path + ' ';
            this.core.save(this.storage('draft-' + this.selected),this.draft); this.history=[]; this.closePreview(); this.dismiss();
          }}
        ])
      }.width('100%').height(this.isCompactLandscape() ? 46 : 54).alignItems(VerticalAlign.Center)
      if (this.busy || this.fileActionStatus) {
        Row({space:8}) {
          LoadingProgress().width(16).height(16).color(ACCENT_BRAND)
          Text(this.fileActionStatus || '正在处理…').fontSize(12.5).fontColor($r('sys.color.font_secondary')).layoutWeight(1).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
        }.width('100%').padding({left:4,right:4,top:2,bottom:2}).alignItems(VerticalAlign.Center)
      }
      if (this.issue) { Text(this.issue).fontSize(13).fontColor(ACCENT_ORANGE) }
      if (/\.(md|markdown)$/i.test(this.openedFile) && this.preview.text !== undefined && !this.inlineMatches) {
        Row({space:8}) {
          this.small(this.reading ? '✓ 阅读' : '阅读', () => { this.prepareReader(); this.reading=true; })
          this.small(this.reading ? '源码' : '✓ 源码', () => { this.reading=false; })
        }.width('100%')
      } else if (/\.(html?)$/i.test(this.openedFile) && this.preview.text !== undefined && !this.inlineMatches) {
        Row({space:8}) {
          Button(this.fileActionStatus ? '正在打开…' : '用其他应用打开', {type: ButtonType.Normal})
            .height(this.isCompactLandscape() ? 34 : 38).padding({left:14,right:14})
            .fontSize(this.isCompactLandscape() ? 13 : 14).fontWeight(FontWeight.Medium)
            .fontColor('#FFFFFF').backgroundColor(ACCENT_BRAND).borderRadius(10)
            .onClick(() => { void this.actOnFile('open'); })
          this.small('下载', () => { void this.actOnFile('download'); })
        }.width('100%')
      }
      if (this.inlineMatches) {
        Text(this.searchNote || '选择匹配的文件')
        this.matchList()
      } else if (this.reading) {
        Scroll(this.readerScroller) {
          Column({space:10}) {
            ChatMarkdown({
              source: this.preview.text || '',
              cwd: this.openedRoot + (this.openedFile.includes('/') ? '/' + this.openedFile.slice(0, this.openedFile.lastIndexOf('/')) : ''),
              root: this.openedRoot,
              bodySize: this.isCompactLandscape() ? 13 : (this.effWidthVp() >= 600 ? 16 : 15),
              imageVersion: this.sentThumbVersion,
              resolveImage: (href: string): string => {
                const dir = this.openedRoot + (this.openedFile.includes('/') ? '/' + this.openedFile.slice(0, this.openedFile.lastIndexOf('/')) : '');
                return this.resolveMarkdownImage(href, dir, this.openedRoot);
              },
              openLink: (href: string) => this.run(async () => {
                if (/^https?:\/\/\S+$/i.test(href.trim())) {
                  await this.openExternalWebUrl(href);
                  return;
                }
                const dir = this.openedRoot + (this.openedFile.includes('/') ? '/' + this.openedFile.slice(0, this.openedFile.lastIndexOf('/')) : '');
                const ref = deliveryReference(href, dir, this.openedRoot);
                if (ref) await this.locate(ref, this.openedRoot);
              })
            })
          }
          .width('100%')
          .constraintSize({ maxWidth: this.effWidthVp() >= 600 ? 780 : '100%' })
          .alignItems(HorizontalAlign.Start)
          .padding({ bottom: 18 })
        }.layoutWeight(1).width('100%').align(Alignment.Top)
      } else if (this.preview.image) {
        Image(this.preview.image).width('100%').layoutWeight(1).objectFit(ImageFit.Contain)
      } else if (this.preview.text !== undefined) {
        List({scroller:this.previewScroller,initialIndex:Math.max(0,this.targetLine-1)}) {
          LazyForEach(this.sourceLines,(line:string,index:number) => {
            ListItem() {
              Row({space:10}) {
                Text(String(index+1)).fontSize(11).fontColor($r('sys.color.font_secondary')).width(40).textAlign(TextAlign.End)
                Text(line || ' ').fontFamily('monospace').fontSize(14).copyOption(CopyOptions.InApp).layoutWeight(1)
              }.width('100%').alignItems(VerticalAlign.Top).padding({top:3,bottom:3,right:6}).backgroundColor(this.targetLine===index+1 ? $r('sys.color.comp_background_tertiary') : Color.Transparent)
            }
          },(_line:string,i:number) => String(i))
        }.width('100%').layoutWeight(1)
      } else {
        Column({space:14}) {
          Image(fileIcon(this.openedFile,'file')).width(48).height(48)
          Text(this.preview.error || '').fontSize(14)
          this.small(this.fileActionStatus ? '正在打开…' : '用其他应用打开', () => { void this.actOnFile('open'); })
        }.width('100%').layoutWeight(1).justifyContent(FlexAlign.Center)
      }
    }.id('fullFilePreview').width('100%').height('100%')
     .padding({left:this.edgeLeft+12,right:this.edgeRight+12,top:this.edgeTop,bottom:this.edgeBottom})
     .backgroundColor($r('app.color.conversation_surface')).transition(TransitionEffect.move(TransitionEdge.END))
  }
  private resize(width: number, height: number): void {
    const before = this.widthVp;
    this.widthVp = width;
    if (height > 0) this.heightVp = height;
    if (this.previewing || !before || Math.abs(width-before) < 1 || !this.panel) return;
    this.presentSheet = false;
    clearTimeout(this.sheetResizeTimer);
    this.sheetResizeTimer = setTimeout(() => { this.presentSheet = true; }, 240);
  }
  @Builder
  sheetHeader() {
    Row({space:10}) {
      if (this.parentPanel()) {
        Button({type:ButtonType.Circle}) {
          SymbolGlyph($r('sys.symbol.chevron_backward'))
            .fontSize(this.isCompactLandscape() ? 16 : 18)
            .fontColor([$r('sys.color.font_primary')])
        }.id('sheetBackButton')
          .width(this.isCompactLandscape() ? 32 : 36).height(this.isCompactLandscape() ? 32 : 36)
          .padding(0).backgroundColor($r('sys.color.comp_background_tertiary'))
          .accessibilityText('返回上一页')
          .onClick(() => {
            const p = this.parentPanel();
            if (p) {
              if (this.panel === 'files' && this.pickingWorkspaceDir) this.pickingWorkspaceDir = false;
              this.switchPanel(p);
              this.issue = '';
            }
          })
      }
      Text(this.head())
        .fontSize(this.isCompactLandscape() ? 18 : 20)
        .fontWeight(FontWeight.Bold)
        .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
        .layoutWeight(1)
      Button({type:ButtonType.Circle}) {
        SymbolGlyph($r('sys.symbol.xmark'))
          .fontSize(this.isCompactLandscape() ? 14 : 15)
          .fontWeight(FontWeight.Medium)
          .fontColor([$r('sys.color.font_primary')])
      }.id('sheetCloseButton')
        .width(this.isCompactLandscape() ? 32 : 36).height(this.isCompactLandscape() ? 32 : 36)
        .padding(0).backgroundColor($r('sys.color.comp_background_tertiary'))
        .accessibilityText('关闭')
        .onClick(() => { this.closePanel(); })
    }.width('100%').alignItems(VerticalAlign.Center)
    if (this.issue) { Text(this.issue).fontSize(13).fontColor(ACCENT_ORANGE).width('100%') }
    if (this.busy) { Progress({value:0,type:ProgressType.Linear}).color($r('sys.color.font_primary')).width('100%') }
  }
  private matchingSessions(): Session[] {
    return this.catalog.filter((s: Session) => (s.summary + s.cwd + (s.conversationExcerpt || '')).includes(this.keyword));
  }
  @Builder
  restoreSheet() {
    Column({space:12}) {
      this.sheetHeader()
      TextInput({text:this.keyword,placeholder:'搜索远端会话'}).onChange((v: string) => {
        this.firstCatalogRow = 0;
        this.catalogScroller.scrollEdge(Edge.Top);
        this.keyword = v;
      })
      if (!this.busy && !this.issue && !this.matchingSessions().length) {
        Text(this.keyword ? '没有匹配的会话' : '未找到有对话内容的远端会话').fontSize(14)
      }
      List({space:12,scroller:this.catalogScroller,initialIndex:this.firstCatalogRow}) {
        ForEach(this.matchingSessions(),(s: Session) => {
          ListItem() {
            Column({space:3}) {
              Text(s.summary || s.id).fontWeight(FontWeight.Medium)
              Text(s.cwd || WORKSPACE).width('100%').wordBreak(WordBreak.BREAK_ALL).fontSize(12).fontColor($r('sys.color.font_secondary'))
            }.width('100%').alignItems(HorizontalAlign.Start).padding({left:8,right:16,top:8,bottom:8})
              .onClick(() => this.run(() => this.attach(s,false)))
          }
        },(s: Session) => s.id)
      }.id('restoreSessionList').width('100%').layoutWeight(1).scrollBar(BarState.On)
        .onScrollIndex((first:number) => { this.firstCatalogRow = Math.max(0,first); })
    }.width('100%').height('100%').alignItems(HorizontalAlign.Start).padding({left:20,right:20,top:8,bottom:12})
  }
  private displayedPath(root:string,path:string):string {
    return [root.replace(/^\/opt\/claude-code\/workspace(?=\/|$)/,'/workspace').replace(/\/$/,''),path].filter((v:string) => !!v).join('/');
  }
  @Builder
  fileList() {
    Row({space:6}) {
      if (this.canGoUpInFileList()) {
        this.backButton('返回上一级目录', () => this.run(() => this.goUpInFileList()))
      }
      if (!this.pickingWorkspaceDir) {
        TextInput({text:this.fileQuery,placeholder:'搜索项目文件'}).layoutWeight(1).enterKeyType(EnterKeyType.Search)
          .onChange((v:string) => { this.fileQuery=v; }).onSubmit(() => this.run(() => this.searchFiles()))
      } else {
        Text(this.displayedPath(this.fileRoot, this.filePath)).layoutWeight(1).fontSize(13)
          .fontColor($r('sys.color.font_secondary')).maxLines(2).wordBreak(WordBreak.BREAK_ALL)
      }
    }.width('100%').alignItems(VerticalAlign.Center)
    if (this.pickingWorkspaceDir) {
      this.primary('选定当前目录作为工作区', () => this.run(() => this.confirmPickedWorkspaceDir()))
    }
    List({scroller:this.fileScroller,initialIndex:this.firstFileRow}) {
      if (!this.pickingWorkspaceDir) {
        ListItem() {
          Text(this.displayedPath(this.fileRoot,this.filePath)).width('100%').fontSize(13).fontColor($r('sys.color.font_secondary'))
            .wordBreak(WordBreak.BREAK_ALL).padding({left:8,right:16,top:4,bottom:8})
        }
      }
      ForEach(this.fileRows,(file:FileItem) => {
        ListItem() {
          Row({space:10}) {
            Image(fileIcon(file.name,file.kind)).width(19).height(19).flexShrink(0)
            Text(file.name).fontSize(15).layoutWeight(1).wordBreak(WordBreak.BREAK_ALL)
          }.width('100%').constraintSize({minHeight:44}).padding({left:8,right:16,top:8,bottom:8})
            .opacity(this.pickingWorkspaceDir && file.kind !== 'dir' ? 0.42 : 1)
            .onClick(() => this.run(async () => {
              const path=(this.filePath ? this.filePath+'/' : '')+file.name;
              if (file.kind==='dir') await this.browse(path,false,this.fileRoot);
              else if (!this.pickingWorkspaceDir && file.kind==='file') await this.readFile(path);
            }))
        }
      },(file:FileItem) => (this.pickingWorkspaceDir ? 'pick:' : '') + this.filePath+'/'+file.kind+':'+file.name)
      if (!this.fileRows.length) {
        ListItem() {
          Row({space:8}) {
            if (this.busy) {
              LoadingProgress().width(18).height(18)
              Text('正在加载远端目录…').fontSize(14).fontColor($r('sys.color.font_secondary'))
            } else {
              Text(this.issue ? '目录加载失败' : '当前目录为空').fontSize(14).fontColor($r('sys.color.font_secondary'))
              this.small('重试', () => this.run(() => this.fileListSource === 'bound' ? this.openBoundClaudeWorkspace() : this.fileListSource === 'pick' ? this.openWorkspaceDirPicker() : this.openWorkspaceFiles()))
            }
          }.width('100%').justifyContent(FlexAlign.Center).padding({top:28,bottom:20})
        }
      }
      if (this.moreFiles) { ListItem() { this.small('载入更多', () => this.run(() => this.browse(this.filePath,true,this.fileRoot))) } }
    }.id('remoteFileList').width('100%').layoutWeight(1).scrollBar(BarState.On)
      .onScrollIndex((first:number) => { this.firstFileRow=Math.max(0,first); })
  }
  @Builder
  matchList() {
    List({scroller:this.matchScroller,initialIndex:this.firstMatchRow}) {
      ForEach(this.candidates,(c:Choice) => {
        ListItem() {
          Row({space:8}) {
            Image(fileIcon(c.path)).width(18).height(18).flexShrink(0)
            Text(this.displayedPath(c.root || this.core.projectRoot,c.path)).layoutWeight(1).fontSize(15).wordBreak(WordBreak.BREAK_ALL)
          }.width('100%').constraintSize({minHeight:44}).padding({left:8,right:16,top:8,bottom:8})
            .onClick(() => this.run(() => this.locate({root:c.root,path:c.path,line:this.candidateLine},c.root || this.core.projectRoot,false)))
        }
      },(c:Choice) => (c.root || '')+'/'+c.path)
    }.id('matchingFileList').width('100%').layoutWeight(1).scrollBar(BarState.On)
      .onScrollIndex((first:number) => { this.firstMatchRow=Math.max(0,first); })
  }
  @Builder
  logsList() {
    Row({space:6}) {
      ForEach(['ALL','WARN','ERROR'], (lv: string) => {
        Button(lv === 'ALL' ? '全部' : lv === 'WARN' ? '警告+' : '错误', {type: ButtonType.Capsule})
          .height(32).fontSize(12).fontWeight(FontWeight.Medium).padding({left:11,right:11})
          .fontColor(this.logFilter === lv ? '#FFFFFF' : $r('sys.color.font_primary'))
          .backgroundColor(this.logFilter === lv ? ACCENT_BRAND : $r('sys.color.comp_background_tertiary'))
          .onClick(() => { this.refreshLogs(lv); })
      })
      Blank()
      Button('复制', {type: ButtonType.Capsule}).height(32).fontSize(12).fontWeight(FontWeight.Medium).padding({left:11,right:11})
        .fontColor($r('sys.color.font_primary')).backgroundColor($r('sys.color.comp_background_tertiary'))
        .onClick(() => this.run(async () => {
          const n = await appLog.copyToClipboard(this.logFilter);
          this.getUIContext().getPromptAction().showToast({message: n > 0 ? ('已复制 ' + String(n) + ' 条日志') : '暂无日志可复制'});
        }))
      Button('清空', {type: ButtonType.Capsule}).height(32).fontSize(12).fontWeight(FontWeight.Medium).padding({left:11,right:11})
        .fontColor(ACCENT_ORANGE).backgroundColor($r('sys.color.comp_background_tertiary'))
        .onClick(() => { appLog.clear(); this.refreshLogs(); })
    }.width('100%').alignItems(VerticalAlign.Center)
    if (!this.logEntries.length) {
      Text('暂无运行日志').width('100%').textAlign(TextAlign.Center).fontSize(13)
        .fontColor($r('sys.color.font_secondary')).padding(24)
    } else {
      List({space:6}) {
        ForEach(this.logEntries, (entry: LogEntry) => {
          ListItem() {
            Column({space:2}) {
              Row({space:6}) {
                Text(entry.level)
                  .fontSize(10).fontWeight(FontWeight.Bold)
                  .fontColor(entry.level === 'ERROR' ? ACCENT_ORANGE : entry.level === 'WARN' ? '#D97706' : $r('sys.color.font_secondary'))
                Text('[' + entry.tag + ']').fontSize(11).fontFamily('monospace').fontColor($r('sys.color.font_secondary'))
                Blank()
                Text(entry.time).fontSize(10).fontFamily('monospace').fontColor($r('sys.color.font_secondary'))
              }.width('100%').alignItems(VerticalAlign.Center)
              Text(entry.message).fontSize(12).fontFamily('monospace').lineHeight(17)
                .fontColor($r('sys.color.font_primary')).copyOption(CopyOptions.InApp).width('100%')
            }.width('100%').padding(9).borderRadius(10).backgroundColor($r('sys.color.comp_background_tertiary'))
          }
        }, (entry: LogEntry) => String(entry.seq))
      }.id('appLogsList').width('100%')
        .height(Math.min(400, Math.max(180, Math.round(this.effHeightVp() * (this.isCompactLandscape() ? 0.48 : 0.54)))))
        .scrollBar(BarState.On)
    }
  }
  @Builder
  settingRow(value: string, index: number, checked: boolean) {
    Button({type:ButtonType.Normal}) {
      Row({space:8}) {
        Text(settingLabel(this.field,value)).fontSize(16).fontWeight(checked ? FontWeight.Medium : FontWeight.Regular)
          .fontColor(checked ? ACCENT_BRAND : this.field === 'mode' && value === 'bypassPermissions' ? '#CE443D' : $r('sys.color.font_primary'))
          .wordBreak(WordBreak.BREAK_ALL).flexShrink(1)
        if (this.field === 'effort' && value !== settingLabel('effort',value)) {
          Text(value).fontSize(13).fontColor($r('sys.color.font_secondary'))
        }
        Blank()
        if (checked) {
          SymbolGlyph($r('sys.symbol.checkmark')).fontSize(18).fontColor([ACCENT_BRAND]).flexShrink(0)
        }
      }.width('100%').constraintSize({minHeight:52}).padding({left:14,right:14,top:10,bottom:10})
    }.id('option-' + this.field + '-' + index).width('100%').padding(0).borderRadius(14)
      .backgroundColor(checked ? '#20C97552' : Color.Transparent).enabled(!this.busy)
      .accessibilityText(settingLabel(this.field,value) + (checked ? '，已选择' : ''))
      .onClick(() => {
        if (checked) { this.closePanel(); return; }
        if (this.field === 'mode') this.run(() => this.setMode(value));
        else this.run(() => this.menuAction(index));
      })
  }
  @Builder
  settingSheet() {
    Column({space:8}) {
      this.sheetHeader()
      if (this.risk) {
        Text('Claude 将跳过远端工具审批，可直接修改文件和执行命令。').fontSize(15).lineHeight(23).width('100%')
        Button('确认启用完全访问').width('100%').height(46).backgroundColor('#B73932').fontColor('#FFFFFF')
          .enabled(!this.busy).onClick(() => this.run(() => this.setMode('bypassPermissions')))
        Button('取消').width('100%').height(46).backgroundColor($r('sys.color.comp_background_tertiary'))
          .fontColor($r('sys.color.font_primary')).onClick(() => { this.risk = false; })
      } else if (this.field !== 'mode' && !this.choiceData.menu && this.issue) {
        Button('重新读取').id('settingRetry').width('100%').height(46)
          .enabled(!this.busy).onClick(() => this.openSetting(this.field))
      } else if (this.field !== 'mode' && !this.choiceData.menu) {
        Row({space:10}) {
          LoadingProgress().width(20).height(20)
          Text('正在读取远端选项…').fontSize(15).fontColor($r('sys.color.font_secondary'))
        }.height(80).width('100%').justifyContent(FlexAlign.Center)
      } else {
        Scroll() {
          Column({space:2}) {
            if (this.field === 'mode') {
              ForEach(modeChoices(this.screen),(mode:string,i:number) => {
                this.settingRow(mode,i,mode === this.screen.mode)
              },(mode:string) => mode)
            } else {
              ForEach(this.choiceData.menu?.choices || [],(label:string,i:number) => {
                this.settingRow(label,i,i === this.choiceData.menu?.checked)
              },(label:string,i:number) => String(i) + ':' + label)
            }
          }.width('100%')
        }.width('100%').scrollBar(BarState.Auto)
          .constraintSize({maxHeight:Math.max(110,Math.min(420,this.effHeightVp()*0.6))})
        if (this.field !== 'mode' && !this.choiceData.menu?.revision) {
          Button('刷新选项').id('refreshOptions').width('100%').height(42).backgroundColor(Color.Transparent)
            .fontColor(ACCENT_BRAND).enabled(!this.busy)
            .onClick(() => { this.choiceData = {}; this.run(() => this.options(this.field)); })
        }
      }
    }.id('sessionSettingSheet').width('100%').padding({left:16,right:16,top:8,bottom:18})
  }
  @Builder
  selectionSheet() {
    Column({space:8}) {
      this.sheetHeader()
      if (this.panel==='files') { this.fileList() }
      else if (this.panel==='matches') {
        if (this.searchNote) { Text(this.searchNote).fontSize(13) }
        this.matchList()
        this.small('浏览目录', () => this.run(() => this.browse(this.filePath,false,this.fileRoot || this.core.projectRoot)))
      }
    }.width('100%').height('100%').alignItems(HorizontalAlign.Start).padding({left:20,right:20,top:8,bottom:12})
  }
  @Builder
  sheetBody() {
    if (this.panel === 'manage') {
      this.restoreSheet()
    } else if (this.panel === 'choices') {
      this.settingSheet()
    } else if (this.panel==='files' || this.panel==='matches') {
      this.selectionSheet()
    } else {
      Scroll(this.sheetScroller) {
        Column({space:12}) {
          this.sheetHeader()
          this.content()
        }.width('100%').padding({left:20,right:20,top:8,bottom:12})
      }.width('100%').scrollBar(BarState.Auto)
      .onAppear(() => { if (this.sheetOffset) { const offset=this.sheetOffset; this.sheetOffset=0; setTimeout(():void => { this.sheetScroller.scrollTo({xOffset:0,yOffset:offset}); },60); } })
    }
  }
  build() {
    Stack({alignContent: Alignment.BottomStart}) {
      Web({ src: $rawfile('svg_rasterizer.html'), controller: this.mathWebCtrl })
        .width(1)
        .height(1)
        .opacity(0)
        .hitTestBehavior(HitTestMode.None)
        .javaScriptAccess(true)
        .backgroundColor(Color.Transparent)
        .onPageEnd(() => { attachMathRasterizer(this.mathWebCtrl); })
        .onConsole((event) => {
          if (event && event.message) {
            return handleMathRasterConsole(event.message.getMessage());
          }
          return false;
        })
      Column() {
        Row() {
          if (this.effWidthVp() >= 600 ? this.rail : this.workspace) { this.sidebar() }
          if (this.effWidthVp() >= 600 && this.rail) { Divider().vertical(true).color($r('sys.color.comp_divider')).height('100%') }
          if (this.effWidthVp() >= 600 || !this.workspace) { this.chat() }
        }.width('100%').layoutWeight(1)
      }.width('100%').height('100%').backgroundColor($r('app.color.conversation_surface'))
      .translate({x:this.previewing ? '-100%' : 0}).enabled(!this.previewing).accessibilityLevel(this.previewing ? 'no-hide-descendants' : 'auto')
      if (!this.panel && !this.previewing && this.bottomStatusText()) {
        Text(this.bottomStatusText())
          .id('bottomStatusNotice')
          .fontSize(this.isCompactLandscape() ? 11 : 12)
          .fontWeight(FontWeight.Medium)
          .fontColor(ACCENT_ORANGE)
          .maxLines(2)
          .textOverflow({overflow: TextOverflow.Ellipsis})
          .backgroundColor(Color.Transparent)
          .constraintSize({maxWidth: this.effWidthVp() >= 600 && this.rail ? Math.max(180, this.sidebarTotalWidth() - this.sidebarPadLeft() - 12) : '78%'})
          .margin({
            left: this.sidebarPadLeft(),
            bottom: this.bottomBarGap() + this.edgeBottom + this.bottomBarHeight() + 2
          })
          .onClick(() => { if (this.issue) this.issue = ''; })
      }
      if (this.previewing) { this.filePage() }
      if (this.showSplash) {
        Column({ space: 16 }) {
          Image($r('app.media.app_icon'))
            .width(96)
            .height(96)
            .objectFit(ImageFit.Contain)
          Text('Claude Remote')
            .fontSize(22)
            .fontWeight(FontWeight.Medium)
            .letterSpacing(0.4)
            .fontColor($r('sys.color.font_primary'))
        }
        .id('coldLaunchSplash')
        .width('100%')
        .height('100%')
        .padding({ bottom: 28 })
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .backgroundColor($r('app.color.launch_bg'))
        .opacity(this.splashOpacity)
      }
    }.width('100%').height('100%').clip(true)
    .ignoreLayoutSafeArea([LayoutSafeAreaType.SYSTEM],[LayoutSafeAreaEdge.ALL])
    .onAreaChange((_old: Area, now: Area) => { this.resize(Number(now.width), Number(now.height)); })
    .bindSheet(!this.previewing && this.panel.length > 0 && this.presentSheet,this.sheetBody(),{
      preferType:this.effWidthVp() >= 600 ? SheetType.CENTER : SheetType.BOTTOM,
      height:['manage','files','matches'].includes(this.panel) ? '80%' : SheetSize.FIT_CONTENT, dragBar:this.effWidthVp() < 600, showClose:false,
      blurStyle:BlurStyle.Thick, keyboardAvoidMode:SheetKeyboardAvoidMode.TRANSLATE_AND_SCROLL,
      onWillDismiss:(dismissSheetAction: DismissSheetAction) => {
        if (!this.presentSheet || this.previewing) return;
        this.closePanel();
        if (!this.panel) dismissSheetAction.dismiss();
      }
    })
  }
}
