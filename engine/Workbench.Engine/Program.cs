using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using ServerSync.Core.Bootstrap;
using ServerSync.Core.Git;
using ServerSync.Core.Models;
using ServerSync.Core.Mutagen;
using ServerSync.Core.Observability;
using ServerSync.Core.Platform;
using ServerSync.Core.Scanning;
using ServerSync.Core.Terminal;

internal static partial class Program
{
    static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        Converters = { new JsonStringEnumConverter() }
    };

    static void Send(string type, object data) =>
        Console.WriteLine(JsonSerializer.Serialize(new { type, data }, Json));

    static async Task<int> Main()
    {
        // Apple bsdtar otherwise adds AppleDouble (._*) entries that do not exist in the verified source tree.
        if (OperatingSystem.IsMacOS()) Environment.SetEnvironmentVariable("COPYFILE_DISABLE", "1");
        Console.InputEncoding = Console.OutputEncoding = new UTF8Encoding(false);
        try
        {
            using var request = JsonDocument.Parse(await Console.In.ReadToEndAsync());
            var root = request.RootElement;
            string Field(string key) => root.TryGetProperty(key, out var val) ? val.GetString() ?? "" : "";
            using var cancellation = new CancellationTokenSource();
            var cancelPath = Field("cancelPath");
            using var monitor = string.IsNullOrEmpty(cancelPath) ? null :
                new Timer(_ => { if (File.Exists(cancelPath)) cancellation.Cancel(); }, null, 0, 150);
            var ct = cancellation.Token;
            var host = Field("host");
            if (!Regex.IsMatch(host, @"\A[a-zA-Z0-9_][a-zA-Z0-9_.@-]{0,254}\z"))
                throw new ArgumentException("请输入有效的 SSH 主机或别名");
            var ws = new Workspace
            {
                Id = Path.IsPathFullyQualified(Field("local")) ? PairId(host,Field("local"),Field("remote")) : Guid.Empty,
                Name = host, SshHost = host, LocalPath = Field("local"), RemotePath = Field("remote"),
                RemoteRootPath = "/opt/claude-code/workspace", ClaudeCommand = "claude-managed",
                RemoteClaudeConfigDir = Field("configDir") is {Length:>0} configDir ? configDir : "/opt/claude-code/home/.claude", ClaudeSessionId = Field("session")
            };
            var op = Field("op");
            var watcher = Field("mutagen") is {Length:>0} tool ? new MutagenBridge(tool) : null;
            var sessions = new ClaudeSessionService();
            object result;
            if (op == "file-hash-policy") result = ContentHasher.ShouldNormalizeLineEndings(Field("path"));
            else if (op=="background-history")
            {
                using var pairs=new WorkspacePairs(Field("database"));
                long.TryParse(Field("after"),out var after);
                result=pairs.History(after);
            }
            else if (op is "background" or "managed-pairs" or "migrate-watchers")
                result = await ListPairs(Field("database"), watcher, op, ct);
            else if(op=="diagnose")
            {
                var health=await new HealthService().CheckAsync(ws,ct:ct);
                var auth=health.Items.FirstOrDefault(i=>i.Name=="Claude 登录");
                result=new {ssh=health.SshOk,directory=health.RemoteDirectoryExists,claude=auth?.Ok==true,
                    detail=health.SshOk?health.AuthSummary:health.Items.First(i=>i.Name=="SSH 连接").Detail};
            }
            else if (op == "sessions") result = (await sessions.ListAsync(ws)).Where(s => s.HasConversation).ToList();
            else if (op == "resume")
            {
                if (!Guid.TryParse(ws.ClaudeSessionId, out _)) throw new ArgumentException("会话 ID 无效");
                var session = (await sessions.ListAsync(ws)).FirstOrDefault(s => s.Id == ws.ClaudeSessionId)
                    ?? throw new IOException("此主机上的会话已无法找到，请刷新会话");
                var launch = TtmuxLauncher.PrepareClaudeLaunch(ws, session.Id, session);
                var opened = await new TtmuxLauncher(Field("executable"),new TtmuxPipeClient(Field("pipe") is {Length:>0} pipe ? pipe : "ttmux")).OpenClaudeAsync(launch, session.Title, ws.LocalPath, attachmentRoot:ws.RemotePath);
                if (!opened.Success || opened.Unconfirmed) throw new IOException(opened.Message ?? "无法确认会话恢复");
                result = opened;
            }
            else
            {
                if (op is not ("preview" or "execute" or "set-mode" or "tick")) throw new ArgumentException("未知操作");
                if (!Path.IsPathFullyQualified(ws.LocalPath) || !ws.RemotePath.StartsWith('/') ||
                    ws.RemotePath.Split('/').Any(p => p == "..") || ws.RemotePath.Any(char.IsControl))
                    throw new ArgumentException("请先选择本地和远端绝对路径");
                ws.LocalPath = Path.TrimEndingDirectorySeparator(Path.GetFullPath(ws.LocalPath));
                ws.RemotePath = ws.RemotePath.TrimEnd('/');
                if (ws.LocalPath == Path.GetPathRoot(ws.LocalPath) || ws.RemotePath.Length == 0)
                    throw new ArgumentException("请选择项目目录");
                if(OperatingSystem.IsMacOS())
                    ws.ExcludeRules.AddRange([".build",".serversync-recovery",".serversync-incoming-*",".env",".env.*","*.pem","*.key","id_rsa","id_ed25519","*.p12","*.pfx"]);
                var flow = Field("direction") == "upload" ? ChangeFlow.LocalToRemote : ChangeFlow.RemoteToLocal;
                var manual = OperatingSystem.IsMacOS() && Field("previewMode")=="native";
                if(manual && Field("direction") is not ("upload" or "download"))throw new ArgumentException("方向无效");
                if(manual && op=="preview")
                {
                    Send("result",await MacRsyncStage.Native(ws,"preview",flow==ChangeFlow.LocalToRemote,ct));
                    return 0;
                }
                await using var connection = MacSyncConnection.Begin(host);
                using var pairs = new WorkspacePairs(Field("database"));
                using var pairLock = await pairs.Lock(ws.Id,ct);
                var (saved,baseline) = pairs.Read(ws.Id);
                var state = saved ?? new PairState(ws.SshHost,ws.LocalPath,ws.RemotePath,"download","等待同步","等待校验");
                if (op=="preview")
                {
                    var plan=await Inspect(ws,flow,ct,baseline);
                    if(OperatingSystem.IsMacOS() && flow==ChangeFlow.RemoteToLocal && baseline==null &&
                        plan.Bootstrap && plan.BlockedReason==null && plan.Changes.Count is >0 and <=8000 &&
                        !plan.Git.Remote.IsRepository && plan.Changes.All(change=>change.Kind==ChangeKind.Add))
                    {
                        var encoded=JsonSerializer.SerializeToUtf8Bytes(new FirstDownloadPreview(plan,plan.Remote),Json);
                        if(encoded.Length<=4*1024*1024)pairs.RememberDownloadPreview(ws.Id,plan.Token,encoded);
                    }
                    result=plan.Bootstrap ? plan with { SourceCounts=await CountSource(ws,flow,ct) } : plan;
                }
                else if(manual && op=="execute")
                {
                    await using var lease=await RemoteProjectLock.TryAcquire(ws,ct)
                        ?? throw new IOException("远端项目正在同步，请稍后再试");
                    using(var registration=await pairs.Lock(Guid.Empty,ct))
                    {
                        pairs.CheckOverlap(ws);
                        await RetireWatcher(ws,watcher,ct);
                    }
                    var approved=root.TryGetProperty("approvedPaths",out var paths)?paths.Deserialize<string[]>():null;
                    JsonElement completed;
                    try
                    {
                        completed=await MacRsyncStage.Native(ws,"manual",flow==ChangeFlow.LocalToRemote,lease.Token,
                            approvedPaths:approved,progress:row=>{if(row.TryGetProperty("phase",out _))Send("progress",row);});
                    }
                    catch(Exception error)
                    {
                        pairs.Save(ws.Id,state with {Suspended=true,Status="同步未完成",LastError=error.Message});
                        throw;
                    }
                    // Capture common versions after the transfer so later automatic sync can distinguish side edits.
                    string? backgroundWarning=null;
                    try
                    {
                        var after=await Inspect(ws,flow,lease.Token);
                        Verify(after);
                        var next=state with {Suspended=false,ConflictPaths=[],ProtectedDeletes=[],ConflictVersions=null,
                            GitConflictVersion=null,LastError=null,RetryAt=0,RetryCount=0,
                            Status=state.Mode=="paused"?"已暂停":"等待检查",GitStatus=GitLabel(after)};
                        pairs.Save(ws.Id,next,FromAligned(after),state,resetDeleteIntents:true);
                    }
                    catch(Exception error) when(!lease.Token.IsCancellationRequested)
                    {
                        backgroundWarning="传输已完成，后台同步基线未更新："+error.Message;
                        pairs.Save(ws.Id,state with {Suspended=true,Status="后台同步待检查",LastError=backgroundWarning});
                    }
                    result=new {items=completed.GetProperty("items").GetInt32(),
                        warnings=completed.GetProperty("warnings").Deserialize<string[]>()!.Concat(backgroundWarning==null?[]:[backgroundWarning])};
                }
                else if (op=="tick")
                {
                    if (saved == null || saved.Paused || baseline==null) result = state;
                    else result = await BackgroundPass(ws,pairs,state,baseline,Field("database"),ct);
                }
                else if (op=="set-mode")
                {
                    var mode=Field("mode");
                    if (mode is not ("download" or "realtime" or "paused")) throw new ArgumentException("后台模式无效");
                    using var registration=await pairs.Lock(Guid.Empty,ct);
                    if (mode!="paused") pairs.CheckOverlap(ws);
                    await RetireWatcher(ws,watcher,ct);
                    state=state with {Mode=mode,Suspended=false,Status=mode=="paused"?"已暂停":baseline==null?"等待首次验证":"等待检查",
                        GitStatus=mode=="paused"?"已暂停核验":"等待校验",LastError=null,RetryAt=0,RetryCount=0};
                    pairs.Save(ws.Id,state);
                    result=state;
                }
                else
                {
                    if (Field("direction") is not ("upload" or "download")) throw new ArgumentException("方向无效");
                    await using var lease=await RemoteProjectLock.TryAcquire(ws,ct)
                        ?? throw new IOException("远端项目正在同步，请稍后重新预览并执行");
                    var commitToken=lease.Token;
                    using(var registration=await pairs.Lock(Guid.Empty,ct))
                    {
                        pairs.CheckOverlap(ws);
                        await RetireWatcher(ws,watcher,ct);
                        pairs.Save(ws.Id,state with {Status="正在预览复核",GitStatus="正在核验"});
                    }
                    var warnings = new List<string>();
                    try
                    {
                        var cached=OperatingSystem.IsMacOS() && flow==ChangeFlow.RemoteToLocal && baseline==null
                            ? pairs.TakeDownloadPreview(ws.Id,Field("token")) : null;
                        var first=cached==null?null:JsonSerializer.Deserialize<FirstDownloadPreview>(cached,Json);
                        var before=first==null?await Inspect(ws,flow,commitToken,baseline):
                            first.Plan with {Remote=first.Source};
                        if (before.Token!=Field("token")) throw new IOException("文件已变化，请重新预览");
                        if (before.BlockedReason!=null) throw new IOException(before.BlockedReason);
                        if (before.SkippedSymlinks.Length > 0)
                            warnings.Add($"已自动跳过 {before.SkippedSymlinks.Length} 个符号链接（不跨端同步）：{string.Join("、", before.SkippedSymlinks.Take(5))}{(before.SkippedSymlinks.Length > 5 ? " 等" : "")}");
                        bool Confirmed(string name) => root.TryGetProperty(name,out var v) && v.ValueKind==JsonValueKind.True;
                        if (before.Changes.Any(c=>c.Kind==ChangeKind.Delete) && !Confirmed("confirmDelete"))
                            throw new IOException("请确认删除目标端清单中的文件，再执行同步");
                        if (before.NeedsOverwrite.Length!=0 && !Confirmed("confirmOverwrite"))
                            throw new IOException("目标端有独立改动，请确认覆盖后再执行同步");
                        var database = Field("database");
                        var upload = flow == ChangeFlow.LocalToRemote;
                        var pack = new BootstrapService();
                        await pack.RecoverFirstPackageAsync(ws,upload,database,false,lease.Guard,warnings,commitToken);
                        using var store=new StateStore(database);
                        var applied=await Apply(ws,flow,before,store,commitToken,lease.Guard,item=>pairs.RecordDeleteIntent(ws.Id,item),
                            pack,database,warnings);
                        var after=await Inspect(ws,flow,commitToken);
                        Verify(after);
                        var aligned=FromAligned(after);
                        var previousState=state;
                        state=state with {GitConflictVersion=null,ConflictVersions=null,Suspended=false,Status=state.Mode=="paused"?"已暂停":"文件已校验",GitStatus=GitLabel(after),LastError=null,ConflictPaths=[],ProtectedDeletes=[],RetryAt=0,RetryCount=0,CheckedAt=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()};
                        commitToken.ThrowIfCancellationRequested();
                        pairs.Save(ws.Id,state,aligned,previousState,resetDeleteIntents:true);
                        try
                        {
                            await pack.RecoverFirstPackageAsync(ws,upload,database,true,lease.Guard,warnings,CancellationToken.None);
                        }
                        catch (Exception error)
                        {
                            warnings.Add("已验证同步，首包清理记录处理失败："+error.Message);
                        }
                        var target=flow==ChangeFlow.LocalToRemote?after.Remote:after.Local;
                        var transferredFiles=applied.Changes.Where(c=>!c.IsDir && c.Kind!=ChangeKind.Delete).ToArray();
                        result = new {transferred=transferredFiles.Length,
                            transferredBytes=applied.Package?.TransferredBytes ?? transferredFiles.Sum(c=>target[c.Path].Size),
                            archiveBytes=applied.Package?.ArchiveBytes, reusedBytes=applied.Package?.ReusedBytes, warnings=warnings.Distinct().ToArray(),
                            byteBasis=applied.Package?.ArchiveBytes!=null?"archive":"files",
                            bytes=before.Changes.Where(c=>!c.IsDir && c.Kind!=ChangeKind.Delete).Sum(c=>c.SourceBytes),
                            differences=after.Changes.Count, gitHead=after.Git.Local.Head};
                    }
                    catch(Exception error)
                    {
                        var detail=error is OperationCanceledException && !ct.IsCancellationRequested?lease.InterruptedMessage:error.Message;
                        if (error is OperationCanceledException && ct.IsCancellationRequested)
                            detail = "操作已取消，请重新预览以核对两端";
                        if (warnings.Count > 0) detail += Environment.NewLine + string.Join(Environment.NewLine,warnings.Distinct());
                        pairs.Save(ws.Id,state with {Suspended=true,Status="同步未完成，已暂停后台写入",GitStatus="尚未确认",LastError=detail});
                        if (warnings.Count > 0 || (error is OperationCanceledException && !ct.IsCancellationRequested))
                            throw new IOException(detail,error);
                        throw;
                    }
                }
            }
            Send("result", result);
            return 0;
        }
        catch (OperationCanceledException) { Send("error", "操作已取消，请重新预览以核对两端"); return 1; }
        catch (Exception e) { Send("error", e.Message); return 1; }
    }

    sealed record FirstDownloadPreview(Preview Plan,Dictionary<string,Entry> Source);

    sealed record GitAlignment(bool HeadAligned,string[] LocalOnlyRefs,string[] RemoteOnlyRefs,string[] ChangedRefs);

    sealed record Preview(string Token, bool Bootstrap, IReadOnlyList<FileChange> Changes, GitHistoryProbeResult Git, SortedDictionary<string,string> SourceRefs, SortedDictionary<string,string> TargetRefs)
    {
        public SourceInventory? SourceCounts { get; init; }
        public string? BlockedReason { get; init; }
        public GitAlignment GitAlignment => new(
            GitHistoryBridge.HeadsMatch(Git.Local,Git.Remote),
            LocalRefs.Keys.Except(RemoteRefs.Keys,StringComparer.Ordinal).ToArray(),
            RemoteRefs.Keys.Except(LocalRefs.Keys,StringComparer.Ordinal).ToArray(),
            LocalRefs.Where(p=>RemoteRefs.TryGetValue(p.Key,out var oid) && oid!=p.Value).Select(p=>p.Key).ToArray());
        public string[] NeedsOverwrite { get; init; } = [];
        public string[] SkippedSymlinks { get; init; } = [];
        [JsonIgnore] public bool BothRootsExist { get; init; }
        [JsonIgnore] public Dictionary<string,Entry> Local {get;init;} = new();
        [JsonIgnore] public Dictionary<string,Entry> Remote {get;init;} = new();
        [JsonIgnore] public SortedDictionary<string,string> LocalRefs {get;init;} = new(StringComparer.Ordinal);
        [JsonIgnore] public SortedDictionary<string,string> RemoteRefs {get;init;} = new(StringComparer.Ordinal);
    }
    static async Task<Preview> Inspect(Workspace ws, ChangeFlow flow, CancellationToken ct, PairBaseline? baseline=null)
    {
        Send("progress", new { message = "正在核对两端路径与文件内容" });
        var scanner = new RemoteScanner();
        var local = new LocalScanner().Scan(ws.LocalPath, ws.ExcludeRules, ct:ct, includeGitMetadata:false);
        if (local.Invalid.Count > 0 || local.Skipped.Count > 0)
            throw new IOException("本地扫描不完整，请检查路径与文件占用：" + string.Join("、", local.Skipped.Concat(local.Invalid.Select(i => i.Path)).Take(8)));
        var remote = await scanner.ScanAsync(ws.SshHost, ws.RemotePath, ws.ExcludeRules, ct:ct, includeGitMetadata:false);
        bool upload = flow == ChangeFlow.LocalToRemote;
        if (!remote.RootExists && (baseline!=null || !upload))
            throw new IOException("远端同步目录不存在或已移动，请核对目录绑定");
        if (!local.RootExists && (baseline!=null || upload))
            throw new IOException("本地同步目录不存在或已移动，请核对目录绑定");
        async Task HashTree(Dictionary<string,Entry> entries,bool isLocal)
        {
            // 大小和改时可以同时被保留；后台判向与手动令牌都以当轮重读的内容为准。
            var keys = entries.Values.Where(e => !e.IsDir && !e.IsSymlink && e.Hash==null).Select(e => e.Path).ToList();
            var hashes = isLocal ? await Task.Run(()=>LocalScanner.HashEntries(ws.LocalPath,entries,keys,ct),ct) :
                await scanner.HashAsync(ws.SshHost, ws.RemotePath, keys, ct:ct,useManifest:true);
            if (hashes.FailedPaths.Count != 0 || hashes.HashedCount != keys.Count)
                throw new IOException("内容校验未完成，请关闭占用文件并检查访问权限：" + string.Join("、",hashes.FailedPaths.Take(8)));
            ContentHashCoordinator.ApplyHashes(entries, hashes.Hashes);
            if(entries.Values.Any(e=>!e.IsDir && !e.IsSymlink && e.Hash is not {Length:32}))
                throw new IOException("工作树缺少 SHA-256 校验结果，请重试扫描");
        }
        var history = new GitHistoryBridge();
        var gitProbe=history.InspectAsync(ws,ct);
        await Task.WhenAll(gitProbe,HashTree(local.Entries,true),HashTree(remote.Entries,false));
        var git=await gitProbe;
        if (git.Local.Error != null || git.Remote.Error != null) throw new IOException(git.Local.Error ?? git.Remote.Error);
        var localRefs=git.Local.IsRepository?await history.ReadRefs(ws,false,ct):new(StringComparer.Ordinal);
        var remoteRefs=git.Remote.IsRepository?await history.ReadRefs(ws,true,ct):new(StringComparer.Ordinal);
        var source = upload ? local.Entries : remote.Entries;
        var target = upload ? remote.Entries : local.Entries;
        // 仅当同一路径在一端是符号链接、另一端是常规文件或目录时才阻断；
        // 其余单端/双端符号链接（如容器内工具软链）统一跳过，不跨端同步也不阻断下载与后台同步。
        foreach (var (path, entry) in source)
            if (target.TryGetValue(path, out var match) && entry.IsSymlink != match.IsSymlink)
                throw new IOException("路径类型冲突（一端为符号链接，另一端为常规文件或目录）：" + path);
        var skippedSymlinks = local.Entries.Values.Concat(remote.Entries.Values)
            .Where(e => e.IsSymlink)
            .Select(e => e.Path)
            .Distinct(StringComparer.Ordinal)
            .OrderBy(p => p, StringComparer.Ordinal)
            .ToArray();
        foreach (var path in skippedSymlinks)
        {
            local.Entries.Remove(path);
            remote.Entries.Remove(path);
        }
        var plan = new DiffScanner(ws.Options).PlanMirror(source,target,flow);
        foreach (var change in plan.Changes)
        {
            source.TryGetValue(change.Path,out var a);
            target.TryGetValue(change.Path,out var b);
            if (a != null && b != null && a.IsDir != b.IsDir)
                throw new IOException("路径类型冲突（文件与目录类型不一致）：" + change.Path);
        }
        if (LocalScanner.FindCaseConflicts(remote.Entries).Count != 0)
            throw new IOException("远端文件名在 Windows 上有大小写冲突");

        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        void Add(object value) => hash.AppendData(JsonSerializer.SerializeToUtf8Bytes(value,Json));
        Add(new { ws.SshHost, ws.LocalPath, ws.RemotePath, flow, git, local.RootExists, remoteExists=remote.RootExists });
        Add(localRefs);Add(remoteRefs);
        foreach (var tree in new[] {source,target})
        {
            Add(tree.Count);
            foreach (var entry in tree.OrderBy(p => p.Key,StringComparer.Ordinal)) Add(entry.Value);
        }
        var sourceGit=upload?git.Local:git.Remote;
        var targetGit=upload?git.Remote:git.Local;
        var sourceRefs=upload?localRefs:remoteRefs;
        var targetRefs=upload?remoteRefs:localRefs;
        var bootstrap=target.Count==0 && !targetGit.IsRepository;
        return new(Convert.ToHexString(hash.GetHashAndReset()),bootstrap,plan.Changes,git,sourceRefs,targetRefs)
        {
            Local=local.Entries,Remote=remote.Entries,LocalRefs=localRefs,RemoteRefs=remoteRefs,
            BothRootsExist=local.RootExists && remote.RootExists,
            BlockedReason = source.Count==0 && target.Count>0 ? "来源目录为空，已停止同步，请核对两端路径。" :
                bootstrap?null:GitHistoryBridge.DirectionalBlock(upload,sourceGit,targetGit,sourceRefs,targetRefs),
            NeedsOverwrite=plan.Changes.Where(c=>c.Kind!=ChangeKind.Delete && (
                baseline==null ? target.ContainsKey(c.Path) :
                Stamp(target.GetValueOrDefault(c.Path))!=baseline.Files.GetValueOrDefault(c.Path)))
                .Select(c=>c.Path).ToArray(),
            SkippedSymlinks=skippedSymlinks
        };
    }

    sealed record SourceInventory(long RegularFiles,long GitFiles,long ExcludedFiles,int Unreadable,List<string> Warnings);

    // 仅显式首包预览做一次源树计数。执行复核、哈希扫描和后台轮询不重复统计。
    static async Task<SourceInventory> CountSource(Workspace ws,ChangeFlow flow,CancellationToken ct)
    {
        var rules=Workspace.BuildEffectiveExcludeRules(ws.ExcludeRules);
        if(flow==ChangeFlow.RemoteToLocal)
        {
            const string script="""
                import fnmatch,json,os,stat,sys
                root=sys.argv[1]
                rules=json.loads(sys.argv[2])
                counts=[0,0,0]
                warnings=[]
                unreadable=0
                def issue(path,error):
                    global unreadable
                    unreadable+=1
                    if len(warnings)<5:
                        warnings.append(os.path.relpath(path,root)+": "+str(error.strerror))
                try:
                    device=os.stat(root).st_dev
                    pending=[(root,0)]
                    while pending:
                        directory,parent=pending.pop()
                        try:
                            with os.scandir(directory) as children:
                                for child in children:
                                    try:
                                        info=child.stat(follow_symlinks=False)
                                        group=parent
                                        if group!=2:
                                            if any(fnmatch.fnmatchcase(child.name,r) for r in rules): group=2
                                            elif child.name==".git": group=1
                                        if stat.S_ISREG(info.st_mode): counts[group]+=1
                                        elif stat.S_ISDIR(info.st_mode) and info.st_dev==device:
                                            pending.append((child.path,group))
                                    except OSError as error: issue(child.path,error)
                        except OSError as error: issue(directory,error)
                except OSError as error: issue(root,error)
                print(json.dumps(dict(regularFiles=counts[0],gitFiles=counts[1],excludedFiles=counts[2],unreadable=unreadable,warnings=warnings)))
                """;
            var command="python3 -I - "+RemoteScanner.ShellQuote(ws.RemotePath)+" "+RemoteScanner.ShellQuote(JsonSerializer.Serialize(rules));
            var read=await new ProcessRunner().RunAsync(ToolLocator.FindSsh()??"ssh",
                ["-T","-o","BatchMode=yes","--",ws.SshHost,command],TimeSpan.FromMinutes(10),ct:ct,standardInput:script);
            if(!read.Success)return new(0,0,0,1,["远端计数未完成："+read.StdErr.Trim()]);
            return JsonSerializer.Deserialize<SourceInventory>(read.StdOut,Json) ?? throw new IOException("未收到源端文件计数");
        }

        var totals=new long[3];
        var warnings=new List<string>();
        int unreadable=0;
        void Issue(string path,Exception ex)
        {
            unreadable++;
            if(warnings.Count<5)warnings.Add(Path.GetRelativePath(ws.LocalPath,path)+"："+ex.Message);
        }
        var pending=new Stack<(string Path,int Group)>();
        pending.Push((ws.LocalPath,0));
        while(pending.TryPop(out var dir))
        {
            try
            {
                foreach(var entry in new DirectoryInfo(dir.Path).EnumerateFileSystemInfos())
                {
                    ct.ThrowIfCancellationRequested();
                    try
                    {
                        var attributes=entry.Attributes;
                        if((attributes & FileAttributes.ReparsePoint)!=0)continue;
                        var group=dir.Group;
                        if(group!=2 && rules.Any(r=>ServerSync.Core.Safety.DeleteGuard.MatchesGlob(r,entry.Name)))group=2;
                        else if(group==0 && entry.Name.Equals(".git",StringComparison.OrdinalIgnoreCase))group=1;
                        if((attributes & FileAttributes.Directory)!=0)pending.Push((entry.FullName,group));
                        else totals[group]++;
                    }
                    catch(Exception ex) when(ex is IOException or UnauthorizedAccessException){Issue(entry.FullName,ex);}
                }
            }
            catch(Exception ex) when(ex is IOException or UnauthorizedAccessException){Issue(dir.Path,ex);}
        }
        return new(totals[0],totals[1],totals[2],unreadable,warnings);
    }

    sealed class Reporter : IProgress<BootstrapProgress>
    {
        public void Report(BootstrapProgress value) => Send("progress", value);
    }

    static async Task<(BootstrapPublication? Package,IReadOnlyList<FileChange> Changes)> Apply(Workspace ws, ChangeFlow flow,
        Preview plan, StateStore store, CancellationToken ct, Func<string,string> guardRemote, Action<FileChange> beforeDelete,
        BootstrapService pack, string database, List<string> warnings)
    {
        var upload = flow == ChangeFlow.LocalToRemote;
        SyncAccessGuard.EnsureLocalAccess(ws, plan.Changes);
        if (plan.Bootstrap && (plan.Changes.Count > 0 || (upload ? plan.Git.Local : plan.Git.Remote).IsRepository))
        {
            ws.Options.UseScpDownload = !OperatingSystem.IsMacOS();
            var result = await pack.PublishToEmptyTargetAsync(ws,upload,database,upload ? plan.Local : plan.Remote,
                upload ? plan.Git.Local : plan.Git.Remote,plan.SourceRefs,new Reporter(),guardRemote,warnings,ct);
            return (result,plan.Changes);
        }
        await ReconcileGit(ws,flow,plan,ct,guardRemote);
        var changes = plan.Changes;
        if (!GitHistoryBridge.HeadsMatch(plan.Git.Local,plan.Git.Remote))
        {
            var refreshed = await Inspect(ws,flow,ct);
            if (refreshed.Changes.Except(plan.Changes).Any())
                throw new IOException("Git 交接后文件发生变化，请重新确认预览");
            changes = refreshed.Changes;
            plan = refreshed;
        }
        await ApplyFiles(ws,changes,plan,store,ct,guardRemote:guardRemote,beforeDelete:beforeDelete);
        return (null,changes);
    }

    static Task ReconcileGit(Workspace ws,ChangeFlow flow,Preview plan,CancellationToken ct,Func<string,string> guardRemote)
    {
        var upload=flow==ChangeFlow.LocalToRemote;
        return new GitHistoryBridge().ReconcileAsync(ws,upload,
            upload?plan.Git.Local:plan.Git.Remote,upload?plan.Git.Remote:plan.Git.Local,
            plan.SourceRefs,plan.TargetRefs,ct,guardRemote);
    }

    static async Task ApplyFiles(Workspace ws,IReadOnlyList<FileChange> changes,Preview scanned,StateStore store,CancellationToken ct,
        Action<FileChange>? applied=null,Func<string,string>? guardRemote=null,Action<FileChange>? beforeDelete=null,bool automaticDownload=false)
    {
        var exec = new SyncDeletionExecutor();
        var operation = Guid.NewGuid();
        int count = 0;
        long bytes=0,totalBytes=changes.Where(c=>!c.IsDir && c.Kind!=ChangeKind.Delete).Sum(c=>c.SourceBytes);
        void RsyncProgress(string message,long completedBytes,long total)=>Send("progress",new { phase="Transferring", message, completedBytes, totalBytes=total });
        await using var downloads=await MacRsyncStage.PrepareAsync(ws,false,changes,guardRemote!,RsyncProgress,ct,automaticDownload);
        await using var uploads=await MacRsyncStage.PrepareAsync(ws,true,changes,guardRemote!,RsyncProgress,ct);
        foreach (var change in ExecutionOrder.Sort(changes))
        {
            ct.ThrowIfCancellationRequested();
            var upload=change.Flow==ChangeFlow.LocalToRemote;
            var item=change with {ExpectedSource=Stamp((upload?scanned.Local:scanned.Remote).GetValueOrDefault(change.Path))??"missing",
                ExpectedTarget=Stamp((upload?scanned.Remote:scanned.Local).GetValueOrDefault(change.Path))??"missing"};
            if (WinPath.Validate(item.Path) != null || item.Path.StartsWith('/') || item.Path.Split('/').Contains(".."))
                throw new IOException("无法安全映射路径：" + item.Path);
            Send("progress",new { phase=OperatingSystem.IsMacOS()?"Committing":"Transferring",message=item.Path,completedItems=count,totalItems=changes.Count,completedBytes=bytes,totalBytes });
            if (item.Kind == ChangeKind.Delete)
            {
                await VerifyDeleteSource(ws,item,guardRemote,ct);
                ct.ThrowIfCancellationRequested();
                beforeDelete?.Invoke(item);
                // 只回收已展示的文件。目录中的排除项必须留在原处。
                if (!item.IsDir) await exec.ApplyAsync(ws,operation,[item],store,ct:ct,guardRemote:guardRemote);
                else if (upload) await RemoteDirectory(ws,item.Path,false,guardRemote,ct);
                else
                {
                    var path = WinPath.ToLocal(ws.LocalPath,item.Path);
                    if (Directory.Exists(path)) Directory.Delete(path,false);
                }
            }
            else if (item.IsDir)
            {
                if (upload) await RemoteDirectory(ws,item.Path,true,guardRemote,ct);
                else Directory.CreateDirectory(WinPath.ToLocal(ws.LocalPath,item.Path));
            }
            else await exec.ApplyAsync(ws,operation,[item with { Kind=ChangeKind.Modify, RequiresTargetReset=true }],store,ct:ct,guardRemote:guardRemote,
                stagedRoot:(upload?uploads:downloads)?.Root, reportBytes:part=>Send("progress",new {phase="Transferring",message=item.Path,completedItems=count,totalItems=changes.Count,completedBytes=bytes+part,totalBytes}));
            applied?.Invoke(item);
            if(!item.IsDir && item.Kind!=ChangeKind.Delete)bytes+=item.SourceBytes;
            Send("progress",new { phase=OperatingSystem.IsMacOS()?"Committing":"Transferring",message=item.Path,completedItems=++count,totalItems=changes.Count,completedBytes=bytes,totalBytes });
        }
    }

    static async Task RemoteDirectory(Workspace ws,string path,bool create,Func<string,string>? guardRemote,CancellationToken ct)
    {
        var target = RemoteScanner.ShellQuote(WinPath.ToRemote(ws.RemotePath,path));
        var command = (create ? "mkdir -p -- " : "rmdir -- ") + target;
        var r = await new ProcessRunner().RunAsync(ToolLocator.FindSsh() ?? "ssh",["-o","BatchMode=yes","--",ws.SshHost,guardRemote?.Invoke(command)??command],TimeSpan.FromMinutes(1),ct:ct);
        if (!r.Success) throw new IOException(r.Combined);
    }
}
