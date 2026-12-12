using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using ServerSync.Core.Git;
using ServerSync.Core.Models;
using ServerSync.Core.Mutagen;
using ServerSync.Core.Observability;
using ServerSync.Core.Platform;
using ServerSync.Core.Safety;
using ServerSync.Core.Scanning;

internal static partial class Program
{
    static Guid PairId(string host,string local,string remote) => new(SHA256.HashData(
        Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new[]{host.ToLowerInvariant(),
            Path.TrimEndingDirectorySeparator(Path.GetFullPath(local)).ToUpperInvariant(),remote.TrimEnd('/')})))[..16]);

    static string? Stamp(Entry? entry) => entry switch
    {
        null => null,
        {IsSymlink:true} => "link:"+entry.LinkTarget,
        {IsDir:true} => "directory",
        {Hash:not null} => Convert.ToHexString(entry.Hash),
        _ => throw new IOException("缺少文件校验结果："+entry.Path)
    };

    static string GitKey(GitRepositoryState repo, SortedDictionary<string,string> refs) =>
        Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(new {repo.IsRepository,repo.Head,Branch=repo.IsDetached?string.Empty:repo.Branch,refs})));

    static PairBaseline FromAligned(Preview plan) => new(plan.Local
        .Where(pair=>Stamp(pair.Value)==Stamp(plan.Remote.GetValueOrDefault(pair.Key)))
        .ToDictionary(pair=>pair.Key,pair=>Stamp(pair.Value)!),
        GitKey(plan.Git.Local,plan.LocalRefs),GitKey(plan.Git.Remote,plan.RemoteRefs));

    static string GitLabel(Preview plan) => plan.Git.Local is {HasHead:true} ? "已验证 "+plan.Git.Local.Head :
        plan.Git.Local.IsRepository ? "已验证（尚无提交）" : "无 Git 仓库";

    static string? GitIssue(Preview plan)
    {
        var git=plan.GitAlignment;
        var issues=new List<string>();
        if(!git.HeadAligned)issues.Add("两端 HEAD 或活动分支不同");
        if(git.LocalOnlyRefs.Length!=0)issues.Add("本地独有 "+GitHistoryBridge.RefNames(git.LocalOnlyRefs));
        if(git.RemoteOnlyRefs.Length!=0)issues.Add("远端独有 "+GitHistoryBridge.RefNames(git.RemoteOnlyRefs));
        if(git.ChangedRefs.Length!=0)issues.Add("指向不同 "+GitHistoryBridge.RefNames(git.ChangedRefs));
        return issues.Count==0?null:string.Join("；",issues);
    }

    static void Verify(Preview after)
    {
        if(!after.BothRootsExist)throw new IOException("同步目录未在两端落位，请核对目录绑定后重新预览");
        var gitIssue=GitIssue(after);
        if(after.Changes.Count!=0 || gitIssue!=null)
            throw new IOException($"同步后仍有差异（{after.Changes.Count} 项文件变更{(gitIssue==null?"":"；"+gitIssue)}），请重新预览");
    }

    static async Task RetireWatcher(Workspace ws,MutagenBridge? watcher,CancellationToken ct)
    {
        if (watcher==null) return;
        foreach(var item in await watcher.ListAsync(ct:ct))
        {
            if (item.Name==MutagenBridge.SessionName(ws) && MutagenBridge.SessionMatchesWorkspace(item,ws))
            {
                if(!item.Paused)
                {
                    var pause=await watcher.PauseAsync(MutagenBridge.SessionTarget(item));
                    if (!pause.Success) throw new IOException("无法暂停旧后台任务："+pause.Combined);
                }
                var stop=await watcher.TerminateAsync(MutagenBridge.SessionTarget(item));
                if (!stop.Success) throw new IOException("旧后台任务尚未移交："+stop.Combined);
            }
            else if(!item.Paused) MutagenBridge.EnsureNoOverlappingSessions(ws,[item]);
        }
    }

    static async Task<object> ListPairs(string database,MutagenBridge? watcher,string op,CancellationToken ct)
    {
        using var pairs=new WorkspacePairs(database);
        if(op=="managed-pairs")return pairs.All();
        var foreign=new List<object>();
        foreach(var old in watcher==null?[]:await watcher.ListAsync(ct:ct))
        {
            if(string.IsNullOrEmpty(old.Beta.Host)||string.IsNullOrEmpty(old.Alpha.Path)||string.IsNullOrEmpty(old.Beta.Path))continue;
            var host=old.Beta.Host;
            var ws=new Workspace{SshHost=host,Name=host,LocalPath=old.Alpha.Path,RemotePath=old.Beta.Path,
                Id=PairId(host,old.Alpha.Path,old.Beta.Path)};
            if(op=="migrate-watchers" && old.Name==MutagenBridge.SessionName(ws))
            {
                using var held=await pairs.Lock(ws.Id,ct);
                var state=pairs.Read(ws.Id).State;
                // 旧版没有记录用户明确选择的方向；暂停旧写入并保留两端所有文件。
                if(!old.Paused)
                {
                    var paused=await watcher!.PauseAsync(MutagenBridge.SessionTarget(old));
                    if(!paused.Success)throw new IOException(paused.Combined);
                }
                pairs.Save(ws.Id,state??new(host,ws.LocalPath,ws.RemotePath,"paused","旧任务已暂停，请预览并选择后台模式","等待校验"));
            }
            else if(pairs.Read(ws.Id).State==null)
            {
                foreign.Add(new {host,local=ws.LocalPath,remote=ws.RemotePath,mode=old.Paused?"paused":"realtime",
                    old.Paused,old.LastError,old.Status,conflicts=old.ConflictCount,
                    conflictPaths=old.Conflicts?.Select(MutagenConflictProjector.NormalizeRoot).Where(p=>p!=null).ToArray(),
                    gitStatus="外部同步任务"});
            }
        }
        return pairs.All().Cast<object>().Concat(foreign).ToArray();
    }

    static async Task<PairState> BackgroundPass(Workspace ws,WorkspacePairs pairs,PairState state,
        PairBaseline baseline,string database,CancellationToken ct)
    {
        var now=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if(state.RetryAt>now)return state;
        string status="后台同步待处理";
        string? failure=null;
        try
        {
            await using var lease=await RemoteProjectLock.TryAcquire(ws,ct);
            if(lease!=null)return await RunBackgroundPass(ws,pairs,state,baseline,database,lease);
            status="远端项目正在同步，稍后重试";
        }
        catch(Exception error) when(error is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            failure=error is OperationCanceledException?"远端项目锁连接已断开，将重新检查两端":error.Message;
        }
        // 同一项目争用时让出调度槽，不阻塞其他目录；独立客户端错开重试时间。
        var retryCount=Math.Min(state.RetryCount+1,5);
        now=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var retryAt=now+Math.Min(60000,4000*(1<<(retryCount-1)))+Random.Shared.Next(1000,3000);
        var next=state with {Status=status,LastError=failure,GitStatus="尚未确认",CheckedAt=now,RetryAt=retryAt,RetryCount=retryCount};
        pairs.Save(ws.Id,next,previous:state);
        return next;
    }

    static async Task<PairState> RunBackgroundPass(Workspace ws,WorkspacePairs pairs,PairState state,
        PairBaseline baseline,string database,RemoteProjectLock lease,ChangeFlow? reconciledGit=null)
    {
        var ct=lease.Token;
        var previous=state;
        using(var store=new StateStore(database))
        {
            var flow=ChangeFlow.RemoteToLocal;
            var plan=await Inspect(ws,flow,ct,baseline);
            var localGit=GitKey(plan.Git.Local,plan.LocalRefs);
            var remoteGit=GitKey(plan.Git.Remote,plan.RemoteRefs);
            var upstreamChanged=remoteGit!=baseline.RemoteGit;
            var localChanged=localGit!=baseline.LocalGit;
            var gitIssue=GitIssue(plan);
            var gitNeeded=gitIssue!=null;
            string? gitConflict=null;
            if(gitNeeded)
            {
                if(reconciledGit!=null)throw new IOException("Git 状态在交接后再次变化，请重新预览："+gitIssue);
                if(state.Mode=="realtime" && localChanged && (!upstreamChanged ||
                    plan.LocalRefs.Keys.Except(plan.RemoteRefs.Keys,StringComparer.Ordinal).Any() &&
                    !plan.RemoteRefs.Keys.Except(plan.LocalRefs.Keys,StringComparer.Ordinal).Any()))
                {
                    flow=ChangeFlow.LocalToRemote;
                    plan=await Inspect(ws,flow,ct,baseline);
                }
                var upload=flow==ChangeFlow.LocalToRemote;
                gitConflict=GitHistoryBridge.DirectionalBlock(upload,upload?plan.Git.Local:plan.Git.Remote,
                    upload?plan.Git.Remote:plan.Git.Local,plan.SourceRefs,plan.TargetRefs);
                if(gitConflict==null && state.Mode=="download" && localChanged && !upstreamChanged)
                    gitConflict="本地 Git 状态已有独立修改，请预览并手动选择同步方向。";
            }
            var held=new List<string>();
            var selected=new List<FileChange>();
            var observedDeletes=new List<FileChange>();
            var intents=pairs.ReadDeleteIntents(ws.Id);
            foreach(var item in plan.Changes)
            {
                var local=Stamp(plan.Local.GetValueOrDefault(item.Path));
                var remote=Stamp(plan.Remote.GetValueOrDefault(item.Path));
                var original=baseline.Files.GetValueOrDefault(item.Path);
                if(local==remote)continue;
                if(original!=null && (local==null || remote==null))
                {
                    var missingAt=local==null?ChangeFlow.LocalToRemote:ChangeFlow.RemoteToLocal;
                    if(!intents.TryGetValue(item.Path,out var previousDelete) || previousDelete==missingAt)
                        observedDeletes.Add(item with {Flow=missingAt,Kind=ChangeKind.Delete});
                }
                bool fromRemote=local==original;
                bool fromLocal=remote==original && state.Mode=="realtime";
                if(!fromRemote && !fromLocal || (fromRemote?remote:local)==null && state.Mode=="download")
                {
                    held.Add(item.Path);
                    continue;
                }
                var desired=fromRemote?ChangeFlow.RemoteToLocal:ChangeFlow.LocalToRemote;
                if ((fromRemote?remote:local)==null && item.IsDir && plan.ProtectedDirectories.Contains(item.Path))
                {
                    held.Add(item.Path);
                    continue;
                }
                var source=(fromRemote?plan.Remote:plan.Local).GetValueOrDefault(item.Path);
                var target=(fromRemote?plan.Local:plan.Remote).GetValueOrDefault(item.Path);
                // 上一轮可能已回收目标但未收到回执；恢复的原来源只能保留或补回。
                if(source==null && intents.TryGetValue(item.Path,out var pending) && pending!=desired)
                {
                    held.Add(item.Path);
                    continue;
                }
                selected.Add(item with {Flow=desired,Kind=source==null?ChangeKind.Delete:target==null?ChangeKind.Add:ChangeKind.Modify,
                    SourceBytes=source?.Size??0,TargetBytes=target?.Size??0,IsDir=(source??target)!.IsDir});
            }

            var differs=plan.Changes.Select(item=>item.Path).ToHashSet(StringComparer.Ordinal);
            var protectedDeletes=(state.ProtectedDeletes??[]).Where(differs.Contains).ToHashSet(StringComparer.Ordinal);
            if(state.Mode=="realtime")
            {
                var policy=DeleteGuardPolicy.FromOptions(ws.Options);
                foreach(var direction in observedDeletes.GroupBy(item=>item.Flow))
                {
                    var upload=direction.Key==ChangeFlow.LocalToRemote;
                    var source=upload?plan.Local:plan.Remote;
                    var target=upload?plan.Remote:plan.Local;
                    var total=target.Values.Count(item=>!item.IsDir);
                    var files=direction.Where(item=>!item.IsDir).ToArray();
                    var drop=DeleteGuard.CheckFileDrop((ulong)total,(ulong)(total-files.Length),policy);
                    if(source.Count==0 || drop.IsSuspicious || DeleteGuard.Evaluate(files,total,policy).RootConfigDeletes.Count>0)
                        protectedDeletes.UnionWith(direction.Select(item=>item.Path));
                }
            }
            if(protectedDeletes.Count>0)
            {
                held.AddRange(protectedDeletes);
                selected.Clear();
            }
            else
            {
                // 有后代待确认时保留父目录。执行中仍只允许删除空目录。
                var parents=held.SelectMany(path=>path.Select((c,i)=>(c,i)).Where(part=>part.c=='/').Select(part=>path[..part.i]))
                    .ToHashSet(StringComparer.Ordinal);
                selected.RemoveAll(item=>item.IsDir && item.Kind==ChangeKind.Delete && parents.Contains(item.Path));
            }

            if(gitNeeded && gitConflict==null && held.Count==0)
            {
                var fresh=await Inspect(ws,flow,ct,baseline);
                if(fresh.Token!=plan.Token)throw new IOException("检查期间文件已变化，将在下次检查时重试");
                await ReconcileGit(ws,flow,fresh,ct,lease.Guard);
                var next=await Inspect(ws,flow,ct,baseline);
                // Git 切换可能替换工作树。以新的文件清单重新决策，再记录成功。
                if(GitIssue(next) is { } pending)throw new IOException("Git 历史交接尚未对齐："+pending);
                baseline=baseline with {LocalGit=GitKey(next.Git.Local,next.LocalRefs),RemoteGit=GitKey(next.Git.Remote,next.RemoteRefs)};
                return await RunBackgroundPass(ws,pairs,state,baseline,database,lease,flow);
            }

            if(selected.Count>0 && gitConflict==null)
            {
                var fresh=await Inspect(ws,flow,ct,baseline);
                if(fresh.Token!=plan.Token)throw new IOException("传输前文件已变化，将在下次检查时重试");
                SyncAccessGuard.EnsureLocalAccess(ws,selected);
                await ApplyFiles(ws,selected,fresh,store,ct,item=>pairs.RecordApplied(ws.Id,state,baseline,item),lease.Guard,
                    item=>{pairs.RecordDeleteIntent(ws.Id,item);intents[item.Path]=item.Flow;});
                plan=await Inspect(ws,ChangeFlow.RemoteToLocal,ct);
            }
            gitIssue=GitIssue(plan);
            // 仅推进确已对齐路径的基线，未解决项继续保留其原始基线。
            var nextFiles=new Dictionary<string,string>(baseline.Files,StringComparer.Ordinal);
            foreach(var path in baseline.Files.Keys.Union(plan.Local.Keys).Union(plan.Remote.Keys))
            {
                var local=Stamp(plan.Local.GetValueOrDefault(path));
                if(local!=Stamp(plan.Remote.GetValueOrDefault(path)))continue;
                if(local==null)nextFiles.Remove(path);else nextFiles[path]=local;
            }
            var conflicts=plan.Changes.Select(c=>c.Path).Distinct().ToArray();
            var versions=conflicts.ToDictionary(path=>path,path=>JsonSerializer.Serialize(new[]{
                Stamp(plan.Local.GetValueOrDefault(path)),Stamp(plan.Remote.GetValueOrDefault(path))}));
            var protectedPaths=protectedDeletes.Order(StringComparer.Ordinal).ToArray();
            var resolvedDeletes=intents.Keys.Where(path=>!versions.ContainsKey(path)).ToArray();
            var verifiedLocalGit=GitKey(plan.Git.Local,plan.LocalRefs);
            var verifiedRemoteGit=GitKey(plan.Git.Remote,plan.RemoteRefs);
            var aligned=conflicts.Length==0 && gitIssue==null;
            if(aligned) Verify(plan);
            var status=protectedPaths.Length>0?$"已拦停批量删除（{protectedPaths.Length} 项），请核对路径后手动预览确认":
                aligned?"文件已校验":"有差异待确认";
            state=state with {GitConflictVersion=gitIssue==null?null:verifiedLocalGit+verifiedRemoteGit,ConflictVersions=versions,
                ConflictPaths=protectedPaths.Length>0?protectedPaths:conflicts,ProtectedDeletes=protectedPaths,
                LastError=gitConflict??gitIssue,Status=status,RetryCount=0,RetryAt=0,
                GitStatus=aligned?GitLabel(plan):gitIssue??"等待工作树对齐",CheckedAt=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()};
            var nextBaseline=new PairBaseline(nextFiles,
                gitIssue!=null?baseline.LocalGit:verifiedLocalGit,gitIssue!=null?baseline.RemoteGit:verifiedRemoteGit);
            ct.ThrowIfCancellationRequested();
            pairs.Save(ws.Id,state,nextBaseline,previous,gitFlow:aligned?reconciledGit:null,resolvedDeletes:resolvedDeletes);
            return state;
        }
    }

    static async Task VerifyDeleteSource(Workspace ws,FileChange change,Func<string,string>? guard,CancellationToken ct)
    {
        if(change.Flow==ChangeFlow.LocalToRemote)
        {
            var path=WinPath.ToLocal(ws.LocalPath,change.Path);
            if(!Directory.Exists(ws.LocalPath))throw new IOException("删除前本地来源目录不可用："+ws.LocalPath);
            try { File.GetAttributes(path); }
            catch(FileNotFoundException) { return; }
            catch(DirectoryNotFoundException) { return; }
            throw new IOException("删除前本地来源已变化，请重新预览："+change.Path);
        }
        const string script="""
            import os, stat, sys
            root, path = sys.argv[1:]
            if not stat.S_ISDIR(os.stat(root).st_mode):
                sys.exit(1)
            try:
                os.lstat(path)
            except FileNotFoundError:
                sys.exit(0)
            sys.exit(1)
            """;
        var q=RemoteScanner.ShellQuote;
        var command=$"python3 -I -c {q(script)} {q(ws.RemotePath)} {q(WinPath.ToRemote(ws.RemotePath,change.Path))}";
        var result=await new ProcessRunner().RunAsync(ToolLocator.FindSsh()??"ssh",
            ["-T","-o","BatchMode=yes","-o","ConnectTimeout=10","--",ws.SshHost,guard?.Invoke(command)??command],TimeSpan.FromSeconds(20),ct:ct);
        if(!result.Success)throw new IOException("删除前远端来源已变化或无法核对，请重新预览："+change.Path+" "+result.Combined);
    }
}
