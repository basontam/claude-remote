# Windows x64 rsync 运行时

在仓库根目录运行：

```powershell
npm run prepare:rsync
```

需要 Windows x64、Node.js 22.12 或更新版本、支持 Zstandard 的 Windows 自带 `tar.exe`。脚本从 MSYS2 官方主仓库或官方镜像下载锁定的包，先按官方包页面公布的 SHA256 校验，再提取指定文件。个别许可取自官方源码归档，源码归档 SHA256 以下载时验证的具体文件为准。版本、包名和摘要均见 [prepare-rsync.lock.json](prepare-rsync.lock.json)。

开发构建从 `dist/rsync/rsync.exe` 启动。分发构建通过 `extraResources` 将整个目录放入 `resources/rsync`，与 `resources/engine` 同级。部署时保留 `rsync.exe`、同目录的 10 个 DLL、`LICENSE`、`licenses/` 和 `SOURCES.md`。发布时应保留源码清单指向的对应归档，以便在官方仓库清理旧版本后继续提供源码。

## 客户端实际传输路径

手动同步和后台同步都由 Workbench.Engine 调用 ServerSync.Core。每次操作通过 Windows 系统 SSH 复用一条命令连接，批量上传、下载各使用一次 rsync。项目锁、首包归档和 Git 对象传输保留各自的通道。双方缺少 rsync 时，在暂存开始前回退到原来的逐文件传输。传输中断不自动重放写入。

本地 rsync 以服务端参数运行，通过标准输入输出与远端 rsync 交换数据，不监听端口。上传清单写入本地临时文件，下载清单在握手前发送。接收端在项目内独占创建暂存目录，校验文件后按计划发布。删除仍走独立检查和回收流程。

## 验证

- 离线运行 `dotnet run --project tests/serversync-connection` 和 `dotnet run --project tests/workbench-sensitive-engine`。
- 真实联调前构建引擎与 rsync，使用 `py -3 tests/windows_sync_batch_live.py --host <测试主机别名> --background --cancel`。主机需有 Python 3、rsync 和可写的 /tmp。脚本仅在随机创建的测试目录写入并清理测试数据，覆盖预览失效、双向批量传输、取消重试、敏感文件保护和后台同步。

## .NET 本地调用示例

- 使用绝对可执行文件路径。将 `UseShellExecute` 设为 `false`，用 `ArgumentList` 逐项传参。空格和中文由 .NET 传递，每个路径参数按原样加入即可。
- 将子进程的 `LC_ALL` 设为 `C.UTF-8`。开启 `RedirectStandardInput`，通过 `StandardInput.BaseStream` 写入无 BOM 的 UTF-8 字节。清单中使用相对于源目录的路径，路径分隔符用 `/`，每项后写一个 NUL，写完关闭 stdin。同时读取 stdout 和 stderr，并检查退出码。
- 将本地绝对盘符路径换成 `/cygdrive/<小写盘符>/...`，例如 `C:\Program Files\示例` 转为 `/cygdrive/c/Program Files/示例`。rsync 会把含盘符冒号的参数视为远端语法。这个独立运行时的默认盘符前缀是 `/cygdrive`。也可以将 `WorkingDirectory` 设为原生 Windows 路径，在 rsync 参数中用 `./` 指向该目录。
- DLL 与 rsync 按同一套锁定版本放在进程私有的目录中。直接启动随包文件即可，无须安装 MSYS2 或将此目录加入系统 PATH。启动外部 SSH 的参数、认证和桥接由引擎负责。

示例中的 `source` 与 `target` 是已转换的 MSYS 路径，末尾的斜杠表示从源目录内选取文件。假设 `files` 已由调用者验证过：

```csharp
var start = new ProcessStartInfo(rsyncExe)
{
    UseShellExecute = false,
    RedirectStandardInput = true,
    RedirectStandardOutput = true,
    RedirectStandardError = true,
    StandardInputEncoding = new UTF8Encoding(false),
};
start.Environment["LC_ALL"] = "C.UTF-8";
foreach (var arg in new[] { "-rt", "--files-from=-", "--from0", "--", source, target })
    start.ArgumentList.Add(arg);

using var process = Process.Start(start)!;
var stdout = process.StandardOutput.ReadToEndAsync();
var stderr = process.StandardError.ReadToEndAsync();
using (var input = process.StandardInput.BaseStream)
    await input.WriteAsync(Encoding.UTF8.GetBytes(string.Join('\0', files) + '\0'));
await process.WaitForExitAsync();
var output = await stdout;
var diagnostics = await stderr;
if (process.ExitCode != 0)
    throw new IOException($"rsync 退出码 {process.ExitCode}：{diagnostics}");
```

本地验证覆盖普通文件、中文和空格、嵌套目录、表情文件名、文件清单筛选及 Windows 标准目录的只读访问。运行权限由 Windows 账户决定。UNC、ACL 和符号链接需要单独验证。
