using Microsoft.Data.Sqlite;
using System.Text.Json;
using ServerSync.Core.Models;

internal sealed record PairState(string Host, string Local, string Remote, string Mode, string Status,
    string GitStatus, string? LastError = null, string[]? ConflictPaths = null, long CheckedAt = 0, bool Suspended = false, Dictionary<string,string>? ConflictVersions = null, string? GitConflictVersion = null)
{
    public string[]? ProtectedDeletes { get; init; }
    public long RetryAt { get; init; }
    public int RetryCount { get; init; }
    public bool Paused => Mode == "paused" || Suspended;
    public int Conflicts => ConflictPaths?.Length ?? 0;
}

internal sealed record PairBaseline(Dictionary<string,string> Files, string LocalGit, string RemoteGit);

internal sealed class WorkspacePairs : IDisposable
{
    readonly SqliteConnection db;
    readonly string directory;

    public WorkspacePairs(string database)
    {
        directory = Path.GetFullPath(database) + ".locks";
        Directory.CreateDirectory(directory);
        db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = database }.ToString());
        db.Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS workbench_pairs (
                id TEXT PRIMARY KEY, state TEXT NOT NULL, baseline TEXT
            );
            CREATE TABLE IF NOT EXISTS workbench_applied (
                id TEXT NOT NULL, path TEXT NOT NULL, stamp TEXT, PRIMARY KEY(id,path)
            );
            CREATE TABLE IF NOT EXISTS workbench_delete_intents (
                id TEXT NOT NULL, path TEXT NOT NULL, flow INTEGER NOT NULL, PRIMARY KEY(id,path)
            );
            CREATE TABLE IF NOT EXISTS workbench_history (
                seq INTEGER PRIMARY KEY, at TEXT NOT NULL, host TEXT NOT NULL, local TEXT NOT NULL, remote TEXT NOT NULL,
                direction TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, source_bytes INTEGER, is_dir INTEGER NOT NULL
            );
            """;
        cmd.ExecuteNonQuery();
    }

    // Only empty-target downloads use this short-lived confirmation. Publication still
    // verifies the source and staging tree against it and refuses a newly occupied target.
    public void RememberDownloadPreview(Guid id,string token,byte[] snapshot)
    {
        using var cmd=db.CreateCommand();
        cmd.CommandText="""
            CREATE TABLE IF NOT EXISTS workbench_download_previews (
                id TEXT PRIMARY KEY, token TEXT NOT NULL, snapshot BLOB NOT NULL, created INTEGER NOT NULL
            );
            DELETE FROM workbench_download_previews WHERE created < unixepoch()-3600;
            INSERT OR REPLACE INTO workbench_download_previews VALUES($id,$token,$snapshot,unixepoch());
            DELETE FROM workbench_download_previews WHERE rowid NOT IN
                (SELECT rowid FROM workbench_download_previews ORDER BY rowid DESC LIMIT 4);
            """;
        cmd.Parameters.AddWithValue("$id",id.ToString());
        cmd.Parameters.AddWithValue("$token",token);
        cmd.Parameters.AddWithValue("$snapshot",snapshot);
        cmd.ExecuteNonQuery();
    }

    public byte[]? TakeDownloadPreview(Guid id,string token)
    {
        using var cmd=db.CreateCommand();
        cmd.CommandText="SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_download_previews'";
        if(cmd.ExecuteScalar()==null)return null;
        cmd.CommandText="""
            DELETE FROM workbench_download_previews WHERE id=$id AND token=$token AND created>=unixepoch()-3600
            RETURNING snapshot;
            """;
        cmd.Parameters.AddWithValue("$id",id.ToString());
        cmd.Parameters.AddWithValue("$token",token);
        return cmd.ExecuteScalar() as byte[];
    }

    public PairState[] All()
    {
        using var cmd = db.CreateCommand();
        cmd.CommandText = "SELECT state FROM workbench_pairs ORDER BY id";
        using var rows = cmd.ExecuteReader();
        var result = new List<PairState>();
        while (rows.Read()) result.Add(JsonSerializer.Deserialize<PairState>(rows.GetString(0))!);
        return result.ToArray();
    }

    public (PairState? State, PairBaseline? Baseline) Read(Guid id)
    {
        using var cmd = db.CreateCommand();
        cmd.CommandText = "SELECT state,baseline FROM workbench_pairs WHERE id=$id";
        cmd.Parameters.AddWithValue("$id",id.ToString());
        using var rows = cmd.ExecuteReader();
        if (!rows.Read()) return (null,null);
        var state=JsonSerializer.Deserialize<PairState>(rows.GetString(0));
        var baseline=rows.IsDBNull(1)?null:JsonSerializer.Deserialize<PairBaseline>(rows.GetString(1));
        rows.Close();
        if(baseline!=null)
        {
            cmd.CommandText="SELECT path,stamp FROM workbench_applied WHERE id=$id";
            using var applied=cmd.ExecuteReader();
            while(applied.Read())
            {
                if(applied.IsDBNull(1))baseline.Files.Remove(applied.GetString(0));
                else baseline.Files[applied.GetString(0)]=applied.GetString(1);
            }
        }
        return (state,baseline);
    }

    public sealed record HistoryEvent(long Seq,string At,string Host,string Local,string Remote,string Direction,
        string Kind,string Path,long? SourceBytes,bool IsDir);

    public List<HistoryEvent> History(long after)
    {
        using var cmd=db.CreateCommand();
        cmd.CommandText="SELECT seq,at,host,local,remote,direction,kind,path,source_bytes,is_dir FROM workbench_history WHERE seq>$after ORDER BY seq LIMIT 256";
        cmd.Parameters.AddWithValue("$after",after);
        using var rows=cmd.ExecuteReader();
        var result=new List<HistoryEvent>();
        while(rows.Read())result.Add(new(rows.GetInt64(0),rows.GetString(1),rows.GetString(2),rows.GetString(3),rows.GetString(4),
            rows.GetString(5),rows.GetString(6),rows.GetString(7),rows.IsDBNull(8)?null:rows.GetInt64(8),rows.GetBoolean(9)));
        return result;
    }

    public void Record(PairState state,string direction,string kind,string path,long? sourceBytes=null,bool isDir=false,SqliteTransaction? tx=null)
    {
        using var cmd=db.CreateCommand();
        cmd.Transaction=tx;
        cmd.CommandText="""
            INSERT INTO workbench_history(at,host,local,remote,direction,kind,path,source_bytes,is_dir)
            VALUES($at,$host,$local,$remote,$direction,$kind,$path,$bytes,$dir)
            """;
        cmd.Parameters.AddWithValue("$at",DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ",System.Globalization.CultureInfo.InvariantCulture));
        cmd.Parameters.AddWithValue("$host",state.Host);
        cmd.Parameters.AddWithValue("$local",state.Local);
        cmd.Parameters.AddWithValue("$remote",state.Remote);
        cmd.Parameters.AddWithValue("$direction",direction);
        cmd.Parameters.AddWithValue("$kind",kind);
        cmd.Parameters.AddWithValue("$path",path);
        cmd.Parameters.AddWithValue("$bytes",(object?)sourceBytes??DBNull.Value);
        cmd.Parameters.AddWithValue("$dir",isDir);
        cmd.ExecuteNonQuery();
    }

    // 每个成功落位的文件立即记账，即使来源在整批复核前再次修改或删除，也能辨认变化方向。
    public void RecordApplied(Guid id,PairState state,PairBaseline baseline,FileChange item)
    {
        var stamp=item.ExpectedSource ?? throw new InvalidOperationException("缺少传输前的来源校验");
        using var tx=db.BeginTransaction();
        using var cmd=db.CreateCommand();
        cmd.Transaction=tx;
        cmd.CommandText="INSERT OR REPLACE INTO workbench_applied(id,path,stamp) VALUES($id,$path,$stamp)";
        cmd.Parameters.AddWithValue("$id",id.ToString());
        cmd.Parameters.AddWithValue("$path",item.Path);
        cmd.Parameters.AddWithValue("$stamp",stamp=="missing"?DBNull.Value:stamp);
        cmd.ExecuteNonQuery();
        Record(state,item.Flow==ChangeFlow.LocalToRemote?"upload":"download",item.Kind.ToString(),item.Path,
            item.IsDir || item.Kind==ChangeKind.Delete?null:item.SourceBytes,item.IsDir,tx);
        tx.Commit();
        if(stamp=="missing")baseline.Files.Remove(item.Path);
        else baseline.Files[item.Path]=stamp;
    }

    public Dictionary<string,ChangeFlow> ReadDeleteIntents(Guid id)
    {
        using var cmd = db.CreateCommand();
        cmd.CommandText = "SELECT path,flow FROM workbench_delete_intents WHERE id=$id";
        cmd.Parameters.AddWithValue("$id",id.ToString());
        using var rows = cmd.ExecuteReader();
        var result = new Dictionary<string,ChangeFlow>(StringComparer.Ordinal);
        while (rows.Read()) result.Add(rows.GetString(0),(ChangeFlow)rows.GetInt32(1));
        return result;
    }

    public void RecordDeleteIntent(Guid id, FileChange change)
    {
        using var cmd = db.CreateCommand();
        cmd.CommandText = """
            INSERT INTO workbench_delete_intents(id,path,flow) VALUES($id,$path,$flow)
            ON CONFLICT(id,path) DO UPDATE SET flow=excluded.flow
            """;
        cmd.Parameters.AddWithValue("$id",id.ToString());
        cmd.Parameters.AddWithValue("$path",change.Path);
        cmd.Parameters.AddWithValue("$flow",(int)change.Flow);
        cmd.ExecuteNonQuery();
    }

    public void Save(Guid id, PairState state, PairBaseline? baseline = null, PairState? previous = null, ChangeFlow? gitFlow = null,
        IReadOnlyList<string>? resolvedDeletes = null, bool resetDeleteIntents = false)
    {
        using var tx=db.BeginTransaction();
        using var cmd = db.CreateCommand();
        cmd.Transaction=tx;
        cmd.CommandText = """
            INSERT INTO workbench_pairs(id,state,baseline) VALUES($id,$state,$base)
            ON CONFLICT(id) DO UPDATE SET state=excluded.state, baseline=coalesce(excluded.baseline,workbench_pairs.baseline)
            """;
        cmd.Parameters.AddWithValue("$id",id.ToString());
        cmd.Parameters.AddWithValue("$state",JsonSerializer.Serialize(state));
        cmd.Parameters.AddWithValue("$base",baseline == null ? DBNull.Value : JsonSerializer.Serialize(baseline));
        cmd.ExecuteNonQuery();
        if(baseline!=null)
        {
            cmd.CommandText="DELETE FROM workbench_applied WHERE id=$id";
            cmd.ExecuteNonQuery();
        }
        if(resetDeleteIntents)
        {
            cmd.CommandText="DELETE FROM workbench_delete_intents WHERE id=$id";
            cmd.ExecuteNonQuery();
        }
        else if(resolvedDeletes is {Count:>0})
        {
            cmd.CommandText="DELETE FROM workbench_delete_intents WHERE id=$id AND path=$path";
            var path=cmd.Parameters.Add("$path",SqliteType.Text);
            foreach(var resolved in resolvedDeletes)
            {
                path.Value=resolved;
                cmd.ExecuteNonQuery();
            }
        }
        if(previous!=null)
        {
            if(previous.GitConflictVersion!=state.GitConflictVersion)
                Record(state,"compare",state.GitConflictVersion==null?"conflict-cleared":previous.GitConflictVersion==null?"conflict-open":"conflict-changed",".git",tx:tx);
            var old=(previous.ConflictPaths??[]).ToHashSet(StringComparer.Ordinal);
            foreach(var path in state.ConflictPaths??[])
            {
                if(!old.Remove(path))Record(state,"compare","conflict-open",path,tx:tx);
                else if(previous.ConflictVersions?.GetValueOrDefault(path) is string version &&
                    state.ConflictVersions?.GetValueOrDefault(path)!=version)Record(state,"compare","conflict-changed",path,tx:tx);
            }
            foreach(var path in old)Record(state,"compare","conflict-cleared",path,tx:tx);
        }
        if(gitFlow!=null)Record(state,gitFlow==ChangeFlow.LocalToRemote?"upload":"download","git",".git",tx:tx);
        tx.Commit();
    }

    public async Task<FileStream> Lock(Guid id,CancellationToken ct)
    {
        var path = Path.Combine(directory,id.ToString("N"));
        for (int i=0;;i++)
        {
            ct.ThrowIfCancellationRequested();
            try { return new FileStream(path,FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.None); }
            catch (IOException) when (i<120) { await Task.Delay(250,ct); }
        }
    }

    public void CheckOverlap(Workspace ws)
    {
        foreach (var p in All())
        {
            bool sameLocal = string.Equals(ws.LocalPath,p.Local,StringComparison.OrdinalIgnoreCase);
            bool sameHost = string.Equals(ws.SshHost,p.Host,StringComparison.OrdinalIgnoreCase);
            if (sameLocal && sameHost && ws.RemotePath==p.Remote) continue;
            if (p.Paused) continue;
            if (Overlap(ws.LocalPath,p.Local,Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase) ||
                sameHost && Overlap(ws.RemotePath,p.Remote,'/',StringComparison.Ordinal))
                throw new IOException($"目录与后台任务重叠，请先暂停对应任务：{p.Local} ↔ {p.Host}:{p.Remote}");
        }
    }

    static bool Overlap(string a,string b,char separator,StringComparison comparison) =>
        a.Equals(b,comparison) || a.StartsWith(b+separator,comparison) || b.StartsWith(a+separator,comparison);

    public void Dispose() => db.Dispose();
}
