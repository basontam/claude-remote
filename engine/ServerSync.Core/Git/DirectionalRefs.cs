using ServerSync.Core.Models;
using ServerSync.Core.Platform;
using static ServerSync.Core.Scanning.RemoteScanner;

namespace ServerSync.Core.Git;

public sealed partial class GitHistoryBridge
{
    const string Heads = "refs/heads/";

    Task<ProcessResult> GitAt(Workspace ws, bool remote, IReadOnlyList<string> args,
        CancellationToken ct, string? input = null, Func<string,string>? guard = null)
    {
        if (!remote)
            return _runner.RunAsync(RequireGit(),
                ["--no-optional-locks", "--no-replace-objects", "-C", ws.LocalPath, .. args],
                TimeSpan.FromMinutes(10), ct: ct, standardInput: input);
        var command = "git --no-optional-locks --no-replace-objects -C " + RemotePathExpression(ws.RemotePath) +
            " " + string.Join(" ", args.Select(ShellQuote));
        return _runner.RunAsync(ToolLocator.FindSsh() ?? "ssh", BuildSshArguments(ws, guard?.Invoke(command) ?? command),
            TimeSpan.FromMinutes(12), ct: ct, standardInput: input);
    }

    public async Task<SortedDictionary<string,string>> ReadRefs(Workspace ws, bool remote, CancellationToken ct = default)
    {
        var r = await GitAt(ws, remote, ["for-each-ref", "--format=%(objectname)%09%(symref)%09%(refname)"], ct);
        Ensure(r, "读取 Git 引用失败");
        var refs = new SortedDictionary<string,string>(StringComparer.Ordinal);
        foreach (var line in r.StdOut.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var fields = line.TrimEnd('\r').Split('\t');
            if (fields.Length != 3) throw new IOException("无法解析 Git 引用");
            var name = fields[2];
            if (name.StartsWith("refs/serversync/", StringComparison.Ordinal) ||
                name.StartsWith(RemoteTrackingPrefix, StringComparison.Ordinal) ||
                name.StartsWith(LocalTrackingPrefix, StringComparison.Ordinal))
                continue;
            // 同一个对象可由直接引用或符号引用指向，核验时也比较符号引用指向的名称。
            refs.Add(name, fields[1].Length == 0 ? fields[0] : $"ref: {fields[1]}");
        }
        return refs;
    }

    public static bool HeadsMatch(GitRepositoryState a, GitRepositoryState b) =>
        a.IsRepository == b.IsRepository && a.HasHead == b.HasHead && a.IsDetached == b.IsDetached &&
        a.Head == b.Head && a.Branch == b.Branch;

    public static string? DirectionalBlock(bool upload, GitRepositoryState source, GitRepositoryState target,
        IReadOnlyDictionary<string,string> sourceRefs, IReadOnlyDictionary<string,string> targetRefs)
    {
        var targetOnly = targetRefs.Keys.Except(sourceRefs.Keys, StringComparer.Ordinal).ToArray();
        if (targetOnly.Length != 0)
        {
            var sourceOnly = sourceRefs.Keys.Except(targetRefs.Keys, StringComparer.Ordinal).ToArray();
            if (sourceOnly.Length != 0)
            {
                var localOnly = upload ? sourceOnly : targetOnly;
                var remoteOnly = upload ? targetOnly : sourceOnly;
                return $"Git 本地独有引用已保留（{RefNames(localOnly)}）。远端独有引用已保留（{RefNames(remoteOnly)}）。" +
                    "请先把列出的远端引用按原名取到本地，再显式预览上传已补齐的引用。";
            }
            return $"Git {(upload ? "远端" : "本地")}独有引用已保留（{RefNames(targetOnly)}）。" +
                (upload ? "请先把列出的远端引用按原名取到本地，再重新预览上传。" :
                "下载始终只读远端。请显式预览上传以交接这些引用。");
        }
        if (source.IsRepository != target.IsRepository)
            return "两端 Git 仓库状态不同。请先通过首包或手动补齐 Git 仓库，再执行增量同步。";
        if (source.HasHead != target.HasHead || !HeadsMatch(source, target) &&
            (!source.HasHead || source.IsDetached || target.IsDetached))
            return "Git HEAD 或活动分支无法安全交接。请先确认两端提交并切到要同步的命名分支。";
        if (!upload && sourceRefs.Keys.GroupBy(name => name, StringComparer.OrdinalIgnoreCase).Any(group => group.Count() > 1))
            return "Git 来源引用在 Windows 上有大小写冲突，请先手动处理名称。";
        foreach (var (name, oid) in sourceRefs)
        {
            var old = targetRefs.GetValueOrDefault(name);
            if (old == oid) continue;
            if (oid.StartsWith("ref: ", StringComparison.Ordinal) || old?.StartsWith("ref: ", StringComparison.Ordinal) == true)
                return $"Git 符号引用 {name} 不一致。请先手动核对并调整两端的指向。";
            if (old != null && !name.StartsWith(Heads, StringComparison.Ordinal))
                return $"Git 引用 {name} 在两端指向不同对象，原引用已保留。请先保留两边对象并手动处理同名引用，再重新预览。";
        }
        return null;
    }

    public static string RefNames(IEnumerable<string> names)
    {
        var list = names.ToArray();
        return string.Join("、", list.Take(6)) + (list.Length > 6 ? $" 等 {list.Length} 项" : "");
    }

    public async Task ReconcileAsync(Workspace ws, bool upload, GitRepositoryState source, GitRepositoryState target,
        IReadOnlyDictionary<string,string> sourceRefs, IReadOnlyDictionary<string,string> targetRefs, CancellationToken ct, Func<string,string> guard)
    {
        if (DirectionalBlock(upload, source, target, sourceRefs, targetRefs) is { } blocked)
            throw new IOException(blocked);
        var differences = sourceRefs.Except(targetRefs).ToArray();
        if (HeadsMatch(source, target) && differences.Length == 0) return;

        // 能快进时，来源对象库必须能够证明目标提交是来源提交的祖先。
        // 分叉、回退和无法证明的浅历史在传输前停止，目标对象库也保持原样。
        foreach (var (name, oid) in differences)
        {
            if (!targetRefs.TryGetValue(name, out var old)) continue;
            var ancestor = await GitAt(ws, !upload, ["merge-base", "--is-ancestor", old, oid], ct);
            if (ancestor.ExitCode is 1 or 128)
                throw new IOException($"Git 引用 {name} 的目标端提交未包含在可验证的来源历史中（{old[..12]} → {oid[..12]}）。" +
                    "双方历史已保留。请在来源端合并目标端的提交，或选择可快进的相反方向，再重新预览。");
            Ensure(ancestor, "检查 Git 提交关系失败");
        }

        var activeRef = Heads + target.Branch;
        var nextRef = Heads + source.Branch;
        var switchBranch = source.Branch != target.Branch;
        var advanceHead = !switchBranch && source.Head != target.Head;
        if (switchBranch && target.IsDirty)
            throw new IOException("目标端工作树有未提交改动。请保留这些改动并手动切换活动分支，再重新预览。");

        var token = Guid.NewGuid().ToString("N");
        var localBundle = Path.Combine(Path.GetTempPath(), $"serversync-{token}.bundle");
        var remoteBundle = $"/tmp/serversync-{token}.bundle";
        bool remoteBundleUsed = false;
        try
        {
            if (differences.Length > 0)
            {
                if (upload)
                    Ensure(await GitAt(ws, false, ["bundle", "create", localBundle, "--all"], ct), "导出本地 Git 对象失败");
                else
                {
                    remoteBundleUsed = true;
                    await DownloadRemoteBundleAsync(ws, remoteBundle, localBundle, ct);
                }

                var list = await GitAt(ws, false, ["bundle", "list-heads", localBundle], ct);
                Ensure(list, "读取 Git bundle 失败");
                var bundleRefs = list.StdOut.Split('\n', StringSplitOptions.TrimEntries).ToHashSet(StringComparer.Ordinal);
                if (differences.Any(pair => !bundleRefs.Contains(pair.Value + " " + pair.Key)))
                    throw new IOException("来源 Git 引用在导出时发生变化，请重新预览");
                if (upload)
                {
                    remoteBundleUsed = true;
                    var copy = await _runner.RunAsync(ToolLocator.FindScp() ?? "scp",
                        BuildScpArguments(ws, localBundle, remoteBundle, download: false), TimeSpan.FromMinutes(10), ct: ct);
                    Ensure(copy, "上传 Git 对象失败");
                }
            }

            var worktrees = await GitAt(ws, upload, ["worktree", "list", "--porcelain"], ct);
            Ensure(worktrees, "读取 Git 工作树失败");
            var checkedOut = worktrees.StdOut.Split('\n', StringSplitOptions.TrimEntries)
                .Where(line => line.StartsWith("branch ", StringComparison.Ordinal))
                .ToLookup(line => line["branch ".Length..], StringComparer.Ordinal);
            if (switchBranch && checkedOut[nextRef].Any())
                throw new IOException($"目标端的引用 {nextRef} 已由其他工作树检出");
            foreach (var (name, _) in differences)
                if (checkedOut[name].Count() > (!target.IsDetached && name == activeRef ? 1 : 0))
                    throw new IOException($"目标端的引用 {name} 已由其他工作树检出");

            var probe = await InspectAsync(ws, ct);
            var actualSource = upload ? probe.Local : probe.Remote;
            var actualTarget = upload ? probe.Remote : probe.Local;
            if (!HeadsMatch(source, actualSource) || !HeadsMatch(target, actualTarget) ||
                switchBranch && actualTarget.IsDirty || actualSource.Error != null || actualTarget.Error != null ||
                !(await ReadRefs(ws, !upload, ct)).SequenceEqual(sourceRefs) ||
                !(await ReadRefs(ws, upload, ct)).SequenceEqual(targetRefs))
                throw new IOException("两端 Git 状态在交接前发生变化，请重新预览");

            if (switchBranch || advanceHead)
            {
                foreach (var marker in new[] { "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD" })
                    if ((await GitAt(ws, upload, ["rev-parse", "--verify", "--quiet", marker], ct)).Success)
                        throw new IOException("目标端有进行中的 Git 操作，请完成后重试");
            }

            if (differences.Length > 0)
                Ensure(await GitAt(ws, upload, ["bundle", "unbundle", upload ? remoteBundle : localBundle], ct, guard: guard),
                    "导入 Git 对象失败");

            if (switchBranch)
            {
                var nextBranch = differences.Where(pair => pair.Key == nextRef);
                await UpdateRefs(ws, upload, nextBranch, targetRefs, ct, guard);
                Ensure(await GitAt(ws, upload, ["switch", "--quiet", "--no-guess", "--no-overwrite-ignore", "--", source.Branch], ct, guard: guard),
                    "切换目标 Git 分支失败，请重新预览");
                await UpdateRefs(ws, upload, differences.Where(pair => pair.Key != nextRef), targetRefs, ct, guard);
            }
            else if (advanceHead)
                await AdvanceHead(ws, upload, source, target, differences, targetRefs, ct, guard);
            else
                await UpdateRefs(ws, upload, differences, targetRefs, ct, guard);
        }
        finally
        {
            TryDelete(localBundle);
            if (remoteBundleUsed) await TryRemoteCleanupAsync(ws, remoteBundle);
        }
    }

    async Task AdvanceHead(Workspace ws, bool remote, GitRepositoryState source, GitRepositoryState target,
        KeyValuePair<string,string>[] changes, IReadOnlyDictionary<string,string> targetRefs, CancellationToken ct, Func<string,string> guard)
    {
        var previous = target.Head;
        var next = source.Head;
        async Task<bool> IndexMatches(string commit, CancellationToken token)
        {
            var diff = await GitAt(ws, remote, ["diff-index", "--cached", "--quiet", commit, "--"], token);
            if (diff.ExitCode != 1) Ensure(diff, "检查目标 Git 暂存区失败");
            return diff.Success;
        }

        var originalIndex = await IndexMatches(previous, ct);
        if (!originalIndex && !await IndexMatches(next, ct))
            throw new IOException("目标端有独立暂存的文件，请先处理暂存区");

        // Git 只推进索引和引用。可移植工作树内容继续由文件同步负责。
        if (originalIndex)
            Ensure(await GitAt(ws, remote, ["read-tree", "-i", "-m", previous, next], ct, guard: guard), "目标 Git 暂存区无法安全快进");
        try
        {
            await UpdateRefs(ws, remote, changes, targetRefs, ct, guard);
        }
        catch
        {
            // 引用事务失败时，仅撤回本次推进且仍无其他暂存修改的索引。
            var actual = await GitAt(ws, remote, ["rev-parse", "--verify", "HEAD"], CancellationToken.None);
            if (originalIndex && actual.Success && actual.StdOut.Trim() == previous &&
                await IndexMatches(next, CancellationToken.None))
                await GitAt(ws, remote, ["read-tree", "-i", "-m", next, previous], CancellationToken.None, guard: guard);
            throw;
        }
    }

    async Task UpdateRefs(Workspace ws, bool remote, IEnumerable<KeyValuePair<string,string>> changes,
        IReadOnlyDictionary<string,string> existing, CancellationToken ct, Func<string,string> guard)
    {
        var commands = changes.Select(pair => "option no-deref\n" +
            (existing.TryGetValue(pair.Key, out var old)
                ? $"update {pair.Key} {pair.Value} {old}" : $"create {pair.Key} {pair.Value}")).ToArray();
        if (commands.Length == 0) return;
        var input = "start\n" + string.Join("\n", commands) + "\nprepare\ncommit\n";
        Ensure(await GitAt(ws, remote, ["update-ref", "-m", "ServerSync 同步", "--stdin"], ct, input, guard),
            "Git 引用事务失败，请重新预览");
    }

    static void Ensure(ProcessResult result, string message)
    {
        if (!result.Success) throw new IOException(message + "：" + result.Combined.Trim());
    }
}
