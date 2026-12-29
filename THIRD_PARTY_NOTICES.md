# Third-Party Notices（第三方许可说明）

本项目部分客户端壳模块参考或改编了 `anywhere-labs/dsh-desktop`（https://github.com/anywhere-labs/dsh-desktop，分支 `master`）的终端壳实现：

- `log-safety.js`：日志脱敏规则参考 `dsh-desktop-next/src/mask-secrets.ts`。
- `security-guards.js`：权限门控与导航/重定向守卫参考 `dsh-desktop-next/src/electron-permissions.ts`、`frame-navigation.ts`。
- `window-state.js`：主窗口尺寸位置持久化与边界校验参考 `dsh-desktop-next/src/main-window-state.ts`。
- `renderer-recovery.js`：有界渲染恢复状态机参考 `dsh-desktop-next/src/renderer-recovery.ts`。
- `browser-guests.js`：侧栏浏览器 `<webview>` 租约与隔离策略改编自 `dsh-desktop-next/src/browser-guests.ts`。

以上上游文件适用以下 MIT License：

---

MIT License

Copyright (c) 2026 Anywhere Labs

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
