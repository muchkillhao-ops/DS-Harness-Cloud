# brain-native-shell（DSH 终端侧插件）

DS Harness Cloud 客户端的配套插件：启动引导（`/__brain_shell__/boot`）、电脑控制通道（`/pc/*`、`pc_c_control`）、设备配对与自动更新接口，以及桌面任务通知。

## 文件

| 文件 | 说明 |
|---|---|
| `index.mjs` | 插件入口：路由、`pc_c_control` 工具、`brain_devices` 工具、隧道公钥授权 |
| `devices.mjs` | 设备注册表与配对码（纯 Node，可单测） |
| `notifications.mjs` | 任务通知纯逻辑：跟踪回合/定时任务事件、通知队列（可单测） |
| `notifications.test.mjs` | `node --test notifications.test.mjs` |
| `devices.test.mjs` | `node --test devices.test.mjs` |
| `package.json` | 插件清单（脚本插件） |
| `fix-tunnel.ps1` / `restart-tunnel.ps1` | 旧版隧道修复脚本（供插件下载路由使用；公钥通过参数传入，不写死） |

## 配置（`cordis.patch.yml`）

```yaml
- insert:
    - id: brain-native-shell
      name: "file:///absolute/path/to/brain-native-shell/index.mjs"
      config:
        sharedSecret: "<管理密钥，必填>"     # 用于管理接口与旧版兼容；不要提交到仓库
        publicOrigin: "https://dsh.example.com"   # 客户端访问终端的地址
        # 可选：
        # deviceStore: "/path/to/brain-devices.json"
        # updatesDir: "/path/to/updates"       # 放 latest.json 与更新包
        # allowLegacySecret: false            # 所有客户端都配对后关闭静态密钥通道
        # tunnelSshTarget: "user@host"        # 登记客户端隧道公钥时的终端 SSH 目标
        # tunnelSshPort: "22"
```

**配置项说明**

| 字段 | 说明 |
|---|---|
| `sharedSecret` | **必填**。管理接口使用；请勿公开或写进仓库 |
| `publicOrigin` | 客户端访问终端的地址 |
| `deviceStore` | 设备注册表路径（默认 `$DSH_HOME/brain-devices.json`） |
| `updatesDir` | 更新清单与更新包目录（默认 `$DSH_HOME/updates`） |
| `allowLegacySecret` | 是否接受旧的共享密钥通道（默认接受；客户端全部升级后建议设为 `false`） |
| `tunnelSshTarget` / `tunnelSshPort` | 可选：登记客户端隧道公钥时的终端 SSH 目标与端口 |

## 安装位置与热加载

建议放到 profile 的插件目录，例如 `$DSH_HOME/profiles/web/plugins-local/brain-native-shell/`（或你的任意目录，用绝对 `file://` 路径指向 `index.mjs`）。

DSH 的 HMR 只替换 **profile 目录内**的已加载模块。若放在工作区目录里开发，改完需要手动复制到 profile 目录，再在插件管理器里禁用/启用或重启 DSH。

## 接口

- `POST /__brain_shell__/boot`：返回 `origin` / `loginUrl` / `injections`
- `POST /__brain_shell__/pair`：一次性配对码换设备令牌（同时接收客户端的隧道公钥 `tunnelPublicKey`）
- `POST /__brain_shell__/pair/by-token`：用 DSH 登录链接签发设备令牌
- `POST /__brain_shell__/pair/code`：管理员生成配对码
- `POST /__brain_shell__/pc/poll`、`/pc/result`、`/pc/status`：电脑控制通道；`/pc/poll` 响应里的 `notifications` 数组会把任务通知带回客户端弹系统通知
- `POST /__brain_shell__/notify`：终端侧脚本/插件下发桌面通知，`{ outcome?, title?, body?, target? }`；`target` 可填客户端 hostname/device 做定向
- `GET /__brain_shell__/update/manifest`、`/update/package`：客户端自动更新
- `GET /__brain_shell__/tunnel/list`：已接入的客户端与线路状态

鉴权：`Authorization: Bearer <设备令牌>`；过渡期也接受旧 `sharedSecret`（`allowLegacySecret: false` 可关闭）。

## 任务通知

监听 `session/event`：用户发起的回合完成（`turn-completed`）或失败（`turn-failed`）、定时任务完成/失败（`schedule-completed` / `schedule-failed`），放进有界队列（20 条 / 10 分钟过期），由客户端现有长轮询带回。用户取消（aborted）与 subagent 会话不通知。

通知内容：**标题 = 会话标题**，**正文 = 固定状态文案**（如“你的任务已完成”“任务未能完成，请打开客户端查看”），不包含用户消息或助手回复原文。500ms 节流与开关（任务通知 / 通知声音）在客户端完成。

## 模型工具

- `pc_c_control`：截图/鼠标/键盘/启动程序（多机在线时用 `device` 参数指定目标机器）
- `brain_devices`：`code` 生成配对码、`list` 列出设备、`revoke` 撤销（同时移除其隧道公钥授权）、`rename` 重命名、`status` 查看接入状态、`tunnel-ssh-target` 查看/设置终端 SSH 授权目标

设备注册表：只存令牌哈希（`brain-devices.json`，权限 600）。每台设备的隧道公钥在终端 `authorized_keys` 中以 `dsh-client-<deviceId>` 标注，撤销时按标注移除。
