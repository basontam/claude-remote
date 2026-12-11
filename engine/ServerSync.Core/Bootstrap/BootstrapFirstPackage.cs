using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using ServerSync.Core.Models;
using ServerSync.Core.Platform;
using ServerSync.Core.Scanning;

namespace ServerSync.Core.Bootstrap;

public sealed record BootstrapPublication(long TransferredBytes, long? ArchiveBytes = null, long ReusedBytes = 0);

public sealed partial class BootstrapService
{
    // 日志与压缩包放在统一客户端状态目录。同一目录对沿用调用方的数据库锁，上传不会写入源项目。
    private sealed class FirstPackageCache(Workspace ws, bool upload, string database)
    {
        public sealed record Journal(string Id, string Source, DateTimeOffset Created, bool InTmp,
            long Size = 0, string Hash = "", string Stage = "", string StageIdentity = "", bool Retired = false);

        public string Folder { get; } = Path.Combine(Path.GetFullPath(database) + ".bootstrap", $"{ws.Id:N}-{(upload ? "upload" : "download")}");
        public string RetryStored => Path.Combine(Folder, "retry-stored");
        public void PreferStoredOnRetry()
        {
            CheckPaths();
            Directory.CreateDirectory(Folder);
            using var marker = File.Open(RetryStored, FileMode.OpenOrCreate, FileAccess.Write);
        }

        public string Archive => Path.Combine(Folder, "archive.tar.gz");
        public string ManifestList => Path.Combine(Folder, "entries.nul");
        private string State => Path.Combine(Folder, "archive.json");

        public Journal? Load()
        {
            CheckPaths();
            if (!File.Exists(State)) return null;
            var value = JsonSerializer.Deserialize<Journal>(File.ReadAllText(State));
            if (value == null || !ValidId(value.Id) || value.Size < 0 ||
                (value.Size > 0 && !ValidHash(value.Hash)) ||
                (value.Stage.Length > 0 && (!value.Stage.StartsWith(".serversync-tmp-", StringComparison.Ordinal) ||
                    !ValidId(value.Stage[".serversync-tmp-".Length..]))))
                throw new IOException("无法验证首包恢复记录：" + State);
            return value;
        }

        public void Save(Journal state)
        {
            CheckPaths();
            Directory.CreateDirectory(Folder);
            using (var file = new FileStream(State + ".new", FileMode.Create, FileAccess.Write, FileShare.None))
            {
                JsonSerializer.Serialize(file, state);
                file.Flush(flushToDisk: true);
            }
            File.Move(State + ".new", State, overwrite: true);
        }

        public void Clear()
        {
            CheckPaths();
            File.Delete(RetryStored);
            File.Delete(Archive);
            File.Delete(ManifestList);
            File.Delete(State + ".new");
            File.Delete(State);
            if (Directory.Exists(Folder) && !Directory.EnumerateFileSystemEntries(Folder).Any())
                Directory.Delete(Folder);
        }

        private void CheckPaths()
        {
            foreach (var path in new[] { Path.GetDirectoryName(Folder)!, Folder, State, State + ".new", Archive, ManifestList, RetryStored })
            {
                try
                {
                    if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                        throw new IOException("首包缓存路径含重解析点：" + path);
                }
                catch (FileNotFoundException) { }
                catch (DirectoryNotFoundException) { }
            }
        }
    }

    private static bool ValidId(string id) => id.Length == 32 && id.All(c => char.IsAsciiDigit(c) || c is >= 'a' and <= 'f');
    private static bool ValidHash(string hash) => hash.Length == 64 && hash.All(Uri.IsHexDigit);
    private static string Number(long value) => value.ToString(CultureInfo.InvariantCulture);
    private static long FileBytes(string path) => File.Exists(path) ? new FileInfo(path).Length : 0;

    private static string SourceFingerprint(IEnumerable<Entry> entries) =>
        Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(
            entries.OrderBy(entry => entry.Path, StringComparer.Ordinal)
                .Select(e => new { e.Path, e.IsDir, e.Size, Mtime = e.IsDir ? 0 : e.MtimeMs, e.UnixMode, e.Hash }))));

    private static TimeSpan FirstPackageBudget(long bytes, int items) => TimeSpan.FromMinutes(
        Math.Clamp(30 + Math.Max(0, bytes) / (64.0 * 1024 * 1024) + Math.Max(0, items) / 1000.0, 30, 1440));

    private static long FirstPackageSpace(long bytes, int items) => checked(bytes + (long)items * 8192 + 256L * 1024 * 1024);

    private static void RequireSpace(long available, long required, string side)
    {
        if (available < required)
            throw new BootstrapException("DISK_SPACE",
                $"{side}空间不足：可用 {available / 1073741824.0:N2} GiB，预计还需 {required / 1073741824.0:N2} GiB");
    }

    private static string LocalVolume(string path) => Path.GetPathRoot(Path.GetFullPath(path))!;

    private static async Task<string> ArchiveHashAsync(string path, long? prefix, CancellationToken ct)
    {
        using var digest = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        await using var file = File.OpenRead(path);
        long remaining = prefix ?? file.Length;
        var buffer = new byte[1024 * 1024];
        while (remaining > 0)
        {
            var count = await file.ReadAsync(buffer.AsMemory(0, (int)Math.Min(remaining, buffer.Length)), ct).ConfigureAwait(false);
            if (count == 0) throw new IOException("首包缓存大小在校验期间改变");
            digest.AppendData(buffer, 0, count);
            remaining -= count;
        }
        return Convert.ToHexString(digest.GetHashAndReset());
    }

    internal static string StageCommand(Workspace ws, string stage, string operation, string identity) =>
        PythonCommand(RemoteStage, ws.RemotePath, stage, operation, identity,
            JsonSerializer.Serialize(Workspace.BuildEffectiveExcludeRules(ws.ExcludeRules)));

    private static string PythonCommand(string script, params string[] arguments) =>
        "python3 -I -c " + RemoteScanner.ShellQuote(script) + " " + string.Join(" ", arguments.Select(RemoteScanner.ShellQuote));

    private static string ArchiveCommand(Workspace ws, FirstPackageCache.Journal journal, string operation, params string[] args) =>
        PythonCommand(RemoteFirstPackage, [journal.InTmp ? "/tmp" : ws.RemotePath, journal.Id, operation, ws.RemotePath, .. args]);

    private async Task<string> FirstPackageRemoteAsync(string ssh, Workspace ws, string command, TimeSpan timeout,
        CancellationToken ct, Action<string>? onOutput = null)
    {
        var result = await _runner.RunAsync(ssh, BootstrapTransfer.SshStartInfo(ssh, ws.SshHost, command).ArgumentList.ToArray(),
            timeout, onOutputLine: onOutput, ct: ct).ConfigureAwait(false);
        if (!result.Success)
        {
            var detail = result.Combined.Split('\n', StringSplitOptions.RemoveEmptyEntries).LastOrDefault()?.Trim();
            throw new IOException($"远端首包操作失败（exit={result.ExitCode}）：{detail}");
        }
        return result.StdOut.Trim();
    }

    /// <summary>目录对的执行锁内处理有归属记录的残留。全量复扫并写基线后才放弃可复用归档。</summary>
    public async Task RecoverFirstPackageAsync(Workspace ws, bool upload, string database, bool discardArchive,
        Func<string,string> guardRemote, List<string> warnings, CancellationToken ct)
    {
        var cache = new FirstPackageCache(ws, upload, database);
        var state = cache.Load();
        if (state == null) return;
        var ssh = ToolLocator.FindSsh() ?? throw new IOException("未找到 SSH");
        if (discardArchive && !state.Retired)
        {
            state = state with { Retired = true };
            cache.Save(state);
        }
        if (state.Stage.Length > 0)
        {
            try
            {
                await FirstPackageRemoteAsync(ssh, ws, guardRemote(StageCommand(ws, state.Stage, "clean", state.StageIdentity)),
                    TimeSpan.FromSeconds(30), ct).ConfigureAwait(false);
                state = state with { Stage = "", StageIdentity = "" };
                cache.Save(state);
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                warnings.Add($"远端首包暂存目录清理未完成，已保留恢复记录：{ws.RemotePath}/{state.Stage}（{ex.Message}）");
            }
        }
        if (state.Source=="rsync-stage")
        {
            if(state.Stage.Length==0)cache.Clear();
            return;
        }
        if (!state.Retired) return;
        try
        {
            await FirstPackageRemoteAsync(ssh, ws, guardRemote(ArchiveCommand(ws, state, "clean")),
                TimeSpan.FromSeconds(30), ct).ConfigureAwait(false);
            if (state.Stage.Length == 0) cache.Clear();
            else File.Delete(cache.Archive);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            warnings.Add($"首包归档清理未完成，已保留恢复记录：{(state.InTmp ? "/tmp" : ws.RemotePath)}/.serversync-tmp-{state.Id}（{ex.Message}）");
        }
    }

    private async Task<(FirstPackageCache.Journal State, BootstrapPublication Transfer)> StoreFirstPackageAsync(
        Workspace ws, bool upload, string database, string ssh, string tar, IReadOnlyDictionary<string, Entry> source,
        IProgress<BootstrapProgress> progress, Func<string,string> guardRemote, List<string> warnings, CancellationToken ct)
    {
        var cache = new FirstPackageCache(ws, upload, database);
        var fingerprint = SourceFingerprint(source.Values);
        var bytes = source.Values.Sum(e => e.Size);
        var needed = FirstPackageSpace(bytes, source.Count);
        var budget = FirstPackageBudget(bytes, source.Count);
        var localArchiveVolume = LocalVolume(cache.Folder);
        var localTargetVolume = LocalVolume(ws.LocalPath);
        var sameVolume = string.Equals(localArchiveVolume, localTargetVolume, StringComparison.OrdinalIgnoreCase);
        var state = cache.Load();
        if (state is { Stage.Length: > 0 })
            throw new IOException("需先恢复当前目录对的远端首包暂存目录");
        if (state != null && (state.Retired || state.Source != fingerprint || state.Size == 0 ||
                              DateTimeOffset.UtcNow - state.Created > TimeSpan.FromDays(7)))
        {
            Report(progress, BootstrapPhase.Probing, "来源变化、打包未完成或缓存已过期，清理旧包…");
            await RecoverFirstPackageAsync(ws, upload, database, true, guardRemote, warnings, ct).ConfigureAwait(false);
            if (cache.Load() != null) throw new IOException("首包旧归档尚未清理，请恢复 SSH 后重试");
            state = null;
        }

        async Task<string> Remote(FirstPackageCache.Journal journal, string op, string[] args, TimeSpan? timeout = null) =>
            await FirstPackageRemoteAsync(ssh, ws, guardRemote(ArchiveCommand(ws, journal, op, args)), timeout ?? budget, ct).ConfigureAwait(false);

        async Task<long> RemoteFree(FirstPackageCache.Journal journal) =>
            long.Parse(await Remote(journal, "space", [], TimeSpan.FromSeconds(30)).ConfigureAwait(false), CultureInfo.InvariantCulture);

        if (state != null && !upload && FileBytes(cache.Archive) != state.Size)
        {
            // 远端包被清理后，同次执行就能重打包。网络错误交给恢复路径，保留前缀。
            var remoteBytes = long.Parse(await Remote(state, "size", [], TimeSpan.FromSeconds(30)).ConfigureAwait(false), CultureInfo.InvariantCulture);
            if (remoteBytes != state.Size)
            {
                await RecoverFirstPackageAsync(ws, false, database, true, guardRemote, warnings, ct).ConfigureAwait(false);
                if (cache.Load() != null) throw new IOException("首包旧归档尚未清理");
                state = null;
            }
        }

        if (!upload)
            RequireSpace(new DriveInfo(localTargetVolume).AvailableFreeSpace, needed, "本地解压目标磁盘");

        if (state == null)
        {
            state = new(Guid.NewGuid().ToString("N"), fingerprint, DateTimeOffset.UtcNow, InTmp: !upload);
            if (!upload && await RemoteFree(state).ConfigureAwait(false) < needed)
            {
                state = state with { InTmp = false };
                RequireSpace(await RemoteFree(state).ConfigureAwait(false), needed, "远端项目磁盘");
                Report(progress, BootstrapPhase.Packing, "远端 /tmp 空间不足或不可写，使用项目所在磁盘的独立暂存包…");
            }
            var localNeeded = upload ? needed : checked(needed + (sameVolume ? needed : 0));
            RequireSpace(new DriveInfo(localArchiveVolume).AvailableFreeSpace, localNeeded, "本地首包缓存磁盘");
            if (upload) RequireSpace(await RemoteFree(state).ConfigureAwait(false), checked(2 * needed), "远端目标磁盘");
            cache.Save(state);
            Report(progress, BootstrapPhase.Packing, $"正在生成完整首包，阶段预算 {budget.TotalMinutes:N0} 分钟…");
            if (upload)
            {
                // 仅按已校验的非符号链接清单打包，彻底避免符号链接落入首包归档或引发跨平台解压失败。
                var entriesList = source.Keys.OrderBy(p => p, StringComparer.Ordinal).Select(p => "./" + p).ToArray();
                await using (var listFile = new FileStream(cache.ManifestList, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    var items = entriesList.Length > 0 ? entriesList : ["."];
                    foreach (var entryPath in items)
                    {
                        var encoded = System.Text.Encoding.UTF8.GetBytes(entryPath);
                        await listFile.WriteAsync(encoded, ct).ConfigureAwait(false);
                        listFile.WriteByte(0);
                    }
                    await listFile.FlushAsync(ct).ConfigureAwait(false);
                }
                try
                {
                    var pack = await RunFirstPackageStageAsync(_runner.RunAsync(tar,
                        ["-czf", cache.Archive, "-C", ws.LocalPath, "--no-recursion", "--null", "-T", cache.ManifestList],
                        budget, ct: ct), BootstrapPhase.Packing, "本机打包", progress, ct, () => FileBytes(cache.Archive)).ConfigureAwait(false);
                    if (!pack.Success) throw new IOException("本地首包打包失败：" + pack.Combined);
                }
                finally
                {
                    try { File.Delete(cache.ManifestList); } catch { }
                }
                state = state with { Size = FileBytes(cache.Archive), Hash = await ArchiveHashAsync(cache.Archive, null, ct).ConfigureAwait(false) };
            }
            else
            {
                var output = await RunFirstPackageStageAsync(FirstPackageRemoteAsync(ssh, ws, guardRemote(ArchiveCommand(ws, state, "pack",
                    Number((long)budget.TotalSeconds), JsonSerializer.Serialize(Workspace.BuildEffectiveExcludeRules(ws.ExcludeRules)))),
                    budget, ct, line =>
                    {
                        if (line.StartsWith("tar:", StringComparison.Ordinal))
                            Report(progress, BootstrapPhase.Packing, "远端正在压缩文件…");
                    }), BootstrapPhase.Packing, "远端打包与归档校验", progress, ct).ConfigureAwait(false);
                var metadata = output.Split(' ');
                if (metadata.Length != 2 || !long.TryParse(metadata[0], out var size) || !ValidHash(metadata[1]))
                    throw new IOException("远端未返回有效的首包大小和 SHA-256");
                state = state with { Size = size, Hash = metadata[1] };
            }
            if (state.Size <= 0) throw new IOException("首包归档为空");
            cache.Save(state);
        }

        var archive = state;
        if (upload)
        {
            if (FileBytes(cache.Archive) != archive.Size ||
                !string.Equals(await ArchiveHashAsync(cache.Archive, null, ct).ConfigureAwait(false), archive.Hash, StringComparison.OrdinalIgnoreCase))
            {
                cache.Save(archive with { Retired = true });
                throw new IOException("本地首包归档已变化，下次执行将重新打包");
            }
        }
        if (upload)
            RequireSpace(await RemoteFree(archive).ConfigureAwait(false), needed, "远端解压目标磁盘");

        long sent = 0, reused = 0;
        bool scpInterrupted = false;
        for (int attempt = 1; ; attempt++)
        {
            ct.ThrowIfCancellationRequested();
            var offset = upload
                ? long.Parse(await Remote(archive, "size", [], TimeSpan.FromSeconds(30)).ConfigureAwait(false), CultureInfo.InvariantCulture)
                : FileBytes(cache.Archive);

            if (offset > 0)
            {
                Report(progress, BootstrapPhase.Transferring, $"正在校验归档的 {offset / 1048576.0:N1} MiB 已有数据…", offset, archive.Size);
                var match = false;
                if (offset <= archive.Size)
                {
                    var remotePrefix = offset == archive.Size && !upload ? archive.Hash :
                        await Remote(archive, "hash", [Number(offset), Number((long)budget.TotalSeconds)]).ConfigureAwait(false);
                    var localPrefix = offset == archive.Size && upload ? archive.Hash :
                        await ArchiveHashAsync(cache.Archive, offset, ct).ConfigureAwait(false);
                    match = string.Equals(remotePrefix, localPrefix, StringComparison.OrdinalIgnoreCase);
                }
                if (!match)
                {
                    if (upload) await Remote(archive, "reset", [Number(offset)], TimeSpan.FromSeconds(30)).ConfigureAwait(false);
                    else File.Delete(cache.Archive);
                    offset = 0;
                    Report(progress, BootstrapPhase.Transferring, "归档前缀校验失败，从零传输当前归档…", 0, archive.Size);
                }
            }

            reused = attempt == 1 ? offset : Math.Min(reused, offset);
            if (scpInterrupted)
            {
                sent += offset;
                scpInterrupted = false;
            }
            if (offset == archive.Size)
            {
                Report(progress, BootstrapPhase.Transferring, "完整包 SHA-256 一致，复用归档，跳过传输…", offset, archive.Size);
                break;
            }

            var remaining = archive.Size - offset;
            if (upload)
                RequireSpace(await RemoteFree(archive).ConfigureAwait(false), checked(needed + remaining), "远端上传及解压磁盘");
            else
            {
                var localNeeded = checked(remaining + (sameVolume ? needed : 0));
                RequireSpace(new DriveInfo(localArchiveVolume).AvailableFreeSpace, localNeeded, "本地下载磁盘");
            }
            Report(progress, BootstrapPhase.Transferring, $"第 {attempt}/3 次传输，从 {offset / 1048576.0:N1} MiB 开始…", offset, archive.Size);
            try
            {
                var command = guardRemote(ArchiveCommand(ws, archive, upload ? "append" : "read", Number(offset), Number(archive.Size), Number((long)budget.TotalSeconds)));
                var info = BootstrapTransfer.SshStartInfo(ssh, ws.SshHost, command);
                if (upload)
                {
                    await using var file = File.OpenRead(cache.Archive);
                    file.Position = offset;
                    await BootstrapTransfer.UploadAsync(info, file, remaining, progress, ct, offset, count => sent += count).ConfigureAwait(false);
                }
                else
                {
                    var useScp = offset == 0 && attempt == 1 && ws.Options.UseScpDownload && ToolLocator.FindScp() != null;
                    if (useScp)
                    {
                        // 原生 SCP 的 SFTP 子系统只读私有包。启动前持项目锁核对大小，
                        // 运行期间沿用锁的取消令牌，之后统一做完整 SHA-256 和带锁诊断。
                        var remoteSize = await Remote(archive, "size", [], TimeSpan.FromSeconds(30)).ConfigureAwait(false);
                        if (remoteSize != Number(archive.Size)) throw new IOException("待下载首包的远端归档大小已变化");
                        var remotePath = (archive.InTmp ? "/tmp" : ws.RemotePath) + $"/.serversync-tmp-{archive.Id}/archive.tar.gz";
                        try
                        {
                            sent += await DownloadArchiveAsync(ssh, ws.SshHost, remotePath, cache.Archive,
                                archive.Size, true, progress, ct, useSftp: true).ConfigureAwait(false);
                        }
                        catch (BootstrapException ex) when (FileBytes(cache.Archive) == 0 && IsScpUnavailable(ex))
                        {
                            Report(progress, BootstrapPhase.Transferring, "SCP 不可用，改用带项目锁的 SSH 下载…", 0, archive.Size);
                            useScp = false;
                        }
                        catch (BootstrapException)
                        {
                            scpInterrupted = true;
                            throw;
                        }
                    }
                    if (!useScp)
                    {
                        await using var file = new FileStream(cache.Archive, FileMode.Append, FileAccess.Write, FileShare.Read);
                        await BootstrapTransfer.DownloadAsync(info, file, remaining, progress, ct, offset, count => sent += count).ConfigureAwait(false);
                    }
                }
                var digest = upload ? await Remote(archive, "hash", [Number(archive.Size), Number((long)budget.TotalSeconds)]).ConfigureAwait(false)
                    : await ArchiveHashAsync(cache.Archive, null, ct).ConfigureAwait(false);
                if (!string.Equals(digest, archive.Hash, StringComparison.OrdinalIgnoreCase))
                {
                    cache.Save(archive with { Retired = true });
                    throw new IOException("归档 SHA-256 不一致，下次执行将清理旧包后重建");
                }
                break;
            }
            catch (BootstrapException ex) when (attempt < 3 && IsRetryableTransfer(ex))
            {
                Report(progress, BootstrapPhase.Transferring, $"连接中断，验证已写入字节后重试：{ex.Message}", offset, archive.Size);
                await Task.Delay(TimeSpan.FromSeconds(attempt * 2), ct).ConfigureAwait(false);
            }
        }
        // 最后一次重试也可能校验后归零，回执只计入原本可保留的字节。
        return (archive, new(sent, archive.Size, reused));
    }

    private static bool IsRetryableTransfer(BootstrapException error) =>
        error.Code is "TRANSFER_TIMEOUT" or "DOWNLOAD_SIZE" ||
        (error.Code is "DOWNLOAD" or "UPLOAD" or "SCP_DOWNLOAD" &&
            new[] { "Connection reset", "Connection closed", "Broken pipe", "timed out", "lost connection" }
                .Any(s => error.Message.Contains(s, StringComparison.OrdinalIgnoreCase)));

    private static bool IsScpUnavailable(BootstrapException error) =>
        error.Code == "SCP_UNAVAILABLE" || (error.Code == "SCP_DOWNLOAD" &&
            new[] { "subsystem request failed", "unknown option -- s", "illegal option -- s" }
                .Any(s => error.Message.Contains(s, StringComparison.OrdinalIgnoreCase)));

    private static async Task<T> RunFirstPackageStageAsync<T>(Task<T> task, BootstrapPhase phase, string label,
        IProgress<BootstrapProgress> progress, CancellationToken ct, Func<long>? measured = null)
    {
        var start = System.Diagnostics.Stopwatch.StartNew();
        while (!task.IsCompleted)
        {
            using var pulse = CancellationTokenSource.CreateLinkedTokenSource(ct);
            if (await Task.WhenAny(task, Task.Delay(TimeSpan.FromSeconds(4), pulse.Token)).ConfigureAwait(false) == task)
            {
                pulse.Cancel();
                break;
            }
            if (ct.IsCancellationRequested) break;
            var current = measured?.Invoke() ?? 0;
            Report(progress, phase, $"{label}中，已用 {start.Elapsed.TotalSeconds:N0} 秒" +
                (current > 0 ? $"，已生成 {current / 1048576.0:N1} MiB…" : "…"));
        }
        return await task.ConfigureAwait(false);
    }
}

