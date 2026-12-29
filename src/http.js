const STREAM_STATE = Symbol('gptprovider.sseStreamState');

const UPSTREAM_RATE_LIMIT_CODES = new Set([
  'usage_limit_reached',
  'usage_limit_exceeded',
  'usageLimitExceeded',
  'rate_limit_exceeded',
  'rateLimitExceeded',
  'sessionBudgetExceeded',
  'image_usage_limit_exceeded',
  'usage_not_included',
]);
const RATE_LIMIT_MESSAGE_RE = /\b(?:usage[_ ]limit|rate[_ ]limit|too many requests|quota exceeded|exceeded your current quota)\b/i;
const RATE_LIMIT_RESPONSE_HEADERS = [
  'retry-after',
  'x-codex-primary-used-percent',
  'x-codex-primary-window-minutes',
  'x-codex-primary-reset-at',
  'x-codex-secondary-used-percent',
  'x-codex-secondary-window-minutes',
  'x-codex-secondary-reset-at',
];

export const DOWNSTREAM_RATE_LIMIT_STATUS = 502;
export const DOWNSTREAM_RATE_LIMIT_CODE = 'upstream_unavailable';
export const DOWNSTREAM_RATE_LIMIT_MESSAGE = '上游节点当前暂时不可用，请稍后重试';

export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

// 响应是否还允许换账号或改用 API 上游重试：
// 1. 还没发响应头时可以重试；
// 2. 仅因 DeferredStream 15s 保活提前发了 200 text/event-stream 头（期间只写了 SSE 注释、没写出任何事件数据）时，
//    客户端尚未收到任何语义事件，仍可无缝在同一条 SSE 流上换号或转给 API 上游。
export function canRetryStream(res) {
  if (!res || res.destroyed) return false;
  if (!res.headersSent) return true;
  const state = res[STREAM_STATE];
  return Boolean(state?.committed && !state.dataWritten);
}

export function getPreDataStreamState(res) {
  if (!res || res.destroyed || !res.headersSent) return null;
  const state = res[STREAM_STATE];
  return state?.committed && !state.dataWritten ? state : null;
}

export function markStreamDataWritten(res) {
  const state = res?.[STREAM_STATE];
  if (state) state.dataWritten = true;
}

// 判断是否为上游账号/API 节点触发的 429 / 额度用尽 / 限流错误（不含下游 API Key 自身的月度额度限制）。
export function isUpstreamRateLimitError(err) {
  if (!err || err.downstreamQuota) return false;
  if (err.status === 429 || err.upstreamStatus === 429 || err.usageLimitReached === true) return true;
  if (typeof err.code === 'string' && UPSTREAM_RATE_LIMIT_CODES.has(err.code)) return true;
  if (typeof err.type === 'string' && UPSTREAM_RATE_LIMIT_CODES.has(err.type)) return true;
  if (typeof err.message === 'string' && RATE_LIMIT_MESSAGE_RE.test(err.message)) return true;
  return false;
}

// 面向下游调用方（如 sub2api 聚合网关）的错误规范化：
// 内部日志、告警和账号冷却仍保留真实的 429 / usage_limit_reached；
// 发给下游时将上游 429/额度耗尽改写为非 429 的 502 upstream_unavailable，避免聚合网关把整个服务渠道误判限流并停用。
export function formatDownstreamError(err) {
  if (isUpstreamRateLimitError(err)) {
    return {
      status: DOWNSTREAM_RATE_LIMIT_STATUS,
      type: 'server_error',
      code: DOWNSTREAM_RATE_LIMIT_CODE,
      message: DOWNSTREAM_RATE_LIMIT_MESSAGE,
      suppressRetryAfter: true,
      remapped: true,
    };
  }
  const status = err?.status || 500;
  return {
    status,
    type: err?.type || (status >= 500 ? 'server_error' : 'invalid_request_error'),
    code: err?.code || null,
    message: err?.message || '请求失败',
    ...(err?.param !== undefined ? { param: err.param } : {}),
    ...(err?.details ? { details: err.details } : {}),
    suppressRetryAfter: false,
    remapped: false,
  };
}

export function clearRateLimitResponseHeaders(res) {
  if (!res || res.headersSent || typeof res.removeHeader !== 'function') return;
  for (const name of RATE_LIMIT_RESPONSE_HEADERS) {
    try { res.removeHeader(name); } catch {}
  }
}

export function endPreDataSseError(res, err) {
  if (!res || res.destroyed) return;
  const state = res[STREAM_STATE];
  const out = formatDownstreamError(err);
  markStreamDataWritten(res);
  if (state?.kind === 'chat') {
    res.end(`data: ${JSON.stringify({ error: { message: out.message, type: out.type, code: out.code } })}\n\ndata: [DONE]\n\n`);
    return;
  }
  res.end(`event: error\ndata: ${JSON.stringify({ type: 'error', code: out.code, message: out.message })}\n\n`);
}

// 流式响应先不写响应头：开头不含内容的事件（role 块、response.created 等）先攒着，
// 等第一段真正的输出、或等了 holdMs 还没有输出时先发 200 SSE 响应头保活。
// 只要还没向客户端写出任何真实 SSE 事件（dataWritten 为 false），失败时仍可换账号或交给 API 上游重试（见 failover.js）。
export class DeferredStream {
  constructor(res, headers, { holdMs = 15_000, onCommit = null, sseKind = 'responses' } = {}) {
    this.res = res;
    this.headers = headers;
    this.pending = [];
    const existing = res[STREAM_STATE];
    this.state = existing || (res[STREAM_STATE] = {
      kind: sseKind,
      committed: Boolean(res.headersSent),
      dataWritten: Boolean(res.headersSent),
    });
    if (sseKind) this.state.kind = sseKind;
    this.committed = Boolean(res.headersSent || this.state.committed);
    this.dataWritten = Boolean(this.state.dataWritten);
    this.onCommit = onCommit;
    if (this.committed) {
      this.timer = null;
      this.onCommit?.();
    } else {
      // 迟迟不发响应头，客户端或反向代理可能按超时断开；到期只提交响应头用于注释保活，不提前刷出开场事件。
      this.timer = setTimeout(() => this.commitHeaders(), holdMs);
      this.timer.unref?.();
    }
  }

  // 不含内容的开头事件：已经开始输出就直接写，否则先攒着
  hold(chunk) {
    if (this.dataWritten) return this.write(chunk);
    this.pending.push(chunk);
    return true;
  }

  write(chunk) {
    this.commit();
    this.dataWritten = true;
    this.state.dataWritten = true;
    return this.res.write(chunk);
  }

  // 仅写 SSE 注释保活（例如 `: keep-alive\n\n`），不算已向客户端发送事件数据。
  writeComment(chunk) {
    if (!this.committed || this.res.destroyed) return true;
    return this.res.write(chunk);
  }

  // 丢弃尚未发给客户端的开场缓存事件（用于同连接或跨节点重试前清理）。
  discardPending() {
    this.pending.length = 0;
  }

  commitHeaders() {
    if (this.committed || this.res.destroyed) return;
    this.committed = true;
    this.state.committed = true;
    clearTimeout(this.timer);
    if (!this.res.headersSent) this.res.writeHead(200, this.headers);
    this.onCommit?.();
  }

  commit() {
    if (this.res.destroyed) return;
    this.commitHeaders();
    if (this.pending.length > 0) {
      this.dataWritten = true;
      this.state.dataWritten = true;
      for (const chunk of this.pending.splice(0)) this.res.write(chunk);
    }
  }

  // 请求结束（成功或失败）都要调用；还没开始输出就失败时，攒着的内容直接丢掉
  close() {
    clearTimeout(this.timer);
  }
}
