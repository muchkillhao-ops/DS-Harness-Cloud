<div align="center">

# DS Harness Cloud

**给 DSH 一个真正的桌面：会话留在终端，每台电脑一个入口。**

![Platform](https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011-0078D4)
![Electron](https://img.shields.io/badge/Electron-44.11.5-47848F)
![Version](https://img.shields.io/badge/version-1.2.2-2ea44f)

</div>

> **English** — *DS Harness Cloud* is an Electron desktop shell for DSH (DeepSeek Harness). The backend stays on one DSH terminal (a NAS or always-on PC). The client loads the official DSH frontend locally, adds device pairing, LAN/public auto-routing, auto-update with rollback, native notifications and on-demand screen/keyboard/mouse control. Windows 10/11 x64 for now.

---

## 目录

- [这是什么](#这是什么)
- [为什么会有它（设计初衷）](#为什么会有它设计初衷)
- [核心特性与优点](#核心特性与优点)
- [功能一览](#功能一览)
- [与官方桌面版的差异](#与官方桌面版的差异)
- [架构](#架构)
- [快速开始](#快速开始)
- [使用与设置](#使用与设置)
- [配置](#配置)
- [注意事项](#注意事项)
- [常见问题](#常见问题)
- [开发与测试](#开发与测试)
- [贡献](#贡献)
- [致谢与许可](#致谢与许可)

## 这是什么

DS Harness Cloud（简称 **DSHC**）是一个基于 Electron 的 DSH 桌面客户端。

它和官方桌面版最大的不同是：**客户端不在本机运行 DSH 后端**。会话、工作区、插件、模型配置、记忆全部留在你自己的 **DSH 终端**（一台 24 小时在线的 NAS 或电脑）上，客户端只负责：

- 在本地加载官方 DSH 前端（`dsh-app://app/`）；
- 带着设备身份，把 API、插件和 WebSocket 请求转发到终端；
- 把桌面体验补齐：托盘常驻、系统通知、开机自启、自动更新、异常自愈；
- 在终端需要时，把这台电脑的屏幕、键鼠和启动程序能力借给它。

名字里的 Cloud 指的是「数据留在终端、客户端随处接入」——**项目自身不提供云服务，也没有任何服务器端采集**。

### 它不只是窗口，也是终端在这台电脑上的入口

除了显示界面，云客户端还能让终端把「本机才有的操作」接到自己手里：

| 终端要做的本机操作 | 怎么走 |
|---|---|
| 在这台电脑执行命令、读写文件（SSH / exec-host） | 在设置 → 连接里填写可选的 SSH 用户名与端口后，客户端配对时生成独立密钥并建反向 SSH 隧道，终端用 `ssh <主机名>` 连进来 |
| 截图、移动和点击鼠标、键入文字、发送组合键、启动程序 | 桌面控制由客户端助手按需启动，任务按设备名定向下发 |
| 打开交付的文件 | 本地文件桥：下载到本机、用系统默认应用打开，可在文件夹中显示、复制本机路径 |
| 在侧栏里看网页 | 客户端内置隔离浏览器（带租约的 `<webview>`） |

也就是说：**会话、插件、模型在终端；命令执行、桌面、文件和浏览器由这台电脑提供。** 这些能力需要这台电脑上的客户端正在运行并在线；桌面控制还要求 Windows 已登录、未锁屏，SSH 还要求本机 sshd 已启用。它们只作用于你明确配置并授权的这台电脑，不是远程桌面，也不会把别的电脑卷进来。

### 它不是

- ❌ 不是 DeepSeek Harness 本体，也不包含模型、账号或 API Key；
- ❌ 不是远程桌面——桌面控制是面向操作者的工具集（截图、鼠标、键盘、启动程序）；
- ❌ 不会把 `.dsh` 同步到每台电脑，客户端从不读写本机 `.dsh`。

## 为什么会有它（设计初衷）

桌面端不该只是「另一个浏览器标签页」。DSH 开在浏览器里，关掉就没了；想常驻托盘、想收到「任务完成」的提醒、想开机就在，都要额外折腾。另一方面，会话、记忆、插件这些真正值钱的东西分散在多台电脑的 `.dsh` 里，换台机器就像换了一个人。

于是我们把架构倒过来：

- **后端只留一份。** 放在最稳、一直开着的那台终端上，所有电脑连的都是它。换电脑不用迁数据，新增一台电脑只是多装一个约 1 MB 的壳。
- **客户端做得薄。** 不跑后端、不存数据、不碰模型配置；界面直接用官方前端，跟着 DSH 版本同步。
- **终端够得着桌面。** 你在桌前，终端在机房——让它截个图、点一下、输一段字，不用装远程桌面。
- **维护少一点。** 配对一次，之后自动登录、自动选内网或公网、自动更新；更新坏了能自己回滚。

这几条也解释了后面所有的取舍：**能放终端的不放客户端，能在客户端跑通的就不麻烦终端。**

## 核心特性与优点

| 特性 | 说明 |
|---|---|
| 多端共用一份数据 | 会话、工作区、插件、记忆都在终端；多台电脑看到同一份内容 |
| 业务操作与官方桌面版一致 | 官方前端 + 官方 preload；会话、工作区、插件、模型设置、上传下载、快捷键、剪贴板、拖拽都保留 |
| 设备配对 | 一次性配对码换长期设备令牌；终端只存令牌哈希，随时可撤销 |
| 每台设备独立隧道密钥 | 首次配对在本机用 `ssh-keygen` 生成 Ed25519 密钥对，私钥不出本机，只把公钥上报给终端授权；撤销设备同步吊销公钥 |
| 免配对码登录 | 粘贴带 `?token=` 的 DSH 登录链接即可签发设备令牌 |
| 自动选路 | 内网优先，探测失败自动切公网；也可手动固定线路 |
| 登录态免维护 | 按地址分桶缓存 Cookie；换网络 / 换终端地址不要求重新配对 |
| 桌面通知 | 回合完成 / 失败、定时任务完成 / 失败；标题为会话标题，正文是固定状态文案 |
| 桌面控制 | 截图、点击、双击、移动、滚轮、中文输入、组合键、启动程序 |
| 自动更新 | SHA-256 校验、原子换目录、启动健康检查、失败自动回滚 |
| 自我修复 | 主进程启动失败回滚、渲染进程白屏有界恢复、重新连接恢复页 |
| 本地文件桥 | 点开交付文件：下载到本机、用系统默认应用打开；右键可「在文件夹中显示」「使用默认应用打开」「复制文件路径」「另存为」，路径语义跟随本地副本 |
| 独立数据目录 | 与官方桌面版可同时安装、互不影响 |

## 功能一览

### 与官方桌面版一致的业务操作

- **界面**：`frontend-dist/` 是和终端同一版本的官方前端；菜单、快捷键、标题栏由官方 preload 提供。
- **业务**：会话、工作区、插件、技能、模型设置、权限与审批、上传下载、预览都走终端上的官方 DSH 接口，操作方式与官方桌面版一致，远程不会少界面功能。
- **本机交互**：另存为对话框、读取剪贴板图片、文件拖出与拖入、快捷键编辑、窗口控制、系统主题，都由官方 preload 的通道接通（Windows 会用到的通道全部有实现）。本机路径选择器默认关闭（远程后端读不到本机路径，文件走字节上传）；需要本机路径语义时用 `DSH_CLOUD_LOCAL_FS_BRIDGE=1` 显式打开。
- **区别只在后端位置**：官方桌面版把 DSH Host 跑在本机，云客户端连一台终端。

### 连接与多机

- 首次运行在配对窗口填写一个 DSH 终端地址，用一次性配对码或 `?token=` 登录链接完成配对；配对后可在设置页分别填写公网地址、局域网地址，以及可选的反向隧道 SSH 用户名与端口（默认不填，不影响网页与会话）。
- 长期设备令牌保存在本机，终端只存它的 SHA-256；可在终端侧撤销、重命名。
- 启动与页面加载时探测内网是否可达：可达走内网，否则走公网；切换后自动重选。
- 内网、公网各自缓存登录 Cookie，换网络位置不用重新配对。

### 桌面体验

- 托盘常驻：关闭窗口可最小化到托盘（可关），支持开机自启；
- 系统通知：对话回合完成 / 失败、自动化任务完成 / 失败；点击回到主窗口；可单独关通知与提示音；
- 设置窗口：常规 / 连接 / 系统 / 关于；
- 硬件加速（GPU）默认开启，可随时关闭；
- 记住窗口位置、大小与最大化状态；
- 本地文件桥：在客户端里点击交付文件，下载到本机下载目录并用默认应用打开。

### 桌面控制（Windows）

终端侧通过工具下发任务，客户端在需要时才拉起 Windows 桌面助手：

- 能力：截图、单击、双击、移动、滚轮、文字输入（含中文）、组合键、启动程序；
- 截图直接作为图片回传给模型，不经过手工读取文件；
- 客户端主动长轮询取任务，**不开放任何入站端口**；
- 任务结束后助手空闲约 60 秒自动退出，终端也可以随时主动停止。

### 更新与自愈

- 自动更新状态机：检查 → 下载 → 校验 → 准备 → 安装；
- 更新包 SHA-256 校验；安装时先备份再原子替换，失败立即还原；
- 新版本启动后需要「页面加载完成 + 收到 boot 请求」双条件确认健康，否则自动回滚；
- 主进程入口引导：`main.js` 加载失败时自动回滚到上一版并重启；
- 渲染进程恢复：白屏 / 崩溃后有限次重试，耗尽则显示本地恢复页（重新加载 / 自动选路 / 内网 / 公网）。

### 安全与隐私

- 主窗口只允许 `dsh-app://app` 导航；外链只把 `http(s)` 交给系统浏览器；
- 权限默认拒绝，仅开放必要的媒体（纯音频）与同源剪贴板写入；
- 日志写入前脱敏（Cookie、Authorization、token、secret、API key 等），8 MB 滚动；
- 崩溃转储只落盘、不上传；
- 侧栏内置浏览器使用租约 + 隔离分区，guest 禁下载、禁权限、禁带凭据；
- 不读写终端上的 `.dsh`，只走网络接口。

## 与官方桌面版的差异

| 项目 | 官方桌面版 | 云客户端 |
|---|---|---|
| 界面与业务操作 | 官方 | 同一套官方前端 + 官方 preload，业务请求全量转发，**完整保留** |
| DSH Host | 本机 | 你的 DSH 终端（NAS / 服务器） |
| 命令执行、文件读写、把本机文件夹添加为工作区 | 本机 | 默认在终端；要操作这台电脑，用官方 exec-host（SSH）把本机注册为执行主机，客户端提供反向隧道 |
| 屏幕、键鼠 | DSH Computer use（宿主平台为 Windows / macOS 时可用） | 客户端自带桌面控制，终端按设备名下发、按需启动 |
| 自动更新 | 官方更新源 | 你自己终端上的更新清单与更新包 |

所以，「本地客户端业务操作能力」分两层看：

- **界面上的业务操作**：是，完整保留——同一套官方前端、同一套官方接口。
- **本机原生的执行能力**：命令与文件走官方 exec-host（SSH）；桌面操控走客户端自带工具。两者都不要求改官方前端，但需要客户端在线并已连通目标电脑，且与官方 Computer use 不是同一个工具（没有它的无障碍树、应用授权等能力）。

## 架构

```mermaid
flowchart LR
    subgraph PC["Windows 电脑"]
        UI["官方 DSH 前端<br/>dsh-app://app"]
        PROXY["本地回环代理<br/>127.0.0.1:随机端口"]
        HELP["桌面助手<br/>pc-helper.ps1"]
    end

    subgraph TERM["DSH 终端（NAS / 服务器）"]
        PLUG["brain-native-shell 插件"]
        WEB["DSH Web 服务"]
    end

    UI -->|"/api、/plugins、WebSocket"| PROXY
    PROXY -->|"改写 Origin + 带 Cookie 转发"| WEB
    HELP -->|"长轮询 /pc/poll"| WEB
    PLUG --> WEB
```

一次访问的路径：

1. 主窗口从 `dsh-app://app/` 加载同步自终端的官方前端；菜单、快捷键、标题栏由官方 `preload` 提供。
2. 页面发出的 `/api`、`/plugins`、WebSocket 请求先到本机回环代理；代理把 `Origin` 改成终端源、补上登录 Cookie 后再发往终端。
3. 登录 Cookie 用设备令牌向终端的 `/__brain_shell__/boot` 换取；设备令牌只存在本机。
4. 终端要操作电脑时，把任务放进控制队列，客户端主动长轮询取走并执行，结果再回传。
5. 更新清单（`latest.json`）与更新包由终端插件提供，客户端校验 SHA-256 后原子替换。

一句话：**Cookie 在本地代理改写，令牌在客户端，内容与上下文都在终端。**

## 快速开始

### 你需要

| 项 | 要求 |
|---|---|
| 终端 | 可运行 DSH，且能通过内网或公网访问 |
| 终端插件 | 安装配套的 `brain-native-shell` 插件（配对 / 更新 / 控制队列 / 通知） |
| 电脑 | Windows 10 / 11 x64 |
| 运行时 | 无需预装 Node.js；安装时会获取 Electron 44.11.5（约 150 MB）并校验 SHA-256 |

### 1. 在 DSH 终端安装配套插件

本仓库 `plugins/brain-native-shell/` 就是配套插件。把它放到终端可读的位置，在 DSH 的插件配置（`cordis.patch.yml`）里加一条：

```yaml
- insert:
    - id: brain-native-shell
      name: "file:///absolute/path/to/brain-native-shell/index.mjs"
      config:
        sharedSecret: "<管理员共享密钥>"                  # 插件必需；仅用于管理接口
        publicOrigin: "https://dsh.example.com"           # 客户端访问终端的地址（不是 SSH）
        deviceStore: "/absolute/path/to/brain-devices.json"
        updatesDir: "/absolute/path/to/updates"          # 放 latest.json 与更新包
        tunnelSshTarget: "user@dsh.example.com"           # 可选：配对时授权客户端隧道公钥的目标
        tunnelSshPort: "22"                                # 可选：上述目标的 SSH 端口
        allowLegacySecret: false                          # 只接受设备令牌（推荐）
```

改完重启 DSH。插件提供的东西：

| 接口 | 用途 |
|---|---|
| `POST /__brain_shell__/pair` | 一次性配对码换设备令牌，并接收客户端生成的 `tunnelPublicKey` 授权到本机 `authorized_keys` |
| `POST /__brain_shell__/pair/by-token` | 用 DSH 登录链接换设备令牌，同样处理 `tunnelPublicKey` |
| `POST /__brain_shell__/boot` | 客户端启动引导，返回登录 Cookie 所需的注入信息 |
| `POST /__brain_shell__/pc/poll` / `pc/result` | 桌面控制任务的队列与回执 |
| `GET /__brain_shell__/update/manifest` / `package` | 自动更新清单与更新包 |

### 2. 安装客户端

**方式 A：离线安装器（推荐）**

下载 `DS-Harness-Cloud-Setup-<版本>.exe`，双击按向导安装。
默认装到 `%LOCALAPPDATA%\Programs\DS Harness Cloud`，不需要管理员权限。

**方式 B：轻量压缩包**

下载 `DS-Harness-Cloud-v2.zip`，完整解压后双击里面的安装脚本；脚本会下载 Electron 运行时、校验 SHA-256 并原地组装。

> ⚠️ 不要装到 `C:\Program Files`：自动更新需要改写安装目录下的 `resources/app`，普通用户没有写权限。

### 3. 配对终端

首次启动会弹出配对窗口，两种方式任选：

- **配对码**：在终端的 DSH 会话里让模型调用 `brain_devices` 工具（`action: "code"`），得到一次性配对码，填进窗口。默认 10 分钟有效、只能用一次。
- **登录链接**：把终端启动日志里的 DSH 登录链接（形如 `https://<你的终端>/?token=...`）粘贴进配对窗口，由终端直接签发设备令牌。

配对成功后设备令牌留在本机，以后不用再配对。此时已可正常使用网页和会话；**反向 SSH 隧道是可选的**：如需让终端通过 `ssh <主机名>` 操作这台电脑，在「设置 → 连接 → 反向隧道 SSH 设置」里填写终端的 SSH 用户名与端口并保存，然后重新走一次「设备配对…」即可，客户端会自动生成本机独立密钥、上报公钥并建隧道。

### 4. 开始使用

完成配对后客户端会自动加载 DSH 界面。之后打开电脑就能用，关窗口默认最小化到托盘（可在设置里改）。

## 使用与设置

托盘菜单与标题栏「应用」菜单都能打开客户端设置：

| 分组 | 内容 |
|---|---|
| 常规 | 开机自启、关闭窗口时最小化到托盘 |
| 连接 | 公网 / 局域网地址、线路选择（自动 / 仅内网 / 仅公网）、反向隧道 SSH 设置（可选）、立即重连、在浏览器中打开 |
| 系统 | 硬件加速、查看 GPU 状态、自动下载更新、检查更新、设备配对、重启客户端 |
| 关于 | 客户端版本、Electron 版本、设备信息、配对状态、配置与日志目录、关于我们链接 |

终端侧的设备管理：

- `brain_devices` 工具：`code` 生成配对码、`list` 列出设备、`status` 查在线与版本、`revoke` 撤销（同步吊销该设备的隧道公钥）、`rename` 重命名、`tunnel-ssh-target` 查看/设置终端 SSH 公钥授权目标；
- 撤销后该设备下一次请求立即返回 401，需要重新配对。

## 配置

### 客户端环境变量

| 变量 | 作用 |
|---|---|
| `DSH_CLOUD_USER_DATA` | 指定用户数据目录（默认 `%APPDATA%\dsh-brain-native`） |
| `DSH_BRAIN_USER_DATA` | 兼容旧名，作用同上 |
| `DSH_CLOUD_SOFTWARE_GL=1` | 关闭 GPU 加速，改用软件渲染（花屏 / 驱动异常时） |
| `DSH_NATIVE_NO_SANDBOX=1` | 关闭 Electron 沙箱，仅用于排障 |
| `DSH_BRAIN_ALLOW_MULTI_INSTANCE=1` | 允许多开，调试用 |
| `DSH_CLOUD_E2E=1` | 开启本机回环测试控制口，仅自动化测试使用 |
| `DSH_CLOUD_ALLOW_UPDATE=1` | 开发态允许走更新流程 |

### 终端插件配置

| 字段 | 说明 |
|---|---|
| `publicOrigin` | 客户端访问终端的地址 |
| `deviceStore` | 设备注册表路径（只存令牌哈希） |
| `updatesDir` | 更新清单与更新包目录 |
| `allowLegacySecret` | 是否接受旧的共享密钥通道；所有客户端升级后建议关闭 |
| `sharedSecret` | 管理员共享密钥，插件必需（不要提交到仓库，见 `plugins/brain-native-shell/README.md`） |
| `tunnelSshTarget` / `tunnelSshPort` | 可选：配对时授权客户端隧道公钥到本终端的 SSH 目标与端口（也可通过 `brain_devices action=tunnel-ssh-target` 在线设置） |
| `sshUser` | 可选：客户端推导 `user@host` 时使用的默认 SSH 用户名 |

## 注意事项

1. **客户端不是服务器后端。** 没有配套的 `brain-native-shell` 插件，配对、更新和桌面控制都不可用；安装包与仓库不含任何隧道私钥，密钥每台设备本地生成。
2. **平台范围。** 分发包目前只面向 Windows 10 / 11 x64；`scripts/test-linux-e2e.sh` 的 Linux 链路只用于回归测试。
3. **公网请用 HTTPS。** `publicOrigin` 请填反向代理后的 HTTPS 地址，不要把终端的 HTTP 端口直接暴露到公网。
4. **更新源就是你的终端。** 客户端只信任你配置的终端提供的 `latest.json` 与更新包；终端被入侵等于更新源被入侵。保护终端，并确保 `updatesDir` 不会被其他人写入。
5. **不要提交任何真实凭据。** `device.json`、`shared-secret.txt`、带 `?token=` 的链接、含密钥的旧版 `brain-config.json` 都属于机密。本仓库的默认配置是空的 `{}`。
6. **安装位置。** 自动更新要替换 `resources/app`，请装到当前用户有写权限的目录（默认位置即可），不要装到 `C:\Program Files`。
7. **桌面控制的前提。** Windows 必须处于「已登录、未锁屏」状态。助手只在终端下发任务时启动，空闲约 60 秒自动退出；控制期间会占用你的鼠标和键盘，请确保你知情。
8. **隐私边界。** 客户端不采集遥测；崩溃转储只落盘、不上传；日志写入前脱敏。但会话内容与工具调用由你自己的 DSH 终端处理——隐私最终取决于你终端的配置和你使用的模型服务商。
9. **多实例。** 客户端默认只允许单实例；同一台电脑不要在不同目录重复安装。
10. **名字与内部标识。** 对外名称是 DS Harness Cloud，终端侧称 DSH 终端。内部用户数据目录 `dsh-brain-native`、配置 `brain-config.json`、安装目录 `DS Harness Cloud` 是历史名，保留是为了不破坏已有安装与自动更新。
11. **不是官方项目。** 本项目不是 DeepSeek 官方发布的客户端；界面与 preload 来自 DSH 自身，对外分发前请确认上游项目的使用与再分发条款。
12. **许可证。** 本项目部分壳模块改编自 [anywhere-labs/dsh-desktop](https://github.com/anywhere-labs/dsh-desktop)（MIT），见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 常见问题

**Q：配对码在哪里生成？**
在 DSH 终端的会话里让模型调用 `brain_devices` 工具，`action: "code"`。如果终端里还没有已登录的会话，先用终端启动日志里的带 `token` 登录链接打开 DSH Web，建一个会话即可。

**Q：点「登录」后跳回 127.0.0.1/oauth/callback 报 404？**
请升级到 v1.1.5 及以上：客户端回环代理现在对该回调保留原始 `Host`，DSH 才能识别登录回调。

**Q：为什么换地址、换网络之后不用重新配对？**
设备令牌绑定的是这台客户端，而不是某个地址。换地址或换线路时，客户端用同一个令牌向新地址换一份 Cookie；内网与公网的 Cookie 分开缓存。

**Q：内网 / 公网切换什么时候生效？**
每次页面加载（包括刷新）、打开客户端或点击设置里的「立即重连」时，都会重新探测内网可达性并切到合适线路。

**Q：电脑控制没反应？**
确认客户端在线、Windows 未锁屏、电脑未被防火墙拦住出站；再在终端侧查询设备状态。助手只在任务到来时才启动，这是设计如此。

**Q：GPU 花屏或启动异常？**
设置 → 系统 → 关闭「Chrome 硬件加速」后重启客户端；或临时设置环境变量 `DSH_CLOUD_SOFTWARE_GL=1`。

**Q：更新失败怎么办？**
先确认安装目录有写权限。新版本启动失败会自动回滚到上一版；设置页里可以查看最近一次回滚情况。

## 开发与测试

```bash
# 纯逻辑单测（Node.js，不需要 Electron）
node --test scripts/test-prefs.mjs scripts/test-shell-modules.mjs scripts/test-tunnel.mjs

# 终端侧插件单测（配对码、任务通知队列）
node --test plugins/brain-native-shell/devices.test.mjs plugins/brain-native-shell/notifications.test.mjs

# 同步终端同版本的官方前端静态资源
node scripts/sync-frontend.mjs

# 生成轻量包（约 1 MB）与更新清单 latest.json
node scripts/build-lightweight.mjs
```

### 主要文件

| 文件 | 说明 |
|---|---|
| `main.js` | 主进程：协议转发、本地代理、窗口/托盘/菜单、桌面控制长轮询 |
| `preload-app.cjs` | 官方桌面的 preload（仅把本机路径桥默认关闭，远程场景文件走字节上传） |
| `frontend-dist/` | 与终端同步的官方前端静态文件 |
| `bootstrap.js` | 启动引导：加载失败自动回滚 |
| `updater.js` / `update-safety.js` | 自动更新状态机、校验、原子替换与回滚 |
| `prefs.js` | 客户端偏好默认值与归一化 |
| `pairing.js` | 设备令牌的本地读写 |
| `tunnel.js` | 内置反向 SSH 隧道守护（可选，使用本机 `%APPDATA%\dsh-brain-native\tunnel\id_ed25519_dsh_client`） |
| `security-guards.js` | 权限与导航护栏 |
| `log-safety.js` | 日志脱敏、限流与滚动 |
| `renderer-recovery.js` | 渲染进程崩溃 / 白屏恢复 |
| `browser-guests.js` | 侧栏内置浏览器租约与隔离 |
| `pc-helper.ps1` | Windows 桌面助手 |
| `scripts/` | 前端同步、打包、安装器与测试脚本 |
| `docs/` | 说明文档 |

## 贡献

欢迎提 Issue 和 PR。提交前请：

1. 跑一遍上面的单测，并说明验证方式；
2. 检查 `git diff` 里没有内网地址、域名、令牌、Cookie 或设备信息；
3. 不要提交本机日志、`device.json`、`shared-secret.txt`、带 `?token=` 的链接，或任何含账号信息的截图。

## 关于我们

- GitHub：https://github.com/muchkillhao-ops/DS-Harness-Cloud
- Bilibili：https://space.bilibili.com/97032

## 致谢与许可

- [anywhere-labs/dsh-desktop](https://github.com/anywhere-labs/dsh-desktop)：部分客户端壳模块参考或改编自该项目，MIT 许可，原文见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- DeepSeek Harness 及其前端资源归原作者所有，本项目只提供客户端壳。
- 本项目自身的许可条款待补充。
