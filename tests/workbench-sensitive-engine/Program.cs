using System.Reflection;
using ServerSync.Core.Git;
using ServerSync.Core.Models;
using ServerSync.Core.Scanning;

var engine = Assembly.Load("Workbench.Engine").GetType("Program")!;
const BindingFlags StaticPrivate = BindingFlags.Static | BindingFlags.NonPublic;
var previewType = engine.GetNestedType("Preview", BindingFlags.NonPublic)!;
var select = engine.GetMethod("SelectSensitive", StaticPrivate)!;
var dependencies = engine.GetMethod("ProtectedDirectoryDeletes", StaticPrivate)!;
var confirm = engine.GetMethod("ConfirmSensitive", StaticPrivate)!;
var isSensitive = engine.GetMethod("IsSensitivePath", StaticPrivate)!;

void Check(bool passed, string message)
{
    if (!passed) throw new InvalidOperationException(message);
}

bool Sensitive(string path) => (bool)isSensitive.Invoke(null, [path])!;
Check(Sensitive("nested/.ENV.local"), "大小写混合的环境文件应受保护");
Check(Sensitive("nested/Credentials-team/selected.txt"), "敏感目录的后代应受保护");
Check(Sensitive("nested/cert.PEM") && Sensitive("id_ed25519"), "密钥和证书应受保护");
Check(!Sensitive("nested/environment.txt"), "普通文件不应受敏感规则限制");

foreach (var flow in new[] { ChangeFlow.LocalToRemote, ChangeFlow.RemoteToLocal })
{
    var src = new Dictionary<string,Entry>
    {
        ["keep.txt"] = new("keep.txt",false,1,0),
        ["credentials-team"] = new("credentials-team",true,0,0),
        ["credentials-team/selected.txt"] = new("credentials-team/selected.txt",false,1,0),
        ["credentials-team/other.txt"] = new("credentials-team/other.txt",false,1,0)
    };
    var dst = new Dictionary<string,Entry>
    {
        ["old.txt"] = new("old.txt",false,1,0),
        ["private"] = new("private",true,0,0),
        ["private/.ENV"] = new("private/.ENV",false,1,0),
        ["credentials-empty"] = new("credentials-empty",true,0,0)
    };
    var changes = new DiffScanner(new()).PlanMirror(src,dst,flow).Changes;
    var git = new GitRepositoryState(false,"","",false,false,false);
    var preview = Activator.CreateInstance(previewType,"token",false,changes,
        new GitHistoryProbeResult(git,git),new SortedDictionary<string,string>(),new SortedDictionary<string,string>())!;
    void Set(string name, object value) => previewType.GetProperty(name)!.SetValue(preview,value);
    Set("Local",flow==ChangeFlow.LocalToRemote ? src : dst);
    Set("Remote",flow==ChangeFlow.LocalToRemote ? dst : src);
    Set("ProtectedSensitive",src.Keys.Concat(dst.Keys).Where(Sensitive).ToArray());
    Set("Sensitive",changes.Where(change=>!change.IsDir && Sensitive(change.Path)).Select(change=>change.Path).ToArray());

    FileChange[] Selected(params string[] paths)
    {
        var approved = confirm.Invoke(null,[preview,paths]);
        var filtered = select.Invoke(null,[flow,preview,approved]);
        return (FileChange[])previewType.GetProperty("Changes")!.GetValue(filtered)!;
    }

    var directoryDeletes = (Dictionary<string,string[]>)dependencies.Invoke(null,[preview])!;
    Check(directoryDeletes["private"].SequenceEqual(new[]{"private/.ENV"}) &&
        directoryDeletes["credentials-empty"].SequenceEqual(new[]{"credentials-empty"}),
        "预览可区分须放行文件的父目录与始终保留的空敏感目录");

    var skipped = Selected();
    Check(skipped.Select(change=>change.Path).Order().SequenceEqual(new[]{"keep.txt","old.txt"}), "默认仅同步普通变更");
    Check(skipped.Single(change=>change.Kind==ChangeKind.Delete).Flow==flow, "仅沿选定方向删除目标项");

    var permitted = Selected("credentials-team/selected.txt");
    Check(permitted.Any(change=>change.Path=="credentials-team/selected.txt") &&
        permitted.Any(change=>change.Path=="credentials-team") &&
        permitted.All(change=>change.Path!="credentials-team/other.txt"), "单项放行只打开该文件及必要父目录");
    Check(Selected().Length==skipped.Length, "单次放行不会修改原预览");
    Check(Selected("private/.ENV").Count(change=>change.Kind==ChangeKind.Delete)==3,
        "显式放行后敏感目标文件及其空父目录进入删除清单");

    foreach (var invalid in new[]{"../private/.ENV","private/.env","credentials-team","credentials-team/*","keep.txt"})
    {
        try
        {
            Selected(invalid);
            throw new InvalidOperationException("错误接受了预览外的放行项："+invalid);
        }
        catch (TargetInvocationException error) when (error.InnerException is ArgumentException) { }
    }
}
Console.WriteLine("双向敏感路径筛选与删除保护测试通过。");
