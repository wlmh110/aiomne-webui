# AIOmne 部署手册 · WebUI

给接手部署的 AI。`aiomne-webui` 产出浏览器静态网站。Hub 服务器和安装在电脑上的本机客户端均在 [aiomne-hub](https://github.com/wlmh110/aiomne-hub/blob/main/AIreadme.md)。命令默认在 `aiomne-webui` 根目录执行。

| 要做的事 | 路径 |
| --- | --- |
| 已有可用 Hub，更新网页 | 构建 WebUI → 确认原托管方式 → 发布 → 验收 |
| 新装整套系统 | 从 [整套部署手册](https://github.com/wlmh110/aiomne-hub/blob/main/AIreadme.md) 开始，两个仓库并排检出 |
| 新接入电脑、更新 Codex 或 DSH 会话读取逻辑 | 进入服务器仓的本机客户端章节。网页构建不会安装或更新电脑上的后台程序 |

## 1. 确认目标

先确定网页 URL、Hub 基址、部署主机、原静态目录或容器、当前版本和回滚位置。已部署站点沿用原发布方式。缺少生产目标或访问授权时，可先完成本地构建与预览，明确列出还缺什么。

- WebUI 和 Hub 可以同域，也可分开。示例网页 `https://app.example.com/`，Hub 基址 `wss://hub.example.com`。域名仅作示例。
- 浏览器通过本机客户端的一次性设备邀请登录，构建不需要任何密钥。禁止把令牌、E2E 密钥、连接码或真实用户配置写入 `VITE_*`、HTML、源码、发布目录、聊天或日志。
- 用 `git status --short`、`git rev-parse HEAD` 确认本次版本。用干净检出构建，保留原站点和上一版本。修改协议或 SDK 时，核对两仓的 `packages/protocol` 与 `packages/client` 是否兼容。

## 2. 构建和本地预览

安装 Node.js 22.13 或更高版本及 npm。首次部署先执行 `git clone https://github.com/wlmh110/aiomne-webui.git` 并进入仓库。PowerShell 若限制 `npm.ps1`，使用 `npm.cmd`。

```sh
node --version
npm ci --include=dev
npm run typecheck
npm run build
```

确认 `apps/web/dist/index.html`、`assets/` 内的 JS 和 CSS、终端懒加载分块及图标存在。保留这一份构建产物用于发布和比对。每次构建都会写入新的时间标识。

在本机启动预览，访问 `http://127.0.0.1:5181/`。这是临时验证服务，生产环境直接托管静态文件。

```sh
npm run preview -w @aiomne/web -- --host 127.0.0.1 --strictPort
```

## 3. 发布，按现有架构选择一种

保留完整的 `pdfjs-*/`、`licenses/`、`THIRD_PARTY_NOTICES.txt` 和 `assets/`。PDF 预览需要加载对应版本的字体、解码器和 Worker。检查静态服务对 `.mjs` 和 `.wasm` 分别返回 JavaScript 和 WebAssembly 类型。


### A. 独立静态站

将 `apps/web/dist/` **里面的全部内容** 发布至站点根目录。`index.html` 应位于入口，避免出现多余的 `dist/` 层。仅发布构建产物。使用托管平台时将项目根设为仓库根，构建命令用 `npm ci --include=dev && npm run typecheck && npm run build`，输出目录填 `apps/web/dist`。

自管 Linux 主机可用以下 Bash 示例。先把同一份构建产物传到发布主机，在含 `apps/web/dist` 的目录执行。将 `WEB_ROOT` 设置为已核实的、可写的 AIOmne 专用网站目录。先备份旧版，再传资源，最后原子替换入口。不要清空正在服务的目录。

```bash
set -eu
: "${WEB_ROOT:?请指定已确认的站点目录}"
root=$(realpath "$WEB_ROOT")
test -d "$root" && test "$root" != / || exit 1
test -s apps/web/dist/index.html
rsync -rt --exclude=/index.html apps/web/dist/ "$root/"
install -m 644 apps/web/dist/index.html "$root/.index.html.new"
mv -f "$root/.index.html.new" "$root/index.html"
```

配置 HTTPS。`index.html` 和根入口应重新验证缓存，带内容哈希的 `assets/` 文件可长期缓存。保留旧的哈希文件供尚未刷新的页面加载。示例 Nginx 片段适用于已有 HTTPS 站点的根路径，替换目录后先校验配置再重载。

```nginx
root /srv/aiomne-web;
index index.html;
location / {
    add_header Cache-Control "no-cache";
    try_files $uri $uri/ =404;
}
location /assets/ {
    add_header Cache-Control "public, max-age=31536000, immutable";
    try_files $uri =404;
}
```

页面用 `#projects`、`#ai`、`#machines` 做浏览器内导航。子路径部署时将 `/aiomne` 重定向到 `/aiomne/`，保留相对资源路径。若站点还代理 Hub，将 `/ws` 和 `/api/` 单独转发到 Hub，保留 WebSocket 升级头。纯静态站本身不提供 Hub 的健康接口。

### B. 由 Hub 托管

两个仓库在同一父目录、且要新启动本地 Hub 时，先在 Hub 终端注入 `AIOMNE_TOKEN`，从当前网页仓库切到服务器仓库执行以下命令。服务器仓库应已安装依赖。

```sh
cd ../aiomne-hub
npm run start:server -- --host 127.0.0.1 --port 8787 --rooms main --static ../aiomne-webui/apps/web/dist
```

打开 `http://127.0.0.1:8787/`。公网 TLS 和 Docker 的完整启动命令见 [Hub 部署手册](https://github.com/wlmh110/aiomne-hub/blob/main/AIreadme.md)。

| 现有 Hub 的网页来源 | 仅更新网页时的操作 |
| --- | --- |
| `--static` 或 `AIOMNE_STATIC` 指向磁盘目录 | 向该目录按 A 的顺序发布，通常无需重启 |
| Docker 只读挂载的目录 | 更新宿主机挂载源内的文件，确认容器中也能看到新入口。不要只换宿主机目录的符号链接 |
| 网页打包进自定义镜像 | 保留旧镜像摘要，按原流水线替换网页层，确认服务器程序不变，再切换 Hub 并验证重连。只改容器可写层会在重建时丢失 |

## 4. 登录与验收

1. 确认已升级 Hub、本机后台和桌面端。Hub 的授权目录必须持久可写。用可信电脑的「设备配对」生成只读邀请，打开完整链接或粘贴至登录页。网页只接受一次性配对邀请，切勿向浏览器提供长期桌面连接码、主令牌或房间密钥。升级前查看[配对与分享](docs/SHARING.md)及[旧凭据迁移](docs/SECURITY-REVIEW.md)。
2. 同机调试时，桌面客户端的 Hub 地址可用 `ws://127.0.0.1:8787`，生成邀请时指定 WebUI 地址 `http://127.0.0.1:5181/`。跨设备使用受信任的 HTTPS 和 WSS 地址。静态站独立部署时，邀请中会携带 Hub 地址，操作者应核对跨站确认提示。Hub 地址不带末尾的 `/ws`，代理转发时去掉路径前缀。
3. 检查 Hub 的 `/api/health` 返回 `ok=true`、`protocolVersion=2`。浏览器中 `/ws` 应升级成功，控制台应出现目标设备。打开一条已有会话确认能读取内容，刷新后应自动登录。在隔离环境用第二个浏览器验证单独撤销时第一个仍可用。无需发送指令或操作审批。
4. 页面脚本运行后，可在浏览器控制台查看 `document.documentElement.dataset.build`，核对提交短号和 UTC 构建时间。原始 HTML 中没有这个运行时属性。

**逐文件校验**　在保存了发布产物的网页仓库根目录执行以下 Bash 命令。把 `SITE` 替换为相应入口，保留末尾斜杠。自动核对首页、脚本、样式、懒加载资源和图标。若 CDN 对文件做了改写，需核对改写策略与实际内容。

```bash
SITE='http://127.0.0.1:5181/' node --input-type=module <<'NODE'
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
const dir = 'apps/web/dist';
const base = new URL(process.env.SITE);
if (!base.pathname.endsWith('/')) throw Error('站点入口须以 / 结束');
for (const file of ['/', ...readdirSync(dir, { recursive: true })]) {
  const local = join(dir, file === '/' ? 'index.html' : file);
  if (!statSync(local).isFile()) continue;
  const url = file === '/' ? base : new URL(file.replaceAll('\\', '/'), base);
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  const bytes = Buffer.from(await res.arrayBuffer());
  const mime = res.headers.get('content-type') || '';
  const typeOK = file.endsWith('.js') ? /javascript/.test(mime)
    : file.endsWith('.css') ? mime.startsWith('text/css')
    : file === '/' || file.endsWith('.html') ? mime.startsWith('text/html') : true;
  const ok = res.status === 200 && typeOK && bytes.equals(readFileSync(local));
  console.log(file, res.status, ok ? 'OK' : 'MISMATCH');
  if (!ok) process.exitCode = 1;
}
NODE
```

## 5. 故障处理与回滚

| 现象 | 优先核对 |
| --- | --- |
| 白屏或脚本返回 HTML | 发布目录层级、子路径末尾斜杠、JS/CSS MIME 和缺失分块。HTTP 200 也可能是回退的首页 |
| 新版本没出现 | 核对域名、反代目标、容器挂载、入口缓存及 `data-build`，必要时刷新 CDN 入口 |
| 网页能打开，设备不在线 | 确认 Hub 地址、TLS、WebSocket 升级、目标电脑的房间和设备配对能力 |
| 设备在线却无法读取会话 | 核对同一房间各本机客户端的 E2E 设置和本机权限。更换密钥后重新配对，不要打印密钥 |
| 手机听写不可用 | 核对 HTTPS、麦克风权限和本机客户端的听写能力 |

若上线后验收失败，恢复上一版完整产物或切回原镜像。目录发布时先恢复旧资源，再恢复旧入口。重新核验文件、Hub 健康和会话读取。仅更新网页无需重启本机客户端或 Codex。最终报告版本、访问入口、校验结果、未验证项和回滚位置，省略所有连接凭据。
