import { common } from '@kit.AbilityKit';
import { relationalStore } from '@kit.ArkData';
import { Message } from '../desktop/interactions';
import { appLog } from './AppLog';

export interface CachedSessionData {
  records: Message[];
  transcriptId: string;
  tailOffset: number;
  earliestBefore: number;
  minPos: number;
  maxPos: number;
  updatedAt: number;
}

export interface LocalDbStats {
  sessions: number;
  messages: number;
}

export interface SessionMetaRecord {
  id: string;
  summary: string;
  cwd: string;
  conversationExcerpt?: string;
  mtime?: number;
}

const DB_NAME: string = 'claude_remote_cache.db';
const CACHE_SCHEMA_VERSION: string = '2';

function serializeCompactMessage(m: Message): string {
  if (m.kind === 'thinking' && m.text && m.text.length > 360) {
    const slim: Message = { id: m.id, kind: m.kind, text: m.text.slice(0, 360) + '…', time: m.time, cwd: m.cwd, usage: m.usage };
    return JSON.stringify(slim);
  }
  if (m.kind === 'result' && ((m.text && m.text.length > 800) || (m.patch && m.patch.length > 4000))) {
    const slim: Message = {
      id: m.id,
      kind: m.kind,
      text: m.text && m.text.length > 800 ? m.text.slice(0, 800) + '…' : (m.text || ''),
      tool: m.tool,
      name: m.name,
      time: m.time,
      cwd: m.cwd,
      isError: m.isError,
      failed: m.failed,
      patch: m.patch ? (m.patch.length > 4000 ? m.patch.slice(0, 4000) + '\n…' : m.patch) : undefined,
      agentPhase: m.agentPhase,
      stoppedAgentTask: m.stoppedAgentTask,
      backgroundTaskId: m.backgroundTaskId,
      stoppedShellTask: m.stoppedShellTask
    };
    return JSON.stringify(slim);
  }
  return JSON.stringify(m);
}

export class LocalStore {
  private ctx: common.Context;
  private store?: relationalStore.RdbStore = undefined;
  private initPromise?: Promise<relationalStore.RdbStore | undefined> = undefined;

  constructor(ctx: common.Context) {
    this.ctx = ctx;
  }

  private async ensureOpen(): Promise<relationalStore.RdbStore | undefined> {
    if (this.store) return this.store;
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async (): Promise<relationalStore.RdbStore | undefined> => {
      try {
        const t0 = Date.now();
        const cfg: relationalStore.StoreConfig = {
          name: DB_NAME,
          securityLevel: relationalStore.SecurityLevel.S1
        };
        const rdb = await relationalStore.getRdbStore(this.ctx, cfg);
        await rdb.executeSql(
          'CREATE TABLE IF NOT EXISTS sessions (' +
          'host_id TEXT NOT NULL, sid TEXT NOT NULL, summary TEXT NOT NULL, cwd TEXT NOT NULL, ' +
          'excerpt TEXT NOT NULL, mtime INTEGER NOT NULL, updated_at INTEGER NOT NULL, ' +
          'PRIMARY KEY(host_id, sid))'
        );
        await rdb.executeSql(
          'CREATE TABLE IF NOT EXISTS messages (' +
          'host_id TEXT NOT NULL, sid TEXT NOT NULL, pos INTEGER NOT NULL, event_id TEXT NOT NULL, ' +
          'payload TEXT NOT NULL, PRIMARY KEY(host_id, sid, event_id))'
        );
        await rdb.executeSql(
          'CREATE INDEX IF NOT EXISTS idx_messages_order ON messages(host_id, sid, pos)'
        );
        await rdb.executeSql(
          'CREATE TABLE IF NOT EXISTS sync_state (' +
          'host_id TEXT NOT NULL, sid TEXT NOT NULL, transcript_id TEXT NOT NULL, ' +
          'tail_offset INTEGER NOT NULL, earliest_before INTEGER NOT NULL, ' +
          'min_pos INTEGER NOT NULL, max_pos INTEGER NOT NULL, updated_at INTEGER NOT NULL, ' +
          'PRIMARY KEY(host_id, sid))'
        );
        await rdb.executeSql(
          'CREATE TABLE IF NOT EXISTS cache_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)'
        );
        let curVer = '';
        const verRs = await rdb.querySql("SELECT v FROM cache_meta WHERE k = 'schema_version'");
        try {
          if (verRs.goToFirstRow()) curVer = verRs.getString(0);
        } finally {
          verRs.close();
        }
        if (curVer !== CACHE_SCHEMA_VERSION) {
          // One-time refresh of cached transcript events so newly parsed background/thinkingSummary fields populate cleanly.
          await rdb.executeSql('DELETE FROM messages');
          await rdb.executeSql('DELETE FROM sync_state');
          await rdb.executeSql(
            "INSERT OR REPLACE INTO cache_meta (k, v) VALUES ('schema_version', ?)",
            [CACHE_SCHEMA_VERSION]
          );
          appLog.info('LocalStore', 'Migrated transcript cache to schema v' + CACHE_SCHEMA_VERSION);
        }
        this.store = rdb;
        appLog.info('LocalStore', 'SQLite RDB ready in ' + String(Date.now() - t0) + 'ms');
        return rdb;
      } catch (e) {
        appLog.error('LocalStore', 'SQLite init failed: ' + ((e as Error).message || String(e)));
        this.initPromise = undefined;
        return undefined;
      }
    })();
    return this.initPromise;
  }

  async saveSessionMeta(hostId: string, sid: string, summary: string, cwd: string, excerpt: string, mtime: number): Promise<void> {
    const rdb = await this.ensureOpen();
    if (!rdb || !hostId || !sid) return;
    try {
      await rdb.executeSql(
        'INSERT OR REPLACE INTO sessions(host_id, sid, summary, cwd, excerpt, mtime, updated_at) VALUES(?,?,?,?,?,?,?)',
        [hostId, sid, summary || '', cwd || '', excerpt || '', mtime || 0, Date.now()]
      );
    } catch (e) {
      appLog.warn('LocalStore', 'saveSessionMeta failed: ' + ((e as Error).message || String(e)));
    }
  }

  async loadSession(hostId: string, sid: string): Promise<CachedSessionData | undefined> {
    const rdb = await this.ensureOpen();
    if (!rdb || !hostId || !sid) return undefined;
    const t0 = Date.now();
    try {
      let transcriptId = '';
      let tailOffset = 0;
      let earliestBefore = 0;
      let minPos = 0;
      let maxPos = -1;
      let updatedAt = 0;
      const stateRs = await rdb.querySql(
        'SELECT transcript_id, tail_offset, earliest_before, min_pos, max_pos, updated_at FROM sync_state WHERE host_id=? AND sid=?',
        [hostId, sid]
      );
      try {
        if (stateRs.goToFirstRow()) {
          transcriptId = stateRs.getString(0);
          tailOffset = stateRs.getLong(1);
          earliestBefore = stateRs.getLong(2);
          minPos = stateRs.getLong(3);
          maxPos = stateRs.getLong(4);
          updatedAt = stateRs.getLong(5);
        } else {
          return undefined;
        }
      } finally {
        stateRs.close();
      }
      const records: Message[] = [];
      const msgRs = await rdb.querySql(
        'SELECT payload FROM messages WHERE host_id=? AND sid=? ORDER BY pos ASC',
        [hostId, sid]
      );
      try {
        while (msgRs.goToNextRow()) {
          try {
            records.push(JSON.parse(msgRs.getString(0)) as Message);
          } catch { /* skip malformed row */ }
        }
      } finally {
        msgRs.close();
      }
      appLog.info('LocalStore', 'Cache hit sid=' + sid.slice(0, 8) + ' records=' + String(records.length) +
        ' offset=' + String(tailOffset) + ' before=' + String(earliestBefore) + ' in ' + String(Date.now() - t0) + 'ms');
      return {
        records: records,
        transcriptId: transcriptId,
        tailOffset: tailOffset,
        earliestBefore: earliestBefore,
        minPos: minPos,
        maxPos: maxPos,
        updatedAt: updatedAt
      };
    } catch (e) {
      appLog.warn('LocalStore', 'loadSession failed: ' + ((e as Error).message || String(e)));
      return undefined;
    }
  }

  async replaceSession(
    hostId: string,
    sid: string,
    transcriptId: string,
    tailOffset: number,
    earliestBefore: number,
    records: Message[]
  ): Promise<void> {
    const rdb = await this.ensureOpen();
    if (!rdb || !hostId || !sid) return;
    const t0 = Date.now();
    try {
      rdb.beginTransaction();
      await rdb.executeSql('DELETE FROM messages WHERE host_id=? AND sid=?', [hostId, sid]);
      for (let i = 0; i < records.length; i++) {
        const m = records[i];
        await rdb.executeSql(
          'INSERT OR REPLACE INTO messages(host_id, sid, pos, event_id, payload) VALUES(?,?,?,?,?)',
          [hostId, sid, i, m.id, serializeCompactMessage(m)]
        );
      }
      const maxPos = records.length - 1;
      await rdb.executeSql(
        'INSERT OR REPLACE INTO sync_state(host_id, sid, transcript_id, tail_offset, earliest_before, min_pos, max_pos, updated_at) VALUES(?,?,?,?,?,?,?,?)',
        [hostId, sid, transcriptId, tailOffset, earliestBefore, 0, maxPos, Date.now()]
      );
      rdb.commit();
      appLog.info('LocalStore', 'Replaced sid=' + sid.slice(0, 8) + ' count=' + String(records.length) + ' in ' + String(Date.now() - t0) + 'ms');
    } catch (e) {
      try { rdb.rollBack(); } catch { /* ignore */ }
      appLog.warn('LocalStore', 'replaceSession failed: ' + ((e as Error).message || String(e)));
    }
  }

  async appendEvents(
    hostId: string,
    sid: string,
    transcriptId: string,
    tailOffset: number,
    earliestBefore: number | undefined,
    events: Message[]
  ): Promise<void> {
    const rdb = await this.ensureOpen();
    if (!rdb || !hostId || !sid) return;
    try {
      let minPos = 0;
      let maxPos = -1;
      let curBefore = earliestBefore !== undefined ? earliestBefore : 0;
      const stateRs = await rdb.querySql(
        'SELECT earliest_before, min_pos, max_pos FROM sync_state WHERE host_id=? AND sid=?',
        [hostId, sid]
      );
      try {
        if (stateRs.goToFirstRow()) {
          if (earliestBefore === undefined) curBefore = stateRs.getLong(0);
          minPos = stateRs.getLong(1);
          maxPos = stateRs.getLong(2);
        }
      } finally {
        stateRs.close();
      }
      rdb.beginTransaction();
      let nextPos = maxPos + 1;
      for (let i = 0; i < events.length; i++) {
        const m = events[i];
        await rdb.executeSql(
          'INSERT OR REPLACE INTO messages(host_id, sid, pos, event_id, payload) VALUES(?,?,?,?,?)',
          [hostId, sid, nextPos, m.id, serializeCompactMessage(m)]
        );
        nextPos += 1;
      }
      const finalMax = events.length > 0 ? nextPos - 1 : maxPos;
      await rdb.executeSql(
        'INSERT OR REPLACE INTO sync_state(host_id, sid, transcript_id, tail_offset, earliest_before, min_pos, max_pos, updated_at) VALUES(?,?,?,?,?,?,?,?)',
        [hostId, sid, transcriptId, tailOffset, curBefore, minPos, finalMax, Date.now()]
      );
      rdb.commit();
    } catch (e) {
      try { rdb.rollBack(); } catch { /* ignore */ }
      appLog.warn('LocalStore', 'appendEvents failed: ' + ((e as Error).message || String(e)));
    }
  }

  async prependEvents(
    hostId: string,
    sid: string,
    transcriptId: string,
    newEarliestBefore: number,
    events: Message[]
  ): Promise<void> {
    const rdb = await this.ensureOpen();
    if (!rdb || !hostId || !sid) return;
    try {
      let tailOffset = 0;
      let minPos = 0;
      let maxPos = -1;
      const stateRs = await rdb.querySql(
        'SELECT tail_offset, min_pos, max_pos FROM sync_state WHERE host_id=? AND sid=?',
        [hostId, sid]
      );
      try {
        if (stateRs.goToFirstRow()) {
          tailOffset = stateRs.getLong(0);
          minPos = stateRs.getLong(1);
          maxPos = stateRs.getLong(2);
        }
      } finally {
        stateRs.close();
      }
      rdb.beginTransaction();
      const startPos = minPos - events.length;
      for (let i = 0; i < events.length; i++) {
        const m = events[i];
        await rdb.executeSql(
          'INSERT OR REPLACE INTO messages(host_id, sid, pos, event_id, payload) VALUES(?,?,?,?,?)',
          [hostId, sid, startPos + i, m.id, serializeCompactMessage(m)]
        );
      }
      const finalMin = events.length > 0 ? startPos : minPos;
      await rdb.executeSql(
        'INSERT OR REPLACE INTO sync_state(host_id, sid, transcript_id, tail_offset, earliest_before, min_pos, max_pos, updated_at) VALUES(?,?,?,?,?,?,?,?)',
        [hostId, sid, transcriptId, tailOffset, newEarliestBefore, finalMin, maxPos, Date.now()]
      );
      rdb.commit();
      appLog.info('LocalStore', 'Prepended sid=' + sid.slice(0, 8) + ' count=' + String(events.length) + ' before=' + String(newEarliestBefore));
    } catch (e) {
      try { rdb.rollBack(); } catch { /* ignore */ }
      appLog.warn('LocalStore', 'prependEvents failed: ' + ((e as Error).message || String(e)));
    }
  }

  async getStats(): Promise<LocalDbStats> {
    const rdb = await this.ensureOpen();
    if (!rdb) return { sessions: 0, messages: 0 };
    let sessions = 0;
    let messages = 0;
    try {
      const rs1 = await rdb.querySql('SELECT COUNT(*) FROM sync_state', []);
      try { if (rs1.goToFirstRow()) sessions = rs1.getLong(0); } finally { rs1.close(); }
      const rs2 = await rdb.querySql('SELECT COUNT(*) FROM messages', []);
      try { if (rs2.goToFirstRow()) messages = rs2.getLong(0); } finally { rs2.close(); }
    } catch { /* ignore */ }
    return { sessions: sessions, messages: messages };
  }
}
