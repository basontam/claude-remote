using System.Text.Json;
using ServerSync.Core.Models;
using ServerSync.Core.Platform;
using ServerSync.Core.Scanning;

namespace ServerSync.Core.Observability;

/// <summary>单项体检结果，对应原版 statusDetails 的四行明细。</summary>
public sealed record HealthCheckItem(
    string Name,
    bool Ok,
    string Detail)
{
    /// <summary>原版用 symbolName 信号灯，Windows 版用文本符号。</summary>
    public string Symbol => Ok ? "●" : "○";

    public string Brush => Ok ? "#1D9E75" : "#B4B2A9";
}

/// <summary>整体健康度，语义对齐原版 ConnectionHealth（healthy/warning/unavailable）。</summary>
public enum ConnectionHealth
{
    Unknown,
    Healthy,
    Warning,
    Unavailable,
}

/// <summary>工作区体检结果，对应原版 ClaudeStatus 结构。</summary>
public sealed record WorkspaceHealth(
    bool SshOk,
    bool RemoteDirectoryExists,
    string AuthOutput,
    string AuthSummary,
    ConnectionHealth Health,
    IReadOnlyList<HealthCheckItem> Items)
{
    public string Label => Health switch
    {
        ConnectionHealth.Healthy => "就绪",
        ConnectionHealth.Warning => "需关注",
        ConnectionHealth.Unavailable => "不可用",
        _ => "未检查",
    };
}

/// <summary>检查结果按实际连接目标保存；会话切换和本地目录变化不使其失效。</summary>
public sealed record SavedConnectionCheck(DateTimeOffset CheckedAt, WorkspaceHealth Health)
{
    public static string EndpointKey(Workspace ws)
    {
        var key = JsonSerializer.Serialize(new
        {
            ws.Id,
            Host = ws.SshHost.Trim(),
            ws.SshUser,
            ws.SshPort,
            Directory = HealthService.DirectoryToCheck(ws)?.TrimEnd('/'),
            Command = ws.ClaudeCommand.Trim(),
        });
        return string.IsNullOrWhiteSpace(ws.RemoteClaudeConfigDir)
            ? key : key + "\n" + ws.RemoteClaudeConfigDir.Trim();
    }
}

/// <summary>
/// 工作区健康体检。命令与判定逻辑逐条对齐原版 ClaudeStatusService：
///   1. SSH 连通：ssh host "echo ok"（BatchMode）
///   2. 远端目录：ssh host "test -d '<path>'"
///   3. Claude 登录：ssh host "'<cmd>' auth status"
/// 原版还有第 4 项 UK 出口 IP —— 已按决策配置化为 CustomCommand，不再硬编码。
/// </summary>
public sealed class HealthService(ProcessRunner? runner = null)
{
    private readonly ProcessRunner _runner = runner ?? new ProcessRunner();

    // While a new session is unbound, RemotePath still belongs to the previous session.
    public static string? DirectoryToCheck(Workspace ws) =>
        ws.SessionPathsPending || string.IsNullOrWhiteSpace(ws.RemotePath) ? null : ws.EffectiveClaudePath;

    public async Task<WorkspaceHealth> CheckAsync(
        Workspace ws,
        string? sshPath = null,
        CancellationToken ct = default)
    {
        var ssh = sshPath ?? ToolLocator.FindSsh();

        if (ssh is null)
        {
            return new WorkspaceHealth(
                false, false, "", "Unavailable", ConnectionHealth.Unavailable,
                [new HealthCheckItem("SSH 连接", false, "未找到 ssh.exe")]);
        }

        var directory = DirectoryToCheck(ws);
        var sshResult = await RunSsh(ssh, ws, "echo ok", TimeSpan.FromSeconds(10), ct).ConfigureAwait(false);
        if (sshResult is not { Success: true, StdOut: "ok" })
        {
            var detail = SshFailureDetail(sshResult?.StdErr);
            var skipped = new List<HealthCheckItem> { new("SSH 连接", false, detail) };
            if (directory is not null) skipped.Add(new("远端目录", false, "未检查"));
            skipped.Add(new("Claude 登录", false, "未检查"));
            return new WorkspaceHealth(false, false, "", "未检查", ConnectionHealth.Unavailable, skipped);
        }
        var dirTask = directory is null ? Task.FromResult<ProcessResult?>(null) : RunSsh(
            ssh, ws,
            $"test -d {RemoteScanner.RemotePathExpression(directory)}",
            TimeSpan.FromSeconds(10), ct);
        var authTask = RunSsh(
            ssh, ws,
            BuildClaudeAuthCommand(ws),
            TimeSpan.FromSeconds(20), ct);

        await Task.WhenAll(dirTask, authTask).ConfigureAwait(false);

        var dirResult = dirTask.Result;
        var authResult = authTask.Result;

        // 判定逐条对齐原版 check()：
        var dirOk = dirResult is { Success: true };
        var authLooksOk = authResult is { Success: true };
        var authSummary = authLooksOk ? "Claude CLI 已登录" : "无法确认登录状态，请在对应终端执行 claude auth status。";
        // 出口 IP 探测未启用，故 health 判定不含该项
        var health = (directory is null || dirOk) && authLooksOk
            ? ConnectionHealth.Healthy
            : ConnectionHealth.Warning;

        var items = new List<HealthCheckItem>
        {
            new("SSH 连接", true, ws.SshHost),
        };
        if (directory is not null)
            items.Add(new("远端目录", dirOk, dirOk ? directory : $"缺失 {directory}"));
        items.Add(new("Claude 登录", authLooksOk, authSummary));

        return new WorkspaceHealth(true, dirOk, "", authSummary, health, items);
    }

    private static string SshFailureDetail(string? diagnostic)
    {
        var error = diagnostic?.ToLowerInvariant() ?? "";
        if (error.Contains("timed out during banner exchange")) return "SSH 握手超时，远端未及时发送服务标识。";
        if (error.Contains("host key verification") || error.Contains("identification has changed"))
            return "SSH 主机指纹校验失败，请向管理员核对指纹。";
        if (error.Contains("permission denied") || error.Contains("authentication failed"))
            return "SSH 认证失败，请核对用户名和密钥。带口令的私钥可通过 ssh-add 加载到 Windows 的 ssh-agent。";
        if (error.Contains("could not resolve hostname")) return "无法解析 SSH 主机，请核对主机名或 SSH 配置中的别名。";
        if (error.Contains("connection refused")) return "远端拒绝 SSH 连接，请检查 SSH 服务及端口。";
        if (error.Contains("timed out")) return "SSH 连接超时，请检查网络及远端 SSH 服务。";
        return "SSH 连接检查未通过，请检查主机别名、网络及远端 SSH 服务。";
    }

    // 仅使用官方 CLI 的退出状态。账号信息、错误输出均不传回客户端。
    internal static string BuildClaudeAuthCommand(Workspace ws)
    {
        var dir = ws.RemoteClaudeConfigDir?.Trim().TrimEnd('/');
        const string status = " auth status </dev/null >/dev/null 2>&1";
        if (WorkspacePathMigration.IsManagedClaudeCommand(ws.ClaudeCommand))
        {
            // 受管容器使用自身的挂载路径。自定义目录无法确认映射时，不检查其他账号。
            if (!string.IsNullOrEmpty(dir) && dir != "/opt/claude-code/home/.claude")
                return "exit 78";
            return "test -x /usr/local/bin/run-managed-claude && sudo -n /usr/local/bin/run-managed-claude claude" + status;
        }

        var command = RemoteScanner.ShellQuote(ws.ClaudeCommand);
        if (!string.IsNullOrEmpty(dir))
        {
            if (!dir.StartsWith('/')) return "exit 78";
            return "CLAUDE_CONFIG_DIR=" + RemoteScanner.ShellQuote(dir) + " " + command + status;
        }

        return "if test -x /usr/local/bin/run-managed-claude; then " +
            "sudo -n /usr/local/bin/run-managed-claude " + command + status +
            "; else " + command + status + "; fi";
    }

    private async Task<ProcessResult?> RunSsh(
        string ssh, Workspace ws, string remoteCommand, TimeSpan timeout, CancellationToken ct)
    {
        var args = new List<string>
        {
            "-o", "BatchMode=yes",
            "-o", "ConnectTimeout=8",
            "-o", "ServerAliveInterval=30",
            ws.SshHost,
            remoteCommand,
        };

        try
        {
            return await _runner.RunAsync(ssh, args, timeout, ct: ct)
                .ConfigureAwait(false);
        }
        catch (ProcessException)
        {
            return null;
        }
    }
}

/// <summary>
/// 远端子目录浏览。命令逐字对齐原版 remoteProjectDirectories：
///   find &lt;root&gt; -mindepth 1 -maxdepth 1 -type d -exec basename {} \; | sort
/// 原版用于下载前的目标选择（remotePath = 根 + 选中名）；
/// Windows 版在工作区页提供"扫描远端子目录 → 设为 RemotePath"，同样基于该列表。
/// </summary>
public sealed class RemoteDirectoryBrowser(ProcessRunner? runner = null)
{
    private readonly ProcessRunner _runner = runner ?? new ProcessRunner();

    public async Task<List<string>> ListAsync(
        Workspace ws,
        string? sshPath = null,
        CancellationToken ct = default)
    {
        var ssh = sshPath ?? ToolLocator.FindSsh()
            ?? throw new InvalidOperationException("未找到 ssh.exe");

        // 原版用 -exec basename {} \;，与 -printf '%f\n' 等价且兼容性更好
        var cmd =
            $"find {RemoteScanner.RemotePathExpression(ws.RemotePath)} " +
            "-mindepth 1 -maxdepth 1 -type d -exec basename {} \\; | sort";

        var r = await _runner.RunAsync(
            ssh, ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ws.SshHost, cmd],
            TimeSpan.FromSeconds(20), ct: ct).ConfigureAwait(false);

        if (!r.Success)
        {
            throw new ProcessException(
                $"列远端子目录失败：{r.Combined}", r);
        }

        // 对齐原版：按行拆分，去空白行
        return r.StdOut.Split('\n')
            .Select(x => x.Trim().TrimEnd('\r'))
            .Where(x => x.Length > 0)
            .ToList();
    }

    /// <summary>创建工作区实际使用的远端目录，不移动旧目录中的已有数据。</summary>
    public async Task EnsurePathAsync(
        Workspace ws,
        string? sshPath = null,
        CancellationToken ct = default)
    {
        var ssh = sshPath ?? ToolLocator.FindSsh()
            ?? throw new InvalidOperationException("未找到 ssh.exe");

        var command = BuildEnsurePathCommand(ws);
        var r = await _runner.RunAsync(
            ssh, ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ws.SshHost, command],
            TimeSpan.FromSeconds(20), ct: ct).ConfigureAwait(false);

        if (!r.Success)
        {
            throw new ProcessException($"创建远端工作区失败：{r.Combined}", r);
        }
    }

    /// <summary>生成创建远端工作区目录的安全命令。</summary>
    internal static string BuildEnsurePathCommand(Workspace ws) =>
        $"mkdir -p {RemoteScanner.RemotePathExpression(HealthService.DirectoryToCheck(ws) ?? throw new InvalidOperationException("请先选择远端目录"))}";

    /// <summary>
    /// 在 <paramref name="ws"/>.RemotePath 下创建子目录（项目目录），
    /// 立即作为新 RemotePath 候选供 UI 选择。原 ProjectSubdirs 工作流：
    /// 扫描根 → 选已有 / 输入新名字 → 创建 → 选中新目录。
    /// </summary>
    public async Task CreateSubdirAsync(
        Workspace ws,
        string name,
        string? sshPath = null,
        CancellationToken ct = default)
    {
        // 参数校验委托给静态同步方法 —— 让异常在 async 状态机之前抛出，
        // 便于测试用 `Assert.Throws<ArgumentException>` 捕获（xUnit 不允许 Throws 接收 async lambda）。
        ValidateSubdirName(name);

        var ssh = sshPath ?? ToolLocator.FindSsh()
            ?? throw new InvalidOperationException("未找到 ssh.exe");

        var safe = name.Trim().Replace('/', '-').Replace(' ', '_');
        var target = $"{ws.RemotePath.TrimEnd('/')}/{safe}";
        var cmd = $"mkdir -p {RemoteScanner.RemotePathExpression(target)}";

        var r = await _runner.RunAsync(
            ssh, ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ws.SshHost, cmd],
            TimeSpan.FromSeconds(20), ct: ct).ConfigureAwait(false);

        if (!r.Success)
        {
            throw new ProcessException($"创建远端子目录失败：{r.Combined}", r);
        }
    }

    /// <summary>
    /// 同步参数校验：子目录名非空且仅含 ASCII 字母数字 . _ -（防止 SSH 命令注入）。
    /// 静态+同步便于测试，且让 async 调用方在 await 之前抛出 ArgumentException。
    /// </summary>
    public static void ValidateSubdirName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name))
        {
            throw new ArgumentException("子目录名不能为空", nameof(name));
        }

        foreach (var c in name)
        {
            if (!char.IsAsciiLetterOrDigit(c) && c is not ('.' or '_' or '-'))
            {
                throw new ArgumentException(
                    $"子目录名含非法字符 '{c}'，仅允许 ASCII 字母数字 . _ -", nameof(name));
            }
        }
    }
}
