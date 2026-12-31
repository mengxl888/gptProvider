// 外部 Codex 的客户端工具由外部客户端执行。保留原生 Responses 协议，
// 不经过 runTurn/buildPrompt，也不在网关主机运行这些工具。
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { StringDecoder } from 'node:string_decoder';

import { affinityKey } from './accountPicker.js';
import { httpError } from './accounts.js';
import { ItemReferenceCache } from './itemReferenceCache.js';
import { ProxiedWebSocket, proxiedFetch, proxySummary } from './proxy.js';
import { readResponseError } from './responseErrors.js';
import { codexCliUserAgent, codexIdentityForUserAgent, normalizeSystemMessages, responsesUserAgent } from './clientCompatibility.js';
import { isOverloaded, responseErrorStatus, waitForOverloadRetry } from './responseRetry.js';
import { RoutingCookies } from './routingCookies.js';
import { applyServiceTierPolicy } from './serviceTier.js';
import { DeferredStream, canRetryStream, formatDownstreamError, isUpstreamRateLimitError, sendJson } from '../http.js';
import { clip } from '../requestLog.js';

const RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses';
const RESPONSES_WS_URL = RESPONSES_URL.replace(/^http/, 'ws');
// 官方客户端 WebSocket 握手带的协议版本（codex-rs/core/src/client.rs RESPONSES_WEBSOCKETS_V2_BETA_HEADER_VALUE）
const WEBSOCKET_BETA = 'responses_websockets=2026-02-06';
const WS_CONNECT_TIMEOUT_MS = 15_000;
// 空闲 WS v2 连接保留 15 分钟（覆盖人工阅读/编辑代码造成的 5–15 分钟对话间隔，避免第二轮被迫冷握手撞上过载限流），
// 并在空闲期间每 45 秒发送一次 RFC 6455 Ping 保活，防止代理/NAT/Cloudflare 提前断开半开 TCP 隧道。
export const WS_IDLE_TTL_MS = 15 * 60_000;
export const WS_IDLE_PING_MS = 45_000;
// 活跃回合静默等待上游事件期间（如高推理思考、大上下文预填充）同样定期发 RFC 6455 Ping，
// 防止代理或 Cloudflare 按无数据空闲超时切断尚未出字的长连接。
export const WS_ACTIVE_PING_MS = 30_000;
const WS_POOL_MAX = 64;
const WS_MAX_IDLE_PER_KEY = 4;
const STATELESS_WS_POOL_THREAD = '__stateless__';
const TURN_STATE_TTL_MS = 6 * 3600_000;
const TURN_STATE_MAX = 500;
// 当账号在 client 档位模式下发送 priority（Fast）却被上游降级回标准档或返回 503 过载时，
// 在该窗口内对该 (账号, 模型) 自动回落标准档，避免反复撞击过载的 Fast 池并导致每回合销毁 WS 连接（WS 复用率归零）。
export const PRIORITY_DOWNGRADE_TTL_MS = 4 * 3600_000;
const PRIORITY_DOWNGRADE_MAX = 500;
export const RESPONSES_TRANSPORTS = ['websocket', 'auto', 'http'];
export const DEFAULT_RESPONSES_TRANSPORT = 'websocket';
const LOCAL_TOOLS = new Set(['image_generation', 'web_search', 'web_search_preview']);
const HOSTED_HISTORY_ITEMS = new Set(['image_generation_call', 'web_search_call']);
const NATIVE_ITEMS = new Set([
  'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output',
  'tool_search_call', 'tool_search_output', 'compaction', 'additional_tools',
]);
const UNSUPPORTED_PARAMS = [
  'conversation', 'max_tool_calls', 'temperature', 'top_p',
  'top_logprobs', 'truncation', 'prompt', 'prompt_cache_retention', 'safety_identifier',
  'moderation', 'multi_agent', 'user',
];
// 普通 /v1/responses 走原生 WS v2 兼容转发时可安全剥离的可选采样/追踪参数（与旧 app-server 路径一致，不报 400）。
const PLAIN_COMPAT_STRIP_PARAMS = [
  'max_tool_calls', 'temperature', 'top_p', 'top_logprobs', 'truncation',
  'prompt_cache_retention', 'safety_identifier', 'moderation', 'multi_agent', 'user',
];
const DEFAULT_PLAIN_INSTRUCTIONS = 'You are a helpful assistant.';
// 对齐 codex-rs/core/src/client.rs build_responses_headers / with_default_stream_exclusions：
// 默认裁剪工具回显、逐项归因与流式冗余字段，不改动消息或增量结构。
const DEFAULT_CODEX_EXCLUDE = 'tools,usage.attribution';
const DEFAULT_CODEX_EXCLUDE_STREAM_FIELDS = 'delta.sequence_number,reasoning.added.encrypted_content';
// 统一伪装为 codex_cli_rs 时剥离的桌面端 / exec 专属 turn_trigger，避免与 originator=codex_cli_rs 冲突
const NON_CLI_TURN_TRIGGERS = new Set([
  'composer',
  'ambient_suggestions',
  'automation_heartbeat_scheduled',
  'edit_user_message',
  'thread_title',
  'thread_description',
  'memory_consolidation',
  'guardian_review',
  'exec',
]);
const REQUEST_HEADERS = [
  'openai-beta', 'idempotency-key', 'session_id', 'conversation_id', 'x-client-request-id',
  'session-id', 'thread-id', 'x-codex-turn-state', 'x-codex-beta-features',
  'x-openai-internal-codex-responses-lite',
  // 官方客户端随每个请求发的会话标识与路由/诊断头（core/src/client.rs + core/src/responses_metadata.rs）
  'x-codex-window-id', 'x-codex-turn-metadata', 'x-codex-parent-thread-id', 'x-openai-subagent',
  'x-codex-installation-id', 'x-codex-exclude', 'x-codex-exclude-stream-fields',
  'x-responsesapi-include-timing-metrics', 'traceparent', 'tracestate',
];
// 只回传协议需要的头，避免把登录账户、cookie 或其他认证信息交给下游。
const RESPONSE_HEADERS = [
  'x-request-id', 'retry-after', 'x-codex-turn-state', 'openai-model', 'x-models-etag', 'x-reasoning-included',
  'x-codex-primary-used-percent', 'x-codex-primary-window-minutes', 'x-codex-primary-reset-at',
  'x-codex-secondary-used-percent', 'x-codex-secondary-window-minutes', 'x-codex-secondary-reset-at',
];
const IDLE_TIMEOUT_MS = 10 * 60_000;
const FAST_CHECK_TIMEOUT_MS = 30_000;
const KEEP_ALIVE_MS = 5_000;
const MAX_EVENT_BYTES = 50 * 1024 * 1024;
// 回合开头不含内容的事件：流式时先攒着，等第一段输出再一起发（见 DeferredStream）
export const PREAMBLE_EVENTS = new Set(['response.created', 'response.in_progress']);
// 只有这些事件（或带实际 delta 的事件）才算已经产生语义输出。
// metadata/content-part 等结构事件不能阻止尚未输出时的账号重试。
const OUTPUT_EVENT_TYPES = new Set([
  'response.output_item.added', 'response.output_item.done',
  'response.output_text.delta', 'response.output_text.done',
  'response.reasoning_summary_text.delta', 'response.reasoning_summary_text.done',
  'response.reasoning_text.delta', 'response.reasoning_text.done',
  'response.function_call_arguments.delta', 'response.function_call_arguments.done',
  'response.custom_tool_call_input.delta', 'response.custom_tool_call_input.done',
  'response.refusal.delta', 'response.refusal.done',
]);
// WebSocket v2 专用的内部控制/元数据帧（见 codex-rs/codex-api/src/endpoint/responses_websocket.rs）：
// 由网关内部消费（同步额度、提取 x-codex-turn-state / x-models-etag / x-request-id 等响应头），不作为 SSE 事件透传给下游 HTTP 客户端。
const WS_INTERNAL_EVENTS = new Set([
  'codex.rate_limits',
  'codex.response.metadata',
  'responsesapi.websocket_timing',
  'response.interrupt.accepted',
  'response.interrupt.failed',
]);
const WS_RECOVERABLE_ERROR_CODES = new Set([
  'websocket_connection_limit_reached',
  'previous_response_not_found',
]);
const SPECIFIC_ERROR_TYPES = new Set([
  'usage_limit_reached',
  'usage_limit_exceeded',
  'rate_limit_exceeded',
  'insufficient_quota',
  'usage_not_included',
  'server_is_overloaded',
  'server_overloaded',
  'policy_capacity_unavailable',
]);

// 诊断：客户端断开后，同一线程在这段时间内的下一次请求会和它互相关联（间隔、是否同一回合、新增了哪些输入项），
// 用来判断是不是客户端主动打断后带着新输入重发。只在内存里，重启后清空。
const FOLLOW_UP_WINDOW_MS = 60_000;
const MAX_TRACKED_ABORTS = 500;
const recentAborts = new Map();
const inflightThreads = new Map();
const MAX_ITEM_KINDS = 12;
// Codex 在 x-codex-turn-metadata（或 client_metadata）里带的回合信息，只取标识类字段
const TURN_METADATA_FIELDS = {
  thread_id: 'threadId', turn_id: 'turnId', request_kind: 'requestKind', turn_trigger: 'turnTrigger',
  subagent_kind: 'subagentKind', agent_name: 'agentName', parent_thread_id: 'parentThreadId',
  parent_turn_id: 'parentTurnId', window_number: 'windowNumber', thread_source: 'threadSource',
};

export function needsNativeResponses(body, headers = {}) {
  return String(headers['x-openai-internal-codex-responses-lite'] || '').trim().toLowerCase() === 'true'
    || (Array.isArray(body.tools) && body.tools.some((t) => !LOCAL_TOOLS.has(t?.type)))
    || (Array.isArray(body.input) && body.input.some((item) => NATIVE_ITEMS.has(item?.type)
      || (item?.type === 'reasoning' && item.encrypted_content)))
    || (Array.isArray(body.include) && body.include.includes('reasoning.encrypted_content'));
}

// 普通 /v1/responses 请求只要不依赖服务端托管工具（生图/联网）、非生图模型、且不带 stateful 参数，
// 一律直走原生 WS v2（统一使用官方 codex_cli_rs 身份，避免落入 app-server 暴露 codex_local_gateway 或触发数分钟静默重试）。
export function canUseNativeResponses(body) {
  if (!body || typeof body !== 'object') return false;
  if (typeof body.model === 'string' && /^gpt-image/i.test(body.model)) return false;
  if (body.previous_response_id || body.background || body.conversation != null || body.prompt != null) return false;
  if (Array.isArray(body.tools) && body.tools.some((t) => LOCAL_TOOLS.has(t?.type))) return false;
  if (Array.isArray(body.input) && body.input.some((item) => HOSTED_HISTORY_ITEMS.has(item?.type))) return false;
  return true;
}

export class CodexResponsesProxy {
  constructor({ accounts, store, codex, fetchImpl = fetch, WebSocketImpl, httpUrl = RESPONSES_URL, wsUrl, itemRefCache = new ItemReferenceCache(), streamHoldMs = 15_000, wsActivePingMs = WS_ACTIVE_PING_MS }) {
    this.accounts = accounts;
    this.store = store;
    this.codex = codex;
    this.httpUrl = httpUrl;
    this.wsUrl = wsUrl || httpUrl.replace(/^http/, 'ws');
    this.fetch = fetchImpl;
    this.customFetch = fetchImpl !== fetch;
    this.customWebSocket = WebSocketImpl !== undefined;
    this.explicitWebSocket = WebSocketImpl !== undefined || fetchImpl === fetch;
    const wsCandidate = WebSocketImpl !== undefined ? WebSocketImpl : (fetchImpl === fetch ? ProxiedWebSocket : null);
    this.WebSocket = typeof wsCandidate === 'function' ? wsCandidate : null;
    this.routingCookies = new RoutingCookies();
    this.wsPool = new WsSessionPool();
    this.turnStates = new Map();
    this.priorityDowngrades = new Map();
    this.itemRefCache = itemRefCache;
    this.streamHoldMs = streamHoldMs;
    this.wsActivePingMs = wsActivePingMs;
  }

  closeSessions() {
    this.wsPool.closeAll();
  }

  resetAccountTransport(accountId) {
    if (!accountId) return;
    const prefix = `${accountId}\0`;
    this.wsPool.closeByPrefix(prefix);
    this.routingCookies.clearByPrefix(prefix);
    for (const key of [...this.turnStates.keys()]) {
      if (key.startsWith(prefix)) this.turnStates.delete(key);
    }
    for (const key of [...this.priorityDowngrades.keys()]) {
      if (key.startsWith(prefix)) this.priorityDowngrades.delete(key);
    }
  }

  #wsImplFor(account) {
    if (account?.proxy) {
      if (this.customWebSocket) return this.WebSocket;
      return this.customFetch ? null : ProxiedWebSocket;
    }
    return this.WebSocket;
  }

  #fetchFor(account, url, init) {
    if (account?.proxy) {
      if (this.customFetch) return this.fetch(url, { ...init, proxyUrl: account.proxy });
      return proxiedFetch(url, init, account.proxy);
    }
    return this.fetch(url, init);
  }

  checkFast(req, res, accountId, model) {
    if (typeof model !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(model)) {
      throw httpError(400, '请填写要检测的模型 ID', 'invalid_model');
    }
    return this.handle(req, res, {
      model,
      instructions: 'Reply only with OK.',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'OK?' }] }],
      tools: [],
      service_tier: 'priority',
      stream: false,
    }, { fastCheckAccount: accountId });
  }

  async handle(req, res, body, { fastCheckAccount, limitExempt, clientMeta, plainCompat = false, onCompleted = null } = {}) {
    const fastCheck = fastCheckAccount != null;
    const checkSession = fastCheck ? randomUUID() : null;
    const clientHeaders = checkSession
      ? { 'session-id': checkSession, 'thread-id': checkSession, 'x-client-request-id': checkSession }
      : req.headers;
    // 参数校验失败也要记录请求模型，避免日志一律显示“默认”。
    req.log?.request({ model: body.model || this.store.data.settings.defaultModel || 'gpt-6.1-sol', stream: body.stream });
    const itemRefScope = req.apiKeyId || 'anon';
    const { input, systemMessagesConverted } = normalizeSystemMessages(body.input);
    const { payload: rawPayload, ignoredParams, itemRefs } = this.#payload(
      systemMessagesConverted ? { ...body, input } : body,
      { plainCompat, itemRefScope },
    );
    const serviceTierMode = fastCheck ? 'fast' : (this.store.data.settings.serviceTierMode || 'client');
    const allowPriorityAutoStandard = !fastCheck && serviceTierMode === 'client';
    let payload = routingFieldsFirst(applyServiceTierPolicy(
      rawPayload,
      serviceTierMode,
    ));
    req.log?.request({ model: payload.model, stream: body.stream });
    const { userAgent, userAgentRewritten } = responsesUserAgent(req.headers['user-agent'], this.store.data.settings.userAgentMode, codexCliUserAgent(this.codex.version));
    if (ignoredParams.length > 0 && !res.headersSent) {
      // 账号后端不接受这些字段。兼容客户端默认值，但不伪装成已经实施硬性限制。
      res.setHeader('x-gptprovider-ignored-parameters', ignoredParams.join(', '));
      res.setHeader('access-control-expose-headers', 'x-gptprovider-ignored-parameters');
    }
    const account = await this.accounts.reserveAccount({ accountId: fastCheckAccount, limitExempt: !fastCheck && limitExempt, affinityKey: affinityKey(body, clientHeaders), model: payload.model, retry: req.accountRetry, req, res });
    req.log?.account(account);

    // 时间都从收到请求头算起（没有日志条目时从这里算起）
    const startedAt = Date.now() - (req.log?.elapsed?.() ?? 0);
    const ms = () => Date.now() - startedAt;
    const client = clientMeta ?? codexClientMeta(clientHeaders, body);
    const threadKey = client.threadId || affinityKey(body, clientHeaders);
    const inputItems = typeof body.input === 'string' ? [{ type: 'message', role: 'user' }] : body.input;
    client.concurrent = threadKey ? inflightThreads.get(threadKey) || 0 : null;
    if (threadKey) inflightThreads.set(threadKey, client.concurrent + 1);
    req.log?.diag?.({ client, input: inputSummary(body, inputItems) });
    linkFollowUp(req.log, threadKey, startedAt, client.turnId, inputItems);
    const diag = { phase: 'auth', handlerMs: ms(), attempts: 0, events: 0, items: 0, bytes: 0 };
    if (fastCheck) diag.fastCheck = true;
    if (itemRefs) diag.itemRefs = itemRefs;
    if (account.proxy) diag.proxy = proxySummary(account.proxy)?.short || 'configured';
    if (allowPriorityAutoStandard && payload.service_tier === 'priority' && this.#isPriorityDowngraded(account.id, payload.model)) {
      const { service_tier: _dropped, ...rest } = payload;
      payload = routingFieldsFirst(rest);
      diag.priorityAutoStandard = true;
    }
    diag.tier = { requested: clip(body.service_tier, 20), sent: clip(payload.service_tier, 20), early: null, actual: null };
    if (payload.service_tier === 'priority') {
      diag.tier.accountSupports = this.accounts.supportsServiceTier?.(account.id, payload.model, 'priority') ?? null;
      diag.tier.plan = clip(account.planType, 20);
    }
    let tracker = null;
    let wsState = null;

    const abort = new AbortController();
    const onClose = () => {
      if (res.writableFinished) return;
      abort.abort();
      const activeTracker = wsState?.tracker ?? tracker;
      const lastEventAt = activeTracker?.lastEventAt;
      diag.atClose = {
        ms: ms(), phase: diag.phase, headersSent: Boolean(res.headersSent),
        events: activeTracker?.events ?? 0,
        lastEvent: activeTracker?.lastEvent ?? null,
        sinceLastEventMs: lastEventAt ? Date.now() - lastEventAt : null,
        lastItemDone: activeTracker?.itemKinds.at(-1) ?? null,
        openItem: activeTracker?.openItem ?? null,
      };
      rememberAbort(threadKey, req.log, client.turnId, inputItems);
    };
    res.on('close', onClose);
    if (res.destroyed) {
      abort.abort();
      diag.atClose = { ms: ms(), phase: 'before_start' };
    }
    let idleTimer;
    const resetIdle = () => {
      if (fastCheck && idleTimer) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => abort.abort(new Error('Codex Responses 上游响应超时')), fastCheck ? FAST_CHECK_TIMEOUT_MS : IDLE_TIMEOUT_MS);
      idleTimer.unref();
    };
    resetIdle();
    let stream = null;
    let keepAlive;
    let forwardedFailure = false;
    let usageLogged = false;
    try {
      let auth = await this.accounts.responsesAuth(account.id);
      const secrets = [auth.accessToken, req.headers.authorization, req.headers.authorization?.replace(/^Bearer\s+/i, '')];
      if (typeof body.input === 'string' && body.input.length >= 8 && body.input.length <= 64 * 1024) secrets.push(body.input);
      // 对齐 codex-rs/core/src/client.rs ModelClientSession：x-codex-turn-state 是单回合（turn_id）级粘性路由令牌，
      // 同一 turn_id 内锁定首次收到值不变，跨 turn_id 新回合绝不重放旧回合令牌；无 turn_id 的通用客户端才退回按线程缓存。
      const hasTurnId = Boolean(client.turnId);
      const turnStateScope = hasTurnId ? `${threadKey || ''}\0turn:${client.turnId}` : threadKey;
      const sessionTurnState = fastCheck ? null : this.#getTurnState(account.id, turnStateScope);
      let upstream = null;
      let pendingRouting = null;
      let completedViaWs = false;

      // 传输策略：websocket（默认，仅走官方持久 WebSocket v2，不回退 HTTP）、
      // auto（优先 WebSocket v2，首包前异常自动回退 HTTP SSE）、http（仅走 HTTP SSE）。
      const authState = { auth };
      const accountInstallationId = this.accounts.installationId?.(account.id) || null;
      const uaMode = this.store?.data?.settings?.userAgentMode || 'always';
      const sanitizeDeviceMetadata = uaMode === 'always' || userAgentRewritten;
      const pinInstallationId = Boolean(accountInstallationId) && sanitizeDeviceMetadata;
      const rawTransport = this.store?.data?.settings?.responsesTransport;
      const transport = RESPONSES_TRANSPORTS.includes(rawTransport) ? rawTransport : DEFAULT_RESPONSES_TRANSPORT;
      const wsImpl = this.#wsImplFor(account);
      diag.transportMode = transport;
      if (transport === 'websocket' && !wsImpl && this.explicitWebSocket) {
        diag.transport = 'websocket';
        throw httpError(502, '当前运行环境不支持 WebSocket v2（已配置为仅 WebSocket v2）', 'websocket_unavailable');
      }
      const useWebSocket = Boolean(wsImpl) && transport !== 'http';
      const allowHttpFallback = transport === 'auto';
      if (useWebSocket) {
        wsState = { tracker: null, stream: null, forwardedFailure: false };
        const payloadState = { payload };
        try {
          await this.#runWebSocket({
            req, res, body, payloadState, clientHeaders, account, authState, secrets, userAgent, userAgentRewritten,
            systemMessagesConverted, fastCheck, threadKey, turnStateScope, lockTurnStateOnce: hasTurnId,
            sessionTurnState, diag, ms, abort, resetIdle, wsState, wsImpl,
            installationId: accountInstallationId, pinInstallationId, sanitizeDeviceMetadata, allowPriorityAutoStandard,
          });
          payload = payloadState.payload;
          auth = authState.auth;
          tracker = wsState.tracker;
          stream = wsState.stream;
          forwardedFailure = wsState.forwardedFailure;
          completedViaWs = true;
        } catch (wsErr) {
          payload = payloadState.payload;
          auth = authState.auth;
          if (wsState.stream && !wsState.stream.committed) wsState.stream.close();
          const canFallback = allowHttpFallback && wsErr?.wsFallbackable && !wsState.stream?.dataWritten && !wsState.tracker?.output
            && canRetryStream(res) && !res.destroyed && !abort.signal.aborted;
          if (!canFallback) {
            tracker = wsState.tracker;
            stream = wsState.stream;
            forwardedFailure = wsState.forwardedFailure;
            if (!res.headersSent && wsErr?.responseHeaders) {
              for (const [name, value] of Object.entries(wsErr.responseHeaders)) res.setHeader(name, value);
            }
            if (!wsErr?.status && !abort.signal.aborted && !res.destroyed) {
              throw httpError(502, wsErr?.message || '连接 Codex Responses WebSocket 上游失败', wsErr?.code || 'websocket_upstream_error');
            }
            throw wsErr;
          }
          diag.wsFallback = clip(wsErr.message || wsErr.code || 'websocket_failed', 120);
        }
      }

      if (!completedViaWs) {
        let upstreamError;
        let refreshedAuth = false;
        let retriedOverload = false;
        for (;;) {
          req.log?.upstreamRequest?.({ userAgent, userAgentRewritten, systemMessagesConverted });
          diag.phase = 'connecting';
          diag.transport = 'http';
          diag.attempts++;
          diag.requestMs ??= ms();
          // 路由 Cookie 还会把请求固定到同一组后端，但不同服务档位不能共用一份
          // Cookie；否则从 default 切到 priority 后，旧的标准档粘性路由可能覆盖 Fast。
          const routingScope = this.#routingScope(account, payload.service_tier);
          const routing = fastCheck ? { names: [] } : this.routingCookies.get(routingScope, this.httpUrl);
          const headers = this.#headers(clientHeaders, auth, userAgent, payload, routing.header, sessionTurnState, {
            installationId: accountInstallationId,
            pinInstallationId,
            sanitizeDeviceMetadata,
          });
          diag.wire = {
            originator: headers.originator,
            version: clip(headers.version, 40),
            routingHint: clip(headers['x-codex-routing-hint'], 120),
            ...(headers['x-codex-installation-id'] ? { installationId: true } : {}),
          };
          const httpWirePayload = httpPayloadForWire(payload, {
            installationId: accountInstallationId,
            pinInstallationId,
            sanitizeDeviceMetadata,
            originator: headers.originator,
          });
          upstream = await this.#fetchFor(account, this.httpUrl, {
            method: 'POST',
            redirect: 'error',
            signal: abort.signal,
            headers,
            body: JSON.stringify(httpWirePayload),
          });
          diag.status = upstream.status;
          diag.requestId = clip(upstream.headers.get('x-request-id'), 80);
          diag.headersMs = ms();
          const turnState = upstream.headers.get('x-codex-turn-state');
          if (!fastCheck && turnState) this.#saveTurnState(account.id, turnStateScope, turnState, hasTurnId);
          const httpRateLimits = parseHttpRateLimitHeaders(upstream.headers);
          if (!fastCheck && httpRateLimits) this.accounts.observeRateLimits?.(account.id, httpRateLimits);
          const setCookies = upstream.headers.getSetCookie?.() ?? [];
          pendingRouting = { scope: routingScope, requestedTier: payload.service_tier || null, setCookies };
          // 只记 Cookie 名字，不记值；cf-ray 末尾是 Cloudflare 接入点，用来看请求是不是每次落在不同地方
          diag.routing = {
            sent: routing.names,
            received: [],
            cfRay: clip(upstream.headers.get('cf-ray'), 40),
          };
          if (!fastCheck && upstream.status === 401 && !refreshedAuth) {
            refreshedAuth = true;
            await upstream.body?.cancel();
            try {
              auth = await this.accounts.responsesAuth(account.id, { rejectedToken: auth.accessToken });
            } catch (refreshErr) {
              if (refreshErr?.code === 'responses_auth_unavailable') {
                this.accounts.markAuthInvalidated?.(account.id, refreshErr.message);
              }
              throw refreshErr;
            }
            secrets.push(auth.accessToken);
            continue;
          }
          if (!upstream.ok) {
            upstreamError = await readResponseError(upstream, { secrets });
            if (upstreamError.headers['retry-after']) {
              diag.retryAfter = clip(String(upstreamError.headers['retry-after']).trim(), 40);
            }
            if (allowPriorityAutoStandard && payload.service_tier === 'priority' && isOverloaded(upstreamError, upstream.status)) {
              this.#markPriorityDowngraded(account.id, payload.model, 'overloaded');
            }
            if (!fastCheck && !req.accountRetry?.overloadInPlace && isOverloaded(upstreamError, upstream.status) && !retriedOverload) {
              retriedOverload = true;
              if (allowPriorityAutoStandard && payload.service_tier === 'priority') {
                const { service_tier: _dropped, ...rest } = payload;
                payload = routingFieldsFirst(rest);
                diag.tier.sent = null;
                diag.priorityAutoStandard = true;
              }
              if (await waitForOverloadRetry(upstream.headers, abort.signal)) continue;
            }
          }
          break;
        }
        if (!upstream.ok) {
          const error = upstreamError;
          if (upstream.status === 401 && (refreshedAuth || error?.code === 'token_revoked')) {
            this.accounts.markAuthInvalidated?.(account.id, error.message);
          }
          const err = httpError(responseErrorStatus(error, upstream.status === 401 ? 503 : upstream.status),
            error.message,
            error.code || (upstream.status === 401 ? 'account_auth_failed' : 'upstream_error'));
          if (error.type) err.type = error.type;
          if (error.param !== undefined) err.param = error.param;
          err.details = error.details;
          if (error.headers['retry-after']) {
            err.retryAfter = error.headers['retry-after'];
            diag.retryAfter = clip(String(error.headers['retry-after']).trim(), 40);
          }
          if (req.accountRetry?.overloadInPlace && isOverloaded(error, upstream.status)) {
            err.upstreamOverloaded = true;
          }
          if (!res.headersSent) {
            for (const [name, value] of Object.entries(error.headers)) res.setHeader(name, value);
          }
          throw err;
        }
        // Codex 原生后端有时不发送 Content-Type；此时由 SSE 解析及终态校验确认协议。
        const contentType = upstream.headers.get('content-type');
        if ((contentType && !contentType.includes('text/event-stream')) || !upstream.body) {
          await upstream.body?.cancel();
          throw httpError(502, 'Codex Responses 上游未返回事件流', 'invalid_upstream_response');
        }
        tracker = new ResponsesTracker({ secrets, serverModel: clip(upstream.headers.get('openai-model'), 80) });
        diag.phase = 'waiting_output';
        // 响应头等到第一段输出再发：在这之前失败，还能换账号或改用 API 上游重试。
        if (body.stream) {
          stream = new DeferredStream(res, {
            ...responseHeaders(upstream.headers),
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            'x-accel-buffering': 'no',
          }, {
            holdMs: this.streamHoldMs,
            sseKind: 'responses',
            onCommit: () => { diag.committedMs ??= ms(); },
          });
          // DeferredStream 延迟提交响应头期间不发送空事件；提交后定期发注释，
          // 避免下游按空闲超时断开长时间没有正文的 Responses 回合。
          // 上游分片可能停在半个事件中间（tracker.buffer 非空），这时插入注释会拆坏这个事件。
          keepAlive = setInterval(() => {
            if (stream.committed && !res.destroyed && !tracker.buffer) stream.writeComment(': keep-alive\n\n');
          }, KEEP_ALIVE_MS);
          keepAlive.unref?.();
        }
        for await (const chunk of upstream.body) {
          resetIdle();
          diag.bytes += chunk.length;
          diag.firstChunkMs ??= ms();
          tracker.feed(chunk);
          const observedResponseId = tracker.response?.id || tracker.initial?.id;
          if (observedResponseId) req.log?.responseId?.(observedResponseId);
          const failure = tracker.failure;
          if (failure && !tracker.failureAfterOutput) failure.retryAfter ||= upstream.headers.get('retry-after');
          if (tracker.output && diag.firstOutputMs == null) {
            diag.firstOutputMs = ms();
            req.log?.firstToken?.();
          }
          // A bare `error` event is terminal even without response.failed. Keep
          // response.failed on the normal terminal path so usage/output metadata
          // is still assembled before the failure is surfaced to failover.
          if (!body.stream && tracker.error) throw tracker.error;
          if (body.stream) {
            if (res.destroyed) throw abortedError();
            // 客户端还没收到任何 SSE 事件数据就失败了，按普通错误抛出（即便保活头已发，外层仍可换号或切 API 中转）
            if (!stream.dataWritten && failure && !tracker.failureAfterOutput) throw failure;
            if (stream.dataWritten && failure && isUpstreamRateLimitError(failure)) {
              const out = formatDownstreamError(failure);
              stream.write(formatSseFrame('error', JSON.stringify({ type: 'error', code: out.code, message: out.message })));
              forwardedFailure = true;
              diag.phase = 'terminal';
              diag.terminalMs = ms();
              break;
            }
            if (!(tracker.output ? stream.write(chunk) : stream.hold(chunk))) {
              const waitStarted = Date.now();
              diag.drainWaits = (diag.drainWaits || 0) + 1;
              try {
                await once(res, 'drain', { signal: abort.signal });
              } finally {
                diag.drainMs = (diag.drainMs || 0) + Date.now() - waitStarted;
              }
            }
            if (stream.committed) {
              diag.committedMs ??= ms();
              if (stream.dataWritten) diag.phase = 'streaming';
            }
          }
          // `error` 是 Responses 流的终态错误。客户端收到它后会主动结束
          // 自己的读取；网关必须在这里收尾，不能继续等待一个永远不会来的
          // response.completed/EOF。
          if (tracker.failure && stream?.dataWritten) {
            forwardedFailure = Boolean(tracker.error);
            diag.phase = 'terminal';
            diag.terminalMs = ms();
            break;
          }
          // Codex 后端在终态事件后可以继续保持 HTTP 连接；无需等待 EOF。
          if (tracker.response) {
            diag.phase = 'terminal';
            diag.terminalMs = ms();
            break;
          }
        }
        tracker.finish();
        if (allowPriorityAutoStandard && payload.service_tier === 'priority' && tracker.terminalTier && tracker.terminalTier !== 'priority') {
          this.#markPriorityDowngraded(account.id, payload.model, 'terminal_downgraded');
        }
        if (!fastCheck && pendingRouting) {
          const terminalTier = tracker.terminalTier;
          const requestedTier = pendingRouting.requestedTier;
          const tierMismatch = requestedTier && terminalTier !== requestedTier;
          if (tierMismatch) this.routingCookies.clear(pendingRouting.scope);
          const targetScope = tierMismatch
            ? (terminalTier ? this.#routingScope(account, terminalTier) : null)
            : pendingRouting.scope;
          if (targetScope) diag.routing.received = this.routingCookies.store(targetScope, this.httpUrl, pendingRouting.setCookies);
        }
      }
      const response = tracker.response;
      req.log?.responseId?.(response.id);
      response.model ||= tracker.serverModel || payload.model;
      req.log?.resolvedModel(tracker.serverModel || response.model);
      if (response.usage) {
        req.log?.usage(toUsage(response.usage));
        usageLogged = true;
      }
      if (response.status === 'failed') {
        const failure = failedError(response.error, tracker.failedRetryAfter);
        // 非流式还没写出任何内容，按普通错误抛出，交给 failover.js 换账号或改用 API 上游
        if (!body.stream) {
          failure.retryAfter ||= upstream?.headers?.get('retry-after') ?? null;
          throw failure;
        }
        req.log?.fail(failure);
      } else if (response.status === 'completed' && typeof onCompleted === 'function') {
        try { onCompleted(response); } catch {}
      }
      if (fastCheck) {
        sendJson(res, 200, {
          model: tracker.serverModel || response.model,
          requested: diag.tier.sent,
          actual: clip(tracker.terminalTier, 20),
          status: response.status,
          responseId: clip(response.id, 80),
          requestId: diag.requestId,
        });
      } else if (body.stream) {
        stream.commit();
        res.end();
      } else {
        for (const [name, value] of Object.entries(tracker.safeResponseHeaders)) res.setHeader(name, value);
        if (upstream?.headers) {
          for (const [name, value] of Object.entries(responseHeaders(upstream.headers))) res.setHeader(name, value);
        }
        sendJson(res, 200, response);
      }
      diag.phase = 'finished';
      diag.end = response.status;
    } catch (err) {
      // A failed response may still report billable usage before failover.
      if (!usageLogged && tracker?.response?.usage) req.log?.usage(toUsage(tracker.response.usage));
      const observedModel = tracker?.serverModel ?? tracker?.response?.model ?? tracker?.initial?.model;
      if (observedModel) req.log?.resolvedModel(observedModel);
      const observedFailure = err?.code === 'invalid_upstream_response'
        ? null
        : tracker?.failure && stream?.dataWritten ? tracker.failure : null;
      const retryAfterVal = err?.retryAfter ?? observedFailure?.retryAfter ?? tracker?.failure?.retryAfter ?? null;
      if (retryAfterVal != null && String(retryAfterVal).trim()) {
        diag.retryAfter = clip(String(retryAfterVal).trim(), 40);
      }
      diag.end = observedFailure ? `error:${clip(observedFailure.code || observedFailure.status || observedFailure.name, 60)}`
        : res.destroyed ? 'client_closed'
        : abort.signal.aborted && !err.status ? 'idle_timeout'
          : `error:${clip(err.code || err.status || err.name, 60)}`;
      if (res.destroyed) {
        // 若客户端是在收到上游 error 后关闭，保留上游错误，避免把它误记成
        // 一个没有原因的 499 中断。
        if (observedFailure) {
          req.log?.fail(observedFailure);
          throw observedFailure;
        }
        throw abortedError();
      }
      // 还没向客户端写出任何 SSE 事件（含仅发了 15s 保活头的情况），在外层 failover/poolRouter 托管下直接抛回外层：
      // 这样长耗时后的 429 额度耗尽 / 503 过载仍能换其他 Codex 账号或改用 API 中转，而不是直接终止流。
      if (!res.headersSent || (req.accountRetry && canRetryStream(res))) {
        if (err.status) throw err;
        throw httpError(502, abort.signal.aborted ? 'Codex Responses 上游响应超时' : '连接 Codex Responses 上游失败', 'upstream_unreachable');
      }
      // 已输出的流（或无外层托管且已发响应头）不重发；日志保留真实错误，发给下游的错误对 429/额度耗尽做非 429 改写。
      const failure = err.status ? err : httpError(502, 'Codex Responses 上游连接中断', 'upstream_disconnected');
      req.log?.fail(failure);
      if (!forwardedFailure) {
        const out = formatDownstreamError(failure);
        res.end(`event: error\ndata: ${JSON.stringify({ type: 'error', code: out.code, message: out.message })}\n\n`);
      } else {
        // 上游 error 事件已经发给客户端，避免再追加一个重复的错误帧。
        res.end();
      }
    } finally {
      clearTimeout(idleTimer);
      clearInterval(keepAlive);
      stream?.close();
      res.off('close', onClose);
      abort.abort();
      if (threadKey) {
        const left = (inflightThreads.get(threadKey) || 1) - 1;
        if (left > 0) inflightThreads.set(threadKey, left);
        else inflightThreads.delete(threadKey);
      }
      if (tracker) {
        if (!fastCheck && this.itemRefCache) {
          const seenIds = new Set();
          const outItems = [];
          for (const item of [...(tracker.response?.output || []), ...tracker.items.values()]) {
            if (item && typeof item === 'object' && typeof item.id === 'string' && item.id && !seenIds.has(item.id)) {
              seenIds.add(item.id);
              outItems.push(item);
            }
          }
          if (outItems.length) this.itemRefCache.remember(itemRefScope, outItems);
        }
        diag.tier.early = clip(tracker.initial.service_tier, 20);
        diag.tier.actual = clip(tracker.terminalTier, 20);
        diag.serverModel = clip(tracker.serverModel, 80);
        req.log?.request({ serviceTier: tracker.terminalTier });
        Object.assign(diag, {
          events: tracker.events, items: tracker.itemsDone, itemKinds: [...tracker.itemKinds],
          openItem: tracker.openItem, lastEvent: tracker.lastEvent, responseId: tracker.responseId,
          output: tracker.output, failureAfterOutput: tracker.failureAfterOutput,
          failureCode: tracker.failure?.code || null,
          lastEventMs: tracker.lastEventAt ? tracker.lastEventAt - startedAt : null,
        });
        if (!diag.retryAfter && tracker.failure?.retryAfter != null && String(tracker.failure.retryAfter).trim()) {
          diag.retryAfter = clip(String(tracker.failure.retryAfter).trim(), 40);
        }
      }
      req.log?.diag?.({ upstream: diag });
    }
  }

  #payload(body, { plainCompat = false, itemRefScope = 'anon' } = {}) {
    const ignoredParams = [];
    if (body.max_output_tokens != null) {
      if (!Number.isSafeInteger(body.max_output_tokens) || body.max_output_tokens <= 0) {
        throw httpError(400, 'max_output_tokens 必须是正整数', 'invalid_parameter');
      }
      ignoredParams.push('max_output_tokens');
    }
    if (body.background) throw httpError(400, '不支持 background 模式', 'unsupported_parameter');
    if (body.previous_response_id) {
      throw httpError(400, 'Codex 账号原生工具请求不支持 previous_response_id，请在 input 中回传完整历史、推理项和工具结果', 'unsupported_parameter');
    }
    if (plainCompat) {
      for (const name of ['conversation', 'prompt']) {
        if (body[name] != null) throw httpError(400, `Codex 账号原生工具请求不支持 ${name}`, 'unsupported_parameter');
      }
      for (const name of PLAIN_COMPAT_STRIP_PARAMS) {
        if (body[name] != null) ignoredParams.push(name);
      }
      if (body.metadata && Object.keys(body.metadata).length) ignoredParams.push('metadata');
    } else {
      for (const name of UNSUPPORTED_PARAMS) {
        if (body[name] != null) throw httpError(400, `Codex 账号原生工具请求不支持 ${name}`, 'unsupported_parameter');
      }
      if (body.metadata && Object.keys(body.metadata).length) {
        throw httpError(400, 'Codex 账号原生工具请求不支持 metadata', 'unsupported_parameter');
      }
    }
    const baseInput = typeof body.input === 'string'
      ? (plainCompat ? normalizePlainResponsesInput(body.input) : [{ role: 'user', content: body.input }])
      : body.input;
    const resolved = Array.isArray(baseInput) && this.itemRefCache
      ? this.itemRefCache.resolveInput(itemRefScope, baseInput, {
        allowEncryptedReasoning: true,
        stripUnencryptedReasoning: true,
      })
      : { input: baseInput, changed: false, stats: null };
    const input = plainCompat && Array.isArray(resolved.input)
      ? normalizePlainResponsesInput(resolved.input)
      : resolved.input;
    if (!Array.isArray(input) || input.length === 0) throw httpError(400, 'input 不能为空', 'invalid_request');
    const payload = {
      ...body,
      model: body.model || this.store.data.settings.defaultModel || 'gpt-6.1-sol',
      input,
      tool_choice: body.tool_choice ?? 'auto',
      parallel_tool_calls: body.parallel_tool_calls ?? true,
      include: body.include ?? [],
      stream: true,
      store: false,
    };
    if (plainCompat) {
      if (typeof payload.instructions !== 'string' || !payload.instructions.trim()) {
        payload.instructions = DEFAULT_PLAIN_INSTRUCTIONS;
      }
      if (!Array.isArray(payload.tools)) payload.tools = [];
      for (const name of PLAIN_COMPAT_STRIP_PARAMS) delete payload[name];
    }
    delete payload.previous_response_id;
    delete payload.background;
    delete payload.metadata;
    delete payload.max_output_tokens;
    return { payload, ignoredParams, itemRefs: resolved.stats };
  }

  async #runWebSocket({
    req, res, body, payloadState, clientHeaders, account, authState, secrets, userAgent, userAgentRewritten,
    systemMessagesConverted, fastCheck, threadKey, turnStateScope, lockTurnStateOnce,
    sessionTurnState, diag, ms, abort, resetIdle, wsState, wsImpl,
    installationId = null, pinInstallationId = false, sanitizeDeviceMetadata = false,
    allowPriorityAutoStandard = false,
  }) {
    let retriedStale = false;
    let retriedFresh = false;
    let refreshedAuth = false;
    let retriedOverload = false;
    let wsStream = null;
    let wsKeepAlive = null;

    const resetStreamForRetry = () => {
      // 响应头因保活提前发出但尚未向客户端写出任何 SSE 事件时，保留当前 wsStream 并丢弃旧开场缓存供重试无缝续写；
      // 响应头尚未发出时先关闭定时器，避免重试握手期间提前提交响应头而阻断外层换号/回退。
      wsStream?.discardPending?.();
      if (wsStream && !wsStream.committed) {
        wsStream.close();
        if (wsKeepAlive) {
          clearInterval(wsKeepAlive);
          wsKeepAlive = null;
        }
        wsStream = null;
        wsState.stream = null;
      }
      wsState.tracker = null;
    };

    try {
      for (;;) {
        const activePayload = payloadState.payload;
        const poolThread = threadKey || STATELESS_WS_POOL_THREAD;
        const wsKey = !fastCheck ? `${account.id}\0${account.proxy || 'direct'}\0${poolThread}\0${activePayload.service_tier || 'auto'}` : null;
        const routingScope = this.#routingScope(account, activePayload.service_tier);
        const auth = authState.auth;
        req.log?.upstreamRequest?.({ userAgent, userAgentRewritten, systemMessagesConverted });
        diag.phase = 'connecting';
        diag.transport = 'websocket';
        diag.attempts++;
        diag.requestMs ??= ms();
        let entry = wsKey ? this.wsPool.checkout(wsKey, auth.accessToken) : null;
        const reused = Boolean(entry);
        const syntheticSessionId = (!fastCheck && !threadKey) ? (entry?.syntheticSessionId || randomUUID()) : null;
        const effectiveClientHeaders = syntheticSessionId
          ? withSyntheticSessionHeaders(clientHeaders, syntheticSessionId)
          : clientHeaders;
        const routing = fastCheck ? { names: [] } : this.routingCookies.get(routingScope, this.httpUrl);
        const headers = this.#wsHeaders(effectiveClientHeaders, auth, userAgent, activePayload, routing.header, sessionTurnState, {
          installationId,
          pinInstallationId,
          sanitizeDeviceMetadata,
        });
        diag.wire = {
          originator: headers.originator,
          version: clip(headers.version, 40),
          routingHint: clip(headers['x-codex-routing-hint'], 120),
          installationId: Boolean(headers['x-codex-installation-id']),
        };
        diag.routing = {
          sent: reused ? [...entry.routingSent] : routing.names,
          received: [],
          cfRay: reused ? (entry.cfRay ?? null) : null,
        };
        let pendingWsRouting = null;

        if (!entry) {
          try {
            entry = await openWebSocket(
              wsImpl,
              this.wsUrl,
              headers,
              abort.signal,
              fastCheck ? FAST_CHECK_TIMEOUT_MS : WS_CONNECT_TIMEOUT_MS,
              auth.accessToken,
              account.proxy || null,
              syntheticSessionId,
            );
          } catch (err) {
            const errCfRay = clip(extractHeaderValue(err?.handshakeHeaders, 'cf-ray'), 40);
            if (errCfRay) diag.routing.cfRay = errCfRay;
            if (!abort.signal.aborted && !res.destroyed && err?.upstreamStatus === 401) {
              if (!fastCheck && !refreshedAuth) {
                refreshedAuth = true;
                try {
                  authState.auth = await this.accounts.responsesAuth(account.id, { rejectedToken: auth.accessToken });
                } catch (refreshErr) {
                  if (refreshErr?.code === 'responses_auth_unavailable') {
                    this.accounts.markAuthInvalidated?.(account.id, refreshErr.message);
                  }
                  throw refreshErr;
                }
                secrets.push(authState.auth.accessToken);
                continue;
              }
              const reason = err.upstreamMessage || err.message || '账号登录凭据已失效，请重新登录';
              this.accounts.markAuthInvalidated?.(account.id, reason);
              const authErr = httpError(503, reason, 'account_auth_failed');
              authErr.upstreamStatus = 401;
              if (err.upstreamCode) authErr.upstreamCode = err.upstreamCode;
              throw authErr;
            }
            if (!abort.signal.aborted && !res.destroyed) {
              const rawRa = err?.handshakeHeaders?.['retry-after'];
              const ra = Array.isArray(rawRa) ? rawRa[0] : rawRa;
              if (ra != null && String(ra).trim()) {
                err.retryAfter = String(ra).trim();
                diag.retryAfter = clip(err.retryAfter, 40);
              }
              if (err?.upstreamStatus === 503 || err?.upstreamStatus === 429) {
                diag.status = err.upstreamStatus;
                err.status ||= err.upstreamStatus;
                err.code ||= err.upstreamCode || (err.upstreamStatus === 429 ? 'rate_limit_exceeded' : 'server_is_overloaded');
                if (err.upstreamStatus === 503 && allowPriorityAutoStandard && activePayload.service_tier === 'priority') {
                  this.#markPriorityDowngraded(account.id, activePayload.model, 'overloaded');
                }
              }
              err.wsFallbackable = true;
            }
            throw err;
          }
          const handshakeHeaders = entry.ws?.handshakeHeaders || null;
          entry.routingSent = [...routing.names];
          entry.cfRay = clip(extractHeaderValue(handshakeHeaders, 'cf-ray'), 40);
          diag.routing.cfRay = entry.cfRay;
          entry.handshakeModel = { requested: activePayload.model, reported: clip(extractHeaderValue(handshakeHeaders, 'openai-model'), 80) };
          if (!fastCheck) {
            const setCookies = extractSetCookieHeaders(handshakeHeaders);
            if (setCookies.length > 0) {
              pendingWsRouting = { scope: routingScope, requestedTier: activePayload.service_tier || null, setCookies };
            }
          }
        }
        diag.wsReused = reused;
        diag.status = 101;
        diag.headersMs = ms();

        const { requested, reported } = entry.handshakeModel;
        const wsTracker = new ResponsesTracker({ secrets, serverModel: requested === activePayload.model ? reported : null });
        wsState.tracker = wsTracker;
        wsState.forwardedFailure = false;
        diag.phase = 'waiting_output';

        if (body.stream && !wsStream) {
          wsStream = new DeferredStream(res, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            'x-accel-buffering': 'no',
          }, {
            holdMs: this.streamHoldMs,
            sseKind: 'responses',
            onCommit: () => { diag.committedMs ??= ms(); },
          });
          wsKeepAlive = setInterval(() => {
            if (wsStream.committed && !res.destroyed) wsStream.writeComment(': keep-alive\n\n');
          }, KEEP_ALIVE_MS);
          wsKeepAlive.unref?.();
        }
        wsState.stream = wsStream;

        const pump = attachWsTurn(entry, abort.signal);
        let activePing = null;
        let lastPingOrMsgAt = Date.now();
        let recycled = false;
        try {
          const frameText = JSON.stringify(wsCreateFrame(activePayload, effectiveClientHeaders, sessionTurnState, {
            installationId,
            pinInstallationId,
            sanitizeDeviceMetadata,
            originator: headers.originator,
          }));
          try {
            if (entry.ws instanceof ProxiedWebSocket) {
              entry.ws.send(frameText, (writeErr) => {
                if (!writeErr) diag.wsSendMs = ms();
              });
            } else {
              entry.ws.send(frameText);
            }
          } catch (sendErr) {
            throw Object.assign(new Error(`WebSocket 发送失败：${sendErr.message}`), { wsTransportError: true });
          }

          if (this.wsActivePingMs > 0 && typeof entry.ws.ping === 'function') {
            const tickMs = Math.max(10, Math.min(this.wsActivePingMs, 15_000));
            activePing = setInterval(() => {
              if (!entry.isOpen() || abort.signal.aborted) return;
              // 大请求体仍在向代理/上游冲刷期间不插队发 Ping；仅在发送缓冲清空后静默等待上游时保活。
              if ((entry.ws.bufferedAmount || 0) > 0) return;
              if (Date.now() - lastPingOrMsgAt < this.wsActivePingMs) return;
              lastPingOrMsgAt = Date.now();
              try { entry.ws.ping(); } catch {}
            }, tickMs);
            activePing.unref?.();
          }

          for await (const rawText of pump.messages) {
            resetIdle();
            lastPingOrMsgAt = Date.now();
            diag.bytes += Buffer.byteLength(rawText, 'utf8');
            diag.firstChunkMs ??= ms();
            const eventType = wsTracker.feedMessage(rawText);
            if (wsTracker.requestId) diag.requestId = clip(wsTracker.requestId, 80);
            if (!fastCheck && wsTracker.turnState) {
              sessionTurnState = this.#saveTurnState(account.id, turnStateScope, wsTracker.turnState, lockTurnStateOnce);
            }
            if (!fastCheck && wsTracker.pendingRateLimits.length > 0) {
              for (const snap of wsTracker.pendingRateLimits.splice(0)) {
                this.accounts.observeRateLimits?.(account.id, snap);
              }
            }
            if (wsStream && !wsStream.committed) {
              Object.assign(wsStream.headers, wsTracker.safeResponseHeaders);
            }

            const observedResponseId = wsTracker.response?.id || wsTracker.initial?.id;
            if (observedResponseId) req.log?.responseId?.(observedResponseId);
            const failure = wsTracker.failure;
            if (wsTracker.output && diag.firstOutputMs == null) {
              diag.firstOutputMs = ms();
              req.log?.firstToken?.();
            }
            if (!body.stream && wsTracker.error) {
              throw this.#classifyWsFailure(wsTracker.error, req, wsTracker, wsStream);
            }
            if (WS_INTERNAL_EVENTS.has(eventType)) {
              continue;
            }
            if (body.stream) {
              if (res.destroyed) throw abortedError();
              if (!wsStream.dataWritten && failure && !wsTracker.failureAfterOutput) {
                throw this.#classifyWsFailure(failure, req, wsTracker, wsStream);
              }
              if (wsStream.dataWritten && failure && isUpstreamRateLimitError(failure)) {
                const out = formatDownstreamError(failure);
                wsStream.write(formatSseFrame('error', JSON.stringify({ type: 'error', code: out.code, message: out.message })));
                wsState.forwardedFailure = true;
                diag.phase = 'terminal';
                diag.terminalMs = ms();
                break;
              }
              const frame = formatSseFrame(eventType, rawText);
              if (!(wsTracker.output ? wsStream.write(frame) : wsStream.hold(frame))) {
                const waitStarted = Date.now();
                diag.drainWaits = (diag.drainWaits || 0) + 1;
                try {
                  await once(res, 'drain', { signal: abort.signal });
                } finally {
                  diag.drainMs = (diag.drainMs || 0) + Date.now() - waitStarted;
                }
              }
              if (wsStream.committed) {
                diag.committedMs ??= ms();
                if (wsStream.dataWritten) diag.phase = 'streaming';
              }
            }
            if (wsTracker.failure && wsStream?.dataWritten) {
              wsState.forwardedFailure = Boolean(wsTracker.error);
              diag.phase = 'terminal';
              diag.terminalMs = ms();
              break;
            }
            if (wsTracker.response) {
              diag.phase = 'terminal';
              diag.terminalMs = ms();
              break;
            }
          }

          if (!wsTracker.response && !wsState.forwardedFailure) {
            if (abort.signal.aborted) {
              throw res.destroyed ? abortedError() : new Error('Codex Responses 上游响应超时');
            }
            const closeErr = pump.error || new Error('Codex Responses WebSocket 连接在完成前关闭');
            diag.closeReason = clip(closeErr.message, 200);
            if (closeErr.wsCloseCode != null) diag.wsCloseCode = closeErr.wsCloseCode;
            if (!wsStream?.dataWritten && !wsTracker.output) {
              throw Object.assign(closeErr, { wsTransportError: true });
            }
            throw httpError(502, 'Codex Responses 上游连接中断', 'upstream_disconnected');
          }

          wsTracker.finish();
          delete diag.closeReason;
          delete diag.wsCloseCode;
          const tierMismatch = Boolean(activePayload.service_tier && wsTracker.terminalTier !== activePayload.service_tier);
          if (!fastCheck && tierMismatch) this.routingCookies.clear(routingScope);
          if (!fastCheck && pendingWsRouting) {
            const terminalTier = wsTracker.terminalTier;
            const targetScope = tierMismatch
              ? (terminalTier ? this.#routingScope(account, terminalTier) : null)
              : pendingWsRouting.scope;
            if (targetScope) {
              diag.routing.received = this.routingCookies.store(targetScope, this.httpUrl, pendingWsRouting.setCookies);
            }
          }
          let checkinKey = wsKey;
          if (allowPriorityAutoStandard && activePayload.service_tier === 'priority' && tierMismatch && wsTracker.terminalTier) {
            // 上游将 priority 降级回标准档（例如 Plus 账号）：记住该 (账号, 模型) 4 小时内改走标准档，
            // 并把已建在标准池的健康 WebSocket 直接放入标准档连接池供下一回合立即复用。
            this.#markPriorityDowngraded(account.id, activePayload.model, 'terminal_downgraded');
            checkinKey = `${account.id}\0${account.proxy || 'direct'}\0${poolThread}\0auto`;
          }
          const canRecycle = Boolean(checkinKey) && !fastCheck && !abort.signal.aborted
            && (!tierMismatch || checkinKey !== wsKey)
            && wsTracker.response?.status === 'completed' && !wsTracker.error && entry.isOpen();
          if (canRecycle) {
            pump.detach();
            this.wsPool.checkin(checkinKey, entry);
            recycled = true;
          }
          return;
        } catch (err) {
          pump.detach();
          if (activePing) {
            clearInterval(activePing);
            activePing = null;
          }
          // 下游已主动中断且本回合已拿到 response_id、尚未结束时，向 WebSocket 发生命周期中断指令，避免上游继续空跑消耗额度
          if (abort.signal.aborted && !recycled && wsTracker.responseId && !wsTracker.response && entry.isOpen()) {
            try {
              entry.ws.send(JSON.stringify({
                type: 'response.interrupt',
                response_id: wsTracker.responseId,
                mode: 'discard_partial_items',
              }));
            } catch {}
          }
          if (!recycled) entry.close();

          const beforeClientData = !wsStream?.dataWritten && !wsTracker.output && !abort.signal.aborted && !res.destroyed;
          const beforeHeaders = !wsStream?.committed && beforeClientData;
          if (beforeClientData && !fastCheck && err?.upstreamStatus === 401 && !refreshedAuth) {
            refreshedAuth = true;
            resetStreamForRetry();
            try {
              authState.auth = await this.accounts.responsesAuth(account.id, { rejectedToken: auth.accessToken });
            } catch (refreshErr) {
              if (refreshErr?.code === 'responses_auth_unavailable') {
                this.accounts.markAuthInvalidated?.(account.id, refreshErr.message);
              }
              throw refreshErr;
            }
            secrets.push(authState.auth.accessToken);
            continue;
          }
          if (err?.upstreamStatus === 401 && (refreshedAuth || err?.code === 'token_revoked')) {
            this.accounts.markAuthInvalidated?.(account.id, err.message);
          }
          if (err?.retryAfter != null && String(err.retryAfter).trim()) {
            diag.retryAfter = clip(String(err.retryAfter).trim(), 40);
          }
          if (allowPriorityAutoStandard && activePayload.service_tier === 'priority' && isOverloaded(err, err.status)) {
            this.#markPriorityDowngraded(account.id, activePayload.model, 'overloaded');
          }
          // 未向客户端写出任何 SSE 事件且开启了外层换号时，把 503 交给 failover.js / PoolRouter 统一处理（含保活头已发的情况）；
          // 无外层换号或已无法外层重试时，若尚未写出任何 SSE 事件，则在本连接内短暂等待后重试一次。
          const allowInlineOverload = !req.accountRetry?.overloadInPlace || !canRetryStream(res);
          if (beforeClientData && !fastCheck && allowInlineOverload && isOverloaded(err, err.status) && !retriedOverload) {
            retriedOverload = true;
            if (allowPriorityAutoStandard && activePayload.service_tier === 'priority') {
              const { service_tier: _dropped, ...rest } = activePayload;
              payloadState.payload = routingFieldsFirst(rest);
              diag.tier.sent = null;
              diag.priorityAutoStandard = true;
            }
            const waited = await waitForOverloadRetry({
              get: (name) => (String(name).toLowerCase() === 'retry-after' ? err.retryAfter ?? null : null),
            }, abort.signal);
            if (waited) {
              resetStreamForRetry();
              continue;
            }
          }
          const recoverableWsCode = WS_RECOVERABLE_ERROR_CODES.has(err?.code);
          const canRetryStale = reused && !retriedStale && beforeClientData
            && (err?.wsTransportError || recoverableWsCode)
            && (wsTracker.events === 0 || recoverableWsCode);
          if (canRetryStale) {
            resetStreamForRetry();
            retriedStale = true;
            continue;
          }
          const canRetryFresh = !reused && !retriedFresh && !fastCheck && beforeClientData
            && err?.wsTransportError && wsTracker.events === 0
            && err?.code !== 'proxy_error' && err?.upstreamStatus == null;
          if (canRetryFresh) {
            resetStreamForRetry();
            retriedFresh = true;
            continue;
          }
          if ((err?.wsTransportError || recoverableWsCode) && beforeHeaders) {
            err.wsFallbackable = true;
          }
          if (err?.wsTransportError && res.headersSent && !err.status) {
            throw httpError(502, 'Codex Responses 上游连接中断', 'upstream_disconnected');
          }
          throw err;
        } finally {
          if (activePing) clearInterval(activePing);
          if (!recycled) {
            pump.detach();
            entry.close();
          }
        }
      }
    } finally {
      if (wsKeepAlive) clearInterval(wsKeepAlive);
    }
  }

  #classifyWsFailure(failure, req, wsTracker, wsStream) {
    if (WS_RECOVERABLE_ERROR_CODES.has(failure?.code) && !wsStream?.committed && !wsTracker.output) {
      failure.wsFallbackable = true;
      return failure;
    }
    if (req.accountRetry?.overloadInPlace && isOverloaded(failure, failure.status)) {
      failure.upstreamOverloaded = true;
    }
    return failure;
  }

  #headers(clientHeaders, auth, userAgent, payload, cookie, sessionTurnState = null, {
    installationId = null, pinInstallationId = false, sanitizeDeviceMetadata = false,
  } = {}) {
    const { originator, version } = codexIdentityForUserAgent(userAgent, {
      originator: clientHeaders.originator,
      version: clientHeaders.version,
      preserveClientIdentity: !sanitizeDeviceMetadata,
    });
    const headers = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      authorization: `Bearer ${auth.accessToken}`,
      'chatgpt-account-id': auth.accountId,
      originator,
      'user-agent': userAgent,
    };
    if (cookie) headers.cookie = cookie;
    if (version) headers.version = version;
    if (sessionTurnState) headers['x-codex-turn-state'] = sessionTurnState;
    // 官方客户端直连 Codex 后端时每个请求都带路由提示（codex-rs/core/src/client.rs build_routing_hint_header），
    // 后端据此按模型和速度档位分流。客户端连网关时不会发这个头，由网关按实际发给上游的模型和档位补上。
    const routingHint = payload.service_tier ? `model=${payload.model};tier=${payload.service_tier}` : `model=${payload.model}`;
    if (/^[\x21-\x7e]+$/.test(routingHint)) headers['x-codex-routing-hint'] = routingHint;
    for (const name of REQUEST_HEADERS) {
      if (typeof clientHeaders[name] === 'string') headers[name] = clientHeaders[name];
    }
    // 对齐 codex-rs/core/src/client.rs build_responses_headers / with_default_stream_exclusions（#62863 / #63219 / 0.178.0）：补齐官方默认裁剪头
    if (!headers['x-codex-exclude']) {
      headers['x-codex-exclude'] = DEFAULT_CODEX_EXCLUDE;
    }
    if (!headers['x-codex-exclude-stream-fields']) {
      headers['x-codex-exclude-stream-fields'] = DEFAULT_CODEX_EXCLUDE_STREAM_FIELDS;
    }
    // 对齐 codex-rs/core/src/client.rs add_responses_installation_id（#65183）：
    // 统一伪装或非 Codex 客户端请求时，一律绑定到该账号自己的持久化 installation_id，
    // 并清洗透传的 x-codex-turn-metadata（锁定 installation_id、剥离本机路径/跨系统沙箱/桌面端专属 trigger、ASCII 安全转义）。
    if (installationId && (pinInstallationId || !headers['x-codex-installation-id'])) {
      headers['x-codex-installation-id'] = installationId;
    }
    if (headers['x-codex-turn-metadata']) {
      headers['x-codex-turn-metadata'] = sanitizeTurnMetadata(headers['x-codex-turn-metadata'], {
        installationId,
        pinInstallationId,
        sanitizeDeviceMetadata,
        originator,
      });
    }
    // 对齐 codex-rs/codex-api/src/endpoint/responses.rs：有 thread-id 但未显式带 x-client-request-id 时默认复用 thread-id
    if (headers['thread-id'] && !headers['x-client-request-id']) {
      headers['x-client-request-id'] = headers['thread-id'];
    }
    return headers;
  }

  #wsHeaders(clientHeaders, auth, userAgent, payload, cookie, sessionTurnState = null, opts = {}) {
    const headers = this.#headers(clientHeaders, auth, userAgent, payload, cookie, sessionTurnState, opts);
    delete headers['content-type'];
    delete headers.accept;
    headers['openai-beta'] = wsBetaHeader(headers['openai-beta']);
    return headers;
  }

  // 给 Fast 对照测速用：和平时转发完全一样的请求头，不带路由 Cookie（测速用的是全新会话）。
  upstreamHeaders(clientHeaders, auth, payload, { accountId = null, installationId = null } = {}) {
    const resolvedInstallId = installationId || (accountId ? this.accounts.installationId?.(accountId) : null) || null;
    return this.#headers(clientHeaders, auth, codexCliUserAgent(this.codex.version), payload, null, null, {
      installationId: resolvedInstallId,
      pinInstallationId: Boolean(resolvedInstallId),
      sanitizeDeviceMetadata: true,
    });
  }

  #routingScope(account, serviceTier) {
    const id = typeof account === 'string' ? account : account?.id;
    const proxyKey = typeof account === 'object' && account?.proxy ? account.proxy : 'direct';
    return `${id}\0${proxyKey}\0${serviceTier || 'auto'}`;
  }

  #priorityDowngradeKey(accountId, model) {
    if (!accountId || !model) return null;
    return `${accountId}\0${String(model).trim().toLowerCase()}`;
  }

  #isPriorityDowngraded(accountId, model, now = Date.now()) {
    const key = this.#priorityDowngradeKey(accountId, model);
    if (!key) return false;
    const entry = this.priorityDowngrades.get(key);
    if (!entry) return false;
    if (now - entry.at > PRIORITY_DOWNGRADE_TTL_MS) {
      this.priorityDowngrades.delete(key);
      return false;
    }
    return true;
  }

  #markPriorityDowngraded(accountId, model, reason = 'downgraded', now = Date.now()) {
    const key = this.#priorityDowngradeKey(accountId, model);
    if (!key) return;
    this.priorityDowngrades.delete(key);
    this.priorityDowngrades.set(key, { at: now, reason });
    while (this.priorityDowngrades.size > PRIORITY_DOWNGRADE_MAX) {
      this.priorityDowngrades.delete(this.priorityDowngrades.keys().next().value);
    }
  }

  #getTurnState(accountId, threadKey) {
    if (!threadKey) return null;
    const key = `${accountId}\0${threadKey}`;
    const entry = this.turnStates.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > TURN_STATE_TTL_MS) {
      this.turnStates.delete(key);
      return null;
    }
    return entry.value;
  }

  #saveTurnState(accountId, scopeKey, value, lockOnce = false) {
    if (!scopeKey || typeof value !== 'string' || !value) return value || null;
    const key = `${accountId}\0${scopeKey}`;
    const existing = this.turnStates.get(key);
    if (lockOnce && existing && Date.now() - existing.at <= TURN_STATE_TTL_MS) {
      return existing.value;
    }
    this.turnStates.delete(key);
    this.turnStates.set(key, { value, at: Date.now() });
    while (this.turnStates.size > TURN_STATE_MAX) {
      this.turnStates.delete(this.turnStates.keys().next().value);
    }
    return value;
  }
}

// 把普通 /v1/responses 的宽松输入整理成 ChatGPT Codex 后端严格要求的 message/content 结构：
// - 字符串 input 或简写 message 转为标准 { type: 'message', role, content: [{ type: 'input_text'|'output_text', text }] }；
// - 丢弃不含 encrypted_content 的 reasoning 历史项，避免 store=false 时上游报 404 Item not found。
function normalizePlainResponsesInput(rawInput) {
  if (typeof rawInput === 'string') {
    if (!rawInput.length) return [];
    return [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: rawInput }] }];
  }
  if (!Array.isArray(rawInput)) return rawInput;
  const out = [];
  for (const item of rawInput) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'reasoning' && !item.encrypted_content) continue;
    if (HOSTED_HISTORY_ITEMS.has(item.type)) continue;
    if (item.type === 'input_text' || item.type === 'input_image') {
      out.push({ type: 'message', role: 'user', content: [item] });
      continue;
    }
    if (item.type === 'message' || (item.type == null && typeof item.role === 'string')) {
      const role = item.role === 'system' ? 'developer' : item.role;
      const textType = role === 'assistant' ? 'output_text' : 'input_text';
      let content = item.content;
      if (typeof content === 'string') {
        content = [{ type: textType, text: content }];
      } else if (Array.isArray(content)) {
        content = content.map((part) => {
          if (part?.type === 'text') return { type: textType, text: part.text ?? '' };
          if (part?.type === 'image_url' && part.image_url?.url) {
            return { type: 'input_image', image_url: part.image_url.url };
          }
          return part;
        });
      }
      out.push({ ...item, type: 'message', role, content });
      continue;
    }
    out.push(item);
  }
  return out;
}

// 官方客户端把 model、stream、service_tier 放在请求体最前面（codex-rs/codex-api/src/common.rs ResponsesApiRequest）：
// 上游网关会在读完可能有几 MB 的 input 之前，先看这几个路由字段。网关按设置强制 Fast 时 service_tier 是后加的，
// 第三方客户端的字段顺序也不固定，所以统一挪到最前。
function routingFieldsFirst(payload) {
  const { model, stream, service_tier: serviceTier, ...rest } = payload;
  return { model, stream, ...(serviceTier === undefined ? {} : { service_tier: serviceTier }), ...rest };
}

// 对齐官方 codex-rs/utils/string/src/lib.rs to_ascii_json_string：
// 将 JSON 中所有非可打印 ASCII 字符（含中文路径、Emoji 等）转义为 \uXXXX，避免 HTTP 请求头触发 ERR_INVALID_CHAR。
export function toAsciiJsonString(value) {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (ch) => (
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  ));
}

function toAsciiHeaderValue(value) {
  if (typeof value !== 'string' || /^[\x20-\x7e]*$/.test(value)) return value;
  return value.replace(/[^\x20-\x7e]/g, (ch) => {
    const code = ch.charCodeAt(0);
    return code >= 0x80 ? `\\u${code.toString(16).padStart(4, '0')}` : ' ';
  });
}

// 清洗并重序列化 x-codex-turn-metadata：
// 1. pinInstallationId 时将 installation_id 锁定为当前账号持久化 UUID；
// 2. sanitizeDeviceMetadata（统一伪装或非 Codex 客户端）时剥离会暴露下游多设备/跨平台指纹的字段：
//    - workspaces（下游电脑绝对路径如 C:\Users\...、Git 仓库 URL、commit hash）
//    - sandbox（windows_restricted_token / macos_seatbelt 等跨系统沙箱标签）
//    - 与 codex_cli_rs 冲突的桌面端 / exec 专属 turn_trigger
// 3. 输出始终采用 ASCII 安全 JSON，防止非 ASCII 字符导致 Node HTTP 请求头异常。
export function sanitizeTurnMetadata(raw, {
  installationId = null,
  pinInstallationId = false,
  sanitizeDeviceMetadata = false,
  originator = 'codex_cli_rs',
} = {}) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return toAsciiHeaderValue(raw);
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return toAsciiHeaderValue(raw);
    let changed = false;
    const next = { ...parsed };
    if (installationId && pinInstallationId && 'installation_id' in next && next.installation_id !== installationId) {
      next.installation_id = installationId;
      changed = true;
    }
    if (sanitizeDeviceMetadata) {
      if ('workspaces' in next) {
        delete next.workspaces;
        changed = true;
      }
      if ('sandbox' in next) {
        delete next.sandbox;
        changed = true;
      }
      if (originator === 'codex_cli_rs' && typeof next.turn_trigger === 'string' && NON_CLI_TURN_TRIGGERS.has(next.turn_trigger)) {
        delete next.turn_trigger;
        changed = true;
      }
    }
    if (!changed && /^[\x20-\x7e]*$/.test(raw)) return raw;
    return toAsciiJsonString(next);
  } catch {
    return toAsciiHeaderValue(raw);
  }
}

function httpPayloadForWire(payload, {
  installationId = null, pinInstallationId = false, sanitizeDeviceMetadata = false, originator = 'codex_cli_rs',
} = {}) {
  const rawMeta = payload.client_metadata;
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return payload;
  const meta = { ...rawMeta };
  // 对齐 openai/codex 0.178.0 (#68053)：若请求体自带 client_metadata，确保 originator 与 HTTP 头一致。
  if (originator) meta.originator = originator;
  if (installationId && pinInstallationId) {
    if ('x-codex-installation-id' in meta) meta['x-codex-installation-id'] = installationId;
    if ('installation_id' in meta) meta.installation_id = installationId;
  }
  if (typeof meta['x-codex-turn-metadata'] === 'string') {
    meta['x-codex-turn-metadata'] = sanitizeTurnMetadata(meta['x-codex-turn-metadata'], {
      installationId,
      pinInstallationId,
      sanitizeDeviceMetadata,
      originator,
    });
  }
  return { ...payload, client_metadata: meta };
}

// 官方 WebSocket v2 帧格式（codex-rs/codex-api/src/common.rs ResponseCreateWsRequest + core/src/client.rs）：
// 1. type 置顶，紧跟 model、stream、service_tier；
// 2. 复用连接时不再重发每回合 HTTP 头，官方客户端把 Responses Lite、x-codex-turn-state、W3C Trace、
//    请求起始时间戳以及会话标识一并投影到 client_metadata。
function wsCreateFrame(payload, clientHeaders = {}, activeTurnState = null, {
  installationId = null, pinInstallationId = false, sanitizeDeviceMetadata = false, originator = 'codex_cli_rs',
} = {}) {
  const { model, stream, service_tier: serviceTier, client_metadata: rawMeta, ...rest } = payload;
  const meta = {};
  if (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
    for (const [k, v] of Object.entries(rawMeta)) {
      if (typeof v === 'string') meta[k] = v;
      else if (typeof v === 'number' || typeof v === 'boolean') meta[k] = String(v);
    }
  }
  // 对齐 openai/codex 0.178.0 (#68053)：client_metadata.originator 始终与握手 originator 头一致，
  // 防止伪装为 codex_cli_rs 时下游请求体里残留 Codex Desktop / codex_vscode / zed 等异构 originator。
  if (originator) meta.originator = originator;
  const fill = (key, value) => {
    if (meta[key] == null && typeof value === 'string' && value) meta[key] = value;
  };
  if (installationId && pinInstallationId) {
    meta['x-codex-installation-id'] = installationId;
    if (meta.installation_id != null) meta.installation_id = installationId;
  } else {
    fill('x-codex-installation-id', clientHeaders['x-codex-installation-id'] || installationId);
  }
  fill('session_id', clientHeaders['session-id'] || clientHeaders.session_id);
  fill('thread_id', clientHeaders['thread-id']);
  fill('x-codex-window-id', clientHeaders['x-codex-window-id']);
  fill('x-openai-subagent', clientHeaders['x-openai-subagent']);
  fill('x-codex-parent-thread-id', clientHeaders['x-codex-parent-thread-id']);
  fill('x-codex-turn-metadata', clientHeaders['x-codex-turn-metadata']);
  if (typeof meta['x-codex-turn-metadata'] === 'string') {
    meta['x-codex-turn-metadata'] = sanitizeTurnMetadata(meta['x-codex-turn-metadata'], {
      installationId,
      pinInstallationId,
      sanitizeDeviceMetadata,
      originator,
    });
  }
  if (String(clientHeaders['x-openai-internal-codex-responses-lite'] || '').trim().toLowerCase() === 'true') {
    meta.ws_request_header_x_openai_internal_codex_responses_lite = 'true';
  }
  const turnState = (typeof clientHeaders['x-codex-turn-state'] === 'string' && clientHeaders['x-codex-turn-state'])
    || activeTurnState;
  if (turnState) meta['x-codex-turn-state'] = turnState;
  if (typeof clientHeaders.traceparent === 'string' && clientHeaders.traceparent) {
    meta.ws_request_header_traceparent = clientHeaders.traceparent;
  }
  if (typeof clientHeaders.tracestate === 'string' && clientHeaders.tracestate) {
    meta.ws_request_header_tracestate = clientHeaders.tracestate;
  }
  meta['x-codex-ws-stream-request-start-ms'] ??= String(Date.now());
  return {
    type: 'response.create',
    model,
    stream,
    ...(serviceTier === undefined ? {} : { service_tier: serviceTier }),
    ...rest,
    client_metadata: meta,
  };
}

function withSyntheticSessionHeaders(clientHeaders = {}, syntheticSessionId) {
  if (!syntheticSessionId) return clientHeaders;
  const hasSession = Boolean(clientHeaders['session-id'] || clientHeaders.session_id || clientHeaders.conversation_id);
  const hasThread = Boolean(clientHeaders['thread-id']);
  const hasReqId = Boolean(clientHeaders['x-client-request-id']);
  if (hasSession && hasThread && hasReqId) return clientHeaders;
  return {
    ...clientHeaders,
    ...(hasSession ? {} : { 'session-id': syntheticSessionId }),
    ...(hasThread ? {} : { 'thread-id': syntheticSessionId }),
    ...(hasReqId ? {} : { 'x-client-request-id': syntheticSessionId }),
  };
}

// WebSocket v2 握手必须携带与本网关帧协议一致的 responses_websockets=2026-02-06：
// 1. 下游 HTTP 客户端常发 `openai-beta: responses=experimental`（HTTP 专用），若拼接进 WS 握手头，
//    ChatGPT 后端会在返回 codex.response.metadata 后立即以 RFC 6455 1011 关闭连接；
// 2. 下游若带旧版 `responses_websockets=2026-02-04`，上游会以 HTTP 426 拒绝握手。
export function wsBetaHeader(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return WEBSOCKET_BETA;
  const extras = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part && !/^responses(?:_websockets)?=/i.test(part));
  return [...extras, WEBSOCKET_BETA].join(', ');
}

function extractHeaderValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(raw)) return typeof raw[0] === 'string' ? raw[0] : null;
  return typeof raw === 'string' ? raw : null;
}

function extractSetCookieHeaders(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const raw = headers['set-cookie'];
  if (Array.isArray(raw)) return raw.filter((line) => typeof line === 'string' && line.length > 0);
  return typeof raw === 'string' && raw.length > 0 ? [raw] : [];
}

function formatSseFrame(eventType, rawJson) {
  return eventType ? `event: ${eventType}\ndata: ${rawJson}\n\n` : `data: ${rawJson}\n\n`;
}

// 按 (账号, 线程/无状态桶, 速度档位) 复用空闲的 WebSocket v2 连接，对应官方客户端的 ModelClientSession。
// 同一条连接同时只服务一个回合；并发请求另开独立连接，每个桶支持多槽位（LIFO 优先取最近活跃热连接）互不串帧。
export class WsSessionEntry {
  constructor(ws, accessToken, { syntheticSessionId = null, routingSent = null, cfRay = null } = {}) {
    this.ws = ws;
    this.accessToken = accessToken;
    this.syntheticSessionId = syntheticSessionId;
    this.routingSent = Array.isArray(routingSent) ? [...routingSent] : [];
    this.cfRay = cfRay;
    this.handshakeModel = {};
    this.open = true;
    this.idleTimer = null;
    this.pingTimer = null;
    this.onIdleClose = null;
  }

  isOpen() {
    if (!this.open) return false;
    return this.ws.readyState == null || this.ws.readyState === 1;
  }

  close() {
    this.clearIdle();
    this.open = false;
    try { this.ws.close(); } catch {}
  }

  clearIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.onIdleClose) {
      this.ws.removeEventListener('close', this.onIdleClose);
      this.ws.removeEventListener('error', this.onIdleClose);
      this.onIdleClose = null;
    }
  }
}

export class WsSessionPool {
  #idle = new Map();
  #totalIdle = 0;
  #idleTtlMs;
  #pingIntervalMs;
  #maxPerKey;

  constructor({ idleTtlMs = WS_IDLE_TTL_MS, pingIntervalMs = WS_IDLE_PING_MS, maxPerKey = WS_MAX_IDLE_PER_KEY } = {}) {
    this.#idleTtlMs = idleTtlMs;
    this.#pingIntervalMs = pingIntervalMs;
    this.#maxPerKey = Math.max(1, maxPerKey);
  }

  checkout(key, accessToken) {
    if (!key) return null;
    const bucket = this.#idle.get(key);
    if (!bucket?.length) return null;
    while (bucket.length > 0) {
      const entry = bucket.pop();
      this.#totalIdle = Math.max(0, this.#totalIdle - 1);
      entry.clearIdle();
      if (!bucket.length) this.#idle.delete(key);
      if (entry.isOpen() && entry.accessToken === accessToken) {
        return entry;
      }
      entry.close();
    }
    this.#idle.delete(key);
    return null;
  }

  checkin(key, entry) {
    if (!key || !entry?.isOpen()) {
      entry?.close();
      return;
    }
    let bucket = this.#idle.get(key);
    if (bucket?.includes(entry)) return;
    while (bucket && bucket.length >= this.#maxPerKey) {
      const oldestInBucket = bucket.shift();
      this.#totalIdle = Math.max(0, this.#totalIdle - 1);
      if (!bucket.length) {
        this.#idle.delete(key);
        bucket = null;
      }
      oldestInBucket?.close();
    }
    while (this.#totalIdle >= WS_POOL_MAX && this.#idle.size > 0) {
      const oldestKey = this.#idle.keys().next().value;
      const oldestBucket = this.#idle.get(oldestKey);
      const oldest = oldestBucket?.shift();
      this.#totalIdle = Math.max(0, this.#totalIdle - 1);
      if (!oldestBucket?.length) this.#idle.delete(oldestKey);
      oldest?.close();
    }
    const evict = () => {
      const cur = this.#idle.get(key);
      if (cur) {
        const idx = cur.indexOf(entry);
        if (idx !== -1) {
          cur.splice(idx, 1);
          this.#totalIdle = Math.max(0, this.#totalIdle - 1);
          if (!cur.length) this.#idle.delete(key);
        }
      }
      entry.close();
    };
    entry.onIdleClose = evict;
    entry.ws.addEventListener('close', evict, { once: true });
    entry.ws.addEventListener('error', evict, { once: true });
    entry.idleTimer = setTimeout(evict, this.#idleTtlMs);
    entry.idleTimer.unref?.();
    if (this.#pingIntervalMs > 0 && typeof entry.ws.ping === 'function') {
      entry.pingTimer = setInterval(() => {
        if (!entry.isOpen()) {
          evict();
          return;
        }
        try {
          if (entry.ws.ping() === false) evict();
        } catch {
          evict();
        }
      }, this.#pingIntervalMs);
      entry.pingTimer.unref?.();
    }
    bucket = this.#idle.get(key);
    if (!bucket) {
      bucket = [];
      this.#idle.set(key, bucket);
    }
    bucket.push(entry);
    this.#totalIdle++;
  }

  closeByPrefix(prefix) {
    for (const [key, bucket] of [...this.#idle.entries()]) {
      if (key.startsWith(prefix)) {
        this.#idle.delete(key);
        this.#totalIdle = Math.max(0, this.#totalIdle - bucket.length);
        for (const entry of bucket) entry.close();
      }
    }
  }

  closeAll() {
    for (const bucket of this.#idle.values()) {
      for (const entry of bucket) entry.close();
    }
    this.#idle.clear();
    this.#totalIdle = 0;
  }
}

function openWebSocket(WebSocketImpl, url, headers, signal, timeoutMs, accessToken, proxyUrl = null, syntheticSessionId = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('已取消'));
    let ws;
    try {
      const useExtendedOpts = Boolean(proxyUrl) || WebSocketImpl === ProxiedWebSocket;
      ws = new WebSocketImpl(
        url,
        useExtendedOpts
          ? { headers, ...(proxyUrl ? { proxyUrl } : {}), connectTimeoutMs: timeoutMs, signal }
          : { headers },
      );
    } catch (err) {
      return reject(new Error(`创建 WebSocket 失败：${err.message}`));
    }
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('error', onError);
      ws.removeEventListener('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { ws.close(); } catch {}
      reject(err);
    };
    const onOpen = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(new WsSessionEntry(ws, accessToken, { syntheticSessionId }));
    };
    const onError = (event) => {
      const rawErr = event?.error;
      const message = rawErr?.message || event?.message || '上游拒绝了 WebSocket 握手';
      const wrapped = new Error(rawErr?.code === 'proxy_error' ? message : `WebSocket 握手失败：${message}`);
      if (rawErr?.code) wrapped.code = rawErr.code;
      if (rawErr?.status) wrapped.status = rawErr.status;
      if (rawErr?.upstreamStatus) wrapped.upstreamStatus = rawErr.upstreamStatus;
      if (rawErr?.upstreamCode) wrapped.upstreamCode = rawErr.upstreamCode;
      if (rawErr?.upstreamMessage) wrapped.upstreamMessage = rawErr.upstreamMessage;
      if (rawErr?.handshakeHeaders) wrapped.handshakeHeaders = rawErr.handshakeHeaders;
      fail(wrapped);
    };
    const onClose = (event) => {
      fail(new Error(`WebSocket 握手关闭（${event?.code ?? ''}${event?.reason ? ` ${event.reason}` : ''}）`));
    };
    const onAbort = () => fail(signal.reason || new Error('已取消'));
    const timer = setTimeout(() => fail(new Error('WebSocket 握手超时')), timeoutMs);
    timer.unref?.();
    ws.addEventListener('open', onOpen);
    ws.addEventListener('error', onError);
    ws.addEventListener('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function attachWsTurn(entry, signal) {
  const queue = [];
  let notify = null;
  let done = false;
  let error = null;
  let detached = false;

  const wake = () => {
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
  };
  const onMessage = (event) => {
    if (detached || done) return;
    const text = typeof event.data === 'string' ? event.data
      : event.data instanceof ArrayBuffer ? Buffer.from(event.data).toString('utf8')
      : ArrayBuffer.isView(event.data) ? Buffer.from(event.data.buffer, event.data.byteOffset, event.data.byteLength).toString('utf8')
      : null;
    if (text == null) return;
    queue.push(text);
    wake();
  };
  const onError = (event) => {
    if (detached || done) return;
    entry.open = false;
    const rawErr = event?.error;
    if (rawErr?.code === 'proxy_error') {
      error ||= rawErr;
    } else {
      const errCode = rawErr?.code ? ` (${rawErr.code})` : '';
      error ||= Object.assign(
        new Error(`WebSocket 错误：${rawErr?.message || event?.message || '连接中断'}${errCode}`),
        rawErr?.code ? { wsSocketError: rawErr.code } : {},
      );
    }
    done = true;
    wake();
  };
  const onClose = (event) => {
    if (detached || done) return;
    entry.open = false;
    const closeCode = Number.isInteger(event?.code) ? event.code : null;
    const reason = event?.reason ? ` ${event.reason}` : '';
    error ||= Object.assign(
      new Error(`WebSocket 连接关闭（${closeCode ?? ''}${reason}）`),
      closeCode != null ? { wsCloseCode: closeCode } : {},
    );
    done = true;
    wake();
  };
  const onAbort = () => {
    if (detached || done) return;
    done = true;
    wake();
  };
  entry.ws.addEventListener('message', onMessage);
  entry.ws.addEventListener('error', onError);
  entry.ws.addEventListener('close', onClose);
  signal?.addEventListener('abort', onAbort, { once: true });

  const detach = () => {
    if (detached) return;
    detached = true;
    done = true;
    entry.ws.removeEventListener('message', onMessage);
    entry.ws.removeEventListener('error', onError);
    entry.ws.removeEventListener('close', onClose);
    signal?.removeEventListener('abort', onAbort);
    wake();
  };

  async function* messages() {
    for (;;) {
      while (queue.length > 0) yield queue.shift();
      if (done) return;
      await new Promise((resolve) => { notify = resolve; });
    }
  }

  return {
    messages: messages(),
    detach,
    get error() { return error; },
  };
}

// 旁路解析只用于用量和非流式汇总，流式原始字节直接写回客户端。
class ResponsesTracker {
  constructor({ secrets = [], serverModel = null } = {}) {
    this.secrets = secrets.filter((s) => typeof s === 'string' && s.length > 0);
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.response = null;
    this.terminalTier = null;
    this.error = null;
    this.failedRetryAfter = null;
    // 收到过有语义内容的事件，即客户端会看到的输出
    this.output = false;
    this.failureAfterOutput = false;
    this.initial = {};
    this.items = new Map();
    // WebSocket 事件内嵌的响应头、额度和元数据（对齐 codex-rs/codex-api/src/sse/responses.rs & responses_websocket.rs）
    this.safeResponseHeaders = {};
    this.turnState = null;
    this.serverModel = serverModel;
    this.requestId = null;
    this.pendingRateLimits = [];
    // 诊断用：事件数、最后一个事件、已完成 / 正在输出的条目类型
    this.events = 0;
    this.lastEvent = null;
    this.lastEventAt = null;
    this.itemKinds = [];
    this.openItem = null;
    this.responseId = null;
  }

  get itemsDone() {
    return this.items.size;
  }

  // 目前为止收到的失败：error 事件或 response.failed
  get failure() {
    if (this.error) return this.error;
    return this.response?.status === 'failed' ? failedError(this.response.error, this.failedRetryAfter) : null;
  }

  feed(chunk) {
    this.buffer += this.decoder.write(chunk);
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(this.buffer))) {
      const event = this.buffer.slice(0, boundary.index);
      this.buffer = this.buffer.slice(boundary.index + boundary[0].length);
      this.#event(event);
    }
    if (Buffer.byteLength(this.buffer) > MAX_EVENT_BYTES) {
      throw httpError(502, 'Codex Responses 事件过大', 'invalid_upstream_response');
    }
  }

  feedMessage(rawJson) {
    if (Buffer.byteLength(rawJson, 'utf8') > MAX_EVENT_BYTES) {
      throw httpError(502, 'Codex Responses 事件过大', 'invalid_upstream_response');
    }
    return this.#eventData(rawJson);
  }

  #event(text) {
    if (Buffer.byteLength(text) > MAX_EVENT_BYTES) {
      throw httpError(502, 'Codex Responses 事件过大', 'invalid_upstream_response');
    }
    const data = text.split(/\r?\n/).filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') return null;
    return this.#eventData(data);
  }

  #eventData(data) {
    let event;
    try { event = JSON.parse(data); } catch {
      // Codex 上游把 error 当作终态；尾随的非 JSON 帧不能覆盖这个真实错误。
      if (this.error) return null;
      throw httpError(502, 'Codex Responses 上游事件不是合法 JSON', 'invalid_upstream_response');
    }
    if (event.type !== 'responsesapi.websocket_timing') this.#observe(event);

    const responseHdrs = extractJsonHeaders(event.response?.headers);
    const topHdrs = extractJsonHeaders(event.headers);
    this.#recordEventHeaders(topHdrs);
    this.#recordEventHeaders(responseHdrs);
    // 优先级同 sse/responses.rs response_model()：response.headers 优先于顶层 headers
    const reportedModel = responseHdrs['openai-model'] || responseHdrs['x-openai-model'] || topHdrs['openai-model'] || topHdrs['x-openai-model'];
    if (reportedModel) this.serverModel = reportedModel;
    if ((event.type === 'response.metadata' || event.type === 'codex.response.metadata') && topHdrs['x-codex-turn-state']) {
      this.turnState = topHdrs['x-codex-turn-state'];
    }
    if (event.type === 'codex.rate_limits') {
      const parsedLimits = parseWsRateLimitEvent(event);
      if (parsedLimits) {
        this.pendingRateLimits.push(parsedLimits.snapshot);
        this.#recordEventHeaders(parsedLimits.headers);
      }
      return event.type;
    }

    if (event.type === 'error' || event.error) {
      const error = (event.error && typeof event.error === 'object') ? event.error : event;
      if (this.output) this.failureAfterOutput = true;
      if (!this.error) {
        const rawStatus = Number.isInteger(event.status) ? event.status
          : Number.isInteger(event.status_code) ? event.status_code : null;
        const errHdrs = { ...topHdrs, ...extractJsonHeaders(error.headers) };
        this.#recordEventHeaders(errHdrs);
        const fallbackStatus = rawStatus === 401 ? 503
          : (rawStatus != null && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : undefined);
        const status = responseErrorStatus(error, fallbackStatus);
        const rawType = typeof error.type === 'string' && error.type !== 'error' ? clip(error.type, 128) : null;
        const code = error.code || (rawType && SPECIFIC_ERROR_TYPES.has(rawType) ? rawType : null)
          || (rawStatus === 401 ? 'account_auth_failed' : 'upstream_error');
        let msg = redactWsErrorMessage(error.message, this.secrets)
          || (rawStatus ? `Codex Responses 上游返回 HTTP ${rawStatus}` : 'Codex Responses 上游错误');
        const reqId = errHdrs['x-request-id'] || this.requestId;
        if (reqId && !msg.includes(reqId)) msg = `${msg} [request_id: ${reqId}]`;
        const err = httpError(status, msg, code);
        if (rawType) err.type = rawType;
        if (code === 'usage_limit_reached' || code === 'usage_limit_exceeded' || /\busage[_ ]limit\b/i.test(msg)) {
          err.usageLimitReached = true;
        }
        if (error.param !== undefined) err.param = error.param === null ? null : clip(error.param, 256);
        if (rawStatus != null) {
          err.upstreamStatus = rawStatus;
          err.details = { upstreamStatus: rawStatus, ...(reqId ? { requestId: reqId } : {}) };
        }
        const rawRetryAfter = errHdrs['retry-after'] ?? extractRetryAfterField(error) ?? extractRetryAfterField(event);
        if (rawRetryAfter != null) err.retryAfter = rawRetryAfter;
        const safeErrHdrs = {};
        for (const name of RESPONSE_HEADERS) {
          if (errHdrs[name] != null) safeErrHdrs[name] = errHdrs[name];
        }
        if (Object.keys(safeErrHdrs).length > 0) err.responseHeaders = safeErrHdrs;
        this.error = err;
      }
    } else if (isOutputEvent(event)) {
      this.output = true;
    }
    if (event.type === 'response.created' || event.type === 'response.in_progress') {
      if (event.response && typeof event.response === 'object') this.initial = { ...this.initial, ...event.response };
    }
    if (event.type === 'response.output_item.done' && event.item) {
      const index = Number.isInteger(event.output_index) ? event.output_index : this.items.size;
      this.items.set(index, event.item);
    }
    if (['response.completed', 'response.failed', 'response.incomplete'].includes(event.type)) {
      const status = event.type.slice('response.'.length);
      if (status === 'failed') {
        if (this.output) this.failureAfterOutput = true;
        const failHdrs = { ...topHdrs, ...extractJsonHeaders(event.response?.error?.headers) };
        this.#recordEventHeaders(failHdrs);
        const rawFailRa = failHdrs['retry-after'] ?? extractRetryAfterField(event.response?.error) ?? extractRetryAfterField(event);
        if (rawFailRa != null) this.failedRetryAfter = rawFailRa;
      }
      if (!event.response || typeof event.response.id !== 'string'
        || (event.response.status != null && event.response.status !== status)
        || (event.response.output != null && !Array.isArray(event.response.output))) {
        throw httpError(502, 'Codex Responses 终态响应格式错误', 'invalid_upstream_response');
      }
      const output = event.response.output?.length ? event.response.output
        : [...this.items.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
      const model = event.response.model || this.serverModel || this.initial.model;
      this.terminalTier = event.response.service_tier ?? null;
      this.response = { object: 'response', ...this.initial, ...event.response, ...(model ? { model } : {}), status, output };
    }
    return typeof event.type === 'string' ? event.type : null;
  }

  #recordEventHeaders(hdrs) {
    if (!hdrs) return;
    if (hdrs['x-request-id']) this.requestId = hdrs['x-request-id'];
    for (const name of RESPONSE_HEADERS) {
      if (hdrs[name] != null) this.safeResponseHeaders[name] = hdrs[name];
    }
  }

  #observe(event) {
    this.events++;
    this.lastEvent = clip(event.type, 60);
    this.lastEventAt = Date.now();
    if (event.type === 'response.created') this.responseId = clip(event.response?.id, 80);
    if (event.type === 'response.output_item.added') this.openItem = itemKind(event.item);
    if (event.type === 'response.output_item.done') {
      this.openItem = null;
      this.itemKinds.push(itemKind(event.item));
      if (this.itemKinds.length > MAX_ITEM_KINDS) this.itemKinds.shift();
    }
  }

  finish() {
    this.buffer += this.decoder.end();
    if (this.buffer.trim()) this.#event(this.buffer);
    if (!this.response) {
      throw this.error || httpError(502, 'Codex Responses 事件流未完成', 'upstream_disconnected');
    }
    if (this.error && this.response.status === 'failed' && !this.response.error) {
      this.response.error = { code: this.error.code, message: this.error.message };
    }
    if (this.error && this.response.status !== 'failed') throw this.error;
  }
}

export function isOutputEvent(event) {
  const type = event?.type;
  if (!type || PREAMBLE_EVENTS.has(type) || WS_INTERNAL_EVENTS.has(type)) return false;
  if (OUTPUT_EVENT_TYPES.has(type)) return true;
  return type.endsWith('.delta') && typeof event.delta === 'string' && event.delta.length > 0;
}

function failedError(error, retryAfter = null) {
  const rawType = typeof error?.type === 'string' && SPECIFIC_ERROR_TYPES.has(error.type) ? error.type : null;
  const code = error?.code || rawType || 'upstream_error';
  const message = error?.message || 'Codex Responses 请求失败';
  const isRateOrUsage = code === 'usage_limit_reached' || code === 'usage_limit_exceeded'
    || code === 'rate_limit_exceeded' || /\b(?:usage[_ ]limit|rate[_ ]limit)\b/i.test(message);
  const err = httpError(responseErrorStatus(error, isRateOrUsage ? 429 : 502), message, code);
  if (code === 'usage_limit_reached' || code === 'usage_limit_exceeded' || /\busage[_ ]limit\b/i.test(message)) {
    err.usageLimitReached = true;
  }
  if (retryAfter) err.retryAfter = retryAfter;
  return err;
}

function extractRetryAfterField(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.retry_after != null && String(obj.retry_after).trim()) return String(obj.retry_after).trim();
  if (obj.retry_after_seconds != null && Number.isFinite(Number(obj.retry_after_seconds))) return String(obj.retry_after_seconds);
  if (obj.retry_after_ms != null && Number.isFinite(Number(obj.retry_after_ms))) {
    const sec = Number(obj.retry_after_ms) / 1000;
    if (sec >= 0) return String(sec);
  }
  if (obj.resets_in_seconds != null && Number.isFinite(Number(obj.resets_in_seconds)) && Number(obj.resets_in_seconds) > 0) {
    return String(Math.ceil(Number(obj.resets_in_seconds)));
  }
  if (obj.resets_at != null && Number.isFinite(Number(obj.resets_at))) {
    const sec = Math.ceil(Number(obj.resets_at) - Date.now() / 1000);
    if (sec > 0) return String(sec);
  }
  return null;
}

// 对齐 codex-rs/codex-api/src/responses_headers.rs json_headers_to_http_headers
function extractJsonHeaders(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const mapped = {};
  for (const [k, v] of Object.entries(raw)) {
    const name = String(k || '').trim().toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name)) continue;
    if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean') {
      const str = String(v);
      if (/^[\x20-\x7e]*$/.test(str)) mapped[name] = str;
    }
  }
  return mapped;
}

function normalizeLimitId(value) {
  const text = String(value || '').trim().toLowerCase().replaceAll('-', '_');
  return text || 'codex';
}

function mapWsLimitWindow(w) {
  if (!w || typeof w !== 'object') return null;
  const usedPercent = Number(w.used_percent);
  if (!Number.isFinite(usedPercent)) return null;
  const mins = w.window_minutes == null ? null : Number(w.window_minutes);
  const reset = w.reset_at == null ? null : Number(w.reset_at);
  return {
    usedPercent,
    ...(Number.isFinite(mins) ? { windowDurationMins: mins } : {}),
    ...(Number.isFinite(reset) ? { resetsAt: reset } : {}),
  };
}

// 对齐 codex-rs/codex-api/src/rate_limits.rs parse_rate_limit_event
function parseWsRateLimitEvent(event) {
  if (event?.type !== 'codex.rate_limits') return null;
  const limitId = normalizeLimitId(event.metered_limit_name || event.limit_name || 'codex');
  const primary = mapWsLimitWindow(event.rate_limits?.primary);
  const secondary = mapWsLimitWindow(event.rate_limits?.secondary);
  if (!primary && !secondary) return null;
  const snapshot = {
    limitId,
    ...(primary ? { primary } : {}),
    ...(secondary ? { secondary } : {}),
  };
  const headers = {};
  if (limitId === 'codex') {
    if (primary) {
      headers['x-codex-primary-used-percent'] = String(primary.usedPercent);
      if (primary.windowDurationMins != null) headers['x-codex-primary-window-minutes'] = String(primary.windowDurationMins);
      if (primary.resetsAt != null) headers['x-codex-primary-reset-at'] = String(primary.resetsAt);
    }
    if (secondary) {
      headers['x-codex-secondary-used-percent'] = String(secondary.usedPercent);
      if (secondary.windowDurationMins != null) headers['x-codex-secondary-window-minutes'] = String(secondary.windowDurationMins);
      if (secondary.resetsAt != null) headers['x-codex-secondary-reset-at'] = String(secondary.resetsAt);
    }
  }
  return { snapshot, headers };
}

function parseHttpRateLimitWindow(headers, prefix) {
  const used = headers.get(`${prefix}-used-percent`);
  if (used == null || used.trim() === '') return null;
  const usedPercent = Number(used);
  if (!Number.isFinite(usedPercent)) return null;
  const minsRaw = headers.get(`${prefix}-window-minutes`);
  const resetRaw = headers.get(`${prefix}-reset-at`);
  const mins = minsRaw != null && minsRaw.trim() !== '' ? Number(minsRaw) : NaN;
  const reset = resetRaw != null && resetRaw.trim() !== '' ? Number(resetRaw) : NaN;
  return {
    usedPercent,
    ...(Number.isFinite(mins) ? { windowDurationMins: mins } : {}),
    ...(Number.isFinite(reset) ? { resetsAt: reset } : {}),
  };
}

function parseHttpRateLimitHeaders(headers) {
  if (!headers?.get) return null;
  const primary = parseHttpRateLimitWindow(headers, 'x-codex-primary');
  const secondary = parseHttpRateLimitWindow(headers, 'x-codex-secondary');
  if (!primary && !secondary) return null;
  return {
    limitId: 'codex',
    ...(primary ? { primary } : {}),
    ...(secondary ? { secondary } : {}),
  };
}

function redactWsErrorMessage(message, secrets) {
  if (typeof message !== 'string' || !message.trim()) return '';
  let text = message;
  for (const secret of secrets) text = text.replaceAll(secret, '[REDACTED]');
  text = text.replace(/\bBearer\s+[^\s,;"'<>]+/gi, 'Bearer [REDACTED]');
  text = text.replace(/\b(?:eyJ|e30)[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]');
  text = text.replace(/\bsk-(?:proj-|local-)?[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]');
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 1536);
}

function responseHeaders(headers) {
  return Object.fromEntries(RESPONSE_HEADERS.filter((name) => headers.has(name)).map((name) => [name, headers.get(name)]));
}

function toUsage(u) {
  return {
    inputTokens: u.input_tokens ?? null,
    cachedInputTokens: u.input_tokens_details?.cached_tokens ?? 0,
    outputTokens: u.output_tokens ?? null,
    reasoningOutputTokens: u.output_tokens_details?.reasoning_tokens ?? 0,
  };
}

function abortedError() {
  return Object.assign(new Error('客户端已断开'), { aborted: true, status: 499 });
}

// 只记类型、角色、phase 和工具名，不记内容
export function itemKind(item) {
  if (!item || typeof item !== 'object') return typeof item;
  const type = clip(item.type || (item.role ? 'message' : 'unknown'), 40);
  if (type === 'message') return [type, item.role, item.phase].filter(Boolean).map((s) => clip(s, 24)).join(':');
  if (typeof item.name === 'string' && /_call$/.test(type)) return `${type}:${clip(item.name, 40)}`;
  return type;
}

function inputSummary(body, items) {
  return {
    items: items.length,
    tail: items.slice(-6).map(itemKind),
    tools: Array.isArray(body.tools) ? body.tools.length : 0,
    effort: clip(body.reasoning?.effort, 20),
    serviceTier: clip(body.service_tier, 20),
  };
}

// 客户端自报的子 Agent 标记只对管理员明确授权的 Key 生效：这类请求不占账号并发（仍计入每分钟次数）。
export function subagentLimitExempt(req, body = {}) {
  if (req?.trustedSubagents !== true) return false;
  const meta = codexClientMeta(req.headers || {}, body || {});
  return meta.threadSource === 'subagent' || meta.subagent === 'collab_spawn';
}

export function codexClientMeta(headers, body) {
  const metadata = body.client_metadata && typeof body.client_metadata === 'object' ? body.client_metadata : {};
  const turn = parseObject(headers['x-codex-turn-metadata']) || parseObject(metadata['x-codex-turn-metadata']) || {};
  const meta = {};
  for (const [key, name] of Object.entries(TURN_METADATA_FIELDS)) meta[name] = clip(turn[key] ?? metadata[key]);
  meta.threadId ??= clip(headers['thread-id'] || headers['x-client-request-id']);
  meta.session = clip(headers['session-id'] || headers.session_id || turn.session_id || metadata.session_id);
  meta.subagent = clip(headers['x-openai-subagent'] || metadata['x-openai-subagent']);
  meta.parentThreadId ??= clip(headers['x-codex-parent-thread-id'] || metadata['x-codex-parent-thread-id']);
  meta.windowId = clip(headers['x-codex-window-id']);
  meta.turnState = typeof headers['x-codex-turn-state'] === 'string';
  meta.responsesLite = String(headers['x-openai-internal-codex-responses-lite'] || '').trim().toLowerCase() === 'true';
  return Object.fromEntries(Object.entries(meta).filter(([, value]) => value != null));
}

function parseObject(text) {
  if (typeof text !== 'string' || !text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function rememberAbort(threadKey, entry, turnId, items) {
  if (!threadKey) return;
  recentAborts.delete(threadKey);
  recentAborts.set(threadKey, { entry, at: Date.now(), turnId, inputCount: items.length });
  if (recentAborts.size > MAX_TRACKED_ABORTS) recentAborts.delete(recentAborts.keys().next().value);
}

// 同一线程刚中断过：两条日志互相记下对方的 ID、间隔，以及新请求比中断的那次多出来的输入项类型
function linkFollowUp(entry, threadKey, startedAt, turnId, items) {
  const prev = threadKey && recentAborts.get(threadKey);
  if (!prev) return;
  const gapMs = startedAt - prev.at;
  if (gapMs > FOLLOW_UP_WINDOW_MS) {
    recentAborts.delete(threadKey);
    return;
  }
  // 当前请求在上一个请求断开前就已经发起（例如大请求体读取耗时很长、并发重叠），
  // 不算“断开后的后续请求”，避免记录负间隔并保留 recentAborts 给真正断开后发起的请求。
  if (gapMs < 0) return;
  recentAborts.delete(threadKey);
  const link = {
    gapMs,
    sameTurn: prev.turnId && turnId ? prev.turnId === turnId : null,
    inputDelta: items.length - prev.inputCount,
    added: items.length >= prev.inputCount ? items.slice(prev.inputCount, prev.inputCount + 8).map(itemKind) : null,
  };
  entry?.diag?.({ afterAbort: { id: prev.entry?.id ?? null, ...link } });
  prev.entry?.diag?.({ followUp: { id: entry?.id ?? null, ...link } });
}
