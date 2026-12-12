using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using ServerSync.Core.Platform;

var name = Path.GetFileNameWithoutExtension(Environment.ProcessPath);
if (name is "ssh" or "scp")
    return RunFakeSsh(args);

using var deadline = new CancellationTokenSource(TimeSpan.FromMinutes(1));
var temp = Directory.CreateTempSubdirectory("serversync-connection-");
var fixtureLog = Path.Combine(temp.FullName, "processes");
var release = Path.Combine(temp.FullName, "release");
Environment.SetEnvironmentVariable("SERVERSYNC_TEST_LOG", fixtureLog);
Environment.SetEnvironmentVariable("SERVERSYNC_TEST_RELEASE", release);
var appHost = Environment.ProcessPath ?? throw new InvalidOperationException("找不到测试程序");
var exeSuffix = OperatingSystem.IsWindows() ? ".exe" : "";
var ssh = CopyFixture("ssh");
var scp = CopyFixture("scp");
var runner = new ProcessRunner();

try
{
    await Test("作用域、参数筛选与请求内连接复用", async () =>
    {
        var scopedHost = "sync-host";
        Equal("独立进程", (await Execute("一次性", scopedHost)).StdOut);
        await using (var scope = SyncConnection.Begin(scopedHost))
        {
            var pid = (await Execute("pid", scopedHost)).StdOut;
            string[][] prefixes =
            [
                ["-o", "BatchMode=yes", "--"],
                ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"],
                ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=30"],
                ["-T", "-o", "BatchMode=yes", "--"],
                ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10"],
                ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--"],
                ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15",
                    "-o", "ServerAliveCountMax=3", "--"],
                ["-T", "-o", "BatchMode=yes", "-o", "Compression=no", "-o", "ConnectTimeout=10",
                    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "--"]
            ];
            foreach (var prefix in prefixes)
            {
                var result = await runner.RunAsync(ssh, [.. prefix, scopedHost, "pid"], ct: deadline.Token);
                Equal(pid, result.StdOut);
            }

            var concurrent = await Task.WhenAll(Enumerable.Range(0, 10).Select(i =>
                Task.Run(() => Execute("回显-" + i, scopedHost))));
            for (var i = 0; i < concurrent.Length; i++)
                Equal("回显-" + i, concurrent[i].StdOut);

            foreach (var other in new[] { "other-host", "SYNC-HOST", "user@sync-host" })
                Equal("独立进程", (await Execute("pid", other)).StdOut);
            string[][] excluded =
            [
                ["-o", "BatchMode=yes", "-p", "2200", scopedHost, "pid"],
                ["-o", "BatchMode=yes", "-J", "jump", scopedHost, "pid"],
                ["-o", "BatchMode=yes", "-o", "ServerAliveInterval=5", scopedHost, "pid"],
                ["-o", "BatchMode=yes", scopedHost, "pid", "extra"]
            ];
            foreach (var options in excluded)
                Equal("独立进程", (await runner.RunAsync(ssh, options, ct: deadline.Token)).StdOut);

            var ordinary = Arguments(scopedHost, "pid");
            Equal("独立进程", (await runner.RunAsync(scp, ordinary, ct: deadline.Token)).StdOut);
            Equal("独立进程", (await runner.RunAsync(ssh, ordinary, waitForSshSlot: false, ct: deadline.Token)).StdOut);
            Equal("独立进程", (await runner.RunAsync(ssh, ordinary, workingDirectory: temp.FullName,
                ct: deadline.Token)).StdOut);

            string nestedPid;
            await using (var nested = SyncConnection.Begin("other-host"))
            {
                Equal("独立进程", (await Execute("pid", scopedHost)).StdOut);
                nestedPid = (await Execute("pid", "other-host")).StdOut;
                Check(nestedPid != pid, "嵌套作用域串用了连接");
            }
            AssertExited(nestedPid);
            Equal(pid, (await Execute("pid", scopedHost)).StdOut);
        }
        Equal("独立进程", (await Execute("pid", scopedHost)).StdOut);
        AssertExited(ReadLog().Single(line => line.StartsWith("sync-host ")).Split(' ')[1]);
    });

    await Test("输出流、UTF-8 分帧、结果与回调", async () =>
    {
        await using var scope = SyncConnection.Begin("output-host");
        var observed = new List<string>();
        var progress = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var execution = Execute("stream", "output-host", callback: line =>
        {
            observed.Add(line);
            if (line == "阶段一：中文")
                progress.TrySetResult();
        });
        await progress.Task.WaitAsync(TimeSpan.FromSeconds(8), deadline.Token);
        Check(!execution.IsCompleted, "回调直到命令退出才收到");
        File.WriteAllText(release, "");
        var result = await execution;
        Equal("阶段一：中文" + Environment.NewLine + Environment.NewLine + "末行", result.StdOut);
        Equal("错误细节", result.StdErr);
        Equal(44, result.ExitCode);
        Equal(ssh, result.Executable);
        Check(result.Arguments.SequenceEqual(Arguments("output-host", "stream")), "结果丢失原始参数");
        Check(observed.SequenceEqual(["阶段一：中文", "", "错误细节", "末行  ", ""]), "输出回调内容错误");
        Equal(0, (await Execute("下一条", "output-host")).ExitCode);
    });

    await Test("大文本标准输入及超长远端命令", async () =>
    {
        await using var scope = SyncConnection.Begin("input-host");
        var input = string.Concat(Enumerable.Repeat("清单\r\n文字\n🙂\0", 220_000));
        var result = await Execute("input", "input-host", input);
        Equal(Encoding.UTF8.GetByteCount(input).ToString(CultureInfo.InvariantCulture), result.StdOut);
        Equal(Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(input))), result.StdErr);
        var longCommand = new string('写', 40_000);
        Equal(longCommand, (await Execute(longCommand, "input-host")).StdOut);
    });

    await Test("断线、无效帧与握手错误均使连接失效", async () =>
    {
        await using (var scope = SyncConnection.Begin("disconnect-host"))
        {
            var error = await Throws<ProcessException>(() => Execute("disconnect", "disconnect-host"));
            Check(error.Message.Contains("替身连接断开", StringComparison.Ordinal), "断线缺少 SSH 错误细节");
            await Throws<ProcessException>(() => Execute("disconnect", "disconnect-host"));
            Equal(1, ReadLog().Count(line => line == "已执行写入"));
            Equal(1, ReadLog().Count(line => line.StartsWith("disconnect-host ")));
        }
        foreach (var command in new[] { "bad-frame", "bad-hello" })
        {
            await using var scope = SyncConnection.Begin(command);
            await Throws<ProcessException>(() => Execute(command, command));
            await Throws<ProcessException>(() => Execute("pid", command));
            Equal(1, ReadLog().Count(line => line.StartsWith(command + " ")));
        }
    });

    await Test("读写超时、调用取消及排队取消", async () =>
    {
        foreach (var command in new[] { "stall-output", "stall-input" })
        {
            await using var scope = SyncConnection.Begin(command);
            var pid = (await Execute("pid", command)).StdOut;
            var stalled = await Throws<ProcessException>(() => Execute(command, command,
                command == "stall-input" ? new string('x', 4 * 1024 * 1024) : null,
                timeout: TimeSpan.FromMilliseconds(500)).WaitAsync(TimeSpan.FromSeconds(5)));
            Check(stalled.Message.Contains("超时", StringComparison.Ordinal), "超时错误类型错误");
            AssertExited(pid);
            await Throws<ProcessException>(() => Execute("pid", command));
        }

        await using var cancelScope = SyncConnection.Begin("cancel-host");
        var canceledPid = (await Execute("pid", "cancel-host")).StdOut;
        using var cancel = new CancellationTokenSource();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var running = Execute("stall-output", "cancel-host", callback: _ => started.TrySetResult(), ct: cancel.Token);
        await started.Task.WaitAsync(TimeSpan.FromSeconds(8), deadline.Token);
        using var queuedCancel = new CancellationTokenSource(TimeSpan.FromMilliseconds(100));
        await Throws<OperationCanceledException>(() => Execute("pid", "cancel-host", ct: queuedCancel.Token));
        Check(!running.IsCompleted, "取消排队命令中断了在途命令");
        cancel.Cancel();
        await Throws<OperationCanceledException>(() => running.WaitAsync(TimeSpan.FromSeconds(5)));
        AssertExited(canceledPid);
        await Throws<ProcessException>(() => Execute("pid", "cancel-host"));
    });

    await Test("释放作用域会取消并回收进行中的命令", async () =>
    {
        var scope = SyncConnection.Begin("dispose-host");
        var resumeCapturedContext = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var captured = Task.Run(async () =>
        {
            await resumeCapturedContext.Task.WaitAsync(deadline.Token);
            return await Execute("迟到的命令", "dispose-host");
        });
        var pid = (await Execute("pid", "dispose-host")).StdOut;
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var running = Execute("stall-output", "dispose-host", callback: _ => started.TrySetResult());
        await started.Task.WaitAsync(TimeSpan.FromSeconds(8), deadline.Token);
        await scope.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5));
        await Throws<OperationCanceledException>(() => running);
        AssertExited(pid);
        resumeCapturedContext.SetResult();
        await Throws<ObjectDisposedException>(() => captured);
        Equal("独立进程", (await Execute("pid", "dispose-host")).StdOut);
    });

    if (!OperatingSystem.IsWindows())
    {
        await Test("本机 POSIX 环境运行实际 Python 工作进程", async () =>
        {
            await using var scope = SyncConnection.Begin("local-python");
            var r = await Execute("cat; printf '错误\\n' >&2; exit 44", "local-python", "中文文本\n");
            Equal("中文文本", r.StdOut);
            Equal("错误", r.StdErr);
            Equal(44, r.ExitCode);
            Equal("下一条", (await Execute("printf '下一条'", "local-python")).StdOut);
        });
    }
}
finally
{
    temp.Delete(recursive: true);
}

return 0;

string CopyFixture(string executable)
{
    var path = Path.Combine(AppContext.BaseDirectory, executable + exeSuffix);
    File.Copy(appHost, path, overwrite: true);
    return path;
}

Task<ProcessResult> Execute(string command, string host, string? input = null, Action<string>? callback = null,
    TimeSpan? timeout = null, CancellationToken? ct = null) =>
    runner.RunAsync(ssh, Arguments(host, command), timeout ?? TimeSpan.FromSeconds(10),
        onOutputLine: callback, standardInput: input, ct: ct ?? deadline.Token);

string[] ReadLog() => File.ReadAllLines(fixtureLog);

static string[] Arguments(string host, string command) => ["-o", "BatchMode=yes", host, command];

static async Task Test(string title, Func<Task> test)
{
    await test();
    Console.WriteLine("通过：" + title);
}

static void AssertExited(string pid)
{
    try
    {
        using var process = Process.GetProcessById(int.Parse(pid, CultureInfo.InvariantCulture));
        Check(process.HasExited, $"进程 {pid} 仍在运行");
    }
    catch (ArgumentException)
    {
        // 进程已经离开系统进程表。
    }
}

static async Task<T> Throws<T>(Func<Task> execute) where T : Exception
{
    try
    {
        await execute();
    }
    catch (T error)
    {
        return error;
    }

    throw new InvalidOperationException("未收到预期异常 " + typeof(T).Name);
}

static void Equal<T>(T expected, T actual) =>
    Check(EqualityComparer<T>.Default.Equals(expected, actual), $"预期 {expected}，实际 {actual}");

static void Check(bool condition, string message)
{
    if (!condition)
        throw new InvalidOperationException(message);
}

static int RunFakeSsh(string[] args)
{
    Console.OutputEncoding = new UTF8Encoding(false);
    if (args.Length == 0 || !args[^1].StartsWith("exec python3 -I -u -c ", StringComparison.Ordinal))
    {
        Console.WriteLine("独立进程");
        return 0;
    }

    Check(args[0] == "-T" && args[^3] == "--" && args[^1].Length < 8_000, "SSH 启动参数异常");
    var host = args[^2];
    var log = Environment.GetEnvironmentVariable("SERVERSYNC_TEST_LOG")!;
    File.AppendAllText(log, host + " " + Environment.ProcessId + Environment.NewLine);

    if (host == "local-python")
    {
        using var child = Process.Start(new ProcessStartInfo("/bin/sh") { ArgumentList = { "-c", args[^1] } })!;
        child.WaitForExit();
        return child.ExitCode;
    }

    using var input = Console.OpenStandardInput();
    using var output = Console.OpenStandardOutput();
    output.Write(host == "bad-hello" ? "bad!"u8 : "SSY1"u8);
    output.Flush();
    var header = new byte[8];
    while (input.Read(header, 0, 1) != 0)
    {
        input.ReadExactly(header.AsSpan(1));
        var command = new byte[BinaryPrimitives.ReadInt32BigEndian(header)];
        input.ReadExactly(command);
        var text = Encoding.UTF8.GetString(command);
        if (text == "stall-input")
            Thread.Sleep(TimeSpan.FromSeconds(30));
        var payload = new byte[BinaryPrimitives.ReadInt32BigEndian(header.AsSpan(4))];
        input.ReadExactly(payload);
        var exit = 0;
        switch (text)
        {
            case "pid":
                Frame(output, 1, Encoding.UTF8.GetBytes(Environment.ProcessId.ToString(CultureInfo.InvariantCulture)));
                break;
            case "stream":
                var bytes = Encoding.UTF8.GetBytes("阶段一：中文\r");
                Frame(output, 1, bytes.AsSpan(0, 1));
                Frame(output, 1, bytes.AsSpan(1));
                var release = Environment.GetEnvironmentVariable("SERVERSYNC_TEST_RELEASE")!;
                while (!File.Exists(release))
                    Thread.Sleep(10);
                Frame(output, 1, "\n\n"u8);
                Frame(output, 2, "错误细节\r"u8);
                Frame(output, 1, "末行  \r\r"u8);
                exit = 44;
                break;
            case "input":
                Frame(output, 1, Encoding.UTF8.GetBytes(payload.Length.ToString(CultureInfo.InvariantCulture)));
                Frame(output, 2, Encoding.UTF8.GetBytes(Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(payload))));
                break;
            case "disconnect":
                File.AppendAllText(log, "已执行写入" + Environment.NewLine);
                Console.Error.WriteLine("替身连接断开");
                return 255;
            case "bad-frame":
                Frame(output, 9, "invalid"u8);
                break;
            case "stall-output":
                Frame(output, 1, "已启动\n"u8);
                Thread.Sleep(TimeSpan.FromSeconds(30));
                break;
            default:
                for (var offset = 0; offset < command.Length; offset += 60_000)
                    Frame(output, 1, command.AsSpan(offset, Math.Min(60_000, command.Length - offset)));
                break;
        }

        BinaryPrimitives.WriteInt32BigEndian(header, exit);
        Frame(output, 3, header.AsSpan(0, 4));
    }

    return 0;
}

static void Frame(Stream output, byte kind, ReadOnlySpan<byte> payload)
{
    Span<byte> header = stackalloc byte[5];
    header[0] = kind;
    BinaryPrimitives.WriteInt32BigEndian(header[1..], payload.Length);
    output.Write(header);
    output.Write(payload);
    output.Flush();
}
