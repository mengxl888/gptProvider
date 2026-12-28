// 远端 gptProvider 管理接口客户端（支持跨电脑访问）。
// 兼容新旧两代远端 gptProvider：
//   - 新版（含 /pipeline/start、/pipeline-abort、/import-batch）：直接走服务端原子去重接口。
//   - 旧版（如未升级的 v1.7.12，新接口返回 404 未知接口）：自动无缝降级到标准管理接口
//     （/state + /accounts + PATCH /accounts/:id + /login + /login-callback + /cancel-login + DELETE），
//     同样支持按邮箱去重，无需先升级远端即可立刻使用。

import { maskProxyUrl, normalizeProxyUrl, parseProxyUrl } from './proxyBridge.js';

function normalizeEmail(email) {
  return typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null;
}

function findAccountByEmail(accounts, email, { excludeId = null } = {}) {
  const norm = normalizeEmail(email);
  if (!norm || !Array.isArray(accounts)) return null;
  const matches = accounts.filter((a) => a && a.id !== excludeId && normalizeEmail(a.email) === norm);
  if (!matches.length) return null;
  return matches.find((a) => a.status === 'ready') || matches[0];
}

function isUnknownRouteError(err) {
  return err?.status === 404 && /未知接口|not found/i.test(String(err?.message || ''));
}

function wrapLegacyImportBundle(item) {
  if (item && typeof item === 'object' && item.format === 'gptprovider-codex-account' && item.version === 1) {
    return item;
  }
  const auth = item && typeof item === 'object' && item.auth && typeof item.auth === 'object' ? item.auth : item;
  const account = item && typeof item === 'object' && item.account && typeof item.account === 'object'
    ? item.account
    : { label: '导入账号', enabled: true, weight: 1 };
  return {
    format: 'gptprovider-codex-account',
    version: 1,
    account,
    auth,
  };
}

export class GatewayApiClient {
  constructor({ baseUrl, adminToken, fetchImpl = fetch } = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.adminToken = String(adminToken || '').trim();
    this.fetch = fetchImpl;
  }

  async #request(method, apiPath, body = undefined, { timeoutMs = 60_000, signal = null } = {}) {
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

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([timeoutSignal, signal])
      : (signal || timeoutSignal);

    let res;
    try {
      res = await this.fetch(url, {
        method,
        headers,
        body: payload,
        signal: combinedSignal,
      });
    } catch (err) {
      if (signal?.aborted) throw signal.reason || err;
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

  async #testProxyOnce(canonicalProxy, proxyProtocol, { signal = null } = {}) {
    try {
      const data = await this.#request('POST', '/admin/api/accounts/proxy-test', {
        proxy: canonicalProxy,
        proxyProtocol,
      }, { timeoutMs: 22_000, signal });
      return data?.check || null;
    } catch (err) {
      if (isUnknownRouteError(err)) {
        err.code = 'remote_proxy_test_unsupported';
      }
      throw err;
    }
  }

  async testProxy({ proxy, proxyProtocol = 'socks5', autoDetectProtocol = true, signal = null } = {}) {
    const canonical = normalizeProxyUrl(proxy, { defaultProtocol: proxyProtocol });
    if (!canonical) throw new Error('请先填写代理地址');
    const originalProto = parseProxyUrl(canonical).protocol;
    const isSocks5 = originalProto === 'socks5' || originalProto === 'socks5h';

    const formatResult = (check, resolvedUrl, autoSwitchedFrom = null) => {
      const resolvedProto = parseProxyUrl(resolvedUrl).protocol;
      return {
        ok: Boolean(check?.ok),
        via: 'remote',
        proxy: check?.proxy?.masked || maskProxyUrl(resolvedUrl),
        resolvedProxyUrl: resolvedUrl,
        detectedProtocol: check?.proxy?.protocol || resolvedProto,
        ...(autoSwitchedFrom ? { autoSwitchedFrom } : {}),
        ip: check?.ip || null,
        loc: check?.loc || null,
        colo: check?.colo || null,
        latencyMs: check?.latencyMs ?? null,
        ...(check?.ok ? {} : { error: check?.error || '远端代理检测失败' }),
      };
    };

    const first = await this.#testProxyOnce(canonical, originalProto, { signal });
    if (first?.ok) return formatResult(first, canonical);
    if (signal?.aborted) throw signal.reason || new Error('代理检测已取消');

    let firstErr = first?.error || '远端代理检测失败';
    if (autoDetectProtocol && isSocks5 && /超时|HTTP 代理|协议不匹配|非 SOCKS5|407/i.test(firstErr)) {
      const altHttp = canonical.replace(/^socks5h?:\/\//i, 'http://');
      try {
        const alt = await this.#testProxyOnce(altHttp, 'http', { signal });
        if (alt?.ok) return formatResult(alt, altHttp, originalProto);
        if (alt?.error && /407/.test(alt.error)) firstErr = alt.error;
      } catch (altErr) {
        if (signal?.aborted) throw altErr;
      }
    } else if (autoDetectProtocol && originalProto === 'http' && /无效响应|SOCKS5|超时|关闭|断开|HTTP 400/i.test(firstErr)) {
      const altSocks = canonical.replace(/^http:\/\//i, 'socks5://');
      try {
        const alt = await this.#testProxyOnce(altSocks, 'socks5', { signal });
        if (alt?.ok) return formatResult(alt, altSocks, originalProto);
        if (/HTTP 400/i.test(firstErr) && alt?.error && /认证失败|用户名或密码/.test(alt.error)) {
          firstErr = `${alt.error}（HTTP CONNECT 返回 400，请核对代理密码是否正确）`;
        }
      } catch (altErr) {
        if (signal?.aborted) throw altErr;
      }
    }

    return formatResult({ ...(first || {}), ok: false, error: firstErr }, canonical);
  }

  async startPipelineLogin({ email, label, proxy, proxyProtocol = 'socks5', onDuplicate = 'update' }) {
    try {
      return await this.#request('POST', '/admin/api/accounts/pipeline/start', {
        email,
        label,
        proxy,
        proxyProtocol,
        onDuplicate,
      }, { timeoutMs: 45_000 });
    } catch (err) {
      if (!isUnknownRouteError(err)) throw err;
      return this.#startLegacyPipelineLogin({ email, label, proxy, proxyProtocol, onDuplicate });
    }
  }

  async #startLegacyPipelineLogin({ email, label, proxy, proxyProtocol = 'socks5', onDuplicate = 'update' }) {
    const state = await this.getState();
    const accounts = Array.isArray(state?.accounts) ? state.accounts : [];
    const existing = onDuplicate === 'create' ? null : findAccountByEmail(accounts, email);

    if (existing) {
      if (onDuplicate === 'skip') {
        return {
          ok: true,
          action: 'skipped',
          targetAction: 'skip',
          deduplicated: true,
          isNew: false,
          account: existing,
          login: null,
          legacyFallback: true,
        };
      }
      const patch = {};
      if (proxy) {
        patch.proxy = proxy;
        patch.proxyProtocol = proxyProtocol;
      }
      if (typeof label === 'string' && label.trim()) patch.label = label.trim();
      let updatedAccount = existing;
      if (Object.keys(patch).length > 0) {
        const patched = await this.#request('PATCH', `/admin/api/accounts/${encodeURIComponent(existing.id)}`, patch, { timeoutMs: 20_000 });
        if (patched?.account) updatedAccount = patched.account;
      }
      const started = await this.#request('POST', `/admin/api/accounts/${encodeURIComponent(existing.id)}/login`, {
        method: 'browser',
      }, { timeoutMs: 45_000 });
      return {
        ok: true,
        action: 'login',
        targetAction: 'update',
        deduplicated: false,
        isNew: false,
        account: updatedAccount,
        login: started.login,
        legacyFallback: true,
      };
    }

    const created = await this.#request('POST', '/admin/api/accounts', {
      label: (typeof label === 'string' && label.trim()) || normalizeEmail(email) || '',
      method: 'browser',
      ...(proxy ? { proxy, proxyProtocol } : {}),
    }, { timeoutMs: 45_000 });
    return {
      ok: true,
      action: 'login',
      targetAction: 'create',
      deduplicated: false,
      isNew: true,
      account: created.account,
      login: created.login,
      legacyFallback: true,
    };
  }

  async submitLoginCallback(accountId, {
    callbackUrl,
    dedupeByEmail = true,
    onDuplicate = 'update',
    isNew = true,
  }) {
    const done = await this.#request('POST', `/admin/api/accounts/${encodeURIComponent(accountId)}/login-callback`, {
      callbackUrl,
      dedupeByEmail,
      onDuplicate,
    }, { timeoutMs: 45_000 });

    // 如果远端是新版，响应已经包含服务端原子去重后的 action 字段，直接返回。
    if (done?.action || !dedupeByEmail || onDuplicate === 'create' || !done?.account?.email) {
      return done;
    }

    // 兼容旧版 v1.7.12：客户端侧二次按实际登录邮箱去重。
    const state = await this.getState().catch(() => null);
    const other = findAccountByEmail(state?.accounts, done.account.email, { excludeId: accountId });
    if (!other) {
      return { ...done, action: isNew ? 'created' : 'updated', deduplicated: false };
    }

    if (onDuplicate === 'skip') {
      if (isNew) {
        await this.#request('DELETE', `/admin/api/accounts/${encodeURIComponent(accountId)}`, undefined, { timeoutMs: 15_000 }).catch(() => {});
      }
      return { ok: true, action: 'skipped', deduplicated: true, account: other };
    }

    // onDuplicate === 'update' 且旧版新建了重复邮箱：保留刚登录成功的新账号，把老重复账号替换为新账号。
    if (state?.activeAccountId === other.id) {
      await this.#request('POST', `/admin/api/accounts/${encodeURIComponent(accountId)}/activate`, {}, { timeoutMs: 15_000 }).catch(() => {});
    }
    await this.#request('DELETE', `/admin/api/accounts/${encodeURIComponent(other.id)}`, undefined, { timeoutMs: 15_000 }).catch(() => {});
    return { ok: true, action: 'updated', deduplicated: true, account: done.account };
  }

  async abortPipelineLogin(accountId, { cleanupIfNew = true } = {}) {
    try {
      return await this.#request('POST', `/admin/api/accounts/${encodeURIComponent(accountId)}/pipeline-abort`, {
        cleanupIfNew,
      }, { timeoutMs: 15_000 });
    } catch (err) {
      if (!isUnknownRouteError(err)) throw err;
      await this.#request('POST', `/admin/api/accounts/${encodeURIComponent(accountId)}/cancel-login`, {}, { timeoutMs: 15_000 }).catch(() => {});
      if (cleanupIfNew) {
        const state = await this.getState().catch(() => null);
        const cur = state?.accounts?.find((a) => a.id === accountId);
        if (cur && cur.status !== 'ready') {
          await this.#request('DELETE', `/admin/api/accounts/${encodeURIComponent(accountId)}`, undefined, { timeoutMs: 15_000 }).catch(() => {});
          return { ok: true, removed: true, legacyFallback: true };
        }
      }
      return { ok: true, removed: false, legacyFallback: true };
    }
  }

  async exportAccount(accountId) {
    return this.#request('GET', `/admin/api/accounts/${encodeURIComponent(accountId)}/export`, undefined, { timeoutMs: 15_000 });
  }

  async importBatch(items, { onDuplicate = 'update', proxyProtocol = 'socks5' } = {}) {
    try {
      return await this.#request('POST', '/admin/api/accounts/import-batch', {
        items,
        onDuplicate,
        proxyProtocol,
      }, { timeoutMs: 120_000 });
    } catch (err) {
      if (!isUnknownRouteError(err)) throw err;
      return this.#importBatchLegacy(items, { onDuplicate });
    }
  }

  async #importBatchLegacy(items, { onDuplicate = 'update' } = {}) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('批量导入需要至少 1 条账号数据');
    }
    const summary = { total: items.length, created: 0, updated: 0, skipped: 0, failed: 0 };
    const results = [];
    for (let i = 0; i < items.length; i += 1) {
      try {
        const bundle = wrapLegacyImportBundle(items[i]);
        const stateBefore = await this.getState().catch(() => null);
        const preEmail = normalizeEmail(bundle?.account?.email);
        const preExisting = onDuplicate === 'skip' && preEmail
          ? findAccountByEmail(stateBefore?.accounts, preEmail)
          : null;
        if (preExisting) {
          summary.skipped += 1;
          results.push({ index: i, ok: true, action: 'skipped', deduplicated: true, accountId: preExisting.id, email: preExisting.email, label: preExisting.label });
          continue;
        }
        const imported = await this.#request('POST', '/admin/api/accounts/import', bundle, { timeoutMs: 45_000 });
        const acc = imported?.account;
        const dup = onDuplicate === 'create'
          ? null
          : findAccountByEmail(stateBefore?.accounts, acc?.email, { excludeId: acc?.id });
        if (dup && onDuplicate === 'skip') {
          await this.#request('DELETE', `/admin/api/accounts/${encodeURIComponent(acc.id)}`, undefined, { timeoutMs: 15_000 }).catch(() => {});
          summary.skipped += 1;
          results.push({ index: i, ok: true, action: 'skipped', deduplicated: true, accountId: dup.id, email: dup.email, label: dup.label });
        } else if (dup && onDuplicate === 'update') {
          if (stateBefore?.activeAccountId === dup.id) {
            await this.#request('POST', `/admin/api/accounts/${encodeURIComponent(acc.id)}/activate`, {}, { timeoutMs: 15_000 }).catch(() => {});
          }
          await this.#request('DELETE', `/admin/api/accounts/${encodeURIComponent(dup.id)}`, undefined, { timeoutMs: 15_000 }).catch(() => {});
          summary.updated += 1;
          results.push({ index: i, ok: true, action: 'updated', deduplicated: true, accountId: acc.id, email: acc.email, label: acc.label });
        } else {
          summary.created += 1;
          results.push({ index: i, ok: true, action: 'created', deduplicated: false, accountId: acc?.id || null, email: acc?.email || null, label: acc?.label || null });
        }
      } catch (itemErr) {
        summary.failed += 1;
        results.push({ index: i, ok: false, action: 'failed', deduplicated: false, error: itemErr?.message || String(itemErr) });
      }
    }
    return { ok: true, summary, results, legacyFallback: true };
  }
}

export function normalizeBaseUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) return `http://${trimmed}`;
  return trimmed;
}
