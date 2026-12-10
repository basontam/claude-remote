import Foundation
import SQLite3

// The three tables and cursor semantics match HarmonyOS LocalStore. A page and its
// cursor must commit together, including pages that contain no visible messages.
final class LocalStore {
    static let shared = LocalStore()
    private let lock = NSRecursiveLock()
    private var db: OpaquePointer?
    private let location: URL
    private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    init(location: URL = URL.applicationSupportDirectory.appending(path:"ClaudeRemote/claude_remote_cache.db")) {
        self.location = location
    }
    deinit { sqlite3_close(db) }
    private func open() throws {
        guard db == nil else { return }
        try FileManager.default.createDirectory(at:location.deletingLastPathComponent(),withIntermediateDirectories:true,attributes:[.protectionKey:FileProtectionType.completeUntilFirstUserAuthentication])
        guard sqlite3_open(location.path,&db) == SQLITE_OK else { let e = failure(); sqlite3_close(db); db = nil; throw e }
        do {
            try query("PRAGMA journal_mode=WAL")
            try query("CREATE TABLE IF NOT EXISTS sessions(host_id TEXT NOT NULL,sid TEXT NOT NULL,summary TEXT NOT NULL,cwd TEXT NOT NULL,excerpt TEXT NOT NULL,mtime REAL NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(host_id,sid))")
            try query("CREATE TABLE IF NOT EXISTS messages(host_id TEXT NOT NULL,sid TEXT NOT NULL,pos INTEGER NOT NULL,event_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(host_id,sid,event_id))")
            try query("CREATE INDEX IF NOT EXISTS idx_messages_order ON messages(host_id,sid,pos)")
            try query("CREATE TABLE IF NOT EXISTS sync_state(host_id TEXT NOT NULL,sid TEXT NOT NULL,transcript_id TEXT NOT NULL,tail_offset INTEGER NOT NULL,earliest_before INTEGER NOT NULL,min_pos INTEGER NOT NULL,max_pos INTEGER NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(host_id,sid))")
            var version = 0
            try query("PRAGMA user_version") { version = Int(sqlite3_column_int($0,0)) }
            if version < 2 {
                // Keep old events readable offline. A fresh remote page replaces them atomically.
                try query("BEGIN IMMEDIATE")
                try query("UPDATE sync_state SET transcript_id='',tail_offset=0,earliest_before=0")
                try query("PRAGMA user_version=2")
                try query("COMMIT")
            }
        } catch { sqlite3_close(db); db = nil; throw error }
    }
    private func failure() -> RemoteError { RemoteError("会话数据库 · " + String(cString:sqlite3_errmsg(db))) }
    private func query(_ sql: String, _ args: [Any] = [], read: ((OpaquePointer) throws -> Void)? = nil) throws {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db,sql,-1,&statement,nil) == SQLITE_OK, let stmt = statement else { throw failure() }
        defer { sqlite3_finalize(stmt) }
        for (i,arg) in args.enumerated() {
            let slot = Int32(i+1), code: Int32
            switch arg {
            case let text as String: code = sqlite3_bind_text(stmt,slot,text,-1,transient)
            case let value as Int: code = sqlite3_bind_int64(stmt,slot,Int64(value))
            case let value as Double: code = sqlite3_bind_double(stmt,slot,value)
            default: throw RemoteError("数据库字段类型错误")
            }
            guard code == SQLITE_OK else { throw failure() }
        }
        var status = sqlite3_step(stmt)
        while status == SQLITE_ROW { try read?(stmt); status = sqlite3_step(stmt) }
        guard status == SQLITE_DONE else { throw failure() }
    }
    private func text(_ stmt: OpaquePointer, _ col: Int32) -> String { String(cString:sqlite3_column_text(stmt,col)) }
    func load(_ host: UUID, _ sid: String) throws -> Page? {
        lock.lock(); defer { lock.unlock() }; try open()
        let key:[Any] = [host.uuidString,sid]
        var state: [String:Any]?
        try query("SELECT transcript_id,tail_offset,earliest_before FROM sync_state WHERE host_id=? AND sid=?",key) { s in
            state = ["identity":self.text(s,0),"offset":Int(sqlite3_column_int64(s,1)),"before":Int(sqlite3_column_int64(s,2)),"reset":true]
        }
        guard var page = state else { return nil }
        var events: [[String:Any]] = []
        try query("SELECT payload FROM messages WHERE host_id=? AND sid=? ORDER BY pos",key) { s in
            events.append(try Remote.dict(self.text(s,0)))
        }
        page["events"] = events
        return try Page(page)
    }
    enum Change { case replace, append, prepend }
    @MainActor func save(_ host: UUID, row: SessionRow, log: String, offset: Int, before: Int, events: [Event], change: Change) throws {
        lock.lock(); defer { lock.unlock() }; try open()
        let key:[Any] = [host.uuidString,row.id]
        try query("BEGIN IMMEDIATE")
        do {
            var lo = 0, hi = -1, existing: String?
            try query("SELECT transcript_id,min_pos,max_pos FROM sync_state WHERE host_id=? AND sid=?",key) { s in
                existing = self.text(s,0); lo = Int(sqlite3_column_int64(s,1)); hi = Int(sqlite3_column_int64(s,2))
            }
            if change == .replace {
                try query("DELETE FROM messages WHERE host_id=? AND sid=?",key); lo = 0; hi = -1
            } else if let existing, existing != log { throw RemoteError("会话日志已替换，需要重新同步") }
            let first = change == .prepend ? lo - events.count : hi + 1
            guard let payloads = try Conversation.call("cachedPayloads",[events.map(\.raw)]).toArray() as? [String], payloads.count == events.count else { throw RemoteError("缓存编码失败") }
            for (i,event) in events.enumerated() {
                let payload = payloads[i]
                try query("INSERT OR REPLACE INTO messages(host_id,sid,pos,event_id,payload) VALUES(?,?,?,?,?)",key + [first+i,event.id,payload])
            }
            if change == .prepend { lo = first } else { hi += events.count }
            let now = Int(Date().timeIntervalSince1970*1000)
            try query("INSERT OR REPLACE INTO sync_state VALUES(?,?,?,?,?,?,?,?)",key + [log,offset,before,lo,hi,now])
            try query("INSERT OR REPLACE INTO sessions VALUES(?,?,?,?,?,?,?)",key + [row.summary,row.cwd,row.conversationExcerpt ?? "",row.mtime ?? 0,now])
            try query("COMMIT")
        } catch { try? query("ROLLBACK"); throw error }
    }
    func stats() throws -> (Int,Int) {
        lock.lock(); defer { lock.unlock() }; try open()
        var out = (0,0)
        try query("SELECT (SELECT COUNT(*) FROM sync_state),(SELECT COUNT(*) FROM messages)") { s in
            out = (Int(sqlite3_column_int64(s,0)),Int(sqlite3_column_int64(s,1)))
        }
        return out
    }
}
