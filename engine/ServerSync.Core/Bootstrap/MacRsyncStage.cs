using Microsoft.Win32.SafeHandles;
using System.Text.Json;
using ServerSync.Core.Models;
using ServerSync.Core.Platform;
using ServerSync.Core.Scanning;

namespace ServerSync.Core.Bootstrap;

/// <summary>One rsync transfer per direction. Only the inspected list is staged; the caller owns publication.</summary>
public sealed class MacRsyncStage : IAsyncDisposable
{
    readonly Workspace workspace;
    readonly bool upload;
    readonly Func<string,string> guard;
    readonly string name = ".serversync-tmp-" + Guid.NewGuid().ToString("N");
    string? remoteIdentity;
    SafeFileHandle? localHandle;

    MacRsyncStage(Workspace workspace,bool upload,Func<string,string> guard)
    {
        this.workspace=workspace;
        this.upload=upload;
        this.guard=guard;
    }

    public string Root => upload ? WinPath.ToRemote(workspace.RemotePath,name) : Path.Combine(workspace.LocalPath,name);

    public static async Task<MacRsyncStage?> PrepareAsync(Workspace ws,bool upload,IReadOnlyList<FileChange> changes,
        Func<string,string> guard,Action<string,long,long> progress,CancellationToken ct,bool automatic=false)
    {
        if (!OperatingSystem.IsMacOS()) return null;
        var files=changes.Where(c=>!c.IsExcluded && !c.IsDir && c.Kind!=ChangeKind.Delete &&
            (c.Flow==ChangeFlow.LocalToRemote)==upload).ToArray();
        if(files.Length==0)return null;
        var stage=new MacRsyncStage(ws,upload,guard);
        try
        {
            if(upload)stage.remoteIdentity=await stage.Remote("prepare-incremental",ct);
            else
            {
                using var parent=MacDirectory.Open(ws.LocalPath);
                if(!MacDirectory.CreateChild(parent,stage.name))throw new IOException("无法独占创建 rsync 暂存目录");
                stage.localHandle=MacDirectory.Open(stage.Root);
            }
            await TransferAsync(ws,upload,stage.Root,files.Select(c=>c.Path).ToArray(),
                files.Sum(c=>c.SourceBytes),progress,ct,stage.remoteIdentity,incremental:true,automatic:automatic);
            return stage;
        }
        catch
        {
            await stage.DisposeAsync();
            throw;
        }
    }

    internal static async Task TransferAsync(Workspace ws,bool upload,string stage,IReadOnlyList<string> paths,long totalBytes,
        Action<string,long,long> progress,CancellationToken ct,string? remoteIdentity=null,bool incremental=false,bool automatic=false)
    {
        foreach(var path in paths)
            if(string.IsNullOrEmpty(path) || path[0]=='/' || path.Any(char.IsControl) ||
                path.Split('/').Any(p=>p is "" or "." or ".."))
                throw new IOException("同步清单路径无效："+path);
        var list=Path.Combine(MacSyncConnection.ManifestDirectory,Guid.NewGuid().ToString("N")+".paths");
        try
        {
            await File.WriteAllTextAsync(list,string.Join('\0',paths)+"\0",ct);
            var message=automatic?"ServerSync 正在下载并校验变更":"ServerSync 正在传输已确认的文件";
            progress(message,0,totalBytes);
            await Native(ws,automatic?"automatic":"transfer",upload,ct,stage,list,remoteIdentity,incremental,
                row=>{
                    if(!row.TryGetProperty("file",out var file))return;
                    progress(file.GetString()??message,Math.Min(totalBytes,row.GetProperty("done").GetInt64()),totalBytes);
                });
            progress(message,totalBytes,totalBytes);
        }
        finally{File.Delete(list);}
    }

    public static async Task<JsonElement> Native(Workspace ws,string operation,bool upload,CancellationToken ct,
        string? stage=null,string? list=null,string? identity=null,bool incremental=false,Action<JsonElement>? progress=null,string[]? approvedPaths=null)
    {
        var request=JsonSerializer.Serialize(new {operation,host=ws.SshHost,local=ws.LocalPath,remote=ws.RemotePath,
            stage,list,identity,incremental,upload,approvedPaths,
            rules=operation is "preview" or "manual" ? null : Workspace.BuildEffectiveExcludeRules(ws.ExcludeRules),
            socket=MacSyncConnection.Socket});
        var helper=Path.Combine(AppContext.BaseDirectory,"serversync-native");
        var result=await new ProcessRunner().RunAsync(helper,[],TimeSpan.FromHours(2),ct:ct,standardInput:request,
            onOutputLine:line=>{
                if(progress==null || !line.StartsWith('{'))return;
                try { using var doc=JsonDocument.Parse(line);progress(doc.RootElement); }
                catch(JsonException){ /* Non-protocol diagnostics are handled by the final exit status. */ }
            });
        if(!result.Success)throw new IOException("ServerSync 同步失败："+result.StdErr.Trim());
        return JsonSerializer.Deserialize<JsonElement>(result.StdOut.Split('\n')[^1]);
    }

    async Task<string> Remote(string op,CancellationToken ct)
    {
        var cmd=BootstrapService.StageCommand(workspace,name,op,remoteIdentity??"");
        var r=await new ProcessRunner().RunAsync(ToolLocator.FindSsh()??"/usr/bin/ssh",
            ["-o","BatchMode=yes","--",workspace.SshHost,guard(cmd)],TimeSpan.FromMinutes(2),ct:ct);
        if(!r.Success)throw new IOException("远端 rsync 暂存目录操作失败："+r.Combined);
        return r.StdOut.Trim();
    }

    public async ValueTask DisposeAsync()
    {
        if(remoteIdentity!=null)await Remote("clean",CancellationToken.None);
        if(localHandle!=null)
        {
            using(localHandle)
            {
                MacDirectory.CheckPath(localHandle,Root);
                Directory.Delete(Root,true);
            }
        }
    }
}
