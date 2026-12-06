import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { pasteboard } from '@kit.BasicServicesKit';
import { util } from '@kit.ArkTS';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

export interface LogEntry {
  seq: number;
  time: string;
  level: LogLevel;
  tag: string;
  message: string;
}

const DOMAIN: number = 0xC1A0;
const HILOG_TAG: string = 'ClaudeRemote';
const MAX_RING: number = 400;
const MAX_FILE_BYTES: number = 512 * 1024;

function pad2(n: number): string {
  return n < 10 ? '0' + String(n) : String(n);
}

function pad3(n: number): string {
  return n < 10 ? '00' + String(n) : n < 100 ? '0' + String(n) : String(n);
}

function formatNow(): string {
  const d = new Date();
  return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' +
    pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) + '.' + pad3(d.getMilliseconds());
}

function sanitizeLine(msg: string): string {
  return msg.replace(/[\r\n]+/g, ' ').replace(/(password|passphrase|secret|token)\s*[:=]\s*\S+/gi, '$1=***').slice(0, 600);
}

class AppLogger {
  private dir: string = '';
  private filePath: string = '';
  private backupPath: string = '';
  private ring: LogEntry[] = [];
  private seq: number = 0;
  private encoder: util.TextEncoder = new util.TextEncoder();
  private decoder: util.TextDecoder = util.TextDecoder.create('utf-8');

  init(ctx: common.Context): void {
    if (this.dir) return;
    try {
      this.dir = ctx.filesDir + '/logs';
      this.filePath = this.dir + '/app.log';
      this.backupPath = this.dir + '/app.log.1';
      try { fs.mkdirSync(this.dir); } catch { /* already exists */ }
      this.loadTailFromDisk();
    } catch {
      this.dir = '';
    }
  }

  private loadTailFromDisk(): void {
    if (!this.filePath) return;
    try {
      const stat = fs.statSync(this.filePath);
      if (stat.size <= 0) return;
      const readLen = Math.min(stat.size, 64 * 1024);
      const file = fs.openSync(this.filePath, fs.OpenMode.READ_ONLY);
      try {
        const buf = new ArrayBuffer(readLen);
        const offset = Math.max(0, stat.size - readLen);
        const got = fs.readSync(file.fd, buf, { offset: offset, length: readLen });
        const text = this.decoder.decodeToString(new Uint8Array(buf, 0, got));
        const lines = text.split('\n').filter((l: string) => l.trim().length > 0);
        const start = Math.max(0, lines.length - MAX_RING);
        for (let i = start; i < lines.length; i++) {
          const parsed = this.parseLine(lines[i]);
          if (parsed) this.ring.push(parsed);
        }
      } finally {
        fs.closeSync(file);
      }
    } catch { /* No existing log file yet. */ }
  }

  private parseLine(line: string): LogEntry | undefined {
    const m = /^(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}) \[(INFO|WARN|ERROR)\] \[([^\]]+)\] (.*)$/.exec(line);
    if (!m) return undefined;
    this.seq += 1;
    return { seq: this.seq, time: m[1], level: m[2] as LogLevel, tag: m[3], message: m[4] };
  }

  private write(level: LogLevel, tag: string, msg: string): void {
    const clean = sanitizeLine(msg);
    const time = formatNow();
    this.seq += 1;
    const entry: LogEntry = { seq: this.seq, time: time, level: level, tag: tag, message: clean };
    this.ring.push(entry);
    if (this.ring.length > MAX_RING) {
      this.ring.splice(0, this.ring.length - MAX_RING);
    }
    const formatted = '[' + tag + '] ' + clean;
    try {
      if (level === 'ERROR') hilog.error(DOMAIN, HILOG_TAG, '%{public}s', formatted);
      else if (level === 'WARN') hilog.warn(DOMAIN, HILOG_TAG, '%{public}s', formatted);
      else hilog.info(DOMAIN, HILOG_TAG, '%{public}s', formatted);
    } catch { /* hilog unavailable in unit test environment */ }

    if (!this.filePath) return;
    try {
      try {
        const st = fs.statSync(this.filePath);
        if (st.size >= MAX_FILE_BYTES) {
          try { fs.unlinkSync(this.backupPath); } catch { /* ignore */ }
          try { fs.renameSync(this.filePath, this.backupPath); } catch { /* ignore */ }
        }
      } catch { /* file does not exist yet */ }
      const line = time + ' [' + level + '] [' + tag + '] ' + clean + '\n';
      const bytes = this.encoder.encodeInto(line);
      const fd = fs.openSync(this.filePath, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.APPEND);
      try {
        fs.writeSync(fd.fd, bytes.buffer, { offset: bytes.byteOffset, length: bytes.byteLength });
      } finally {
        fs.closeSync(fd);
      }
    } catch { /* best-effort disk log */ }
  }

  info(tag: string, msg: string): void { this.write('INFO', tag, msg); }
  warn(tag: string, msg: string): void { this.write('WARN', tag, msg); }
  error(tag: string, msg: string): void { this.write('ERROR', tag, msg); }

  entries(filter: string = 'ALL'): LogEntry[] {
    if (filter === 'ERROR') return this.ring.filter((e: LogEntry) => e.level === 'ERROR').slice().reverse();
    if (filter === 'WARN') return this.ring.filter((e: LogEntry) => e.level === 'WARN' || e.level === 'ERROR').slice().reverse();
    return this.ring.slice().reverse();
  }

  formatText(filter: string = 'ALL'): string {
    const items = this.entries(filter).reverse();
    return items.map((e: LogEntry) => e.time + ' [' + e.level + '] [' + e.tag + '] ' + e.message).join('\n');
  }

  async copyToClipboard(filter: string = 'ALL'): Promise<number> {
    const text = this.formatText(filter);
    if (!text) return 0;
    await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text));
    return text.split('\n').length;
  }

  clear(): void {
    this.ring = [];
    if (!this.filePath) return;
    try { fs.unlinkSync(this.filePath); } catch { /* ignore */ }
    try { fs.unlinkSync(this.backupPath); } catch { /* ignore */ }
  }

  count(): number {
    return this.ring.length;
  }
}

export const appLog: AppLogger = new AppLogger();
