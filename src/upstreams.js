// 官方 OpenAI API Key 上游。绑定到「OpenAI API」渠道的下游 Key，/v1/* 请求转发到这里：
// Responses、工具调用、Embeddings 等都由官方 API 处理，外部 Codex CLI 也能正常用。
// 按优先级从高到低使用，同优先级轮流分摊；遇到 401/403/429/5xx 或网络错误自动换下一个，
// 出错的上游冷却一段时间排到最后。只在还没开始回写响应时才换，流式输出开始后不会重发。

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

import { httpError } from './codex/accounts.js';
import { isOutputEvent } from './codex/responsesProxy.js';
import { codexCliUserAgent, responsesUserAgent } from './codex/clientCompatibility.js';
import { applyServiceTierPolicy } from './codex/serviceTier.js';
import { clip } from './requestLog.js';
import {
  clearRateLimitResponseHeaders,
  endPreDataSseError,
  formatDownstreamError,
  getPreDataStreamState,
  isUpstreamRateLimitError,
  markStreamDataWritten,
  sendJson,
} from './http.js';
import { parseMultipart } from './multipart.js';
import { UpstreamQuota, validateUpstreamLimits } from './upstreamQuota.js';

export const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
export const UPSTREAM_STRATEGIES = ['priority', 'round_robin', 'weighted'];
const FORWARD_REQUEST_HEADERS = ['content-type', 'accept', 'openai-beta', 'user-agent', 'idempotency-key'];
const DROP_RESPONSE_HEADERS = new Set([
  'content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie',
  'alt-svc', 'strict-transport-security', 'server', 'report-to', 'nel', 'cf-ray', 'cf-cache-status',
  'access-control-allow-origin', 'openai-organization', 'openai-project',
]);
const IDLE_TIMEOUT_MS = 10 * 60_000;
const MAX_TRACKED_JSON_BYTES = 16 * 1024 * 1024;
const MODEL_CATALOG_TTL_MS = 60_000;
const MODEL_CATALOG_TIMEOUT_MS = 10_000;
const MODEL_REQUEST_PATHS = new Set([
  '/responses', '/chat/completions', '/completions', '/embeddings',
  '/images/generations', '/images/edits', '/audio/speech', '/audio/transcriptions', '/audio/translations', '/moderations',
]);

const isFailover = (status) => status === 401 || status === 403 || status === 429 || status >= 500;

export class UpstreamManager {
  #cooldown = new Map();
  #turn = 0;
  #modelCatalog = new Map();
  #weights = new Map();

  constructor({ store, codex, now = () => Date.now(), itemRefCache = null }) {
    this.store = store;
    this.codex = codex;
    this.now = now;
    this.itemRefCache = itemRefCache;
    this.quota = new UpstreamQuota({ store, now });
  }

  get records() {
    return this.store.data.upstreams;
  }

  list() {
    const now = this.now();
    return this.records.map(({ apiKey, ...rest }) => ({
      ...rest,
      weight: weightOf(rest),
      dailyBudgetUsd: rest.dailyBudgetUsd ?? null,
      dailyTokenLimit: rest.dailyTokenLimit ?? null,
      ...this.quota.state(rest),
      keyPreview: preview(apiKey),
      coolingUntil: this.#cooldown.get(rest.id) > now ? this.#cooldown.get(rest.id) : null,
    }));
  }

  get(id) {
    return this.records.find((u) => u.id === id) || null;
  }

  create({ label, apiKey, baseUrl, organization, project, priority, ...limits }) {
    if (!apiKey?.trim()) throw httpError(400, '请填写 API Key');
    const validated = validateUpstreamLimits(limits);
    const record = {
      id: `oa-${crypto.randomBytes(4).toString('hex')}`,
      type: 'openai',
      label: label?.trim() || `API Key ${this.records.length + 1}`,
      apiKey: apiKey.trim(),
      baseUrl: normalizeBaseUrl(baseUrl),
      organization: organization?.trim() || null,
      project: project?.trim() || null,
      priority: Number(priority) || 0,
      weight: 1,
      dailyBudgetUsd: null,
      dailyTokenLimit: null,
      ...validated,
      enabled: true,
      status: 'unknown',
      lastError: null,
      lastCheckedAt: null,
      models: null,
      createdAt: new Date().toISOString(),
    };
    this.records.push(record);
    this.store.save();
    return record;
  }

  update(id, patch) {
    const record = this.get(id);
    if (!record) throw httpError(404, '上游不存在');
    const previousConnection = connectionKey(record);
    const baseUrl = 'baseUrl' in patch ? normalizeBaseUrl(patch.baseUrl) : record.baseUrl;
    const limits = validateUpstreamLimits(patch);
    if ('label' in patch) record.label = String(patch.label || '').trim() || record.label;
    if (patch.apiKey?.trim()) record.apiKey = patch.apiKey.trim();
    record.baseUrl = baseUrl;
    if ('organization' in patch) record.organization = patch.organization?.trim() || null;
    if ('project' in patch) record.project = patch.project?.trim() || null;
    if ('priority' in patch) record.priority = Number(patch.priority) || 0;
    if ('enabled' in patch) record.enabled = Boolean(patch.enabled);
    Object.assign(record, limits);
    this.#modelCatalog.delete(id);
    this.#weights.delete(id);
    if (previousConnection !== connectionKey(record)) {
      record.models = null;
      record.status = 'unknown';
      record.lastError = null;
      record.lastCheckedAt = null;
    }
    this.#cooldown.delete(id);
    this.store.save();
    return record;
  }

  remove(id) {
    if (!this.get(id)) throw httpError(404, '上游不存在');
    this.store.data.upstreams = this.records.filter((u) => u.id !== id);
    this.#cooldown.delete(id);
    this.#modelCatalog.delete(id);
    this.store.save();
  }

  // 用 GET /models 检查 Key 是否可用，顺便记下它能用的模型
  async test(id) {
    const record = this.get(id);
    if (!record) throw httpError(404, '上游不存在');
    this.#modelCatalog.delete(id);
    const source = { ...record };
    const current = () => this.get(id) === record && connectionKey(record) === connectionKey(source);
    try {
      const res = await send(source, 'GET', '/models', Buffer.alloc(0), {});
      const text = (await readAll(res)).toString('utf8');
      if (res.statusCode >= 400) {
        const error = errorMessage(text, res.statusCode);
        if (current()) this.#fail(record, res.statusCode, error, res.headers);
        return { ok: false, status: res.statusCode, error };
      }
      let models = [];
      try {
        models = (JSON.parse(text).data || []).map((m) => m.id).filter(Boolean).sort();
      } catch {}
      if (current()) {
        record.models = models;
        this.#cooldown.delete(id);
        this.#mark(record, 'ready', null, true);
      }
      return { ok: true, models: models.length };
    } catch (err) {
      const error = `连接失败：${err.message}`;
      if (current()) this.#fail(record, 0, error);
      return { ok: false, error };
    }
  }

  // 模型目录合并所有启用的上游，按候选顺序保留重复 ID 的元数据。
  // 短期缓存并共享正在进行的请求，避免客户端频繁拉模型时重复访问每个上游。
  async #listModels(list, headers, search) {
    const results = await Promise.allSettled(list.map((record) => this.#models(record, headers, search)));
    const models = new Map();
    let succeeded = false;
    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      succeeded = true;
      for (const model of result.value) {
        if (!models.has(model.id)) models.set(model.id, model);
      }
    }
    if (!succeeded) {
      const error = results[0].reason;
      throw httpError(error.status || 502, `获取上游模型列表失败：${error.message}`, error.code || 'upstream_unreachable');
    }
    return { object: 'list', data: [...models.values()] };
  }

  #models(record, headers, search = '') {
    const signature = `${connectionKey(record)}|${headers['user-agent'] || ''}|${search}`;
    const previous = this.#modelCatalog.get(record.id);
    if (!search && previous?.signature === signature && previous.expiresAt > this.now()) return previous.promise;
    const source = { ...record };
    const cached = { signature, expiresAt: this.now() + MODEL_CATALOG_TTL_MS };
    if (!search) this.#modelCatalog.set(record.id, cached);
    cached.promise = (async () => {
      let response;
      try {
        response = await send(source, 'GET', `/models${search}`, Buffer.alloc(0), headers, null, MODEL_CATALOG_TIMEOUT_MS);
        const text = (await readAll(response)).toString('utf8');
        if (response.statusCode >= 400) throw httpError(response.statusCode, errorMessage(text, response.statusCode), 'upstream_error');
        let payload;
        try { payload = JSON.parse(text); } catch {}
        if (!Array.isArray(payload?.data)) throw httpError(502, '上游返回了无效的模型列表', 'invalid_upstream_response');
        const models = payload.data.filter((model) => typeof model?.id === 'string' && model.id);
        if (this.#modelCatalog.get(record.id) === cached) {
          record.models = [...new Set(models.map((model) => model.id))].sort();
          if (this.#cooldown.get(record.id) > this.now()) this.store.save();
          else this.#mark(record, 'ready', null, true);
        }
        return models;
      } catch (err) {
        cached.expiresAt = this.now() + 5_000;
        if (this.#modelCatalog.get(record.id) === cached && (!response || isFailover(response.statusCode))) {
          this.#fail(record, err.status || 0, err.message, response?.headers);
        }
        throw err;
      }
    })();
    return cached.promise;
  }

  recordAttempt(event, options) { return this.quota.record(event, options); }

  // Mixed scheduling reads candidates without advancing the API-only picker.
  routingCandidates(model, { ordered = false } = {}) {
    const source = ordered ? this.candidates({ model }) : this.records.toSorted((a, b) => (b.priority || 0) - (a.priority || 0));
    return source.filter((upstream) => upstream.enabled && weightOf(upstream) > 0
      && !(this.#cooldown.get(upstream.id) > this.now()) && !this.quota.state(upstream).quotaBlocked
      && (!model || upstream.models == null || upstream.models.includes(model)));
  }

  // Priority preserves the legacy order. Round-robin and smooth weighted modes
  // distribute the API pool globally; daily limits always take precedence.
  candidates({ catalog = false, model } = {}) {
    const now = this.now();
    const turn = this.#turn++;
    const groups = new Map();
    for (const u of this.records) {
      if (!u.enabled || (!catalog && (weightOf(u) === 0 || this.quota.state(u).quotaBlocked))) continue;
      if (!groups.has(u.priority)) groups.set(u.priority, []);
      groups.get(u.priority).push(u);
    }
    let ordered = [...groups.keys()]
      .sort((a, b) => b - a)
      .flatMap((p) => {
        const group = groups.get(p);
        const start = turn % group.length;
        return [...group.slice(start), ...group.slice(0, start)];
      });
    const strategy = this.store.data.settings?.upstreamStrategy || 'priority';
    const available = ordered.filter((u) => !(this.#cooldown.get(u.id) > now));
    let pool = available.length ? available : ordered;
    if (model && pool.length) {
      const rank = (u) => u.models?.includes(model) ? 0 : u.models == null ? 1 : 2;
      const best = Math.min(...pool.map(rank));
      pool = pool.filter((u) => rank(u) === best);
    }
    if (!catalog && strategy === 'round_robin' && ordered.length) {
      pool = this.records.filter((u) => pool.includes(u));
      const start = turn % pool.length;
      const primary = [...pool.slice(start), ...pool.slice(0, start)];
      ordered = [...primary, ...ordered.filter((u) => !pool.includes(u))];
    } else if (!catalog && strategy === 'weighted' && ordered.length) {
      let total = 0, best;
      for (const u of pool) {
        const value = (this.#weights.get(u.id) || 0) + weightOf(u);
        this.#weights.set(u.id, value); total += weightOf(u);
        if (!best || value > this.#weights.get(best.id)) best = u;
      }
      this.#weights.set(best.id, this.#weights.get(best.id) - total);
      ordered = [best, ...ordered.filter((u) => u !== best)];
    }
    const cooling = (u) => this.#cooldown.get(u.id) > now;
    return [...ordered.filter((u) => !cooling(u)), ...ordered.filter(cooling)];
  }

  // 把下游请求转发给上游；subPath 是去掉 /v1 之后的路径，例如 /responses
  async proxy(req, res, { subPath, search, body, upstreamId, allowFallback = true, throwOnError = false }) {
    const catalog = req.method === 'GET' && /^\/models(?:\/|$)/.test(subPath);
    const json = parseJsonRequest(req, body);
    const form = !json && /^multipart\/form-data\b/i.test(req.headers['content-type'] || '')
      ? parseMultipart(body, req.headers['content-type']) : null;
    const requestModel = json?.model ?? form?.fields.model;
    const schedulingModel = req.method === 'POST' && MODEL_REQUEST_PATHS.has(subPath.replace(/\/$/, '')) ? requestModel : null;
    let list = upstreamId
      ? this.records.filter((u) => u.id === upstreamId && u.enabled && (catalog || (weightOf(u) > 0 && !this.quota.state(u).quotaBlocked && !(this.#cooldown.get(u.id) > this.now()))))
      : this.candidates({ catalog, model: schedulingModel });
    if (!allowFallback) list = list.slice(0, 1);
    if (list.length === 0) {
      throw httpError(503, '没有可用的 API 上游，请检查启用状态、权重和每日额度', 'no_upstream');
    }
    let tier;
    if (json && req.method === 'POST' && (subPath === '/responses' || subPath === '/responses/')) {
      const payload = applyServiceTierPolicy(json, this.store.data.settings?.serviceTierMode, { explicitStandard: true });
      if (payload.service_tier !== json.service_tier) body = Buffer.from(JSON.stringify(payload));
      tier = { requested: clipTier(json.service_tier), sent: clipTier(payload.service_tier), early: null, actual: null };
      req.log?.diag?.({ apiUpstreamTier: { ...tier } });
    }
    const initialTier = tier ? null : json?.service_tier ?? 'default';
    req.log?.request({ model: requestModel, stream: json?.stream, serviceTier: initialTier });
    // 和 Codex 账号渠道的原生转发一样，按设置页「User-Agent 改写」处理发给上游的 UA
    const { userAgent, userAgentRewritten } = responsesUserAgent(req.headers['user-agent'], this.store.data.settings?.userAgentMode, codexCliUserAgent(this.codex?.version));
    req.log?.upstreamRequest?.({ userAgent, userAgentRewritten, systemMessagesConverted: 0 });
    const headers = { ...req.headers, 'user-agent': userAgent };

    if (req.method === 'GET' && (subPath === '/models' || subPath === '/models/')) {
      return sendJson(res, 200, await this.#listModels(list, headers, search));
    }
    const modelDetail = req.method === 'GET' && /^\/models\/[^/]+\/?$/.test(subPath);
    let model = requestModel;
    if (modelDetail) {
      try { model = decodeURIComponent(subPath.split('/')[2]); }
      catch { throw httpError(400, '模型 ID 编码无效', 'invalid_model'); }
    }
    const retryMissingModel = modelDetail || (req.method === 'POST' && MODEL_REQUEST_PATHS.has(subPath.replace(/\/$/, '')));
    if (retryMissingModel && typeof model === 'string' && model) {
      const now = this.now();
      const rank = (upstream) => {
        const match = upstream.models?.includes(model) ? 0 : upstream.models == null ? 1 : 2;
        return match + (this.#cooldown.get(upstream.id) > now ? 3 : 0);
      };
      list = list.toSorted((a, b) => rank(a) - rank(b));
    }

    // 流式对话默认不带用量，补上 include_usage 才能记 token、算额度；客户端没要的话把用量块过滤掉再回给它
    let stripUsageChunk = false;
    if (req.method === 'POST' && subPath === '/chat/completions' && json?.stream && !json.stream_options?.include_usage) {
      json.stream_options = { ...json.stream_options, include_usage: true };
      body = Buffer.from(JSON.stringify(json));
      stripUsageChunk = true;
    }

    let preDataKeepAlive = null;
    if (getPreDataStreamState(res)) {
      preDataKeepAlive = setInterval(() => {
        if (getPreDataStreamState(res) && !res.destroyed) res.write(': keep-alive\n\n');
      }, 5_000);
      preDataKeepAlive.unref?.();
    }

    try {
      for (let i = 0; i < list.length; i++) {
        const upstream = list[i];
        // Another in-flight request may have consumed this node's remaining
        // quota after candidates were collected. Recheck immediately before send.
        if (!upstream.enabled || (!catalog && (weightOf(upstream) === 0 || this.quota.state(upstream).quotaBlocked))) continue;
        const isLast = i === list.length - 1;
        req.log?.account({ id: upstream.id, label: upstream.label });
        req.log?.request({ serviceTier: initialTier });
        let upstreamRes;
        try {
          upstreamRes = await send(upstream, req.method, subPath + (search || ''), body, headers, res);
        } catch (err) {
          if (err.aborted) throw err;
          this.#fail(upstream, 0, `连接失败：${err.message}`);
          if (!isLast) {
            req.log?.failedAttempt?.(httpError(502, `连接上游失败：${err.message}`, 'upstream_unreachable'));
            continue;
          }
          throw httpError(502, `连接上游失败：${err.message}`, 'upstream_unreachable');
        }
        if (throwOnError && upstreamRes.statusCode >= 400) {
          const raw = await readAll(upstreamRes);
          const info = parseJsonBody(raw, { embedding: subPath.replace(/\/$/, '') === '/embeddings' });
          if (info.model) req.log?.resolvedModel(info.model);
          if (info.usage) req.log?.usage(info.usage);
          if (!tier && info.serviceTier != null) req.log?.request({ serviceTier: info.serviceTier });
          const status = upstreamRes.statusCode;
          const message = errorMessage(raw.toString('utf8'), status);
          if (isFailover(status)) this.#fail(upstream, status, message, upstreamRes.headers);
          let payload;
          try { payload = JSON.parse(raw.toString('utf8')); } catch {}
          throw httpError(status, message, payload?.error?.code || (isMissingModel(raw) ? 'model_not_found' : 'upstream_error'));
        }
        if (!isLast && retryMissingModel && model && (upstreamRes.statusCode === 400 || upstreamRes.statusCode === 404)) {
          const raw = await readAll(upstreamRes);
          if ((modelDetail && upstreamRes.statusCode === 404) || isMissingModel(raw)) {
            req.log?.failedAttempt?.(httpError(upstreamRes.statusCode, errorMessage(raw.toString('utf8'), upstreamRes.statusCode), 'model_not_found'));
            continue;
          }
          // 错误体读过后仍原样交给统一响应和日志处理。
          upstreamRes = Object.assign(Readable.from([raw]), {
            statusCode: upstreamRes.statusCode, headers: upstreamRes.headers, complete: true,
          });
        }
        if (isFailover(upstreamRes.statusCode) && !isLast) {
          const text = (await readAll(upstreamRes)).toString('utf8');
          const info = parseJsonBody(Buffer.from(text), { embedding: subPath.replace(/\/$/, '') === '/embeddings' });
          if (info.model) req.log?.resolvedModel(info.model);
          if (info.usage) req.log?.usage(info.usage);
          if (!tier && info.serviceTier != null) req.log?.request({ serviceTier: info.serviceTier });
          this.#fail(upstream, upstreamRes.statusCode, errorMessage(text, upstreamRes.statusCode), upstreamRes.headers);
          req.log?.failedAttempt?.(httpError(upstreamRes.statusCode, upstream.lastError, 'upstream_error'));
          continue;
        }
        clearInterval(preDataKeepAlive);
        preDataKeepAlive = null;
        return await this.#relay(upstream, upstreamRes, res, req.log, stripUsageChunk, tier, subPath, req.apiKeyId ?? null);
      }
      throw httpError(503, '候选 API 上游的每日额度已用完或已停用', 'no_upstream');
    } finally {
      clearInterval(preDataKeepAlive);
    }
  }

  // 把上游响应原样回写给下游，同时从里面取出用量、模型和错误用于日志
  async #relay(upstream, upstreamRes, res, log, stripUsageChunk, tier, subPath, apiKeyId = null) {
    if (res.destroyed) {
      upstreamRes.destroy();
      throw Object.assign(new Error('客户端已断开'), { aborted: true, status: 499 });
    }
    const status = upstreamRes.statusCode;
    const preDataStream = getPreDataStreamState(res);
    const type = String(upstreamRes.headers['content-type'] || '');

    // 1. 最后一个 API 上游返回 429，或在已发保活 SSE 头的回退链路上返回任意 4xx/5xx：
    //    日志与冷却保留真实错误，发给下游时改写为非 429（HTTP 502 或 SSE error 帧），避免聚合网关停用整个通道。
    if (status === 429 || (preDataStream && status >= 400)) {
      const raw = await readAll(upstreamRes);
      const info = parseJsonBody(raw, { embedding: subPath.replace(/\/$/, '') === '/embeddings' });
      if (info.model) log?.resolvedModel(info.model);
      if (info.usage) log?.usage(info.usage);
      if (!tier && info.serviceTier != null) log?.request({ serviceTier: info.serviceTier });
      const err = httpError(status, info.error || errorMessage(raw.toString('utf8'), status), info.errorCode || 'upstream_error');
      log?.fail(err);
      if (isFailover(status)) this.#fail(upstream, status, err.message, upstreamRes.headers);
      if (preDataStream) {
        endPreDataSseError(res, err);
      } else {
        const out = formatDownstreamError(err);
        clearRateLimitResponseHeaders(res);
        sendJson(res, out.status, {
          error: {
            message: out.message,
            type: out.type,
            code: out.code,
          },
        });
      }
      return;
    }

    // 2. 保活 SSE 头已发出但上游未返回事件流：读取内容避免二次 writeHead 崩坏响应。
    if (preDataStream && !type.includes('text/event-stream')) {
      const raw = await readAll(upstreamRes);
      const info = parseJsonBody(raw, { embedding: subPath.replace(/\/$/, '') === '/embeddings' });
      if (info.model) log?.resolvedModel(info.model);
      if (info.usage) log?.usage(info.usage);
      const err = httpError(502, info.error || 'API 上游未返回流式事件', info.errorCode || 'invalid_upstream_response');
      log?.fail(err);
      endPreDataSseError(res, err);
      return;
    }

    if (!preDataStream) {
      const headers = {};
      for (const [k, v] of Object.entries(upstreamRes.headers)) {
        if (!DROP_RESPONSE_HEADERS.has(k)) headers[k] = v;
      }
      res.writeHead(status, headers);
    }
    const tracker = type.includes('text/event-stream') ? new SseTracker() : null;
    const filter = tracker && stripUsageChunk ? new UsageChunkFilter() : null;
    const json = !tracker && type.includes('json') ? [] : null;
    let jsonBytes = 0;
    let observedResponseId = null;
    let sanitizedRateLimitSse = false;
    const rememberResponse = (info) => {
      if (subPath.replace(/\/$/, '') !== '/responses' || !info.responseId || info.responseId === observedResponseId) return;
      observedResponseId = info.responseId;
      log?.responseId?.(info.responseId);
    };

    await new Promise((resolve, reject) => {
      const forward = (data) => {
        if (res.destroyed || !data.length) return;
        markStreamDataWritten(res);
        if (!res.write(data)) {
          upstreamRes.pause();
          res.once('drain', () => upstreamRes.resume());
        }
      };
      upstreamRes.on('data', (chunk) => {
        if (tracker) {
          const text = tracker.feed(chunk);
          // Keep observed usage/tier even if the downstream closes before EOF.
          const info = tracker.result();
          rememberResponse(info);
          if (info.output) log?.firstToken?.();
          if (info.model) log?.resolvedModel(info.model);
          if (tier) recordResponsesTier(log, tier, info.earlyTier, info.terminalTier);
          else if (info.serviceTier != null) log?.request({ serviceTier: info.serviceTier });
          if (info.usage) log?.usage(info.usage);
          if (info.error && isUpstreamRateLimitError({ status: info.errorStatus, code: info.errorCode, message: info.error })) {
            if (!sanitizedRateLimitSse) {
              sanitizedRateLimitSse = true;
              const out = formatDownstreamError({ status: info.errorStatus || 429, code: info.errorCode, message: info.error });
              const frame = subPath.replace(/\/$/, '') === '/chat/completions'
                ? `data: ${JSON.stringify({ error: { message: out.message, type: out.type, code: out.code } })}\n\ndata: [DONE]\n\n`
                : `event: error\ndata: ${JSON.stringify({ type: 'error', code: out.code, message: out.message })}\n\n`;
              forward(Buffer.from(frame));
            }
            return;
          }
          forward(filter ? filter.push(text) : chunk);
        } else {
          if (json && jsonBytes < MAX_TRACKED_JSON_BYTES) {
            json.push(chunk);
            jsonBytes += chunk.length;
          }
          forward(chunk);
        }
      });
      upstreamRes.on('end', () => {
        if (filter && !sanitizedRateLimitSse) forward(filter.flush());
        resolve();
      });
      upstreamRes.on('error', reject);
      upstreamRes.on('close', () => {
        if (!upstreamRes.complete) reject(httpError(502, '上游连接中断', 'upstream_disconnected'));
      });
      res.on('close', () => {
        if (!upstreamRes.complete) {
          upstreamRes.destroy();
          reject(Object.assign(new Error('客户端已断开'), { aborted: true, status: 499 }));
        }
      });
    });
    res.end();

    const info = tracker ? tracker.result() : json ? parseJsonBody(Buffer.concat(json), { embedding: subPath.replace(/\/$/, '') === '/embeddings' }) : {};
    rememberResponse(info);
    if (this.itemRefCache && subPath.replace(/\/$/, '') === '/responses' && info.outputItems?.length) {
      this.itemRefCache.remember(apiKeyId || 'anon', info.outputItems);
    }
    log?.resolvedModel(info.model);
    log?.usage(info.usage);
    if (info.images != null) log?.images(info.images);
    if (tier) {
      if (!tracker && status < 300 && !info.error) {
        const pending = info.responseStatus === 'queued' || info.responseStatus === 'in_progress';
        recordResponsesTier(log, tier, pending ? info.serviceTier : null, pending ? null : info.serviceTier);
      }
    } else if (info.serviceTier != null) log?.request({ serviceTier: info.serviceTier });
    if (status >= 400 || info.error) {
      const err = new Error(info.error || `上游返回 HTTP ${status}`);
      err.status = status >= 400 ? status : (info.errorStatus >= 400 ? info.errorStatus : 502);
      err.code = info.errorCode || 'upstream_error';
      log?.fail(err);
      if (isFailover(status) || isFailover(err.status)) this.#fail(upstream, status >= 400 ? status : err.status, err.message, upstreamRes.headers);
    } else {
      this.#cooldown.delete(upstream.id);
      this.#mark(upstream, 'ready', null);
    }
  }

  // 401/403 多半是 Key 失效，冷却 10 分钟；429 按 retry-after，默认 30 秒；5xx 和网络错误 15–30 秒
  #fail(record, status, message, headers = {}) {
    const retryAfter = Number(headers['retry-after']);
    const ms = status === 401 || status === 403 ? 10 * 60_000
      : status === 429 ? (retryAfter > 0 ? Math.min(retryAfter, 600) * 1000 : 30_000)
      : status >= 500 ? 15_000 : 30_000;
    this.#cooldown.set(record.id, this.now() + ms);
    this.#mark(record, status === 401 ? 'invalid' : 'error', message);
  }

  // 状态变了才写盘，正常请求不会每次都写 store.json
  #mark(record, status, error, force = false) {
    const changed = force || record.status !== status || record.lastError !== error;
    record.status = status;
    record.lastError = error;
    record.lastCheckedAt = new Date(this.now()).toISOString();
    if (changed) this.store.save();
  }
}

// /v1 之后的路径转成日志里的接口名：/chat/completions → chat.completions，/responses/resp_1/input_items → responses.input_items
export function endpointName(subPath) {
  return subPath
    .split('/')
    .filter(Boolean)
    .filter((seg, i) => i === 0 || /^[a-z_]+$/.test(seg))
    .join('.') || 'unknown';
}

function send(upstream, method, path, body, incomingHeaders, downstreamRes, timeoutMs) {
  const url = new URL(upstream.baseUrl + path);
  const headers = { authorization: `Bearer ${upstream.apiKey}`, 'accept-encoding': 'identity' };
  for (const name of FORWARD_REQUEST_HEADERS) {
    if (incomingHeaders[name]) headers[name] = incomingHeaders[name];
  }
  if (upstream.organization) headers['openai-organization'] = upstream.organization;
  if (upstream.project) headers['openai-project'] = upstream.project;
  if (method !== 'GET' && method !== 'HEAD') headers['content-length'] = body.length;
  const lib = url.protocol === 'http:' ? http : https;

  return new Promise((resolve, reject) => {
    if (downstreamRes?.destroyed) {
      return reject(Object.assign(new Error('客户端已断开'), { aborted: true, status: 499 }));
    }
    const onClose = () => {
      if (!downstreamRes.writableFinished) {
        request.destroy();
        reject(Object.assign(new Error('客户端已断开'), { aborted: true, status: 499 }));
      }
    };
    const cleanup = () => downstreamRes?.off?.('close', onClose);
    const request = lib.request(url, { method, headers, ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}) }, (response) => {
      cleanup();
      resolve(response);
    });
    request.setTimeout(IDLE_TIMEOUT_MS, () => request.destroy(new Error('上游响应超时')));
    request.on('error', (err) => {
      cleanup();
      reject(err);
    });
    // 下游在上游返回响应头之前就断开了，直接取消上游请求
    downstreamRes?.on?.('close', onClose);
    request.end(body);
  });
}

function readAll(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    res.on('data', (c) => {
      bytes += c.length;
      if (bytes > MAX_TRACKED_JSON_BYTES) return res.destroy(httpError(502, '上游响应过大', 'upstream_response_too_large'));
      chunks.push(c);
    });
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
  });
}

// 流式响应边转发边解析：Chat 的 usage 块、Responses 的 response.completed / response.failed / error 事件
class SseTracker {
  constructor() {
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.outputItems = new Map();
    this.info = { model: null, responseId: null, usage: null, serviceTier: null, earlyTier: null, terminalTier: null, error: null, errorCode: null, errorStatus: null, output: false };
  }

  // 返回这一块解码后的文本，过滤用量块时要用
  feed(chunk) {
    const text = this.decoder.write(chunk);
    this.buffer += text;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        this.#take(JSON.parse(data));
      } catch {}
    }
    return text;
  }

  #take(event) {
    if (typeof event.response?.id === 'string') this.info.responseId = event.response.id;
    this.info.output ||= isOutputEvent(event) || hasChatOutput(event);
    this.info.model ||= event.model || event.response?.model || null;
    const tier = event.response?.service_tier ?? event.service_tier;
    this.info.serviceTier = tier ?? this.info.serviceTier;
    if (event.type === 'response.created') this.info.earlyTier = tier;
    if (event.type === 'response.output_item.done' && event.item && typeof event.item.id === 'string' && event.item.id) {
      this.outputItems.set(event.item.id, event.item);
    }
    if (['response.completed', 'response.incomplete', 'response.failed'].includes(event.type)) {
      this.info.terminalTier = tier;
      if (Array.isArray(event.response?.output)) {
        for (const item of event.response.output) {
          if (item && typeof item.id === 'string' && item.id) this.outputItems.set(item.id, item);
        }
      }
    }
    const usage = toUsage(event.usage || event.response?.usage);
    if (usage) this.info.usage = usage;
    const error = event.error || (event.type === 'response.failed' ? event.response?.error : null);
    if (error) {
      this.info.error = error.message || JSON.stringify(error);
      this.info.errorCode = error.code || error.type || null;
      const rawStatus = Number.isInteger(event.status) ? event.status : (Number.isInteger(event.status_code) ? event.status_code : null);
      if (rawStatus != null) this.info.errorStatus = rawStatus;
    }
  }

  result() {
    return {
      ...this.info,
      ...(this.outputItems.size ? { outputItems: [...this.outputItems.values()] } : {}),
    };
  }
}

// 去掉网关自己要来的用量块（choices 为空、只带 usage 的那一块），其余事件原样转发
class UsageChunkFilter {
  constructor() {
    this.pending = '';
  }

  push(text) {
    this.pending += text;
    let out = '';
    let match;
    while ((match = /\r?\n\r?\n/.exec(this.pending))) {
      const end = match.index + match[0].length;
      const event = this.pending.slice(0, end);
      this.pending = this.pending.slice(end);
      if (!isUsageOnlyChunk(event)) out += event;
    }
    return Buffer.from(out);
  }

  flush() {
    const rest = this.pending;
    this.pending = '';
    return Buffer.from(rest);
  }
}

// Chat 流里第一块带内容的增量：正文、推理、拒答或工具调用
function hasChatOutput(event) {
  return Array.isArray(event.choices) && event.choices.some(({ delta } = {}) => delta && (delta.tool_calls?.length > 0
    || ['content', 'reasoning_content', 'reasoning', 'refusal'].some((key) => typeof delta[key] === 'string' && delta[key].length > 0)));
}

function isUsageOnlyChunk(event) {
  const line = event.split(/\r?\n/).find((l) => l.startsWith('data:'));
  if (!line) return false;
  try {
    const json = JSON.parse(line.slice(5));
    return Array.isArray(json.choices) && json.choices.length === 0 && json.usage != null;
  } catch {
    return false;
  }
}

function parseJsonBody(buf, options) {
  try {
    const json = JSON.parse(buf.toString('utf8'));
    // Embeddings also return `data`, so count only image-shaped entries.
    const images = Array.isArray(json.data) ? json.data.filter((item) => item &&
      (typeof item.url === 'string' || typeof item.b64_json === 'string')).length : 0;
    return {
      responseId: json.id || json.response?.id || null,
      model: json.model || json.response?.model || null,
      serviceTier: json.service_tier ?? json.response?.service_tier ?? null,
      responseStatus: json.response?.status ?? json.status ?? null,
      usage: toUsage(json.usage || json.response?.usage, options),
      images: images || null,
      error: json.error?.message || null,
      errorCode: json.error?.code || json.error?.type || null,
      outputItems: Array.isArray(json.output) ? json.output : (Array.isArray(json.response?.output) ? json.response.output : null),
    };
  } catch {
    return {};
  }
}

function clipTier(value) {
  return typeof value === 'string' ? clip(value, 20) : null;
}

function recordResponsesTier(log, tier, early, actual) {
  const next = { early: clipTier(early), actual: clipTier(actual) };
  if (tier.early === next.early && tier.actual === next.actual) return;
  Object.assign(tier, next);
  log?.request({ serviceTier: tier.actual });
  log?.diag?.({ apiUpstreamTier: { ...tier } });
}

// Chat（prompt/completion）和 Responses（input/output）两种用量格式统一成日志用的字段
function toUsage(u, { embedding = false } = {}) {
  if (!u || typeof u !== 'object') return null;
  if (u.input_tokens == null && u.prompt_tokens == null && u.output_tokens == null && u.completion_tokens == null) return null;
  return {
    inputTokens: u.input_tokens ?? u.prompt_tokens ?? null,
    cachedInputTokens: u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0,
    // Embeddings report prompt/input usage and have no generated token output.
    // Other endpoints must preserve an absent output count as unknown.
    outputTokens: u.output_tokens ?? u.completion_tokens ?? (embedding && (u.input_tokens != null || u.prompt_tokens != null) ? 0 : null),
    reasoningOutputTokens: u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? 0,
  };
}

function parseJsonRequest(req, body) {
  if (!body.length || !String(req.headers['content-type'] || '').includes('application/json')) return null;
  try {
    const json = JSON.parse(body.toString('utf8'));
    return json && typeof json === 'object' && !Array.isArray(json) ? json : null;
  } catch {
    return null;
  }
}

function errorMessage(text, status) {
  try {
    const body = JSON.parse(text);
    return body.error?.message || body.message || `HTTP ${status}`;
  } catch {
    return `HTTP ${status}${text ? `：${text.slice(0, 200)}` : ''}`;
  }
}

function isMissingModel(raw) {
  try {
    const body = JSON.parse(raw.toString('utf8'));
    const error = body.error || body;
    return ['model_not_found', 'invalid_model', 'unknown_model', 'unsupported_model'].includes(error.code)
      || /模型不存在|\bmodel\b.*\b(not found|does not exist|not exist|not supported|unsupported)\b/i.test(error.message || '');
  } catch {
    return false;
  }
}

function connectionKey(record) {
  return JSON.stringify([record.baseUrl, record.apiKey, record.organization, record.project]);
}

function weightOf(record) {
  return Number.isInteger(record.weight) && record.weight >= 0 && record.weight <= 100 ? record.weight : 1;
}

function normalizeBaseUrl(value) {
  const url = String(value || '').trim() || DEFAULT_BASE_URL;
  try {
    if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error();
  } catch {
    throw httpError(400, `Base URL 无效：${url}`);
  }
  return url.replace(/\/+$/, '');
}

function preview(key) {
  return key.length > 12 ? `${key.slice(0, 7)}…${key.slice(-4)}` : '…';
}
