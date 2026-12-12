using System.Buffers.Binary;
using System.Diagnostics;
using System.Text;
using ServerSync.Core.Scanning;

namespace ServerSync.Core.Platform;

/// <summary>在一次同步请求内串行复用同一主机的 SSH 命令连接。</summary>
public sealed class SyncConnection : IAsyncDisposable
{
    private const int ChunkSize = 64 * 1024;
    private static readonly AsyncLocal<SyncConnection?> Current = new();
    internal static bool Interrupted => Current.Value?._failed==true;
    private readonly string _host;
    private readonly SyncConnection? _parent;
    private readonly SemaphoreSlim _serial = new(1, 1);
    private readonly CancellationTokenSource _closing = new();
    private Process? _process;
    private Task<string>? _sshErrors;
    private string? _executable;
    private bool _failed;
    private Task? _disposal;

    private SyncConnection(string host)
    {
        _host = host;
        _parent = Current.Value;
    }

    public static SyncConnection Begin(string host)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(host);
        return Current.Value = new SyncConnection(host);
    }

    internal static SyncConnection? Match(string executable, IReadOnlyList<string> args,
        string? workingDirectory, bool waitForSshSlot)
    {
        if (Current.Value is not { } scope || !waitForSshSlot || !string.IsNullOrEmpty(workingDirectory) ||
            args.Count < 4 || !string.Equals(args[^2], scope._host, StringComparison.Ordinal) ||
            scope._host.StartsWith('-') || string.IsNullOrWhiteSpace(args[^1]))
        {
            return null;
        }

        var name = Path.GetFileName(executable);
        if (!string.Equals(name, "ssh.exe", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(name, "ssh", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        // 按同步调用点的参数形态匹配，显式端口和自定义 SSH 选项走原路径。
        var prefix = args.Take(args.Count - 2).ToArray();
        return prefix switch
        {
            ["-o", "BatchMode=yes"] or
            ["-o", "BatchMode=yes", "--"] or
            ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"] or
            ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=30"] or
            ["-T", "-o", "BatchMode=yes", "--"] or
            ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10"] or
            ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--"] or
            ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
                "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "--"] or
            ["-T", "-o", "BatchMode=yes", "-o", "Compression=no", "-o", "ConnectTimeout=10",
                "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "--"] => scope,
            _ => null
        };
    }

    // 同步控制和 rsync 共用一次认证。仅引擎选定的本地进程可使用二进制通道。
    internal static Task<ProcessResult> ExchangeAsync(string host,string ssh,string command,Process local,
        string? manifest,Action<string> progress,CancellationToken ct)
    {
        if (Current.Value is not {} scope || scope._host!=host)
            throw new IOException("同步传输缺少匹配的 SSH 会话");
        return scope.RunAsync(ssh,[host,command],TimeSpan.FromHours(2),progress,ct,manifest,local);
    }

    static async Task WriteFrames(Stream source,Stream destination,CancellationToken ct)
    {
        var frame=new byte[ChunkSize+4];
        int length;
        do
        {
            length=await source.ReadAsync(frame.AsMemory(4),ct);
            BinaryPrimitives.WriteInt32BigEndian(frame,length);
            await destination.WriteAsync(frame.AsMemory(0,length+4),ct);
        } while(length!=0);
    }

    internal async Task<ProcessResult> RunAsync(string executable, IReadOnlyList<string> args,
        TimeSpan? timeout, Action<string>? onOutputLine, CancellationToken ct, string? standardInput, Process? local = null)
    {
        await _serial.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            ObjectDisposedException.ThrowIf(_disposal is not null, this);
            if (_failed)
                throw new ProcessException("同步 SSH 连接已失效，请重新预览以核对两端");
            if (_executable is not null && !string.Equals(_executable, executable, StringComparison.OrdinalIgnoreCase))
                throw new ProcessException("同步请求中的 SSH 程序发生变化");

            using var budget = new CancellationTokenSource();
            if (timeout is { } limit)
                budget.CancelAfter(limit);
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, budget.Token, _closing.Token);
            var token = linked.Token;
            token.ThrowIfCancellationRequested();

            try
            {
                var opening = _process is null;
                var process = _process ?? Start(executable);
                // Windows 的重定向管道可能在同步系统调用中阻塞，结束进程以解除读写阻塞。
                using var interrupt = token.Register(() => ProcessRunner.TryKillTree(process));
                var input = process.StandardInput.BaseStream;
                var output = process.StandardOutput.BaseStream;
                if (opening)
                {
                    var hello = new byte[4];
                    await output.ReadExactlyAsync(hello, token).ConfigureAwait(false);
                    if (!hello.AsSpan().SequenceEqual("SSY1"u8))
                        throw new IOException("同步 SSH 握手无效");
                }

                var command = Encoding.UTF8.GetBytes(args[^1]);
                var payload = standardInput is null ? [] : Encoding.UTF8.GetBytes(standardInput);
                var header = new byte[8];
                BinaryPrimitives.WriteInt32BigEndian(header, local==null ? command.Length : -command.Length);
                BinaryPrimitives.WriteInt32BigEndian(header.AsSpan(4), payload.Length);
                await input.WriteAsync(header, token).ConfigureAwait(false);
                await input.WriteAsync(command, token).ConfigureAwait(false);
                await input.WriteAsync(payload, token).ConfigureAwait(false);
                await input.FlushAsync(token).ConfigureAwait(false);

                if(local==null)
                    return await ReadResultAsync(output, executable, args, onOutputLine, token).ConfigureAwait(false);

                using var abort = token.Register(()=>ProcessRunner.TryKillTree(local));
                var push=WriteFrames(local.StandardOutput.BaseStream,input,token);
                var pull=ReadResultAsync(output,executable,args,onOutputLine,token,local);
                try
                {
                    await await Task.WhenAny(push,pull);
                    await Task.WhenAll(push,pull);
                    return await pull;
                }
                catch
                {
                    ProcessRunner.TryKillTree(local);
                    ProcessRunner.TryKillTree(process);
                    try { await Task.WhenAll(push,pull); } catch { }
                    throw;
                }
            }
            catch (Exception error)
            {
                // 帧发送后无法确认命令是否已执行。整条连接作废，后续调用也不能自动改走单次 SSH。
                _failed = true;
                await StopAsync(graceful: false).ConfigureAwait(false);
                if (budget.IsCancellationRequested && !ct.IsCancellationRequested && !_closing.IsCancellationRequested)
                    throw new ProcessException($"进程超时（{timeout!.Value.TotalSeconds:0.#}s）：{executable}");
                token.ThrowIfCancellationRequested();
                if (error is IOException)
                {
                    var detail = _sshErrors is { IsCompletedSuccessfully: true } ? _sshErrors.Result.Trim() : "";
                    throw new ProcessException("同步 SSH 连接中断，请重新预览以核对两端：" +
                        (detail.Length == 0 ? error.Message : detail), innerException: error);
                }
                throw;
            }
        }
        finally
        {
            _serial.Release();
        }
    }

    private Process Start(string executable)
    {
        var start = new ProcessStartInfo(executable)
        {
            WorkingDirectory = AppContext.BaseDirectory,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false),
            StandardErrorEncoding = Encoding.UTF8,
        };

        // Windows 命令行只承载固定长度的启动脚本。命令和清单随后通过管道发送。
        foreach (var arg in new[] { "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
                     "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "--", _host,
                     "exec python3 -I -u -c " + RemoteScanner.ShellQuote(WorkerScript) })
        {
            start.ArgumentList.Add(arg);
        }

        try
        {
            _process = Process.Start(start) ?? throw new IOException("未能启动 SSH");
        }
        catch (Exception error) when (error is IOException or System.ComponentModel.Win32Exception)
        {
            throw new ProcessException($"无法启动进程 {executable}：{error.Message}", innerException: error);
        }

        _executable = executable;
        _sshErrors = _process.StandardError.ReadToEndAsync();
        return _process;
    }

    private static async Task<ProcessResult> ReadResultAsync(Stream output, string executable,
        IReadOnlyList<string> args, Action<string>? onOutputLine, CancellationToken ct, Process? local=null)
    {
        var stdout = new OutputLines(onOutputLine);
        var stderr = new OutputLines(onOutputLine, keepTail: local != null);
        var header = new byte[5];
        var buffer = new byte[ChunkSize];
        var chars = new char[Encoding.UTF8.GetMaxCharCount(ChunkSize)];
        while (true)
        {
            await output.ReadExactlyAsync(header, ct).ConfigureAwait(false);
            var length = BinaryPrimitives.ReadInt32BigEndian(header.AsSpan(1));
            if (header[0] is < 1 or > 4 || (header[0]==4 && (local==null || length!=1)) || length is < 1 or > ChunkSize || (header[0] == 3 && length != 4))
                throw new IOException("同步 SSH 响应帧无效");

            await output.ReadExactlyAsync(buffer.AsMemory(0, length), ct).ConfigureAwait(false);
            ct.ThrowIfCancellationRequested();
            switch (header[0])
            {
                case 1:
                    if(local==null)stdout.Append(buffer.AsSpan(0, length), chars);
                    else await local.StandardInput.BaseStream.WriteAsync(buffer.AsMemory(0,length),ct);
                    break;
                case 4 when local!=null:
                    local.StandardInput.Close();
                    break;
                case 2:
                    stderr.Append(buffer.AsSpan(0, length), chars);
                    break;
                case 3:
                    return new ProcessResult(executable, args, stdout.Finish(chars), stderr.Finish(chars),
                        BinaryPrimitives.ReadInt32BigEndian(buffer));
            }
        }
    }

    private sealed class OutputLines(Action<string>? callback, bool keepTail = false)
    {
        private readonly Decoder _decoder = Encoding.UTF8.GetDecoder();
        private readonly StringBuilder _line = new();
        private readonly StringBuilder _output = new();
        private bool _afterCr;

        public void Append(ReadOnlySpan<byte> bytes, Span<char> chars, bool flush = false)
        {
            var count = _decoder.GetChars(bytes, chars, flush);
            foreach (var c in chars[..count])
            {
                if (c == '\r' || (c == '\n' && !_afterCr))
                    EmitLine();
                else if (c != '\n')
                    _line.Append(c);
                _afterCr = c == '\r';
            }
        }

        private void EmitLine()
        {
            var line = _line.ToString();
            _line.Clear();
            // 批量进度逐行通知，只保留末尾的诊断，避免大清单积累全部进度文本。
            if (keepTail && _output.Length > ChunkSize)
                _output.Remove(0, _output.Length - ChunkSize / 2);
            _output.AppendLine(line);
            callback?.Invoke(line);
        }

        public string Finish(Span<char> chars)
        {
            Append([], chars, flush: true);
            if (_line.Length != 0)
                EmitLine();
            return _output.ToString().TrimEnd();
        }
    }

    public ValueTask DisposeAsync()
    {
        // 在调用方上下文中同步还原 AsyncLocal，异步清理只负责进程。
        if (ReferenceEquals(Current.Value, this))
            Current.Value = _parent;
        lock (_closing)
        {
            return new ValueTask(_disposal ??= DisposeCoreAsync());
        }
    }

    private async Task DisposeCoreAsync()
    {
        _closing.Cancel();
        await _serial.WaitAsync().ConfigureAwait(false);
        try
        {
            await StopAsync(graceful: true).ConfigureAwait(false);
        }
        finally
        {
            _closing.Dispose();
            _serial.Release();
        }
    }

    private async Task StopAsync(bool graceful)
    {
        if (_process is not { } process)
            return;
        _process = null;
        using (process)
        using (process.StandardInput)
        using (process.StandardOutput)
        using (process.StandardError)
        {
            if (graceful)
            {
                process.StandardInput.Close();
                if (await WaitForExitAsync(process, TimeSpan.FromSeconds(1)).ConfigureAwait(false))
                    return;
            }

            ProcessRunner.TryKillTree(process);
            await WaitForExitAsync(process, TimeSpan.FromSeconds(2)).ConfigureAwait(false);
        }
    }

    private async Task<bool> WaitForExitAsync(Process process, TimeSpan budget)
    {
        using var timeout = new CancellationTokenSource(budget);
        try
        {
            await process.WaitForExitAsync(timeout.Token).ConfigureAwait(false);
            if (_sshErrors is { } errors)
                await errors.WaitAsync(timeout.Token).ConfigureAwait(false);
            return true;
        }
        catch (OperationCanceledException)
        {
            return false;
        }
        catch (IOException)
        {
            return true;
        }
    }

    // 请求是两个大端长度（命令、标准输入）和对应字节。应答帧分别携带输出、错误或退出码。
    // 标准输入暂存到匿名文件，避免命令阻塞时互等管道，也避免在远端内存中保留整份清单。
    private const string WorkerScript = """
        import os, pwd, selectors, signal, struct, subprocess, sys, tempfile, threading

        source = sys.stdin.buffer
        output = sys.stdout.buffer
        shell = pwd.getpwuid(os.getuid()).pw_shell or '/bin/sh'

        def frame(kind, data):
            output.write(struct.pack('>BI', kind, len(data)))
            output.write(data)

        def exact(size):
            data = source.read(size)
            if len(data) != size:
                raise EOFError()
            return data

        def pipe_input(child, remaining):
            try:
                if remaining:
                    child.stdin.write(struct.pack('>I',remaining))
                    child.stdin.write(exact(remaining))
                    child.stdin.flush()
                while True:
                    length,=struct.unpack('>I',exact(4))
                    if not length: break
                    if length>65536: raise EOFError()
                    data=exact(length)
                    try:
                        child.stdin.write(data)
                        child.stdin.flush()
                    except BrokenPipeError:
                        pass
            except BaseException:
                try: os.killpg(child.pid,signal.SIGKILL)
                except ProcessLookupError: pass
                os._exit(1)
            finally:
                try: child.stdin.close()
                except BrokenPipeError: pass

        def execute(command, stdin, manifest=None):
            with subprocess.Popen([os.path.basename(shell), '-c', command], executable=shell,
                                  stdin=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  start_new_session=True) as child, selectors.DefaultSelector() as poll:
                poll.register(child.stdout, selectors.EVENT_READ, 1)
                poll.register(child.stderr, selectors.EVENT_READ, 2)
                if manifest is None:
                    poll.register(source, selectors.EVENT_READ, 0)
                else:
                    sender=threading.Thread(target=pipe_input,args=(child,manifest))
                    sender.start()
                try:
                    while len(poll.get_map()) > int(manifest is None) or child.poll() is None:
                        for key, _ in poll.select(0.01 if len(poll.get_map())==int(manifest is None) else 0.25):
                            if key.data == 0:
                                raise EOFError()
                            data = os.read(key.fd, 65536)
                            if data:
                                frame(key.data, data)
                            else:
                                poll.unregister(key.fileobj)
                                if manifest is not None and key.data==1: frame(4,b'0')
                    code = child.wait()
                    if manifest is not None: sender.join()
                    frame(3, struct.pack('>i', code if code >= 0 else 128 - code))
                except BaseException:
                    # SSH 断开时终止当前命令组，包含 shell 启动的子进程。
                    try:
                        os.killpg(child.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    raise

        output.write(b'SSY1')
        try:
            while True:
                size, remaining = struct.unpack('>iI', exact(8))
                if size<0:
                    execute(exact(-size),subprocess.PIPE,remaining)
                    continue
                command = exact(size)
                if not remaining:
                    execute(command, subprocess.DEVNULL)
                    continue
                with tempfile.TemporaryFile() as stdin:
                    while remaining:
                        part = exact(min(remaining, 65536))
                        stdin.write(part)
                        remaining -= len(part)
                    stdin.seek(0)
                    execute(command, stdin)
        except (EOFError, BrokenPipeError):
            pass
        """;
}
