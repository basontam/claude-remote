import {
  classifyProtocolError,
  parseEnsureReport,
  reclaimCommand,
  resolveCommand,
  recommendConflictResolution,
  EnsureReport,
  ProcessInstance,
  TargetPidStart
} from '../desktop/sessionProtocol';
import { Info, Matches, Located, FileRef, findDelivery, projectFileRoot, projectQueryPath } from '../desktop/references';
import { parseTerminalPromptLines, buildPromptKeystrokes, Question, QuestionAction, Message } from '../desktop/interactions';
import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { util } from '@kit.ArkTS';
import asset from '@ohos.security.asset';
import { fileIo as fs, picker } from '@kit.CoreFileKit';
import { pasteboard } from '@kit.BasicServicesKit';
import { request } from 'libremote.so';
import { appLog } from './AppLog';

const CONFIG = '/opt/claude-code/home/.claude';
export const WORKSPACE = '/opt/claude-code/workspace';
export const CLAUDE_WORKSPACE = WORKSPACE + '/claude';
const PACKED_PYTHON = "python3 -I -B -c " + quote("import sys,zlib,base64;exec(zlib.decompress(base64.b64decode(sys.stdin.buffer.readline())))");
const ENTRY = '/usr/local/bin/serversync-session';
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function quote(s: string): string { return "'" + s.replace(/'/g, "'\\''") + "'"; }
export function directoryPath(value: string): string {
  const path = value.replace(/^\/workspace(?=\/|$)/, WORKSPACE).replace(/\/+$/, '');
  if ((path !== WORKSPACE && !path.startsWith(WORKSPACE + '/')) || path.split('/').includes('..') || /[\x00-\x1f\x7f]/.test(path)) throw Error('请选择受管工作区内的目录');
  return path;
}
export function browseRootPath(value: string): string {
  const path = (value || '').trim().replace(/^\/workspace(?=\/|$)/, WORKSPACE).replace(/\/+$/, '');
  if (!path.startsWith('/') || path === '/' || path.split('/').includes('..') || path.split('/').includes('.') || /[\\\x00-\x1f\x7f]/.test(path)) {
    throw Error('请输入有效的远端目录绝对路径');
  }
  return path;
}
function directory(value: string): string { return directoryPath(value); }
export interface SessionConflict {
  session: Session;
  kind: string;
  reason: string;
  instances: ProcessInstance[];
  unidentified: number[];
  keepPid: number;
  terminatePids: number[];
  planReason: string;
  busyExternal: boolean;
}
export interface PushRegisterResult {
  registered: boolean;
  pushConfigured: boolean;
  deviceCount: number;
}
export interface Host { name: string; address: string; port: string; user: string; pin: string }
export interface Identity { id: string; publicKey: string }
export interface Session { revision?:string; unchanged?:boolean; id: string; summary: string; cwd: string; conversationExcerpt?: string; hasConversation?: boolean; mtime?: number }
export interface Approval { id: string; tool: string; toolInput: Object }
export interface FileItem { name: string; kind: string; size: number }
export interface ExistsBatchItem { key: string; paths: string[]; name: string }
interface ExistsBatchReply { exists?: Record<string, boolean> }
export interface Files { entries: FileItem[]; more: boolean }
export interface FilePreview { text?: string; image?: string; error?: string }
interface Uploaded {name:string;bytes:number;sha256:string}
interface FileStat { size:number; version:string }
interface Meter { used_pct?: number; resets_at?: number }
interface Limits { five_hour?: Meter; seven_day?: Meter }
export interface LifecycleQuota { sampled_ts?: number; matched?: boolean; source?: string; limits?: Limits }
interface Usage { sid?: string; sample_ts?: number; ctx?: Meter; limits?: Limits }
interface Hook { kind?: string }
export interface Screen { catalogScope?: string; canCycle?: boolean; availableModes?: string[]; openMenuField?: string; canControl?: boolean; attachedClients?: number; peerIdleSeconds?: number; nativeInput?: string; generation?: string; sendNow?: boolean; sendNowHint?: string; queuedOnScreen?: boolean; extendedKeys?: boolean; phase?: string; mode?: string; model?: string; effort?: string; pendingApprovalCount?: number; backgroundTasks?: string; backgroundShellCount?: number }
export interface SteerResult { status: string; reason?: string }
interface SettingProof { generation:string; model:string; at:number; effort?:string; effortAt?:number }
export interface ControlData { confirmation?:SettingProof; peerRevision?:string; draftMatches?:boolean; snapshot?: ControlData; reason?: string; id?: string; submission?: string; promptLines?: string[]; promptStyledLines?: string[]; confirmed?: boolean; session?: string; identity?: string; view?: Screen; exclusive?: boolean; approvals?: Approval[]; sample?: Usage; lifecycleQuota?: LifecycleQuota; quotaStartedAt?: number; hook?: Hook; menu?: Menu; scope?: string; model?: string; priorReceipt?: string; navIndices?: number[]; totalNav?: number; receipt?: string }
export interface Menu { checked?: number; choices: string[]; revision?: string; checkedModelType?: string; scope?: string; model?: string; modelTypes?: string[] }
interface Envelope { ok: boolean; data: ControlData }
export interface Page { before?:number; more?:boolean; reset: boolean; identity: string; offset: number; events: Message[] }
export function validateMessage(text:string):void {
  const normalized = (text || '').replace(/\r\n?/g, '\n');
  if (!normalized.trim() || normalized.length > 24000 || /[\x00-\x08\x0b-\x1f\x7f]/.test(normalized)) throw Error('消息为空、过长或含控制字符');
}
export function normalizeSteerText(text: string): string {
  return (text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[\u200b\u2060\ufeff]/g, '')
    .replace(/\t/g, '  ')
    .trim();
}
export function steerSequenceForHint(hint?: string, extendedKeys: boolean = false): string {
  if (hint === 'ctrl+enter') return extendedKeys ? '\x1b[13;5u' : '\x18\x13';
  if (hint === 'alt+enter') return '\x1b\r';
  if (hint === 'ctrl+s') return '\x13';
  return '\x18\x13';
}
export function validateSteerText(text: string): string | undefined {
  if (!text || !text.trim()) return '没有可立即送出的正文';
  if (/^[!/]/.test(text.trimStart())) return '斜杠命令或 Shell 输入仅支持普通排队';
  if (text !== text.trim() || /[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(text)) {
    return '消息含首尾空白或控制字符，仅支持普通排队';
  }
  if (/\[(?:Pasted text|Image|\.\.\.Truncated text) #/.test(text)) return '消息含原生粘贴标记，仅支持普通排队';
  if (text.length > 24000) return '消息过长，仅支持普通排队';
  return undefined;
}

export interface AttachedSession {
  sid: string;
  token: string;
  identity: string;
  session: string;
  root: string;
  transcript: string;
  cursor: number;
  atTail: boolean;
}
export interface BackgroundDetachEvent {
  sid: string;
  peerDetached: boolean;
}
export function isPeerDetachedError(msg: string): boolean {
  if (!msg) return false;
  return /PEER_DETACHED|原终端连接已更换|已在其他设备接管|已在其他终端接管/.test(msg);
}

export function isSshTransportError(msg: string): boolean {
  if (!msg || isPeerDetachedError(msg)) return false;
  return /SSH|断开|已结束|已切换|读取中断|写入中断|远端命令超时|Socket|disconnected|Timeout|timed out|reset|refused|unreachable|EOF|Broken pipe|Channel|Write failed|Connection|screen lock|无法分配 SSH/i.test(msg);
}

export function isPreSendDropError(msg: string): boolean {
  if (!msg) return false;
  return /^(SSH 已断开|SSH 连接已更换或已断开|请先连接远端主机)$/.test(msg.trim());
}

export function writablePrompt(view: Screen | undefined, exclusive: boolean): boolean {
  return (exclusive || view?.canControl === true) && view?.phase === 'idle' && view.nativeInput === 'idle' &&
    !view.openMenuField && !view.pendingApprovalCount;
}

function buildConflictFromReport(s: Session, report: EnsureReport, fallbackReason: string): SessionConflict {
  const instances: ProcessInstance[] = Array.isArray(report.instances) ? report.instances : [];
  const unidentified: number[] = Array.isArray(report.unidentified) ? report.unidentified : [];
  const pids: number[] = instances.map((item: ProcessInstance) => item.pid).concat(unidentified);
  const state: string = instances.length > 1 ? 'conflict' : report.state === 'active' ? 'uncertain' : report.state;
  const classified = classifyProtocolError('Session ' + state + '; PIDs ' + JSON.stringify(pids));
  const rec = recommendConflictResolution(instances);
  const busyExternal: boolean = state === 'unmapped' && instances.length === 1 && instances[0].status === 'busy';
  return {
    session: s,
    kind: classified.blockKind || state,
    reason: classified.reason || fallbackReason,
    instances: instances,
    unidentified: unidentified,
    keepPid: rec.keepPid,
    terminatePids: rec.terminatePids,
    planReason: rec.reason,
    busyExternal: busyExternal
  };
}

function requireActiveReport(raw:string):EnsureReport {
  const report=parseEnsureReport(raw);
  if (!Array.isArray(report.instances)) throw Error('远端会话报告缺少进程列表');
  if (report.state==='active' && report.instances.length===1 && (!report.unidentified?.length || report.instances[0].canonical === true)) return report;
  const pids=report.instances.map((item) => item.pid).concat(report.unidentified || []);
  const state=report.instances.length>1 ? 'conflict' : report.state==='active' ? 'uncertain' : report.state;
  throw Error(classifyProtocolError('Session '+state+'; PIDs '+JSON.stringify(pids)).reason);
}

function applyHook(data: ControlData): void {
  const kind = data.hook?.kind;
  if (data.view && kind && ['prompt','pre_tool','post_tool','approval'].includes(kind)) {
    if (kind !== 'approval' && (data.view.phase === 'menu' || (data.view.phase === 'idle' && data.view.nativeInput === 'idle'))) {
      return;
    }
    data.view.phase = kind === 'approval' ? 'approval' : 'busy';
  }
}

export class Remote {
  context: common.UIAbilityContext;
  store: preferences.Preferences;
  owner: string = '';
  token: string = '';
  sid: string = '';
  session: string = '';
  identity: string = '';
  root: string = WORKSPACE;
  cursor: number = 0;
  atTail:boolean=false;
  transcript: string = '';
  peekSid: string = '';
  lastConflict?: SessionConflict = undefined;
  decoder: util.TextDecoder = util.TextDecoder.create('utf-8');
  encoder: util.TextEncoder = new util.TextEncoder();
  controls: string = '';
  private catalogProgram:string='';
  private transcriptProgram:string='';
  private workspaceReadProgram:string='';
  private catalogRows:Map<string,Session>=new Map();
  private verifiedProtocolOwner:string='';
  private launchCapCheckedOwner:string='';
  private supportsLaunch:boolean=false;
  private settings:Map<string,SettingProof>=new Map();
  private extendedKeysCheckedToken:string='';
  private extendedKeysEnabled:boolean=false;
  private priorTokensBySid:Map<string,string[]>=new Map();
  private keySecretCache:Map<string,string>=new Map();
  private attached:Map<string,AttachedSession>=new Map();
  onBackgroundDetached?:(events:BackgroundDetachEvent[]) => void = undefined;

  constructor(ctx: common.UIAbilityContext) {
    this.context = ctx;
    this.store = preferences.getPreferencesSync(ctx, { name: 'claude_remote' });
    appLog.init(ctx);
  }
  get(key: string): string { return this.store.getSync(key, '') as string; }
  async save(key: string, value: string): Promise<void> { this.store.putSync(key, value); await this.store.flush(); }
  async raw(name: string): Promise<string> { return this.decoder.decodeToString(await this.context.resourceManager.getRawFileContent(name)); }
  async keySecret(id: string, create: boolean): Promise<string> {
    if (!create) {
      const cached = this.keySecretCache.get(id);
      if (cached) return cached;
    }
    const attrs: asset.AssetMap = new Map();
    attrs.set(asset.Tag.ALIAS, this.encoder.encodeInto('claude-remote-' + id));
    if (create) {
      const pass = util.generateRandomUUID() + util.generateRandomUUID();
      attrs.set(asset.Tag.SECRET, this.encoder.encodeInto(pass));
      attrs.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED);
      await asset.add(attrs);
      this.keySecretCache.set(id, pass);
      return pass;
    }
    attrs.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
    let lastErr: Error | undefined = undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const rows = await asset.query(attrs);
        if (!rows.length) throw Error('设备密钥的解锁凭据不可用');
        const secret = this.decoder.decodeToString(rows[0].get(asset.Tag.SECRET) as Uint8Array);
        this.keySecretCache.set(id, secret);
        return secret;
      } catch (e) {
        const err = e as Error;
        lastErr = err;
        if (/screen lock/i.test(err.message || '') && attempt < 2) {
          await new Promise<void>((resolve) => setTimeout(resolve, 450));
          continue;
        }
        throw err;
      }
    }
    throw lastErr || Error('设备密钥的解锁凭据不可用');
  }
  async makeKey(algorithm: string, importing: boolean, password: string): Promise<Identity> {
    let pem = '';
    if (importing) {
      const urls = await new picker.DocumentViewPicker(this.context).select({ maxSelectNumber: 1 });
      if (!urls.length) throw Error('已取消导入');
      const file = fs.openSync(urls[0], fs.OpenMode.READ_ONLY);
      try {
        const size = fs.statSync(file.fd).size;
        if (size < 1 || size > 65536) throw Error('私钥文件大小无效');
        const buffer = new ArrayBuffer(size);
        const count = fs.readSync(file.fd, buffer);
        pem = this.decoder.decodeToString(new Uint8Array(buffer, 0, count));
      } finally { fs.closeSync(file); }
    }
    const id = util.generateRandomUUID();
    const pass = await this.keySecret(id, true);
    const path = this.context.filesDir + '/' + id;
    try {
      const pub = await request(importing ? 'import' : 'generate', importing ? [path, pass, pem, password] : [path, pass, algorithm]);
      const result: Identity = { id: id, publicKey: pub };
      await this.save('key', JSON.stringify(result));
      return result;
    } catch (e) {
      const attrs: asset.AssetMap = new Map();
      attrs.set(asset.Tag.ALIAS, this.encoder.encodeInto('claude-remote-' + id));
      await asset.remove(attrs);
      throw Error((e as Error).message);
    }
  }
  async copyKey(key: Identity): Promise<void> {
    await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, key.publicKey));
  }
  endpoint(h: Host): string[] {
    if (!h.address.trim() || !h.user.trim() || !/^\d{1,5}$/.test(h.port) || Number(h.port) < 1 || Number(h.port) > 65535) throw Error('请填写地址、有效端口和登录账户');
    return [h.address.trim(), h.port, h.user.trim()];
  }
  async probe(h: Host): Promise<string> { return request('probe', this.endpoint(h)); }
  async authorize(h: Host, key: Identity, password: string): Promise<void> { await request('authorize', this.endpoint(h).concat([h.pin, password, key.publicKey])); }
  async connect(h: Host, key: Identity, preserveCursor: boolean = false): Promise<void> {
    const t0 = Date.now();
    const prevSid = preserveCursor ? this.sid : '';
    const prevPeek = preserveCursor ? this.peekSid : '';
    const prevTranscript = preserveCursor ? this.transcript : '';
    const prevCursor = preserveCursor ? this.cursor : 0;
    const prevAtTail = preserveCursor ? this.atTail : false;
    const next = util.generateRandomUUID();
    await request('login', this.endpoint(h).concat([h.pin, this.context.filesDir + '/' + key.id, await this.keySecret(key.id, false), next]));
    this.attachedMap().clear();
    this.catalogRows.clear(); this.owner = next; this.verifiedProtocolOwner = ''; this.launchCapCheckedOwner = ''; this.supportsLaunch = false; this.resetSession();
    if (preserveCursor) {
      this.sid = prevSid; this.peekSid = prevPeek; this.transcript = prevTranscript;
      this.cursor = prevCursor; this.atTail = prevAtTail;
    }
    appLog.info('SSH', 'Connected host=' + h.name + ' preserveCursor=' + String(preserveCursor) + ' in ' + String(Date.now() - t0) + 'ms');
  }
  restoreCursor(sid: string, transcriptId: string, tailOffset: number, root: string): void {
    if (!sid || !transcriptId || tailOffset < 0) return;
    this.peekSid = sid;
    this.transcript = transcriptId;
    this.cursor = tailOffset;
    this.atTail = true;
    try { this.root = directory(root || WORKSPACE); } catch { this.root = WORKSPACE; }
  }
  resetSession(): void { this.sid = ''; this.identity = ''; this.session = ''; this.token = ''; this.cursor = 0; this.transcript = ''; this.peekSid = ''; this.atTail=false; }
  private attachedMap(): Map<string, AttachedSession> {
    if (!this.attached) this.attached = new Map();
    return this.attached;
  }
  private syncCurrentToMap(): void {
    if (this.sid && this.owner && this.token && this.identity && this.session) {
      this.attachedMap().set(this.sid, {
        sid: this.sid,
        token: this.token,
        identity: this.identity,
        session: this.session,
        root: this.root,
        transcript: this.transcript,
        cursor: this.cursor,
        atTail: this.atTail
      });
    }
  }
  isAttached(sid: string): boolean {
    return !!sid && !!this.owner && this.attachedMap().has(sid);
  }
  attachedSids(): string[] {
    if (!this.owner) return [];
    const list: string[] = [];
    this.attachedMap().forEach((_slot: AttachedSession, id: string) => { list.push(id); });
    return list;
  }
  switchToAttached(sid: string): boolean {
    if (!sid || !this.owner) return false;
    this.syncCurrentToMap();
    const slot = this.attachedMap().get(sid);
    if (!slot) return false;
    this.sid = slot.sid;
    this.token = slot.token;
    this.identity = slot.identity;
    this.session = slot.session;
    this.root = slot.root;
    this.transcript = slot.transcript;
    this.cursor = slot.cursor;
    this.atTail = slot.atTail;
    this.peekSid = '';
    return true;
  }
  forgetAttached(sid: string): void {
    if (!sid) return;
    const token = this.attachedMap().get(sid)?.token;
    if (token) this.settings.delete(token);
    this.attachedMap().delete(sid);
    if (this.sid === sid) {
      this.sid = '';
      this.token = '';
      this.identity = '';
      this.session = '';
    }
  }
  async detachSession(sid: string): Promise<void> {
    if (!sid) return;
    const map = this.attachedMap();
    const slot = map.get(sid);
    const tok = slot?.token || (this.sid === sid ? this.token : '');
    this.settings.delete(tok);
    map.delete(sid);
    if (this.sid === sid) this.resetSession();
    if (this.owner && tok) {
      try { await request('detach', [this.owner, tok]); } catch { /* best effort */ }
    }
  }
  private processDrainReport(report: string): void {
    const trimmed = (report || '').trim();
    if (!trimmed) return;
    const map = this.attachedMap();
    const events: BackgroundDetachEvent[] = [];
    const lines = trimmed.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const parts = lines[i].split('\t');
      const deadTok = parts[0] || '';
      const reason = parts[1] || 'eof';
      if (!deadTok) continue;
      let matchedSid = '';
      map.forEach((slot: AttachedSession, id: string) => {
        if (slot.token === deadTok) matchedSid = id;
      });
      if (matchedSid) {
        this.settings.delete(deadTok);
        map.delete(matchedSid);
        if (this.sid === matchedSid && this.token === deadTok) {
          this.sid = ''; this.token = ''; this.identity = ''; this.session = '';
        }
        events.push({ sid: matchedSid, peerDetached: reason === 'detached' });
      }
    }
    if (events.length > 0 && this.onBackgroundDetached) {
      this.onBackgroundDetached(events);
    }
  }
  async drainBackground(): Promise<void> {
    if (!this.owner || this.attachedMap().size === 0) return;
    try {
      const report = await request('drain', [this.owner, '']);
      this.processDrainReport(report);
    } catch { /* best-effort background PTY maintenance */ }
  }
  boundTo(sid:string):boolean {
    return !!sid && sid===this.sid && !!this.owner && !!this.token && !!this.identity && !!this.session;
  }
  async detach():Promise<void> {
    const tok = this.token;
    const curSid = this.sid;
    this.settings.delete(tok);
    if (curSid) this.attachedMap().delete(curSid);
    this.resetSession();
    if (this.owner && tok) {
      try { await request('detach',[this.owner,tok]); } catch { /* best effort */ }
    }
  }
  async abort(): Promise<void> {
    const owner = this.owner;
    if (!owner) return;
    try { await request('abort', [owner]); } catch { /* best effort */ }
  }
  async online():Promise<boolean> {
    const owner = this.owner;
    if (!owner) return false;
    try {
      const ok = (await request('online',[owner])) === 'online';
      if (!ok && this.owner === owner) this.owner = '';
      return ok;
    } catch {
      if (this.owner === owner) this.owner = '';
      return false;
    }
  }
  async keepalive():Promise<boolean> {
    const owner = this.owner;
    if (!owner) return false;
    try {
      const ok = (await request('keepalive',[owner])) === 'online';
      if (!ok && this.owner === owner) this.owner = '';
      return ok;
    } catch {
      if (this.owner === owner) this.owner = '';
      return false;
    }
  }
  async close(): Promise<void> {
    const old = this.owner;
    this.attachedMap().clear();
    this.catalogRows.clear(); this.owner = ''; this.resetSession();
    if (old) await request('close', [old]);
  }
  async exec(cmd: string, input: string = ''): Promise<string> { return request('exec', [this.owner, cmd, input]); }
  async list(): Promise<Session[]> {
    const owner=this.owner;
    const known:Record<string,string>={};
    this.catalogRows.forEach((s:Session,id:string) => { if (s.revision) known[id]=s.revision; });
    if (!this.catalogProgram) this.catalogProgram=await this.raw('catalog.txt');
    const raw=await this.exec('CLAUDE_CONFIG_DIR='+quote(CONFIG)+' '+PACKED_PYTHON+' --known-revisions',
      this.catalogProgram+'\n'+JSON.stringify(known)+'\n');
    if (owner!==this.owner) throw Error('主机连接已更换');
    const next=new Map<string,Session>();
    const sessions:Session[]=[];
    for (const line of raw.trim().split('\n')) {
      if (!line) continue;
      const row=JSON.parse(line) as Session;
      if (!uuid.test(row.id)) continue;
      const session=row.unchanged ? this.catalogRows.get(row.id) : row;
      if (!session || (row.unchanged && session.revision!==row.revision)) throw Error('列表版本已变化，请重新读取');
      next.set(row.id,session);
      if (session.hasConversation) sessions.push(session);
    }
    this.catalogRows=next;
    return sessions;
  }
  private loadPriorTokens(sid: string): string[] {
    if (!sid) return [];
    if (!this.priorTokensBySid) this.priorTokensBySid = new Map();
    const cached = this.priorTokensBySid.get(sid);
    if (cached) return cached;
    try {
      const raw = this.store ? this.get('prior-tokens-' + sid) : '';
      const parsed = raw ? JSON.parse(raw) as string[] : [];
      const valid = Array.isArray(parsed) ? parsed.filter((v: string) => typeof v === 'string' && v.length >= 16).slice(0, 12) : [];
      this.priorTokensBySid.set(sid, valid);
      return valid;
    } catch {
      return [];
    }
  }
  private async rememberAttachToken(sid: string, token: string): Promise<void> {
    if (!sid || !token) return;
    if (!this.priorTokensBySid) this.priorTokensBySid = new Map();
    const prev = this.loadPriorTokens(sid);
    const next = [token].concat(prev.filter((t: string) => t !== token)).slice(0, 12);
    this.priorTokensBySid.set(sid, next);
    try {
      if (this.store) await this.save('prior-tokens-' + sid, JSON.stringify(next));
    } catch { /* best effort */ }
  }
  private async rpc(op: string, fields: Record<string,Object>): Promise<Envelope> {
    fields['op'] = op; fields['sid'] = this.sid; fields['runtime'] = 'managed'; fields['token'] = this.token;
    fields['identity'] = this.identity; fields['session'] = this.session; fields['config'] = CONFIG;
    if (this.sid) {
      const priors = this.loadPriorTokens(this.sid).filter((t: string) => t !== this.token);
      if (priors.length) fields['priorTokens'] = priors;
    }
    if (!this.controls) this.controls = await this.raw('controls.txt');
    const script = "import base64,zlib,sys;n={'__name__':'mobile'};exec(zlib.decompress(base64.b64decode(sys.stdin.buffer.readline())),n);n['serve']()";
    const reply = JSON.parse(await this.exec('python3 -I -B -c ' + quote(script), this.controls + '\n' + JSON.stringify(fields) + '\n')) as Envelope;
    return reply;
  }
  async steer(text: string, generation: string, queueOnly: boolean = false): Promise<SteerResult> {
    try {
      const reply = await this.rpc('send-now',{'text':text,'generation':generation,'queueOnly':queueOnly});
      if (!reply.ok || reply.data?.reason) {
        const reason = reply.data?.reason || '远端未接受立即插话';
        appLog.warn('Steer', 'send-now unavailable: ' + reason);
        return { status: 'unavailable', reason };
      }
      if (reply.data.submission === 'written') {
        appLog.info('Steer', 'send-now written sid=' + this.sid.slice(0, 8));
        return { status: 'written' };
      }
      return { status: 'uncertain', reason: '正文可能已贴入或提交，请核对后操作' };
    } catch (e) {
      const msg = (e as Error).message || String(e);
      appLog.warn('Steer', 'send-now error: ' + msg);
      return { status: 'uncertain', reason: msg };
    }
  }
  async directSteer(text: string, generation: string, sendNowHint?: string, extendedKeys: boolean = false, queueOnly: boolean = false): Promise<SteerResult> {
    const owner = this.owner;
    const token = this.token;
    const sid = this.sid, identity = this.identity, session = this.session;
    const sameTarget = (): boolean => this.boundTo(sid) && owner === this.owner && token === this.token &&
      identity === this.identity && session === this.session;
    const normalizedText = normalizeSteerText(text);
    const invalid = validateSteerText(normalizedText);
    if (invalid) return { status: 'unavailable', reason: invalid };
    if (!sameTarget() || !generation) return { status: 'unavailable', reason: '当前会话连接已变化' };
    const seq = queueOnly ? '\x18\r' : steerSequenceForHint(sendNowHint, extendedKeys || this.extendedKeysEnabled);
    try {
      await request('input', [owner, token, '\x1b[200~' + normalizedText.replace(/\n/g, '\r') + '\x1b[201~']);
      await new Promise<void>((resolve) => setTimeout(resolve, 120));
      if (!sameTarget()) return { status: 'uncertain', reason: '连接已变化，请核对终端输入框' };
      await request('input', [owner, token, seq]);
      appLog.info('Steer', 'Direct PTY steer sent sid=' + sid.slice(0, 8) + ' hint=' + (sendNowHint || 'default'));
      return { status: 'written' };
    } catch (e) {
      const msg = (e as Error).message || String(e);
      appLog.warn('Steer', 'Direct PTY steer error: ' + msg);
      return { status: 'uncertain', reason: msg };
    }
  }
  async control(op: string, fields: Record<string,Object> = {}): Promise<ControlData> {
    const token=this.token;
    if (op === 'read' && token && this.extendedKeysCheckedToken !== token) {
      this.extendedKeysCheckedToken = token;
      this.extendedKeysEnabled = false;
      fields['enableExtendedKeys'] = true;
    }
    const previous = this.settings.get(token);
    if (previous && ['read','open','select','apply','set-mode'].includes(op)) fields['confirmation'] = previous;
    const reply = await this.rpc(op,fields);
    if (!reply.ok || reply.data.reason) {
      if (this.token===token && reply.data.reason==='原终端连接已更换') await this.detach();
      throw Error(reply.data.reason || '远端控制失败');
    }
    if (reply.data.view?.extendedKeys === true && this.token === token) {
      this.extendedKeysEnabled = true;
    } else if (reply.data.view && this.extendedKeysEnabled && this.token === token) {
      reply.data.view.extendedKeys = true;
    }
    const state = reply.data.snapshot || reply.data;
    if (token && this.token === token && this.settings.get(token) === previous) {
      const confirmed = state.confirmation || reply.data.confirmation;
      if (confirmed) this.settings.set(token,confirmed);
      else if (state.view?.generation && (state.view.model || state.view.generation !== previous?.generation)) this.settings.delete(token);
    }
    applyHook(reply.data);
    if (reply.data.snapshot) applyHook(reply.data.snapshot);
    return reply.data;
  }
  async inspectSession(sid: string): Promise<EnsureReport> {
    if (!uuid.test(sid)) throw Error('会话 UUID 无效');
    const raw = await this.exec(ENTRY + ' inspect managed ' + sid);
    return parseEnsureReport(raw);
  }
  async detachQuietPeers(): Promise<ControlData | undefined> {
    if (!this.sid || !this.token || !this.identity || !this.session) return undefined;
    try {
      const res = await this.control('detach-peers', { 'includeSnapshot': true });
      return res.snapshot || res;
    } catch {
      return undefined;
    }
  }
  async detachPeersForce(): Promise<ControlData | undefined> {
    if (!this.sid || !this.token || !this.identity || !this.session) return undefined;
    try {
      const res = await this.control('detach-peers', { 'force': true, 'includeSnapshot': true });
      return res.snapshot || res;
    } catch {
      return undefined;
    }
  }
  async resolveSessionConflict(conflict: SessionConflict): Promise<void> {
    const sid = conflict.session.id;
    if (!uuid.test(sid)) throw Error('会话 UUID 无效');
    const fresh = await this.inspectSession(sid);
    if (fresh.state === 'active' || fresh.state === 'absent') {
      this.lastConflict = undefined;
      return;
    }
    if (fresh.unidentified && fresh.unidentified.length > 0) {
      this.lastConflict = buildConflictFromReport(conflict.session, fresh, conflict.reason);
      throw Error('远端存在未识别身份的 Claude 进程，已停止清理');
    }
    if (fresh.state === 'unmapped' && fresh.instances.length === 1) {
      const only = fresh.instances[0];
      if (!only.start || only.ambiguous) {
        this.lastConflict = buildConflictFromReport(conflict.session, fresh, conflict.reason);
        throw Error('远端残留进程身份无法唯一核验，已停止接管');
      }
      try {
        await this.exec(reclaimCommand('managed', sid, only.pid, only.start));
      } catch (e) {
        const msg = (e as Error).message || String(e);
        if (/Invalid session command/i.test(msg)) {
          throw Error('远端 /usr/local/bin/serversync-session 版本较旧，请先更新远端脚本');
        }
        throw Error(classifyProtocolError(msg).reason);
      }
      this.lastConflict = undefined;
      return;
    }
    if (fresh.state !== 'conflict' && fresh.state !== 'unmapped') {
      this.lastConflict = buildConflictFromReport(conflict.session, fresh, conflict.reason);
      throw Error('远端进程状态已变化，请重新检测');
    }
    const rec = recommendConflictResolution(fresh.instances);
    const keepPid = conflict.keepPid >= 0 && (conflict.keepPid === 0 || fresh.instances.some((i: ProcessInstance) => i.pid === conflict.keepPid))
      ? conflict.keepPid : rec.keepPid;
    const requestedPids = conflict.terminatePids.length > 0 && conflict.terminatePids.every((p: number) => fresh.instances.some((i: ProcessInstance) => i.pid === p))
      ? conflict.terminatePids : rec.terminatePids;
    const targets: TargetPidStart[] = [];
    for (const pid of requestedPids) {
      if (keepPid > 0 && pid === keepPid) continue;
      const inst = fresh.instances.find((i: ProcessInstance) => i.pid === pid);
      if (!inst || !inst.start || inst.ambiguous) {
        this.lastConflict = buildConflictFromReport(conflict.session, fresh, conflict.reason);
        throw Error('远端冲突进程列表已变化，请核对后重新确认');
      }
      targets.push({ pid: inst.pid, start: inst.start });
    }
    if (!targets.length) {
      this.lastConflict = buildConflictFromReport(conflict.session, fresh, conflict.reason);
      throw Error('没有可安全清理的冲突进程');
    }
    try {
      await this.exec(resolveCommand('managed', sid, keepPid, targets));
    } catch (e) {
      const msg = (e as Error).message || String(e);
      if (/Invalid session command/i.test(msg)) {
        throw Error('远端 /usr/local/bin/serversync-session 版本较旧，暂不支持在线清理多进程冲突（请先更新远端脚本）');
      }
      throw Error(classifyProtocolError(msg).reason);
    }
    this.lastConflict = undefined;
  }
  async open(s: Session, create: boolean, preserveTranscript: boolean = false): Promise<void> {
    if (!uuid.test(s.id)) throw Error('会话 UUID 无效');
    const keepCursor = preserveTranscript && !!this.transcript && (this.sid === s.id || this.peekSid === s.id);
    const savedTranscript = keepCursor ? this.transcript : '';
    const savedCursor = keepCursor ? this.cursor : 0;
    const savedAtTail = keepCursor ? this.atTail : false;
    const t0 = Date.now();
    this.lastConflict = undefined;
    const root = directory(s.cwd || WORKSPACE);
    if (this.verifiedProtocolOwner !== this.owner) {
      if (create) {
        const probeOut = (await this.exec(
          ENTRY + ' version && (grep -q \'action == "launch"\' ' + ENTRY + ' && echo LAUNCH_OK || true)'
        )).trim();
        const lines = probeOut.split('\n').map((l: string) => l.trim()).filter((l: string) => l.length > 0);
        const version = lines[0] || '';
        if (version !== '1') throw Error('服务器需要共享会话协议 v1，当前回传 ' + version);
        this.verifiedProtocolOwner = this.owner;
        this.launchCapCheckedOwner = this.owner;
        this.supportsLaunch = lines.indexOf('LAUNCH_OK') >= 0;
      } else {
        const version = (await this.exec(ENTRY + ' version')).trim();
        if (version !== '1') throw Error('服务器需要共享会话协议 v1，当前回传 ' + version);
        this.verifiedProtocolOwner = this.owner;
      }
    } else if (create && this.launchCapCheckedOwner !== this.owner) {
      const capOut = (await this.exec('grep -q \'action == "launch"\' ' + ENTRY + ' && echo LAUNCH_OK || true')).trim();
      this.launchCapCheckedOwner = this.owner;
      this.supportsLaunch = capOut.indexOf('LAUNCH_OK') >= 0;
    }
    if (create && (s.summary.length > 120 || /[\x00-\x1f\x7f]/.test(s.summary))) throw Error('会话标题无效');
    const useDirectLaunch = create && this.supportsLaunch;
    if (!useDirectLaunch) {
      const cmd = ENTRY + (create ? ' new managed ' : ' ensure managed ') + s.id + ' ' + quote(root) + (create && s.summary ? ' ' + quote('--name=' + s.summary) : '');
      let raw:string = '';
      for (let ensureAttempt = 0; ensureAttempt < 2; ensureAttempt++) {
        try {
          raw = await this.exec(cmd);
          break;
        } catch (e) {
          const failure = classifyProtocolError((e as Error).message);
          if (failure.blockKind === 'conflict' || failure.blockKind === 'unmapped' || failure.blockKind === 'uncertain') {
            let inspected: EnsureReport | undefined = undefined;
            try {
              inspected = await this.inspectSession(s.id);
            } catch { /* fallback below */ }
            if (inspected && inspected.state === 'active' && inspected.instances.length === 1 &&
                (!inspected.unidentified?.length || inspected.instances[0].canonical === true) && ensureAttempt === 0) {
              appLog.info('Session', 'Transient ' + failure.blockKind + ' cleared on inspect; retrying ensure sid=' + s.id.slice(0, 8));
              await new Promise<void>((resolve) => setTimeout(resolve, 220));
              continue;
            }
            if (inspected) {
              this.lastConflict = buildConflictFromReport(s, inspected, failure.reason);
            } else {
              const fallbackInstances: ProcessInstance[] = (failure.blockPids || []).map((pid: number): ProcessInstance => ({ pid: pid }));
              this.lastConflict = {
                session: s,
                kind: failure.blockKind,
                reason: failure.reason,
                instances: fallbackInstances,
                unidentified: failure.blockKind === 'uncertain' ? (failure.blockPids || []) : [],
                keepPid: 0,
                terminatePids: failure.blockPids || [],
                planReason: '清理远端冲突或残留进程并接回',
                busyExternal: false
              };
            }
          }
          throw Error(failure.reason);
        }
      }
      try {
        requireActiveReport(raw);
      } catch (e) {
        try {
          const parsed = parseEnsureReport(raw);
          this.lastConflict = buildConflictFromReport(s, parsed, (e as Error).message);
        } catch { /* ignore */ }
        throw e as Error;
      }
    }
    const token=util.generateRandomUUID();
    await this.rememberAttachToken(s.id, token);
    this.syncCurrentToMap();
    const prevSlot = this.attachedMap().get(s.id);
    const oldToken = prevSlot && prevSlot.token !== token ? prevSlot.token : '';
    const ptyCmd = useDirectLaunch
      ? ENTRY + ' launch managed ' + s.id + ' ' + token + ' ' + quote(root) + (s.summary ? ' ' + quote('--name=' + s.summary) : '')
      : ENTRY + ' attach managed ' + s.id + ' ' + token;
    await request('attach',[this.owner, ptyCmd, token]);
    // Keep other attached sessions in this.attached; only switch active pointers to the new channel.
    this.resetSession();
    this.root=root; this.sid=s.id; this.token=token;
    if (keepCursor) {
      this.transcript = savedTranscript;
      this.cursor = savedCursor;
      this.atTail = savedAtTail;
    }
    try {
      const maxConfirm = useDirectLaunch ? 16 : 8;
      const confirmDelay = useDirectLaunch ? 160 : 300;
      for (let i = 0; i < maxConfirm; i++) {
        const proof = await this.control('host-confirm', { 'detachPeers': true });
        if (proof.confirmed && proof.identity && proof.session) {
          this.identity = proof.identity; this.session = proof.session; this.lastConflict = undefined;
          this.syncCurrentToMap();
          if (oldToken && this.owner) {
            try { await request('detach', [this.owner, oldToken]); } catch { /* best effort */ }
          }
          appLog.info('Session', (useDirectLaunch ? 'Launched ' : 'Opened ') + 'sid=' + s.id.slice(0, 8) + ' keepCursor=' + String(keepCursor) + ' in ' + String(Date.now() - t0) + 'ms');
          return;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, confirmDelay));
      }
      // A competing process can appear between ensure and PTY attach.
      const afterRaw = await this.exec(ENTRY+' inspect managed '+s.id);
      try {
        requireActiveReport(afterRaw);
      } catch (e) {
        try {
          this.lastConflict = buildConflictFromReport(s, parseEnsureReport(afterRaw), (e as Error).message);
        } catch { /* ignore */ }
        throw e as Error;
      }
      throw Error('未收到当前终端的接回确认，请重新接回');
    } catch (e) {
      try {
        if (this.owner && token) await request('detach', [this.owner, token]);
      } catch { /* best effort */ }
      if (this.token === token) this.resetSession();
      throw e as Error;
    }
  }
  async peekMessages(sid: string, root: string, reconcileAgents?: Object[]): Promise<Page> {
    if (!uuid.test(sid)) throw Error('会话 UUID 无效');
    const resolvedRoot = directory(root || WORKSPACE);
    if (this.peekSid !== sid) {
      this.peekSid = sid;
      this.transcript = '';
      this.cursor = 0;
      this.atTail = false;
      this.root = resolvedRoot;
    }
    const req: Record<string, Object> = {
      'sid': sid,
      'config': CONFIG,
      'root': resolvedRoot,
      'identity': this.transcript,
      'offset': this.cursor,
      'recent': true,
      'recentTurns': 3,
      'turnBoundary': true,
      'fastForward': true,
      'skipSnapshots': true
    };
    if (reconcileAgents && reconcileAgents.length > 0 && this.transcript && this.cursor > 0) {
      req['reconcileAgents'] = reconcileAgents;
    }
    const page = await this.transcriptPage(req);
    this.transcript = page.identity;
    this.cursor = page.offset;
    this.atTail = !page.more;
    return page;
  }
  private async transcriptPage(req:Record<string,Object>):Promise<Page> {
    const param = new util.Base64Helper().encodeToStringSync(this.encoder.encodeInto(JSON.stringify(req)));
    if (!this.transcriptProgram) this.transcriptProgram=await this.raw('conversation.txt');
    return JSON.parse(await this.exec(PACKED_PYTHON+' '+quote(param),this.transcriptProgram+'\n')) as Page;
  }
  async messages(reconcileAgents?: Object[]): Promise<Page> {
    const token=this.token;
    try {
      const report = await request('drain', [this.owner, token]);
      this.processDrainReport(report);
    } catch (e) {
      const msg = (e as Error).message || '';
      if (token===this.token && (isPeerDetachedError(msg) || msg.includes('远端会话已结束或已切换'))) await this.detach();
      throw e as Error;
    }
    const req: Record<string, Object> = {'sid':this.sid,'config':CONFIG,'root':this.root,'identity':this.transcript,'offset':this.cursor,'recent':true,'recentTurns':3,'turnBoundary':true,'fastForward':true,'skipSnapshots':true};
    if (reconcileAgents && reconcileAgents.length > 0 && this.transcript && this.cursor > 0) {
      req['reconcileAgents'] = reconcileAgents;
    }
    const page = await this.transcriptPage(req);
    this.transcript = page.identity; this.cursor = page.offset; this.atTail=!page.more;
    this.syncCurrentToMap();
    return page;
  }
  async earlier(before:number,historyTurns:number):Promise<Page> {
    const log=this.transcript, session=this.sid || this.peekSid, token=this.token;
    if (!session || !log || before<=0 || before>this.cursor) throw Error('历史位置已变化，请重新读取');
    const page=await this.transcriptPage({'sid':session,'config':CONFIG,'root':this.root,'identity':log,'before':before,'historyTurns':historyTurns,'turnBoundary':true,'compactHistory':true,'skipSnapshots':true});
    if ((this.sid || this.peekSid)!==session || this.token!==token || this.transcript!==log || page.identity!==log || page.reset ||
        page.before===undefined || !Number.isSafeInteger(page.before) || page.before<0 || page.before>=before || page.offset!==before) {
      throw Error('会话记录已变化，请重新读取');
    }
    return page;
  }
  async fetchLifecycleQuota(): Promise<LifecycleQuota | undefined> {
    if (!this.owner) return undefined;
    if (!this.controls) this.controls = await this.raw('controls.txt');
    const script = "import base64,zlib,sys,json;n={'__name__':'mobile'};exec(zlib.decompress(base64.b64decode(sys.stdin.buffer.readline())),n);print(json.dumps(n['read_lifecycle_quota']()))";
    try {
      const out = (await this.exec('python3 -I -B -c ' + quote(script), this.controls + '\n')).trim();
      if (!out || out === 'null') return undefined;
      return JSON.parse(out) as LifecycleQuota;
    } catch (e) {
      appLog.warn('Quota', 'fetchLifecycleQuota failed: ' + ((e as Error).message || String(e)));
      return undefined;
    }
  }
  async fileCall(op: string, path: string, offset: number = 0, root: string = this.root, query: string = ''): Promise<string> {
    if (!this.owner) throw Error('请先连接远端主机');
    const req: Record<string,Object> = { 'op':op, 'root':browseRootPath(root), 'query':query, 'path':path, 'offset':offset, 'inlineLimit':524288 };
    const param = new util.Base64Helper().encodeToStringSync(this.encoder.encodeInto(JSON.stringify(req)));
    let cmd = 'python3 -I -B - ' + quote(param);
    if (op === 'open-preview') {
      // The Mac helper bounds reads and refuses symlinks. Convert its compressed reply into a small text/image preview.
      const convert = "import sys,json,zlib,base64;d=json.load(sys.stdin);b=zlib.decompress(base64.b64decode(d['data'])) if 'data' in d else None;t='png' if b and b.startswith(bytes.fromhex('89504e470d0a1a0a')) else 'jpeg' if b and b.startswith(bytes.fromhex('ffd8ff')) else '';r={'error':'文件超过预览上限或不支持预览'} if b is None else {'image':'data:image/'+t+';base64,'+base64.b64encode(b).decode()} if t else {'error':'暂不支持该二进制格式'} if bytes([0]) in b else {'text':b.decode('utf-8',errors='replace')};print(json.dumps(r))";
      cmd += ' | python3 -I -B -c ' + quote(convert);
    }
    return this.exec(cmd, await this.raw('workspace-read.py'));
  }
  async files(path: string, offset: number = 0, root: string = this.root): Promise<Files> {
    return JSON.parse(await this.fileCall('list',path,offset,root)) as Files;
  }
  async preview(path: string, root: string = this.root): Promise<FilePreview> {
    return JSON.parse(await this.fileCall('open-preview',path,0,root)) as FilePreview;
  }
  get projectRoot():string { return projectFileRoot(this.root); }
  async locate(ref: FileRef, baseRoot:string=this.projectRoot, lookup:boolean=true): Promise<Located> {
    try {
      return await findDelivery(ref, async (path:string, root?:string):Promise<Info> =>
        {
          try { return JSON.parse(await this.fileCall('inspect',path,0,root || baseRoot)) as Info; }
          catch (e) { throw Error((e as Error).message.trim()); }
        },
        lookup ? async (name:string, root?:string):Promise<Matches> => {
          const scoped = root || baseRoot;
          return JSON.parse(await this.fileCall('find',projectQueryPath(scoped,ref.path,name),0,scoped)) as Matches;
        } : undefined);
    } catch (e) {
      const msg = (e as Error).message || '';
      if (msg.endsWith('TTMUX_PATH_MISSING')) {
        throw Error('远端未找到该文件（可能尚未生成或已被移动）');
      }
      throw e as Error;
    }
  }
  async search(query:string,root:string):Promise<Matches> {
    return JSON.parse(await this.fileCall('search','',0,root,query)) as Matches;
  }
  async existsBatch(items: ExistsBatchItem[], root: string = this.projectRoot): Promise<Record<string, boolean>> {
    if (!items.length || !this.owner || !root) return {};
    const req: Record<string, Object> = { 'op': 'exists-batch', 'root': browseRootPath(root), 'path': '', 'items': items };
    const param = new util.Base64Helper().encodeToStringSync(this.encoder.encodeInto(JSON.stringify(req)));
    const raw = await this.exec('python3 -I -B - ' + quote(param), await this.raw('workspace-read.py'));
    const parsed = JSON.parse(raw) as ExistsBatchReply;
    return parsed.exists || {};
  }
  async upload(uri:string,name:string,id:string):Promise<string> {
    if (!this.identity) throw Error('请先接回会话');
    const token=this.token, root=directory(this.root);
    const file=fs.openSync(uri,fs.OpenMode.READ_ONLY);
    try {
      const info=fs.statSync(file.fd);
      if (!info.isFile()) throw Error('请选择普通文件');
      const spec:Record<string,Object>={'root':root,'name':name,'size':info.size};
      const param=new util.Base64Helper().encodeToStringSync(this.encoder.encodeInto(JSON.stringify(spec)));
      const cmd='python3 -I -B -c ' + quote(await this.raw('workspace-upload.py')) + ' ' + quote(param);
      const response=await request('upload',[this.owner,cmd,String(file.fd),String(info.size),id]);
      const br=response.indexOf('\n'), result=JSON.parse(response.slice(br+1)) as Uploaded;
      if (br!==64 || result.sha256!==response.slice(0,br) || result.bytes!==info.size) throw Error('附件内容校验失败');
      if (!result.name || /[\/\\\x00-\x1f\x7f]/.test(result.name) || result.name==='.' || result.name==='..') throw Error('附件回执路径无效');
      if (token!==this.token) throw Error('会话已更换，无法引用该附件');
      return '/workspace' + root.slice(WORKSPACE.length) + '/.tmp/' + result.name;
    } finally { fs.closeSync(file); }
  }
  async deleteUploadedAttachment(remotePath: string): Promise<void> {
    if (!this.owner || !remotePath) return;
    const idx = remotePath.lastIndexOf('/.tmp/');
    if (idx < 0) return;
    const name = remotePath.slice(idx + '/.tmp/'.length);
    if (!name || /[\/\\\x00-\x1f\x7f]/.test(name) || name === '.' || name === '..') return;
    const rawRoot = remotePath.slice(0, idx);
    let root = this.root;
    try {
      if (rawRoot.startsWith('/workspace')) root = directory(rawRoot);
    } catch { /* fallback to this.root */ }
    if (!root) return;
    const spec = new util.Base64Helper().encodeToStringSync(this.encoder.encodeInto(JSON.stringify({ 'op': 'delete', 'root': root, 'name': name })));
    try {
      await this.exec('python3 -I -B - ' + quote(spec), await this.raw('workspace-upload.py'));
      appLog.info('Attachment', 'Deleted remote .tmp/' + name);
    } catch (e) {
      appLog.warn('Attachment', 'Delete .tmp/' + name + ' failed: ' + ((e as Error).message || String(e)));
    }
  }
  async uploadProgress(id:string):Promise<number> { return Number(await request('upload-progress',[id])); }
  async cancelUpload(id:string):Promise<void> { await request('upload-cancel',[id]); }
  async download(path:string,root:string,target:string):Promise<void> {
    const meta = JSON.parse(await this.fileCall('stat',path,0,root)) as FileStat;
    await this.downloadWithMeta(path, root, target, meta);
  }
  private async downloadWithMeta(path:string,root:string,target:string,meta:FileStat):Promise<void> {
    const t0 = Date.now();
    const req: Record<string,Object> = {'op':'read','path':path,'root':directory(root),'version':meta.version};
    const param = new util.Base64Helper().encodeToStringSync(this.encoder.encodeInto(JSON.stringify(req)));
    if (!this.workspaceReadProgram) this.workspaceReadProgram = await this.raw('workspace-read.py');
    await request('download',[this.owner,'python3 -I -B - ' + quote(param),this.workspaceReadProgram,target]);
    const got = fs.statSync(target).size;
    if (got !== meta.size) throw Error('下载长度与远端文件不一致');
    appLog.info('Download', 'Downloaded ' + (path.split('/').pop() || path) + ' size=' + String(got) + 'B in ' + String(Date.now() - t0) + 'ms');
  }
  async downloadCached(path:string,root:string,cacheRoot:string,onProgress?:(sizeBytes:number,cached:boolean)=>void):Promise<string> {
    const name = path.split('/').pop() || '';
    if (!name || name === '.' || name === '..') throw Error('文件名无效');
    const meta = JSON.parse(await this.fileCall('stat',path,0,root)) as FileStat;
    const keySource = directory(root) + '|' + path + '|' + meta.version;
    let h = 2166136261;
    for (let i = 0; i < keySource.length; i++) {
      h ^= keySource.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const bucket = 'dl-' + (h >>> 0).toString(16) + '-' + String(meta.size);
    try { fs.mkdirSync(cacheRoot); } catch { /* exists */ }
    const dir = cacheRoot + '/' + bucket;
    try { fs.mkdirSync(dir); } catch { /* exists */ }
    const local = dir + '/' + name;
    try {
      const st = fs.statSync(local);
      if (st.size === meta.size) {
        onProgress?.(meta.size, true);
        appLog.info('Download', 'Cache hit ' + name + ' size=' + String(meta.size) + 'B');
        return local;
      }
    } catch { /* cache miss */ }
    onProgress?.(meta.size, false);
    const part = dir + '/.' + util.generateRandomUUID() + '.part';
    try {
      await this.downloadWithMeta(path, root, part, meta);
      try { fs.unlinkSync(local); } catch { /* none */ }
      fs.renameSync(part, local);
      return local;
    } catch (e) {
      try { fs.unlinkSync(part); } catch { /* ignore */ }
      throw e as Error;
    }
  }
  async sendPromptKey(data: string, generation: string): Promise<ControlData | undefined> {
    const target = this.token;
    const state = await this.control('read');
    if (!state.exclusive || this.token !== target || !generation || state.view?.generation !== generation) {
      throw Error('当前会话已切换或正在共享');
    }
    await request('input', [this.owner, target, data]);
    await new Promise<void>((resolve) => setTimeout(resolve, 220));
    try {
      return await this.control('read');
    } catch {
      return undefined;
    }
  }
  async answer(shown: Question, action: QuestionAction, generation: string): Promise<ControlData | undefined> {
    const target = this.token;
    let lastState: ControlData | undefined = undefined;
    const fetchPrompt = async (): Promise<Question | undefined> => {
      const state = await this.control('read');
      lastState = state;
      if (!state.exclusive || this.token !== target || !generation || state.view?.generation !== generation) throw Error('当前会话已切换或正在共享');
      return state.promptLines ? parseTerminalPromptLines(state.promptLines, state.promptStyledLines) : undefined;
    };
    const before = await fetchPrompt();
    if (!before || before.signature !== shown.signature) throw Error('问题已更新，请重新选择');
    const steps = buildPromptKeystrokes(before, action);
    if (!steps.length) throw Error('当前选项不可提交');
    const isTabSwitch = action.type === 'prevTab' || action.type === 'nextTab' || action.type === 'gotoTab' || action.type === 'skip';
    const isOptionAction = action.type === 'select' || action.type === 'toggle' || action.type === 'text' || action.type === 'submit';
    let navigated = false;
    for (const step of steps) {
      if (step.delayMs) await new Promise<void>((resolve) => setTimeout(resolve, step.delayMs));
      const navigation = step.data === '\x1b[A' || step.data === '\x1b[B';
      if (navigated && !navigation && isOptionAction) {
        const current = await fetchPrompt();
        const targetIndex = action.type === 'submit'
          ? (action.index !== undefined ? action.index : before.options.findIndex(o => o.isSubmit))
          : action.index;
        if (targetIndex !== undefined && targetIndex >= 0 && (!current || current.id !== shown.id || current.selectedIndex !== targetIndex)) {
          throw Error('选项位置已变化，请核对后再提交');
        }
        navigated = false;
      }
      await request('input', [this.owner, target, step.data]);
      if (navigation) navigated = true;
    }
    let tabFallbackSent = false;
    for (let i = 0; i < 5; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 180));
      const after = await fetchPrompt();
      if (!after || after.signature !== before.signature || after.id !== before.id) return lastState;
      // 若左右方向键在特定终端/焦态下未触发切页，自动用 Tab / Shift+Tab 兜底重发一次。
      if (isTabSwitch && !tabFallbackSent && i === 1 && (action.type === 'nextTab' || action.type === 'prevTab' || action.type === 'skip')) {
        tabFallbackSent = true;
        const fallbackKey = action.type === 'prevTab' ? '\x1b[Z' : '\t';
        await request('input', [this.owner, target, fallbackKey]);
      }
    }
    throw Error('远端问题仍未变化，请核对结果');
  }
  async bindLiveView(deviceId: string, sid: string, activityId: number, active: boolean): Promise<void> {
    const script = '/opt/claude-code/home/.ttmux/huawei-push-notify.py';
    const cmd = 'if [ -f ' + quote(script) + ' ]; then CLAUDE_CONFIG_DIR=' + quote(CONFIG) +
      ' python3 -I -B ' + quote(script) + ' --live-binding; fi';
    await this.exec(cmd, JSON.stringify({ deviceId: deviceId, sid: sid, activityId: activityId, active: active }));
  }
  async registerPushDevice(deviceId: string, pushToken: string): Promise<PushRegisterResult> {
    const cleanId = (deviceId || '').trim();
    const cleanToken = (pushToken || '').trim();
    if (!cleanId || !cleanToken || !this.owner) {
      return { registered: false, pushConfigured: false, deviceCount: 0 };
    }
    const py = [
      'import json,os,pathlib,sys,time',
      'req=json.loads(sys.stdin.read() or "{}")',
      'cfg=pathlib.Path(os.environ.get("CLAUDE_CONFIG_DIR") or "")',
      'base=cfg if cfg.is_dir() else (pathlib.Path.home() / ".claude")',
      'base.mkdir(parents=True,exist_ok=True)',
      'dev_path=base / "remote-push-devices.json"',
      'data={}',
      'if dev_path.is_file():',
      '    try:',
      '        data=json.loads(dev_path.read_text(encoding="utf-8"))',
      '    except Exception:',
      '        data={}',
      'devs=data.get("devices") if isinstance(data,dict) and isinstance(data.get("devices"),list) else []',
      'now=int(time.time())',
      'did=str(req.get("deviceId") or "").strip()',
      'tok=str(req.get("token") or "").strip()',
      'kept=[d for d in devs if isinstance(d,dict) and d.get("deviceId")!=did and d.get("token")!=tok]',
      'if did and tok:',
      '    kept.append({"deviceId":did,"token":tok,"platform":"harmonyos","updatedAt":now})',
      'kept=kept[-12:]',
      'tmp=base / (".remote-push-devices."+str(os.getpid())+".tmp")',
      'tmp.write_text(json.dumps({"devices":kept,"updatedAt":now},ensure_ascii=False,indent=2)+"\\n",encoding="utf-8")',
      'os.chmod(tmp,0o600)',
      'os.replace(tmp,dev_path)',
      'push_cfg=(base / "huawei-push-config.json").is_file() or (pathlib.Path.home() / ".ttmux/huawei-push-config.json").is_file()',
      'print(json.dumps({"registered":bool(did and tok),"pushConfigured":bool(push_cfg),"deviceCount":len(kept)}))'
    ].join('\n');
    const cmd = 'CLAUDE_CONFIG_DIR=' + quote(CONFIG) + ' python3 -I -B -c ' + quote(py);
    const out = await this.exec(cmd, JSON.stringify({ deviceId: cleanId, token: cleanToken }));
    try {
      const parsed = JSON.parse(out.trim()) as PushRegisterResult;
      return {
        registered: parsed.registered === true,
        pushConfigured: parsed.pushConfigured === true,
        deviceCount: typeof parsed.deviceCount === 'number' ? parsed.deviceCount : 0
      };
    } catch {
      return { registered: false, pushConfigured: false, deviceCount: 0 };
    }
  }
  async send(text: string, claim?: () => Promise<void>, fastIdle: boolean = false): Promise<boolean> {
    const owner = this.owner;
    const token = this.token;
    const sid=this.sid, identity=this.identity, session=this.session;
    const sameTarget=():boolean => this.boundTo(sid) && owner===this.owner && token===this.token &&
      identity===this.identity && session===this.session;
    if (!sameTarget()) throw Error('当前会话尚未接回，草稿已保留');
    validateMessage(text);
    const normalizedText = text.replace(/\r\n?/g, '\n');
    const pasteDelayMs = normalizedText.length <= 400 && !normalizedText.includes('\n') ? 60 : 120;
    if (fastIdle && !claim) {
      await request('input', [owner, token, '\x1b[200~' + normalizedText.replace(/\n/g, '\r') + '\x1b[201~']);
      try {
        await new Promise<void>((resolve) => setTimeout(resolve, pasteDelayMs));
        if (!sameTarget()) throw Error('会话已更换');
        await request('input', [owner, token, '\r']);
      } catch (e) {
        throw Error('已粘贴消息，提交回执未确认，请核对远端输入框后再操作。' + (e as Error).message);
      }
      return true;
    }
    const state = await this.control('read');
    if (!sameTarget()) throw Error('当前会话已更换');
    if (!state.exclusive && state.view?.canControl !== true) {
      if (claim) return false;
      throw Error('其他客户端正在操作或暂时无法确认空闲，草稿已保留，请稍后发送');
    }
    if (!writablePrompt(state.view,state.exclusive === true)) {
      if (claim || state.view?.openMenuField || state.view?.phase === 'busy' || state.view?.phase === 'approval' ||
          (state.promptLines && parseTerminalPromptLines(state.promptLines, state.promptStyledLines))) return false;
      throw Error('远端输入框尚未就绪，请核对终端中的草稿或菜单后重试');
    }
    if (!state.exclusive && (!state.view?.generation || !state.peerRevision)) throw Error('无法确认远端进程，请刷新后重试');
    if (claim) await claim();
    if (!sameTarget()) throw Error('当前会话已更换');
    await request('input', [owner, token, '\x1b[200~' + normalizedText.replace(/\n/g,'\r') + '\x1b[201~']);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, pasteDelayMs));
      if (!sameTarget()) throw Error('会话已更换');
      if (!state.exclusive) {
        const after=await this.control('read',{'expectedDraft':normalizedText});
        if (!after.view || after.view.canControl !== true || after.peerRevision!==state.peerRevision ||
            after.view.generation!==state.view?.generation || !after.draftMatches || !['draft','unknown'].includes(after.view.phase || '') ||
            after.view.openMenuField || after.view.pendingApprovalCount) throw Error('共享输入状态已变化');
      }
      if (!sameTarget()) throw Error('会话已更换');
      await request('input', [owner, token, '\r']);
    } catch (e) {
      throw Error('已粘贴消息，提交回执未确认，请核对远端输入框后再操作。'+(e as Error).message);
    }
    return true;
  }
}
