using ServerSync.Core.Models;
using ServerSync.Core.Platform;
using ServerSync.Core.Scanning;
using static ServerSync.Core.Scanning.RemoteScanner;

namespace ServerSync.Core.Git;

/// <summary>一端 Git 工作树的轻量状态，不读取文件内容。</summary>
public sealed record GitRepositoryState(
    bool IsRepository,
    string Branch,
    string Head,
    bool IsDetached,
    bool IsDirty,
    bool HasHead,
    string? Error = null);

/// <summary>两端 Git 状态的只读探测结果。</summary>
public sealed record GitHistoryProbeResult(
    GitRepositoryState Local,
    GitRepositoryState Remote);

/// <summary>
/// 两端 Git 历史的安全交接。
///
/// .git 不通过 Mutagen 或首包后的普通文件差异逐个覆盖。需要交接时，
/// Git 对象由来源端导出，只有目标端会更新项目内的 Git 元数据。
/// 目标端独有引用及不可快进的历史交由用户处理。
/// </summary>
public sealed partial class GitHistoryBridge(ProcessRunner? runner = null)
{
    private readonly ProcessRunner _runner = runner ?? new ProcessRunner();

    private const string RemoteTrackingPrefix = "refs/remotes/serversync-remote/";
    private const string LocalTrackingPrefix = "refs/remotes/serversync-local/";

    /// <summary>
    /// 只读探测两端 Git 状态。首包复核使用它确认 .git 确实落位，
    /// 不会导出 bundle，也不会切换分支或修改工作树。
    /// </summary>
    public async Task<GitHistoryProbeResult> InspectAsync(
        Workspace workspace,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(workspace);

        var local = await InspectLocalAsync(workspace.LocalPath, ct).ConfigureAwait(false);
        var remote = await InspectRemoteAsync(workspace, ct).ConfigureAwait(false);
        return new GitHistoryProbeResult(local, remote);
    }

    /// <summary>用于单元测试和诊断：解析远端状态命令输出。</summary>
    internal static GitRepositoryState ParseRepositoryState(string output)
    {
        var values = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var raw in output.Split('\n'))
        {
            var line = raw.TrimEnd('\r');
            var separator = line.IndexOf(':', StringComparison.Ordinal);
            if (separator <= 0)
            {
                continue;
            }

            values[line[..separator]] = line[(separator + 1)..];
        }

        var repository = values.TryGetValue("repo", out var repo) && repo == "1";
        var branchRef = values.GetValueOrDefault("branch", string.Empty).Trim();
        var detached = repository && !branchRef.StartsWith("refs/heads/", StringComparison.Ordinal);
        var branch = detached ? "DETACHED" : repository ? branchRef["refs/heads/".Length..] : string.Empty;
        var head = values.TryGetValue("head", out var headValue)
            ? headValue.Trim()
            : string.Empty;
        var dirty = values.TryGetValue("dirty", out var dirtyValue) && dirtyValue == "1";
        return new GitRepositoryState(
            repository,
            branch,
            head,
            detached,
            dirty,
            repository && head.Length > 0);
    }

    /// <summary>用于测试：构造只读远端 Git 状态命令。</summary>
    internal static string BuildRemoteInspectionCommand(string remoteRoot)
    {
        var marker = RemotePathExpression($"{remoteRoot.TrimEnd('/')}/.git");
        var git = $"git --no-optional-locks -C {RemotePathExpression(remoteRoot)}";
        return $"if [ ! -e {marker} ] && [ ! -L {marker} ]; then echo repo:0; exit 0; fi; " +
            "if ! command -v git >/dev/null 2>&1; then echo git-missing=1 >&2; exit 127; fi; " +
            $"if [ \"$({git} rev-parse --is-inside-work-tree)\" != true ]; then echo '远端 .git 无法识别为工作树仓库' >&2; exit 1; fi; " +
            "echo repo:1; " +
            $"printf 'branch:%s\\n' \"$({git} symbolic-ref --quiet HEAD)\"; " +
            $"printf 'head:%s\\n' \"$({git} rev-parse --verify HEAD 2>/dev/null || true)\"; " +
            $"status=$({git} status --porcelain=v1 --untracked-files=all -- " +
            "':(exclude).serversync-trash/**' ':(exclude).serversync-tmp-*' ':(exclude).serversync-manifest.jsonl') || exit $?; " +
            "if [ -n \"$status\" ]; then echo dirty:1; else echo dirty:0; fi";
    }

    private async Task<GitRepositoryState> InspectLocalAsync(
        string localPath,
        CancellationToken ct)
    {
        var marker = Path.Combine(localPath, ".git");
        if (!Directory.Exists(marker) && !File.Exists(marker))
        {
            return EmptyState();
        }

        var git = RequireGit();
        var inside = await RunGitAsync(
            git, localPath, ["rev-parse", "--is-inside-work-tree"], ct)
            .ConfigureAwait(false);
        if (!inside.Success ||
            !inside.StdOut.Trim().Equals("true", StringComparison.OrdinalIgnoreCase))
        {
            return new GitRepositoryState(
                false,
                string.Empty,
                string.Empty,
                false,
                false,
                false,
                "本地 .git 无法识别为工作树仓库");
        }

        var branchResult = await RunGitAsync(
            git, localPath, ["symbolic-ref", "--quiet", "HEAD"], ct)
            .ConfigureAwait(false);
        var branchRef = branchResult.StdOut.Trim();
        var detached = !branchResult.Success || !branchRef.StartsWith("refs/heads/", StringComparison.Ordinal);
        var branch = detached ? "DETACHED" : branchRef["refs/heads/".Length..];

        var headResult = await RunGitAsync(
            git, localPath, ["rev-parse", "--verify", "HEAD"], ct)
            .ConfigureAwait(false);
        var head = headResult.Success ? headResult.StdOut.Trim() : string.Empty;

        var status = await RunGitAsync(
            git,
            localPath,
            [
                "status",
                "--porcelain=v1",
                "--untracked-files=all",
                "--",
                ":(exclude).serversync-trash/**",
                ":(exclude).serversync-tmp-*",
                ":(exclude).serversync-manifest.jsonl",
            ],
            ct)
            .ConfigureAwait(false);

        return new GitRepositoryState(
            true,
            branch,
            head,
            detached,
            !status.Success || !string.IsNullOrWhiteSpace(status.StdOut),
            head.Length > 0,
            status.Success ? null : status.Combined);
    }

    private async Task<GitRepositoryState> InspectRemoteAsync(
        Workspace workspace,
        CancellationToken ct)
    {
        var ssh = ToolLocator.FindSsh()
            ?? throw new InvalidOperationException("未找到 ssh.exe，无法检查远端 Git 历史");
        var result = await RunSshAsync(
            workspace,
            ssh,
            BuildRemoteInspectionCommand(workspace.RemotePath),
            TimeSpan.FromMinutes(2),
            ct).ConfigureAwait(false);

        if (!result.Success && result.StdOut.Contains("repo:0", StringComparison.Ordinal))
        {
            return EmptyState();
        }

        if (!result.Success && result.StdErr.Contains("git-missing=1", StringComparison.Ordinal))
        {
            throw new InvalidOperationException(
                "远端同步目录存在 .git，但远端没有可用的 git 命令");
        }

        if (!result.Success)
        {
            throw new ProcessException($"检查远端 Git 状态失败：{result.Combined}", result);
        }

        return ParseRepositoryState(result.StdOut);
    }

    private async Task DownloadRemoteBundleAsync(
        Workspace workspace,
        string remoteBundle,
        string localBundle,
        CancellationToken ct)
    {
        var ssh = ToolLocator.FindSsh()
            ?? throw new InvalidOperationException("未找到 ssh.exe，无法导出远端 Git 历史");
        var scp = ToolLocator.FindScp()
            ?? throw new InvalidOperationException("未找到 scp.exe，无法传输 Git 历史");

        var create = await RunSshAsync(
            workspace,
            ssh,
            $"git -C {RemotePathExpression(workspace.RemotePath)} bundle create " +
            $"{RemoteScanner.ShellQuote(remoteBundle)} --all",
            TimeSpan.FromMinutes(5),
            ct).ConfigureAwait(false);
        if (!create.Success)
        {
            throw new ProcessException($"导出远端 Git 历史失败：{create.Combined}", create);
        }

        var copy = await _runner.RunAsync(
            scp,
            BuildScpArguments(workspace, remoteBundle, localBundle, download: true),
            TimeSpan.FromMinutes(10),
            ct: ct).ConfigureAwait(false);
        if (!copy.Success)
        {
            throw new ProcessException($"下载远端 Git 历史失败：{copy.Combined}", copy);
        }
    }

    private async Task<ProcessResult> RunGitAsync(
        string git,
        string localPath,
        IReadOnlyList<string> command,
        CancellationToken ct) =>
        await _runner.RunAsync(
            git,
            ["--no-optional-locks", "--no-replace-objects", "-C", localPath, .. command],
            TimeSpan.FromMinutes(10),
            ct: ct).ConfigureAwait(false);

    private async Task<ProcessResult> RunSshAsync(
        Workspace workspace,
        string ssh,
        string command,
        TimeSpan timeout,
        CancellationToken ct)
    {
        var args = BuildSshArguments(workspace, command);
        return await _runner.RunAsync(ssh, args, timeout, ct: ct).ConfigureAwait(false);
    }

    private static List<string> BuildSshArguments(Workspace workspace, string command)
    {
        var args = new List<string>
        {
            "-o", "BatchMode=yes",
            "-o", "ConnectTimeout=10",
            "-o", "ServerAliveInterval=30",
        };
        if (workspace.SshPort is int port)
        {
            args.Add("-p");
            args.Add(port.ToString(System.Globalization.CultureInfo.InvariantCulture));
        }

        args.Add(SshTarget(workspace));
        args.Add(command);
        return args;
    }

    private static List<string> BuildScpArguments(
        Workspace workspace,
        string source,
        string target,
        bool download)
    {
        var args = new List<string>
        {
            "-q",
            "-o", "BatchMode=yes",
            "-o", "ConnectTimeout=10",
        };
        if (workspace.SshPort is int port)
        {
            args.Add("-P");
            args.Add(port.ToString(System.Globalization.CultureInfo.InvariantCulture));
        }

        if (download)
        {
            args.Add($"{SshTarget(workspace)}:{source}");
            args.Add(target);
        }
        else
        {
            args.Add(source);
            args.Add($"{SshTarget(workspace)}:{target}");
        }

        return args;
    }

    private async Task TryRemoteCleanupAsync(Workspace workspace, string remotePath)
    {
        try
        {
            var ssh = ToolLocator.FindSsh();
            if (ssh is null)
            {
                return;
            }

            await RunSshAsync(
                workspace,
                ssh,
                $"rm -f -- {RemoteScanner.ShellQuote(remotePath)}",
                TimeSpan.FromSeconds(30),
                CancellationToken.None).ConfigureAwait(false);
        }
        catch
        {
            // 临时 bundle 位于 /tmp，清理失败不掩盖主流程结果。
        }
    }

    private string RequireGit() =>
        ToolLocator.FindGit()
        ?? throw new InvalidOperationException(
            "未找到 git.exe。Git 历史交接需要安装 Git；普通非 Git 项目仍可继续文件同步。");

    private static GitRepositoryState EmptyState() =>
        new(false, string.Empty, string.Empty, false, false, false);

    private static string SshTarget(Workspace workspace)
    {
        var host = workspace.SshHost.Trim();
        return string.IsNullOrWhiteSpace(workspace.SshUser) || host.Contains('@', StringComparison.Ordinal)
            ? host
            : $"{workspace.SshUser}@{host}";
    }

    private static void TryDelete(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
        catch
        {
            // 临时文件清理失败不掩盖 Git 交接结果。
        }
    }
}
