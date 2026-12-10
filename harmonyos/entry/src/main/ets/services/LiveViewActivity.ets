import { common, wantAgent, WantAgent } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { image } from '@kit.ImageKit';
import { liveViewManager } from '@kit.LiveViewKit';
import { appLog } from './AppLog';

export type LiveWorkPhase = 'working' | 'thinking' | 'tool' | 'agents' | 'shells' | 'approval' | 'question' | 'finished' | 'idle';

export interface LiveViewSyncInput {
  sid: string;
  sessionTitle: string;
  phase: LiveWorkPhase;
  detail: string;
  shortTitle: string;
  actionId: string;
  startedAtMs?: number;
  stepCount: number;
  activeSubagents: number;
  activeShells?: number;
}

export interface LiveToolCopy {
  shortTitle: string;
  detail: string;
}

export function isWorkingLivePhase(phase: LiveWorkPhase): boolean {
  return phase === 'working' || phase === 'thinking' || phase === 'tool' || phase === 'agents' || phase === 'shells';
}

export function livePhaseTitle(phase: LiveWorkPhase): string {
  switch (phase) {
    case 'working': return '正在工作';
    case 'thinking': return '正在思考';
    case 'tool': return '正在执行工具';
    case 'agents': return '子代理运行中';
    case 'shells': return '后台终端运行中';
    case 'approval': return '等待审批';
    case 'question': return '等待选择';
    case 'finished': return '回合已结束';
    default: return '空闲';
  }
}

export function describeLiveTool(name?: string, rawSummary?: string, path?: string): LiveToolCopy {
  const n = (name || '').trim();
  const lower = n.toLowerCase();
  const summary = (rawSummary || '').replace(/\s+/g, ' ').trim();
  const rawFile = (path || '').trim() || summary;
  const parts = rawFile.split('/').filter((s: string) => s.length > 0);
  const fileName = parts.length > 0 ? parts[parts.length - 1] : '';
  const safeFile = fileName ? fileName.slice(0, 48) : '文件';

  if (lower === 'read') return { shortTitle: '读文件', detail: '读取 ' + safeFile };
  if (lower === 'write') return { shortTitle: '写文件', detail: '写入 ' + safeFile };
  if (lower === 'edit' || lower === 'multiedit' || lower === 'notebookedit') {
    return { shortTitle: '编辑中', detail: '编辑 ' + safeFile };
  }
  if (lower === 'grep') return { shortTitle: '搜索中', detail: summary ? '搜索 · ' + summary.slice(0, 48) : '搜索文件内容' };
  if (lower === 'glob') return { shortTitle: '搜索中', detail: summary ? '查找 · ' + summary.slice(0, 48) : '查找文件' };
  if (lower === 'websearch') return { shortTitle: '搜索中', detail: '搜索网页' };
  if (lower === 'webfetch') return { shortTitle: '联网中', detail: '读取网页' };
  if (lower === 'bash') {
    const words = summary.split(/\s+/).filter((w: string) => w.length > 0);
    const first = words.length > 0 ? words[0].toLowerCase() : '';
    const head2 = words.slice(0, 2).join(' ').toLowerCase();
    const head3 = words.slice(0, 3).join(' ').toLowerCase();
    const isTest = first === 'pytest' || first === 'jest' || first === 'vitest'
      || head2 === 'npm test' || head2 === 'swift test' || head2 === 'cargo test' || head2 === 'go test'
      || head3 === 'npm run test' || head3 === 'python -m pytest' || head3 === 'python3 -m pytest'
      || (first === 'xcodebuild' && words.indexOf('test') >= 0);
    if (isTest) return { shortTitle: '跑测试', detail: summary ? '运行测试 · ' + summary.slice(0, 42) : '运行测试' };
    const isBuild = first === 'xcodebuild' || head2 === 'swift build' || head2 === 'cargo build' || head3 === 'npm run build';
    if (isBuild) return { shortTitle: '构建中', detail: summary ? '构建项目 · ' + summary.slice(0, 42) : '构建项目' };
    return { shortTitle: '执行中', detail: summary ? '终端 · ' + summary.slice(0, 44) : '执行终端命令' };
  }
  return { shortTitle: '执行中', detail: n ? '调用 ' + n.slice(0, 40) : '正在执行工具' };
}

class LiveViewActivityService {
  private readonly liveId: number = 20261;
  private context?: common.UIAbilityContext;
  private buddyStand?: image.PixelMap;
  private buddyStride?: image.PixelMap;
  private iconsLoaded: boolean = false;
  private active: boolean = false;
  private activeSid: string = '';
  private sequence: number = 0;
  private stride: number = 0;
  private lastActionId: string = '';
  private actionStartedAtMs: number = 0;
  private lastSignature: string = '';
  private lastPushAtMs: number = 0;
  private backoffUntilMs: number = 0;
  private entitlementBlocked: boolean = false;
  private consecutiveParamErrors: number = 0;
  private lastErrorLogKey: string = '';
  private lastErrorCode: number = 0;
  private idleTimer: number = -1;
  private pendingFinishInput?: LiveViewSyncInput;
  private inFlight: Promise<void> = Promise.resolve();

  init(ctx: common.UIAbilityContext): void {
    this.context = ctx;
    void this.ensureIcons();
  }

  getLastErrorCode(): number {
    return this.lastErrorCode;
  }

  private async ensureIcons(): Promise<void> {
    if (this.iconsLoaded || !this.context) return;
    this.iconsLoaded = true;
    this.buddyStand = await this.decodeRawIcon('claude_buddy.png');
    this.buddyStride = await this.decodeRawIcon('claude_buddy_stride.png');
  }

  private async decodeRawIcon(name: string): Promise<image.PixelMap | undefined> {
    if (!this.context) return undefined;
    try {
      const bytes = await this.context.resourceManager.getRawFileContent(name);
      const copy = new Uint8Array(bytes).buffer;
      const src = image.createImageSource(copy);
      const pm = await src.createPixelMap();
      try { await src.release(); } catch { /* ignore */ }
      return pm;
    } catch (e) {
      appLog.warn('LiveView', 'Icon decode failed ' + name + ': ' + ((e as Error).message || String(e)));
      return undefined;
    }
  }

  private async buildClickAgent(sid: string): Promise<WantAgent | undefined> {
    if (!this.context) return undefined;
    try {
      const info: wantAgent.WantAgentInfo = {
        wants: [{
          bundleName: this.context.abilityInfo.bundleName,
          abilityName: this.context.abilityInfo.name,
          parameters: { 'openSid': sid }
        }],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: this.liveId,
        actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      };
      return await wantAgent.getWantAgent(info);
    } catch {
      return undefined;
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer >= 0) {
      clearTimeout(this.idleTimer);
      this.idleTimer = -1;
    }
    this.pendingFinishInput = undefined;
  }

  sync(input: LiveViewSyncInput): void {
    if (!this.context) return;
    const now = Date.now();
    if (input.phase === 'idle') {
      if (!this.active) return;
      if (this.idleTimer >= 0) return;
      const finishSnap: LiveViewSyncInput = {
        sid: input.sid || this.activeSid,
        sessionTitle: input.sessionTitle,
        phase: 'finished',
        detail: input.detail || '回合已结束',
        shortTitle: '已结束',
        actionId: 'finished',
        stepCount: input.stepCount,
        activeSubagents: 0
      };
      this.pendingFinishInput = finishSnap;
      this.idleTimer = setTimeout(() => {
        this.idleTimer = -1;
        const payload = this.pendingFinishInput;
        this.pendingFinishInput = undefined;
        if (payload && this.active) {
          this.enqueue(() => this.finishNow(payload));
        }
      }, 1500);
      return;
    }

    this.clearIdleTimer();
    if (input.phase === 'finished') {
      if (this.active) {
        this.enqueue(() => this.finishNow(input));
      }
      return;
    }

    if (this.entitlementBlocked || now < this.backoffUntilMs) return;

    const working = isWorkingLivePhase(input.phase);
    const sidChanged = Boolean(this.activeSid && input.sid !== this.activeSid);
    if (sidChanged || input.actionId !== this.lastActionId || this.actionStartedAtMs <= 0) {
      this.lastActionId = input.actionId;
      const maxAgeMs = (input.phase === 'agents' || input.phase === 'shells') ? 12 * 3600 * 1000 : 30 * 60 * 1000;
      const candidate = input.startedAtMs && input.startedAtMs > 0 && input.startedAtMs <= now + 5000 && (now - input.startedAtMs) <= maxAgeMs
        ? Math.min(input.startedAtMs, now)
        : now;
      this.actionStartedAtMs = candidate;
    }

    const activeShells = input.activeShells ?? 0;
    const sig = input.sid + '|' + input.phase + '|' + input.shortTitle + '|' + input.detail + '|' + input.sessionTitle + '|' + String(input.stepCount) + '|' + String(input.activeSubagents) + '|' + String(activeShells);
    const changed = sig !== this.lastSignature || !this.active;
    const heartbeatDue = working && this.active && (now - this.lastPushAtMs >= 6000);
    if (!changed && !heartbeatDue) return;
    if (this.active && !changed && now - this.lastPushAtMs < 1200) return;

    this.lastSignature = sig;
    this.lastPushAtMs = now;
    this.stride = working ? (this.stride + 1) % 2 : 0;

    const snapshot: LiveViewSyncInput = {
      sid: input.sid,
      sessionTitle: input.sessionTitle,
      phase: input.phase,
      detail: input.detail,
      shortTitle: input.shortTitle,
      actionId: input.actionId,
      startedAtMs: this.actionStartedAtMs,
      stepCount: input.stepCount,
      activeSubagents: input.activeSubagents,
      activeShells: activeShells
    };
    const strideFrame = this.stride;
    this.enqueue(() => this.pushActive(snapshot, strideFrame));
  }

  clear(): void {
    this.clearIdleTimer();
    this.lastSignature = '';
    this.lastActionId = '';
    this.actionStartedAtMs = 0;
    if (!this.active) return;
    const sid = this.activeSid;
    this.enqueue(() => this.stopNow(sid, 'Claude Remote', '已断开会话', 0));
  }

  async stopAll(): Promise<void> {
    this.clearIdleTimer();
    if (!this.active) return;
    await this.stopNow(this.activeSid, 'Claude Remote', '会话已关闭', 0);
  }

  private enqueue(work: () => Promise<void>): void {
    this.inFlight = this.inFlight.then(work, work);
  }

  private buildLiveView(
    input: LiveViewSyncInput,
    strideFrame: number,
    clickAgent?: WantAgent,
    keepMinutes: number = 1
  ): liveViewManager.LiveView {
    const working = isWorkingLivePhase(input.phase);
    const attention = input.phase === 'approval' || input.phase === 'question';
    const finished = input.phase === 'finished';
    const now = Date.now();
    const elapsedMs = working && input.startedAtMs && input.startedAtMs > 0
      ? Math.max(0, now - input.startedAtMs)
      : 0;
    const buddyIcon = (working && strideFrame === 1 ? this.buddyStride : this.buddyStand) || this.buddyStand;

    const titleText = (input.detail || '').trim().slice(0, 64) || livePhaseTitle(input.phase);
    const cleanSession = (input.sessionTitle || '').trim().slice(0, 40) || 'Claude Remote';
    const accentHex = attention ? '#FFF5A33D' : (finished ? '#FF4CCC8F' : '#FFE28C68');
    const activeShells = input.activeShells ?? 0;
    const shortTitle = (input.shortTitle || livePhaseTitle(input.phase)).trim().slice(0, 8) || '工作中';
    const statusLabel = input.activeSubagents > 1
      ? shortTitle + ' ×' + String(input.activeSubagents)
      : (activeShells > 1
        ? shortTitle + ' ×' + String(activeShells)
        : (input.stepCount > 0 && working ? shortTitle + ' · 第' + String(input.stepCount) + '步' : shortTitle));
    const cleanStatus = statusLabel.trim().slice(0, 40) || livePhaseTitle(input.phase);

    // HarmonyOS LiveView Kit requires all textColor values inside primary.content to be identical;
    // keep the leading session label in default color and apply a single highlight textColor.
    const contentLines: Array<liveViewManager.RichText> = [
      { text: cleanSession },
      { text: ' · ' + cleanStatus, textColor: accentHex }
    ];

    const progressVal = finished ? 100 : (attention ? 82 : Math.min(92, Math.max(15, 18 + input.stepCount * 8)));
    const layoutData: liveViewManager.ProgressLayout = {
      layoutType: liveViewManager.LayoutType.LAYOUT_TYPE_PROGRESS,
      progress: progressVal,
      color: accentHex,
      backgroundColor: '#33FFFFFF',
      indicatorType: liveViewManager.IndicatorType.INDICATOR_TYPE_UNDISPLAYED,
      lineType: liveViewManager.LineType.LINE_TYPE_NORMAL_SOLID_LINE,
      nodeIcons: []
    };

    const primaryData: liveViewManager.PrimaryData = {
      title: titleText,
      content: contentLines,
      keepTime: keepMinutes,
      layoutData: layoutData
    };
    if (clickAgent) {
      primaryData.clickAction = clickAgent;
    }
    if (buddyIcon) {
      primaryData.extensionData = {
        type: liveViewManager.ExtensionType.EXTENSION_TYPE_PIC,
        pic: buddyIcon
      };
    }

    const capsuleData: liveViewManager.TimerCapsule | liveViewManager.TextCapsule = working
      ? ({
          type: liveViewManager.CapsuleType.CAPSULE_TYPE_TIMER,
          status: 1,
          icon: buddyIcon,
          backgroundColor: '#FF2A1D18',
          content: shortTitle,
          time: elapsedMs,
          isCountdown: false,
          isPaused: false
        } as liveViewManager.TimerCapsule)
      : ({
          type: liveViewManager.CapsuleType.CAPSULE_TYPE_TEXT,
          status: 1,
          icon: buddyIcon,
          backgroundColor: attention ? '#FFB54708' : '#FF1F5C43',
          title: shortTitle,
          content: titleText.slice(0, 14)
        } as liveViewManager.TextCapsule);

    const timerConfig: liveViewManager.LiveViewTimer = {
      time: elapsedMs,
      isCountdown: false,
      isPaused: !working
    };

    const view: liveViewManager.LiveView = {
      id: this.liveId,
      event: 'TIMER',
      sequence: this.sequence,
      isMute: !attention && !finished,
      timer: timerConfig,
      liveViewData: {
        primary: primaryData,
        capsule: capsuleData
      }
    };
    return view;
  }

  private async pushActive(input: LiveViewSyncInput, strideFrame: number): Promise<void> {
    if (!this.context || this.entitlementBlocked || Date.now() < this.backoffUntilMs) return;
    try {
      const enabled = await liveViewManager.isLiveViewEnabled();
      if (!enabled) {
        this.lastErrorCode = 1003500004;
        this.backoffUntilMs = Date.now() + 300_000;
        const key = 'disabled:1003500004';
        if (this.lastErrorLogKey !== key) {
          this.lastErrorLogKey = key;
          appLog.warn('LiveView', 'System live view switch is off (1003500004)');
        }
        return;
      }
    } catch (e) {
      const err = e as BusinessError;
      this.handleLiveViewError('isLiveViewEnabled', err);
      return;
    }

    await this.ensureIcons();
    const clickAgent = await this.buildClickAgent(input.sid);

    if (!this.active) {
      this.sequence = 1;
      const view = this.buildLiveView(input, strideFrame, clickAgent, 1);
      try {
        await liveViewManager.startLiveView(view);
        this.active = true;
        this.activeSid = input.sid;
        this.lastErrorCode = 0;
        this.consecutiveParamErrors = 0;
        this.lastErrorLogKey = '';
        appLog.info('LiveView', 'Started liveView phase=' + input.phase + ' sid=' + input.sid.slice(0, 8));
      } catch (e) {
        const err = e as BusinessError;
        if (err.code === 1003500006) {
          // LiveView already exists from an earlier session; adopt via updateLiveView.
          this.active = true;
          this.activeSid = input.sid;
          this.sequence += 1;
          view.sequence = this.sequence;
          try {
            await liveViewManager.updateLiveView(view);
            this.lastErrorCode = 0;
            this.consecutiveParamErrors = 0;
            this.lastErrorLogKey = '';
          } catch (e2) {
            this.handleLiveViewError('updateAfterExists', e2 as BusinessError);
          }
          return;
        }
        this.handleLiveViewError('startLiveView', err);
      }
      return;
    }

    this.sequence += 1;
    const view = this.buildLiveView(input, strideFrame, clickAgent, 1);
    try {
      await liveViewManager.updateLiveView(view);
      this.activeSid = input.sid;
      this.lastErrorCode = 0;
      this.consecutiveParamErrors = 0;
      this.lastErrorLogKey = '';
    } catch (e) {
      const err = e as BusinessError;
      if (err.code === 1003500009 || err.code === 1003500010) {
        // User swiped away or system ended it; restart cleanly next tick.
        this.active = false;
        this.sequence = 0;
        return;
      }
      this.handleLiveViewError('updateLiveView', err);
    }
  }

  private async finishNow(input: LiveViewSyncInput): Promise<void> {
    if (!this.active) return;
    await this.stopNow(input.sid || this.activeSid, input.sessionTitle, input.detail || '回合已结束', 1);
  }

  private async stopNow(sid: string, sessionTitle: string, detail: string, keepMinutes: number): Promise<void> {
    if (!this.active) return;
    await this.ensureIcons();
    const clickAgent = await this.buildClickAgent(sid);
    this.sequence += 1;
    const view = this.buildLiveView({
      sid: sid,
      sessionTitle: sessionTitle,
      phase: 'finished',
      detail: detail,
      shortTitle: '已结束',
      actionId: 'finished',
      stepCount: 0,
      activeSubagents: 0
    }, 0, clickAgent, keepMinutes);
    this.active = false;
    this.activeSid = '';
    this.lastSignature = '';
    this.lastActionId = '';
    this.actionStartedAtMs = 0;
    try {
      await liveViewManager.stopLiveView(view);
      appLog.info('LiveView', 'Stopped liveView detail=' + detail.slice(0, 32));
    } catch (e) {
      const err = e as BusinessError;
      if (err.code !== 1003500009 && err.code !== 1003500010) {
        this.handleLiveViewError('stopLiveView', err);
      }
    }
  }

  private handleLiveViewError(op: string, err: BusinessError): void {
    const code = typeof err.code === 'number' ? err.code : -1;
    const msg = err.message || String(err);
    this.lastErrorCode = code;
    const logKey = op + ':' + String(code) + ':' + msg;
    const shouldLog = this.lastErrorLogKey !== logKey;
    this.lastErrorLogKey = logKey;
    if (code === 1003500005) {
      // AGC LiveView entitlement not active yet; stop retrying for this launch to avoid log spam.
      this.entitlementBlocked = true;
      this.backoffUntilMs = Date.now() + 24 * 3600_000;
      if (shouldLog) {
        appLog.info('LiveView', op + ' disabled until AGC LiveView entitlement is enabled (1003500005)');
      }
    } else if (code === 1003500004) {
      this.backoffUntilMs = Date.now() + 300_000;
      if (shouldLog) {
        appLog.warn('LiveView', op + ' live view disabled (1003500004): ' + msg);
      }
    } else if (code === 1003500008) {
      this.backoffUntilMs = Date.now() + 10_000;
      if (shouldLog) {
        appLog.warn('LiveView', op + ' rate limited (1003500008)');
      }
    } else if (code === 401) {
      this.consecutiveParamErrors += 1;
      const delayMs = this.consecutiveParamErrors >= 3 ? 1_800_000 : (this.consecutiveParamErrors === 2 ? 300_000 : 60_000);
      this.backoffUntilMs = Date.now() + delayMs;
      if (shouldLog) {
        appLog.warn('LiveView', op + ' failed code=401 msg=' + msg);
      }
    } else {
      this.backoffUntilMs = Date.now() + 30_000;
      if (shouldLog) {
        appLog.warn('LiveView', op + ' failed code=' + String(code) + ' msg=' + msg);
      }
    }
  }
}

export const liveViewActivity = new LiveViewActivityService();
