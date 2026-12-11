using System.Diagnostics;
using ServerSync.Core.Models;
using ServerSync.Core.Platform;
using ServerSync.Core.Scanning;

internal sealed class RemoteProjectLock : IAsyncDisposable
{
    // Linux 抽象套接字由内核回收。路径规范化后，SSH 别名、符号链接和尾斜杠共用同一把锁。
    const string Script = """
        import array, hashlib, os, select, socket, sys, time
        mode, root, token, *command = sys.argv[1:]
        address = b'\0ttmux-sync-' + hashlib.sha256(os.fsencode(os.path.realpath(root))).hexdigest().encode()
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as owner:
            if mode == 'hold':
                try:
                    owner.bind(address)
                except OSError as error:
                    import errno
                    if error.errno != errno.EADDRINUSE:
                        raise
                    print('busy', flush=True)
                    sys.exit(0)
                owner.listen(4)
                print('held', flush=True)
                expires = time.monotonic() + 20
                while True:
                    remaining = expires - time.monotonic()
                    if remaining <= 0:
                        break
                    ready, _, _ = select.select([sys.stdin, owner], [], [], remaining)
                    if sys.stdin in ready:
                        if not os.read(sys.stdin.fileno(), 4096):
                            break
                        expires = time.monotonic() + 20
                    if owner not in ready:
                        continue
                    connection, _ = owner.accept()
                    with connection:
                        connection.settimeout(1)
                        try:
                            if connection.makefile('rb').readline(64) == token.encode() + b'\n':
                                connection.sendmsg([b'1'], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [owner.fileno()]))])
                        except OSError:
                            pass
            else:
                try:
                    owner.settimeout(4)
                    owner.connect(address)
                    owner.sendall(token.encode() + b'\n')
                    size = array.array('i').itemsize
                    data, ancillary, _, _ = owner.recvmsg(1, socket.CMSG_SPACE(size))
                    if data != b'1' or not ancillary:
                        raise OSError('lease unavailable')
                    descriptor = array.array('i')
                    descriptor.frombytes(ancillary[0][2][:size])
                    # 持锁连接断开时，已开始的远端写入仍持有锁，直至命令退出。
                    os.set_inheritable(descriptor[0], True)
                except OSError:
                    sys.exit('远端项目锁已失效，请重新核对两端')
                os.execl('/bin/sh', 'sh', '-c', command[0])
        """;

    readonly Process process;
    readonly string root;
    readonly string nonce = Guid.NewGuid().ToString("N");
    readonly CancellationTokenSource lost;
    readonly Task<string> errors;
    Task heartbeat = Task.CompletedTask;
    string? heartbeatError;
    volatile bool closing;

    RemoteProjectLock(Workspace ws, CancellationToken ct)
    {
        root = ws.RemotePath;
        lost = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var start = new ProcessStartInfo(ToolLocator.FindSsh() ?? "ssh")
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, RedirectStandardError = true,
        };
        foreach (var arg in MacSyncConnection.Options) start.ArgumentList.Add(arg);
        foreach (var arg in new[]{"-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5",
                     "-o", "ServerAliveCountMax=2", "--", ws.SshHost, Command("hold")})
            start.ArgumentList.Add(arg);
        try { process = Process.Start(start) ?? throw new IOException("无法启动远端项目锁"); }
        catch { lost.Dispose(); throw; }
        errors = process.StandardError.ReadToEndAsync();
        process.Exited += (_, _) =>
        {
            if (!closing)
            {
                try { lost.Cancel(); }
                catch (ObjectDisposedException) { }
            }
        };
        process.EnableRaisingEvents = true;
    }

    string Command(string mode, string? command = null) => "python3 -I -c " +
        string.Join(' ', new[]{Script, mode, root, nonce}.Concat(command == null ? [] : [command]).Select(RemoteScanner.ShellQuote));

    public CancellationToken Token => lost.Token;
    public string Guard(string command) => Command("write", command);
    public string InterruptedMessage
    {
        get
        {
            var detail=errors.IsCompletedSuccessfully?errors.Result.Trim():heartbeatError;
            return "远端项目锁连接已断开，请重新核对两端"+(string.IsNullOrEmpty(detail)?"":"："+detail);
        }
    }

    async Task KeepAlive()
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(4));
        var pulse = "."u8.ToArray();
        try
        {
            while (await timer.WaitForNextTickAsync(Token))
                await process.StandardInput.BaseStream.WriteAsync(pulse,Token);
        }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { }
        catch (IOException error) { heartbeatError=error.Message; lost.Cancel(); }
    }

    public static async Task<RemoteProjectLock?> TryAcquire(Workspace ws, CancellationToken ct)
    {
        var lease = new RemoteProjectLock(ws, ct);
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(15));
            var reply = await lease.process.StandardOutput.ReadLineAsync(timeout.Token);
            if (reply == "held")
            {
                lease.Token.ThrowIfCancellationRequested();
                lease.heartbeat = lease.KeepAlive();
                return lease;
            }
            if (reply == "busy")
            {
                await lease.DisposeAsync();
                return null;
            }
            var detail = await lease.errors.WaitAsync(timeout.Token);
            throw new IOException("远端项目锁无法建立：" + detail.Trim());
        }
        catch (Exception error)
        {
            await lease.DisposeAsync();
            ct.ThrowIfCancellationRequested();
            if (error is OperationCanceledException) throw new IOException("远端项目锁连接已断开或超时", error);
            throw;
        }
    }

    public async ValueTask DisposeAsync()
    {
        closing = true;
        try
        {
            lost.Cancel();
            await heartbeat;
            try { process.StandardInput.Close(); }
            catch (IOException) { }
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            try { await process.WaitForExitAsync(timeout.Token); }
            catch (OperationCanceledException) { if (!process.HasExited) process.Kill(entireProcessTree:true); }
        }
        finally
        {
            process.Dispose();
            lost.Dispose();
        }
    }
}
