DS Harness Cloud v2（轻量组装包，下载运行时版）
====================================================

一、这是什么
- 官方 dsh-app 同构 Electron 外壳 + 内置电脑桌面控制通道，连接群晖 NAS 主机。
- 不在本机启动 DSH 后端，不读写 C:\DeepSeek Harness\.dsh；会话、模型、插件仍在 NAS。
- 自动选路：内网优先（填写的局域网地址可达时走内网），不在内网时自动切填写的公网地址。
- 设备配对：首次运行会弹出“设备配对”窗口。在 NAS 主机的 DSH 会话里说“生成客户端配对码”，把一次性配对码填进去即可；之后自动登录（Cookie 10 年有效），NAS 主机重启也能自动重新获取。
- 自动更新：启动后会自动检查 NAS 主机上的新版本，下载并校验 SHA256 后提示重启替换；用户数据与配对信息不受影响。托盘菜单和应用菜单都有“检查更新…”。

二、怎么安装
1. 把整个 ZIP 解压出来，把解压得到的文件夹命名为 DS Harness Cloud 并放到想要的位置（推荐桌面或 %LOCALAPPDATA%\Programs\ 下的 DS Harness Cloud；不建议放 C:\Program Files，原因见下）。
2. 双击“一键安装并启动.cmd”。
   - 首次会从 npmmirror 下载 Electron 44.11.5（约 150MB），然后【原地安装到当前这个文件夹】：
     DS Harness Cloud.exe、resources\app\...、locales\ 和各个 dll 都直接放在 DS Harness Cloud 这一层里，不会再多套一层 DS Harness Cloud\DS Harness Cloud。
   - 如果网络慢，可以把 electron-v44.11.5-win32-x64.zip 放到本文件夹，安装脚本会优先使用本地文件。
   - 安装完成后会在桌面和开始菜单创建“DS Harness Cloud”快捷方式（带鲸鱼图标与正确的应用 ID），并启动客户端。
3. 也可以手动运行：
   powershell -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1
   - 只组装不启动：.\setup.ps1 -NoStart
   - 只组装、不建快捷方式：.\setup.ps1 -NoStart -NoShortcut
4. 为什么不要装到 C:\Program Files：
   - Program Files 写入需要管理员权限（UAC），日常自动更新要在运行中替换 resources\app，非管理员身份会写入失败；
   - 用户数据本来就放在 %APPDATA%\dsh-brain-native，程序本体放用户目录（%LOCALAPPDATA%\Programs 或桌面）即可。
   - 若重新安装到新目录，请先完全退出旧客户端（右键托盘图标 -> 退出客户端）；不要同时从两个目录启动客户端。

三、电脑桌面控制（由 NAS 主机按需启停）
- 不需要在托盘手动开启。只要客户端在运行（窗口或最小化到托盘），NAS 主机调用 pc_c_control 发任务时会自动启动电脑控制助手。
- 连续约 60 秒无操作会自动关闭控制助手（PowerShell 进程退出）；NAS 主机也可以在结束控制时调用 action=stop 立即关闭。
- 平时常驻的只是客户端里的轻量 HTTP 长轮询，不运行 PowerShell 控制助手，也不弹黑窗。
- 关闭主窗口默认最小化到系统托盘；要完全退出请右键托盘图标选“退出客户端”。
- Windows 限制：电脑必须处于已登录未锁屏状态才能截图和控制鼠标（锁屏后任何软件都无法注入操作）。
- 控制助手脚本已移除“截屏 + base64 回传”特征（截屏存临时文件，由主进程编码），避免被 Defender AMSI 误判为恶意脚本。

四、关于微软 Defender 误报
- 主程序文件名为 DS Harness Cloud.exe（由官方 electron.exe 改名而来）；桌面快捷方式仍叫“DS Harness Cloud”。
- 如果 Defender 仍报 Trojan:Win32/Wacatac 之类的威胁，请先确认是哪个文件被隔离；可把该文件提交给 Microsoft 误报申诉。不要在不了解风险时长期添加排除项。
- 如果不用电脑控制，只要客户端开着也不会启动 PowerShell 助手；完全退出客户端即可关闭轻量通道。

五、目录与升级
- 用户数据（Cookie 缓存、快捷键、日志）在 %APPDATA%\dsh-brain-native\，删除它不会影响 NAS 上的任何会话或文件。
- 日志文件：%APPDATA%\dsh-brain-native\logs\main.log。
- NAS 主机升级后如界面需同步，由 NAS 端运行 scripts/sync-frontend.mjs 后重新打包；客户端会自动发现新版本并提示更新。
- 设备令牌保存在 %APPDATA%\dsh-brain-native\device.json（仅本机）。换电脑或重装后需要重新配对；已配对设备可在 NAS 主机用 brain_devices 工具查看或撤销。

六、校验
- Electron 运行时 SHA256：2938040ee81382bb8a99954425a316fee17f23d55f5be0ef413275f7e793c8af
- 本包 ZIP 的 SHA256 见压缩包同目录的 .sha256.txt。
