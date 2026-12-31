# gptProvider

一个带管理后台的 **OpenAI 兼容网关**，有两种渠道，每个下游 API Key 选一种：

| 渠道 | 上游 | 适合 |
|---|---|---|
| **Codex 账号** | 你自己的 ChatGPT 账号（通过官方 Codex 登录） | 自己用订阅额度对话、生图，或接入 Codex CLI 的 Responses 工具调用 |
| **OpenAI API** | 你添加的 OpenAI 官方 API Key，按量计费 | 调用官方 API 的客户端、脚本，给团队成员分发子 Key 并限额 |

- 管理后台：账号和 API 上游管理、额度和请求健康度、调用日志、模型列表、生图图库、调试台、API Key（渠道、每月 Token 上限、本月用量）
- 账号可以手动停用 / 启用，额度用完自动停用、重置后自动恢复；失败率过高、登录失效、额度快用完等异常发到飞书群机器人
- Codex 账号渠道：`/v1/chat/completions`、`/v1/responses`（都支持流式，Responses 支持客户端工具调用）、`/v1/images/generations`、`/v1/images/edits`、`/v1/models`
- OpenAI API 渠道：`/v1` 下请求转发到官方 API，函数调用、Embeddings、音频等都能用；多个 Key 按优先级自动切换
- 一键更新：GitHub 发布新版本后，在后台点「更新」即可升级，失败自动回退
- Docker 部署：克隆仓库后一条命令构建并启动，也可以直接用 Node 运行

> **使用须知**：ChatGPT 订阅额度按账号授权给本人使用。**Codex 账号渠道只适合每个人用自己的账号、部署自己的实例、自己使用**，不要开放给他人或转售，否则可能违反 OpenAI 的使用条款并导致账号受限。要给别人用，请用 OpenAI API 渠道：费用记在 API Key 所属的 OpenAI 账户上，Key 的所有者要对经过它的使用负责，并遵守 OpenAI 的使用政策。默认配置只允许本机访问。

---

## 目录

- [Docker 部署（推荐）](#docker-部署推荐)
- [更新](#更新)
- [部署在服务器上](#部署在服务器上)
- [国内网络](#国内网络)
- [数据备份与迁移](#数据备份与迁移)
- [不用 Docker：本地运行](#不用-docker本地运行)
- [环境变量](#环境变量)
- [管理后台](#管理后台) · [接口](#接口) · [官方 API Key 渠道](#官方-api-key-渠道)（[接入 Codex CLI](#接入-codex-cli)） · [调用日志与健康度](#调用日志与健康度) · [告警通知（飞书）](#告警通知飞书) · [生图说明](#生图说明)
- [工作原理](#工作原理) · [限制和注意事项](#限制和注意事项) · [常见问题](#常见问题)
- [维护者：发布新版本](#维护者发布新版本)

---

## Docker 部署（推荐）

### 1. 安装 Docker

- Windows / macOS：安装 [Docker Desktop](https://www.docker.com/products/docker-desktop/)
- Linux：安装 Docker Engine 和 Compose 插件，例如 `curl -fsSL https://get.docker.com | sh`

装好后确认能用：

```bash
docker compose version
```

### 2. 下载源码并启动

```bash
git clone https://github.com/mengxl888/gptProvider.git gptprovider   # 没有 git：apt install -y git
cd gptprovider
docker compose up -d --build
```

`docker-compose.yml` 默认在本机从源码构建镜像。第一次构建要从 Docker Hub 拉取 `node:24-slim`，再用 npm 安装依赖（包括官方 Codex），需要几分钟；网络慢时见[国内网络](#国内网络)。

> 不要只下载 `docker-compose.yml` 然后执行 `docker compose up -d`：源码构建需要完整仓库。预构建镜像 `ghcr.io/mengxl888/gptprovider:latest` 由 GitHub Actions 发布，拉取报 `error from registry: denied` 说明镜像没有发布成功或不是公开的，这时用源码构建，见[常见问题](#常见问题)。

### 3. 打开管理后台

查看启动日志，里面有**管理口令**和一条**快捷登录链接**：

```bash
docker compose logs gptprovider | grep -E "管理口令|快捷登录"
```

在浏览器打开快捷登录链接，或者打开 <http://127.0.0.1:8787/admin> 后输入管理口令。

链接里的 `127.0.0.1` 指 Docker 所在的机器。**部署在服务器上时**，在自己电脑上直接打开这个链接或者 `http://服务器IP:8787` 都打不开，要先按[部署在服务器上](#部署在服务器上)配置访问方式。

### 4. 添加 ChatGPT 账号或 OpenAI API Key

两种渠道可以只用一种，也可以都配：

- **OpenAI API 渠道**：在「API 上游」页点「添加 API Key」，填入 OpenAI 官方 API Key，保存时会自动测试连接，详见[官方 API Key 渠道](#官方-api-key-渠道)。
- **Codex 账号渠道**：在「账号」页点「添加账号」，用下面两种方式之一登录。

| 方式 | 适用场景 | 说明 |
|---|---|---|
| 浏览器登录 | Docker 和浏览器在同一台电脑上 | 自动打开 ChatGPT 登录页，登录完成后回调到 `localhost:1455`，compose 已映射这个端口 |
| 设备码登录 | 任何场景，包括服务器部署 | 打开页面输入代码即可。需要先在 ChatGPT 的「设置 → 安全」里允许设备码登录 |

第一个登录成功的账号会自动设为「当前使用」，Codex 账号渠道的请求默认都走当前账号；有多个账号时可以改成轮询，见[多账号调用策略](#多账号调用策略)。

### 5. 创建 API Key 并调用

在「API Key」页新建一个 Key（只显示一次，记得复制）。新建时选渠道：「OpenAI API」转发到 API 上游，「Codex 账号」走 ChatGPT 账号；还可以设置每月 Token 上限。然后：

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-local-..." \
  -H "Content-Type: application/json" \
  -d '{"model": "gpt-6.1-sol", "stream": true, "messages": [{"role": "user", "content": "你好"}]}'
```

任何支持 OpenAI 接口的客户端都可以用：Base URL 填 `http://127.0.0.1:8787/v1`，API Key 填刚才的 Key。Codex 账号渠道可用的模型以后台「模型」页为准；OpenAI API 渠道以「API 上游」页测试出来的模型为准。Codex CLI 的配置见[接入 Codex CLI](#接入-codex-cli)。

### 常用命令

```bash
docker compose logs -f gptprovider   # 看日志
docker compose restart gptprovider   # 重启
docker compose down                  # 停止（数据保留在数据卷里）
```

---

## 更新

### 后台一键更新（推荐）

GitHub 上发布新版本后，后台会自动发现：概览页出现「发现新版本」提示，侧边栏版本号旁出现橙点。启动时和之后每 6 小时检查一次，也可以在「设置 → 运行信息」点「检查更新」。

点「更新到 vX.Y.Z」后，网关会：

1. 从 GitHub 下载该版本的源码包，放到数据目录 `data/app/<版本>`。
2. 自动重启到新版本，期间服务中断几秒，完成后页面自动刷新。
3. 如果新版本没能正常启动，自动回退到原来的版本，后台会提示更新失败。

下载的版本保存在数据卷里，重建容器也不会丢。启动器每次会在镜像自带的版本和下载的版本中选较新的一个运行。

### 更新运行环境（镜像）

一键更新只更新网关代码。启动器（`launcher.js`）、`Dockerfile`、Node.js、系统依赖或自带的 Codex 有变化时，需要重新构建镜像，在仓库目录执行：

```bash
git pull && docker compose up -d --build
```

改用预构建镜像的，执行 `docker compose pull && docker compose up -d`。数据都在数据卷里，重建不会丢。

### 升级 Codex

**Codex 服务端按客户端版本下发模型目录**，Codex 版本旧了就拿不到新模型。后台每 6 小时检查一次 npm 上的最新版，落后时在「模型」页和概览页提示，点「升级」即可。新版 Codex 装到数据目录 `data/runtime`，重建容器也会保留。

---

## 部署在服务器上

compose 默认只把端口映射到服务器的 `127.0.0.1`，外网访问不到：在自己电脑上打开 `http://服务器IP:8787` 会显示 `ERR_EMPTY_RESPONSE`、拒绝连接或超时，这是有意的。有三种访问方式。

> 下面的设置都写在仓库目录的 `.env` 文件里（compose 自动读取，已被 git 忽略），**不要直接改 `docker-compose.yml`**：以后 `git pull` 会冲突，而且容易出现改了注释行却忘了删行首 `#` 的情况。改完 `.env` 要执行 `docker compose up -d` 才会生效，`docker compose restart` 不会读取新配置。

### 方式一：SSH 隧道（推荐）

不用改任何配置。在自己电脑上执行（Windows 的 PowerShell 也自带 `ssh`），窗口保持打开：

```bash
ssh -N -L 8787:127.0.0.1:8787 -L 1455:127.0.0.1:1455 user@你的服务器
```

隧道保持连接时，启动日志里的快捷登录链接（`http://127.0.0.1:8787/admin#login=...`）在自己电脑上就能直接打开。浏览器登录 ChatGPT 的回调也会经过隧道（`1455` 端口），也可以直接用设备码登录。

### 方式二：用服务器公网 IP 直接访问

适合临时调试。这种方式走明文 HTTP，管理口令和 API Key 都会明文传输，而且任何人都能访问到你的后台；长期使用请用方式一或方式三。

1. 在仓库目录创建 `.env`，把 IP 换成你的服务器公网 IP：

   ```bash
   cat > .env <<'EOF'
   BIND_IP=0.0.0.0
   ALLOWED_HOSTS=localhost,127.0.0.1,1.2.3.4
   EOF
   docker compose up -d
   ```

   两项都要设置：`BIND_IP` 把 8787 对外开放；`ALLOWED_HOSTS` 不包含这个 IP 时，网关会返回 403「Host 不被允许」（这是为了防 DNS rebinding）。
2. 确认已经生效：

   ```bash
   docker exec gptprovider printenv ALLOWED_HOSTS   # 应输出你写的列表；输出为空说明没生效
   docker ps --format '{{.Ports}}'                  # 应包含 0.0.0.0:8787->8787/tcp
   ```

3. 在云服务商的安全组里放行 TCP 8787；服务器开了 ufw 时再执行 `ufw allow 8787/tcp`。
4. 在自己电脑上打开 `http://服务器IP:8787/admin#login=管理口令`。如果这个标签页之前显示过报错，要按 **Ctrl+F5** 强制刷新：只修改链接里 `#` 后面的部分再回车，浏览器不会重新请求服务器，会一直停在旧的报错页上。

这种方式下浏览器登录 ChatGPT 的回调到不了服务器（1455 只对本机开放），添加账号请用设备码登录。

### 方式三：域名 + HTTPS 反向代理

1. 在 `.env` 里设置 `ALLOWED_HOSTS=localhost,127.0.0.1,gpt.example.com`，执行 `docker compose up -d`。端口保持默认的只对本机开放即可，不用设置 `BIND_IP`。
2. 用 Nginx、Caddy 等反向代理到 `127.0.0.1:8787`，**必须配 HTTPS**，否则管理口令和 API Key 会明文传输。
3. 再次提醒：Codex 账号渠道只给自己用。要给别人用，只发 OpenAI API 渠道的 Key，并设置每月 Token 上限。

反向代理的请求体上限应不小于网关上限。网关默认允许 100 MiB，Nginx 可在对应的 `server` 或 `location` 中设置 `client_max_body_size 100m;`；Caddy 如果配置了请求体大小限制，也应允许至少 100 MiB，否则请求会先被代理返回 413。

---

## 国内网络

| 问题 | 解决办法 |
|---|---|
| 源码构建时拉不到 `node:24-slim` | 这个基础镜像来自 Docker Hub。给 Docker 配镜像加速：在 `/etc/docker/daemon.json` 里写 `{"registry-mirrors": ["https://你的加速地址"]}`，再执行 `systemctl restart docker` |
| 源码构建时 npm 太慢 | 在 `.env` 里加一行 `NPM_REGISTRY=https://registry.npmmirror.com`，再执行 `docker compose up -d --build`；后台「升级 Codex」也会用这个镜像 |
| `git clone` 太慢或失败 | 用 GitHub 加速前缀克隆，或者下载源码包：`curl -fsSL https://github.com/mengxl888/gptProvider/archive/refs/heads/main.tar.gz \| tar xz && mv gptProvider-main gptprovider`（这样下载的目录不能 `git pull`，以后重新下载覆盖即可，`.env` 记得保留） |
| 后台「检查更新」失败 | 网关只访问 `github.com`（不依赖 `api.github.com`）。还是访问不了时，在 `.env` 里设置 `GITHUB_PROXY` 为一个 GitHub 加速前缀，例如 `https://your-proxy/`，网关会请求 `https://your-proxy/https://github.com/...` |
| 后台「升级 Codex」失败 | 在 `.env` 里设置 `NPM_REGISTRY=https://registry.npmmirror.com` |
| 访问 ChatGPT 失败 | 网关所在机器需要能访问 `chatgpt.com` 和 `auth.openai.com` |
| API 上游测试提示「连接失败」 | 网关所在机器需要能访问 `api.openai.com`；访问不了时，在上游的 Base URL 里填一个能到官方 API 的转发地址 |

---

## 数据备份与迁移

所有数据都在数据卷 `gptprovider-data`（容器内 `/app/data`）里：

| 内容 | 位置 |
|---|---|
| 各账号的 Codex 登录凭据 | `accounts/<id>/home/auth.json` |
| 管理口令、下游 API Key（只存哈希）、上游 OpenAI API Key（明文，转发时要用）、设置、告警配置（飞书 Webhook 和密钥）、模型目录 | `store.json` |
| 调用日志 | `requests.db` |
| 生成的图片 | `images/` |
| 一键更新下载的版本、升级后的 Codex | `app/`、`runtime/` |

备份和恢复：

```bash
# 备份到当前目录的 backup.tgz
docker run --rm -v gptprovider_gptprovider-data:/data -v "$PWD":/backup alpine tar czf /backup/backup.tgz -C /data .
# 恢复（先 docker compose down）
docker run --rm -v gptprovider_gptprovider-data:/data -v "$PWD":/backup alpine sh -c "cd /data && tar xzf /backup/backup.tgz"
```

数据卷的完整名字是「compose 项目名_gptprovider-data」，项目名默认是 compose 文件所在的目录名，可以用 `docker volume ls` 查看。**备份文件里有账号凭据和上游 API Key，不要分享给别人。**

---

## 不用 Docker：本地运行

需要 Node.js 22.13+。

```bash
git clone https://github.com/mengxl888/gptProvider.git
cd gptProvider
npm install   # 安装依赖（包括官方 Codex）
npm start
```

终端会打印管理后台地址、管理口令和快捷登录链接，数据在项目的 `data/` 目录。一键更新同样可用，前提是用 `npm start` 启动；直接运行 `node src/server.js` 时无法自动重启，后台会提示。

---

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8787` | 端口 |
| `HOST` | `127.0.0.1`（Docker 里是 `0.0.0.0`） | 监听地址 |
| `ALLOWED_HOSTS` | `localhost,127.0.0.1,::1` | 允许访问的 Host（域名/IP），逗号分隔，`*` 表示不限制 |
| `MAX_REQUEST_BODY_MB` | `100` | 请求体上限，单位 MiB；可设为 `1`–`1024` 的整数 |
| `DATA_DIR` | `data/`（Docker 里是 `/app/data`） | 数据目录 |
| `GITHUB_PROXY` | 空 | 一键更新访问 GitHub 时使用的代理前缀 |
| `UPDATE_REPO` | `mengxl888/gptProvider` | 一键更新的来源仓库（fork 后可改成自己的） |
| `NPM_REGISTRY` | npm 官方源 | 升级 Codex 和源码构建时使用的 npm 镜像 |
| `CODEX_BIN` | 自动查找 | 指定 `codex.exe` 或 `@openai/codex/bin/codex.js`，指定后后台不提供 Codex 升级 |
| `TZ` | `Asia/Shanghai`（compose） | 时区 |

Docker 部署时，`ALLOWED_HOSTS`、`MAX_REQUEST_BODY_MB`、`GITHUB_PROXY`、`NPM_REGISTRY` 写在仓库目录的 `.env` 里，compose 会自动传给容器；`.env` 里的 `BIND_IP` 控制 8787 映射到服务器的哪个地址（默认 `127.0.0.1`，`0.0.0.0` 表示对外开放）。改完执行 `docker compose up -d` 生效。

---

## 管理后台

| 页面 | 内容 |
|---|---|
| 概览 | 当前账号、Codex 额度、模型数、图片数、请求健康度、新版本提示、接入示例（cURL / Python / Node / 生图 / Codex CLI 配置） |
| 账号 | 调用策略（当前账号 / 平均轮询 / 按权重 / 按 Key 分配）、额度用完自动停用、账号限额（并发上限、每分钟请求上限）、每个账号的权重和分配比例（按 Key 分配时显示绑定的 Key 数）、正在处理的请求数和最近 1 分钟的请求数；添加账号（浏览器登录或设备码登录）、账号 JSON 导入 / 导出、请求记录与健康条、额度进度条、官方重置次数与到期明细、手动使用一次重置、凭据更新时间、设为当前、停用 / 启用、重新登录、改名、删除 |
| API 上游 | 添加 OpenAI 官方 API Key（Base URL、Organization、Project、优先级），测试连接并列出可用模型，请求记录与健康条，冷却状态，启用/停用、编辑、删除 |
| 日志 | 调用明细、成功/失败统计、健康条，可按账号或上游、状态、接口、来源筛选 |
| 告警 | 服务标识、飞书群机器人（Webhook、签名校验，显示已保存密钥的首尾几位）、时区和与飞书的时间差；Codex 账号告警（失败率、登录失效、额度、没有可用账号）和 API 上游告警（失败率、Key 无效）分开设置；重复提醒和恢复通知、正在告警的异常、最近通知记录 |
| 模型 | 当前账号可用模型、推理强度、输入类型；自动刷新，也可以手动立即刷新 |
| 生图 | 输入描述直接生图（画幅、透明背景、1–4 张），图库浏览、查看改写后的提示词、下载、删除，一键清空图库 |
| 调试台 | 流式对话测试，支持 system 提示词、推理强度、附加图片；选 `gpt-image-2` 时直接生图 |
| API Key | 新建、编辑、删除 Key（只保存哈希）；选择渠道、设置每月 Token 上限、查看本月请求数和 token 用量 |
| 设置 | 服务标识（显示在浏览器标签页标题最前面、左上角和飞书告警里，部署多个网关时用来区分，和「告警」页共用；不填时显示访问地址）、默认模型、对话中允许生图、失败时换账号重试、过载时切换备用模型（及备用模型列表）、失败时改用 API 上游、联网搜索；网关版本和一键更新（含各版本更新说明）、Codex 版本和升级 |

支持亮色和暗色主题，手机宽度也能用。

**模型自动刷新：** app-server 自己每 4.5 分钟在线同步一次模型目录（`codex-rs/app-server/src/models_refresh_worker.rs`）。网关每 5 分钟读取一次当前账号的完整模型目录（包括隐藏的 Codex 系统模型）和额度并持久化。切换账号、登录成功后也会立即刷新。后台页面每 20 秒自动更新状态。

### 官方额度重置

「账号」卡片中的「官方额度重置」显示该账号的可用重置次数，展开「到期明细」查看每份重置的有效期。点「查询重置额度」向官方重新查询；原有的刷新额度和后台定时刷新也会同步这些信息。数据来自 [Codex 官方 App Server](https://learn.chatgpt.com/docs/app-server) 的 `account/rateLimits/read`，由当前账号独立的 Codex 登录鉴权。

- **使用一次重置**：点击并确认账号后，通过官方 `account/rateLimitResetCredit/consume` 兑换一次，由官方选择可用重置并判断适用的额度窗口。不会自动消耗，也不会在本地直接把额度改成零。
- **剩余次数与有效期**：以官方 `availableCount` 为准，明细可能只返回一部分。只返回次数时显示「暂未提供到期明细」；没有返回次数时显示未知，不当作零。未设置到期时间的明细会单独标明。
- **结果**：成功或已兑换时重新读取额度；没有符合条件的额度窗口、没有可用次数时显示官方返回的结果。兑换结果已确认但查询失败时会提示继续查询，避免误当成兑换失败。
- **网络中断**：同一次兑换会保存并复用幂等标识，按钮变为「重试确认上次重置」。刷新页面或重启网关后仍可继续确认该次操作，结果未明时不能换一个标识重复兑换。
- **兼容性**：从 Codex 0.165.0 起已确认支持，无需开启实验功能；更旧版本未返回信息或不支持兑换时，页面会提示先升级 Codex。账号是否拥有重置次数取决于官方权益。

### 多账号调用策略

在「账号」页顶部选择 Codex 账号渠道的请求怎么分配到各账号：

| 策略 | 分配方式 |
|---|---|
| 当前账号（默认） | 所有请求走「当前使用」的账号，和以前一样 |
| 平均轮询 | 已登录的账号轮流分摊 |
| 按权重 | 按每个账号的权重分配，比例等于权重之比。例如权重 3 和 1，约 75% 和 25% |
| 按 Key 分配 | 每个 API Key 固定用一个账号，这个 Key 的所有请求都走它；各账号分到的 Key 数按权重均分（权重相同就是平均分） |

- **权重**：点账号卡片上的「权重」修改，0–100 的整数，默认 1；权重 0 表示不参与轮询。卡片上同时显示这个账号预计分到的比例。
- **按 Key 分配**：绑定关系存在 `store.json` 的 `keyAccountBindings`，重启不变。新 Key 首次请求时绑到「最近 24 小时用过的 Key 数 ÷ 权重」最小的账号。绑定的账号停用、额度用完自动停用、登录失效、权重改成 0 或被删除时改绑到最空的账号；只是这次请求用不了它（新会话遇到限额满了、生图但它是 Free 套餐、重试时已经失败过）时，临时借用按 Key 固定排序的下一个账号，不改绑定。Key 空闲 1 小时以上再来请求时，别的账号更空才挪过去，连续使用中的 Key 不会被挪动。API Key 页会显示每个 Codex Key 绑定的账号。统一混合池只在「账号优先 / API 优先」模式的账号组内使用这个策略。
- **同一会话固定账号**：带会话标识的请求（Responses 的 `prompt_cache_key`，或 Codex CLI 发的 `session_id` 等请求头）同一个会话始终用同一个账号，账号上游的提示词缓存才能命中，加密推理也不会被送到别的账号；不同会话再按策略分摊。所以按权重分配的是会话数，会话很少时比例会有偏差。没有会话标识的请求（例如普通 Chat Completions）逐个请求分配。
- **停用 / 启用**：账号卡片底部的暂停按钮手动停用账号，停用后不给它分配任何请求（轮询、换账号重试都不会用它），卡片变灰并标「已停用」；点播放按钮重新启用，启用时会立即刷新一次状态和额度。
- **额度用完自动停用**（「账号」页的开关，默认开启）：账号的 Codex 额度用满时自动停用，卡片标「额度用完 · 已停用」，额度到了重置时间自动恢复。请求遇到 429 时网关会立即刷新这个账号的额度，不用等定时刷新。关闭这个开关时，额度用满的账号只在还有其他账号可用时暂时跳过，没有别的账号时仍会用它，由上游返回真实的额度错误。生图额度用满不影响对话，不会停用账号。
- **账号限额**（「账号」页，每个账号两条上限，填 0 表示对应项不限）：
  - **并发**（默认 2）：正在处理的上游生成尝试数，从预留位置到尝试结束或响应关闭；等待首段输出也占一个位置，空闲 HTTP 连接不计数。升级时还是旧默认值 6 的改为 2（只迁移一次），自己设过的值保留。
  - **每分钟请求数**（默认 30）：任意 60 秒内开始的上游生成尝试数（滑动窗口），每次换账号、换备用模型的重试都算一次，挡住短时间内的密集请求，避免触发账号限流。旧版的 `accountMaxPerMinute` 设置不再生效，新设置是 `accountMaxRequestsPerMinute`。

  进行中的会话（最近 30 分钟内有过请求）遇到原账号满载时，在原账号排队等空位，先到先得，也排在新请求前面，不换到别的账号：同一会话在账号间来回跳会丢掉提示词缓存，也像是多个账号在共享会话。最多等 30 秒，仍没有空位就返回内部 `503 account_busy`；等待期间原账号进入冷却或被停用，则重新选账号。日志详情的「等待空位」显示等了多久，账号卡片显示正在等待的请求数。

  新会话和没有会话标识的请求选账号时先跳过已满的账号：轮询直接分给有余量的账号；同一个 Key 的新会话临时借用别的账号，不改绑定；「当前账号」策略下当前账号满了也临时借用其他账号。所有账号都满了直接返回内部 `503 account_busy`（每分钟上限触发时附 `Retry-After`），不排队。返回 `account_busy` 后，启用失败兜底时转 API 上游，不再换账号。统一混合池按自己的规则选节点，不在满载的账号上等待。网关自己的限额拒绝不计入账号失败率告警。换模型或账号前归还本次位置，下一次尝试重新检查限额。刷新额度和模型目录等后台操作不占位置。账号卡片显示「并发 x/上限 · 1 分钟 y/上限」，满了时标出是哪条上限。
  在「API Key → 编辑」为受信任的 Codex Key 开启「子 Agent 不计入账号并发」后，明确标记为子 Agent 的 Responses 请求不计入网关并发上限，账号卡片会单独显示正在处理的豁免子流；每分钟请求上限照样计算，因为上游看到的请求数不分主从。未标记的请求两条上限都适用。客户端可以自行设置标记，只应给受信任的客户端开启；账号可用性、会话路由、Key 月用量上限和上游限额不变。
- **当前账号不可用时**：「当前账号」策略下，当前账号被停用、额度用完自动停用或登录失效时，请求改用其他可用的账号（同一会话仍固定在同一个账号）。一个可用的账号都没有时返回 503（`account_disabled` / `account_quota_exhausted` / `account_not_ready`），开了「失败时改用 API 上游」则交给上游。
- **自动跳过**：没登录好（已失效）的账号不参与。生图请求只在能生图的账号（非 Free 套餐）里选。网关每 5 分钟刷新一次会分到请求的账号（轮询时是参与轮询的账号，「当前账号」策略下是当前账号；当前账号不可用时还有其他启用的账号）的状态和额度，停用的账号不刷新。
- **默认账号**：轮询模式下「当前使用」的账号显示为「默认」，`/v1/models` 和模型页用它的模型目录；没有可轮询的账号时请求也走它（它也不可用时报错）。
- **资源**：每个账号一个 codex app-server 进程，轮询时各账号的进程都会常驻，账号越多占用的内存越多。
- **账号导入 / 导出**：账号卡片上的下载按钮会导出包含官方 `auth.json` 登录凭据的 JSON；账号页顶部可以导入这个文件，网关会创建一个新账号、校验凭据并刷新额度和模型目录。导入不会覆盖现有账号。导出的文件等同于登录凭据，只保存在本地并妥善删除，不要上传或发给别人。
- 日志的「账号 / 上游」列记录每个请求实际用的账号，可以按账号筛选，核对分配是否符合预期。

---

## 接口

下面是 **Codex 账号渠道**的接口。OpenAI API 渠道的 Key 把 `/v1` 下的请求转发到官方 API，见[官方 API Key 渠道](#官方-api-key-渠道)。

| 接口 | 说明 |
|---|---|
| `GET /v1/models` | 当前账号可用的模型（来自 Codex `model/list`，包含隐藏系统模型），非 Free 账号额外包含 `gpt-image-2`、`gpt-image-1.5`、`gpt-image-2.5-flare`、`gpt-image-2.5-sunburst`、`gpt-image-2.5` 这些生图别名 |
| `POST /v1/chat/completions` | 支持流式、非流式和 `stream_options.include_usage` |
| `POST /v1/responses` | 流式/非流式、推理摘要、结构化输出、客户端工具调用、内置工具 `image_generation` / `web_search`；普通对话支持 `previous_response_id`，工具调用需完整 `input`，详见下文 |
| `POST /v1/images/generations` | 文生图，返回 `b64_json`（默认）或 `url` |
| `POST /v1/images/edits` | 图片编辑，支持 OpenAI SDK 的 multipart 表单（`image` / `image[]`，最多 5 张） |
| `GET /images/<id>.png` | 生成的图片文件（文件名是随机 id，不需要鉴权） |
| `GET /healthz` | 健康检查，返回版本号 |

```python
from openai import OpenAI
import base64

client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="sk-local-...")

# 对话
print(client.chat.completions.create(model="gpt-6.1-sol", messages=[{"role": "user", "content": "你好"}]).choices[0].message.content)

# Responses 接口
r = client.responses.create(model="gpt-6.1-sol", instructions="用中文回答", input="你好")
print(r.output_text)
r2 = client.responses.create(model="gpt-6.1-sol", previous_response_id=r.id, input="刚才我说了什么？")

# 文生图
img = client.images.generate(model="gpt-image-2", prompt="一只戴着宇航员头盔的橘猫，扁平插画风格", size="1024x1024")
open("cat.png", "wb").write(base64.b64decode(img.data[0].b64_json))

# 图片编辑
img = client.images.edit(model="gpt-image-2", image=open("cat.png", "rb"), prompt="把背景换成柔和的粉色")
open("cat-pink.png", "wb").write(base64.b64decode(img.data[0].b64_json))
```

### 对话参数映射

| OpenAI 参数 | 转换方式 |
|---|---|
| `system` / `developer` 消息 | Codex `developerInstructions` |
| 多轮 `messages` | 拼成一段对话记录，作为单个回合的输入 |
| `image_url`（URL 或 data URL） | Codex 图片输入 |
| `model` | 不填时用后台设置的默认模型，再不填用 Codex 默认模型；填任意 `gpt-image-*` 时这一轮固定生图 |
| `reasoning_effort` | 回合 `effort` |
| `service_tier` | 按「Codex 速度档位」设置处理；Fast 使用 `priority`，标准速度使用 `default` |
| `response_format: json_schema` | 回合 `outputSchema` |
| `response_format: json_object` | 追加一条"只输出 JSON"的指令 |
| 推理摘要、模型的中间说明 | 放在 `reasoning_content` 字段（流式和非流式都有） |
| 生成的图片 | 存进图库，回复里以 Markdown 图片 `![image](http://<Host>/images/...)` 返回 |

Chat Completions 不支持 `tools` / function calling（会返回 400，需要工具调用时使用 `/v1/responses`），也不支持 `n > 1`。`temperature`、`max_tokens` 等采样参数会被忽略，Codex 不开放这些参数。

### Responses 接口（`/v1/responses`）

普通对话、生图和内置联网搜索通过 Codex app-server 执行，参数映射如下：

| Responses 参数 | 转换方式 |
|---|---|
| `input` | 字符串，或消息数组（`input_text`、`input_image` 的 URL / data URL、历史里的 `output_text`），和对话接口一样拼成一轮输入 |
| `instructions` | Codex `developerInstructions`。和官方一致，不会沿用到用 `previous_response_id` 续聊的下一轮 |
| `previous_response_id` | 网关在内存里保存每次的对话记录，6 小时有效，重启后失效；`store: false` 时不保存 |
| `reasoning.effort` / `reasoning.summary` | 回合 `effort` / `summary`，推理摘要输出为 `reasoning` 项 |
| `text.format` | `json_schema` 转成回合 `outputSchema`；`json_object` 追加"只输出 JSON"的指令 |
| `tools: [{type: "image_generation"}]` | 允许生图，输出 `image_generation_call`，`result` 是 base64 图片，同时存进图库 |
| `tools: [{type: "web_search"}]`（或 `web_search_preview`） | 允许联网搜索，输出 `web_search_call` |
| `stream: true` | 标准 Responses SSE 事件，从 `response.created` 到 `response.completed`，不发 `[DONE]` |

和官方语义一样：请求里没带 `image_generation` / `web_search` 工具时，不会生图，也不会联网搜索。`model` 填任意 `gpt-image-*` 时这一轮固定生图。

**客户端工具调用**：请求带有 `function`、`custom`、`namespace` 等客户端工具，或 `function_call` / `function_call_output`、`custom_tool_call` / `custom_tool_call_output` 等历史项时，自动改用原生 Responses 转发（账号按[调用策略](#多账号调用策略)选择）。工具定义、调用 ID、工具结果和加密推理项保留原始结构，工具在客户端执行；Codex CLI 可直接使用「Codex 账号」渠道的 Key。

- `input` 含 `additional_tools` 项，或客户端明确发送 `x-openai-internal-codex-responses-lite: true` 时，也走原生转发。客户端提供的 Lite 头会原样透传，缺失时不会自动添加。
- 原生转发的 User-Agent 按设置页「User-Agent 改写」处理，改写后的值是网关里安装的 Codex 自己会发的 UA，形如 `codex_cli_rs/0.177.3 (Debian 12.0.0; x86_64) unknown`：版本号取「运行信息」里的 Codex 版本，在后台升级 Codex 后自动跟着变；系统部分取 codex app-server 报告的真实值（还没启动过 app-server 时按本机信息推算）。设置页会显示当前实际的值。
  - **统一改写**（默认）：不管客户端发来什么 UA，都改成上面的值。
  - **只改写异常 UA**：只有官方 Codex 客户端的 UA 原样保留，其余一律改写。官方 UA 必须以 `codex_cli_rs`、`codex_exec`、`codex-tui`、`codex_vscode`、`codex_atlas`、`codex_chatgpt_desktop` 或 `Codex Desktop` 开头并紧跟 `/版本号`，区分大小写；只是包含 codex 字样或自称 codex 的第三方客户端不算。
  - 管理接口：`PUT /admin/api/settings {"userAgentMode": "always" | "non_codex"}`，改了立即生效。
  - 这个设置只管原生转发。不走原生转发的对话请求由 codex app-server 发出，UA 由 app-server 决定，日志记录它实际使用的 UA。User-Agent 仅用于协议兼容，不用于认证，账号认证仍使用登录令牌。OpenAI API 渠道（包括失败后改用 API 上游）转发给上游的 User-Agent 也按这个设置改写。
- 原生转发按官方 Codex 客户端的方式和账号上游通信，这些直接影响上游的缓存命中和首字时间：
  - **路由 Cookie**：上游（Cloudflare）每个响应都会下发负载均衡的会话粘性 Cookie（`__cflb`、`__oailb` 等）。网关按账号和有效速度档位分别保存并在后续请求带回去，让同一档位的请求固定落到同一组后端，提示词缓存才能命中；如果上游把 `priority` 请求终态降为 `default`，该响应的 Cookie 不会继续污染 Fast 路由。只保存 Cloudflare 基础设施 Cookie 和 `__oailb`（白名单同官方客户端），不保存任何账号、会话、登录类 Cookie；只存在内存里，网关重启后重新建立。
  - **客户端标识**：`originator` 和 `version` 都跟着实际发出的 User-Agent 走。保留官方 Desktop 的 UA 时不会混用网关 CLI 的版本号。日志详情的「上游时间线」会显示实际发送的客户端标识、版本和路由提示。
  - **路由提示和会话标识**：补发 `x-codex-routing-hint`（按实际发给上游的模型和速度档位生成），并原样转发客户端带来的 `x-codex-window-id`、`x-codex-turn-metadata`、`x-codex-parent-thread-id`、`x-openai-subagent`。
  - 日志详情的「上游时间线」会显示这次请求带回了哪些路由 Cookie（只显示名字）、上游下发了哪些，以及 `cf-ray`（末尾是 Cloudflare 接入点）。
- **Fast 是否生效**：日志详情的「速度档位」区分客户端请求、网关发送、上游开场和上游终态。发送 `priority` 只代表请求了 Fast；以终态 `service_tier` 为准，终态未回报就标为未确认，费用估算不会把请求档位当实际档位。账号的模型目录只表示有没有列出 Fast，不代表当次请求的额度或降档原因。旧日志没有记录档位来自哪个事件，不能据此确认终态。
- **Fast 对照测速**：上游回报的 `service_tier` 是否能说明 Fast 有没有生效，网关无法从字段本身确认；Fast 的实际效果是速度，所以用速度判断。账号卡片底部的「Fast 对照测速」按钮（折线图标）会用这个账号依次发 5 次真实请求，同样的提示词、推理强度 low，量出首字和输出速度：
  - **官方程序 · 标准 / Fast**：对照组。为这次测速单独起一个官方的 codex app-server，用官方命令行 `codex exec` 的身份（originator 和 User-Agent 都是 `codex_exec`），标准对照显式关闭 `service_tier=default` 和 `features.fast_mode=false`，Fast 对照显式启用 `service_tier=fast` 和 `features.fast_mode=true`，不继承网关当前的档位设置；请求由官方程序自己发出，和官方客户端完全一样；用完就关。不用网关平时那个 app-server，是因为它对上游报的名字是 `codex_local_gateway`。表格下方会显示官方程序这次实际使用的 User-Agent。
  - **网关转发（HTTP）· 标准 / Fast**：网关平时的转发方式。
  - **网关转发（WebSocket）· Fast**：官方客户端默认用 WebSocket，网关用 HTTP，所以另测一次。
  - 结论按开 Fast 后的输出速度是否达到标准的 1.25 倍判断：官方程序开 Fast 也不变快，说明上游没有给这个账号（或这个模型）实际的加速，不是网关的问题；官方程序和网关转发都变快，说明 Fast 已经生效，回报的 `default` 不能当成没生效；只有 WebSocket 变快，说明需要把转发改成 WebSocket。
  - 全程约 1–2 分钟，会消耗这个账号的额度（Fast 的几次按 Fast 计），记入调用日志（来源是调试台）。单次测速有波动，拿不准时再测一次。管理接口：`POST /admin/api/accounts/:id/fast-benchmark {"model": "...", "variant": "official-standard" | "official-fast" | "native-standard" | "native-fast" | "native-fast-ws"}`，一次跑一种。
- 原生转发的请求体把 `model`、`stream`、`service_tier` 放在最前面（官方客户端的字段顺序：上游网关会在读完整个 `input` 之前先看这几个路由字段），包括网关按设置强制 Fast 时后加的 `service_tier`。
- **Fast 账号检测**：在「账号」页点对应账号的闪电图标，输入模型 ID。网关用指定账号发送一次短原生 Responses 请求，不带会话历史、Lite 头或已有路由 Cookie，不换账号、不重试，也不改全局设置。检测会用少量 Codex 额度，并记录在「调试台」来源的日志中。若终态仍为 `default`，说明在网关当前账号和上游连接上，短请求也复现了标准档；上游并未提供降档原因。
- 原生转发将 `input` 中 `system` 消息的角色按原位置转换为 `developer`，保留消息顺序和内容；工具调用、工具结果及其他历史项保持原样。
- 网关向账号上游发送 `store: false`、`stream: true`；下游使用 `stream: true` 时原样接收 SSE，使用 `stream: false` 时汇总最终 Response 为 JSON。
- 原生转发路径不支持 `previous_response_id`，每次需在 `input` 中带齐对话、模型输出（包括推理项）和对应工具结果；不会把工具结果拼成普通文本。
- 原生转发兼容接受正整数 `max_output_tokens`，但账号上游不支持该参数，转发时会忽略它，并通过响应头 `x-gptprovider-ignored-parameters: max_output_tokens` 提示；该参数无法保证输出 Token 的硬上限。非法值返回 400。
- `temperature`、`top_p`、`conversation` 等其他不支持的参数仍返回 400。
- 「设置 → Codex 速度档位」有三种选择：**按客户端决定**（默认，保留请求里的速度选择）、**Fast（加速）**（强制向上游请求 Fast，实际档位由上游决定）、**关闭 Fast**（清除原生转发请求里的 Fast 选择，并在 app-server 请求标准档）。切换后会重启账号 app-server，使普通对话和 Responses 请求立即使用新策略。
- 工具是否可用仍取决于当前账号、模型和账号上游的支持范围。`/v1/chat/completions` 的工具调用保持不支持。
- 不支持 `background`、WebSocket 和 `GET /v1/responses/{id}`。普通对话转换路径也不支持 `input_file` / `file_id`。

---

## 官方 API Key 渠道

在「API 上游」页添加 OpenAI 官方 API Key，再新建一个渠道为「OpenAI API」的下游 Key。用这个 Key 调用 `/v1` 下的接口，网关会转发到配置的 API 上游。除了下面说的 Responses 速度档位和流式 Chat 用量处理，请求体和响应都不做改动：

```
客户端 ──/v1/...（sk-local-…）──▶ gptProvider ──/v1/...（你的 sk-proj-…）──▶ api.openai.com
```

- **所有官方接口都能用**：Responses 和 Chat 的函数调用、`function_call_output` 回传、结构化输出、`previous_response_id`、Embeddings、音频、图片、文件、`DELETE`/`GET` 等，跟直接调官方一样。multipart 和二进制响应也原样转发。
- **Responses 速度档位**：`POST /v1/responses`（包括从 Codex 账号渠道回退过来的请求）按「设置 → Codex 速度档位」处理。选「Fast（加速）」时发送 `service_tier: "priority"`；「关闭 Fast」时发送 `"default"`；「按客户端决定」时保留客户端的选择。日志分别显示客户端请求、发给上游和上游终态。只有终态回报 `priority`（或兼容上游的 `fast`）才确认 Fast；未回报时留空，不按 Fast 估算费用。
- **转发的请求头**：`Content-Type`、`Accept`、`OpenAI-Beta`、`User-Agent`、`Idempotency-Key`。其中 `User-Agent` 按设置页「User-Agent 改写」处理：默认统一改成网关里安装的 Codex 的 UA，也可以选只改写非 Codex 客户端的 UA。`Authorization` 换成上游的 Key，上游配了 Organization / Project 时带上对应的头。响应会去掉 `openai-organization`、`openai-project`、`set-cookie` 等头，不把上游账户信息透露给下游。
- **模型列表**：「OpenAI API」渠道的 `GET /v1/models` 汇总所有启用上游的模型，按模型 ID 去重，保留上游返回的模型信息。目录缓存 60 秒；某个上游不可用时仍返回其他上游的模型。
- **多个上游**：优先选择已公布支持请求模型的上游，再尝试目录未知或可能过期的上游；同组内按优先级从高到低使用，相同优先级轮流分摊。JSON 和 multipart 上传请求都支持按模型选择上游。遇到模型不存在、401/403/429/5xx 或连不上时自动换下一个；其他参数错误不重试。出错的 Key 冷却一段时间（Key 无效 10 分钟，429 按 `retry-after`、默认 30 秒，5xx 15 秒，连不上 30 秒），期间排到最后，所有 Key 都在冷却时仍会尝试。流式输出开始后不会再切换。全部失败时，返回最后一个上游的原始错误。
- **用量和额度**：从响应的 `usage` 里记 token，流式响应边转发边解析。流式 Chat 请求没带 `stream_options.include_usage` 时，网关会替客户端加上，再把多出来的用量块从回给客户端的流里去掉，所以 token 照样能记上。下游 Key 可以设置**每月 Token 上限**（本自然月的输入 + 输出），到了上限返回 429 `insufficient_quota`，Codex CLI 遇到这个错误会直接停止，不会反复重试。
- **日志**：每个请求记一条，「账号 / 上游」列是实际使用的上游，`GET /v1/models` 不记。上游卡片上的健康条只统计最终落到这个上游的请求。
- **不支持**：WebSocket（Codex CLI 自定义 provider 默认就用 HTTP，不受影响）。所有渠道的请求体默认上限为 100 MiB，可用 `MAX_REQUEST_BODY_MB` 调整。
- **费用**：按 OpenAI API 价格计在上游 Key 所属的账户上。部分新模型需要先在 OpenAI 平台完成组织验证才能调用。

### 统一路由与 API 上游日额度

「路由调度」独立菜单可以让账号和 API 上游同时参与分配，无需等账号不可用才调用 API。全局模式作用于「账号 / 混合池」（原 Codex 账号）渠道的下游 Key；「OpenAI API」渠道仍只使用 API 上游。

| 运行模式 | 分配方式 |
|---|---|
| 原有模式（默认） | 继续使用账号页策略和设置页失败兜底开关 |
| 账号优先 | 有支持模型的可用账号时先用账号，失败后尝试 API |
| API 优先 | 先用支持模型且日额度可用的 API，失败后尝试账号 |
| 统一轮询 | 每个可用账号、API 上游各作为一个节点，轮流分摊 |
| 统一加权轮询 | 每个节点按自身权重分配，权重 0 不参与 |

- **API 内部策略**：在路由页选择优先级、平均轮询或加权轮询。优先级模式数字大的先用；API 的权重在上游编辑框配置，账号权重在账号页配置。混合轮询不受旧账号页「当前账号」限制。
- **模型和失败处理**：已知不支持请求模型、手动停用、额度耗尽的节点跳过；混合模式同时跳过冷却节点。带会话标识的请求尽量固定到同一节点；不可用后重新选择。Responses 的 `previous_response_id` 续聊固定在产生该 ID 的节点，节点不可用或失败时明确报错，不跨节点重放；归属记录在内存保留 6 小时，服务重启后需要开始新对话。只在尚未输出响应时跨节点重试，开始流式输出后不重发。Codex 账号之间的失败换号同样受「失败时换账号重试」开关控制：关闭时不横向切换其他账号，开启时最多尝试 3 个不同账号（对话和 Responses 的上游过载先在同账号同模型重试最多两次；续聊只可重试原所属节点）。可用的其他账号优先于过载备用模型；单个混合请求最多尝试 12 次（含原地重试）。
- **双日额度**：API 上游可分别配置「每日美元额度」和「每日 Token 额度」，任一达到上限，当天不再分配新请求。留空表示不限，0 表示不允许新请求。Token 按输入加输出计算，缓存输入已经包含在输入中；美元使用「模型定价」中的当前单价估算，包含有用量回报的失败尝试。
- **自然日恢复**：默认使用 `Asia/Shanghai`，也可在路由页设置 IANA 时区。次日自动恢复额度暂停；手动停用的上游仍保持停用。今日额度显示与卡片所选的统计时间范围独立。
- **持久化与未知用量**：日额度记录独立于调用日志，重启或清空日志不会重置；首次升级自动导入保留日志内的近期用量。缺少价格或完整用量时显示未知，并在相应日限额开启时暂停分配，补齐价格后重新估算。已在进行中的请求会继续结算，最终用量可能略超上限。
- **管理接口**：`PUT /admin/api/settings` 接受 `routingMode: legacy | accounts_first | api_first | round_robin | weighted`、`upstreamStrategy: priority | round_robin | weighted`、`quotaTimeZone`；上游创建 / PATCH 接受 `weight`（0–100）、`dailyBudgetUsd`（非负美元）、`dailyTokenLimit`（非负整数），两个额度可传 `null` 解除限制。

### 失败兜底：先换账号，再用 API 上游

「Codex 账号」渠道的请求（对话、Responses、生图、改图）返回 4xx / 5xx、还没向客户端输出内容时，网关按顺序兜底：

0. **原账号重试**：开启「失败时换账号重试」时，对话和 Responses 请求若在首段输出前遇到上游过载，先用原账号、原模型再试最多两次；上游要求等待超过 2 秒时，跳过原地重试。网关本地并发满不会原地重试。
1. **换账号或尝试备用模型**：原账号重试用完后，优先用还没试过的可用账号和原模型。一个请求最多尝试 3 个账号。没有可换账号，或关闭了换账号重试时，若开启「过载时切换备用模型」，仍可在过载时依次尝试已配置的备用模型（最多 5 个，跳过请求的模型）。生图不换模型。
2. **API 上游**（「设置 → 失败时改用 API 上游」，默认关闭）：账号都失败、或者没有别的账号时，用「API 上游」里的 Key 再发一次；多个上游按优先级依次尝试（401 / 403 / 429 / 5xx 和连不上时换下一个）。
3. 都失败就返回最后一次的错误。

- **什么时候会重试**：账号过载（`server_is_overloaded`）、账号登录失效、额度用完、Free 账号不能生图、参数不被账号上游接受等 4xx / 5xx 都会重试。请求体不是合法 JSON、请求体过大、下游 Key 本月额度用完、内容被安全策略拒绝（`content_policy_violation` / `image_generation_rejected` / `cyber_policy` / `bio_policy` / `misalignment_policy_violation` / `invalid_prompt` 等，同样的内容反复提交会连累账号）不重试；其中账号上游拒绝的返回 400，避免客户端把它当成服务故障自动重发，也不让账号进入冷却，客户端断开也不重试。请求在选账号之前就失败（参数校验不通过等）说明和账号无关，不换账号。
- **只在还没输出时重试，流式请求也一样**：流式响应的响应头和开头不含内容的事件（role 块、`response.created` / `response.in_progress`）会先攒着，等第一段正文、推理或工具调用出来才一起发出，所以回合开始后、出字之前的失败（额度用完、过载、`response.failed` 等）都能换账号、再交给 API 上游，客户端只会看到最后成功的那一次。已经输出了一部分再失败的，不再重试，以错误事件结束这次流式响应。等了 15 秒还没有任何输出时会先发出响应头和保活，避免客户端或反向代理按超时断开，这之后的失败也不再重试。
- **原生 Responses 非流式请求**：账号上游返回 `status: failed` 时按错误返回（HTTP 状态和错误码取自上游），以便换账号或交给 API 上游。
- **会话**：换账号只影响这一次请求，同一会话的下一个请求仍然先用它固定的账号。换备用模型也只影响这一次请求，下一个请求仍然先用请求里的模型。
- **备用模型的注意事项**：备用模型最好选当前账号模型列表里有的模型（不在列表里的会标黄提示）；备用模型不支持请求里的推理强度等参数时会返回 4xx，按普通失败处理（换账号、用回请求的模型）。日志「模型」列显示最后实际请求的模型，换过备用模型的带「备用」标签，展开的「请求过程」里列出每次尝试用的模型。
- **转给 API 上游时请求怎么改**：没写 `model` 时补上默认模型；Responses 的 `input` 里带 `encrypted_content` 的推理项会去掉（它们是 ChatGPT 后端加密的，官方 API 解不开），速度档位按 API 上游的 Responses 规则处理。对话、工具调用和工具结果都保留。
- **日志**：重试过的请求在「账号 / 上游」列显示最后用的账号或上游，并标「已换账号」或「已切换上游」；展开能看到每一次失败的尝试（哪个账号、什么错误）。状态、耗时和 Token 记的是最终结果；账号卡片的「最终结果」把在这个账号上失败、转走的请求按转走之后的结果算，具体被哪个账号或上游救回来要在日志里看。
- **费用**：换账号用的是订阅额度，不额外计费；API 上游按 API 用量计在上游 Key 所属的账户上。同一个会话切到 API 上游后，后续请求如果带回了官方 API 加密的推理项，账号上游可能不认，会继续走 API 上游。

### 接入 Codex CLI

1. 在「API Key」页新建 Key：自己用 ChatGPT 订阅额度时选「Codex 账号」，并先登录、选择当前账号；使用官方 API Key 计费时选「OpenAI API」，并先添加 API 上游。
2. 编辑 `~/.codex/config.toml`（Windows 是 `%USERPROFILE%\.codex\config.toml`），后台「概览 → 快速接入 → Codex CLI」里有填好地址的版本：

   ```toml
   model = "gpt-6.1-sol"          # 换成所选渠道中可用的模型
   model_provider = "gptprovider"

   [model_providers.gptprovider]
   name = "gptProvider"
   base_url = "http://127.0.0.1:8787/v1"
   env_key = "GPTPROVIDER_API_KEY"
   wire_api = "responses"
   ```

3. 把 Key 放进环境变量，然后照常使用 `codex`：

   ```bash
   export GPTPROVIDER_API_KEY=sk-local-...      # macOS / Linux
   setx GPTPROVIDER_API_KEY sk-local-...        # Windows，执行后重新打开终端
   codex
   ```

Codex CLI 的工具（执行命令、改文件等）都在你自己的电脑上运行，网关转发模型请求和工具调用结果。两种渠道均使用 `wire_api = "responses"`；Codex 账号渠道的工具请求使用完整 `input`，无需另配 OpenAI API Key。

---

## 调用日志与健康度

Codex 账号渠道的对话、Responses、生图、改图请求，OpenAI API 渠道转发的所有请求，以及后台调试台的请求，都会记一条日志。`/v1/models` 不记。

- **时间筛选**：账号、API 上游和日志页面支持近 1 小时 / 24 小时 / 7 天 / 30 天，以及「今天」「昨天」「自定义」。今天和昨天按浏览器本地时区的自然日计算；自定义可精确到秒，填写开始、结束时间后点击应用。三页共用所选范围，费用、成功率、健康条、日志分页和导出都按该范围查询。结束时间不包含在结果中，例如昨天是 `[昨日 00:00:00, 今日 00:00:00)`；日志仅保留 32 天，选更早的范围不会找回已清理的数据。管理接口 `/admin/api/stats`、`/admin/api/logs`、`/admin/api/logs/export` 均支持 `from` / `to` 毫秒时间戳，必须成对传入，未传时仍支持原有 `window` 滚动范围。
- **记录内容**：时间、接口、请求的模型和实际使用的模型、账号或上游、API Key 名称、原始及上游 User-Agent、UA 是否改写、system 消息转换数、状态和 HTTP 状态码、错误码和错误信息、首字和总耗时、token（输入、缓存、输出、推理）、生图张数。**不记对话内容**。展开日志可查看这些转发信息，UA 已改写的请求在列表显示「UA已改写」。原生转发的「实际使用的模型」以上游 `openai-model` 头为准（WebSocket 握手头、事件头和 HTTP 响应头，官方客户端也据此判断请求有没有被改派到别的模型）：和请求的模型不同时，列表的模型列标出「实际 xxx」；日志详情显示「上游报告模型」，上游没有报告时显示「上游未报告实际模型」，这时记的是响应里的 `model`，不能证明没有被改派；新字段尚未记录的旧日志显示「未记录」，不会推定为未改写或零次转换。
- **首字、总耗时、输出 TPS**：日志的「耗时」列显示三项。首字是从收到请求到模型开始输出（推理、回答、工具调用、搜索或生图）的时间，包含之前失败重试的时间；总耗时是整个请求的时间；输出 TPS = 输出 Tokens ÷（总耗时 − 首字），没记到首字时除以总耗时。首字超过 10 秒标橙、30 秒标红，总耗时超过 60 秒标橙、180 秒标红。列表上方显示当前时间范围和筛选条件下全部请求（不只是这一页）的平均首字、平均总耗时和平均输出 TPS，每项只统计有这项数据的请求；平均总耗时包含失败和中断的请求，只看成功的就把状态筛选成「成功」。升级前的旧日志和 API 上游的非流式请求没有首字。
- **缓存命中**：缓存命中量是上游按缓存计费的输入 Tokens，命中率 = 缓存命中 ÷ 输入 Tokens。没有输入用量的请求（例如在到达上游前就失败的）没有命中率，显示「—」，不当成 0%。显示在这些地方：
  - 日志列表「Tokens」列第二行（缓存命中量 · 命中率），展开详情的「Tokens」一行。
  - 日志列表上方「缓存命中」：当前时间范围和筛选条件下全部请求（不只是这一页）的合计，可以按账号、状态、接口筛选后看。
  - 日志页顶部「缓存命中率」卡片和「请求健康度」卡片，概览页的「请求健康度」卡片：所选时间范围的整体合计。
  - 账号和 API 上游卡片：每个账号 / 上游各自的输入、缓存命中量和命中率，用来对比哪个账号缓存命中差。
  - 管理接口：`/admin/api/stats` 的 `overall` 和 `accounts[id]` 带 `cachedTokens`、`inputTokens`、`cacheHitRate`（0–1，没有输入用量时为 `null`）；`/admin/api/logs` 的 `summary` 带同样三项和 `usageCount`，每行带 `cacheHitRate`。
- **存储**：`data/requests.db`（Node 自带的 `node:sqlite`），保留 32 天（够算整月用量），后台可以一键清空。清空后本月用量也会清零。
- **美元费用估算**：概览、账号 / API 上游卡片、日志和 API Key 本月用量显示 USD。日志列表显示整个请求的小计（包含有用量记录的失败重试），展开可查看每一次尝试的输入、缓存输入、输出和生图费用。账号 / 上游的费用归到实际消耗它的那次尝试，API Key 费用归到原请求。缺少用量或模型价格时显示「未计价」，不会当成免费；只统计到一部分时显示「已计价小计」和缺失数量。
- **模型定价**：侧栏独立的「模型定价」菜单可用「同步参考价格」获取 [OpenAI 官方价格表](https://developers.openai.com/api/docs/pricing) 中最新文本模型的标准输入、缓存输入和输出价格，单位是美元 / 百万 Token。默认开启每日自动同步，启动时检查是否需要更新；可在本页关闭。页面显示最近成功同步时间和失败原因；网络失败或官方页面无法解析时继续使用已保存的参考价，没有同步记录则使用内置价格。同步结果保存在数据目录，重启后继续使用。自定义单价始终优先，同步不会覆盖；「恢复参考价」使用最近同步的参考价。可添加精确模型 ID、自定义单价和 Fast 倍率，生图另配美元 / 张。管理接口：`GET /admin/api/pricing` 查看、`POST /admin/api/pricing/sync` 立即同步、`PUT /admin/api/pricing {"models": {...}}` 保存自定义价格、`PUT /admin/api/pricing {"autoSync": true | false}` 切换自动同步。
- **估算公式**：`(输入 − 缓存输入) × 输入单价 + 缓存输入 × 缓存单价 + 输出 × 输出单价`，Token 项除以一百万；推理已经包含在输出中，不重复计费。参考价格支持 Fast / Flex 档位和已知模型的长上下文倍率；未知档位按标准档估算并在详情注明。参考价格同步或自定义价格保存后，保留的历史日志、概览、账号、上游及 API Key 费用随之重新估算，原始用量不变。
- **费用口径**：这是按当前价格重算的 API 等值估算，Codex 订阅渠道不代表现金扣款或剩余额度；API 渠道也应以上游账单为准。未计入缺少明细的缓存写入、搜索和其他工具附加费用；生图、音频等特殊模态在没有对应计价信息时不套用文本单价。旧日志只要已有模型和 Token 就可估算，升级前没保存的失败用量无法补回。修改模型价格会重算可保留历史的估值，原始 Token 不变。
- **状态的算法**：
  - 成功：正常完成。
  - 失败：网关、Codex 或上游返回错误。流式响应中途出错也算失败，虽然 HTTP 状态码已经是 200。
  - 中断：客户端主动断开，不计入成功率。OpenAI API 渠道和 Codex 账号的原生 Responses 转发会同时取消发往上游的请求。
  - 被网关直接拒绝、没到达账号或上游的请求（例如 Chat Completions 带了 tools、参数不合法、超出每月额度）只计入整体统计，不计入账号或上游的健康度。
- **失败转发的完整过程**：开了「失败时换账号重试」「过载时切换备用模型」或「失败时改用 API 上游」后，一个请求可能依次落到几个账号和上游。日志里的账号、状态、Tokens 是最后一次尝试的结果；之前失败的每次尝试也会记下来（哪个账号或上游、第几毫秒开始、耗时、状态码、错误码和错误信息）。列表里这样的请求带「重试 N 次」标签，悬停看完整链路；展开后的「请求过程」按顺序列出每一步，例如「① 账号 A 失败 503 → ② 账号 B 失败 429 → ③ API 上游 成功 200」。状态筛选选「换过账号 / 上游」只看这些请求；按账号筛选时，也会列出在这个账号上失败过、之后换走的请求。
- **健康条**：把所选时间范围（近 1 小时、24 小时、7 天、30 天）平均分成 20 段，每段按成功率着色：绿色 100%，浅绿 ≥95%，黄色 ≥80%，橙色 ≥50%，红色 <50%，灰色表示没有请求。鼠标悬停可以看到该段的时间和成功/失败数。账号和 API 上游卡片各有两条：
  - **实际请求**：这个账号或上游收到的每一次请求，包括失败后又换了账号或改用 API 上游的那次，看的是它自己的真实错误率。转走次数分为「已转走账号」和「已转走 API」，按每次失败后紧接着实际选定的目标统计：例如账号 A → 账号 B → API 上游，A 计一次转走账号，B 计一次转走 API；API 上游 A → API 上游 B 也计入转走 API。之后是否成功不影响转走计数。按失败尝试开始时间归入所选范围；缺少目标信息时单列「去向未确认」，不会混入账号或 API。已有完整重试链的历史日志可直接统计，未记录重试链的旧日志无法补回。
  - **最终结果**：上面这批请求客户端最后拿到的结果。在这个账号或上游上结束的按它自己的结果算；在它上面失败、转给别的账号或 API 上游的，按转走之后的最终结果算（成功、失败或中断），归在那次失败尝试的开始时间。下方拆成「未转走」「转走后成功」「转走后失败」三项，例如账号 B 失败后交给 API 上游成功，B 的最终结果记成功 1、转走后成功 1，同时 API 上游卡片的最终结果也记成功 1。所以各卡片的最终结果加起来会多于整体请求数，整体统计里每个请求只算一次。
  - 未记录重试链的早期日志中，两条健康度一致。
- **诊断信息**：排查「中断」等问题用，同样不记对话内容，只记类型和标识，展开日志可以看到：
  - 断开分析：客户端在第几毫秒断开、断开时网关在哪一步（等待上游响应头 / 上游已连上还没输出 / 正在输出 / 收尾）、断开前最后一个上游事件和距断开的时间、最后完成和正在输出的条目类型（例如 `reasoning`、`message:assistant:commentary`、`function_call:shell`）、已经发给客户端多少字节。
  - 前后关联：同一线程的请求被中断后，60 秒内的下一次请求会和它互相关联，记下间隔、是不是同一回合、新请求多了哪些输入项（例如多了 `message:user` 说明是用户插话后客户端重发）。
  - 客户端会话（原生 Responses 转发）：Codex 发来的线程 ID、回合 ID、请求类型、子代理类型，同一线程同时在进行的请求数。
  - 上游时间线（原生 Responses 转发）：上游响应头、首个输出、发出响应头、结束事件各在第几毫秒，事件数、字节数、上游 `x-request-id`，以及换账号重试前失败那次的时间线。
  - 下游连接：客户端地址、`X-Forwarded-For`、这条 keep-alive 连接上的第几个请求，便于判断前面有没有反向代理。
- **收集日志**：日志页「导出」按当前时间范围和筛选条件下载 JSON（最多 5000 条，含诊断信息）；单条日志可以「复制 JSON」。中断的请求还会在标准输出打一行 `[gateway] 请求中断 {…}`，可以用 `docker logs <容器> 2>&1 | grep 请求中断` 收集。

账号卡片底部显示凭据 `auth.json` 的大小和最近写入时间。Codex 刷新令牌时会重写这个文件，所以这个时间也就是最近一次刷新令牌的时间。网关只读取文件信息，不读内容。

---

## 告警通知（飞书）

网关每分钟按规则检查一次账号和 API 上游，发现异常时发到飞书群的自定义机器人。

**配置：**

1. 在飞书群里「设置 → 群机器人 → 添加机器人 → 自定义机器人」，复制 Webhook 地址。建议在安全设置里勾选「签名校验」并复制密钥；如果勾选「自定义关键词」，把关键词设为「告警」（每条消息的标题都带这两个字）。
2. 在后台「告警」页点「配置机器人」，填 Webhook 地址和签名密钥，点「保存并测试」，群里会收到一条测试消息。
3. 填「服务标识」（例如 `FDG16`），每条告警的标题会写成「【FDG16】Codex 账号告警：…」，多台网关发到同一个群时能分清是哪台。
4. 按需调整告警规则，修改后自动保存。

Webhook 地址和密钥保存在 `data/store.json`，后台只显示打码后的地址和密钥的首尾各 4 位（用来核对保存的是哪一个密钥）。地址泄露后任何人都能往群里发消息，不要提交到代码仓库或公开。

**规则：**

| 分类 | 规则 | 什么时候告警 | 默认 |
|---|---|---|---|
| Codex 账号 | 账号失败率过高 | 某个账号近 N 分钟的失败率 ≥ X%，且至少有 M 次请求 | 开，近 10 分钟 ≥ 50%，至少 5 次 |
| Codex 账号 | 账号登录失效 | 账号的登录凭据失效，需要重新登录（手动停用的账号不告警） | 开 |
| Codex 账号 | 额度快用完 | 账号的 Codex 额度用到 X%；用完时再提醒一次，开启「额度用完自动停用」时说明已自动停用 | 开，90% |
| Codex 账号 | 没有可用的 Codex 账号 | 所有账号都停用、额度用完自动停用或登录失效，消息里列出每个账号的状态 | 开 |
| API 上游 | 上游失败率过高 | 某个上游近 N 分钟的失败率 ≥ X%，且至少有 M 次请求（阈值和账号的分开设置） | 开，近 10 分钟 ≥ 50%，至少 5 次 |
| API 上游 | 上游 API Key 无效 | 上游返回 401（Key 被删除、失效或填错），停用的上游不告警 | 开 |

**消息格式：** Codex 账号的告警和 API 上游的告警分成两条消息发，标题分别是「Codex 账号告警」和「API 上游告警」（前面带服务标识）。每一项都单独一行写明是哪个账号或上游：账号写邮箱和后台备注名（`账号：xxx@gmail.com（备注：账号 1）`），上游写备注名、地址和 ID（`上游：主 Key（api.openai.com，ID oa-1a2b3c4d）`，不带 Key 的任何部分），再下面是失败次数、最近的错误等详情。

- **失败率按每次尝试统计**：失败后换了账号或改用 API 上游的请求，那次失败记在原账号上；上游出错后自动换下一个上游的，那次失败记在原上游上。账号卡片的健康条只统计最终落到这个账号的请求，看不到这种失败，告警能发现。请求体错误、请求过大、内容被安全策略拒绝、下游 Key 额度用完、客户端断开不是账号或上游的问题，不计入。这个统计只在内存里，网关重启后重新开始；重启后统计满一个窗口之前，不会把正在告警的失败率异常判定为已恢复。
- **通知节奏**：同一个异常只在开始时通知；一直没恢复时按「重复提醒」间隔再提醒（默认 60 分钟，0 表示不重复）；恢复后发恢复通知（可关闭）。额度从「快用完」变成「已用完」会再通知一次。一次检查里同一类的多条异常合成一条消息发送，避开飞书机器人的频率限制（每分钟 100 次、每秒 5 次）。
- **发送失败**：会在「告警」页显示原因（签名不对、关键词不匹配、IP 白名单、连不上飞书等），没发出去的告警下一分钟重发。
- **签名校验失败（19021）**：签名用的是 Unix 时间戳，和时区无关，只要服务器时钟和飞书相差不超过 1 小时就行。网关每次发送都从飞书响应头的 `Date` 量出时间差，显示在「告警」页；时钟偏差超过 5 分钟时自动按飞书的时间签名，所以服务器时钟不准也能发出去。错误信息会写明时间差：时间没问题却还是 19021，就是保存的密钥和机器人现在的不一致。在飞书里点过「重置」会换成新密钥，要重新复制填写，可以对照「告警」页显示的密钥首尾几位。
- **重启不重复**：正在告警的异常和最近 50 条通知记录保存在 `data/store.json`，网关重启或一键更新后不会把同一个异常再通知一遍。
- 关掉某条规则时，它正在告警的异常直接撤销，不发恢复通知；停用或删除的账号、上游也一样。
- 消息里的时间默认按服务器时区显示（Docker 部署默认 `TZ=Asia/Shanghai`），也可以在「告警」页的「时间和时区」里选一个时区。

---

## 生图说明

生图走的是 Codex 内置的 `image_gen.imagegen` 工具（`codex-rs/ext/image-generation`）：

- **图片模型不从服务端拉取。** 生图工具在客户端代码里固定请求 `gpt-image-2`（`tool.rs` 里的 `IMAGE_MODEL`），发往 `chatgpt.com/backend-api/codex/images/generations`。网关会把常用的 `gpt-image-*` 名称作为兼容别名列在 `/v1/models` 中，但它们最终都统一走这个工具，升级 Codex 不会改变这个内部名字。
- **实际版本由服务端决定。** 按 OpenAI 2026-09-08 发布 ChatGPT Images 2.5 时的公告，Codex 用户也能用上 Images 2.5（默认 Flare，复杂提示词自动用 Sunburst）。服务端响应里不返回实际使用的模型，客户端无法确认，也不能指定。想明确指定 `gpt-image-2.5-flare` / `gpt-image-2.5-sunburst`，只能用 OpenAI API Key 按量调用。
- 对话里填任意 `gpt-image-*` 模型名都按生图处理，`/v1/images/*` 接口会忽略 `model` 参数。
- 每张通常 30–60 秒，消耗账号的**生图额度**。这个额度和对话额度分开计算，Codex 没有通过协议提供，所以后台看不到；用完时网关返回 429 并带重置时间。Free 套餐不可用，和 Codex 本身的限制一致。
- 工具的 `size` 和 `quality` 固定为 auto，OpenAI 的 `size`、`background` 参数会作为提示写进提示词，由模型决定构图和是否用透明背景。
- `n` 最大 4，每张图跑一个独立的回合，并行生成。`response_format: "url"` 返回 `http://<你访问时的 Host>/images/<id>.png`。
- 不支持 `mask`，编辑时用文字描述要改的部分。
- 「设置 → 对话中允许生图」控制普通模型在对话里能不能自动生图。
- 图片请求被内容政策或模型拒绝时返回 400，错误码为 `content_policy_violation` 或 `image_generation_rejected`，需要用户调整提示词或参考图后重新发起。网关不自动改写、重试或绕过拒绝。

---

## 工作原理

```
你的客户端 ──HTTP /v1/...──▶ gptProvider (127.0.0.1:8787)
                               ├─ Codex 账号：普通对话、生图、内置搜索
                               │    └─ codex app-server ──▶ OpenAI
                               ├─ Codex 账号：客户端工具 Responses
                               │    └─ 原生转发 ──▶ ChatGPT Codex Responses
                               └─ OpenAI API：/v1/*
                                    └─ 原样转发 ──▶ api.openai.com
```

OpenAI API 渠道就是一个按 Key 鉴权、带故障切换和记账的反向代理，原理和 Codex 官方的 `codex-rs/responses-api-proxy` 一样。下面几条说的是 Codex 账号渠道：

- 登录和令牌刷新由官方 `codex app-server` 完成。普通对话、生图和内置搜索也由 app-server 发请求；客户端工具的 Responses 请求由网关原生转发，通过 app-server 的 `getAuthStatus` 临时取得访问令牌，不读取 `auth.json` 内容，也不另存令牌。
- 每个账号有独立的 `CODEX_HOME`（`data/accounts/<id>/home`），凭据就是 Codex 自己写的 `auth.json`。
- 网关以自己的客户端名 `codex_local_gateway` 连接 app-server，和 VS Code 插件这类官方集成方式相同。
- 普通对话、生图和内置搜索的每个请求新建一个临时线程（`ephemeral`，不落盘），请求之间不共享上下文。原生工具转发使用客户端提供的完整 `input`。
- 网关内的 app-server 只保留对话、生图和内置搜索：shell、读图（view_image）、浏览器、插件、系统技能都关掉了，审批请求一律拒绝。原生 Responses 返回的客户端工具由调用方执行。
- **Code Mode 必须开着**：gpt-6.x 等新模型通过 Code Mode 调用工具（写一段 JS，在 code-mode host 里调用工具）。这段 JS 跑在隔离的 V8 里，只能调用上面没关掉的工具，本身没有文件、网络或进程能力（`codex-rs/code-mode-runtime`）。
- Codex 的 `warning` / `configWarning` / `deprecationNotice` 通知会打印到日志，同一条只打一次。
- Codex 的查找顺序：`CODEX_BIN` 优先；否则在 `data/runtime`（后台升级装到这里）、安装目录的 `node_modules`、全局 npm 里选版本最新的。

---

## 限制和注意事项

- **Codex 账号渠道只给你自己用。** 不要把它开放到局域网或公网给别人用；要给别人用，只发 OpenAI API 渠道的 Key。
- Codex 账号渠道的普通对话、生图和内置搜索通过 Codex 智能体执行，会带上 Codex 的基础指令（大部分命中缓存），响应比直接调 API 慢一些。客户端工具的原生 Responses 转发不追加这套智能体指令。
- 数据目录和账号导出 JSON 里存有各账号的登录凭据、上游 API Key 和生成的图片，不要提交到 git，也不要分享给别人。图库最多保留最近 500 张。
- 每月 Token 上限按请求结束后记下的用量计算，并发请求或单个很长的请求可能会略微超出。
- app-server 协议仍标记为 experimental。升级 Codex 后如果出问题，可以用 `node node_modules/@openai/codex/bin/codex.js app-server generate-ts --out <目录>` 导出新协议来对照。当前在 codex-cli 0.165.0 上测试通过。

---

## 常见问题

**浏览器登录后页面打不开（localhost:1455 拒绝连接）**
确认 compose 里映射了 `127.0.0.1:1455:1455`，并且浏览器和 Docker 在同一台电脑上；服务器部署时要用带 `-L 1455:127.0.0.1:1455` 的 SSH 隧道。最省事的办法是改用设备码登录。

**设备码登录提示不可用**
在 ChatGPT 网页版「设置 → 安全」里打开设备码登录（Codex 的设备码授权），然后重试。

**`docker compose up` 报 `error from registry: denied`**
你用的是预构建镜像 `ghcr.io/mengxl888/gptprovider`，但它没有发布成功或者不是公开的。改用源码构建：`git clone` 本仓库，在仓库目录执行 `docker compose up -d --build`（默认的 `docker-compose.yml` 就是源码构建）。只下载 `docker-compose.yml` 是构建不了的。

**用服务器 IP 打不开后台（`ERR_EMPTY_RESPONSE`、拒绝连接或超时）**
compose 默认只把 8787 映射到服务器的 `127.0.0.1`，日志里快捷登录链接的 `127.0.0.1` 指的也是服务器本身。按[部署在服务器上](#部署在服务器上)用 SSH 隧道，或者设置 `BIND_IP` 和 `ALLOWED_HOSTS` 后放行安全组的 8787 端口。

**访问后台提示「Host 不被允许」**
端口已经通了，但你用的域名或 IP 不在 `ALLOWED_HOSTS` 里，报错信息里的 `Host「…」` 就是要加进去的值。按下面的顺序检查：

1. `docker exec gptprovider printenv ALLOWED_HOSTS` 有没有输出、里面有没有这个值。没有输出说明配置没生效。
2. 配置写在 `.env` 里，格式是 `ALLOWED_HOSTS=localhost,127.0.0.1,你的IP或域名`。旧版 `docker-compose.yml` 里 `ALLOWED_HOSTS` 是一行注释，直接改它时要删掉行首的 `#`，缩进和 `TZ:` 对齐。
3. 改完执行的是 `docker compose up -d`，而不是 `docker compose restart`。
4. 服务器上已经生效了还是报错时，在浏览器按 **Ctrl+F5** 强制刷新，或者新开一个窗口再打开：只改链接里 `#` 后面的部分再回车，浏览器不会重新请求，会一直显示旧的报错页。

**模型列表不是最新的**
Codex 版本旧了。去「模型」页或「设置」页升级 Codex。

**Codex CLI 报 `gpt-… requires Responses for tool calls` 或工具调用失败**
先更新网关到支持 Codex 账号原生 Responses 转发的版本，再按[接入 Codex CLI](#接入-codex-cli) 配置 `wire_api = "responses"`，直接指向本网关。Codex 账号渠道需要已登录且可用的当前账号；工具请求应保留完整 `tools` 和 `input`，不用改成 OpenAI API 渠道。如果前面还经过聚合服务，确认它会完整转发 Responses 工具请求；仅支持 Chat Completions 的链路无法处理该模型的工具调用。

**调试台的 `gpt-5.6-sol` 成功，但客户端 Responses 返回 400**
调试台通过 app-server 智能体执行对话；客户端的工具、Lite 或 `additional_tools` 请求走原生 Responses。两条路径的请求参数不同，调试台成功不代表客户端参数也兼容。先查看具体错误，再另开新对话验证；续接原对话时仍需完整回传工具历史。仅凭日志表格里的 400，无法断定是 Token、上下文或模型不可用。

新版保留上游 `detail` 中的诊断信息，以及错误码、`error.param` 和请求 ID。可按返回的字段错误调整请求；`error.details` 仅保留脱敏后的 `upstreamStatus`、`requestId`、`validation` 等诊断字段，不回显认证信息或完整请求。

本机验证中，`gpt-5.6-sol` 使用默认推理强度或 `low` 的函数调用成功；字面值 `ultra` 被上游以 400、`invalid_value`、`param: reasoning.effort` 拒绝，上游列出的可用强度最高为 `max`。这是已验证的错误示例，不代表你的 400 一定由 `ultra` 引起；网关不会自动改推理强度或删除历史。

**Codex 账号原生 Responses 返回 `server_is_overloaded`**
这是上游模型暂时过载，网关映射为 503。在尚未向客户端输出时，网关最多重试一次；`Retry-After` 不超过 2 秒时按该值等待，超过 2 秒则直接返回 503 并保留该响应头。已经输出的响应不重试。

**Codex CLI 提示 Quota exceeded**
下游 Key 的每月 Token 上限用完了，或者上游 OpenAI 账户余额不足。前者在「API Key」页调高上限，后者看「日志」里的错误信息。

**请求返回 413 / 请求体过大**
网关默认接受最多 100 MiB 的原始请求体，包括完整历史和 base64 图片。`MAX_REQUEST_BODY_MB` 支持 `1`–`1024` MiB 的整数配置，修改后需重启网关；Nginx、Caddy 等反向代理的上限也应不小于网关。超过上限时，网关返回结构化 413，`error.details` 包含大小和上限信息；已知 `Content-Length` 超限会提前拒绝。网关不会自动丢弃历史或图片。较大的请求在接收和 JSON 解析时会占用更多内存，并发请求的内存用量会相加。

**生图被拒绝，或更新后旧日志仍显示 502**
内容政策或模型拒绝会按 400 记录，后台显示「内容拒绝」，需要调整请求内容后重新发起。更新只影响新请求；旧日志保留当时记录的状态码、错误码和原始错误信息，不回改或删除记录。

**一键更新提示无法自动重启**
用 `npm start` 或 Docker 启动，不要直接运行 `node src/server.js`。

**忘了管理口令**
查看启动日志（`docker compose logs gptprovider`），或者看数据目录里 `store.json` 的 `adminToken` 字段。

---

## 维护者：发布新版本

后台的一键更新读取 GitHub 的版本列表（`releases.atom`）：有 GitHub Release 时用 Release 的说明，只有标签时用标签说明。镜像由 GitHub Actions 自动构建。发布流程：

```bash
npm version patch --no-git-tag-version   # 或 minor / major：只改 package.json 的版本号
git commit -am "更新点一；更新点二；版本 X.Y.Z"
npm run release:tag                      # 创建 vX.Y.Z 附注标签，说明根据提交整理
git push origin main vX.Y.Z
```

`release:tag` 把上一个版本标签以来每个提交信息里用「；」分隔的段落各算一个更新点（末尾的「版本 X.Y.Z」除外，正文里以 `-` 开头的行也算），写成标签说明；`npm run release:tag -- --dry-run` 只打印不创建。后台「设置」和概览的新版本提示会列出当前版本之后每个版本的更新点，一键更新完成后还能看到这次跨过的版本各改了什么。

推送标签后，[`.github/workflows/release.yml`](.github/workflows/release.yml) 会：

1. 校验标签和 `package.json` 的版本一致；
2. 构建镜像并做冒烟测试：容器能启动、`/healthz` 返回正确版本、内置的 codex 能运行；
3. 推送多架构镜像 `ghcr.io/mengxl888/gptprovider:<版本>`、`:<主版本.次版本>`、`:latest`；
4. 创建 GitHub Release，更新说明使用标签说明。

用户的后台最多 6 小时后会发现新版本，也可以手动点「检查更新」。标签带 `-`（例如 `v1.2.0-beta.1`）会发布为预发布版本：不打 `latest` 镜像标签，后台也不会提示更新。

首次发布后，到 GitHub 个人主页的 Packages 里确认 `gptprovider` 镜像的可见性是 **Public**，否则别人拉不到镜像（报 `error from registry: denied`）。

GitHub Actions 跑不起来时（例如账号因账单问题被锁，任务会显示「The job was not started because your account is locked due to a billing issue」），镜像不会推送，但一键更新不受影响：后台读的是标签和标签对应的源码包。所以 `docker-compose.yml` 默认从源码构建，不依赖预构建镜像。

---

## 目录结构

```
launcher.js           启动器：选择版本、运行网关、一键更新后重启、失败回退
src/
  server.js           HTTP 入口、路由、鉴权、图片文件服务、健康检查
  config.js           监听配置、Host 校验、版本信息
  updater.js          一键更新：检查 GitHub Release、下载并安装新版本
  tar.js              解包 GitHub 源码包
  loginForward.js     Docker 里转发浏览器登录回调（1455 端口）
  store.js            data/store.json：账号、上游、API Key（只存哈希）、设置、告警配置、模型目录、图片记录
  upstreams.js        OpenAI API 渠道：上游管理、原样转发、故障切换、用量解析
  http.js             JSON 响应
  requestLog.js       调用日志、健康度统计和每月用量（data/requests.db）
  alerts.js           告警规则检查、飞书群机器人通知（签名校验）
  images.js           图库：保存 Codex 生成的图片
  multipart.js        multipart/form-data 解析（images/edits）
  codex/locate.js     查找要用的 codex
  codex/runtime.js    Codex 版本检测、对比 npm 最新版、升级
  codex/appServer.js  app-server JSON-RPC 客户端
  codex/accounts.js   账号、登录、进程管理、模型和额度的后台刷新、停用和额度用完自动停用
  codex/accountPicker.js 多账号调用策略（当前账号 / 平均轮询 / 按权重 / 按 Key 分配）、会话固定账号、Key 与账号的绑定
  codex/accountQueue.js 账号限额：每个账号的并发上限和每分钟请求上限
  codex/responsesProxy.js Codex 账号原生 Responses 工具转发、令牌刷新重试和用量解析
  codex/turn.js       单次回合执行（文本、推理、生图事件）、错误映射
  openai/chat.js      Chat Completions 协议转换
  openai/responses.js Responses 协议转换（输出项和流式事件）
  openai/images.js    Images API 协议转换
  admin/routes.js     管理后台 API
public/admin.html     管理后台页面
Dockerfile            镜像构建
docker-compose.yml    Docker 部署配置
.github/workflows/    发布流程（构建镜像、创建 Release）
```
