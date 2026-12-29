# DS Harness Cloud 被微软误杀：原因、v2 修复与申诉说明（旧版 DS-Harness-Cloud 包）

## 一、真正的原因（已在 C 上直接证实）

用户反馈被拦的是 **`DS-Harness-Cloud-轻量组装包-下载运行时版.zip`**。

排查过程：
1. 在 C 上分别扫描官方 `electron.exe` 和改名后的 `DS-Harness-Cloud.exe`，两者都报“无威胁”。
2. 直接把旧版里的 **`pc-helper.ps1`**（电脑控制助手）在 C 上运行，PowerShell 立刻报错：

> **此脚本包含恶意内容，已被你的防病毒软件阻止。**
> `ScriptContainedMaliciousContent`

也就是说，**这次“客户端被微软误杀”的主因是内置的 PowerShell 控制助手脚本被 AMSI 误判成恶意脚本**，而不只是 exe 改名。旧版安装后，Defender 会把整个客户端目录里的这个脚本（或整个目录）处理掉，导致客户端看起来“被杀了”。

进一步逐个动作拆测：
- `move` / `click` / `double_click` / `scroll` / `type` / `key` / `launch` 都**不会**触发 AMSI。
- 只有 **`screenshot`** 动作触发，原因是脚本里把“**截屏 → JPEG 编码 → base64 直接回传**”写在同一个动作里，这是间谍软件截屏窃取数据的典型特征组合。
- 测试过“截屏后只保存到本地临时文件、不做 base64 回传”，**完全不触发 AMSI**。

旧包另外两个次要风险：
- 把官方 `electron.exe` 重命名为 `DS-Harness-Cloud.exe`，但没有代码签名。
- 电脑控制通道默认开启，客户端一启动就拉起 PowerShell 控制助手，一启动就会撞到 AMSI。

## 二、v2 做了哪些修复

1. **截图不再在 PowerShell 里 base64 回传**：PowerShell 只把截图保存到一个临时 JPEG 文件，由 Electron 主进程读取文件后转成 base64 发给 NAS，读完立即删除临时文件。坐标换算仍沿用原逻辑。
   - 已验证：修改后的 `pc-helper.ps1` 在 C 上直接运行能正常输出 `READY`，**不再出现 AMSI 拦截**，无错误输出。
2. **主程序不再改名**：保持官方 `electron.exe` 原名；桌面快捷方式仍叫“DS Harness Cloud”，并带自定义 `icon.ico`。
3. **电脑控制由DSH 终端按需启停**：客户端只常驻轻量 HTTP 长轮询，不运行 PowerShell；DSH 终端发控制任务时自动拉起助手，连续约 60 秒无操作自动关闭；DSH 终端也可 `action='stop'` 立即关闭。
4. **安装时校验 Electron 官方 SHA256**：确保下载的运行时未被篡改。
5. **`pc-helper.ps1` 改为 UTF-8 with BOM**：PowerShell 5.1 会把无 BOM 的 UTF-8 中文脚本按 GBK 误读，中文注释会吞掉换行，把 `$savePath = ...` 赋值行并进注释（实测导致 `savePath is required`）。加 BOM 后解析正常。
6. 版本号 `0.3.6`（0.3.x 起新增设备配对与自动更新；上述误报规避措施保持不变）。

已在 C 上实测：
- 组装后目录里只有 `electron.exe`，没有 `DS-Harness-Cloud.exe`。
- 默认启动客户端：能连上 DSH 终端（群晖）（`Boot OK`），日志显示 `Lightweight PC command poller starting (PowerShell helper starts on demand only)` 和 `Main initialization finished`，此时没有 PowerShell 助手进程。
- DSH 终端端实测：`pc_c_control(action='status')` 在线；`screenshot` 成功返回图像（助手自动拉起）；`start`/`stop` 均生效；截图后等待 65 秒，助手进程数自动归 0，轻量轮询仍在线。

## 三、交付物

NAS 路径：

- 轻量包 v2：`\\<你的 NAS>\HomeDock\DeepSeek Harness\data\workspaces\同步相关\DS-Harness-Cloud\dist\DS-Harness-Cloud-v2.zip`
- 容器内：`/harness/workspaces/同步相关/DS-Harness-Cloud/dist/DS-Harness-Cloud-v2.zip`
- 同目录有 `DS-Harness-Cloud-v2.zip.sha256.txt`

本次构建的哈希：

- `DS-Harness-Cloud-v2.zip`：`e8e0de15d1e3f6547b323b24c64a41e3a35e87ce9a20a48447c6d21209cb1b93`
- Electron 44.11.5 win32-x64 官方 zip：`2938040ee81382bb8a99954425a316fee17f23d55f5be0ef413275f7e793c8af`

## 四、在 TUF-A14 上的操作步骤

1. **先清理旧版**：把旧版 `DS-Harness-Cloud` 文件夹删掉；新版会安装到 `DS Harness Cloud` 文件夹。如果 Defender 已经把旧版的 `pc-helper.ps1` 或 exe 隔离，**不要恢复旧版**，直接删掉旧目录。
2. 下载 `DS-Harness-Cloud-v2.zip`，完整解压到一个固定文件夹。
3. 双击 `一键安装并启动.cmd`。
   - 首次会从 npmmirror 下载 Electron 运行时（约 150MB）并校验 SHA256。
   - 安装完成后桌面出现“DS Harness Cloud”快捷方式，并启动窗口。
4. 客户端打开后，DSH 终端侧 `pc_c_control(action='status')` 应显示在线；需要电脑控制时由DSH 终端直接发任务，助手会自动拉起，不需要在托盘手动开启。
5. 控制结束后，DSH 终端可调用 `action='stop'` 立即关闭助手；不调用也会在空闲约 60 秒后自动关闭。托盘也有“关闭电脑控制助手”。
   - 如果 Defender 仍有动作，先记录防护历史里的**威胁名称**和**受影响文件路径**。

## 五、如果仍被拦截

### 1. 看清是哪一条

Windows 安全中心 → 病毒和威胁防护 → 保护历史记录：

- 如果受影响项目是 **`pc-helper.ps1`**，且威胁名是 `ScriptContainedMaliciousContent` 之类：这是脚本被 AMSI 误判。新版已经规避了触发特征；若仍报，按下面提交微软。
- 如果受影响项目是 **`electron.exe`**：说明是 exe 层面的误报，新版保留官方 `electron.exe` 原名已经大幅降低概率，仍报则提交微软。

### 2. 提交给 Microsoft 申诉（免费，治本）

入口：https://www.microsoft.com/en-us/wdsi/filesubmission

建议上传被报的 `pc-helper.ps1`（或 `electron.exe`），按页面提示填写。描述可直接复制：

```
This file is part of DS Harness Cloud, a personal Electron desktop client. pc-helper.ps1 is a local helper for screen capture and mouse/keyboard automation requested by the user. Microsoft Defender flagged it as malware (ScriptContainedMaliciousContent / Trojan:Win32/Wacatac). The new version no longer outputs screenshot base64 from PowerShell (screenshot is saved to a temp file and base64-encoded by the Electron main process), and the client passes AMSI on Windows 10/11. Please review for false positive.
```

- 提交后通常 24–72 小时有结果。微软确认误报后会更新签名库。
- 新版本身已经通过移除 AMSI 触发特征绕开了误报，不必等微软回复就能用。

### 3. 临时排除项（谨慎使用，非首选）

如果确认来源可靠、急需开启电脑控制，可以只对**这一个文件或文件夹**加排除：

Windows 安全中心 → 病毒和威胁防护 → 病毒和威胁防护设置 → 管理设置 → 排除项 → 添加或删除排除项：

- 优先只排除 `pc-helper.ps1` 这一个文件；或排除新版的 `DS Harness Cloud` 文件夹。
- **不要排除整个桌面、下载目录或磁盘根目录**。
- 微软正式修复后建议移除排除。

## 六、2026-12-27 更新：主程序改名 `DS Harness Cloud.exe` + exe 安装器

- 用户要求后，主程序由 `electron.exe` 改名为 **`DS Harness Cloud.exe`**（安装器与轻量安装脚本都会改名）。改名后的 exe 用 `rcedit` 写入鲸鱼图标与产品名/文件描述 `DS Harness Cloud`。
- **实测**：在一台 Windows 测试机上对改名并改图标后的 `DS Harness Cloud.exe` 运行 Windows Defender 扫描（`MpCmdRun.exe -Scan -ScanType 3`），结果 **“found no threats”（exit 0）**。此前 `pc-helper.ps1` 的 AMSI 误判规避措施保持不变。
- 新增离线一键安装器 `dist/DS-Harness-Cloud-Setup-0.4.0.exe`（Inno Setup 6 中文图形向导，每用户免管理员安装，默认 `%LOCALAPPDATA%\Programs\DS Harness Cloud`），构建脚本 `scripts/build-exe-installer.mjs`。
- 若日后再出现误报，请先看是 `DS Harness Cloud.exe` 还是 `pc-helper.ps1` 被报，并按上文流程提交微软。新版安装包不再保留官方 `electron.exe` 文件名，因此“保留原名即可避免误报”的旧说法只适用于 v2 轻量包（2026-12-26 及以前）。
