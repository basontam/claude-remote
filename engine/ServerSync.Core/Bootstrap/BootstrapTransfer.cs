using System.Diagnostics;
using System.Text;
using ServerSync.Core.Platform;

namespace ServerSync.Core.Bootstrap;

/// <summary>首包二进制管道：持续排空错误流，异常或取消时结束子进程。</summary>
internal static class BootstrapTransfer
{
    internal sealed record PipeResult(int ProducerExitCode, string ProducerError,
        int ConsumerExitCode, string ConsumerError, long Bytes, IOException? PumpError);

    internal static ProcessStartInfo SshStartInfo(string ssh, string host, string command)
    {
        var info = new ProcessStartInfo(ssh)
        {
            WorkingDirectory = AppContext.BaseDirectory,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
            StandardErrorEncoding = Encoding.UTF8,
        };
        foreach (var arg in MacSyncConnection.Options) info.ArgumentList.Add(arg);
        foreach (var arg in new[] { "-T", "-o", "BatchMode=yes", "-o", "Compression=no",
                     "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15",
                     "-o", "ServerAliveCountMax=3", "--", host, command })
        {
            info.ArgumentList.Add(arg);
        }

        return info;
    }

    internal static async Task<PipeResult> RunPipeAsync(
        ProcessStartInfo producerInfo, ProcessStartInfo consumerInfo,
        IProgress<BootstrapProgress>? progress, CancellationToken ct,
        TimeSpan? idleTimeout = null)
    {
        using var producer = new Process { StartInfo = producerInfo };
        using var consumer = new Process { StartInfo = consumerInfo };
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        using var registration = timeout.Token.Register(() => { Stop(producer); Stop(consumer); });
        try
        {
            timeout.Token.ThrowIfCancellationRequested();
            producer.Start();
            var producerError = producer.StandardError.ReadToEndAsync();
            consumer.Start();
            var consumerError = consumer.StandardError.ReadToEndAsync();
            var consumerOutput = consumer.StandardOutput.BaseStream.CopyToAsync(Stream.Null);
            IOException? pumpError = null;
            long bytes = 0;
            try
            {
                bytes = await CopyAsync(producer.StandardOutput.BaseStream,
                    consumer.StandardInput.BaseStream, 0, progress, timeout,
                    idleTimeout ?? TimeSpan.FromMinutes(2)).ConfigureAwait(false);
            }
            catch (IOException ex)
            {
                pumpError = ex;
                // 解压器提前退出时停止生产端，否则远端仍可能继续打包。
                Stop(producer);
            }
            finally
            {
                try { consumer.StandardInput.Close(); }
                catch (IOException) { }
            }

            await Task.WhenAll(producer.WaitForExitAsync(timeout.Token),
                consumer.WaitForExitAsync(timeout.Token), consumerOutput).ConfigureAwait(false);
            return new PipeResult(producer.ExitCode, await producerError.ConfigureAwait(false),
                consumer.ExitCode, await consumerError.ConfigureAwait(false), bytes, pumpError);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new BootstrapException("TRANSFER_TIMEOUT", "首包传输连续两分钟没有进展，请检查网络、远端打包或本地磁盘");
        }
        finally
        {
            Stop(producer);
            Stop(consumer);
        }
    }

    internal static Task<long> DownloadAsync(ProcessStartInfo info, Stream target,
        long totalSize, IProgress<BootstrapProgress>? progress, CancellationToken ct,
        long offset = 0, Action<int>? moved = null) =>
        TransferAsync(info, target, totalSize, progress, ct, offset, moved, upload: false);

    internal static Task<long> UploadAsync(ProcessStartInfo info, Stream source,
        long totalSize, IProgress<BootstrapProgress>? progress, CancellationToken ct,
        long offset, Action<int> moved) =>
        TransferAsync(info, source, totalSize, progress, ct, offset, moved, upload: true);

    private static async Task<long> TransferAsync(ProcessStartInfo info, Stream file,
        long totalSize, IProgress<BootstrapProgress>? progress, CancellationToken ct,
        long offset, Action<int>? moved, bool upload)
    {
        info.RedirectStandardInput = upload;
        using var process = new Process { StartInfo = info };
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        using var registration = timeout.Token.Register(() => Stop(process));
        try
        {
            timeout.Token.ThrowIfCancellationRequested();
            process.Start();
            var error = process.StandardError.ReadToEndAsync();
            var output = upload ? process.StandardOutput.BaseStream.CopyToAsync(Stream.Null, timeout.Token) : Task.CompletedTask;
            var input = upload ? process.StandardInput.BaseStream : null;
            var bytes = 0L;
            IOException? pumpError = null;
            try
            {
                bytes = await CopyAsync(upload ? file : process.StandardOutput.BaseStream, input ?? file,
                    totalSize, progress, timeout, TimeSpan.FromMinutes(2), offset, moved).ConfigureAwait(false);
            }
            catch (IOException ex) when (upload)
            {
                // 远端拒绝写入时先取回 SSH 的退出原因，以区分权限、磁盘和网络错误。
                pumpError = ex;
            }
            finally
            {
                try { input?.Dispose(); }
                catch (IOException ex) { pumpError ??= ex; }
            }
            await Task.WhenAll(process.WaitForExitAsync(timeout.Token), output).ConfigureAwait(false);
            var detail = (await error.ConfigureAwait(false)).Trim();
            var direction = upload ? "上传" : "下载";
            if (process.ExitCode != 0)
                throw new BootstrapException(upload ? "UPLOAD" : "DOWNLOAD", $"{direction}压缩包失败（exit={process.ExitCode}）：{detail}");
            if (pumpError != null) throw pumpError;
            if (totalSize > 0 && bytes != totalSize)
                throw new BootstrapException("DOWNLOAD_SIZE", $"压缩包不完整：期望 {totalSize} 字节，本次传输 {bytes} 字节");
            return bytes;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new BootstrapException("TRANSFER_TIMEOUT", "压缩包传输连续两分钟没有进展");
        }
        finally { Stop(process); }
    }

    private static async Task<long> CopyAsync(Stream source, Stream target, long totalSize,
        IProgress<BootstrapProgress>? progress, CancellationTokenSource timeout, TimeSpan idleTimeout,
        long offset = 0, Action<int>? moved = null)
    {
        var buffer = new byte[256 * 1024];
        var watch = Stopwatch.StartNew();
        long bytes = 0;
        var lastReport = TimeSpan.Zero;
        void Report()
        {
            var total = totalSize > 0 ? $" / {(offset + totalSize) / 1048576.0:N1} MiB" : " MiB";
            progress?.Report(new BootstrapProgress(BootstrapPhase.Transferring,
                $"归档进度 {(offset + bytes) / 1048576.0:N1}{total}，本次 {bytes / 1048576.0 / Math.Max(0.01, watch.Elapsed.TotalSeconds):N1} MiB/s",
                offset + bytes, totalSize > 0 ? offset + totalSize : 0));
        }

        while (true)
        {
            timeout.CancelAfter(idleTimeout);
            var count = await source.ReadAsync(buffer, timeout.Token).ConfigureAwait(false);
            if (count == 0) { break; }
            if (totalSize > 0 && bytes + count > totalSize)
                throw new BootstrapException("ARCHIVE_LENGTH", "首包数据超过已确认的压缩包大小");
            await target.WriteAsync(buffer.AsMemory(0, count), timeout.Token).ConfigureAwait(false);
            bytes += count;
            moved?.Invoke(count);
            // 限制 UI 和日志更新频率，不为每个管道块投递一次消息。
            if (watch.Elapsed - lastReport >= TimeSpan.FromMilliseconds(250))
            {
                Report();
                lastReport = watch.Elapsed;
            }
        }

        Report();
        return bytes;
    }

    private static void Stop(Process process)
    {
        try { if (!process.HasExited) { process.Kill(entireProcessTree: true); } }
        catch (InvalidOperationException) { }
        catch (System.ComponentModel.Win32Exception) { }
    }
}
