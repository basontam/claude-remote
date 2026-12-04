import { CHAT_BODY_SIZE, ChatMarkdown } from '../components/ChatMarkdown';
import { Attachment, AttachmentMessage, pickAttachments, selectedName, messageWithAttachments, attachmentMessage, cacheThumbnail } from '../services/Attachments';
import { FileRef, Choice, deliveryReference, fileLabel, messageFileLink, messageFiles, attachmentFiles, ReadBlock, markdownBlocks } from '../desktop/references';
import { fileAction, galleryImage, officeFile } from '../services/FileActions';
import { PreviewLines } from '../services/PreviewLines';
import { conversationRows, parseTerminalPromptLines, Question, QuestionAction, Option, Message } from '../desktop/interactions';
import { newItem, restoreQueue, QueuedItem, prepareGuide, reconcileGuides, withGuideState } from '../services/Outbox';
import { fileIcon } from '../services/FileType';
import { FrameCallback } from '@kit.ArkUI';
import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { validateMessage, writablePrompt, Remote, Page, Host, Identity, Session, Approval, Screen, WORKSPACE, CLAUDE_WORKSPACE, ControlData, FileItem, FilePreview, SessionConflict } from '../services/Remote';
import { ProcessInstance } from '../desktop/sessionProtocol';

interface MessageFileCache {body:string;cwd:string;path?:string;refs:FileRef[]}
interface ReaderState {path:string;root:string;preview:FilePreview;line:number;reading:boolean;offset:number}
interface UsageMeter { label:string; percent:number }
interface HistoryPageSize { rows:number; turns:number }

class HistoryLayoutFrame extends FrameCallback {
  private readonly done:() => void;
  constructor(done:() => void) { super(); this.done=done; }
  onIdle():void { this.done(); }
}

@Component
struct MacWorkMotion {
  @Prop marker: string = '';
  @Prop tint: string = '#C97552';
  @State activePhase: boolean = false;
  private pulseTimer: number = -1;

  aboutToAppear(): void {
    this.pulseTimer = setInterval(() => {
      try {
        this.getUIContext().animateTo({ duration: 460, curve: Curve.EaseInOut }, () => {
          this.activePhase = !this.activePhase;
        });
      } catch {
        this.activePhase = !this.activePhase;
      }
    }, 520);
  }

  aboutToDisappear(): void {
    if (this.pulseTimer >= 0) {
      clearInterval(this.pulseTimer);
      this.pulseTimer = -1;
    }
  }

  build() {
    Row() {
      Text('›')
        .fontSize(13)
        .fontWeight(FontWeight.Bold)
        .fontColor(this.tint)
        .translate({ x: this.activePhase ? 1.5 : 0 })
      Rect()
        .width(5)
        .height(1.8)
        .radius(1)
        .fill(this.tint)
        .opacity(this.activePhase ? 0.22 : 1)
        .margin({ left: 1.5, top: 4.5 })
    }
    .id(this.marker)
    .width(20)
    .height(16)
    .borderRadius(4)
    .border({ width: 1.3, color: this.tint })
    .justifyContent(FlexAlign.Center)
    .alignItems(VerticalAlign.Center)
    .flexShrink(0)
    .accessibilityLevel('no')
  }
}

@Component
struct ConnectionLabel {
  @Prop online:boolean = false;
  @Prop label:string = '';
  @Prop prefix:string = '';
  @Prop labelSize:number = 12;
  @Prop marker:string = '';
  build() {
    Row({space:5}) {
      if (this.prefix) { Text(this.prefix).fontSize(this.labelSize).maxLines(1).fontColor($r('sys.color.font_secondary')).flexShrink(1) }
      if (this.online) { Circle().id(this.marker).width(7).height(7).fill('#2A8668').flexShrink(0).accessibilityLevel('no') }
      Text(this.label).fontSize(this.labelSize).maxLines(1).fontColor($r('sys.color.font_secondary'))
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
  @StorageProp('edgeTop') edgeTop: number = 0;
  @StorageProp('edgeBottom') edgeBottom: number = 0;
  @StorageProp('edgeLeft') edgeLeft: number = 0;
  @StorageProp('edgeRight') edgeRight: number = 0;
  @StorageProp('folded') folded: boolean = false;
  @StorageProp('appResumeSeq') @Watch('onAppResume') appResumeSeq: number = 0;
  @State widthVp: number = 0;
  @State heightVp: number = 0;
  @State rail: boolean = true;
  private readonly restingComposerHeight: number = 50;
  @State presentSheet: boolean = true;
  private sheetResizeTimer: number = -1;
  @State workspace: boolean = true;
  @State panel: string = '';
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
  @State keyword: string = '';
  @State catalog: Session[] = [];
  private catalogScroller: Scroller = new Scroller();
  private firstCatalogRow: number = 0;
  @State saved: Session[] = [];
  @State sidebarTarget?: Session = undefined;
  @State selected: string = '';
  @State titleText: string = '';
  @State messages: Message[] = [];
  @State liveWorkRow?: Message = undefined;
  @State approvals: Approval[] = [];
  @State live: boolean = false;
  @State connecting: boolean = false;
  @State ready: boolean = false;
  @State busy: boolean = false;
  @State issue: string = '';
  private refreshError:string = '';
  @State draft: string = '';
  @State queue: QueuedItem[] = [];
  @State attachments:Attachment[]=[];
  @State activeAttachment?:Attachment=undefined;
  private parsedAttachments:Map<string,AttachmentMessage>=new Map();
  @State uploading:string='';
  @State uploadBytes:number=0;
  private uploadId:string='';
  private stopUploads:boolean=false;
  @State chosenQueueId: string = '';
  @State question?: Question = undefined;
  @State answerDraft: string = '';
  @State foldWork: boolean = true;
  private records: Message[] = [];
  private sentEchoes: Message[] = [];
  @State earlierBoundary: number = 0;
  @State loadingEarlier: boolean = false;
  @State earlierError: string = '';
  private firstChatItem: number = 0;
  private lastChatItem: number = 0;
  private chatHeight: number = 0;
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
  @State exclusive: boolean = false;
  @State conflict?: SessionConflict = undefined;
  @State confirmConflictAction: boolean = false;
  private autoDetachNextAt: number = 0;
  private timer: number = -1;
  private bgKeepaliveTimer: number = -1;
  private polling: boolean = false;
  private idleCallback?: () => void;
  private connectPromise?: Promise<boolean> = undefined;
  private resumePromise?: Promise<boolean> = undefined;
  private scroller: Scroller = new Scroller();
  private hostId(h: Host): string { return JSON.stringify([h.address, h.port, h.user]); }
  private storage(k: string): string { return this.hostId(this.host) + '-' + k; }
  aboutToAppear(): void {
    this.devices = JSON.parse(this.core.get('hosts') || '[]') as Host[];
    const current = this.core.get('current');
    const h = this.devices.find((v: Host) => this.hostId(v) === current) || this.devices[0];
    if (h) this.choose(h);
    this.deviceKey = JSON.parse(this.core.get('key') || '{"id":"","publicKey":""}') as Identity;
    this.foldWork = this.core.get('foldWork') !== 'off';
    this.rail = this.core.get('rail') !== 'closed';
    this.startPolling();
    if (this.host.pin && this.deviceKey.id) {
      this.ensureHostConnected(false, true);
    }
  }
  private startPolling(): void {
    this.stopBgKeepalive();
    if (this.timer < 0) this.timer = setInterval(() => {
      if (this.busy || this.polling) return;
      if (!this.live) {
        if (this.host.pin && this.deviceKey.id && !this.connecting && !this.panel) {
          this.ensureAliveAfterResume();
        }
        return;
      }
      if (this.selected && this.selected === this.core.sid && this.core.identity && (!this.panel || this.panel==='usage') && !this.previewing) this.refresh();
      else if (this.conflict && this.selected === this.conflict.session.id && !this.panel && !this.previewing) this.pollConflict();
      else this.checkLink();
    }, 2400);
  }
  private startBgKeepalive(): void {
    if (this.bgKeepaliveTimer >= 0) return;
    this.bgKeepaliveTimer = setInterval(() => {
      if (!this.live || this.polling || this.busy) return;
      this.core.keepalive().catch((): boolean => false);
    }, 15000);
  }
  private stopBgKeepalive(): void {
    if (this.bgKeepaliveTimer >= 0) {
      clearInterval(this.bgKeepaliveTimer);
      this.bgKeepaliveTimer = -1;
    }
  }
  private async ensureHostConnected(preserveCursor: boolean = false, silent: boolean = false): Promise<boolean> {
    if (!this.host.pin || !this.deviceKey.id) return false;
    if (await this.core.online().catch((): boolean => false)) {
      this.live = true;
      return true;
    }
    if (this.connectPromise) return this.connectPromise;
    const targetHost = this.host;
    const targetKey = this.deviceKey;
    const targetId = this.hostId(targetHost);
    this.connecting = true;
    this.connectPromise = (async (): Promise<boolean> => {
      try {
        await this.core.connect(targetHost, targetKey, preserveCursor);
        if (this.hostId(this.host) === targetId) {
          this.live = true;
          if (this.issue === this.refreshError) this.issue = '';
        }
        return this.hostId(this.host) === targetId;
      } catch (e) {
        if (!silent && this.hostId(this.host) === targetId) {
          this.issue = (e as Error).message || 'SSH 自动连接失败';
        }
        return false;
      } finally {
        this.connecting = false;
        this.connectPromise = undefined;
      }
    })();
    return this.connectPromise;
  }
  private async reattachInPlace(s: Session): Promise<boolean> {
    try {
      await this.core.open(s, false, true);
      if (this.selected !== s.id) return false;
      this.conflict = undefined;
      this.confirmConflictAction = false;
      this.autoDetachNextAt = 0;
      this.ready = true;
      this.fileRoot = this.core.projectRoot;
      return true;
    } catch {
      const detected = this.core.lastConflict;
      if (detected && detected.session.id === s.id && this.selected === s.id) {
        this.conflict = detected;
        this.ready = false;
        this.exclusive = false;
      }
      return false;
    }
  }
  private ensureAliveAfterResume(): Promise<boolean> {
    if (this.resumePromise) return this.resumePromise;
    this.resumePromise = (async (): Promise<boolean> => {
      if (!this.host.pin || !this.deviceKey.id) return false;
      try {
        const sshOk = await this.core.keepalive();
        if (sshOk) {
          this.live = true;
          if (this.selected && !this.core.boundTo(this.selected)) {
            const target = this.saved.find((item: Session) => item.id === this.selected) || this.conflict?.session;
            if (target) await this.reattachInPlace(target);
          }
          if (this.selected && this.core.boundTo(this.selected) && !this.polling && !this.busy && (!this.panel || this.panel === 'usage') && !this.previewing) {
            await this.refresh();
          }
          return true;
        }
        const reconnected = await this.ensureHostConnected(!!this.selected, true);
        if (!reconnected) return false;
        if (this.selected) {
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
      this.startPolling();
      this.ensureAliveAfterResume();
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
      if (follow && page.events.length) this.scroller.scrollEdge(Edge.Bottom);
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
    const owner=this.core.owner;
    const online=await this.core.keepalive();
    if (!online && owner===this.core.owner) {
      if (this.host.pin && this.deviceKey.id) {
        const recovered = await this.ensureAliveAfterResume();
        if (recovered) return;
      }
      this.live=false; this.meters=[]; this.ready=false; this.exclusive=false; this.question=undefined; this.approvals=[];
    }
  }
  onPageHide(): void {
    if (this.timer >= 0) { clearInterval(this.timer); this.timer = -1; }
    this.startBgKeepalive();
  }
  onPageShow(): void {
    this.startPolling();
    if (this.host.pin && this.deviceKey.id) {
      this.ensureAliveAfterResume();
    }
  }
  aboutToDisappear(): void {
    if (this.timer >= 0) { clearInterval(this.timer); this.timer = -1; }
    this.stopBgKeepalive();
  }
  onBackPress(): boolean {
    if (this.busy) return true;
    if (this.sidebarTarget) { this.sidebarTarget=undefined; return true; }
    if (this.previewing) { this.closePreview(); return true; }
    if (this.panel) { this.closePanel(); return true; }
    if (!this.workspace && this.widthVp < 600) { this.workspace = true; return true; }
    return false;
  }
  private dismiss(): void { this.panel = ''; this.issue = ''; this.password = ''; }
  private choose(h: Host): void {
    this.meters=[]; this.host = h; this.saved = JSON.parse(this.core.get(this.storage('sessions')) || '[]') as Session[];
    this.live = false; this.ready = false; this.selected = ''; this.titleText = ''; this.messages = []; this.liveWorkRow = undefined; this.sentEchoes=[]; this.earlierError = '';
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
      if (this.polling) await new Promise<void>((resolve) => { this.idleCallback = resolve; });
      await job();
    } catch (e) { this.issue = (e as Error).message || String(e); }
    finally { this.busy = false; }
  }
  private async refresh(snapshot?:ControlData): Promise<void> {
    this.polling = true;
    try {
      const page = await this.core.messages();
      const next=reconcileGuides(this.queue,page.events,page.identity,this.core.identity);
      if (next!==this.queue) { this.queue=next; await this.saveQueue(); }
      const follow = !this.messages.length || (!(this.widthVp<600 && this.workspace) && this.scroller.isAtEnd());
      this.applyLivePage(page);
      let data = snapshot || await this.core.control('read');
      if (this.issue===this.refreshError) this.issue='';
      this.refreshError='';
      this.ready = true; this.screen = data.view || {}; this.exclusive = data.exclusive === true;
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
      const question = data.promptLines ? parseTerminalPromptLines(data.promptLines) : undefined;
      if (question?.id !== this.question?.id) this.answerDraft = '';
      this.question = question;
      this.updateRows();
      if (follow && page.events.length) this.scroller.scrollEdge(Edge.Bottom);
      const usage = data.sample;
      const measured = (usage?.sample_ts || 0) * 1000;
      const now = Date.now();
      if (usage && usage.sid === this.selected && measured >= (data.quotaStartedAt || now) && measured <= now + 5000) {
        const values:UsageMeter[]=[];
        this.addMeter(values,'上下文',usage.ctx?.used_pct);
        this.addMeter(values,'5 小时额度',usage.limits?.five_hour?.used_pct);
        this.addMeter(values,'7 天额度',usage.limits?.seven_day?.used_pct);
        this.meters=values;
      } else this.meters=[];
      this.approvals = this.screen.pendingApprovalCount ? (await this.core.control('approval-read')).approvals || [] : [];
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
      const dropped = /SSH|断开|已结束|已切换|已更换|读取中断|写入中断/.test(msg);
      if (dropped && this.host.pin && this.deviceKey.id && !this.resumePromise) {
        this.polling = false;
        this.idleCallback?.();
        this.idleCallback = undefined;
        const recovered = await this.ensureAliveAfterResume();
        if (recovered) return;
      }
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
  private async attach(s: Session, create: boolean, keepComposer: boolean = false): Promise<void> {
    const sameSession = this.selected === s.id;
    const savedDraft = this.draft;
    const savedAttachments = this.attachments;
    try { await this.core.open(s, create); }
    catch (e) {
      const detected = this.core.lastConflict;
      if (detected && detected.session.id === s.id) {
        this.conflict = detected;
        this.confirmConflictAction = false;
        this.ready = false; this.exclusive = false; this.meters = []; this.screen = {}; this.approvals = []; this.question = undefined;
        if (!sameSession) {
          this.records = []; this.sentEchoes = []; this.earlierBoundary = 0; this.firstChatItem = 0; this.overrides = {};
          this.messages = []; this.parsedAttachments.clear(); this.refCache.clear();
          this.attachments = JSON.parse(this.core.get(this.storage('attachments-' + s.id)) || '[]') as Attachment[];
          this.draft = this.core.get(this.storage('draft-' + s.id));
          this.queue = restoreQueue(this.core.get(this.storage('queue-' + s.id)));
        }
        this.selected = s.id; this.titleText = s.summary || '会话';
        this.saved = [s].concat(this.saved.filter((item: Session) => item.id !== s.id));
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
    this.conflict = undefined; this.confirmConflictAction = false; this.autoDetachNextAt = 0;
    this.ready=false; this.exclusive=false; this.meters=[]; this.screen={}; this.approvals=[];
    this.fileRoot = this.core.projectRoot; this.refCache.clear();
    this.records = []; this.sentEchoes=[]; this.earlierBoundary = 0; this.earlierError = ''; this.firstChatItem = 0; this.overrides = {}; this.question = undefined;
    this.selected = s.id; this.titleText = s.summary || '会话'; this.messages = []; this.liveWorkRow = undefined;
    this.parsedAttachments.clear();
    if (keepComposer && sameSession) {
      this.draft = savedDraft;
      this.attachments = savedAttachments;
    } else {
      this.attachments=JSON.parse(this.core.get(this.storage('attachments-' + s.id)) || '[]') as Attachment[];
      this.draft = this.core.get(this.storage('draft-' + s.id));
    }
    this.queue = restoreQueue(this.core.get(this.storage('queue-' + s.id)));
    this.saved = [s].concat(this.saved.filter((item: Session) => item.id !== s.id));
    await this.core.save(this.storage('sessions'), JSON.stringify(this.saved));
    this.ready = true; this.workspace = false; this.dismiss(); await this.refresh();
    if (!this.messages.length && !this.liveWorkRow && this.earlierBoundary > 0) {
      await this.loadEarlierInternal();
    }
    await this.restoreDraftThumbnails();
  }
  private async toggle(): Promise<void> {
    if (this.widthVp < 600) { this.workspace = !this.workspace; return; }
    this.rail = !this.rail; await this.core.save('rail', this.rail ? 'open' : 'closed');
  }
  private async pairing(): Promise<void> {
    const h: Host = {name: this.nameValue.trim() || this.addr.trim(), address: this.addr.trim(), port: this.port, user: this.user.trim(), pin: ''};
    const fp = await this.core.probe(h);
    const known = this.devices.find((v: Host) => this.hostId(v) === this.hostId(h));
    if (known && known.pin && known.pin !== fp) throw Error('服务器指纹与已信任的记录不符，连接已停止');
    await this.core.close(); this.choose(known || h); this.fingerprint = fp;
    this.panel = known?.pin ? 'keys' : 'trust';
  }
  private async connect(): Promise<void> {
    await this.core.connect(this.host, this.deviceKey); this.live = true;
    const action=this.afterPairing; this.afterPairing='';
    this.dismiss(); this.workspace = true;
    if (action) await this.sessionPanel(action);
  }
  private addMeter(values:UsageMeter[],label:string,pct?:number):void {
    if (typeof pct==='number' && pct>=0 && pct<=100) values.push({label:label,percent:pct});
  }
  private refs(m:Message):FileRef[] {
    const body=this.bodyOf(m).body, cwd=m.cwd || this.core.root;
    const cached = this.refCache.get(m.id);
    if (cached && cached.body===body && cached.cwd===cwd && cached.path===m.path) return cached.refs;
    const refs = messageFiles(body,cwd,this.core.projectRoot,m.path);
    this.refCache.set(m.id,{body:body,cwd:cwd,path:m.path,refs:refs});
    return refs;
  }
  private attachmentRefs(m:Message):FileRef[] {
    return m.kind === 'assistant' ? attachmentFiles(this.refs(m)) : [];
  }
  private async openRemoteFiles():Promise<void> {
    const preferred = this.core.projectRoot === WORKSPACE ? CLAUDE_WORKSPACE : this.core.projectRoot;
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
    const note=await fileAction(this.core,action,this.openedFile,this.openedRoot);
    if (note) this.getUIContext().getPromptAction().showToast({message:note});
  }
  private async options(field: string, adoptOnly:boolean=false): Promise<void> {
    try {
      this.choiceData = await this.core.control('open', {'field':field,'adoptOnly':adoptOnly});
    } catch (e) {
      this.dismiss();
      await this.refresh();
      if (this.screen.openMenuField) this.issue = '远端选项仍打开，可在会话中继续选择。';
      else if (!adoptOnly) throw Error((e as Error).message);
      return;
    }
    this.field = field; this.panel = 'choices';
  }
  private async menuAction(i: number): Promise<void> {
    const data = this.choiceData; const menu = data.menu;
    if (!menu?.revision) throw Error('远端选项已过期');
    const args: Record<string,Object> = {'field':this.field,'revision':menu.revision};
    if (i >= 0) {
      args['index'] = i; args['expectedLabel'] = menu.choices[i]; args['totalChoices'] = menu.choices.length;
      if (menu.modelTypes && menu.modelTypes.length > i) args['expectedModelType'] = menu.modelTypes[i];
      if (data.navIndices) args['targetNav'] = data.navIndices[i];
      if (data.totalNav) args['totalNav'] = data.totalNav;
    }
    if (data.priorReceipt) args['priorReceipt'] = data.priorReceipt;
    let snapshot: ControlData | undefined = undefined;
    try {
      args['includeSnapshot'] = i >= 0;
      const result = await this.core.control(i >= 0 ? 'apply' : 'cancel',args);
      if (i >= 0 && this.field === 'effort' && result.receipt !== menu.choices[i]) throw Error('推理强度回执不匹配');
      snapshot = result.snapshot;
    } catch (e) {
      this.dismiss();
      await this.refresh();
      if (this.screen.openMenuField) this.issue = '远端选项已变化，请继续选择。';
      else this.issue = '选项操作未确认。' + (this.ready && this.screen.phase === 'idle' ? '请重新打开选项核对。' : (e as Error).message);
      return;
    }
    this.dismiss(); await this.refresh(snapshot);
  }
  private modeName(mode: string): string {
    const modes: Record<string,string> = {'default':'默认','manual':'手动审批','acceptEdits':'接受编辑','plan':'计划','auto':'自动','bypassPermissions':'完全访问','dontAsk':'免询问'};
    return modes[mode] || '权限';
  }
  private async setMode(mode: string): Promise<void> {
    if (mode === 'bypassPermissions' && !this.risk) { this.risk = true; return; }
    await this.core.control('set-mode',{'targetMode':mode,'expectedMode':this.screen.mode || '', 'confirmedHighRisk':this.risk && mode === 'bypassPermissions'});
    this.risk = false; this.dismiss(); await this.refresh();
  }
  private closePanel(): void {
    if (this.busy) return;
    if (this.panel === 'choices') { this.run(async () => { await this.menuAction(-1); }); return; }
    this.afterPairing=''; this.risk = false; this.dismiss();
  }
  private async selectSaved(s:Session):Promise<void> {
    if (this.live) await this.checkLink();
    if (this.live && this.ready && this.selected===s.id) { this.workspace=false; return; }
    this.sidebarTarget=s;

  }
  private async resumeSaved(s:Session, keepComposer: boolean = false):Promise<void> {
    if (!(await this.core.online())) {
      this.live=false;
      if (!this.host.pin || !this.deviceKey.id) throw Error('此主机缺少已保存的配对信息，请在设置中检查设备密钥');
      const ok = await this.ensureHostConnected(false, false);
      if (!ok) throw Error(this.issue || 'SSH 连接失败');
    }
    await this.attach(s,false,keepComposer);
  }
  private async ensureSessionBound(): Promise<boolean> {
    if (this.live && this.core.boundTo(this.selected)) return true;
    const target = this.conflict?.session || this.saved.find((item: Session) => item.id === this.selected);
    if (!target) throw Error('请先选择或接回会话');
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
    if (this.core.sid===s.id) await this.core.detach();
    const next=this.saved.filter((item:Session) => item.id!==s.id);
    await this.core.save(this.storage('sessions'),JSON.stringify(next));
    this.saved=next;
    if (this.selected===s.id) {
      this.meters=[]; this.ready=false; this.selected=''; this.titleText=''; this.exclusive=false;
      this.conflict=undefined; this.confirmConflictAction=false;
      this.records=[]; this.messages=[]; this.liveWorkRow=undefined; this.queue=[]; this.attachments=[]; this.earlierBoundary=0; this.earlierError=''; this.sentEchoes=[];
      this.screen={}; this.question=undefined; this.approvals=[]; this.draft=''; this.workspace=true;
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
  }
  private applyLivePage(page:Page):void {
    if (page.reset) {
      this.sentEchoes=[];
      this.records=[]; this.refCache.clear(); this.parsedAttachments.clear(); this.earlierBoundary=0;
    }
    if (page.before!==undefined) this.earlierBoundary=page.before;
    if (page.events.length) {
      for (const m of page.events) {
        if (m.kind!=='user' || m.logOffset===undefined) continue;
        const index=this.sentEchoes.findIndex((echo:Message) => (m.historyText ?? m.text).replace(/\r\n?/g,'\n')===echo.text && m.logOffset! >= (echo.logOffset ?? 0));
        if (index>=0) this.sentEchoes.splice(index,1);
      }
      this.records=this.records.concat(page.events);
    }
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
    const startIdx = Math.max(0, this.firstChatItem - (this.earlierBoundary > 0 ? 1 : 0));
    for (let i = startIdx; i < this.messages.length; i++) {
      const k = this.messages[i].kind;
      if (k === 'user' || k === 'assistant' || k === 'command-divider') return this.messages[i].id;
    }
    return this.messages[startIdx]?.id;
  }
  private async loadEarlierInternal(): Promise<void> {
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
    const size = this.historyPageSize();
    const turns = Math.min(12, Math.max(4, size.turns));
    const oldRowCount = this.messages.length;
    const seen = new Set<string>(this.records.map((m: Message) => m.id));
    let added: Message[] = [];
    let fetchError: string = '';
    for (let round = 0; round < 2 && before > 0; round++) {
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
          this.screen.backgroundTasks || ''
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
      this.updateRows();
      await this.historyLayout();
      if (anchor) {
        const index = this.messages.findIndex((m: Message) => m.id === anchor);
        if (sid === this.selected && index >= 0) {
          this.scroller.scrollToIndex(index + (before > 0 ? 1 : 0), false, ScrollAlign.START);
          await this.historyLayout();
          if (this.chatHeight > 0) {
            this.scroller.scrollBy(0, -Math.min(140, this.chatHeight / 4));
            await this.historyLayout();
          }
        }
      }
    } else if (fetchError) {
      this.earlierError = fetchError;
      throw Error(fetchError);
    }
  }
  private async loadEarlier():Promise<void> {
    if (this.historyInFlight) return;
    if (this.busy || !this.earlierBoundary) {
      setTimeout(() => { this.loadingEarlier = false; }, 0);
      return;
    }
    this.historyInFlight = true;
    this.loadingEarlier = true;
    this.earlierError = '';
    try {
      await this.run(async () => {
        await this.loadEarlierInternal();
      });
    } finally {
      this.historyInFlight = false;
      this.loadingEarlier = false;
    }
  }
  private async openMessageLink(url:string,m:Message):Promise<void> {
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
    const rows = conversationRows(this.records, this.isConversationActive(), this.foldWork, this.overrides, this.screen.backgroundTasks || '');
    let liveRow: Message | undefined = undefined;
    if (rows.length > 0 && (rows[rows.length - 1].kind === 'live-work' || rows[rows.length - 1].kind === 'live-agents')) {
      liveRow = rows.pop();
    }
    for (const item of this.queue) {
      if (!item.guide) continue;
      const echo:Message={id:'guide-'+item.id,kind:'user',text:item.text};
      const index=rows.findIndex((m:Message) => m.logOffset!==undefined && m.logOffset >= (item.offset ?? Infinity));
      rows.splice(index<0 ? rows.length : index,0,echo);
    }
    this.liveWorkRow = liveRow;
    this.messages = rows.concat(this.sentEchoes);
  }
  private async respond(action: QuestionAction): Promise<void> {
    const prompt = this.question;
    if (!prompt || !this.exclusive || this.approvals.length) throw Error('当前问题已变化');
    try { await this.core.answer(prompt,action,this.screen.generation || ''); }
    finally { await this.refresh(); }
  }
  private async saveQueue(): Promise<void> {
    await this.core.save(this.storage('queue-' + this.selected),JSON.stringify(this.queue));
  }
  private async guide(): Promise<void> {
    const item = this.queue.find((v: QueuedItem) => v.id === this.chosenQueueId);
    if (this.queue.some((v:QueuedItem) => !!v.guide) || !item || item.uncertain) throw Error('请先核对这条消息的远端回执');
    if (/^[!/]/.test(item.text.trimStart()) || item.text !== item.text.trim() || /[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(item.text)) throw Error('这条消息只支持普通排队');
    const state = await this.core.control('read');
    if (!state.exclusive || state.view?.phase !== 'busy' || state.view?.nativeInput !== 'busy' || !state.view?.sendNow || !state.view?.generation) throw Error('当前运行状态不支持引导，消息已保留在队列');
    const page=await this.core.messages();
    this.applyLivePage(page);
    if (!this.core.atTail) throw Error('正在同步会话记录，请稍后再试');
    const marked=await prepareGuide(item,page.identity,page.offset,this.core.identity);
    this.queue=this.queue.map((v:QueuedItem) => v.id===item.id ? marked : v);
    try { await this.saveQueue(); } catch(e) {
      this.queue=this.queue.map((v:QueuedItem) => v.id===item.id ? item : v);
      throw Error((e as Error).message);
    }
    this.dismiss(); this.updateRows();
    const result=await this.core.steer(item.text,state.view.generation);
    this.queue=this.queue.map((v:QueuedItem) => v.id!==item.id ? v : result==='unavailable' ? item : withGuideState(marked,result));
    await this.saveQueue(); this.updateRows();
    if (result==='unavailable') { this.panel='queuedItem'; throw Error('远端未接受引导，消息仍在队列中'); }
    await this.refresh();
  }
  private async withdraw(): Promise<void> {
    const item = this.queue.find((v: QueuedItem) => v.id === this.chosenQueueId);
    if (!item) return;
    this.draft = this.draft ? this.draft + '\n' + item.text : item.text;
    await this.core.save(this.storage('draft-' + this.selected),this.draft);
    this.queue = this.queue.filter((v: QueuedItem) => v.id !== item.id); await this.saveQueue(); this.dismiss();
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
          try { thumb=await cacheThumbnail(this.core.context,uri); }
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
  private async removeAttachment(path:string):Promise<void> {
    this.attachments=this.attachments.filter((v:Attachment) => v.path!==path);
    await this.saveAttachments();
  }
  private async sendVisible(text:string, claim?:()=>Promise<void>):Promise<boolean> {
    const offset=this.core.cursor;
    if (!await this.core.send(text,claim)) return false;
    if (!text.trimStart().startsWith('/')) {
      this.sentEchoes.push({id:'sent-'+util.generateRandomUUID(),kind:'user',text:text.replace(/\r\n?/g,'\n'),logOffset:offset});
      this.updateRows(); this.scroller.scrollEdge(Edge.Bottom);
    }
    return true;
  }
  private async send(): Promise<void> {
    if (!this.draft.trim() && !this.attachments.length) {
      if (this.screen.phase === 'busy') {
        if (!this.exclusive && this.screen.canControl === true) await this.takeoverQuietPeers();
        await this.core.control('interrupt');
      }
      return;
    }
    const payload=messageWithAttachments(this.draft,this.attachments);
    validateMessage(payload);
    if (!this.live || !this.core.boundTo(this.selected)) {
      const ok = await this.ensureSessionBound();
      if (!ok) throw Error(this.conflict ? '远端存在未处理的冲突进程，请先在上方卡片确认清理，草稿已保留' : '当前会话尚未接回，草稿已保留');
    }
    if (!this.exclusive && this.screen.canControl === true) {
      await this.takeoverQuietPeers();
    }
    if (this.queue.length > 0 || !await this.sendVisible(payload)) {
      this.queue = this.queue.concat([newItem(payload)]);
      await this.saveQueue();
    }
    this.attachments=[]; await this.saveAttachments();
    this.draft = ''; await this.core.save(this.storage('draft-' + this.selected), '');
  }
  @Builder
  attachmentLink(a:Attachment) {
    Row({space:4}) {
      Image(fileIcon(a.name)).width(17).height(17).flexShrink(0)
      Text(a.name).fontSize(14).fontColor($r('app.color.conversation_link')).maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis})
        .decoration({type:TextDecorationType.Underline,color:$r('app.color.conversation_link')})
    }.constraintSize({maxWidth:'100%'}).padding({left:4,right:4,top:3,bottom:3}).onClick(() => this.run(() => this.openAttachment(a)))
  }
  @Builder
  small(label: string, fn: () => void) {
    Button(label).fontSize(14).fontColor($r('sys.color.font_primary')).backgroundColor($r('sys.color.comp_background_tertiary'))
      .height(40).onClick(fn)
  }
  @Builder
  primary(label: string, fn: () => void) {
    Button(label).fontSize(15).width('100%').height(44).fontColor($r('sys.color.comp_background_primary'))
      .backgroundColor($r('sys.color.font_primary')).onClick(fn)
  }
  @Builder
  backButton(label:string, action:()=>void) {
    Button({type:ButtonType.Circle}) {
      SymbolGlyph($r('sys.symbol.chevron_backward')).fontSize(22).fontColor([$r('sys.color.font_primary')])
    }.width(44).height(44).padding(0).backgroundColor(Color.Transparent)
      .accessibilityText(label).onClick(action)
  }
  @Builder
  sideButton() {
    Button() {
      Row() { Rect().width(2).height(14).margin({left: 5}).fill($r('sys.color.font_primary')) }
        .width(22).height(17).border({width:1.6,color:$r('sys.color.font_primary'),radius:3})
    }.width(44).height(44).backgroundColor(Color.Transparent)
    .accessibilityText(this.widthVp >= 600 && this.rail ? '收起侧边栏' : '展开侧边栏').onClick(() => this.toggle())
  }
  private isCompactLandscape(): boolean {
    if (this.heightVp <= 0 || this.widthVp <= 0) return false;
    return (this.folded && this.widthVp > this.heightVp) || (this.heightVp < 500 && this.widthVp > this.heightVp);
  }
  private sidebarPadLeft(): number {
    if (this.widthVp < 600) return Math.max(this.edgeLeft, this.edgeRight) + 14;
    return Math.max(14, this.edgeLeft + 8);
  }
  private sidebarPadRight(): number {
    if (this.widthVp < 600) return Math.max(this.edgeLeft, this.edgeRight) + 14;
    return Math.min(36, Math.max(14, this.edgeLeft > 0 ? this.edgeLeft + 8 : 14));
  }
  private sidebarTotalWidth(): number {
    const padL = this.sidebarPadLeft();
    const padR = this.sidebarPadRight();
    const usable = Math.max(0, this.widthVp - this.edgeLeft - this.edgeRight);
    const minContent = this.isCompactLandscape() ? 196 : 210;
    const targetContent = Math.min(276, Math.max(minContent, Math.round(usable * 0.34)));
    const maxTotal = Math.max(minContent + padL + padR, Math.round(this.widthVp * 0.46));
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
  @Builder
  footerAction(label:string,icon:Resource,marker:string,action:() => void) {
    Button({type:ButtonType.Normal}) {
      Row({space:this.isCompactLandscape() ? 4 : 6}) {
        SymbolGlyph(icon).id(marker==='workspaceSettings' ? 'settingsSymbol' : 'newSessionSymbol')
          .fontSize(this.isCompactLandscape() ? 16 : 18).fontColor([$r('app.color.workspace_icon')])
        Text(label).fontSize(this.chatBodySize()).maxLines(1)
      }.alignItems(VerticalAlign.Center)
    }.id(marker).height(this.bottomBarHeight()).padding({left:4,right:4})
      .borderRadius(10).backgroundColor(Color.Transparent).accessibilityText(label).onClick(action)
  }
  @Builder
  savedSessionMenu(s:Session) {
    Column() {
      ForEach([this.ready && this.selected===s.id ? '进入会话' : '恢复会话','关闭会话'],(label:string,index:number) => {
        if (index===1) { Divider().margin({left:12,right:12}).color($r('sys.color.comp_divider')) }
        Button({type:ButtonType.Normal}) {
          Text(label).fontSize(15).fontColor($r('sys.color.font_primary'))
        }.width('100%').height(44).padding(0).backgroundColor(Color.Transparent)
         .onClick(() => {
           this.sidebarTarget=undefined;
           if (index===0 && this.ready && this.selected===s.id) this.workspace=false;
           else this.run(() => index===0 ? this.resumeSaved(s) : this.closeSaved(s));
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
        if (this.widthVp >= 600) { this.sideButton() }
      }.width('100%').height(this.isCompactLandscape() ? 40 : 56).alignItems(VerticalAlign.Center)
      Row() {
        Text('远端工作区').fontSize(this.isCompactLandscape() ? 18 : 23).fontWeight(FontWeight.Bold).layoutWeight(1)
        Button('＋').height(this.isCompactLandscape() ? 32 : 40).fontSize(this.isCompactLandscape() ? 15 : 16).backgroundColor($r('sys.color.comp_background_tertiary'))
          .fontColor($r('sys.color.font_primary')).accessibilityText('恢复会话').onClick(() => this.run(() => this.sessionPanel('manage')))
      }.width('100%').margin({top:this.isCompactLandscape() ? 2 : 10,bottom:this.isCompactLandscape() ? 6 : 12}).alignItems(VerticalAlign.Center)
      Row({space:this.isCompactLandscape() ? 8 : 10}) {
        SymbolGlyph($r('sys.symbol.externaldrive')).id('hostSymbol').fontSize(this.isCompactLandscape() ? 20 : 24).fontColor([$r('app.color.workspace_icon')])
        Column({space:2}) {
          Text(this.host.name || '配置主机').maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis}).fontSize(this.isCompactLandscape() ? 14 : 16).fontWeight(FontWeight.Medium)
          ConnectionLabel({online:this.live,label:this.host.user ? (this.live ? '已连接' : this.connecting ? '连接中…' : '待连接') : 'SSH 连接',prefix:this.host.user ? this.host.user + ' ·' : '',labelSize:this.isCompactLandscape() ? 11 : 12,marker:'hostOnlineDot'})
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
                ConnectionLabel({online:this.ready && this.selected === s.id,label:this.ready && this.selected === s.id ? '已连接' : '待恢复',labelSize:this.isCompactLandscape() ? 10 : 11,marker:'sessionOnlineDot'})
                if (this.ready && this.selected===s.id) {
                  Button('···',{type:ButtonType.Normal}).fontSize(this.isCompactLandscape() ? 16 : 18).width(this.isCompactLandscape() ? 30 : 40).height(this.isCompactLandscape() ? 30 : 40).padding(0)
                    .fontColor($r('sys.color.font_primary')).backgroundColor(Color.Transparent)
                    .id('activeSidebarActions').accessibilityText('会话操作').onClick(() => { this.sidebarTarget=s; })
                }
              }.width('100%').alignItems(VerticalAlign.Center)
              if (s.conversationExcerpt) {
                Text(s.conversationExcerpt).maxLines(this.isCompactLandscape() ? 1 : 2).textOverflow({overflow:TextOverflow.Ellipsis})
                  .fontSize(this.isCompactLandscape() ? 12 : 13).fontColor($r('sys.color.font_secondary'))
              }
              Text(s.cwd || WORKSPACE).fontSize(this.isCompactLandscape() ? 10 : 11).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis}).fontColor($r('sys.color.font_secondary'))
            }.width('100%').alignItems(HorizontalAlign.Start).padding(this.isCompactLandscape() ? 8 : 10).borderRadius(12)
            .backgroundColor(this.selected === s.id ? $r('sys.color.comp_background_tertiary') : Color.Transparent)
            .id('savedRow-'+s.id).onClick(() => this.run(() => this.selectSaved(s)))
            .bindPopup(this.sidebarTarget?.id===s.id,{
              builder:this.savedSessionMenu(s),placement:Placement.Bottom,enableArrow:true,autoCancel:true,
              targetSpace:4,onStateChange:(event) => {
                if (!event.isVisible && this.sidebarTarget?.id===s.id) this.sidebarTarget=undefined;
              }
            })
          }
        },(s: Session) => s.id)
        if (!this.saved.length) { ListItem() {
          Text('还没有会话').width('100%').textAlign(TextAlign.Center).fontSize(this.isCompactLandscape() ? 13 : 14).fontColor($r('sys.color.font_secondary')).padding(this.isCompactLandscape() ? 14 : 20)
        } }
      }.layoutWeight(1).width('100%').padding({right:8}).scrollBar(BarState.On).scrollBarWidth(4).edgeEffect(EdgeEffect.Spring)
      Row() {
        this.footerAction('新建会话',$r('sys.symbol.square_and_pencil'),'workspaceNewSession',() => this.run(() => this.sessionPanel('create')))
        Blank()
        this.footerAction('设置',$r('sys.symbol.gearshape'),'workspaceSettings',() => { this.panel='settings'; this.issue=''; })
      }.width('100%').height(this.bottomBarHeight()).alignItems(VerticalAlign.Center)
    }.alignItems(HorizontalAlign.Start).height('100%')
     .padding({
       left: this.sidebarPadLeft(),
       right: this.sidebarPadRight(),
       top: this.edgeTop,
       bottom: this.bottomBarGap() + this.edgeBottom
     })
     .width(this.widthVp >= 600 ? this.sidebarTotalWidth() : '100%')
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
    }.width('100%').padding({left:8+(this.rail && this.widthVp>=600 ? 0 : this.edgeLeft),right:8+this.edgeRight,top:4,bottom:4})
  }
  @Builder
  questionCard(q: Question) {
    Column({space:8}) {
      Text(q.badge).fontSize(12).fontColor($r('sys.color.font_secondary'))
      Text(q.title).fontSize(17).fontWeight(FontWeight.Bold)
      if (q.contextLines.length) { Text(q.contextLines.join('\n')).fontSize(13).copyOption(CopyOptions.InApp) }
      ForEach(q.options,(o: Option) => {
        if (o.freeText) {
          TextInput({text:this.answerDraft,placeholder:o.label}).onChange((value: string) => { this.answerDraft=value; })
          this.small('提交回答', () => this.run(() => this.respond({type:'text',index:o.index,text:this.answerDraft})))
        } else {
          this.small((o.checked ? '✓ ' : '') + o.label, () => this.run(() => this.respond({type:o.isSubmit ? 'submit' : q.multiSelect ? 'toggle' : 'select',index:o.index})))
          if (o.description) { Text(o.description).fontSize(12) }
        }
      },(o: Option) => q.signature + ':' + o.index)
      if (q.multiSelect && !q.options.some((o: Option) => !!o.isSubmit)) { this.small('提交选择', () => this.run(() => this.respond({type:'submit'}))) }
      if (q.canCancel) { this.small('取消', () => this.run(() => this.respond({type:'cancel'}))) }
    }.alignItems(HorizontalAlign.Start).padding(12).enabled(this.exclusive && !this.busy)
  }
  @Builder
  chat() {
    Column() {
      Row({space:8}) {
        if (this.widthVp < 600 || !this.rail) { this.sideButton() }
        Column({space:2}) {
          Text(this.titleText || 'Claude Remote').fontSize(this.isCompactLandscape() ? 15 : 17).fontWeight(FontWeight.Bold).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
          ConnectionLabel({online:this.live,label:this.host.name ? (this.live ? '已连接' : this.connecting ? '连接中…' : '未连接') : '远端工作区',prefix:this.host.name ? this.host.name + ' ·' : '',labelSize:this.isCompactLandscape() ? 11 : 12,marker:'headerOnlineDot'})
        }.alignItems(HorizontalAlign.Start).layoutWeight(1)
        if (this.selected) {
          Button({type:ButtonType.Normal}) {
            Row({space:3}) {
              Circle().width(4).height(4).fill($r('sys.color.font_primary'))
              Circle().width(4).height(4).fill($r('sys.color.font_primary'))
              Circle().width(4).height(4).fill($r('sys.color.font_primary'))
            }
          }.id('activeSessionMenu').width(44).height(44).padding(0).backgroundColor(Color.Transparent).accessibilityText('会话操作')
            .bindMenu([{value:'关闭会话',action:() => {
              const session=this.saved.find((s:Session) => s.id===this.selected);
              if (session) this.run(() => this.closeSaved(session));
            }}])
        }
      }.id('conversationHeader').padding({left:12+(this.rail && this.widthVp>=600 ? 0 : this.edgeLeft),right:12+this.edgeRight,top:this.edgeTop})
        .height((this.isCompactLandscape() ? 44 : 56)+this.edgeTop).width('100%').backgroundBlurStyle(BlurStyle.Thin)
      if (this.selected) {
        Refresh({refreshing:$$this.loadingEarlier}) {
        List({space:12,scroller:this.scroller}) {
          if (this.earlierBoundary>0) { ListItem() {
            Column({space:4}) {
              Row({space:6}) {
                if (this.loadingEarlier) {
                  LoadingProgress().width(16).height(16)
                  Text('正在加载历史消息…').height(40).fontSize(14).fontColor($r('sys.color.font_secondary'))
                } else {
                  this.small(this.earlierError ? '重试加载更早的消息' : '加载更早的消息', () => { this.loadEarlier(); })
                }
              }.width('100%').justifyContent(FlexAlign.Center)
              if (this.earlierError && !this.loadingEarlier) {
                Text(this.earlierError).fontSize(12).fontColor($r('app.color.syntax_number')).textAlign(TextAlign.Center).width('100%')
              }
            }.width('100%')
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
                } else {
                if (m.kind !== 'user') {
                  Row({space:5}) { Image($r('app.media.claude_mark')).width(this.isCompactLandscape() ? 15 : 18).height(this.isCompactLandscape() ? 15 : 18); Text(m.kind === 'assistant' ? 'Claude' : m.kind === 'thinking' ? '思考' : m.name || m.kind).fontSize(this.isCompactLandscape() ? 11 : 12) }
                }
                if (m.kind==='assistant' && m.text) {
                  ChatMarkdown({source:m.text,cwd:m.cwd || this.core.root,root:this.core.projectRoot,bodySize:this.chatBodySize(),openLink:(href:string) => this.run(() => this.openMessageLink(href,m))})
                } else if (this.bodyOf(m).body) {
                  Text(this.bodyOf(m).body).copyOption(CopyOptions.InApp).fontSize(this.chatBodySize()).lineHeight(this.chatLineHeight()).padding(m.kind === 'user' ? (this.isCompactLandscape() ? 9 : 12) : 0)
                    .borderRadius(this.isCompactLandscape() ? 12 : 15).backgroundColor(m.kind === 'user' ? $r('sys.color.comp_background_tertiary') : Color.Transparent)
                }
                if (this.bodyOf(m).files.length) {
                  Flex({wrap:FlexWrap.Wrap,justifyContent:FlexAlign.End}) {
                    ForEach(this.bodyOf(m).files,(a:Attachment) => {this.attachmentLink(a)},(a:Attachment,i:number) => a.path + ':' + i)
                  }.width('100%')
                }
                if (m.id.startsWith('guide-') && this.queue.some((v:QueuedItem) => 'guide-'+v.id===m.id && v.uncertain)) {
                  Text('远端回执待核对').fontSize(this.isCompactLandscape() ? 11 : 12).fontColor($r('sys.color.font_secondary'))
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
              }.width('100%').alignItems(m.kind === 'user' ? HorizontalAlign.End : HorizontalAlign.Start).padding({right:16})
            }
          },(m: Message) => m.id + (m.kind==='command-divider' ? m.revision : m.kind === 'process' ? String(m.expanded) : m.id.startsWith('guide-') ? String(this.queue.some((v:QueuedItem) => 'guide-'+v.id===m.id && v.uncertain)) : ''))
          if (this.liveWorkRow) {
            ListItem() {
              Column({space:4}) {
                if (this.liveWorkRow.kind === 'live-work') {
                  Row({space:8}) {
                    Image($r('app.media.claude_mark')).width(18).height(18)
                    if (this.isWorkingVisually()) {
                      MacWorkMotion({marker:'mainWorkPulse', tint:'#C97552'})
                    }
                    Text(this.liveWorkRow.text).fontSize(this.chatBodySize()).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis}).layoutWeight(1)
                  }.width('100%').alignItems(VerticalAlign.Center)
                  if (this.liveWorkRow.agentLabel) {
                    Text(this.liveWorkRow.agentLabel).fontSize(this.isCompactLandscape() ? 12 : 13).fontColor($r('sys.color.font_secondary'))
                      .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis}).padding({left:26})
                  } else if (this.liveWorkRow.detail) {
                    Text(this.liveWorkRow.detail).fontSize(this.isCompactLandscape() ? 12 : 13).fontColor($r('sys.color.font_secondary'))
                      .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis}).padding({left:26})
                  }
                } else {
                  Row({space:8}) {
                    Image($r('app.media.claude_mark')).width(this.isCompactLandscape() ? 15 : 18).height(this.isCompactLandscape() ? 15 : 18)
                    if (this.isWorkingVisually()) {
                      MacWorkMotion({marker:'agentWorkPulse', tint:'#C97552'})
                    }
                    Text(this.liveWorkRow.text).fontSize(this.isCompactLandscape() ? 12 : 14).fontColor($r('sys.color.font_secondary'))
                      .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis}).layoutWeight(1)
                  }.width('100%').alignItems(VerticalAlign.Center)
                }
              }.id('liveWork').width('100%').alignItems(HorizontalAlign.Start).padding({right:16})
            }
          }
          ForEach(this.approvals,(a: Approval) => { ListItem() {
            Column({space:8}) {
              Text('工具审批 · ' + a.tool).fontWeight(FontWeight.Bold)
              Text(JSON.stringify(a.toolInput,null,2)).fontFamily('monospace').copyOption(CopyOptions.InApp)
              Row({space:8}) {
                ForEach(['拒绝','允许一次'],(label: string) => {
                  Button(label).layoutWeight(1).fontColor($r('sys.color.font_primary')).backgroundColor($r('sys.color.comp_background_tertiary')).enabled(this.exclusive || this.screen.canControl === true)
                    .onClick(() => this.run(async () => {
                      if (!this.exclusive && this.screen.canControl === true) await this.takeoverQuietPeers();
                      const action = label === '拒绝' ? 'deny' : 'allow';
                      const result = await this.core.control('approval-respond',{'requestId':a.id,'action':action});
                      if (result.receipt !== action || result.id !== a.id) throw Error('未收到匹配的审批回执，请刷新后核对');
                      await this.refresh();
                    }))
                })
              }.width('100%')
            }.padding(12).margin({right:16}).alignItems(HorizontalAlign.Start)
          } },(a: Approval) => a.id)
          if (this.screen.openMenuField && this.screen.canControl) { ListItem() {
            this.small(this.screen.openMenuField === 'effort' ? '继续选择推理强度' : '继续选择模型',
              () => this.run(() => this.options(this.screen.openMenuField!,true)))
          } }
          if (this.question && !this.approvals.length) { ListItem() {
            Column() { this.questionCard(this.question) }.width('100%').padding({right:16})
          } }
          ForEach(this.queue.filter((v:QueuedItem) => !v.guide),(item: QueuedItem) => { ListItem() {
            Row({space:8}) {
              Blank()
              Column({space:3}) {
                if (this.queuedBody(item).body) { Text(this.queuedBody(item).body).id('queuedText-' + item.id).fontSize(this.chatBodySize()).lineHeight(this.chatLineHeight()).maxLines(3) }
                if (this.queuedBody(item).files.length) {
                  Flex({wrap:FlexWrap.Wrap,justifyContent:FlexAlign.End}) {
                    ForEach(this.queuedBody(item).files,(a:Attachment) => { this.attachmentLink(a) })
                  }
                }
                Text(item.uncertain ? '待核对' : '待发送').fontSize(12).fontColor($r('sys.color.font_secondary'))
              }.alignItems(HorizontalAlign.End).margin({top:10}).constraintSize({maxWidth:'75%'})
              Button() {
                Row({space:3}) {
                  Circle().width(3.5).height(3.5).fill($r('sys.color.font_secondary'))
                  Circle().id('queuedDot-' + item.id).width(3.5).height(3.5).fill($r('sys.color.font_secondary'))
                  Circle().width(3.5).height(3.5).fill($r('sys.color.font_secondary'))
                }
              }.id('queuedMenu-' + item.id).width(44).height(44).padding(0).backgroundColor(Color.Transparent)
                .accessibilityText('消息操作').onClick(() => { this.chosenQueueId=item.id; this.panel='queuedItem'; })
            }.width('100%').alignItems(VerticalAlign.Top).padding({right:16})
          } },(item: QueuedItem) => item.id + String(item.uncertain))
        }.id('chatHistoryList').width('100%').height('100%')
         .onAreaChange((_old:Area,area:Area) => { this.chatHeight=Number(area.height); })
         .onScrollIndex((first:number,last:number) => { this.firstChatItem=first; this.lastChatItem=last; })
        }.layoutWeight(1).width('100%').refreshOffset(64).pullToRefresh(this.loadingEarlier || (this.earlierBoundary>0 && !this.busy))
         .onRefreshing(() => { this.loadEarlier(); }).padding({left:14+(this.rail && this.widthVp>=600 ? 0 : this.edgeLeft),right:this.edgeRight,top:14,bottom:14})
        if (this.conflict && this.selected === this.conflict.session.id) {
          this.conflictCard(this.conflict)
        } else if (this.ready && !this.exclusive) {
          Row({space:8}) {
            Text(this.screen.canControl === true ? '另一台设备已静默，可一键独占控制' : '另一台设备正在活跃输入，请稍候')
              .fontSize(12).fontColor($r('sys.color.font_secondary')).layoutWeight(1).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
            if (this.screen.canControl === true) {
              Button('独占接管').fontSize(12).height(30).padding({left:10,right:10})
                .fontColor($r('sys.color.font_primary')).backgroundColor($r('sys.color.comp_background_tertiary'))
                .enabled(!this.busy).onClick(() => this.run(() => this.takeoverQuietPeers()))
            }
          }.width('100%').padding({left:14+(this.rail && this.widthVp>=600 ? 0 : this.edgeLeft),right:14+this.edgeRight,top:4,bottom:2})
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
            .padding({left:10+(this.rail && this.widthVp>=600 ? 0 : this.edgeLeft),right:10+this.edgeRight})
            .scrollable(ScrollDirection.Horizontal).scrollBar(BarState.Off)
        }
        Row({space:4}) {
          Button() {
            SymbolGlyph($r('sys.symbol.plus')).fontSize(this.isCompactLandscape() ? 19 : 22).fontColor([$r('sys.color.font_primary')])
          }.id('composerTools').width(this.isCompactLandscape() ? 38 : 44).height(this.isCompactLandscape() ? 38 : 44).backgroundColor(Color.Transparent).accessibilityText('会话工具')
            .enabled(!this.busy).onClick(() => { this.panel = 'tools'; })
          TextArea({text:this.draft,placeholder:'发消息给 Claude'}).id('messageInput').layoutWeight(1).minLines(1)
            .fontSize(this.chatBodySize()).placeholderFont({size:this.chatBodySize(),weight:FontWeight.Normal}).lineHeight(this.isCompactLandscape() ? '18fp' : '22fp')
            .borderRadius(0).padding({left:6,right:6,top:this.isCompactLandscape() ? 8 : 10,bottom:this.isCompactLandscape() ? 8 : 10}).barState(BarState.Auto)
            // Limit the viewport, keeping every visual line in the native editable layout.
            .constraintSize({minHeight:this.isCompactLandscape() ? 36 : 42,maxHeight:this.isCompactLandscape() ? 'calc(72fp + 16vp)' : 'calc(88fp + 20vp)'}).backgroundColor(Color.Transparent)
            .onChange((value: string) => { this.draft = value; this.core.save(this.storage('draft-' + this.selected),value); })
          Button() {
            Stack() {
              Circle().width(this.isCompactLandscape() ? 28 : 32).height(this.isCompactLandscape() ? 28 : 32).fill($r('sys.color.font_primary'))
              if (this.screen.phase === 'busy' && !this.draft && !this.attachments.length) {
                Rect().width(this.isCompactLandscape() ? 10 : 12).height(this.isCompactLandscape() ? 10 : 12).radius(2).fill($r('sys.color.comp_background_primary'))
              } else {
                SymbolGlyph($r('sys.symbol.arrow_up')).fontSize(this.isCompactLandscape() ? 16 : 19).fontWeight(FontWeight.Bold).fontColor([$r('sys.color.comp_background_primary')])
              }
            }
          }.id('composerSend').width(this.isCompactLandscape() ? 38 : 44).height(this.isCompactLandscape() ? 38 : 44).backgroundColor(Color.Transparent)
            .enabled(!!this.selected && !this.busy && (this.draft.trim().length>0 || this.attachments.length>0 || (this.ready && (this.exclusive || this.screen.canControl === true) && this.screen.phase==='busy')))
            .accessibilityText(this.screen.phase === 'busy' && !this.draft && !this.attachments.length ? '停止生成' : '发送消息')
            .onClick(() => this.run(() => this.send()))
        }.id('conversationComposer').padding({top:2,bottom:2,left:2,right:2}).alignItems(VerticalAlign.Center)
        .margin({left:8+(this.rail && this.widthVp>=600 ? 0 : this.edgeLeft),right:8+this.edgeRight,top:this.bottomBarGap(),bottom:this.bottomBarGap()})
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
    const labels: Record<string,string> = {'form':'配置主机','hosts':'远端主机','trust':'主机指纹','keys':'设备密钥','authorize':'公钥授权','manage':'恢复会话','create':'新建会话','controls':'会话控制','usage':'上下文与额度','queuedItem':'消息操作','tools':'会话工具','choices':'选择选项','attachment':'附件','settings':'设置','matches':'匹配的文件','files':'远端文件','preview':'文件预览','forget':'移除本机记录'};
    return labels[this.panel] || '';
  }
  @Builder
  toolRow(label: string, value: string, action: () => void) {
    Row({space:10}) {
      Text(label).fontSize(16).layoutWeight(1)
      if (value) { Text(value).fontSize(14).fontColor($r('sys.color.font_secondary')) }
    }.width('100%').height(44).padding({left:4,right:4}).onClick(action)
  }
  private startHostForm():void {
    this.nameValue=''; this.addr=''; this.user=''; this.port='22'; this.panel='form';
  }
  private async selectHost(h:Host):Promise<void> {
    if (this.hostId(h)!==this.hostId(this.host)) { await this.core.close(); this.choose(h); }
    await this.core.save('current',this.hostId(h));
    if (this.host.pin && this.deviceKey.id) {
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
              SymbolGlyph($r('sys.symbol.list_bullet')).fontSize(20).width(24).fontColor([$r('app.color.workspace_icon')])
              Text('完成后折叠工作过程').layoutWeight(1).fontSize(16).padding({top:8,bottom:8})
              Toggle({type:ToggleType.Switch,isOn:this.foldWork}).onChange((v:boolean) => { this.foldWork=v; this.core.save('foldWork',v ? 'on' : 'off'); this.updateRows(); })
            }.id('settingFold').width('100%').constraintSize({minHeight:54}).padding({left:16,right:16})
          }.width('100%').borderRadius(16).backgroundColor($r('sys.color.comp_background_tertiary')).clip(true)
        }
      } else if (this.panel === 'forget') {
        Text('移除 ' + this.host.name + ' 的主机配置和信任指纹？服务器上的公钥与会话将保留。')
        this.primary('移除本机记录', () => this.run(async () => {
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
        this.toolRow('引导','', () => this.run(() => this.guide()))
        this.toolRow('撤回到输入框','', () => this.run(() => this.withdraw()))
      } else if (this.panel === 'usage') {
        if (!this.meters.length) { Text('等待远端回传用量').fontSize(14) }
        ForEach(this.meters,(meter:UsageMeter) => {
          Column({space:6}) {
            Row() {
              Text(meter.label).fontSize(14).layoutWeight(1)
              Text(Math.round(meter.percent)+'%').fontSize(14)
            }.width('100%')
            Progress({value:meter.percent,total:100,type:ProgressType.Linear}).width('100%')
              .color($r('sys.color.font_primary')).backgroundColor($r('sys.color.comp_background_tertiary'))
          }.width('100%').padding({top:4,bottom:8}).accessibilityGroup(true)
            .accessibilityText(meter.label+'已使用 '+Math.round(meter.percent)+'%')
        },(meter:UsageMeter) => meter.label+meter.percent)
      } else if (this.panel==='attachment' && this.activeAttachment) {
        Text(this.activeAttachment.name).width('100%').fontSize(16).fontWeight(FontWeight.Medium)
        this.toolRow('预览','',() => this.run(() => this.openAttachment(this.activeAttachment!)))
        this.toolRow('移除附件','',() => this.run(async () => { await this.removeAttachment(this.activeAttachment!.path); this.dismiss(); }))
      } else if (this.panel === 'tools') {
        Row({space:10}) {
          ForEach(['照片','文件'],(label:string,i:number) => {
            Button() {
              Column({space:6}) {
                SymbolGlyph(i===0 ? $r('sys.symbol.picture_on_square') : $r('sys.symbol.folder')).fontSize(23).fontColor([$r('sys.color.font_primary')])
                Text(label).fontSize(14)
              }
            }.id(i===0 ? 'pickPhotos' : 'pickFiles').layoutWeight(1).height(58).type(ButtonType.Normal).borderRadius(15)
              .backgroundColor($r('sys.color.comp_background_tertiary')).enabled(this.ready)
              .onClick(() => this.run(() => this.addAttachments(i===0)))
          })
        }.width('100%')
        this.toolRow('远端文件','', () => this.run(() => this.openRemoteFiles()))
        this.toolRow('模型',this.screen.model || '', () => this.run(() => this.options('model')))
        this.toolRow('推理强度',this.screen.effort || '', () => this.run(() => this.options('effort')))
        this.toolRow('权限模式',this.modeName(this.screen.mode || ''), () => { this.panel = 'controls'; })
        this.toolRow('上下文与额度','', () => { this.panel = 'usage'; })
      } else if (this.panel === 'controls') {
        ForEach(['default','acceptEdits','plan','auto','bypassPermissions'], (mode: string) => {
          this.small((mode === this.screen.mode ? '✓ ' : '') + this.modeName(mode), () => this.run(() => this.setMode(mode)))
        })
        if (this.risk) {
          Text('完全访问会跳过远端工具审批。').fontSize(14)
          this.primary('确认启用完全访问', () => this.run(() => this.setMode('bypassPermissions')))
        }

      }
    }.width('100%').alignItems(HorizontalAlign.Start).padding({bottom:18})
  }
  @Builder
  filePage() {
    Column({space:8}) {
      Row({space:8}) {
        this.backButton('返回', () => this.closePreview())
        Text(fileLabel(this.openedFile)).layoutWeight(1).fontSize(16).fontWeight(FontWeight.Medium).maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis})
        Button('···').id('fileActions').accessibilityText('文件操作').bindMenu([
          {value:galleryImage(this.openedFile) ? '保存到图库' : '下载', action:() => this.run(() => this.actOnFile('download'))},
          {value:'用其他应用打开',action:() => this.run(() => this.actOnFile('open'))},
          {value:'分享',action:() => this.run(() => this.actOnFile('share'))},
          {value:'引用到对话',action:() => {
            const path=this.openedRoot===this.core.root ? this.openedFile : this.openedRoot + '/' + this.openedFile;
            this.draft += (this.draft ? ' ' : '') + '@' + path + ' ';
            this.core.save(this.storage('draft-' + this.selected),this.draft); this.history=[]; this.closePreview(); this.dismiss();
          }}
        ]).fontColor($r('sys.color.font_primary')).backgroundColor(Color.Transparent)
      }.width('100%').height(54)
      if (this.busy) { Progress({value:0,type:ProgressType.Linear}).color($r('sys.color.font_primary')) }
      if (this.issue) { Text(this.issue).fontSize(13) }
      if (/\.(md|markdown)$/i.test(this.openedFile) && this.preview.text !== undefined && !this.inlineMatches) {
        Row({space:8}) {
          this.small(this.reading ? '✓ 阅读' : '阅读', () => { this.prepareReader(); this.reading=true; })
          this.small(this.reading ? '源码' : '✓ 源码', () => { this.reading=false; })
        }.width('100%')
      }
      if (this.inlineMatches) {
        Text(this.searchNote || '选择匹配的文件')
        this.matchList()
      } else if (this.reading) {
        Scroll(this.readerScroller) {
          Column({space:10}) {
            ForEach(this.readBlocks,(block:ReadBlock) => {
              Text(block.text).width('100%').fontSize(block.kind==='heading' ? (block.depth===1 ? 25 : 20) : 15)
                .fontWeight(block.kind==='heading' ? FontWeight.Bold : FontWeight.Normal)
                .fontFamily(block.kind==='code' ? 'monospace' : 'sans-serif').copyOption(CopyOptions.InApp)
              ForEach(block.refs,(ref:FileRef) => {
                this.small(fileLabel(ref.path) + (ref.line ? ':' + ref.line : ''), () => this.run(() => this.locate(ref,this.openedRoot)))
              })
            },(_b:ReadBlock,i:number) => this.openedFile + ':' + i)
          }.width('100%').alignItems(HorizontalAlign.Start)
        }.layoutWeight(1).width('100%')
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
          this.small('用其他应用打开', () => this.run(() => this.actOnFile('open')))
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
    Row() {
      Text(this.head()).fontSize(21).fontWeight(FontWeight.Bold).layoutWeight(1)
      this.small('关闭', () => { this.closePanel(); })
    }.width('100%')
    if (this.issue) { Text(this.issue).fontSize(13).width('100%') }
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
      if (this.filePath) {
        this.backButton('返回上一级目录', () => this.run(() => this.browse(this.filePath.split('/').slice(0,-1).join('/'),false,this.fileRoot)))
      }
      TextInput({text:this.fileQuery,placeholder:'搜索项目文件'}).layoutWeight(1).enterKeyType(EnterKeyType.Search)
        .onChange((v:string) => { this.fileQuery=v; }).onSubmit(() => this.run(() => this.searchFiles()))
    }.width('100%')
    List({scroller:this.fileScroller,initialIndex:this.firstFileRow}) {
      ListItem() {
        Text(this.displayedPath(this.fileRoot,this.filePath)).width('100%').fontSize(13).fontColor($r('sys.color.font_secondary'))
          .wordBreak(WordBreak.BREAK_ALL).padding({left:8,right:16,top:4,bottom:8})
      }
      ForEach(this.fileRows,(file:FileItem) => {
        ListItem() {
          Row({space:10}) {
            Image(fileIcon(file.name,file.kind)).width(19).height(19).flexShrink(0)
            Text(file.name).fontSize(15).layoutWeight(1).wordBreak(WordBreak.BREAK_ALL)
          }.width('100%').constraintSize({minHeight:44}).padding({left:8,right:16,top:8,bottom:8})
            .onClick(() => this.run(async () => {
              const path=(this.filePath ? this.filePath+'/' : '')+file.name;
              if (file.kind==='dir') await this.browse(path,false,this.fileRoot);
              else if (file.kind==='file') await this.readFile(path);
            }))
        }
      },(file:FileItem) => this.filePath+'/'+file.kind+':'+file.name)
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
  selectionSheet() {
    Column({space:8}) {
      this.sheetHeader()
      if (this.panel==='files') { this.fileList() }
      else if (this.panel==='matches') {
        if (this.searchNote) { Text(this.searchNote).fontSize(13) }
        this.matchList()
        this.small('浏览目录', () => this.run(() => this.browse(this.filePath,false,this.fileRoot || this.core.projectRoot)))
      } else {
        List() {
          ForEach(this.choiceData.menu?.choices || [],(label:string,i:number) => {
            ListItem() {
              Text(label).fontSize(15).width('100%').wordBreak(WordBreak.BREAK_ALL).constraintSize({minHeight:44})
                .padding({left:8,right:16,top:8,bottom:8}).onClick(() => this.run(() => this.menuAction(i)))
            }
          })
        }.width('100%').layoutWeight(1).scrollBar(BarState.On)
      }
    }.width('100%').height('100%').alignItems(HorizontalAlign.Start).padding({left:20,right:20,top:8,bottom:12})
  }
  @Builder
  sheetBody() {
    if (this.panel === 'manage') {
      this.restoreSheet()
    } else if (this.panel==='files' || this.panel==='matches' || this.panel==='choices') {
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
    Stack() {
    Column() {
      Row() {
        if (this.widthVp >= 600 ? this.rail : this.workspace) { this.sidebar() }
        if (this.widthVp >= 600 && this.rail) { Divider().vertical(true).color($r('sys.color.comp_divider')).height('100%') }
        if (this.widthVp >= 600 || !this.workspace) { this.chat() }
      }.width('100%').layoutWeight(1)
      if (this.issue && !this.panel && !this.previewing) { Text(this.issue).fontSize(13).width('100%').padding(8) }
    }.width('100%').height('100%').backgroundColor($r('app.color.conversation_surface'))
    .translate({x:this.previewing ? '-100%' : 0}).enabled(!this.previewing).accessibilityLevel(this.previewing ? 'no-hide-descendants' : 'auto')
    if (this.previewing) { this.filePage() }
    }.width('100%').height('100%').clip(true)
    .ignoreLayoutSafeArea([LayoutSafeAreaType.SYSTEM],[LayoutSafeAreaEdge.ALL])
    .onAreaChange((_old: Area, now: Area) => { this.resize(Number(now.width), Number(now.height)); })
    .bindSheet(!this.previewing && this.panel.length > 0 && this.presentSheet,this.sheetBody(),{
      preferType:this.widthVp >= 600 ? SheetType.CENTER : SheetType.BOTTOM,
      height:['manage','files','matches'].includes(this.panel) ? '80%' : this.panel==='choices' ? Math.min(420,100+48*(this.choiceData.menu?.choices.length || 1)) : SheetSize.FIT_CONTENT, dragBar:this.widthVp < 600, showClose:false,
      blurStyle:BlurStyle.Thick, keyboardAvoidMode:SheetKeyboardAvoidMode.TRANSLATE_AND_SCROLL,
      onWillDismiss:() => { if (this.presentSheet && !this.previewing) this.closePanel(); }
    })
  }
}
