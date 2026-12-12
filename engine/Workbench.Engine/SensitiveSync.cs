using ServerSync.Core.Git;
using ServerSync.Core.Models;
using ServerSync.Core.Safety;

internal static partial class Program
{
    static bool IsSensitivePath(string path) => path.Split('/').Any(name =>
        Workspace.DefaultSensitivePatterns.Any(pattern => DeleteGuard.MatchesGlob(pattern,name)));

    static HashSet<string> ConfirmSensitive(Preview preview, IEnumerable<string> approved)
    {
        var allowed = approved.ToHashSet(StringComparer.Ordinal);
        if (!allowed.IsSubsetOf(preview.Sensitive))
            throw new ArgumentException("只能放行本次预览中的敏感文件");
        return allowed;
    }

    static HashSet<string> SensitiveSelection(Dictionary<string,Entry> local, Dictionary<string,Entry> remote,
        HashSet<string> approved)
    {
        var included = new HashSet<string>(StringComparer.Ordinal);
        foreach (var path in approved)
        {
            // 放行仅限列出的普通文件。目录只作为该文件的父级参与同步。
            var a=local.GetValueOrDefault(path);
            var b=remote.GetValueOrDefault(path);
            if (a?.IsDir==true || b?.IsDir==true)
                throw new IOException("敏感路径存在文件与目录类型冲突："+path);
            included.Add(path);
            for (var slash=path.LastIndexOf('/'); slash>=0; slash=path.LastIndexOf('/',slash-1))
                included.Add(path[..slash]);
        }
        return included;
    }

    static Dictionary<string,string[]> ProtectedDirectoryDeletes(Preview preview)
    {
        var directories=preview.Changes.Where(c=>c.IsDir && c.Kind==ChangeKind.Delete)
            .ToDictionary(c=>c.Path,_=>new List<string>(),StringComparer.Ordinal);
        var protectedParents=new HashSet<string>(StringComparer.Ordinal);
        foreach (var path in preview.ProtectedSensitive)
            for (var slash=path.LastIndexOf('/'); slash>=0; slash=path.LastIndexOf('/',slash-1))
                protectedParents.Add(path[..slash]);
        // 非空敏感目录的放行状态由最深的受保护条目决定。
        foreach (var leaf in preview.ProtectedSensitive.Where(path=>!protectedParents.Contains(path)))
        {
            if (directories.TryGetValue(leaf,out var ownDependencies)) ownDependencies.Add(leaf);
            for (var slash=leaf.LastIndexOf('/'); slash>=0; slash=leaf.LastIndexOf('/',slash-1))
                if (directories.TryGetValue(leaf[..slash],out var dependencies)) dependencies.Add(leaf);
        }
        return directories.Where(pair=>pair.Value.Count>0)
            .ToDictionary(pair=>pair.Key,pair=>pair.Value.Order(StringComparer.Ordinal).ToArray(),StringComparer.Ordinal);
    }

    static Preview SelectSensitive(ChangeFlow flow, Preview preview, HashSet<string> approved)
    {
        var included=SensitiveSelection(preview.Local,preview.Remote,approved);
        var skipped=preview.ProtectedSensitive.Where(path=>!included.Contains(path)).ToHashSet(StringComparer.Ordinal);
        var protectedParents=new HashSet<string>(StringComparer.Ordinal);
        foreach (var path in skipped)
            for (var slash=path.LastIndexOf('/'); slash>=0; slash=path.LastIndexOf('/',slash-1))
                protectedParents.Add(path[..slash]);

        var local=preview.Local.Where(p=>!skipped.Contains(p.Key)).ToDictionary(StringComparer.Ordinal);
        var remote=preview.Remote.Where(p=>!skipped.Contains(p.Key)).ToDictionary(StringComparer.Ordinal);
        var upload=flow==ChangeFlow.LocalToRemote;
        var source=upload?local:remote;
        var target=upload?remote:local;
        var sourceGit=upload?preview.Git.Local:preview.Git.Remote;
        var targetGit=upload?preview.Git.Remote:preview.Git.Local;
        var changes=preview.Changes.Where(c=>!skipped.Contains(c.Path) &&
            !(c.IsDir && c.Kind==ChangeKind.Delete && protectedParents.Contains(c.Path))).ToArray();
        var bootstrap=target.Count==0 && !targetGit.IsRepository;
        return preview with
        {
            Local=local, Remote=remote, Changes=changes, Bootstrap=bootstrap, ProtectedDirectories=protectedParents,
            BlockedReason=source.Count==0 && changes.Any(change=>change.Kind==ChangeKind.Delete) ? "来源目录为空，已停止同步，请核对两端路径。" :
                bootstrap?null:GitHistoryBridge.DirectionalBlock(upload,sourceGit,targetGit,preview.SourceRefs,preview.TargetRefs),
            NeedsOverwrite=preview.NeedsOverwrite.Intersect(changes.Select(c=>c.Path),StringComparer.Ordinal).ToArray()
        };
    }
}
