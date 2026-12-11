using System.Diagnostics;
using ServerSync.Core.Bootstrap;

namespace ServerSync.Core.Platform;

/// <summary>Private OpenSSH multiplexing for one engine request, including its remote project lock.</summary>
public sealed class MacSyncConnection : IAsyncDisposable
{
    static readonly AsyncLocal<MacSyncConnection?> Current = new();
    readonly string host;
    readonly string directory;
    readonly string socket;

    MacSyncConnection(string host)
    {
        this.host=host;
        var name="cr-ssh-"+Guid.NewGuid().ToString("N")[..12];
        using var parent=MacDirectory.Open("/private/tmp");
        if(!MacDirectory.CreateChild(parent,name))throw new IOException("无法创建同步连接目录");
        directory=Path.Combine("/private/tmp",name);
        socket=Path.Combine(directory,"s-%C");
    }

    public static MacSyncConnection? Begin(string host)
    {
        if(!OperatingSystem.IsMacOS())return null;
        return Current.Value=new MacSyncConnection(host);
    }

    public static string? Socket => Current.Value?.socket;
    public static string ManifestDirectory => Current.Value?.directory ?? throw new IOException("缺少同步连接上下文");

    public static string[] Options => Current.Value is {} scope
        ? ["-o","ControlMaster=auto","-o","ControlPersist=15","-o","ControlPath="+scope.socket] : [];

    public async ValueTask DisposeAsync()
    {
        Current.Value=null;
        try
        {
            if(!Directory.EnumerateFileSystemEntries(directory).Any())return;
            var psi=new ProcessStartInfo("/usr/bin/ssh"){UseShellExecute=false,RedirectStandardError=true,RedirectStandardOutput=true};
            foreach(var arg in new[]{"-S",socket,"-O","exit","--",host})psi.ArgumentList.Add(arg);
            using var child=Process.Start(psi);
            if(child!=null)
            {
                using var timeout=new CancellationTokenSource(TimeSpan.FromSeconds(3));
                try{await child.WaitForExitAsync(timeout.Token);}
                catch(OperationCanceledException){if(!child.HasExited)child.Kill();}
            }
        }
        finally{Directory.Delete(directory,true);}
    }
}
