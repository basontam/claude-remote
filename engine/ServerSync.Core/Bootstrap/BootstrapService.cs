using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;
using ServerSync.Core.Git;
using ServerSync.Core.Models;
using ServerSync.Core.Observability;
using ServerSync.Core.Platform;
using ServerSync.Core.Safety;
using ServerSync.Core.Scanning;

namespace ServerSync.Core.Bootstrap;

public sealed class BootstrapException(string code, string message) : Exception(message)
{
    public string Code { get; } = code;
}

public enum BootstrapPhase
{
    Probing,
    Packing,
    Transferring,
    Extracting,
    Restoring,
    Verifying,
    Committing,
}

/// <summary>
/// 首包进度。OverallFraction 为三阶段加权的总进度：
/// 打包 [0.05,0.15) / 传输 [0.15,0.75) / 解压 [0.75,0.95)。
/// </summary>
public sealed record BootstrapProgress(
    BootstrapPhase Phase,
    string Message,
    long CompletedBytes = 0,
    long TotalBytes = 0,
    int CompletedItems = 0,
    int TotalItems = 0)
{
    /// <summary>
    /// 加权总进度，恒在 [0,1]。总量未知时取该阶段起点；
    /// 估算偏小导致超出总量时钳制到阶段上限。
    /// </summary>
    public double OverallFraction => Phase switch
    {
        BootstrapPhase.Probing => 0.02,
        BootstrapPhase.Packing => 0.05 + 0.10 * Frac(CompletedItems, TotalItems),
        BootstrapPhase.Transferring => 0.15 + 0.60 * (TotalBytes > 0 ? Frac(CompletedBytes, TotalBytes) : Frac(CompletedItems, TotalItems)),
        BootstrapPhase.Extracting => 0.75 + 0.20 * Frac(CompletedItems, TotalItems),
        BootstrapPhase.Restoring => 0.95,
        BootstrapPhase.Verifying => 0.97,
        BootstrapPhase.Committing => 1.0,
        _ => 0,
    };

    private static double Frac(long done, long total) =>
        total <= 0 ? 0 : Math.Clamp((double)done / total, 0, 1);
}

public sealed record BootstrapResult(
    bool Success,
    ArchiveFormat Format,
    int FileCount,
    int DirCount,
    long TotalBytes,
    TimeSpan Elapsed,
    string? Error = null,
    List<string>? Warnings = null)
{
    /// <summary>首包是否同时复核了两端完整 Git 历史。</summary>
    public bool GitHistoryIncluded { get; init; }

    public long TransferredBytes { get; init; }

    public string? DiagnosticLogPath { get; init; }

    public static BootstrapResult Fail(string error, TimeSpan elapsed) =>
        new(false, ArchiveFormat.Auto, 0, 0, 0, elapsed, error);
}

/// <summary>
/// 首包同步：目标端为空时，全量打包 → 传输 → 原子落位 → 写基线快照。
///
/// 格式决策：
///   tar.gz（默认）：可管道流式；mtime/权限/软链原生保真，无需还原
///   zip/7z：中央目录在尾部无法流式 → 整包落盘；mtime 保真取决于打包工具
///           → 强制 manifest + RestoreAttributes 还原 pass
///
/// 原子性：解压到 &lt;target&gt;/.serversync-tmp-&lt;guid&gt;/ → 校验 → MoveContentsUp。
/// 临时目录必须在 target 内部以保证同卷（放 %TEMP% 可能跨卷，rename 退化成复制）。
/// </summary>
public sealed partial class BootstrapService(ProcessRunner? runner = null)
{
    private readonly ProcessRunner _runner = runner ?? new ProcessRunner();

    // ================================================================
    //  首包判定
    // ================================================================

    /// <summary>
    /// 三条件任一成立即走首包：目录不存在 / 为空 / 无基线快照。
    /// 比原版只判「本地目录为空」更完备（补上远程为空与无快照两种场景）。
    /// </summary>
    public static bool NeedsBootstrap(bool rootExists, bool isEmpty, bool hasBaseline) =>
        !rootExists || isEmpty || !hasBaseline;

    /// <summary>统一版空目标首包。旧客户端的重做首包和镜像清理不经过此入口。</summary>
    public async Task<BootstrapPublication> PublishToEmptyTargetAsync(Workspace ws, bool upload, string database,
        IReadOnlyDictionary<string, Entry> preview, GitRepositoryState sourceGit,
        IReadOnlyDictionary<string,string> sourceRefs, IProgress<BootstrapProgress> progress, Func<string,string> guardRemote,
        List<string> warnings, CancellationToken ct)
    {
        var ssh = ToolLocator.FindSsh() ?? throw new IOException("未找到 SSH");
        var stageName = $".serversync-tmp-{Guid.NewGuid():N}";
        var rules = Workspace.BuildEffectiveExcludeRules(ws.ExcludeRules);
        var target = upload ? ws.RemotePath : ws.LocalPath;
        var stage = upload ? target.TrimEnd('/') + "/" + stageName : Path.Combine(target, stageName);
        var source = upload ? ws.LocalPath : ws.RemotePath;
        var cache = new FirstPackageCache(ws, upload, database);
        var streamDownload = OperatingSystem.IsMacOS() && !upload && cache.Load() == null;
        using var log = new BootstrapDiagnostics(ws.SshHost,ws.RemotePath,ws.LocalPath,!streamDownload && ws.Options.DownloadBeforeExtract,progress,
            Path.GetFullPath(database) + ".bootstrap-logs", upload);
        progress=log;
        var held = new Stack<SafeFileHandle>();
        SafeFileHandle? stageLock = null;
        string identity = "";
        bool created = false;
        bool recordedStage = false;
        string Command(string operation) => StageCommand(ws, stageName, operation, identity);
        Task<string> Remote(string command,CancellationToken token) =>
            FirstPackageRemoteAsync(ssh, ws, guardRemote(command), TimeSpan.FromMinutes(10), token);
        try
        {
            Report(progress,BootstrapPhase.Probing,"检查空目标并创建独立暂存目录…");
            if (upload) await Remote(Command("check"),ct).ConfigureAwait(false);
            else
            {
                // 按层固定目录，不能经被替换的父目录或联接点发布、清理文件。
                var parents = new Stack<DirectoryInfo>();
                for (var dir = new DirectoryInfo(target); dir != null; dir = dir.Parent) parents.Push(dir);
                foreach (var dir in parents)
                {
                    dir.Create();
                    held.Push(HoldDirectory(dir.FullName));
                }
                RequireEmptyLocalTarget(target,rules);
                if (!(OperatingSystem.IsMacOS() ? MacDirectory.CreateChild(held.Peek(), stageName) : CreateDirectoryW(stage,IntPtr.Zero))) throw new IOException("无法独占创建本地首包暂存目录");
                stageLock = HoldDirectory(stage);
                created = true;
            }
            BootstrapPublication transfer;
            var format = ArchiveFormat.TarGz;
            RemoteCapabilities? caps = null;
            if (!upload && !streamDownload && !OperatingSystem.IsMacOS())
            {
                caps = await new RemoteScanner(_runner).ProbeAsync(ws.SshHost,source,ct:ct).ConfigureAwait(false);
                format = caps.ChooseFormat(ws.Options.FirstSyncFormat);
                if (format is ArchiveFormat.Zip or ArchiveFormat.SevenZip && !caps.HasRoomForArchive(preview.Values.Sum(e=>e.Size)))
                    format=ArchiveFormat.TarGz;
            }
            if (streamDownload)
            {
                RequireSpace(new DriveInfo(LocalVolume(stage)).AvailableFreeSpace,
                    FirstPackageSpace(preview.Values.Sum(e=>e.Size),preview.Count), "本地首包暂存磁盘");
                try
                {
                    if(File.Exists(cache.RetryStored))
                    {
                        var snapshot=await ReadVerifiedTree(ws,source,true,ws.ExcludeRules,ct,skipSymlinks:true);
                        var size=snapshot.Values.Sum(e=>e.Size);
                        await MacRsyncStage.TransferAsync(ws,false,stage,snapshot.Keys.ToArray(),size,
                            (message,done,total)=>Report(progress,BootstrapPhase.Transferring,message,done,total),ct);
                        transfer=new(size);
                    }
                    else
                    {
                        Report(progress,BootstrapPhase.Transferring,"ServerSync 正在流式下载并解包…");
                        await MacRsyncStage.Native(ws,"archive",false,ct,stage,progress:row=>{
                            if(row.TryGetProperty("entries",out var value))
                                Report(progress,BootstrapPhase.Transferring,"ServerSync 正在解包 "+row.GetProperty("file").GetString(),
                                    completedItems:value.GetInt32(),totalItems:sourceGit.IsRepository ? 0 : preview.Count);
                        });
                        transfer=new(preview.Values.Where(e=>!e.IsDir).Sum(e=>e.Size));
                    }
                }
                catch
                {
                    cache.PreferStoredOnRetry();
                    throw;
                }
            }
            else if (OperatingSystem.IsMacOS() && upload && cache.Load()==null)
            {
                var snapshot=await ReadVerifiedTree(ws,source,false,ws.ExcludeRules,ct,skipSymlinks:true);
                var journal=new FirstPackageCache.Journal(Guid.NewGuid().ToString("N"),"rsync-stage",DateTimeOffset.UtcNow,true,Stage:stageName);
                cache.Save(journal);
                recordedStage=true;
                identity=await Remote(Command("prepare"),ct);
                cache.Save(journal with {StageIdentity=identity});
                await MacRsyncStage.TransferAsync(ws,true,stage,snapshot.Keys.ToArray(),snapshot.Values.Sum(e=>e.Size),
                    (message,done,total)=>Report(progress,BootstrapPhase.Transferring,message,done,total),ct,identity);
                transfer=new(snapshot.Values.Sum(e=>e.Size));
            }
            else if (upload || (format == ArchiveFormat.TarGz && ws.Options.DownloadBeforeExtract))
            {
                var tar = ToolLocator.FindTar() ?? throw new IOException("未找到本地 tar");
                Report(progress, BootstrapPhase.Probing, "核对工作树及 Git 元数据，检查归档缓存…");
                var snapshot = await RunFirstPackageStageAsync(ReadVerifiedTree(ws, source, !upload, ws.ExcludeRules, ct, skipSymlinks: true),
                    BootstrapPhase.Probing, "核对来源内容", progress, ct).ConfigureAwait(false);
                var sourceBytes = snapshot.Values.Sum(e => e.Size);
                var budget = FirstPackageBudget(sourceBytes, snapshot.Count);
                var stored = await StoreFirstPackageAsync(ws, upload, database, ssh, tar, snapshot, progress, guardRemote, warnings, ct).ConfigureAwait(false);
                transfer = stored.Transfer;
                if (upload)
                {
                    // 先记下计划使用的随机目录名。prepare 回执丢失时只能尝试移除该空目录。
                    cache.Save(stored.State with { Stage = stageName });
                    recordedStage = true;
                    identity = await Remote(Command("prepare"),ct).ConfigureAwait(false);
                    cache.Save(stored.State with { Stage = stageName, StageIdentity = identity });
                    ct.ThrowIfCancellationRequested();
                    Report(progress, BootstrapPhase.Extracting, "归档 SHA-256 已验证，在独立远端目录解压…");
                    await RunFirstPackageStageAsync(FirstPackageRemoteAsync(ssh, ws,
                        guardRemote(ArchiveCommand(ws, stored.State, "extract", stageName, identity, Number((long)budget.TotalSeconds),
                            Number(stored.State.Size), stored.State.Hash)), budget, ct),
                        BootstrapPhase.Extracting, "远端解压与归档校验", progress, ct).ConfigureAwait(false);
                }
                else
                {
                    ct.ThrowIfCancellationRequested();
                    RequireSpace(new DriveInfo(LocalVolume(stage)).AvailableFreeSpace,
                        FirstPackageSpace(sourceBytes, snapshot.Count), "本地解压目标磁盘");
                    Report(progress, BootstrapPhase.Extracting, "归档 SHA-256 已验证，在独立本机目录解压…");
                    var extract = await RunFirstPackageStageAsync(_runner.RunAsync(tar,
                        ["-xzf", cache.Archive, "-C", stage], budget, workingDirectory: stage, ct: ct),
                        BootstrapPhase.Extracting, "本机解压", progress, ct).ConfigureAwait(false);
                    if (!extract.Success) throw new IOException(FormatLocalTarFailure(extract.ExitCode, extract.StdErr));
                }
            }
            else
            {
                var bytes = format switch
                {
                    ArchiveFormat.TarGz => await PullTarGzAsync(ws,stage,progress,ct).ConfigureAwait(false),
                    ArchiveFormat.Zip or ArchiveFormat.SevenZip => await PullArchiveAsync(ws,stage,format,
                        caps!,progress,warnings,ct).ConfigureAwait(false),
                    _ => throw new IOException("首包压缩格式不可用")
                };
                transfer = new(bytes, bytes);
            }

            Report(progress,BootstrapPhase.Verifying,"核对暂存内容、来源和已确认的清单…");
            var stagedRead=ReadVerifiedTree(ws,stage,upload,null,ct,skipSymlinks:false);
            var sourceRead=ReadVerifiedTree(ws,source,!upload,ws.ExcludeRules,ct,skipSymlinks:true);
            await RunFirstPackageStageAsync(Task.WhenAll(stagedRead,sourceRead),
                BootstrapPhase.Verifying, "复核暂存内容及来源", progress, ct).ConfigureAwait(false);
            var staged=await stagedRead;
            var current=await sourceRead;
            var gitNameComparer = upload ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;
            var worktree = current.Where(p=>!p.Key.Split('/').Contains(".git",gitNameComparer)).ToDictionary(StringComparer.Ordinal);
            VerifyEmptyTargetTree(preview,worktree,compareTimes:true);
            VerifyEmptyTargetTree(current,staged,compareTimes:false);
            if (sourceGit.IsRepository!=staged.ContainsKey(".git"))
                throw new IOException("来源仓库身份已变化，请重新预览");
            if (sourceGit.IsRepository)
            {
                if (!staged[".git"].IsDir) throw new IOException("首包需要独立的 Git 仓库目录");
                var gitRoot = new Workspace {Name=ws.Name,SshHost=ws.SshHost,
                    LocalPath=upload?source:stage,RemotePath=upload?stage:source};
                var refs = await new GitHistoryBridge(_runner).ReadRefs(gitRoot,upload).ConfigureAwait(false);
                var head = upload ? await Remote("cat -- "+RemoteScanner.ShellQuote(stage+"/.git/HEAD"),ct).ConfigureAwait(false)
                    : (await File.ReadAllTextAsync(Path.Combine(stage,".git","HEAD"),ct).ConfigureAwait(false)).Trim();
                if (head!=(sourceGit.IsDetached?sourceGit.Head:"ref: refs/heads/"+sourceGit.Branch) ||
                    refs.Count!=sourceRefs.Count || refs.Except(sourceRefs).Any())
                    throw new IOException("来源 Git 分支或引用已变化，请重新预览");
            }
            // 哈希可能持续数分钟。再核对来源目录清单，捕获读取期间的新增、删除和改写。
            var finalSource=await ScanBootstrapTree(ws,source,!upload,ws.ExcludeRules,ct,skipSymlinks:true).ConfigureAwait(false);
            if (current.Count!=finalSource.Count || current.Any(p=>
                !finalSource.TryGetValue(p.Key,out var last) || (p.Value with {Hash=null})!=last))
                throw new IOException("来源在首包校验期间已变化，请重新预览");

            Report(progress,BootstrapPhase.Committing,"发布已验证条目，保留目标端新增内容…");
            ct.ThrowIfCancellationRequested();
            if (upload) await Remote(Command("publish"),ct).ConfigureAwait(false);
            else
            {
                RequireEmptyLocalTarget(target,rules);
                // 先发布完整仓库。中途出现竞争时，已发布的普通文件和仓库都能通过重新预览接续。
                foreach (var path in Directory.GetFileSystemEntries(stage).OrderByDescending(p=>Path.GetFileName(p)==".git").ThenBy(p=>p,StringComparer.Ordinal))
                {
                    ct.ThrowIfCancellationRequested();
                    var dest = Path.Combine(target,Path.GetFileName(path));
                    if (OperatingSystem.IsMacOS()) MacDirectory.Publish(stageLock!, held.Peek(), Path.GetFileName(path));
                    else if (Directory.Exists(path)) Directory.Move(path,dest);
                    else File.Move(path,dest,overwrite:false);
                }
            }
            return transfer;
        }
        catch(Exception error)
        {
            log.Write(error.ToString());
            try
            {
                if (cache.Load() is { Retired: false } state)
                    warnings.Add((state.Size > 0 ? "已保留首包归档，下次执行会核验来源和已有数据：" :
                        "已保留未完成的首包打包记录，下次执行会回收残留：") + cache.Folder);
            }
            catch (Exception journalError)
            {
                warnings.Add("无法读取首包恢复记录：" + journalError.Message);
            }
            throw;
        }
        finally
        {
            try
            {
                if (recordedStage)
                    await RecoverFirstPackageAsync(ws, true, database, false, guardRemote, warnings, CancellationToken.None).ConfigureAwait(false);
                if (created && !upload)
                {
                    // 固定暂存根直到清空。释放句柄后只移除空目录，不能递归误删同名替换物。
                    if (OperatingSystem.IsMacOS()) MacDirectory.CheckPath(stageLock!, stage);
                    foreach (var item in Directory.EnumerateFileSystemEntries(stage))
                    {
                        if (Directory.Exists(item)) DeleteDirectory(item);
                        else { ClearReadOnly(item); File.Delete(item); }
                    }
                    stageLock!.Dispose();
                    Directory.Delete(stage,recursive:false);
                }
            }
            catch(Exception cleanupError)
            {
                warnings.Add($"暂存清理未完成：{stage}（{cleanupError.Message}）");
            }
            finally { stageLock?.Dispose(); while (held.TryPop(out var handle)) handle.Dispose(); }
        }
    }

    private static void RequireEmptyLocalTarget(string target,IReadOnlyList<string> rules)
    {
        foreach (var path in Directory.EnumerateFileSystemEntries(target))
        {
            var name=Path.GetFileName(path);
            if (IsGitMetadataPath(name) || !rules.Any(r=>DeleteGuard.MatchesGlob(r,name)))
                throw new IOException("目标已出现新内容，请重新预览："+name);
        }
    }

    private async Task<Dictionary<string,Entry>> ReadVerifiedTree(Workspace ws,string path,bool remote,
        IReadOnlyList<string>? rules,CancellationToken ct,bool skipSymlinks=false)
    {
        var entries=await ScanBootstrapTree(ws,path,remote,rules,ct,skipSymlinks).ConfigureAwait(false);
        if (!skipSymlinks && entries.Values.Any(e=>e.IsSymlink)) throw new IOException("首包暂存目录发现未预期的符号链接，请重新预览");
        var files=entries.Values.Where(e=>!e.IsDir).Select(e=>e.Path).ToArray();
        var hashes=remote ? await new RemoteScanner(_runner).HashAsync(ws.SshHost,path,files,ct:ct,useManifest:true).ConfigureAwait(false)
            : await Task.Run(() => LocalScanner.HashEntries(path,entries,files,ct),ct).ConfigureAwait(false);
        if (hashes.HashedCount!=files.Length) throw new IOException("首包内容哈希不完整");
        ContentHashCoordinator.ApplyHashes(entries,hashes.Hashes);
        return entries;
    }

    private async Task<Dictionary<string,Entry>> ScanBootstrapTree(Workspace ws,string path,bool remote,
        IReadOnlyList<string>? rules,CancellationToken ct,bool skipSymlinks=false)
    {
        Dictionary<string,Entry> entries;
        if (remote)
        {
            var scan=await new RemoteScanner(_runner).ScanAsync(ws.SshHost,path,rules,ct:ct).ConfigureAwait(false);
            if (!scan.RootExists) throw new IOException("远端首包目录已消失");
            entries=scan.Entries;
        }
        else
        {
            var local=new LocalScanner().Scan(path,rules,longPathsEnabled:true,ct:ct);
            if (!local.RootExists || local.Invalid.Count+local.Skipped.Count>0) throw new IOException("本地首包目录无法完整扫描");
            entries=local.Entries;
        }
        if (skipSymlinks)
        {
            foreach (var linkPath in entries.Values.Where(e => e.IsSymlink).Select(e => e.Path).ToArray())
                entries.Remove(linkPath);
        }
        return entries;
    }

    private static void VerifyEmptyTargetTree(IReadOnlyDictionary<string,Entry> expected,
        IReadOnlyDictionary<string,Entry> actual,bool compareTimes)
    {
        var aligned=EndpointAlignmentVerifier.Compare(expected,actual,requireContentHash:true);
        if (!aligned.IsAligned || expected.Any(p=>p.Value.Size!=actual[p.Key].Size ||
            (compareTimes && (p.Value.MtimeMs!=actual[p.Key].MtimeMs || p.Value.UnixMode!=actual[p.Key].UnixMode))))
            throw new IOException("首包内容与已核对的来源不一致，请重新预览。"+aligned.Describe());
    }

    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)]
    private static extern bool CreateDirectoryW(string path,IntPtr security);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)]
    private static extern SafeFileHandle CreateFileW(string path,uint access,uint share,IntPtr security,uint creation,uint flags,IntPtr template);
    private static SafeFileHandle HoldDirectory(string path)
    {
        if (OperatingSystem.IsMacOS()) return MacDirectory.Open(path);
        var handle=CreateFileW(path,0,3,IntPtr.Zero,3,0x02200000,IntPtr.Zero);
        if (!handle.IsInvalid && (File.GetAttributes(path)&FileAttributes.ReparsePoint)==0) return handle;
        handle.Dispose();
        throw new IOException("本地目录无法固定或是重解析点："+path);
    }

    private const string RemoteStage = """
        import os,sys,json,stat,ctypes,shutil,re,fcntl
        root,name,op,identity,encoded=sys.argv[1:]
        flags=os.O_DIRECTORY|os.O_NOFOLLOW|os.O_RDONLY
        if not root.startswith('/') or '..' in root.split('/') or not re.fullmatch(r'\.serversync-tmp-[0-9a-f]{32}',name):
            raise ValueError('首包路径无效')
        fd=os.open('/',flags)
        for segment in filter(None,root.split('/')):
            if op in ('check','prepare'):
                try: os.mkdir(segment,dir_fd=fd)
                except FileExistsError: pass
            try: child=os.open(segment,flags,dir_fd=fd)
            except FileNotFoundError:
                if op=='clean': sys.exit()
                raise
            os.close(fd)
            fd=child
        rules=[re.compile(re.escape(r).replace(r'\*','.*')) for r in json.loads(encoded)]
        def empty():
            for item in os.listdir(fd):
                if item=='.git' or not any(r.fullmatch(item) for r in rules):
                    raise ValueError('目标已出现新内容，请重新预览：'+item)
        if op in ('check','prepare','publish'):
            fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
            empty()
        if op=='check': sys.exit()
        if op in ('prepare','prepare-incremental'): os.mkdir(name,0o700,dir_fd=fd)
        try: stage=os.open(name,flags,dir_fd=fd)
        except FileNotFoundError:
            if op=='clean': sys.exit()
            raise
        st=os.fstat(stage)
        if st.st_uid!=os.geteuid() or stat.S_IMODE(st.st_mode) not in (0o700,0o2700):
            raise ValueError('首包暂存目录不是当前用户的私有目录')
        fcntl.flock(stage,fcntl.LOCK_EX|fcntl.LOCK_NB)
        key=f'{st.st_dev}:{st.st_ino}'
        if op in ('prepare','prepare-incremental'): print(key)
        elif op=='clean' and not identity:
            if not os.path.samestat(st,os.stat(name,dir_fd=fd,follow_symlinks=False)):
                raise ValueError('首包暂存目录身份已变化')
            os.rmdir(name,dir_fd=fd)
        elif identity!=key: raise ValueError('首包暂存目录身份已变化')
        elif op=='publish':
            # Linux 的禁止覆盖重命名在同一系统调用中检查目标，包含空目录。
            rename=ctypes.CDLL(None,use_errno=True).renameat2
            for item in sorted(os.listdir(stage),key=lambda s:(s!='.git',s)):
                b=os.fsencode(item)
                if rename(stage,b,fd,b,1)!=0:
                    raise OSError(ctypes.get_errno(),'首包发布已停止，请重新预览：'+item)
        elif op=='clean':
            os.fchdir(stage)
            for item in os.listdir(stage):
                if stat.S_ISDIR(os.stat(item,dir_fd=stage,follow_symlinks=False).st_mode): shutil.rmtree(item)
                else: os.unlink(item,dir_fd=stage)
            if not os.path.samestat(st,os.stat(name,dir_fd=fd,follow_symlinks=False)):
                raise ValueError('首包暂存目录身份已变化')
            os.rmdir(name,dir_fd=fd)
        """;

    // ================================================================
    //  下载（远端 → 本地）
    // ================================================================

    public async Task<BootstrapResult> PullAsync(
        Workspace ws,
        IProgress<BootstrapProgress>? progress = null,
        StateStore? store = null,
        CancellationToken ct = default)
    {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var warnings = new List<string>();
        using var diagnostics = new BootstrapDiagnostics(ws.SshHost, ws.RemotePath, ws.LocalPath,
            ws.Options.DownloadBeforeExtract, progress);
        progress = diagnostics;

        try
        {
            Report(progress, BootstrapPhase.Probing, "探测远端能力…");

            // 一次远端扫描三用：能力探测（并行）、zip 空间估算、软链数量对比
            var scanner = new RemoteScanner(_runner);
            var capsTask = scanner.ProbeAsync(ws.SshHost, ws.RemotePath, ct: ct);
            var remoteTask = scanner.ScanAsync(
                ws.SshHost,
                ws.RemotePath,
                ws.ExcludeRules,
                ct: ct,
                includeGitMetadata: false);

            var caps = await capsTask.ConfigureAwait(false);
            var remote = await remoteTask.ConfigureAwait(false);

            if (!remote.RootExists)
            {
                diagnostics.Write("失败：远端源目录不存在");
                return BootstrapResult.Fail("远端源目录不存在", sw.Elapsed) with { DiagnosticLogPath = diagnostics.LogPath };
            }

            var remoteSymlinks = remote.Entries.Values.Count(e => e.IsSymlink);
            if (remoteSymlinks > 0)
            {
                warnings.Add(
                    $"远端含 {remoteSymlinks} 个符号链接。Windows 创建软链需要特权，" +
                    "本地扫描器默认跳过（ReparsePoint），这些条目不会同步 —— 属预期行为");
            }

            var format = caps.ChooseFormat(ws.Options.FirstSyncFormat);
            if (ws.Options.FirstSyncFormat != ArchiveFormat.Auto &&
                format != ws.Options.FirstSyncFormat)
            {
                warnings.Add($"偏好格式 {ws.Options.FirstSyncFormat} 远端不可用，回退 {format}");
            }

            // zip 需要远端额外一份磁盘（中央目录在尾部，无法流式）
            if (format is ArchiveFormat.Zip or ArchiveFormat.SevenZip &&
                !caps.HasRoomForArchive(remote.TotalBytes))
            {
                warnings.Add($"远端磁盘不足以打 {format} 包，回退 tar.gz");
                format = ArchiveFormat.TarGz;
            }

            // 首包下载是一次完整落位：远端没有的普通文件也要从本地移走，
            // 否则旧版本会残留并在后续扫描中再次显示为差异。.git 由 Git
            // 历史通道保留，不在这里删除，避免误丢本地提交对象。
            var localBefore = await Task.Run(
                () => new LocalScanner().Scan(
                    ws.LocalPath,
                    ws.ExcludeRules,
                    ct: ct,
                    includeGitMetadata: false),
                ct).ConfigureAwait(false);
            var localCleanup = BuildTargetCleanupChanges(
                localBefore.Entries,
                remote.Entries,
                ChangeFlow.RemoteToLocal);

            Directory.CreateDirectory(ws.LocalPath);
            // 临时目录放在 target 内部 → 同卷 → MoveContentsUp 的 rename 是原子的
            var tmp = Path.Combine(ws.LocalPath, $".serversync-tmp-{Guid.NewGuid():N}");
            Directory.CreateDirectory(tmp);   // 必须先建：本地 tar -C 需要已存在的目录

            try
            {
                long transferredBytes;
                switch (format)
                {
                    case ArchiveFormat.TarGz:
                        if (ws.Options.DownloadBeforeExtract)
                        {
                            transferredBytes = await PullStoredTarGzAsync(ws, tmp, caps, progress, warnings, ct).ConfigureAwait(false);
                        }
                        else
                        {
                            transferredBytes = await PullTarGzAsync(ws, tmp, progress, ct).ConfigureAwait(false);
                        }
                        break;

                    case ArchiveFormat.Zip:
                    case ArchiveFormat.SevenZip:
                        transferredBytes = await PullArchiveAsync(ws, tmp, format, caps, progress, warnings, ct)
                                .ConfigureAwait(false);
                        break;

                    default:
                        throw new BootstrapException("FORMAT", $"暂不支持：{format}");
                }

                // 校验：只比较可在 Windows 工作树落位的实体文件，软链按既有
                // 约定告警而不把整包误判为失败。
                Report(progress, BootstrapPhase.Verifying, "校验解压结果…");
                var extracted = new LocalScanner().Scan(
                    tmp,
                    null,
                    ct: ct,
                    includeGitMetadata: false);
                var expectedFiles = remote.Entries.Values.Count(e =>
                    !e.IsDir && !e.IsSymlink);
                if (Math.Abs(extracted.FileCount - expectedFiles) >
                    Math.Max(5, expectedFiles * 0.05))
                {
                    throw new BootstrapException("COUNT_MISMATCH",
                        $"解压结果不符：期望 {expectedFiles} 文件，实际 {extracted.FileCount}");
                }

                VerifyEntries(remote.Entries, extracted.Entries, "临时解压目录");
                // 下载与解压成功之前不动原有本地内容。
                if (localCleanup.Count > 0)
                {
                    Report(progress, BootstrapPhase.Restoring,
                        $"将本地多余内容移入回收站（{localCleanup.Count} 项）…");
                    var removed = await ApplyBootstrapCleanupAsync(
                        ws, localCleanup, store, sshPath: null, ct).ConfigureAwait(false);
                    if (removed > 0) { warnings.Add($"已将 {removed} 个本地多余条目移入回收站"); }
                }

                // 先落位，再扫描真实目标。此前在 MoveContentsUp 之前写基线，
                // 一旦落位覆盖/合并失败，基线就会与本地目录不一致。
                Report(progress, BootstrapPhase.Committing, "落位并复核目标目录…");
                MoveContentsUp(tmp, ws.LocalPath);

                // manifest 不进入用户目录
                var manifestPath = Path.Combine(ws.LocalPath, Manifest.FileName);
                if (File.Exists(manifestPath))
                {
                    File.Delete(manifestPath);
                }

                var scanned = await Task.Run(
                    () => new LocalScanner().Scan(
                        ws.LocalPath,
                        ws.ExcludeRules,
                        ct: ct,
                        includeGitMetadata: false),
                    ct).ConfigureAwait(false);
                VerifyEntries(
                    remote.Entries,
                    scanned.Entries,
                    "下载后本地目录");
                var gitHistoryIncluded = await VerifyGitMetadataAsync(
                    ws, sourceIsRemote: true, ct).ConfigureAwait(false);

                // 普通同步清单不包含 .git；基线也必须使用同一套规则，
                // 否则下一次扫描会把完整 Git 历史误报成删除差异。
                CreateBaseline(
                    ws,
                    scanned,
                    store,
                    $"bootstrap/{format}");

                sw.Stop();
                diagnostics.Write($"成功：{scanned.FileCount} 文件，{scanned.TotalBytes} 字节；Git 历史核验={gitHistoryIncluded}");
                return new BootstrapResult(
                    true, format, scanned.FileCount, scanned.DirCount,
                    scanned.TotalBytes, sw.Elapsed,
                    Warnings: warnings)
                {
                    TransferredBytes = transferredBytes,
                    GitHistoryIncluded = gitHistoryIncluded,
                    DiagnosticLogPath = diagnostics.LogPath,
                };
            }
            finally
            {
                SafeDelete(tmp);   // MoveContentsUp 成功后 tmp 已不存在；失败时清现场
            }
        }
        catch (BootstrapException ex)
        {
            sw.Stop();
            diagnostics.Write(ex.ToString());
            return BootstrapResult.Fail($"[{ex.Code}] {ex.Message}", sw.Elapsed) with { DiagnosticLogPath = diagnostics.LogPath };
        }
        catch (Exception ex)
        {
            sw.Stop();
            diagnostics.Write(ex.ToString());
            return BootstrapResult.Fail(ex.Message, sw.Elapsed) with { DiagnosticLogPath = diagnostics.LogPath };
        }
    }

    /// <summary>tar.gz：ssh 打包流式输出 → 本地 tar 边下边解，一次 IO。</summary>
    private async Task<long> PullTarGzAsync(
        Workspace ws, string tmp, IProgress<BootstrapProgress>? progress, CancellationToken ct, string? streamingCommand = null)
    {
        Report(progress, BootstrapPhase.Packing, streamingCommand == null ? "远端打包中…" : "SSH 流式下载：远端压缩并在本地暂存目录解包…");

        var ssh = ToolLocator.FindSsh() ?? throw new BootstrapException("NO_SSH", "未找到 ssh.exe");
        var tar = ToolLocator.FindTar() ?? throw new BootstrapException("NO_TAR", "未找到本地 tar.exe");

        var sshPsi = BootstrapTransfer.SshStartInfo(ssh, ws.SshHost, streamingCommand ?? BuildStreamingTarCommand(ws));

        // tar.gz 流式无确定总量 → OverallFraction 停在传输段起点（契约行为）
        Report(progress, BootstrapPhase.Transferring, "流式传输中（边下边解）…");

        var tarPsi = new System.Diagnostics.ProcessStartInfo
        {
            FileName = tar,
            WorkingDirectory = tmp,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        // 使用 ArgumentList 传递目录，避免中文路径、空格或引号被 Windows
        // 命令行解析成错误的目标目录。
        tarPsi.ArgumentList.Add("-xzf");
        tarPsi.ArgumentList.Add("-");
        tarPsi.ArgumentList.Add("-C");
        tarPsi.ArgumentList.Add(tmp);
        var result = await BootstrapTransfer.RunPipeAsync(sshPsi, tarPsi, progress, ct).ConfigureAwait(false);
        // 解压器出错常会连带打断 SSH，优先展示本地真正的错误。
        if (result.ConsumerExitCode != 0)
        {
            throw new BootstrapException("LOCAL_TAR",
                FormatLocalTarFailure(result.ConsumerExitCode, result.ConsumerError));
        }

        if (result.ProducerExitCode != 0)
        {
            throw new BootstrapException("REMOTE_TAR", $"远端打包失败：{result.ProducerError.Trim()}");
        }

        if (result.PumpError is not null)
        {
            throw result.PumpError;
        }

        Report(progress, BootstrapPhase.Extracting, "统计解压结果…", completedItems: 1, totalItems: 1);
        return result.Bytes;

    }

    internal static string BuildStreamingTarCommand(Workspace ws) => BuildTarCommand(ws, "-");

    private static string BuildTarCommand(Workspace ws, string archive) =>
        $"cd {RemoteScanner.ShellQuote(ws.RemotePath)} && " +
        "if command -v pigz >/dev/null 2>&1; then " +
        $"tar -I 'pigz -p 2' -cf {RemoteScanner.ShellQuote(archive)} {BuildTarExcludes(ws)} .; " +
        $"else tar -czf {RemoteScanner.ShellQuote(archive)} {BuildTarExcludes(ws)} .; fi";

    private async Task<long> PullStoredTarGzAsync(Workspace ws, string tmp, RemoteCapabilities caps,
        IProgress<BootstrapProgress>? progress, List<string> warnings, CancellationToken ct)
    {
        var ssh = ToolLocator.FindSsh() ?? throw new BootstrapException("NO_SSH", "未找到 ssh.exe");
        var tar = ToolLocator.FindTar() ?? throw new BootstrapException("NO_TAR", "未找到 tar.exe");
        if (caps.FreeSpaceKb <= 0)
        {
            throw new BootstrapException("REMOTE_SPACE", "无法确认远端临时空间，请选择边下边解或检查远端磁盘");
        }

        var remoteArchive = $"/tmp/serversync-{Guid.NewGuid():N}.tar.gz";
        var localArchive = Path.Combine(tmp, Path.GetFileName(remoteArchive));
        try
        {
            Report(progress, BootstrapPhase.Packing, $"远端生成完整 tar.gz 包：{remoteArchive}（有 pigz 时双线程压缩）…");
            var command = BuildTarCommand(ws, remoteArchive) +
                          $" && stat -c %s {RemoteScanner.ShellQuote(remoteArchive)}";
            var pack = await _runner.RunAsync(ssh,
                ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ws.SshHost, command],
                TimeSpan.FromMinutes(20), ct: ct).ConfigureAwait(false);
            if (!pack.Success)
            {
                throw new BootstrapException("REMOTE_PACK", $"远端打包失败：{pack.Combined}");
            }

            if (!long.TryParse(pack.StdOut.Trim().Split('\n').Last().Trim(), out var size) || size <= 0)
            {
                throw new BootstrapException("REMOTE_PACK_SIZE", "远端未返回有效压缩包大小");
            }

            var received = await DownloadArchiveAsync(ssh, ws.SshHost, remoteArchive, localArchive,
                size, ws.Options.UseScpDownload, progress, ct).ConfigureAwait(false);
            Report(progress, BootstrapPhase.Extracting, "完整下载已校验，自动解压…");
            var extract = await _runner.RunAsync(tar,
                ["-xzf", localArchive, "-C", tmp], TimeSpan.FromMinutes(20),
                workingDirectory: tmp, ct: ct).ConfigureAwait(false);
            if (!extract.Success)
            {
                throw new BootstrapException("LOCAL_TAR", FormatLocalTarFailure(extract.ExitCode, extract.StdErr));
            }
            return received;
        }
        finally
        {
            try { if (File.Exists(localArchive)) { File.Delete(localArchive); } }
            finally
            {
                if (!await TryRemoteCleanupAsync(ssh, ws.SshHost, remoteArchive, CancellationToken.None).ConfigureAwait(false))
                {
                    warnings.Add($"远端临时压缩包未能自动清理：{remoteArchive}");
                }
                else { Report(progress, BootstrapPhase.Restoring, $"已删除远端临时压缩包：{remoteArchive}"); }
            }
        }
    }

    internal static string FormatLocalTarFailure(int exitCode, string? detail)
    {
        var text = detail?.Trim();
        return string.IsNullOrWhiteSpace(text)
            ? $"本地解压失败（exit={exitCode}）"
            : $"本地解压失败（exit={exitCode}）：{text}";
    }

    /// <summary>zip / 7z：远端打包落盘 → 整包下载（进度精确）→ 解压 → manifest 还原。</summary>
    private async Task<long> PullArchiveAsync(
        Workspace ws, string tmp, ArchiveFormat format, RemoteCapabilities caps,
        IProgress<BootstrapProgress>? progress, List<string> warnings, CancellationToken ct)
    {
        var ssh = ToolLocator.FindSsh() ?? throw new BootstrapException("NO_SSH", "未找到 ssh.exe");
        var ext = format == ArchiveFormat.SevenZip ? "7z" : "zip";
        var remoteArchive = $"/tmp/serversync-{Guid.NewGuid():N}.{ext}";
        var localArchive = Path.Combine(tmp, Path.GetFileName(remoteArchive));

        try
        {
            // ---- 远端打包 ----
            Report(progress, BootstrapPhase.Packing, $"远端打包中（{ext}）…");

            var packer = format == ArchiveFormat.SevenZip
                ? (caps.HasSevenZip && !caps.HasZip ? "7z" : "7za")
                : "zip";

            var remotePack = packer == "zip"
                ? $"cd {RemoteScanner.ShellQuote(ws.RemotePath)} && " +
                  $"{packer} -q -r {RemoteScanner.ShellQuote(remoteArchive)} . " +
                  $"{BuildZipExcludeArguments(ws)} && " +
                  $"stat -c %s {RemoteScanner.ShellQuote(remoteArchive)}"
                : $"cd {RemoteScanner.ShellQuote(ws.RemotePath)} && " +
                  $"{packer} a -tzip -mx=1 -bso0 {RemoteScanner.ShellQuote(remoteArchive)} . " +
                  $"{BuildSevenZipExcludeArguments(ws)} && " +
                  $"stat -c %s {RemoteScanner.ShellQuote(remoteArchive)}";

            var pack = await _runner.RunAsync(
                ssh, ["-o", "BatchMode=yes", ws.SshHost, remotePack],
                TimeSpan.FromMinutes(10), ct: ct).ConfigureAwait(false);

            if (!pack.Success)
            {
                throw new BootstrapException("REMOTE_PACK", $"远端打包失败：{pack.Combined}");
            }

            long.TryParse(pack.StdOut.Trim().Split('\n').Last().Trim(), out var archiveSize);

            // ---- manifest（zip 的 mtime 保真不可控，还原 pass 是唯一可靠保障）----
            var manifest = await BuildManifestAsync(ws, ssh, ct).ConfigureAwait(false);

            // ---- 整包下载（有确定大小 → 进度精确）----
            var received = await DownloadArchiveAsync(
                ssh, ws.SshHost, remoteArchive, localArchive, archiveSize, ws.Options.UseScpDownload, progress, ct)
                .ConfigureAwait(false);

            // ---- 解压 ----
            Report(progress, BootstrapPhase.Extracting, "本地解压…");

            if (format == ArchiveFormat.SevenZip)
            {
                var sevenZip = FindSevenZip()
                    ?? throw new BootstrapException("NO_7Z", "本地无 7-Zip，无法解压 7z 包");
                var extract = await _runner.RunAsync(
                    sevenZip, ["x", "-y", $"-o{QuoteWin(tmp)}", QuoteWin(localArchive)],
                    TimeSpan.FromMinutes(10), ct: ct).ConfigureAwait(false);

                if (!extract.Success)
                {
                    throw new BootstrapException("EXTRACT", $"7z 解压失败：{extract.Combined}");
                }
            }
            else
            {
                ZipFile.ExtractToDirectory(localArchive, tmp, overwriteFiles: true);
            }

            File.Delete(localArchive);

            // ---- manifest 还原 ----
            Report(progress, BootstrapPhase.Restoring, "还原 mtime 与权限…");
            RestoreAttributes(tmp, manifest, warnings);
            return received;

        }
        finally
        {
            try { if (File.Exists(localArchive)) { File.Delete(localArchive); } }
            finally
            {
                if (!await TryRemoteCleanupAsync(ssh, ws.SshHost, remoteArchive, CancellationToken.None).ConfigureAwait(false))
                {
                    warnings.Add($"远端临时压缩包未能自动清理：{remoteArchive}");
                }
                else { Report(progress, BootstrapPhase.Restoring, $"已删除远端临时压缩包：{remoteArchive}"); }
            }
        }
    }

    /// <summary>cat 远端包 → 本地文件，按字节报进度。</summary>
    private async Task<long> DownloadArchiveAsync(
        string ssh, string host, string remotePath, string localPath, long totalSize,
        bool useScp, IProgress<BootstrapProgress>? progress, CancellationToken ct, bool useSftp = false)
    {
        var scp = useScp ? ToolLocator.FindScp() : null;
        if (scp is not null)
        {
            Report(progress, BootstrapPhase.Transferring, "SCP 下载完整压缩包…", totalBytes: totalSize);
            // SCP 自己写入文件；轮询文件长度，而非依赖交互式终端的进度文本。
            using var pollCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            using var transferCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            transferCts.CancelAfter(TimeSpan.FromMinutes(2));
            var poll = ReportDownloadedFileAsync(localPath, totalSize, progress, transferCts, pollCts.Token);
            try
            {
                var copy = await _runner.RunAsync(scp,
                    [.. (useSftp ? new[] { "-s" } : Array.Empty<string>()),
                     "-o", "BatchMode=yes", "-o", "Compression=no", "-o", "ConnectTimeout=10",
                     "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "--",
                     $"{host}:{remotePath}", localPath], TimeSpan.FromHours(2), ct: transferCts.Token).ConfigureAwait(false);
                if (!copy.Success) { throw new BootstrapException("SCP_DOWNLOAD", $"SCP 下载失败（退出码 {copy.ExitCode}）：{copy.Combined}"); }
                var received = new FileInfo(localPath).Length;
                if (received != totalSize)
                {
                    throw new BootstrapException("DOWNLOAD_SIZE", $"压缩包不完整：期望 {totalSize} 字节，收到 {received} 字节");
                }

                Report(progress, BootstrapPhase.Transferring, "压缩包完整下载，准备解压", received, totalSize);
                return received;
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                throw new BootstrapException("TRANSFER_TIMEOUT", "SCP 下载连续两分钟没有进展，请检查网络或本地磁盘");
            }
            finally
            {
                pollCts.Cancel();
                try { await poll.ConfigureAwait(false); }
                catch (OperationCanceledException) { }
            }
        }

        if (useSftp) throw new BootstrapException("SCP_UNAVAILABLE", "未找到原生 SCP");
        Report(progress, BootstrapPhase.Transferring,
            useScp ? "未找到 SCP，改用 SSH 下载完整包…" : "SSH 下载完整压缩包…", totalBytes: totalSize);
        var psi = BootstrapTransfer.SshStartInfo(ssh, host, $"cat {RemoteScanner.ShellQuote(remotePath)}");
        await using var fs = File.Create(localPath);
        return await BootstrapTransfer.DownloadAsync(psi, fs, totalSize, progress, ct).ConfigureAwait(false);
    }

    private static async Task ReportDownloadedFileAsync(string path, long total,
        IProgress<BootstrapProgress>? progress, CancellationTokenSource transferCts, CancellationToken ct)
    {
        var watch = System.Diagnostics.Stopwatch.StartNew();
        long lastBytes = -1;
        while (true)
        {
            await Task.Delay(500, ct).ConfigureAwait(false);
            var file = new FileInfo(path);
            var bytes = file.Exists ? file.Length : 0;
            if (file.Exists && bytes != lastBytes)
            {
                transferCts.CancelAfter(TimeSpan.FromMinutes(2));
                lastBytes = bytes;
            }
            Report(progress, BootstrapPhase.Transferring,
                $"SCP：{bytes / 1048576.0:N1} / {total / 1048576.0:N1} MiB，{bytes / 1048576.0 / watch.Elapsed.TotalSeconds:N1} MiB/s",
                bytes, total);
        }
    }

    // ================================================================
    //  上传（本地 → 远端）
    // ================================================================

    public async Task<BootstrapResult> PushAsync(
        Workspace ws,
        IProgress<BootstrapProgress>? progress = null,
        StateStore? store = null,
        CancellationToken ct = default)
    {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var warnings = new List<string>();

        try
        {
            Report(progress, BootstrapPhase.Packing, "扫描本地…");
            var local = await Task.Run(
                () => new LocalScanner().Scan(
                    ws.LocalPath,
                    ws.ExcludeRules,
                    ct: ct,
                    includeGitMetadata: false),
                ct).ConfigureAwait(false);

            if (local.IsEmpty)
            {
                return BootstrapResult.Fail("本地源目录为空", sw.Elapsed);
            }

            var ssh = ToolLocator.FindSsh() ?? throw new BootstrapException("NO_SSH", "未找到 ssh.exe");
            var tar = ToolLocator.FindTar() ?? throw new BootstrapException("NO_TAR", "未找到本地 tar.exe");

            // 首包上传也必须是完整落位：远端多出来的普通文件先移入回收站，
            // 否则远端旧版本会一直存在。Git 元数据不在这里删除，由历史通道
            // 保留提交对象和分支。
            Report(progress, BootstrapPhase.Probing, "探测远端目标目录…");
            var remote = await new RemoteScanner(_runner)
                .ScanAsync(
                    ws.SshHost,
                    ws.RemotePath,
                    ws.ExcludeRules,
                    ssh,
                    ct,
                    includeGitMetadata: false)
                .ConfigureAwait(false);
            var remoteCleanup = BuildTargetCleanupChanges(
                remote.Entries,
                local.Entries,
                ChangeFlow.LocalToRemote);
            if (remoteCleanup.Count > 0)
            {
                Report(progress, BootstrapPhase.Restoring,
                    $"移出远端多余内容（{remoteCleanup.Count} 项）…");
                var removed = await ApplyBootstrapCleanupAsync(
                    ws, remoteCleanup, store, ssh, ct).ConfigureAwait(false);
                if (removed > 0)
                {
                    warnings.Add($"首包上传前已将 {removed} 个远端多余条目移入回收站");
                }
            }

            Report(progress, BootstrapPhase.Transferring, "流式上传（tar | ssh tar）…");

            var remoteCmd =
                $"mkdir -p {RemoteScanner.ShellQuote(ws.RemotePath)} && " +
                $"cd {RemoteScanner.ShellQuote(ws.RemotePath)} && " +
                $"tar -xzf -";

            var tarPsi = new System.Diagnostics.ProcessStartInfo
            {
                FileName = tar,
                Arguments = $"-czf - {BuildTarExcludes(ws)} -C {QuoteWin(ws.LocalPath)} .",
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            };

            var sshPsi = new System.Diagnostics.ProcessStartInfo
            {
                FileName = ssh,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
            };
            sshPsi.ArgumentList.Add(ws.SshHost);
            sshPsi.ArgumentList.Add(remoteCmd);

            using var tarProc = System.Diagnostics.Process.Start(tarPsi)!;
            using var sshProc = System.Diagnostics.Process.Start(sshPsi)!;

            var pump = PumpUploadAsync(tarProc.StandardOutput.BaseStream, sshProc.StandardInput.BaseStream, ct);
            var tarError = tarProc.StandardError.ReadToEndAsync(ct);
            var sshOutput = sshProc.StandardOutput.ReadToEndAsync(ct);
            var sshError = sshProc.StandardError.ReadToEndAsync(ct);

            var transferredBytes = await pump.ConfigureAwait(false);
            sshProc.StandardInput.Close();
            await sshProc.WaitForExitAsync(ct).ConfigureAwait(false);
            await tarProc.WaitForExitAsync(ct).ConfigureAwait(false);

            var tarErrorText = (await tarError.ConfigureAwait(false)).Trim();
            var sshErrorText = (await sshError.ConfigureAwait(false)).Trim();
            await sshOutput.ConfigureAwait(false);

            if (tarProc.ExitCode != 0)
            {
                var detail = string.IsNullOrWhiteSpace(tarErrorText)
                    ? $"本地打包失败（exit={tarProc.ExitCode}）"
                    : $"本地打包失败（exit={tarProc.ExitCode}）：{tarErrorText}";
                throw new BootstrapException("LOCAL_TAR", detail);
            }

            if (sshProc.ExitCode != 0)
            {
                throw new BootstrapException("REMOTE_EXTRACT",
                    $"远端解压失败：{sshErrorText}");
            }

            Report(progress, BootstrapPhase.Verifying, "复核两端目录…");
            var localAfter = await Task.Run(
                () => new LocalScanner().Scan(
                    ws.LocalPath,
                    ws.ExcludeRules,
                    ct: ct,
                    includeGitMetadata: false),
                ct).ConfigureAwait(false);
            var remoteAfter = await new RemoteScanner(_runner)
                .ScanAsync(
                    ws.SshHost,
                    ws.RemotePath,
                    ws.ExcludeRules,
                    ssh,
                    ct,
                    includeGitMetadata: false)
                .ConfigureAwait(false);
            VerifyEntries(
                localAfter.Entries,
                remoteAfter.Entries,
                "上传后远端目录");
            var gitHistoryIncluded = await VerifyGitMetadataAsync(
                ws, sourceIsRemote: false, ct).ConfigureAwait(false);

            // 只有实际复核通过后才写共同基线，并且与普通扫描一样排除 .git。
            Report(progress, BootstrapPhase.Committing, "写入已复核的共同基线…");
            var baseline = await Task.Run(
                () => new LocalScanner().Scan(
                    ws.LocalPath,
                    ws.ExcludeRules,
                    ct: ct,
                    includeGitMetadata: false),
                ct).ConfigureAwait(false);
            CreateBaseline(ws, baseline, store, "bootstrap/upload");

            sw.Stop();
            return new BootstrapResult(
                true, ArchiveFormat.TarGz, localAfter.FileCount, localAfter.DirCount,
                localAfter.TotalBytes, sw.Elapsed, Warnings: warnings)
            {
                TransferredBytes = transferredBytes,
                GitHistoryIncluded = gitHistoryIncluded,
            };
        }
        catch (Exception ex)
        {
            sw.Stop();
            return BootstrapResult.Fail(ex.Message, sw.Elapsed);
        }
    }

    private async Task<int> ApplyBootstrapCleanupAsync(
        Workspace workspace,
        IReadOnlyList<FileChange> changes,
        StateStore? store,
        string? sshPath,
        CancellationToken ct)
    {
        if (changes.Count == 0)
        {
            return 0;
        }

        var stateStore = store ?? new StateStore(StateStore.DefaultPath);
        try
        {
            return await new SyncDeletionExecutor(_runner)
                .ApplyAsync(
                    workspace,
                    Guid.NewGuid(),
                    changes,
                    stateStore,
                    sshPath,
                    ct)
                .ConfigureAwait(false);
        }
        finally
        {
            if (store is null)
            {
                stateStore.Dispose();
            }
        }
    }

    /// <summary>
    /// 生成首包前目标端的清理计划。只处理普通工作树内容，.git 由
    /// GitHistoryBridge 管理，不能用文件级删除破坏历史。
    /// </summary>
    internal static List<FileChange> BuildTargetCleanupChanges(
        IReadOnlyDictionary<string, Entry> target,
        IReadOnlyDictionary<string, Entry> source,
        ChangeFlow flow)
    {
        return target.Values
            .Where(entry => !IsGitMetadataPath(entry.Path))
            .Where(entry => !source.TryGetValue(entry.Path, out var sourceEntry) ||
                            sourceEntry.IsDir != entry.IsDir ||
                            sourceEntry.IsSymlink != entry.IsSymlink)
            .Select(entry => new FileChange(
                Kind: ChangeKind.Delete,
                Flow: flow,
                Path: entry.Path,
                IsDir: entry.IsDir,
                SourceBytes: entry.Size,
                SourceMtime: DateTimeOffset.FromUnixTimeMilliseconds(entry.MtimeMs)))
            .ToList();
    }

    /// <summary>
    /// 复核只比较路径、类型和文件长度；mtime 不参与，因为首包格式可能
    /// 需要还原时间，且时间本身不代表内容。符号链接按 Windows 端既有
    /// “不跟随、不落位”约定从复核集合中排除。
    /// </summary>
    private static void VerifyEntries(
        IReadOnlyDictionary<string, Entry> expected,
        IReadOnlyDictionary<string, Entry> actual,
        string targetLabel)
    {
        var expectedFiles = expected.Values
            .Where(entry => !entry.IsSymlink)
            .ToDictionary(entry => entry.Path, StringComparer.Ordinal);
        var actualFiles = actual.Values
            .Where(entry => !entry.IsSymlink)
            .ToDictionary(entry => entry.Path, StringComparer.Ordinal);

        var missing = expectedFiles.Keys
            .Except(actualFiles.Keys, StringComparer.Ordinal)
            .OrderBy(path => path, StringComparer.Ordinal)
            .Take(5)
            .ToList();
        var extra = actualFiles.Keys
            .Except(expectedFiles.Keys, StringComparer.Ordinal)
            .OrderBy(path => path, StringComparer.Ordinal)
            .Take(5)
            .ToList();
        var mismatched = expectedFiles.Keys
            .Intersect(actualFiles.Keys, StringComparer.Ordinal)
            .Where(path => expectedFiles[path].IsDir != actualFiles[path].IsDir ||
                           expectedFiles[path].Size != actualFiles[path].Size)
            .OrderBy(path => path, StringComparer.Ordinal)
            .Take(5)
            .ToList();

        if (missing.Count == 0 && extra.Count == 0 && mismatched.Count == 0)
        {
            return;
        }

        var detail = new List<string>();
        if (missing.Count > 0)
        {
            detail.Add($"缺少：{string.Join(", ", missing)}");
        }

        if (extra.Count > 0)
        {
            detail.Add($"多出：{string.Join(", ", extra)}");
        }

        if (mismatched.Count > 0)
        {
            detail.Add($"类型或大小不一致：{string.Join(", ", mismatched)}");
        }

        throw new BootstrapException(
            "VERIFY",
            $"{targetLabel}复核失败（期望 {expectedFiles.Count} 项，实际 {actualFiles.Count} 项）：" +
            string.Join("；", detail));
    }

    private static void CreateBaseline(
        Workspace workspace,
        LocalScanResult baseline,
        StateStore? store,
        string note)
    {
        if (!baseline.RootExists)
        {
            throw new BootstrapException("BASELINE", "本地同步目录不存在，无法写入共同基线");
        }

        if (baseline.Skipped.Count > 0 || baseline.Invalid.Count > 0)
        {
            throw new BootstrapException(
                "BASELINE",
                $"本地基线不完整：{baseline.Skipped.Count} 个条目无法读取，" +
                $"{baseline.Invalid.Count} 个路径非法");
        }

        var stateStore = store ?? new StateStore(StateStore.DefaultPath);
        try
        {
            stateStore.CreateSnapshot(
                workspace.Id,
                baseline.Entries.Values.ToList(),
                purpose: "baseline",
                mode: workspace.Options.WorkMode.ToString().ToLowerInvariant(),
                status: "success",
                note: note);
        }
        finally
        {
            if (store is null)
            {
                stateStore.Dispose();
            }
        }
    }

    private async Task<bool> VerifyGitMetadataAsync(
        Workspace workspace,
        bool sourceIsRemote,
        CancellationToken ct)
    {
        var probe = await new GitHistoryBridge(_runner)
            .InspectAsync(workspace, ct)
            .ConfigureAwait(false);

        if (probe.Local.IsRepository != probe.Remote.IsRepository)
        {
            throw new BootstrapException(
                "GIT_VERIFY",
                "首包已完成普通文件落位，但 .git 没有在两端同时建立；" +
                "不会写入共同基线，请检查首包包内容和远端 git 环境");
        }

        if (!probe.Local.IsRepository)
        {
            return false;
        }

        if (!probe.Local.HasHead || !probe.Remote.HasHead ||
            !string.Equals(probe.Local.Head, probe.Remote.Head,
                StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(probe.Local.Branch, probe.Remote.Branch,
                StringComparison.Ordinal))
        {
            var source = sourceIsRemote ? probe.Remote : probe.Local;
            var target = sourceIsRemote ? probe.Local : probe.Remote;
            throw new BootstrapException(
                "GIT_VERIFY",
                $"首包后的 Git 历史未对齐：源端 {source.Branch}@{source.Head}，" +
                $"目标端 {target.Branch}@{target.Head}");
        }

        return true;
    }

    private static bool IsGitMetadataPath(string path) =>
        path.Equals(".git", StringComparison.OrdinalIgnoreCase) ||
        path.StartsWith(".git/", StringComparison.OrdinalIgnoreCase);

    // ================================================================
    //  原子落位与还原（契约静态方法，测试直接覆盖）
    // ================================================================

    /// <summary>
    /// 把临时目录内容上移到目标目录，随后删除临时目录。
    /// 已存在的同名文件被覆盖（重做首包场景）。目录递归合并。
    /// </summary>
    public static void MoveContentsUp(string source, string target)
    {
        Directory.CreateDirectory(target);

        foreach (var entry in Directory.EnumerateFileSystemEntries(source))
        {
            var name = Path.GetFileName(entry);
            var dest = Path.Combine(target, name);

            if (Directory.Exists(entry))
            {
                // 首包重做时可能发生文件↔目录类型互换；先移除目标端
                // 冲突类型，避免 Directory.Move/File.Move 直接失败。
                if (File.Exists(dest))
                {
                    ClearReadOnly(dest);
                    File.Delete(dest);
                }

                if (Directory.Exists(dest))
                {
                    MoveContentsUp(entry, dest);   // 递归合并
                }
                else
                {
                    ClearReadOnly(entry);
                    Directory.Move(entry, dest);
                }
            }
            else
            {
                if (Directory.Exists(dest))
                {
                    DeleteDirectory(dest);
                }

                if (File.Exists(dest))
                {
                    ClearReadOnly(dest);
                    File.Delete(dest);
                }

                File.Move(entry, dest);
            }
        }

        ClearReadOnly(source);
        Directory.Delete(source, false);
    }

    private static void ClearReadOnly(string path)
    {
        var attributes = File.GetAttributes(path);
        if ((attributes & FileAttributes.ReadOnly) != 0)
        {
            File.SetAttributes(path, attributes & ~FileAttributes.ReadOnly);
        }
    }

    private static void DeleteDirectory(string path)
    {
        ClearReadOnly(path);
        // 不跟随 junction/符号链接进入用户目录之外的目标。
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) == 0)
        {
            foreach (var entry in Directory.EnumerateFileSystemEntries(path))
            {
                if (Directory.Exists(entry)) { DeleteDirectory(entry); }
                else { ClearReadOnly(entry); File.Delete(entry); }
            }
        }

        Directory.Delete(path, false);
    }

    /// <summary>
    /// 按 manifest 还原 mtime 与 Unix 权限。
    /// 顺序要求：文件先、目录后 —— 写文件会更新父目录 mtime，目录必须最后设。
    /// 文件不存在：静默跳过（解压过滤差异属正常，不算告警）。
    /// 符号链接：mtime 语义特殊，不还原。
    /// 返回成功还原的条目数。
    /// </summary>
    public static int RestoreAttributes(
        string root, Manifest manifest, List<string> warnings)
    {
        var restored = 0;

        // 文件在前，目录在后
        foreach (var entry in manifest.Entries
                     .OrderBy(e => e.IsDir)          // false < true
                     .ThenBy(e => e.Path, StringComparer.Ordinal))
        {
            var full = Path.Combine(root, entry.Path.Replace('/', Path.DirectorySeparatorChar));

            try
            {
                if (entry.IsSymlink)
                {
                    continue;
                }

                if (entry.IsDir)
                {
                    if (Directory.Exists(full))
                    {
                        Directory.SetLastWriteTimeUtc(full,
                            DateTimeOffset.FromUnixTimeMilliseconds(entry.MtimeMs).UtcDateTime);
                        restored++;
                    }

                    continue;
                }

                if (File.Exists(full))
                {
                    File.SetLastWriteTimeUtc(full,
                        DateTimeOffset.FromUnixTimeMilliseconds(entry.MtimeMs).UtcDateTime);

                    if (entry.Mode is not null && !OperatingSystem.IsWindows())
                    {
                        File.SetUnixFileMode(full, (UnixFileMode)entry.Mode.Value);
                    }

                    restored++;
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                warnings.Add($"还原失败 {entry.Path}: {ex.Message}");
            }
        }

        return restored;
    }

    // ================================================================
    //  辅助
    // ================================================================

    private static async Task<Manifest> BuildManifestAsync(
        Workspace ws, string ssh, CancellationToken ct)
    {
        var scan = await new RemoteScanner().ScanAsync(
            ws.SshHost,
            ws.RemotePath,
            ws.ExcludeRules,
            ssh,
            ct,
            includeGitMetadata: false).ConfigureAwait(false);

        return Manifest.From(
            scan.Entries.Values, ws.RemotePath, "zip", "remote-scan",
            timestampsReliable: false);
    }

    private static string BuildTarExcludes(Workspace ws) =>
        string.Join(' ', Workspace.BuildEffectiveExcludeRules(ws.ExcludeRules)
            .Select(r => $"--exclude={RemoteScanner.ShellQuote(r)}"));

    /// <summary>构造 zip 的排除参数，保持首包与清单扫描使用同一套规则。</summary>
    private static string BuildZipExcludeArguments(Workspace ws)
    {
        var patterns = BuildArchiveExcludePatterns(ws);
        return patterns.Count == 0
            ? string.Empty
            : $"-x {string.Join(' ', patterns.Select(RemoteScanner.ShellQuote))}";
    }

    /// <summary>构造 7z 的递归排除参数，保持首包与清单扫描使用同一套规则。</summary>
    private static string BuildSevenZipExcludeArguments(Workspace ws) =>
        string.Join(' ', BuildArchiveExcludePatterns(ws)
            .Select(pattern => $"-xr!{RemoteScanner.ShellQuote(pattern)}"));

    private static List<string> BuildArchiveExcludePatterns(Workspace ws) =>
        Workspace.BuildEffectiveExcludeRules(ws.ExcludeRules)
            .SelectMany(rule => new[] { rule, $"{rule}/*", $"*/{rule}", $"*/{rule}/*" })
            .Distinct(StringComparer.Ordinal)
            .ToList();

    private static string QuoteWin(string path) => "\"" + path + "\"";

    private static string? FindSevenZip() => new[]
    {
        @"C:\Program Files\7-Zip\7z.exe",
        @"C:\Program Files (x86)\7-Zip\7z.exe",
    }.FirstOrDefault(File.Exists);

    private static async Task<bool> TryRemoteCleanupAsync(
        string ssh, string host, string remotePath, CancellationToken ct)
    {
        try
        {
            var result = await new ProcessRunner().RunAsync(
                ssh, ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, $"rm -f {RemoteScanner.ShellQuote(remotePath)}"],
                TimeSpan.FromSeconds(30), ct: ct).ConfigureAwait(false);
            return result.Success;
        }
        catch
        {
            return false;
        }
    }

    private static void SafeDelete(string path)
    {
        try
        {
            if (Directory.Exists(path))
            {
                DeleteDirectory(path);
            }
        }
        catch
        {
            // 尽力清理
        }
    }

    private static async Task<long> PumpUploadAsync(Stream source, Stream destination, CancellationToken ct)
    {
        var buffer = new byte[81920];
        long bytes = 0;
        int count;
        while ((count = await source.ReadAsync(buffer, ct).ConfigureAwait(false)) != 0)
        {
            await destination.WriteAsync(buffer.AsMemory(0,count), ct).ConfigureAwait(false);
            bytes += count;
        }
        return bytes;
    }

    private static void Report(
        IProgress<BootstrapProgress>? progress, BootstrapPhase phase, string message,
        long completedBytes = 0, long totalBytes = 0,
        int completedItems = 0, int totalItems = 0) =>
        progress?.Report(new BootstrapProgress(
            phase, message, completedBytes, totalBytes, completedItems, totalItems));
}
