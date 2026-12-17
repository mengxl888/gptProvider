# gptProvider 架构与限流防护策略技术报告

> **基线版本**：`v1.7.12` · **内置 Codex 运行时**：`@openai/codex ^0.178.0` · **运行环境**：Node.js `>= 22.13`（零外部网络/代理运行依赖） · **测试基线**：`471 / 471` 单元测试通过

---

## 1. 概述与设计目标

`gptProvider`（Codex Gateway）是一套面向 OpenAI 兼容客户端（Codex CLI、Vercel AI SDK、OpenAI SDK 等）的网关服务，用于统一纳管多个 ChatGPT（Pro / Plus / Team / Free）账号与官方/第三方 OpenAI API 上游，对外暴露标准 `/v1/*` 接口与全屏 Web 管理后台。

针对 ChatGPT Codex 后端在大规模多账号、长上下文多轮对话下的风控与限流特征，当前架构围绕四个核心目标构建：

1. **官方行为 1:1 对齐**：默认仅走官方持久 **WebSocket v2**，完整对齐 `codex_cli_rs` 身份头、路由提示、路由 Cookie、`installation_id` 与控制帧，让上游看到的流量与本地运行官方 `codex` CLI 一致。
2. **账号级网络与状态彻底隔离**：实现“一账号一独立代理 IP + 一独立 `CODEX_HOME` + 独立连接池/Cookie/安装标识”，避免多账号共用出口 IP 或混用设备指纹触发关联限流。
3. **最大化 Prompt Cache 命中与连接复用**：通过“一 Key 绑定一主号 + 30 分钟活跃会话粘性 + 15 分钟 WS 空闲保活”，降低重复 Prefill 压力与冷握手触发过载的概率。
4. **多层限流防护与柔性容灾**：结合入口并发/RPM 硬限额、Fast 档位过载熔断、按 `(账号, 模型)` 隔离的 600s 冷却、**冷却保护盾（Cooling Shield）**与多级故障转移，杜绝失败风暴反复撞击上游。

---

## 2. 系统整体架构

### 2.1 架构全景图

```mermaid
flowchart TB
  C["下游客户端 (Codex CLI / AI SDK / OpenAI SDK)"] -->|"HTTP /v1/* + Bearer API Key"| S["HTTP 入口与鉴权 (src/server.js)"]
  UI["Web 管理后台 (public/admin.html)"] -->|"Bearer adminToken /admin/api/*"| ADM["后台管理路由 (src/admin/routes.js)"]

  S --> QK["Key 月度 Token 额度校验 & 渠道分流"]
  QK -->|"OpenAI API 渠道"| UP["API 上游管理器 (src/upstreams.js)"]
  QK -->|"账号 / 混合池渠道 (legacy)"| FO["兼容容灾引擎 (src/failover.js)"]
  QK -->|"账号 / 混合池渠道 (unified)"| PR["统一混合池路由器 (src/poolRouter.js)"]

  FO --> EP["协议入口 (/v1/responses, /v1/chat/completions, /v1/images/*)"]
  PR --> EP
  PR --> UP

  EP -->|"原生 Responses / 普通文本 Responses"| RP["CodexResponsesProxy (src/codex/responsesProxy.js)"]
  EP -->|"生图 / 联网托管工具 / Chat"| AS["codex app-server 进程池 (src/codex/appServer.js)"]

  RP --> IRC["ItemReferenceCache 无状态引用展开 (src/codex/itemReferenceCache.js)"]
  RP --> AM["AccountManager 账号池管理 (src/codex/accounts.js)"]
  AS --> AM

  AM --> AP["AccountPicker & KeyBindings (src/codex/accountPicker.js)"]
  AM --> AQ["AccountQueue 并发 & 滑动窗口限额 (src/codex/accountQueue.js)"]
  AM --> CS["冷却引擎 & Cooling Shield (按账号 / 按模型隔离)"]

  RP --> WSP["WsSessionPool (15m TTL + 45s Ping 保活) & RoutingCookies"]
  RP --> PWS["ProxiedWebSocket / proxiedFetch (src/codex/proxy.js)"]
  AS --> LPB["LocalProxyBridgePool (127.0.0.1 本地桥接)"]

  PWS -->|"一账号一专属代理 IP (SOCKS5/HTTP/HTTPS)"| OAI["ChatGPT Codex 后端 (wss/https chatgpt.com/backend-api/codex/responses)"]
  LPB -->|"强制关闭 system_proxy_fallback"| OAI
  UP -->|"官方/第三方 API Key + 日预算配额"| OAPI["OpenAI / 兼容 API 上游"]

  S --> LOG["SQLite 请求日志与诊断 (src/requestLog.js)"]
  LOG -->|"onAttempt 实时回流"| AM
  LOG -->|"onAttempt 实时回流"| ALT["告警监控 & 飞书通知 (src/alerts.js)"]
```

### 2.2 核心分层与模块清单

| 层级 | 核心模块 | 职责说明 |
| :--- | :--- | :--- |
| **入口与鉴权** | `src/server.js`、`src/requestBody.js`、`src/http.js` | HTTP 服务、Host 白名单校验、API Key 鉴权与月度 Token 上限检查、`DeferredStream` 延迟提交响应头、`Retry-After` 统一透传 |
| **路由与容灾** | `src/failover.js`、`src/poolRouter.js`、`src/upstreams.js`、`src/upstreamQuota.js` | 兼容模式多级兜底（同号重试 → 切号 → 备用模型 → API 上游）、统一混合池调度、API 上游日美元/Token 预算与模型目录路由 |
| **账号池与限额** | `src/codex/accounts.js`、`src/codex/accountPicker.js`、`src/codex/accountQueue.js` | 账号生命周期管理、独立 `CODEX_HOME` 与持久化 `installation_id`、四种调用策略、`KeyBindings` 绑定、并发/RPM 限额、冷却与 Cooling Shield |
| **原生协议转发** | `src/codex/responsesProxy.js`、`src/codex/clientCompatibility.js`、`src/codex/serviceTier.js`、`src/codex/routingCookies.js`、`src/codex/responseRetry.js` | 原生 WebSocket v2 / HTTP SSE 转发、`WsSessionPool` 连接复用与保活、UA/指纹清洗、`priority` 自动降级熔断、路由 Cookie 与 `x-codex-turn-state` 管理 |
| **无状态兼容** | `src/codex/itemReferenceCache.js` | 按 API Key 隔离的近期输出项缓存，透明还原默认 `store: true` 客户端发来的 `item_reference` |
| **账号级代理** | `src/codex/proxy.js` | 零外部依赖支持 `socks5/socks5h/socks4/socks4a/http/https`，提供 `ProxiedWebSocket`、`proxiedFetch`、`LocalProxyBridgePool` 及出口 IP 检测 |
| **托管与对话** | `src/openai/responses.js`、`src/openai/chat.js`、`src/openai/images.js`、`src/codex/appServer.js`、`src/codex/turn.js` | 负责需要托管工具（生图、联网搜索）或 Chat Completions 的请求；支持 `runTurn` 首字超时中断与 `willRetry` 过载快速熔断 |
| **可观测与运维** | `src/requestLog.js`、`src/alerts.js`、`src/pricing*.js`、`src/updater.js`、`public/admin.html` | SQLite 逐次尝试日志与全链路诊断、飞书告警、模型定价与费用核算、GitHub Tag 在线一键升级、全屏 Web 管理后台 |

### 2.3 Responses 请求全链路生命周期

```mermaid
sequenceDiagram
  autonumber
  participant Client as 下游客户端
  participant Server as server.js / failover.js
  participant Proxy as CodexResponsesProxy
  participant Pool as AccountManager / Queue / Shield
  participant WS as WsSessionPool / ProxiedWebSocket
  participant OpenAI as ChatGPT Codex 后端

  Client->>Server: POST /v1/responses (含工具或普通对话)
  Server->>Proxy: handle() 校验参数 & 展开 item_reference
  Proxy->>Pool: reserveAccount(model, affinityKey, apiKeyId)
  alt 全部可用账号处于 Cooling Shield
    Pool-->>Server: 立即抛出 503/429 (coolingShield=true, retryAfter=剩余秒数)
    Server->>Server: 0 次请求发往 OpenAI，按配置切备用模型或 API 上游，或透传 Retry-After
  else 选中健康空闲账号并占用并发/RPM 槽位
    Pool-->>Proxy: 返回账号 + 槽位 release 句柄
    Proxy->>WS: 按 (account, proxy, threadKey, tier) 检出空闲 WS v2
    alt 连接池未命中
      WS->>OpenAI: 经账号专属代理建立 WSS 握手 (对齐官方头/Cookie/installation_id)
    end
    WS->>OpenAI: 发送 response.create 帧 (投影 client_metadata)
    OpenAI-->>WS: 流式事件 + codex.rate_limits + codex.response.metadata
    Note over Proxy: DeferredStream 暂存 preamble，收到首个语义输出后提交 HTTP 200 头
    WS-->>Client: 透传 SSE 事件流 (若首输出前 503/429，无感知切换重试)
    Proxy->>Proxy: 归还 WS 入池 (15m TTL + 45s Ping) & 缓存输出项到 ItemReferenceCache
    Server->>Pool: observeAttempt(ok/status/code/retryAfter/model) 更新冷却与额度
  end
```

---

## 3. 官方协议对齐与防风控体系

排查生产限流的核心经验表明，**绝大多数异常 503 / 429 并非单纯额度耗尽，而是协议路径偏差、设备指纹混杂、共享出口 IP、Fast 档位降级导致 WS 复用归零、以及冷却期内高频重撞上游叠加所致**。网关在以下 4 个维度实现了与官方 Codex CLI 的对齐：

### 3.1 传输层：默认仅 WebSocket v2 + 完整控制帧语义
- **默认传输模式为 `websocket`（仅 WebSocket v2）**（`src/codex/responsesProxy.js`），与官方 `codex-rs` 路由完全一致，直连 `wss://chatgpt.com/backend-api/codex/responses`，携带 `openai-beta: responses_websockets=2026-02-06`。同时保留 `auto`（WS 失败回退 HTTP SSE）和 `http`（仅 HTTP SSE）供排障切换。
- **普通 `/v1/responses` 直走原生 WS v2**：不依赖托管生图/联网工具、非 `gpt-image-*` 模型的请求全部绕过 `codex app-server`，直接走原生 WS v2（`canUseNativeResponses()`），避免落入 `app-server` 引发的数分钟静默重试与身份差异。
- **对齐官方 WS v2 帧结构**：`response.create` 将 `type / model / stream / service_tier` 置于顶层最前；每回合元数据（`x-codex-installation-id`、`session_id`、`thread_id`、`x-codex-turn-state`、`traceparent`、`x-codex-ws-stream-request-start-ms`）投影至 `client_metadata`。
- **内部控制事件与中断止损**：网关内部消费 `codex.rate_limits`（实时同步额度）、`codex.response.metadata`（提取 `x-codex-turn-state` / `x-request-id`）、`responsesapi.websocket_timing` 等控制帧，不泄漏给下游；下游提前断连时主动发送 `response.interrupt`（`mode: "discard_partial_items"`），防止上游继续空跑浪费额度。

### 3.2 身份与设备指纹一致性
- **统一官方 CLI 身份**：默认 `userAgentMode = "always"`，将上游 `User-Agent` / `originator` / `version` 统一改写为当前安装版本的 `codex_cli_rs/<version> (<OS>; <arch>) unknown`；`AppServerClient` 默认身份亦对齐 `codex_cli_rs`（不再暴露自定义 `codex_local_gateway`）。
- **单账号持久化 `installation_id`**：`AccountManager.installationId()` 为每个账号在独立 `CODEX_HOME/installation_id` 下读取或生成持久化 UUID，避免多台下游设备共享同一账号时向 OpenAI 透传多个不同设备 ID。
- **`x-codex-turn-metadata` 指纹清洗与 ASCII 转义**：统一伪装模式下，`sanitizeTurnMetadata()` 自动将 `installation_id` 锁定为当前账号 UUID，剥离会暴露下游多机环境的 `workspaces`（本机路径/仓库）、`sandbox`（Windows/macOS 跨平台沙箱标签）及与 `codex_cli_rs` 冲突的桌面端 `turn_trigger`（如 `composer` / `exec`），并通过 `toAsciiJsonString()` 将中文/非 ASCII 字符转义为 `\uXXXX`，彻底消除 Node HTTP 请求头 `ERR_INVALID_CHAR` 崩溃。
- **路由头与粘性令牌对齐**：
  - 自动补齐官方默认裁剪头 `x-codex-exclude: tools,usage.attribution` 与 `x-codex-routing-hint: model=<model>[;tier=<tier>]`。
  - `RoutingCookies` 白名单仅保存 Cloudflare/OpenAI 路由粘性 Cookie（`__cflb`、`__oailb`、`__cf_bm` 等），按 `(accountId, proxy, serviceTier)` 隔离，既保住后端缓存节点亲和，又不串档位、不存登录 Cookie。
  - `x-codex-turn-state` 按单回合 `turn_id` 锁定首次返回值，跨回合绝不重放旧令牌。

### 3.3 网络层：一账号一独立代理 IP（零泄漏隔离）
- **零外部依赖多协议代理引擎**（`src/codex/proxy.js`）：原生实现 `socks5` / `socks5h` / `socks4` / `socks4a` / `http` / `https`，支持用户名密码认证及代理商四段式 `ip:port:user:pass`。SOCKS5 默认使用域名类型 `ATYP=0x03` 远端解析 DNS，杜绝本地 DNS 泄漏。
- **全出站路径强制走代理**：
  1. 原生 WS v2 → `ProxiedWebSocket`
  2. 原生 HTTP SSE 与出口 IP 探针 → `proxiedFetch`
  3. 官方 `codex app-server` 子进程（登录、令牌刷新、额度/模型同步、生图）→ `LocalProxyBridgePool` 建立 `127.0.0.1` 临时端口 HTTP CONNECT 桥接上游代理，并在该账号 `config.toml` 中强制写入 `respect_system_proxy = false` 与 `system_proxy_fallback = false`，防止代理抖动时回退宿主机直连 IP。
- **共用 IP 风险可视化**：管理后台自动检测已启用账号的代理出口 IP（优先使用实测出口 IP，其次代理主机），对多个账号共用同一出口 IP 的情况自动标红告警（`共用 IP（+N）`）。

### 3.4 下游 SDK 无状态兼容（`item_reference` 透明展开）
- ChatGPT Codex 后端强制要求 `store: false`，而部分第三方客户端（如默认配置下的 Vercel AI SDK `@ai-sdk/openai`）会假设 `store: true`，在模型首次输出 `reasoning`（`rs_*`）或 `message`（`msg_*`）后的下一轮改发 `{ "type": "item_reference", "id": "..." }`，导致上游报 `404 Item not found`。
- `ItemReferenceCache` 按 `apiKeyId` 隔离缓存上游（含 Codex 账号与 API 上游）返回的完整输出项（TTL `6 小时`、上限 `4000 条` / `64 MB`，命中即续期），下次收到 `item_reference` 时自动还原为无状态内联条目（去除服务端 `id`、`status` 与仅输出字段），对不含 `encrypted_content` 的推理项安全剔除；同时打通 `fallbackBody()`，即便触发 API 上游兜底也能无缝衔接。

---

## 4. 多层次限流防护与调度策略

`gptProvider` 并非依赖单一限流开关，而是通过 **5 道防线** 形成“事前控速 → 亲和稳缓存 → 连接保活防抖 → 事后精准冷却与保护盾 → 多级无感兜底”的闭环。

```mermaid
flowchart LR
  R["进入请求"] --> L1["防线 1: 入口硬限额\nAccountQueue 并发/RPM\n+ 满额自动停用"]
  L1 --> L2["防线 2: 缓存亲和分流\n一 Key 一主号 / 30m 会话粘性\n空闲优先溢出"]
  L2 --> L3["防线 3: 连接与档位稳态\nWS 15m TTL + 45s Ping\nFast 降级 30m 熔断"]
  L3 --> L4["防线 4: 事后冷却与保护盾\n600s Retry-After + 按模型隔离\nCooling Shield 停止重撞"]
  L4 --> L5["防线 5: 无感故障转移\nDeferredStream + 切号\n备用模型 + API 上游兜底"]
```

### 4.1 防线 1：事前主动限流（并发上限、滑动窗口 RPM、满额自动暂停）
- **单账号双硬上限（`src/codex/accountQueue.js`）**：
  - **并发上限**（`accountMaxConcurrent`）：默认 **`2`** 路（可配 `0–100`，`0` 为不限），从预留槽位计算到尝试结束或客户端断开立即归还。
  - **1 分钟滑动窗口 RPM 上限**（`accountMaxRequestsPerMinute`）：默认 **`30`** 次/分钟（可配 `0–1000`），按精确 60 秒滑动窗口平滑削峰，阻止短时间突发流量打爆单账号。
  - **立即拒绝、不排队**：选号阶段先通过 `queue.blocked()` 主动跳过已满账号；仅当全部可用账号均满额时才抛出 `503 account_busy`（RPM 超限时附带精确剩余秒数 `Retry-After`），转入故障转移，且不计入账号异常失败率告警。
  - **子 Agent 并发豁免但不绕过 RPM**：仅对管理员显式开启 `trustedSubagents` 的 API Key 生效，子 Agent 请求不占主并发槽位，但**仍计入每分钟 RPM 滑动窗口**，防止无限并发穿透上游限流。
- **Codex 官方额度联动（`autoDisableOnQuota`）**：
  - 后台每 5 分钟同步额度，并在 WS 推送 `codex.rate_limits` 或 HTTP 额度头到达时实时更新；收到 `429` 时触发限频即时刷新（最短间隔 `60 秒`）。
  - 检查 `codex` 主配额的 `primary` / `secondary` 窗口（自动忽略已过重置时间的窗口，且生图配额用满不影响对话）；主配额达 `100%` 且开启自动停用时，立即暂停分配直至重置时间后自动恢复。

### 4.2 防线 2：一 Key 一主号、空闲优先溢出与活跃会话粘性
由 `AccountPicker`、`KeyBindings`（`src/codex/accountPicker.js`）和 `AccountManager.sessionOwners`（`src/codex/accounts.js`）协同完成：

| 机制 | 核心参数与规则 | 防限流与性能收益 |
| :--- | :--- | :--- |
| **调用策略** | 支持 `api_key`（按 Key 分配，推荐）、`weighted`（平滑加权）、`even`（平滑均摊）、`active`（当前账号） | 多账号池优先推荐 `api_key`，避免同 Key 请求在多号间随机散射 |
| **一 Key 一主号 & 手动固定** | 自动绑定按 `活跃 Key 数 ÷ 权重` 最小分配，持久化存于 `store.json`；支持后台手动固定绑定（`pinned: true`） | 单用户/单业务固定走同一账号与同一出口 IP，贴合官方单人使用画像 |
| **空闲优先溢出排序** | 主号繁忙或冷却时，借用备用账号按 5 级优先级排序：<br>1. 非冷却账号优先<br>2. **完全空闲（`active + subagentActive === 0`）优先**<br>3. 并发负载率（`inflight / weight`）更低优先<br>4. 近期请求密度（`RPM / weight`）更低优先<br>5. Codex 主额度已用比例更低优先 | 优先挑完全闲置、近 1 分钟未高频请求的账号承接溢出流量，显著降低连环限流 |
| **临时借用不破坏归属** | 主号仅临时满载或短时冷却时，**不改写 Key 绑定**；主号恢复后，新会话自动回到主号 | 防止单次抖动引发大规模重新绑定和缓存抖动 |
| **活跃长会话 30 分钟粘性** | `SESSION_OWNER_TTL_MS = 30 分钟`（最多跟踪 2000 条会话）；已经溢出到备用号的长上下文对话，只要备用号仍健康且有余量，继续固定在该备用号上 | 避免主号恢复瞬间把 100k+ 上下文对话中途拉回主号，保住 98–99% Prompt Cache 命中率与热 WS 连接 |
| **空闲 Key 自动再平衡** | 非手动固定 Key 空闲超过 `REBALANCE_IDLE_MS = 1 小时`（上游缓存已过期）后，若其他账号明显更空，自动迁移平衡负载 | 扩容新号或故障号恢复后，长期流量自然均衡，不打断活跃会话 |

### 4.3 防线 3：WS v2 15 分钟空闲保活与 Fast 档位过载熔断
这两项机制直接消除了此前 Pro/Plus 账号在“多轮对话间隔 5 分钟后”或“Fast 档位被降级后”的高频 503 过载问题：

1. **WS v2 15 分钟空闲复用 + 45 秒 Ping 保活 + 无会话多槽位热连接池（`v1.7.8` → `v1.7.12`）**：
   - `WS_IDLE_TTL_MS` 从 `5 分钟` 延长至 **`15 分钟`**（总连接池上限 `64` 条，单桶最多 **`4` 条 LIFO 热连接**），覆盖人类阅读代码、思考、修改文件导致的 5–15 分钟对话间隔，第二轮直接复用热 WS v2 连接（`wsReused: true`），避免被迫发起冷握手撞上上游过载池。
   - 针对不发送 `thread-id` / `session-id` / `prompt_cache_key` 的无状态 SDK（如 `@ai-sdk/openai-compatible`），`v1.7.12` 引入账号级无状态热连接桶（`__stateless__`）并为每条持久 WS 自动绑定持久合成会话 UUID，彻底消除每请求新建并销毁 WS 的冷握手风暴。
   - 空闲入池期间，每 **`45 秒`**（`WS_IDLE_PING_MS`）通过 `ProxiedWebSocket.ping()` 发送 RFC 6455 Ping (`0x09`) 保活帧（`v1.7.12` 起无代理直连也统一走 `ProxiedWebSocket`），保持 Cloudflare / NAT / SOCKS5 隧道存活并完整解析握手 HTTP 401/503/429 与 `Retry-After`。
2. **Priority（Fast）档位 4 小时自动降级熔断（`v1.7.6` → `v1.7.11`）**：
   - 此前在 `serviceTierMode = "client"` 下，部分客户端请求 `service_tier: "priority"`，若账号/模型不支持 Fast，上游会在终态降级回 `default` 或直接返回 `503 server_is_overloaded`，导致每回合校验档位不匹配而销毁 WS（复用率跌至 0%）。
   - 现按 `(accountId, model)` 维护 **`4 小时`** 熔断窗口（`PRIORITY_DOWNGRADE_TTL_MS`，`v1.7.11` 由 30 分钟延长至 4 小时）：一旦上游降级回标准档或返回 priority 503，网关立即自动回落标准档重试，并在 4 小时内去掉 `service_tier=priority` 与 `;tier=priority` 路由提示；首回合已建在标准池的健康 WS 直接收入标准池，下一回合起 WS 复用率立即恢复至 **100%**。显式强制 `fast` 模式仍保持原有强制行为。

### 4.4 防线 4：事后精准冷却、按模型隔离与冷却保护盾（Cooling Shield）

#### 冷却规则矩阵（`src/codex/accounts.js`）

| 触发错误类型 | 作用范围 | 冷却时长策略 | 是否触发 Cooling Shield | 备注 |
| :--- | :--- | :--- | :--- | :--- |
| **`503` 过载** (`server_is_overloaded` / `server_overloaded` / `serverOverloaded` / `policy_capacity_unavailable`) | **单模型按 `(账号, 模型)` 隔离；同号同时 ≥ 2 个不同模型活跃过载时自动升级为账号级** | 指数退避 `15s → 30s → 60s → 120s`；若上游返回 `Retry-After`（秒数或 HTTP 日期），取 `max(退避, Retry-After)` **上限 `600s`（10 分钟）** | 是：上游 `Retry-After > 2s` **首击即开启**；否则连续失败 **`≥ 2` 次** 或 **≥ 2 模型过载升级** 时开启 | 单模型抖动不误伤同号其他模型；多模型同时 503 时立即全号熔断；仅 `startedAt >= updatedAt` 的新请求 200 成功才解除冷却（防止先发起的在途旧请求晚到 200 误清刚生效的冷却） |
| **`429` 限流** | **账号级** | 默认 `30s`；若有 `Retry-After`，取 `max(15s, Retry-After)` **上限 `600s`** | 是：`Retry-After > 2s` 首击开启，或连续 `≥ 2` 次开启 | 同时触发限频额度刷新（`60s` 冷却） |
| **代理故障** (`proxy_error`) | **账号级** | 指数退避 `15s → 30s → 60s → 120s` | 否（仍优先避让其他健康号） | 修改代理配置立即清除冷却与传输池 |
| **鉴权异常** (`401 / 403 / account_auth_failed`) | **账号级** | 指数退避 `30s → 60s → 120s` | 否 | WS/HTTP 首次 401 自动刷新令牌重试一次；仍失效或 `token_revoked` 自动标记账号失效 |
| **传输/超时异常** (`502 / 504 / turn_first_output_timeout / upstream_disconnected`) | **账号级** | 指数退避 `15s → 30s → 60s` | 否 | `app-server` 静默超过首字超时或预输出连续 `willRetry` 过载自动发 `turn/interrupt` 快速失败 |
| **下游输入或本地限额错误** (`400 / 413 / 422 / 499 / account_busy / content_policy_violation`) | **不触发冷却** | `0` | 否 | 客户端错误不污染账号健康状态 |

> **连续失败记忆窗口**：冷却到期后保留 **`5 分钟`**（`COOLDOWN_MEMORY_MS`）的连续失败计数，确保冷却刚结束又立即过载时继续按指数递增而非永远停留在 15s；只要单次请求返回 200 成功，立即清零对应冷却与失败计数。

#### 冷却保护盾（Cooling Shield）工作原理
在没有保护盾时，当账号池中**所有可用账号都在冷却期**，传统轮询会退回“强行继续请求”，导致下游 SDK 每 6–8 秒重试一次、1 分钟撞击 OpenAI 10+ 次，反而不断续期 OpenAI 的服务端过载惩罚窗口。

开启 Cooling Shield 后（`v1.7.8`）：
1. 只要池内还有**任意未进入保护盾的健康号**（或仅处于非保护软冷却的号），请求正常路由到该账号，不触发拦截。
2. 当候选池中**全部可用账号对目标模型均处于 `shield` 保护中**时，`AccountManager.pickAccount()` / `PoolRouter` **立即本地快速失败**，**0 次请求发往 OpenAI**，计算池内**最早恢复时间** `min(until)` 并抛出 `503 server_is_overloaded`（全 429 时为 `429 rate_limit_exceeded`）且附带精确剩余秒数 `Retry-After`。
3. 由于未进入上游尝试，**不会重置或延长原账号的冷却计时**，让 OpenAI 的限流窗口安静衰减直至到期自动恢复探测。
4. 保护盾抛出的错误无缝联动下游容灾：开启备用模型时直接切未过载的备用模型；开启 API 上游兜底时 0ms 切到 API 上游；未开启兜底时通过 `server.js` 向客户端返回 `Retry-After` 响应头，引导客户端退避。

### 4.5 防线 5：延迟提交响应头与多级故障转移
- **首字前无感重试（`DeferredStream`）**：流式请求先暂存 `response.created` / `response.in_progress` 等开场事件，直到收到首个真实语义输出（正文、推理、工具调用增量）才真正向客户端写入 HTTP 200 头；在此之前任意环节失败均可无感知切换重试，已开始输出后则绝不重放重复内容。
- **多级兜底顺序（`src/failover.js`）**：
  1. **原账号原模型短退避重试**（仅在开启 `accountRetry`、非 Cooling Shield、且上游 `Retry-After ≤ 2s` 或无头时最多重试 **2 次**，随机退避 `400–600ms`）。
  2. **切换空闲健康账号重试**（开启 `accountRetry` 时最多尝试 **`MAX_ACCOUNT_ATTEMPTS = 3`** 个不重复账号，跳过已满限额与 Cooling Shield 账号）。
  3. **切换备用模型**（开启 `modelFallback` 时按序尝试最多 **5** 个备用模型，避开单模型过载）。
  4. **切换 API 上游兜底**（开启 `upstreamFallback` 时经 `fallbackBody()` 自动补全模型、剥离 Codex 加密推理块、展开 `item_reference`，再交由 `UpstreamManager` 按优先级/轮询/权重和日预算调度）。
- **统一混合池模式（`src/poolRouter.js`）**：支持 `accounts_first`、`api_first`、`round_robin`、`weighted` 四种混合调度模式（单请求最多尝试 `12` 次），并对 `previous_response_id` 续聊严格锁定原归属节点（6 小时 TTL）。

---

## 5. 从限流频发到稳定运行的演进复盘（`v1.6.0 → v1.7.12`）

| 版本 | 线上核心痛点 | 定位出的根本原因 | 落地机制与效果 |
| :--- | :--- | :--- | :--- |
| **`v1.6.0`** | 协议路径与官方 CLI 不一致；浏览器回调登录缺失 | 缺少默认仅 WS v2 策略及回调 URL 手动验证 | 默认启用 **仅 WebSocket v2**，对齐 `client_metadata` 投影与控制帧，补齐浏览器登录回调验证 |
| **`v1.7.0–1.7.1`** | 多号共用宿主机 IP 易连坐限流；大规模账号难管理 | 所有账号走同一出口 IP；缺乏按 Key 固定归属与精简视图 | 实现**一账号一专属代理 IP**（覆盖 WS/HTTP/app-server 零泄漏）、精简列表视图、空闲优先溢出与 30m 活跃会话粘性 |
| **`v1.7.2`** | 普通 `/v1/responses` 长时间挂起/中断后引发 Pro 账号 503 | 普通请求落入 `app-server` 静默长重试；过载缺少退避冷却 | 普通 `/v1/responses` 直走原生 WS v2；`runTurn` 补齐首字超时中断与 `willRetry` 熔断；引入 503 指数退避冷却 |
| **`v1.7.4–1.7.5`** | 官方风控收紧，多机透传设备信息且中文路径导致崩溃 | 缺失持久化 `installation_id`；`turn-metadata` 透传下游 `workspaces`/`sandbox` 且未做 ASCII 转义；`app-server` 暴露 `codex_local_gateway` | 单账号持久化 `installation_id`、补齐 `x-codex-exclude`、清洗 `turn-metadata` 并 ASCII 安全转义、统一 `codex_cli_rs` 身份、WS 401 失效精准检测 |
| **`v1.7.6–1.7.7`** | `client` 模式下请求 Fast 档位被降级后 WS 复用率归零、持续 503 | 上游降级回 `default` 导致每回合销毁 WS 连接，反复冷握手撞 Fast 池；多号误配同代理 IP 无感知 | 按 `(账号, 模型)` **30 分钟 priority 自动回落标准档**，WS 复用率从 0% 恢复至 **100%**；后台新增共用代理 IP 告警 |
| **`v1.7.8`** | 人工对话停顿 5 分钟后第二轮立刻 503，随后每 6–8 秒被客户端撞死 | WS 空闲 TTL 仅 5 分钟且无 Ping 保活；冷却被截断在 120s 且全冷却时仍放行请求打上游 | WS 空闲延长至 **15 分钟 + 45 秒 Ping 保活**；遵循 `Retry-After` 至 **600s**；**按 `(账号, 模型)` 隔离过载冷却**；上线 **Cooling Shield** 彻底阻断冷却期撞击 |
| **`v1.7.9`** | `@ai-sdk/openai` 多轮工具调用在首次输出推理后报 `404 Item not found` | 客户端默认 `store: true` 发送 `item_reference`，而 Codex 后端强制 `store: false` | 新增 `ItemReferenceCache` 透明展开历史引用并打通 API 上游兜底 |
| **`v1.7.10`** | 宽屏下后台账号列表左右留白多 | `.main` 存在 `1240px` 宽度上限 | 全屏响应式布局并放宽精简表邮箱/额度列宽 |
| **`v1.7.11`** | Pro 单号并发请求下 503 冷却被晚到 200 误清、多模型 503 逐个撞击；`codex 0.178.0` 新增 `client_metadata.originator` 产生异构客户端冲突 | 先发起的在途请求晚到 200 无条件清冷却；单模型隔离未对多模型同时过载升级；`wsCreateFrame` 未覆盖 `client_metadata.originator` 且缺少 `x-codex-exclude-stream-fields` | 对齐 `@openai/codex 0.178.0`（锁定 `client_metadata.originator`、补齐 `x-codex-exclude-stream-fields`、剥离 `memory_consolidation`）；引入 `startedAt` 防旧 200 清冷却竞态；≥ 2 模型过载自动升级账号级 Cooling Shield；`priority` 降级缓存延长至 **4 小时** |
| **`v1.7.12`** | 无会话短请求冷握手扫空全池；1.7MB 超长会话跨号多米诺传染；共用代理 IP 连坐限流；无代理已失效直连号空撞 639 次 502 破坏保护盾 | `threadKey=null` 未入 WS 池导致 0% 复用；重会话连续跨号无熔断；共用代理 IP 未共享负载与冷却；直连走原生 `WebSocket` 吞掉握手 401 且 `refreshStatus` 未将 `token_revoked` 标为失效 | 账号级多槽位无状态热 WS 池 + 持久合成会话 ID；直连统一走 `ProxiedWebSocket` + 启动/刷新自动摘除 `token_revoked` 账号；同代理出口 IP 负载聚合与 **90s 联动冷却**；重会话连续 2 号过载防传染隔离；`cyber_session_blocked` 禁止跨号重试 |

---

## 6. 生产环境推荐配置与观测指南

### 6.1 推荐生产配置清单

| 配置项 | 推荐值 | 说明 |
| :--- | :--- | :--- |
| **原生转发传输（`responsesTransport`）** | `websocket`（仅 WebSocket v2） | 与官方 Codex CLI 行为完全一致，充分利用 15m 长连接与 45s Ping 保活 |
| **User-Agent 模式（`userAgentMode`）** | `always` | 统一为官方 `codex_cli_rs` 身份，同时启用 `installation_id` 锁定与 `turn-metadata` 设备指纹清洗 |
| **速度档位（`serviceTierMode`）** | `client`（或全池仅标准档时选 `standard`） | `client` 配合 4 小时自动降级熔断兼顾 Pro Fast 与 Plus/过载稳态 |
| **账号代理 IP** | **严格一账号一独立静态住宅/干净独享 SOCKS5 IP** | 关注后台列表，消除任何红色 `共用 IP（+N）` 告警 |
| **调用策略（`accountStrategy`）** | `api_key`（按 Key 分配） | 最大化缓存命中与 IP 行为一致性，核心业务 Key 可手动固定主号 |
| **单账号限额** | 并发 `2–3` 路 / 每分钟 `20–30` 次 | 防止突发并发触发短窗口限流；Pro 20x 号可适度放宽至并发 3 |
| **异常时自动切换空闲账号（`accountRetry`）** | **多号池强烈建议开启** | 单号命中 503/429 时立即平滑切到完全空闲的健康号，零感知恢复 |
| **额度用完自动停用（`autoDisableOnQuota`）** | **开启** | 满额自动摘除、重置自动恢复，避免反复空撞 429 |
| **失败兜底（`upstreamFallback` / `modelFallback`）** | 按成本策略开启 | 开启后在全池触发 Cooling Shield 时可 0ms 无感切备用模型或 API 上游 |

### 6.2 管理后台关键观测指标（`/admin#logs` & `/admin#accounts`）
- **WS 复用率**：日志列表中的 `WS v2·复用` 徽章与顶部汇总统计；多轮对话正常应维持高复用率。
- **缓存命中率**：日志每条记录的 `缓存 XX%`；同一会话持续命中同一账号且热 WS 复用正常时，长上下文通常可达 `90%–99.8%`。
- **档位降级与冷却保护**：展开日志详情可查看 `retry-after`、是否触发 `priorityAutoStandard`、`冷却保护（已拦截）` 及 `item_reference 兼容` 统计。
- **账号健康状态**：账号页精简模式直接呈现每账号的实时并发/RPM、主额度进度、冷却原因与受影响模型（如 `上游过载避让(gpt-6.3-astra) · 280s`）以及出口 IP 状态；配合 `/admin#alerts` 配置飞书 Webhook，可在账号失败率异常、登录失效或额度达阈值时自动推送告警。
