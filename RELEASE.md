# Claude Remote 发版流程

## 前置条件

- **操作系统**：Windows 10 / 11（x64）
- **Node.js**：`>= 22.12.0`
- **.NET 8 SDK**：用于构建自包含的 `Workbench.Engine`
- **Go**：仅在重新编译锁定版本 Mutagen（v0.18.1）时需要
- **GitHub CLI（`gh`）**：用于创建 Release 并上传资产

## 发版步骤

### 1. 更新版本号

在 `package.json` 中更新 `version`（例如 `1.0.9`）。`electron-builder` 会自动使用该版本号生成安装程序与 `release/latest.yml`。

### 2. 运行离线验证

```powershell
npx tsc --noEmit
npm test
python -m unittest discover -s tests -p "*_test.py"
```

### 3. 构建并打包 Windows 分发包

```powershell
# 完整分发链（构建 .NET 8 引擎 + 准备 Mutagen 和 rsync + 构建 Electron + 打包 NSIS 安装包）
npm run package:installer

# 如需同时生成单文件便携版
npm run package:portable
```

rsync 的校验、源码清单与 .NET 调用方式见 [Windows x64 rsync 运行时](tools/prepare-rsync.md)。

若 `dist/engine`、`dist/mutagen` 和 `dist/rsync` 已就绪、仅前端/主进程有改动，也可直接运行：

```powershell
npm run build
npx electron-builder --win nsis --publish never
```

产物位于 `release/`：
- `Claude-Remote-<版本>-x64-setup.exe`
- `Claude-Remote-<版本>-x64-setup.exe.blockmap`
- `latest.yml`

### 4. 校验摘要并发布 GitHub Release

```powershell
Get-FileHash .\release\Claude-Remote-<版本>-x64-setup.exe -Algorithm SHA256
```

核对 `release/latest.yml` 中的版本、文件名、字节数与 SHA-512，然后发布到 `basontam/claude-remote` 的 GitHub 正式 Release（标签与 `v<版本>` 一致）：

```powershell
gh release create v<版本> `
  --repo basontam/claude-remote `
  --title "Claude Remote v<版本>" `
  --latest `
  .\release\Claude-Remote-<版本>-x64-setup.exe `
  .\release\Claude-Remote-<版本>-x64-setup.exe.blockmap `
  .\release\latest.yml
```

应用内自动更新通过公开 GitHub Releases API 检测最新版本，下载 `Claude-Remote-<版本>-x64-setup.exe` 并强制校验其 SHA-256 摘要后执行静默升级。
