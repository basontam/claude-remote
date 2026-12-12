using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;
using ServerSync.Core.Models;
using ServerSync.Core.Observability;
using ServerSync.Core.Platform;
using ServerSync.Core.Scanning;

namespace ServerSync.Core.Bootstrap;

/// <summary>只传输清单中的普通文件。每个方向一次 rsync，校验完成后再发布，绝不把删除交给 rsync。</summary>
public sealed class IncrementalStage(Workspace ws, Func<string,string> guard, Guid operation) : IAsyncDisposable
{
    readonly string name = ".serversync-tmp-" + Guid.NewGuid().ToString("N");
    readonly string batch = StateStore.NewTrashBatch(operation);
    readonly ProcessRunner runner = new();
    readonly string rsync = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory,"..","rsync","rsync.exe"));
    readonly string ssh = ToolLocator.FindSsh() ?? throw new IOException("未找到 SSH 客户端");
    string? remoteIdentity;
    CancellationToken operationToken;
    SafeFileHandle? localHandle;
    string LocalRoot => Path.Combine(ws.LocalPath,name);
    string RemoteRoot => WinPath.ToRemote(ws.RemotePath,name);

    async Task<string> Run(string command,CancellationToken ct,string? input=null)
    {
        var result=await runner.RunAsync(ssh,["-o","BatchMode=yes","--",ws.SshHost,guard(command)],
            TimeSpan.FromHours(2),ct:ct,standardInput:input);
        if(!result.Success)throw new IOException("批量同步失败："+result.Combined.Trim());
        return result.StdOut.Trim();
    }

    // 远端未部署 rsync 时，仅在尚未开始暂存前沿用旧传输。运行中失败不得再次投递。
    public async Task<bool> Available(CancellationToken ct) =>
        File.Exists(rsync) && await Run("if command -v rsync >/dev/null; then echo ok; fi",ct)=="ok";

    public async Task Prepare(FileChange[] files, Action<string,long> progress,CancellationToken ct)
    {
        operationToken=ct;
        long done=0;
        foreach(var upload in new[]{false,true})
        {
            var group=files.Where(f=>(f.Flow==ChangeFlow.LocalToRemote)==upload).ToArray();
            if(group.Length==0)continue;
            foreach(var f in group)
            {
                ct.ThrowIfCancellationRequested();
                if(f.IsExcluded || f.IsDir || f.Kind==ChangeKind.Delete || f.ExpectedSource?.Length!=64 ||
                    f.ExpectedTarget==null || f.Path.Contains('\\') || f.Path.Any(char.IsControl) ||
                    f.Path.Split('/').Any(p=>p is "" or "." or ".." or ".git" or ".serversync-trash") ||
                    WinPath.Validate(f.Path)!=null)
                    throw new IOException("批量传输清单无效："+f.Path);
                SyncDeletionExecutor.CheckLocal(Path.Combine(ws.LocalPath,f.Path),f.Path,ws.LocalPath,
                    upload ? f.ExpectedSource : f.ExpectedTarget);
            }
            if(upload)
            {
                remoteIdentity=await Run(BootstrapService.StageCommand(ws,name,"prepare-incremental",""),ct);
                if(!Regex.IsMatch(remoteIdentity,@"^\d+:\d+$"))throw new IOException("未能确认远端暂存目录身份");
            }
            else
            {
                Directory.CreateDirectory(ws.LocalPath);
                if(!BootstrapService.CreateDirectoryW(LocalRoot,IntPtr.Zero))throw new IOException("无法独占创建下载暂存目录");
                localHandle=BootstrapService.HoldDirectory(LocalRoot);
            }
            var size=group.Sum(f=>f.SourceBytes);
            var label=upload?"批量上传":"批量下载";
            progress($"{label} · {group.Length} 个文件",done);
            await Transfer(group,upload,bytes=>progress(label,done+Math.Min(size,bytes)),ct);
            done+=size;
            progress(label+"完成，正在校验",done);
            if(!upload)
                foreach(var f in group)
                {
                    ct.ThrowIfCancellationRequested();
                    SyncDeletionExecutor.CheckLocal(Path.Combine(LocalRoot,f.Path),f.Path,LocalRoot,f.ExpectedSource);
                }
        }
    }

    // Windows OpenSSH 不能直接使用 MSYS 的套接字。由引擎连接两个子进程的标准流，
    // 远端 rsync 只在固定目录工作；本地发送清单始终由 Windows 端提供。
    const string RemoteRsync = """"
        import os,sys,fcntl,stat,base64,subprocess,re
        root,identity=sys.argv[1:]
        upload=identity!='read'
        if upload and not re.fullmatch(r'\.serversync-tmp-[0-9a-f]{32}',os.path.basename(root)):
            sys.exit('无效的远端暂存目录')
        fd=os.open('/',os.O_DIRECTORY)
        for part in filter(None,root.split('/')):
            child=os.open(part,os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)
            os.close(fd)
            fd=child
        if upload:
            st=os.fstat(fd)
            if identity!=f'{st.st_dev}:{st.st_ino}' or st.st_uid!=os.geteuid() or stat.S_IMODE(st.st_mode) not in (0o700,0o2700):
                sys.exit('暂存目录已变化')
            fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
            os.umask(0o077)
        os.fchdir(fd)
        relay="""
            import os,sys,threading
            r,w=map(int,sys.argv[1:3])
            def pump(a,b):
                try:
                    while data:=os.read(a,65536):
                        while data:
                            data=data[os.write(b,data):]
                finally:
                    if a==r: os._exit(0)
            threading.Thread(target=pump,args=(r,1),daemon=True).start()
            pump(0,w)
        """
        import textwrap
        encoded=base64.b64encode(textwrap.dedent(relay).encode()).decode()
        a,b=os.dup(0),os.dup(1)
        shell="python3 -I -c 'import base64;exec(base64.b64decode(\""+encoded+"\"))' %d %d"%(a,b)
        args=['rsync','-tzR','--no-links','--no-implied-dirs','--timeout=90','--info=progress2','--no-human-readable','-e',shell]
        data=b''
        if not upload:
            args+=['--from0','--files-from=-']
            # 只读清单字节，不能让缓冲读取提前消费后续 rsync 握手。
            def exact(size):
                buf=bytearray()
                while len(buf)<size:
                    chunk=os.read(0,min(65536,size-len(buf)))
                    if not chunk: raise EOFError('不完整的清单')
                    buf.extend(chunk)
                return bytes(buf)
            size=int.from_bytes(exact(4),'big')
            data=exact(size)
            if not size or not data.endswith(b'\0'): sys.exit('不完整的下载清单')
        args+=['--','remote:./','./'] if upload else ['--','./','remote:./']
        sys.exit(subprocess.run(args,pass_fds=(a,b),input=data,stdout=sys.stderr).returncode)
        """";

    async Task Transfer(FileChange[] files,bool upload,Action<long> progress,CancellationToken ct)
    {
        var manifest=string.Join('\0',files.Select(f=>f.Path))+"\0";
        var q=RemoteScanner.ShellQuote;
        var command="python3 -I -c "+q(RemoteRsync)+" "+q(upload?RemoteRoot:ws.RemotePath)+" "+q(upload?remoteIdentity!:"read");
        var start=new ProcessStartInfo(rsync)
        {
            WorkingDirectory=upload?ws.LocalPath:LocalRoot,UseShellExecute=false,CreateNoWindow=true,
            RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true,StandardErrorEncoding=Encoding.UTF8
        };
        start.Environment["LC_ALL"]="C.UTF-8";
        start.ArgumentList.Add("--server");
        string? list=null;
        if(upload)
        {
            list=Path.GetTempFileName();
            start.ArgumentList.Add("--sender");
            start.ArgumentList.Add("--from0");
            var posix=list.Replace('\\','/');
            if(posix[1]==':')posix="/cygdrive/"+char.ToLowerInvariant(posix[0])+posix[2..];
            start.ArgumentList.Add("--files-from="+posix);
        }
        foreach(var arg in new[]{"-tRze.LsfxCIvu","--timeout=90","--no-implied-dirs",".","./"})
            start.ArgumentList.Add(arg);
        try
        {
            if(list!=null)await File.WriteAllTextAsync(list,manifest,ct);
            using var local=Process.Start(start)??throw new IOException("无法启动本地 rsync");
            using var input=local.StandardInput;
            using var output=local.StandardOutput;
            using var error=local.StandardError;
            var errors=error.ReadToEndAsync();
            var timer=Stopwatch.StartNew();
            void Report(string line)
            {
                if(timer.ElapsedMilliseconds<120 || !line.Contains('%'))return;
                if(long.TryParse(line.TrimStart().Split(' ',2)[0],out var n))
                {
                    progress(n);
                    timer.Restart();
                }
            }
            try
            {
                var result=await SyncConnection.ExchangeAsync(ws.SshHost,ssh,command,local,upload?null:manifest,Report,ct);
                await local.WaitForExitAsync(ct);
                if(local.ExitCode!=0 || !result.Success)
                    throw new IOException($"rsync 批量传输失败（{local.ExitCode}/{result.ExitCode}）：{await errors} {result.StdErr.Trim()}");
            }
            finally { if(!local.HasExited)ProcessRunner.TryKillTree(local); }
        }
        finally { if(list!=null)File.Delete(list); }
    }

    public void PublishDownload(FileChange item,StateStore store) =>
        SyncDeletionExecutor.PublishDownload(ws,item,batch,store,Path.Combine(LocalRoot,item.Path));

    // 先核对整批暂存内容和原目标，再在每次原子替换前复核；绝不从网络回传的路径决定本机写入位置。
    const string Publish = """
        import sys,json,stat,fcntl,shutil
        root,name,identity,trash,items=json.load(sys.stdin)
        flags=os.O_DIRECTORY|os.O_NOFOLLOW|os.O_RDONLY
        def folder(base,rel,create=False):
            fd=os.open(base,flags)
            try:
                for part in filter(None,rel.split('/')):
                    if part in ('.','..'): raise ValueError('目录无效')
                    if create:
                        try: os.mkdir(part,0o700,dir_fd=fd)
                        except FileExistsError: pass
                    other=os.open(part,flags,dir_fd=fd)
                    os.close(fd)
                    fd=other
                return fd
            except:
                os.close(fd)
                raise
        project=folder('/',root)
        os.fchdir(project)
        stage=folder('.',name)
        st=os.fstat(stage)
        if identity!=f'{st.st_dev}:{st.st_ino}' or st.st_uid!=os.geteuid() or stat.S_IMODE(st.st_mode) not in (0o700,0o2700):
            raise ValueError('远端暂存目录已变化')
        fcntl.flock(stage,fcntl.LOCK_EX|fcntl.LOCK_NB)
        def verify(base,path,expected,text):
            parent,_,leaf=path.rpartition('/')
            try: fd=folder(base,parent)
            except FileNotFoundError:
                if expected=='missing': return
                raise
            try:
                dest=f'/proc/self/fd/{fd}/{leaf}'
                if expected=='missing':
                    if not os.path.lexists(dest): return
                elif file_digest(base,dest,text)==expected: return
                raise ValueError('文件已变化，请重新预览：'+path)
            finally: os.close(fd)
        for path,source,target,text in items:
            verify(name,path,source,text)
            verify('.',path,target,text)
        if trash:
            os.close(folder('.',trash,True))
            try:
                with open('.serversync-trash/.gitignore','x') as f: f.write('*\n')
            except FileExistsError: pass
        for path,source,target,text in items:
            parent,_,leaf=path.rpartition('/')
            src=folder(name,parent)
            dst=folder('.',parent,True)
            try:
                verify('.',path,target,text)
                if target=='missing':
                    os.link(leaf,leaf,src_dir_fd=src,dst_dir_fd=dst,follow_symlinks=False)
                    os.unlink(leaf,dir_fd=src)
                else:
                    previous=os.stat(leaf,dir_fd=dst,follow_symlinks=False)
                    if not stat.S_ISREG(previous.st_mode): raise ValueError('目标类型已变化：'+path)
                    os.chmod(leaf,previous.st_mode&0o777,dir_fd=src)
                    if trash:
                        backup=folder(trash,parent,True)
                        try:
                            with open(f'/proc/self/fd/{dst}/{leaf}','rb') as old, open(f'/proc/self/fd/{backup}/{leaf}','xb') as saved:
                                shutil.copyfileobj(old,saved,1048576)
                            os.chmod(leaf,previous.st_mode&0o777,dir_fd=backup)
                            os.utime(leaf,ns=(previous.st_atime_ns,previous.st_mtime_ns),dir_fd=backup)
                        finally: os.close(backup)
                        verify('.',path,target,text)
                    os.replace(leaf,leaf,src_dir_fd=src,dst_dir_fd=dst)
            finally:
                os.close(src)
                os.close(dst)
        print(len(items))
        """;

    public async Task PublishUploads(FileChange[] files,StateStore store,CancellationToken ct)
    {
        if(files.Length==0)return;
        var trash=ws.Options.UseTrash?".serversync-trash/"+batch:"";
        var entries=files.Select(f=>new object?[]{f.Path,f.ExpectedSource,f.ExpectedTarget,ContentHasher.ShouldNormalizeLineEndings(f.Path)});
        var input=JsonSerializer.Serialize(new object?[]{ws.RemotePath,name,remoteIdentity,trash,entries});
        var reply=await Run("python3 -I -c "+RemoteScanner.ShellQuote(ContentHasher.PythonFileDigest+"\n"+Publish),ct,input);
        if(!int.TryParse(reply,out var count) || count!=files.Length)throw new IOException("批量上传回执不完整，请重新预览");
        if(ws.Options.UseTrash)
            foreach(var f in files.Where(f=>f.ExpectedTarget!="missing"))
                store.RecordTrash(ws.Id,batch,Endpoint.Remote,f.Path,trash+"/"+f.Path,false,f.TargetBytes,ws.Options.TrashRetentionDays);
    }

    public async ValueTask DisposeAsync()
    {
        if(localHandle!=null)
        {
            using(localHandle)
            {
                if((File.GetAttributes(LocalRoot)&FileAttributes.ReparsePoint)!=0)throw new IOException("本地暂存目录已变化");
                foreach(var item in new DirectoryInfo(LocalRoot).EnumerateFileSystemInfos())
                {
                    if(item is DirectoryInfo child)child.Delete(true);
                    else item.Delete();
                }
            }
            Directory.Delete(LocalRoot);
        }
        if(remoteIdentity==null)return;
        var cleanup=BootstrapService.StageCommand(ws,name,"clean",remoteIdentity);
        if(!operationToken.IsCancellationRequested && !SyncConnection.Interrupted)
        {
            await Run(cleanup,CancellationToken.None);
            return;
        }
        // 取消会关闭命令连接和项目锁。仅允许按已核对的设备号、inode 与私有目录名清理本次暂存，不重试发布。
        var result=await runner.RunAsync(ssh,["-o","BatchMode=yes","-o","ConnectTimeout=8","--",ws.SshHost,cleanup],
            TimeSpan.FromSeconds(15),waitForSshSlot:false);
        if(!result.Success)throw new IOException("同步已中断，远端暂存未清理："+RemoteRoot+" "+result.Combined.Trim());
    }
}
