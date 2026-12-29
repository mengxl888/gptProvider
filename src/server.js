import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { handleAdmin } from './admin/routes.js';
import { AlertMonitor } from './alerts.js';
import { AccountManager, httpError } from './codex/accounts.js';
import { handleProxyTunnelUpgrade } from './codex/proxyTunnel.js';
import { CodexRuntime } from './codex/runtime.js';
import { ItemReferenceCache } from './codex/itemReferenceCache.js';
import { CodexResponsesProxy } from './codex/responsesProxy.js';
import { FastBenchmark } from './codex/fastBenchmark.js';
import { config, exposedBeyondLoopback, hostFromHeader, isAllowedHostHeader } from './config.js';
import {
  clearRateLimitResponseHeaders,
  endPreDataSseError,
  formatDownstreamError,
  getPreDataStreamState,
  sendJson,
} from './http.js';
import { ImageLibrary } from './images.js';
import { startLoginCallbackForward } from './loginForward.js';
import { handleChatCompletions } from './openai/chat.js';
import { IMAGE_MODEL_IDS, handleImageEdits, handleImageGenerations, isImageModel } from './openai/images.js';
import { handleResponses } from './openai/responses.js';
import { openRequestLog, withLog } from './requestLog.js';
import { PricingCatalog } from './pricingCatalog.js';
import { PoolRouter } from './poolRouter.js';
import { parseMultipart } from './multipart.js';
import { readRequestBody, requestBodyRejection } from './requestBody.js';
import { Store, safeEqual } from './store.js';
import { AppUpdater, RESTART_EXIT_CODE } from './updater.js';
import { DEFAULT_MODEL, backupModelsFor, clearHeaders, fallbackBody, runWithFailover } from './failover.js';
import { modelIdsForApi } from './modelCatalog.js';
import { UpstreamManager, endpointName } from './upstreams.js';

// 每次启动不同，页面据此判断一键更新后服务是否已经重启。
const BOOT_ID = Math.random().toString(36).slice(2, 10);

const codex = new CodexRuntime({ rootDir: config.rootDir, dataDir: config.dataDir });
const store = new Store(config.dataDir);
const accounts = new AccountManager({
  store,
  dataDir: config.dataDir,
  cmd: codex.cmd,
  featureNames: codex.featureNames,
  codexVersion: codex.version,
});
const itemRefCache = new ItemReferenceCache();
const upstreams = new UpstreamManager({ store, codex, itemRefCache });
const images = new ImageLibrary({ store, dataDir: config.dataDir });
const pricing = new PricingCatalog({ store });
const requestLog = await openRequestLog(config.dataDir, {
  getPricing: () => store.data.settings.modelPrices || {},
  getReferencePricing: () => store.data.settings.pricingReference || {},
});
requestLog.onUsage = (event) => upstreams.recordAttempt(event);
if (!store.data.upstreamDailyUsageMigrated && requestLog.enabled) {
  for (const event of requestLog.settledUsageSince(Date.now() - 3 * 24 * 3600_000)) {
    upstreams.recordAttempt(event, { save: false });
  }
  store.data.upstreamDailyUsageMigrated = true;
  store.save();
}
const poolRouter = new PoolRouter({ store, accounts, upstreams });
const updater = new AppUpdater({ config });
const accountResponses = new CodexResponsesProxy({ accounts, store, codex, itemRefCache });
const alerts = new AlertMonitor({ store, accounts, appVersion: config.appVersion });
// 每次尝试的结果交给告警统计失败率，并由账号池自动维护短时冷却（429 限流刷新额度、代理异常避让、成功立即解除）
requestLog.onAttempt = (event) => {
  alerts.record(event);
  accounts.observeAttempt(event);
};
const fastBenchmark = new FastBenchmark({ accounts, proxy: accountResponses, codex });
const ctx = { store, accounts, upstreams, images, codex, requestLog, updater, accountResponses, fastBenchmark, alerts, pricing, restart };

// 对话类请求：model 是过载后换用的备用模型（null 用请求里的）。第一次解析时记下请求实际要用的模型，
// 换备用模型时排除它；生图模型不换。
function dialogRequest(req, raw, model) {
  const body = parseJson(raw);
  if (req.backupModels === undefined) {
    const requested = body.model || store.data.settings.defaultModel || DEFAULT_MODEL;
    req.backupModels = isImageModel(body.model) ? [] : backupModelsFor(store.data.settings, requested);
  }
  return model ? { ...body, model } : body;
}

// Codex 账号渠道记日志的 /v1 接口（/v1/models 调用频繁且不经过账号，不记）。
// raw 是原始请求体，失败后改用 API 上游时原样（或稍作调整）再发一次。
const LOGGED_ENDPOINTS = {
  'POST /v1/chat/completions': {
    name: 'chat.completions',
    handle: (req, res, raw, model) => handleChatCompletions(req, res, dialogRequest(req, raw, model), ctx),
  },
  'POST /v1/responses': {
    name: 'responses',
    handle: (req, res, raw, model) => handleResponses(req, res, dialogRequest(req, raw, model), ctx),
  },
  'POST /v1/images/generations': {
    name: 'images.generations',
    handle: (req, res, raw) => handleImageGenerations(req, res, parseJson(raw), ctx),
  },
  'POST /v1/images/edits': {
    name: 'images.edits',
    handle: (req, res, raw) => handleImageEdits(req, res, raw, ctx),
  },
};

const server = http.createServer((req, res) => {
  const rejection = requestBodyRejection(req);
  if (rejection) return sendError(res, rejection);
  route(req, res).catch((err) => sendError(res, err));
});
// 保留 60 秒请求头超时防慢速头攻击；禁用 Node 默认 300 秒固定整包超时（ERR_HTTP_REQUEST_TIMEOUT），
// 改为由 readRequestBody 的无数据空闲超时控制，避免大请求体在弱网持续上传途中被强行断开。
server.headersTimeout = 60_000;
server.requestTimeout = 0;

server.on('upgrade', (req, socket, head) => {
  handleProxyTunnelUpgrade(req, socket, head, {
    isAllowedHost: (hostHeader) => isAllowedHostHeader(hostHeader),
    verifyAdminToken: (token) => safeEqual(token, store.data.adminToken),
    allowPrivateTargets: !exposedBeyondLoopback(),
  }).catch(() => {
    try { socket.destroy(); } catch {}
  });
});

async function route(req, res) {
  if (!isAllowedHostHeader(req.headers.host)) {
    // 带上实际收到的 Host，部署时照着加进 ALLOWED_HOSTS 就行
    const host = hostFromHeader(req.headers.host);
    throw httpError(403, host
      ? `Host「${host}」不被允许，需要时用 ALLOWED_HOSTS 添加。Docker 部署：在仓库目录的 .env 里写 ALLOWED_HOSTS=localhost,127.0.0.1,${host}，再执行 docker compose up -d`
      : '请求缺少 Host 头');
  }
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/v1/models/') url.pathname = '/v1/models';
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') return sendCors(res);

  // 健康检查（Docker HEALTHCHECK、一键更新后页面等待重启都用它）
  if (req.method === 'GET' && pathname === '/healthz') {
    return sendJson(res, 200, { ok: true, version: config.appVersion, boot: BOOT_ID });
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/admin' || pathname === '/admin/')) {
    return sendFile(res, path.join(config.publicDir, 'admin.html'), 'text/html; charset=utf-8');
  }

  // 生成的图片：文件名是随机 id，不需要鉴权，方便聊天客户端直接显示 Markdown 图片。
  if (req.method === 'GET' && pathname.startsWith('/images/')) {
    const file = images.resolveFile(pathname.slice('/images/'.length));
    if (!file) throw httpError(404, '图片不存在', 'not_found');
    res.setHeader('access-control-allow-origin', '*');
    return sendFile(res, file.full, file.mime, 'public, max-age=31536000, immutable');
  }

  if (pathname.startsWith('/admin/api')) {
    requireBearer(req, (token) => safeEqual(token, store.data.adminToken), '管理口令无效');
    return handleAdmin(req, res, url, parseJson(await readBody(req)), ctx);
  }

  if (pathname.startsWith('/v1/')) {
    res.setHeader('access-control-allow-origin', '*');
    let keyRecord = null;
    requireBearer(req, (token) => (keyRecord = store.findApiKey(token)), 'API Key 无效');
    store.touchApiKey(keyRecord);
    if (keyRecord.channel === 'openai') return proxyToUpstream(req, res, url, keyRecord);
    req.trustedSubagents = keyRecord.trustedSubagents === true;
    // 「按 Key 分配」的调用策略按它决定这个 Key 用哪个账号
    req.apiKeyId = keyRecord.id;
    if (store.data.settings.routingMode && store.data.settings.routingMode !== 'legacy') {
      return proxyToPool(req, res, url, keyRecord);
    }

    if (req.method === 'GET' && pathname === '/v1/models') {
      const account = accounts.activeAccount();
      const models = modelIdsForApi(
        await accounts.listModels(account.id),
        accounts.supportsImageGeneration(account) ? IMAGE_MODEL_IDS : [],
      );
      return sendJson(res, 200, {
        object: 'list',
        data: models.map((id) => ({ id, object: 'model', created: 0, owned_by: 'openai' })),
      });
    }
    const endpoint = LOGGED_ENDPOINTS[`${req.method} ${pathname}`];
    if (endpoint) {
      const entry = requestLog.begin({
        endpoint: endpoint.name,
        source: 'api',
        apiKey: keyRecord,
        userAgent: req.headers['user-agent'],
      });
      return withLog(req, res, entry, async () => {
        checkQuota(keyRecord);
        const raw = await readBody(req);
        entry.diag({ request: { bodyBytes: raw.length, bodyReadMs: entry.elapsed() } });
        // 对话请求过载时短暂重试原账号、原模型，再按设置切换。
        await runWithFailover({
          req,
          res,
          handle: (model) => endpoint.handle(req, res, raw, model),
          accounts,
          settings: store.data.settings,
          upstreams: upstreams.records,
          upstream: (err) => fallbackToUpstream(req, res, url, raw, endpoint.name, err),
          backupModels: () => req.backupModels || [],
          retryOverloadInPlace: endpoint.name === 'responses' || endpoint.name === 'chat.completions',
        });
      });
    }
  }

  throw httpError(404, `未找到 ${req.method} ${pathname}`, 'not_found');
}

// Unified routing leaves the dedicated API channel intact; Codex-channel keys
// opt into the global policy, so existing installations retain legacy behavior.
async function proxyToPool(req, res, url, keyRecord) {
  const subPath = url.pathname.slice('/v1'.length);
  if (req.method === 'GET' && (subPath === '/models' || subPath === '/models/')) {
    const models = new Map();
    const catalogSources = [];
    for (const account of store.data.accounts) {
      if (!accounts.usable(account) || account.weight === 0) continue;
      catalogSources.push((async () => modelIdsForApi(await accounts.listModels(account.id), accounts.supportsImageGeneration(account) ? IMAGE_MODEL_IDS : [])
        .map((id) => ({ id, object: 'model', created: 0, owned_by: 'openai' })))());
    }
    if (upstreams.records.some((upstream) => upstream.enabled && upstream.weight !== 0)) {
      catalogSources.push((async () => {
        let payload;
        const sink = { writeHead() {}, end(text) { payload = JSON.parse(text); } };
        await upstreams.proxy(req, sink, { subPath: '/models', search: url.search, body: Buffer.alloc(0) });
        return payload.data;
      })());
    }
    const catalogs = await Promise.allSettled(catalogSources);
    for (const catalog of catalogs) if (catalog.status === 'fulfilled') {
      for (const model of catalog.value) if (!models.has(model.id)) models.set(model.id, model);
    }
    if (!catalogs.some((catalog) => catalog.status === 'fulfilled')) throw httpError(503, '没有可用节点可获取模型目录', 'no_pool_node');
    return sendJson(res, 200, { object: 'list', data: [...models.values()] });
  }
  const endpoint = LOGGED_ENDPOINTS[`${req.method} ${url.pathname}`];
  // Stateful resource ids belong to their API provider; only inference endpoints
  // and metadata lookup enter the pool, other API operations keep API semantics.
  if (!endpoint && (req.method !== 'POST' || !['/embeddings', '/completions', '/moderations', '/audio/speech', '/audio/transcriptions', '/audio/translations'].includes(subPath))) {
    return proxyToUpstream(req, res, url, keyRecord);
  }
  const name = endpoint?.name || endpointName(subPath);
  const entry = requestLog.begin({ endpoint: name, source: 'api', apiKey: keyRecord, userAgent: req.headers['user-agent'] });
  return withLog(req, res, entry, async () => {
    checkQuota(keyRecord);
    const raw = await readBody(req);
    entry.diag({ request: { bodyBytes: raw.length, bodyReadMs: entry.elapsed() } });
    const multipart = String(req.headers['content-type'] || '').startsWith('multipart/form-data');
    const body = multipart ? parseMultipart(raw, req.headers['content-type'])?.fields : parseJson(raw);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, '请求体格式无效', 'invalid_json');
    const requested = body.model || (name.startsWith('images.') ? 'gpt-image-2' : store.data.settings.defaultModel || DEFAULT_MODEL);
    body.model = requested;
    req.backupModels = isImageModel(requested) ? [] : backupModelsFor(store.data.settings, requested);
    return poolRouter.run({
      req, res, body, endpoint: name,
      handleAccount: (_target, model) => endpoint.handle(req, res, raw,
        model || (name === 'responses' || name === 'chat.completions' ? requested : null)),
      handleUpstream: (target) => upstreams.proxy(req, res, {
        subPath, search: url.search,
        body: fallbackBody(raw, { contentType: req.headers['content-type'], endpoint: name, defaultModel: requested, itemRefCache, apiKeyId: req.apiKeyId ?? null }),
        upstreamId: target.id, allowFallback: false, throwOnError: true,
      }),
      backupModels: () => req.backupModels || [],
    });
  });
}

// 用「API 上游」把请求再发一次；上游也失败就返回上游的错误。
async function fallbackToUpstream(req, res, url, raw, name, err) {
  req.log?.fallback(err);
  clearHeaders(res);
  const body = fallbackBody(raw, {
    contentType: req.headers['content-type'],
    endpoint: name,
    defaultModel: store.data.settings.defaultModel,
    itemRefCache,
    apiKeyId: req.apiKeyId ?? null,
  });
  return upstreams.proxy(req, res, { subPath: url.pathname.slice('/v1'.length), search: url.search, body });
}

// OpenAI API 渠道：/v1 下的请求转发给 API Key 上游，包括工具调用和流式输出。
async function proxyToUpstream(req, res, url, keyRecord) {
  const subPath = url.pathname.slice('/v1'.length);
  const options = { subPath, search: url.search };
  if (req.method === 'GET' && (subPath === '/models' || subPath.startsWith('/models/'))) {
    return upstreams.proxy(req, res, { ...options, body: await readBody(req) });
  }
  const entry = requestLog.begin({
    endpoint: endpointName(subPath),
    source: 'api',
    apiKey: keyRecord,
    userAgent: req.headers['user-agent'],
  });
  return withLog(req, res, entry, async () => {
    checkQuota(keyRecord);
    const body = await readBody(req);
    entry.diag({ request: { bodyBytes: body.length, bodyReadMs: entry.elapsed() } });
    return upstreams.proxy(req, res, { ...options, body });
  });
}

// 每月 Token 上限：按调用日志统计本自然月的输入 + 输出 token，到了上限返回 429 insufficient_quota（Codex CLI 遇到它不会重试）。
function checkQuota(keyRecord) {
  const limit = keyRecord.monthlyTokenLimit;
  if (limit == null) return;
  const now = new Date();
  const used = requestLog.keyTokens(keyRecord.id, new Date(now.getFullYear(), now.getMonth(), 1).getTime());
  if (used >= limit) {
    const err = httpError(429, `这个 API Key 本月的 Token 额度已用完（已用 ${used} / 上限 ${limit}），下月 1 日恢复`, 'insufficient_quota');
    err.type = 'insufficient_quota';
    err.downstreamQuota = true;
    throw err;
  }
}

function requireBearer(req, check, message) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token || !check(token)) throw httpError(401, message, 'invalid_api_key');
}

function readBody(req) {
  return readRequestBody(req, { limitBytes: config.maxRequestBodyBytes });
}

function parseJson(buf) {
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw httpError(400, '请求体不是合法 JSON', 'invalid_json');
  }
}

function sendFile(res, file, type, cacheControl = 'no-store') {
  res.writeHead(200, { 'content-type': type, 'cache-control': cacheControl });
  fs.createReadStream(file).pipe(res);
}

function sendCors(res) {
  res.writeHead(204, {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type, openai-beta',
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  });
  res.end();
}

function sendError(res, err) {
  if (res.destroyed) return;
  if (!err.status) console.error('[gateway]', err);
  if (res.headersSent) {
    if (getPreDataStreamState(res)) {
      endPreDataSseError(res, err);
      return;
    }
    res.destroy();
    return;
  }
  if (err.closeConnection) {
    res.shouldKeepAlive = false;
    res.setHeader('connection', 'close');
  }
  const out = formatDownstreamError(err);
  if (out.suppressRetryAfter) {
    clearRateLimitResponseHeaders(res);
  } else if (err.retryAfter != null && !res.getHeader('retry-after')) {
    // 账号每分钟限额、非 429 冷却保护或上游返回 Retry-After 时透传给客户端，避免下游无脑高频重试
    const retryText = String(err.retryAfter).trim();
    if (retryText && /^[\x20-\x7e]+$/.test(retryText)) res.setHeader('retry-after', retryText);
  }
  sendJson(res, out.status, {
    error: {
      message: out.message,
      type: out.type,
      code: out.code,
      ...(out.param !== undefined ? { param: out.param } : {}),
      ...(out.details ? { details: out.details } : {}),
    },
  });
}

// 一键更新完成后调用：停掉 app-server，以退出码 75 退出，由启动器重启到新版本。
function restart() {
  pricing.stop();
  accountResponses.closeSessions();
  accounts.shutdown();
  server.close();
  setTimeout(() => process.exit(RESTART_EXIT_CODE), 800).unref();
}

server.listen(config.port, config.host, () => {
  const shown = ['0.0.0.0', '::'].includes(config.host) ? '127.0.0.1' : config.host;
  const base = `http://${shown.includes(':') ? `[${shown}]` : shown}:${config.port}`;
  const source = { runtime: '数据目录', local: '项目内置', global: '全局 npm', env: 'CODEX_BIN' }[codex.cmd.source];
  console.log(`Codex Gateway v${config.appVersion} 已启动${updater.source === 'downloaded' ? '（后台更新的版本）' : ''}`);
  console.log(`  codex:     ${codex.raw || '版本未知'}（${source}）`);
  console.log(`  管理后台:  ${base}/admin`);
  console.log(`  管理口令:  ${store.data.adminToken}`);
  console.log(`  快捷登录:  ${base}/admin#login=${store.data.adminToken}`);
  console.log(`  API 地址:  ${base}/v1`);
  if (exposedBeyondLoopback()) {
    console.warn(`  注意：ALLOWED_HOSTS=${config.allowedHosts.join(',')}，本机以外的地址也能访问，请确认只有你自己能访问到。`);
  } else if (['0.0.0.0', '::'].includes(config.host)) {
    console.log('  提示：现在只能用 localhost / 127.0.0.1 访问；用服务器 IP 或域名访问需要设置 ALLOWED_HOSTS，见 README「部署在服务器上」');
  }
  if (process.env.LOGIN_CALLBACK_FORWARD === '1') startLoginCallbackForward();
  updater.markHealthy();
  accounts.startBackgroundRefresh();
  alerts.start();
  codex.startLatestCheck();
  updater.startLatestCheck();
  pricing.start();
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    pricing.stop();
    accountResponses.closeSessions();
    accounts.shutdown();
    server.close();
    setTimeout(() => process.exit(0), 500).unref();
  });
}
