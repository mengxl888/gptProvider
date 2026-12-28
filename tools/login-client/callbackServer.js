// 本机临时 OAuth 回调捕获器：监听 127.0.0.1:<port>（通常为 1455），
// 浏览器完成 ChatGPT OAuth 授权跳转后秒级捕获完整回调 URL 并回传给流水线。

import http from 'node:http';

const DEFAULT_CALLBACK_PORT = 1455;
const DEFAULT_CALLBACK_PATH = '/auth/callback';

function isLoopback(host) {
  const h = String(host || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

export function parseExpectedOAuthCallback(authUrl) {
  const fallback = { port: DEFAULT_CALLBACK_PORT, pathname: DEFAULT_CALLBACK_PATH, state: null };
  if (typeof authUrl !== 'string' || !authUrl.trim()) return fallback;
  let parsed;
  try {
    parsed = new URL(authUrl);
  } catch {
    return fallback;
  }
  const state = parsed.searchParams.get('state') || null;
  const redirectUri = parsed.searchParams.get('redirect_uri');
  if (!redirectUri) return { ...fallback, state };
  try {
    const redirect = new URL(redirectUri);
    const port = Number(redirect.port || (redirect.protocol === 'http:' ? 80 : 0));
    if (redirect.protocol === 'http:' && isLoopback(redirect.hostname) && Number.isInteger(port) && port >= 1 && port <= 65535) {
      return { port, pathname: redirect.pathname || DEFAULT_CALLBACK_PATH, state };
    }
  } catch {}
  return { ...fallback, state };
}

function buildCallbackResultHtml({ oauthError, oauthErrorDesc, keepBrowserOpen }) {
  const title = oauthError
    ? 'OAuth 返回错误'
    : (keepBrowserOpen ? 'OAuth 授权回调已捕获（常驻模式）' : 'OAuth 授权回调已捕获');
  const desc = oauthError
    ? (oauthErrorDesc || oauthError)
    : (keepBrowserOpen
        ? '正在将授权回调提交到远端 gptProvider 并自动去重导入。当前为常驻浏览器模式，本窗口不会自动关闭，可回到登录客户端查看结果或手动关闭窗口。'
        : '正在将授权回调提交到远端 gptProvider 并自动去重导入，本窗口即将自动关闭…');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title></head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">
<div style="text-align:center;max-width:480px;padding:32px;background:#1e293b;border-radius:14px;box-shadow:0 12px 32px rgba(0,0,0,.35)">
<h2 style="margin:0 0 10px;color:${oauthError ? '#f87171' : '#34d399'}">${title}</h2>
<p style="margin:0;color:#94a3b8;line-height:1.6">${desc}</p>
</div></body></html>`;
}

// 共享多路复用 OAuth 回调路由中心：
// 同一本机端口（通常 127.0.0.1:1455）可同时服务多个常驻浏览器登录与正常流水线任务，按 OAuth state 精确分派回调；
// 当某端口下全部等待中的登录都完成或关闭时，自动释放该端口。
export function createCallbackHub() {
  const ports = new Map(); // port -> { server, waiters: Set<entry>, closing: boolean }
  const closingPorts = new Map(); // port -> Promise<void>

  function closePortRecord(port, record) {
    if (record.closing) return closingPorts.get(port) || Promise.resolve();
    record.closing = true;
    if (ports.get(port) === record) ports.delete(port);
    const p = new Promise((resolve) => {
      try { record.server?.closeIdleConnections?.(); } catch {}
      try { record.server?.close(() => resolve()); } catch { resolve(); }
    }).finally(() => {
      if (closingPorts.get(port) === p) closingPorts.delete(port);
    });
    closingPorts.set(port, p);
    return p;
  }

  async function ensurePortServer(port) {
    const existing = ports.get(port);
    if (existing && !existing.closing) return existing;
    const pendingClose = closingPorts.get(port);
    if (pendingClose) await pendingClose;
    const afterClose = ports.get(port);
    if (afterClose && !afterClose.closing) return afterClose;

    const record = { server: null, waiters: new Set(), closing: false };
    const server = http.createServer((req, res) => {
      const host = req.headers.host || `localhost:${port}`;
      const fullUrl = `http://${host}${req.url || '/'}`;
      let parsed;
      try {
        parsed = new URL(fullUrl);
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
        res.end('Invalid URL');
        return;
      }

      const activeForPath = [...record.waiters].filter((w) => !w.settled && w.pathname === parsed.pathname);
      if (activeForPath.length === 0) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
        res.end('Waiting for OAuth callback...');
        return;
      }

      const code = parsed.searchParams.get('code');
      const oauthError = parsed.searchParams.get('error');
      const oauthErrorDesc = parsed.searchParams.get('error_description');
      const state = parsed.searchParams.get('state');

      if (!code && !oauthError) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
        res.end('Missing OAuth code');
        return;
      }

      const matched = activeForPath.find((w) => w.expectedState && state && w.expectedState === state)
        || activeForPath.find((w) => !w.expectedState);
      if (!matched) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
        res.end('<html><body style="font-family:sans-serif;padding:32px"><h3>State 校验不匹配</h3><p>这可能是旧的登录回调，请回到最新打开的登录窗口完成授权，或在客户端点击「重新发起授权」。</p></body></html>');
        return;
      }

      const canonicalCallbackUrl = `http://localhost:${port}${parsed.pathname}${parsed.search}`;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
      res.end(buildCallbackResultHtml({
        oauthError,
        oauthErrorDesc,
        keepBrowserOpen: matched.keepBrowserOpen,
      }));

      matched.settled = true;
      record.waiters.delete(matched);
      matched.resolve({
        callbackUrl: canonicalCallbackUrl,
        code,
        state,
        hasError: Boolean(oauthError),
        error: oauthError || null,
        errorDescription: oauthErrorDesc || null,
      });
      if (record.waiters.size === 0) {
        closePortRecord(port, record);
      }
    });

    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (err) {
      if (err?.code === 'EADDRINUSE') {
        throw new Error(`本机 127.0.0.1:${port} 端口已被占用（例如本机运行了 Codex 或其他回调服务），请释放该端口后重试`);
      }
      throw err;
    }

    record.server = server;
    ports.set(port, record);
    return record;
  }

  return {
    async register({
      port = DEFAULT_CALLBACK_PORT,
      pathname = DEFAULT_CALLBACK_PATH,
      expectedState = null,
      keepBrowserOpen = false,
    } = {}) {
      const record = await ensurePortServer(port);
      let resolveCb;
      let rejectCb;
      const promise = new Promise((resolve, reject) => {
        resolveCb = resolve;
        rejectCb = reject;
      });
      const entry = {
        pathname,
        expectedState,
        keepBrowserOpen: Boolean(keepBrowserOpen),
        settled: false,
        resolve: resolveCb,
        reject: rejectCb,
      };
      record.waiters.add(entry);

      return {
        port,
        pathname,
        expectedState,
        setKeepBrowserOpen(val) {
          entry.keepBrowserOpen = Boolean(val);
        },
        waitForCallback(signal = null) {
          if (!signal) return promise;
          if (signal.aborted) return Promise.reject(signal.reason || new Error('已取消等待回调'));
          return new Promise((resolve, reject) => {
            const onAbort = () => reject(signal.reason || new Error('已取消等待回调'));
            signal.addEventListener('abort', onAbort, { once: true });
            promise.then(
              (val) => {
                signal.removeEventListener('abort', onAbort);
                resolve(val);
              },
              (err) => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
              },
            );
          });
        },
        close() {
          record.waiters.delete(entry);
          if (!entry.settled) {
            entry.settled = true;
            entry.reject(new Error('回调监听已关闭'));
            promise.catch(() => {});
          }
          if (record.waiters.size === 0) {
            return closePortRecord(port, record);
          }
          return Promise.resolve();
        },
      };
    },
    activeCount(port = null) {
      if (port != null) return ports.get(port)?.waiters.size || 0;
      let total = 0;
      for (const r of ports.values()) total += r.waiters.size;
      return total;
    },
    async closeAll() {
      const closing = [...closingPorts.values()];
      for (const [port, record] of [...ports.entries()]) {
        for (const entry of [...record.waiters]) {
          record.waiters.delete(entry);
          if (!entry.settled) {
            entry.settled = true;
            entry.reject(new Error('回调监听已关闭'));
          }
        }
        closing.push(closePortRecord(port, record));
      }
      await Promise.all(closing);
    },
  };
}

export async function startLocalCallbackServer({ port = DEFAULT_CALLBACK_PORT, pathname = DEFAULT_CALLBACK_PATH, expectedState = null, keepBrowserOpen = false } = {}) {
  const hub = createCallbackHub();
  return hub.register({ port, pathname, expectedState, keepBrowserOpen });
}
