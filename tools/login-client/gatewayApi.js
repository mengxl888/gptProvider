// 远端 gptProvider 管理接口客户端（支持跨电脑访问）。

export class GatewayApiClient {
  constructor({ baseUrl, adminToken, fetchImpl = fetch } = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.adminToken = String(adminToken || '').trim();
    this.fetch = fetchImpl;
  }

  async #request(method, apiPath, body = undefined, { timeoutMs = 60_000 } = {}) {
    if (!this.baseUrl) throw new Error('请先填写远端 gptProvider 服务地址');
    if (!this.adminToken) throw new Error('请先填写远端 gptProvider 管理口令');

    const url = `${this.baseUrl}${apiPath}`;
    const headers = {
      authorization: `Bearer ${this.adminToken}`,
      accept: 'application/json',
    };
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json; charset=utf-8';
      payload = JSON.stringify(body);
    }

    let res;
    try {
      res = await this.fetch(url, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Error(`无法连接远端 gptProvider（${this.baseUrl}）：${err?.message || err}`);
    }

    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }

    if (!res.ok) {
      const msg = data?.error?.message || data?.message || data?.raw || `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.code = data?.error?.code || null;
      throw err;
    }
    return data;
  }

  async getState() {
    return this.#request('GET', '/admin/api/state', undefined, { timeoutMs: 15_000 });
  }

  async startPipelineLogin({ email, label, proxy, proxyProtocol = 'socks5', onDuplicate = 'update' }) {
    return this.#request('POST', '/admin/api/accounts/pipeline/start', {
      email,
      label,
      proxy,
      proxyProtocol,
      onDuplicate,
    }, { timeoutMs: 45_000 });
  }

  async submitLoginCallback(accountId, { callbackUrl, dedupeByEmail = true, onDuplicate = 'update' }) {
    return this.#request('POST', `/admin/api/accounts/${encodeURIComponent(accountId)}/login-callback`, {
      callbackUrl,
      dedupeByEmail,
      onDuplicate,
    }, { timeoutMs: 45_000 });
  }

  async abortPipelineLogin(accountId, { cleanupIfNew = true } = {}) {
    return this.#request('POST', `/admin/api/accounts/${encodeURIComponent(accountId)}/pipeline-abort`, {
      cleanupIfNew,
    }, { timeoutMs: 15_000 });
  }

  async exportAccount(accountId) {
    return this.#request('GET', `/admin/api/accounts/${encodeURIComponent(accountId)}/export`, undefined, { timeoutMs: 15_000 });
  }

  async importBatch(items, { onDuplicate = 'update', proxyProtocol = 'socks5' } = {}) {
    return this.#request('POST', '/admin/api/accounts/import-batch', {
      items,
      onDuplicate,
      proxyProtocol,
    }, { timeoutMs: 120_000 });
  }
}

export function normalizeBaseUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) return `http://${trimmed}`;
  return trimmed;
}
