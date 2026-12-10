# Claude Remote for iOS

原生 SwiftUI 客户端，支持 iOS / iPadOS 17 及以上。启动后恢复上次会话，首次进入显示聊天首页。点左上角或从左缘右滑可打开侧边栏，搜索会话或切换主机。侧边栏底部的齿轮打开设置。首次连接时核对 SSH 指纹，本机生成的 Ed25519、RSA 4096 密钥或导入的私钥由随机口令加密，口令保存在设备每次重启并首次解锁后可访问的本机钥匙串中。

## 构建

打开 `ClaudeRemote.xcodeproj`，选择 `ClaudeRemote` scheme 和目标设备。真机安装需在 Signing & Capabilities 中选择自己的开发团队。当前工程支持 arm64 真机和 Apple Silicon 模拟器。

首次构建需要完整 Xcode、CMake、网络和可用的 iOS SDK。Xcode 构建阶段会按目标下载并验证鸿蒙工程使用的固定版本 libssh、OpenSSL，生成的静态库缓存在本目录的 `.build/`。也可以从本目录提前运行 `Tools/build-ssh.sh` 构建两套库。模拟器运行需要安装对应的 iOS Simulator Runtime。

## 连接已有工作区

1. 从主机页打开钥匙图标，将公钥加入远端账户的 `~/.ssh/authorized_keys`，或从文件导入已授权的 SSH 私钥。
2. 添加主机并连接，核对服务器的 SHA-256 指纹。如果服务器允许密码登录，也可在首次公钥登录失败后选择“用登录密码授权本机公钥”。
3. 在工作区中搜索并接回已有会话，或新建会话。服务器需要现有客户端使用的 `/usr/local/bin/serversync-session` v1、Python 3、受管 Claude 运行环境和工作目录。默认新建路径为 `/workspace/claude`。
4. 输入栏加号可以上传附件、浏览文件、调整会话设置。运行中的回合可排队发送。未确认的队列提交会停下来供核对。文件可用 Quick Look 预览，也可分享到其他应用、保存到“文件”或将图片存入相册。

## 代码复用

- `App/SSHBridge.mm` 直接编译鸿蒙的 `remote.cpp`，两端共用指纹核验、SSH 通道、PTY 和流式文件传输。iOS 通过 Objective-C++ 和串行 Swift actor 调用。
- `Tools/pack.py` 从仓库中的目录、会话、控制和工作区 Python 源文件生成资源。控制脚本和鸿蒙一样叠加 `mobile_prompt.py`，由 SSH 连接的主机执行。
- 会话保留原始日志字段，直接运行鸿蒙的回合分组、工具配对、命令回执、后台智能体和 Markdown 解析器。SwiftUI 根据生成的区块显示正文、表格、代码、工作步骤和实时状态。更新鸿蒙适配器后，从仓库根目录运行 `node ios/Tools/build-conversation.cjs` 重新生成 iOS 内置资源。
- 终端问题、选项和按键计划与鸿蒙端共用同一份解析器，由 JavaScriptCore 在设备上运行，随会话资源一起更新。
- 接回后先确认远端身份，写入 PTY 时再校验本次接回令牌。遇到多进程冲突时保留草稿并继续读取日志。冲突卡片显示 PID，按共享协议提出处理方案。用户确认后会再核验进程启动标识。

1.4 的逐项实现与平台差异见[鸿蒙功能对照](鸿蒙功能对照.md)。1.3 支持自适应开屏、会话与 Markdown 文件中的 LaTeX、消息内编号的图片附件及远端临时文件清理。历史缓存使用 SQLite；设置与诊断中可查看本机会话数、消息数和运行日志。

## SSH 连接与后台恢复

工作区和会话共用应用层的 SSH 连接。前台空闲时每 15 秒执行一次 SSH 通道往返探测。切换网络后重新核验已保存的主机指纹，通过设备密钥登录，再用原会话 ID 接回受管终端。旧版设备密钥在首次解锁读取时原地迁移，保留远端已授权的公钥。短暂故障先重试一次，持续故障按 1、2、4、8、15、30 秒退避。主机管理中的“断开连接”会停止自动重连；再次点“连接主机”可恢复。

在系统给予后台执行时间时，应用继续检查连接与运行中的会话。iOS 挂起后，SSH 探测暂停；回到前台时先验证原连接，必要时建立新连接。草稿和历史游标保存在本机，服务器上的受管会话可独立继续运行。系统终止应用后，下一次启动可重新接回上次的主机和会话。

## 验证

Xcode 的 Test 操作覆盖回合折叠、工具配对与 diff、Markdown 表格、运行中子任务、命令回执、缓存恢复、队列与进程保护。SSH 回环集成测试需要一个隔离的本机测试端，它核对服务器指纹、公钥认证、会话目录、PTY 接回和文本提交；运行说明见 `Tools/test-loopback.py`。


## 灵动岛与锁定屏幕

当前会话开始工作、等待选择或请求审批时，系统实时活动会显示相应状态。紧凑视图用像素小人和短文字显示动作，小人随工作更新跳动，等待输入、降低动态效果或状态过期时静止。工作中显示当前动作的用时，切换动作时重新计时。长按灵动岛可在摄像头下方查看当前工具步骤和用时，较长的文件名在行中省略，点按返回会话。没有灵动岛的受支持设备使用锁定屏幕实时活动。应用根据现有 SSH 会话快照更新。超过一分钟没有新快照时显示“等待同步”，恢复连接后刷新。

覆盖安装时，签名工具需要同时签名主应用及嵌入的 WorkWidget.appex，保留扩展的 Bundle ID 前缀关系。

### 用 APNs 在 SSH 断开时结束实时活动

默认构建使用本地 ActivityKit。启用远程结束需要在 Apple Developer 为主应用的显式 Bundle ID 开通 Push Notifications，并取得匹配的描述文件。构建主应用时设置 `CR_APP_ENTITLEMENTS=Config/LivePush.entitlements` 和 `CR_LIVE_PUSH_ENVIRONMENT=development` 或 `production`，环境应和最终签名的 `aps-environment` 一致。应用只为本机已经创建的活动登记 ActivityKit Token。活动结束或切换会话后，旧实例的登记会被撤销。系统挂起应用期间，APNs 可直接结束锁屏卡片和灵动岛。

服务端接入步骤如下。

1. 在现有 SSH 主机的 `/opt/claude-code/home/.ttmux/` 放置 `ios/Tools/apple-liveview.py` 和同版本的 `resources/remote/huawei-push-notify.py`。Apple 钩子复用后者的后台任务判定。两端不共享推送凭证。
2. 在运行 Claude Stop 钩子的 Python 虚拟环境安装 `httpx[http2]`、`PyJWT[crypto]`。在主机与 Claude 运行环境共享的 `.claude` 目录创建权限为 0600 的 `apple-liveview.json`。配置示例如下，密钥路径须能被钩子进程读取。

   ```json
   {
     "bundleId": "com.seasonsztan.clauderemote.ios",
     "teamId": "<Apple Team ID>",
     "keyId": "<APNs Key ID>",
     "keyPath": "/secure/path/AuthKey.p8",
     "environments": ["development"]
   }
   ```

3. 在现有 Claude 的 Stop 钩子列表中**追加**命令 `/path/to/venv/bin/python /home/node/.ttmux/apple-liveview.py --hook Stop`。目录按容器映射调整，SSH 登录用户和钩子用户都需要能读写同一份私有 SQLite 文件。服务端只向已登记的活动发送结束事件，子代理 Stop 和仍有后台任务的中间 Stop 会被跳过。
4. 真机验收时，在专用会话启动耗时任务，确认活动出现后返回桌面。任务完成后核对 APNs 响应、活动是否消失，以及返回应用后是否接回同一会话。普通完成通知仍使用 iOS 现有本地通知通道。

协议见 [Apple ActivityKit 推送文档](https://developer.apple.com/documentation/activitykit/starting-and-updating-live-activities-with-activitykit-push-notifications)。
