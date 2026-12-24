// 受管理口令鉴权的远端代理中转隧道（HTTP Upgrade: gptprovider-proxy-tunnel）。
// 供异地运行的 login-client 在本机无法直连海外住宅代理（例如被本地 TUN 规则或国内直连网络拦截）时，
// 经由目标 gptProvider 服务器将本地浏览器 OAuth 登录流量透明转发至账号专属代理，保持登录与运行出口 IP 一致。

import net from 'node:net';

import { connectThroughProxy, normalizeProxyUrl, parseProxyUrl } from './proxy.js';

export const PROXY_TUNNEL_PATH = '/admin/api/accounts/proxy-tunnel';
export const PROXY_TUNNEL_PROTOCOL = 'gptprovider-proxy-tunnel';
const DEFAULT_TUNNEL_TIMEOUT_MS = 15_000;

function writeHttpRejection(socket, status, reason, message) {
  if (socket.destroyed) return;
  const payload = JSON.stringify({ error: { message, type: 'invalid_request_error' } });
  const bytes = Buffer.byteLength(payload, 'utf8');
  try {
    socket.end(
      `HTTP/1.1 ${status} ${reason}\r\n`
      + 'Content-Type: application/json; charset=utf-8\r\n'
      + `Content-Length: ${bytes}\r\n`
      + 'Connection: close\r\n\r\n'
      + payload,
    );
  } catch {
    try { socket.destroy(); } catch {}
  }
}

function isPrivateOrLoopbackHost(rawHost) {
  const host = String(rawHost || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '::') return true;
  const ipKind = net.isIP(host);
  if (ipKind === 4) {
    const parts = host.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ipKind === 6) {
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:') || host.startsWith('::ffff:127.')) {
      return true;
    }
    if (host.startsWith('::ffff:')) {
      return isPrivateOrLoopbackHost(host.slice('::ffff:'.length));
    }
  }
  return false;
}

function decodeHeaderProxy(rawHeader) {
  const val = String(rawHeader || '').trim();
  if (!val) return null;
  // 优先按 Base64 解码（login-client 用 Base64 传输以兼容含非 ASCII 密码），也兼容明文 URL
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(val)) return val;
  try {
    const decoded = Buffer.from(val, 'base64').toString('utf8').trim();
    if (decoded && /^[a-z][a-z0-9+.-]*:\/\//i.test(decoded)) return decoded;
  } catch {}
  return val;
}

export async function handleProxyTunnelUpgrade(req, socket, head, {
  isAllowedHost = () => true,
  verifyAdminToken = () => false,
  allowPrivateTargets = false,
  connectFn = connectThroughProxy,
  timeoutMs = DEFAULT_TUNNEL_TIMEOUT_MS,
} = {}) {
  socket.on('error', () => {});

  if (!isAllowedHost(req.headers.host)) {
    return writeHttpRejection(socket, 403, 'Forbidden', 'Host 不被允许');
  }

  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch {
    return writeHttpRejection(socket, 400, 'Bad Request', '请求地址无效');
  }
  if (url.pathname !== PROXY_TUNNEL_PATH) {
    return writeHttpRejection(socket, 404, 'Not Found', '未知接口');
  }

  const upgradeHeader = String(req.headers.upgrade || '').trim().toLowerCase();
  if (upgradeHeader !== PROXY_TUNNEL_PROTOCOL) {
    return writeHttpRejection(socket, 426, 'Upgrade Required', `需要协议升级 ${PROXY_TUNNEL_PROTOCOL}`);
  }

  const authHeader = String(req.headers.authorization || '');
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token || !verifyAdminToken(token)) {
    return writeHttpRejection(socket, 401, 'Unauthorized', '管理口令无效');
  }

  const rawProxy = decodeHeaderProxy(req.headers['x-proxy-url']);
  const targetHost = String(req.headers['x-target-host'] || '').trim().replace(/^\[|\]$/g, '');
  const targetPort = Number(req.headers['x-target-port']);

  if (!rawProxy) {
    return writeHttpRejection(socket, 400, 'Bad Request', '缺少代理地址（X-Proxy-Url）');
  }
  if (!targetHost || /[\r\n\0\s]/.test(targetHost) || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    return writeHttpRejection(socket, 400, 'Bad Request', '目标主机或端口无效');
  }

  let canonicalProxy;
  let parsedProxy;
  try {
    canonicalProxy = normalizeProxyUrl(rawProxy);
    parsedProxy = parseProxyUrl(canonicalProxy);
  } catch (err) {
    return writeHttpRejection(socket, 400, 'Bad Request', err?.message || '代理地址无效');
  }

  if (!allowPrivateTargets && (isPrivateOrLoopbackHost(targetHost) || isPrivateOrLoopbackHost(parsedProxy.host))) {
    return writeHttpRejection(socket, 403, 'Forbidden', '禁止通过远端代理隧道访问回环或内网地址');
  }

  let upstream = null;
  const ctrl = new AbortController();
  const onClientClose = () => {
    ctrl.abort(new Error('客户端已关闭连接'));
    try { upstream?.destroy(); } catch {}
  };
  socket.once('close', onClientClose);

  try {
    upstream = await connectFn(canonicalProxy, targetHost, targetPort, {
      timeoutMs,
      signal: ctrl.signal,
    });
    if (socket.destroyed) {
      try { upstream.destroy(); } catch {}
      return;
    }
    socket.off('close', onClientClose);
    socket.setNoDelay?.(true);
    upstream.setNoDelay?.(true);
    upstream.on('error', () => { try { socket.destroy(); } catch {} });
    socket.on('error', () => { try { upstream.destroy(); } catch {} });
    socket.once('close', () => { if (!upstream.destroyed) { try { upstream.destroy(); } catch {} } });
    upstream.once('close', () => { if (!socket.destroyed) { try { socket.destroy(); } catch {} } });

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Connection: Upgrade\r\n'
      + `Upgrade: ${PROXY_TUNNEL_PROTOCOL}\r\n\r\n`,
    );
    if (head && head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  } catch (err) {
    socket.off('close', onClientClose);
    try { upstream?.destroy(); } catch {}
    writeHttpRejection(socket, 502, 'Bad Gateway', err?.message || '远端代理中转建连失败');
  }
}
