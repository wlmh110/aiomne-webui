# AIOmne Web UI

**交给 AI 部署**　请先读 [AIreadme.md](./AIreadme.md)，按目标选择独立静态站或 Hub 托管。文档含构建、登录、验收和回滚步骤。

<p align="center"><img src="branding/icon.png" width="104" alt="AIOmne logo"></p>

[MIT 许可证](./LICENSE) · [English](#english)

这个仓库只构建浏览器端。WebUI 通过 WebSocket 连接 Hub，展示项目、会话、用量和设备状态。Hub、本机 Agent、桌面端和安装脚本在 [aiomne-hub](https://github.com/wlmh110/aiomne-hub)。

在会话中可以缩放 PDF，预览 Word 文档、电子表格和幻灯片内容。为自己的新浏览器登录时可使用一次性配对链接。与他人协作时，可以单独分享一个会话并设置期限和读写权限。详见[配对与分享说明](docs/SHARING.md)。

## 开发

使用 Node.js 22.13 或更高版本，在仓库根目录运行以下命令。

```sh
npm ci
npm run dev:web
```

在电脑的 AIOmne 客户端连接 Hub、启用端到端加密，选择「设备配对」，将 WebUI 地址设为 [本地 WebUI](http://127.0.0.1:5181/)，生成一次性邀请。在浏览器中扫码、打开或粘贴配对链接。公网使用 HTTPS 和 WSS。浏览器只持有自己的设备密钥。可在本机客户端调整权限或撤销单台设备。详见[配对步骤](docs/SHARING.md)和[升级前的安全检查](docs/SECURITY-REVIEW.md)。

## 构建与发布

```sh
npm run typecheck
npm run build
npm run preview
```

将 `apps/web/dist/` 发布到静态网站即可。也可以把产物目录交给 Hub 的 `--static` 选项。详见[部署说明](https://github.com/wlmh110/aiomne-hub/blob/main/docs/INSTALL.md)。首次使用设备配对时，请同时升级 Hub、本机后台和桌面界面。

| 目录 | 用途 |
| --- | --- |
| `apps/web` | TypeScript 与 Vite 网页应用 |
| `packages/client` | 浏览器使用的连接和订阅 SDK |
| `packages/protocol` | 通信协议、数据类型与加密代码 |
| `tools` | 本地 WebUI 开发与截图 |

协议和 SDK 的源码同时保存在两个仓库。调整消息格式时同步更新两端，并检查[协议文档](https://github.com/wlmh110/aiomne-hub/blob/main/docs/PROTOCOL.md)。

## English

For AI-assisted deployment, start with [AIreadme.md](./AIreadme.md).

This repository builds the standalone browser UI. The [server repository](https://github.com/wlmh110/aiomne-hub) provides the Hub, per-machine agent and desktop applications. Each repository includes its own copy of the protocol and SDK so it can build independently.

Use Node.js 22.13 or later. Run `npm ci` and `npm run dev:web` to develop locally on port 5181. In the desktop app, connect to the Hub, enable encryption and open Device pairing. Set the Web UI address to `http://127.0.0.1:5181/` and open the one-time invitation in your browser. Each browser has its own key and can be revoked independently. Run `npm run build` and serve `apps/web/dist/` from a static host or mount it in the Hub. Keep connection credentials out of the static bundle.

## License

AIOmne is distributed under the [MIT License](./LICENSE). Third-party components retain their own licenses.

Keep [THIRD_PARTY_NOTICES.txt](apps/web/public/THIRD_PARTY_NOTICES.txt) in the published static files. Vite includes it in the build output.
