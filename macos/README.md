# Claude Remote for macOS

适用于 macOS 26 及以上的 Apple Silicon Mac。打开 DMG，将 Claude Remote 拖入「应用程序」。本地构建使用 ad hoc 签名。如从网络下载后被 Gatekeeper 拦截，确认文件来源后，可以在「系统设置 → 隐私与安全性」中允许打开。

首次使用时，点击标题栏的「连接主机」，选择或填写 SSH 主机别名。在终端中先执行一次 `ssh 主机别名`，核验主机指纹并确认密钥登录成功。远端沿用 Windows 端支持的 Linux、tmux 与 Claude 运行环境。点击侧栏「远端工作区」右侧的圆形「＋」可新建远端会话。要接回已有会话，可在对话框中选择「接回已有远端 tmux」，或前往双端同步工作台选择已有会话。选择本地和远端项目目录后，先预览同步计划，再确认执行。

## 源码与构建

会话界面使用 React 和 xterm。Mac 版将 ServerSync 的 Swift 服务编译为应用内的 `engine/serversync-native`，用于同步预览、手动上传下载及后台下载。工作区引擎管理目录锁、确认清单、Git 历史和双向冲突基线。用户无需另外安装或启动 ServerSync。macOS 外观层通过 Swift 调用 AppKit 的 `NSGlassEffectView`。

构建环境需要 macOS 26、Xcode 26、带开发头文件的 Node.js 22.12+ 和 .NET 8 SDK。在仓库根目录执行以下命令。

```sh
npm ci --legacy-peer-deps
npm run package:mac
```

安装包位于 `release/`。发布时，把 DMG 与同次生成的 `latest-mac.json` 一同上传到对应版本的 GitHub 正式 Release。Mac 客户端根据清单检查版本，用户确认后才下载。v1.0.15 及更早的 Mac 客户端需要手动安装一次支持自动更新的版本。

在 `macos/release-notes/<版本号>.md` 用一至三条要点写明用户能看到的变化，每条一句。打包时摘要会写入更新清单。未提供摘要的版本会从 GitHub Release 正文提取要点。

可以用 `DOTNET` 指定 SDK 可执行文件，用 `NODE_HEADERS` 指定包含 node_api.h 的目录。安装后的应用自带 .NET 运行时、PTY、Mutagen 和远端辅助资源。
