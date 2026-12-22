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

export async function startLocalCallbackServer({ port = DEFAULT_CALLBACK_PORT, pathname = DEFAULT_CALLBACK_PATH, expectedState = null } = {}) {
  let settled = false;
  let resolveCallback;
  let rejectCallback;
  const callbackPromise = new Promise((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  const server = http.createServer((req, res) => {
    const host = req.headers.host || `localhost:${port}`;
    const fullUrl = `http://${host}${req.url || '/'}`;
    let parsed;
    try {
      parsed = new URL(fullUrl);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Invalid URL');
      return;
    }

    if (parsed.pathname !== pathname) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Waiting for OAuth callback...');
      return;
    }

    const code = parsed.searchParams.get('code');
    const oauthError = parsed.searchParams.get('error');
    const oauthErrorDesc = parsed.searchParams.get('error_description');
    const state = parsed.searchParams.get('state');

    if (!code && !oauthError) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Missing OAuth code');
      return;
    }
    if (expectedState && state !== expectedState) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body style="font-family:sans-serif;padding:32px"><h3>State 校验不匹配</h3><p>这可能是旧的登录回调，请回到最新打开的登录窗口完成授权。</p></body></html>');
      return;
    }

    const canonicalCallbackUrl = `http://localhost:${port}${parsed.pathname}${parsed.search}`;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>授权回调已捕获</title></head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">
<div style="text-align:center;max-width:460px;padding:32px;background:#1e293b;border-radius:14px;box-shadow:0 12px 32px rgba(0,0,0,.35)">
<h2 style="margin:0 0 10px;color:${oauthError ? '#f87171' : '#34d399'}">${oauthError ? 'OAuth 返回错误' : 'OAuth 授权回调已捕获'}</h2>
<p style="margin:0;color:#94a3b8;line-height:1.6">${oauthError ? (oauthErrorDesc || oauthError) : '正在将授权回调提交到远端 gptProvider 并自动去重导入，本窗口即将自动关闭…'}</p>
</div></body></html>`);

    if (!settled) {
      settled = true;
      resolveCallback({
        callbackUrl: canonicalCallbackUrl,
        code,
        state,
        hasError: Boolean(oauthError),
        error: oauthError || null,
        errorDescription: oauthErrorDesc || null,
      });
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

  return {
    port,
    pathname,
    waitForCallback(signal = null) {
      if (!signal) return callbackPromise;
      if (signal.aborted) return Promise.reject(signal.reason || new Error('已取消等待回调'));
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason || new Error('已取消等待回调'));
        signal.addEventListener('abort', onAbort, { once: true });
        callbackPromise.then(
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
      if (!settled) {
        settled = true;
        rejectCallback(new Error('回调监听已关闭'));
        callbackPromise.catch(() => {});
      }
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
