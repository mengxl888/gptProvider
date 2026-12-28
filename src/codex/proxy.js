// 账号级出站代理（一账号一 IP）：零外部依赖支持 socks5 / socks5h / socks4 / socks4a / http / https 代理。
// 覆盖一个 Codex 账号的全部出站路径：
//   1. 原生 Responses WebSocket v2（wss://chatgpt.com/backend-api/codex/responses）→ ProxiedWebSocket
//   2. 原生 Responses HTTP SSE / 连通性与出口 IP 检测 → proxiedFetch
//   3. 官方 codex app-server 子进程（登录、令牌刷新、额度与模型刷新、对话生图回合）→ LocalProxyBridgePool（127.0.0.1 临时端口 CONNECT 桥）

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import tls from 'node:tls';

export const PROXY_PROTOCOLS = ['socks5', 'socks5h', 'socks4', 'socks4a', 'http', 'https'];
const MAX_PROXY_LENGTH = 1024;
const MAX_CONNECT_HEADER_BYTES = 32 * 1024;
const MAX_WS_MESSAGE_BYTES = 64 * 1024 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

export function proxyError(message, extra = {}) {
  return Object.assign(new Error(message), { status: 502, code: 'proxy_error', ...extra });
}

function badProxyConfig(message) {
  return Object.assign(new Error(message), { status: 400, code: 'invalid_proxy' });
}

// 解析并规范化常见代理填写格式：
//   - 标准 URL：socks5://user:pass@1.2.3.4:1080、http://1.2.3.4:8080、https://...
//   - 省略协议：user:pass@1.2.3.4:1080 或 1.2.3.4:1080（按 defaultProtocol 补齐，默认 socks5）
//   - 代理商四段式：1.2.3.4:1080:user:pass（自动转为 <defaultProtocol>://user:pass@1.2.3.4:1080）
//   - 空字符串 / null：返回 null（直连，不使用代理）
export function normalizeProxyUrl(input, { defaultProtocol = 'socks5', existingProxy = null, existingProxies = null } = {}) {
  if (input == null) return null;
  if (typeof input !== 'string') throw badProxyConfig('代理地址格式无效');
  const raw = input.trim();
  if (!raw) return null;
  if (raw.length > MAX_PROXY_LENGTH) throw badProxyConfig('代理地址过长');
  if (/[\r\n\0\s]/.test(raw)) throw badProxyConfig('代理地址不能包含空格或换行符');

  const proto = PROXY_PROTOCOLS.includes(String(defaultProtocol || '').toLowerCase())
    ? String(defaultProtocol).toLowerCase()
    : 'socks5';

  let candidate = raw;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    // 识别代理商四段式 host:port:user:pass（支持密码中包含 : / @ / # / ? 等特殊字符）
    const fourPart = /^(?<host>\[[^\]]+\]|localhost|\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9-]+(?:\.[a-z0-9-]+)+):(?<port>\d{1,5}):(?<user>[^:]+):(?<pass>[\s\S]+)$/i.exec(candidate);
    if (fourPart?.groups) {
      const { host, port, user, pass } = fourPart.groups;
      candidate = `${proto}://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
    } else {
      candidate = `${proto}://${candidate}`;
    }
  }

  const parsed = parseProxyUrl(candidate);
  // 编辑已保存的带密码代理时，前端若传回脱敏占位 *** 且主机/用户名未变，则沿用原密码；否则禁止保存字面量 ***
  if (parsed.password === '***') {
    const candidates = [];
    if (existingProxy) candidates.push(existingProxy);
    if (Array.isArray(existingProxies)) candidates.push(...existingProxies);
    let restored = false;
    for (const candidateProxy of candidates) {
      if (!candidateProxy) continue;
      try {
        const prev = parseProxyUrl(candidateProxy);
        if (
          prev.hasAuth
          && prev.password
          && prev.password !== '***'
          && prev.host === parsed.host
          && prev.port === parsed.port
          && prev.username === parsed.username
        ) {
          parsed.password = prev.password;
          restored = true;
          break;
        }
      } catch {}
    }
    if (!restored) {
      throw badProxyConfig('代理密码仍为脱敏占位符 ***，请填写完整代理密码（不要直接粘贴脱敏后的 *** 地址）');
    }
  }
  return formatCanonicalProxyUrl(parsed);
}

export function parseProxyUrl(proxyUrl) {
  if (typeof proxyUrl !== 'string' || !proxyUrl.trim()) throw badProxyConfig('代理地址不能为空');
  let url;
  try {
    url = new URL(proxyUrl.trim());
  } catch {
    throw badProxyConfig('代理地址格式无效，示例：socks5://user:pass@1.2.3.4:1080 或 1.2.3.4:1080:user:pass');
  }
  const protocol = url.protocol.replace(/:$/, '').toLowerCase();
  if (!PROXY_PROTOCOLS.includes(protocol)) {
    throw badProxyConfig(`不支持的代理协议「${protocol}」，支持：${PROXY_PROTOCOLS.join(' / ')}`);
  }
  if (!url.hostname) throw badProxyConfig('代理地址缺少主机名或 IP');
  if (url.pathname && url.pathname !== '/') throw badProxyConfig('代理地址不应包含路径');
  if (url.search || url.hash) throw badProxyConfig('代理地址不应包含查询参数或 # 片段（密码含特殊字符请使用 URL 编码或四段式）');
  const port = Number(url.port);
  if (!url.port || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw badProxyConfig('代理地址必须填写有效端口（1–65535）');
  }
  const host = url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname;
  if (!host || /[\r\n\0\s]/.test(host)) throw badProxyConfig('代理主机名无效');
  let username = '';
  let password = '';
  try {
    username = url.username ? decodeURIComponent(url.username) : '';
    password = url.password ? decodeURIComponent(url.password) : '';
  } catch {
    username = url.username || '';
    password = url.password || '';
  }
  if ((protocol === 'socks5' || protocol === 'socks5h')
    && (Buffer.byteLength(username, 'utf8') > 255 || Buffer.byteLength(password, 'utf8') > 255)) {
    throw badProxyConfig('SOCKS5 代理用户名或密码长度不能超过 255 字节');
  }
  if ((protocol === 'socks4' || protocol === 'socks4a') && password) {
    throw badProxyConfig('SOCKS4 代理不支持密码认证，请改用 SOCKS5');
  }
  return {
    protocol,
    host,
    port,
    username,
    password,
    hasAuth: Boolean(username || password),
  };
}

function formatHostForUrl(host) {
  return host.includes(':') ? `[${host}]` : host;
}

function formatCanonicalProxyUrl({ protocol, host, port, username, password }) {
  const auth = username || password
    ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`
    : '';
  return `${protocol}://${auth}${formatHostForUrl(host)}:${port}`;
}

export function proxySummary(proxyUrl) {
  if (!proxyUrl) return null;
  try {
    const p = parseProxyUrl(proxyUrl);
    const hostPort = `${formatHostForUrl(p.host)}:${p.port}`;
    const short = `${p.protocol}://${hostPort}`;
    const masked = p.hasAuth
      ? `${p.protocol}://${p.username ? `${p.username}:***` : '***'}@${hostPort}`
      : short;
    return {
      protocol: p.protocol,
      host: p.host,
      port: p.port,
      username: p.username || null,
      hasAuth: p.hasAuth,
      short,
      masked,
    };
  } catch {
    return null;
  }
}

// 通过代理建立到 (targetHost, targetPort) 的原始 TCP 隧道流
export async function connectThroughProxy(proxyInput, targetHost, targetPort, { signal, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS } = {}) {
  if (signal?.aborted) throw signal.reason || Object.assign(new Error('已取消'), { aborted: true, status: 499 });
  const proxy = typeof proxyInput === 'string' ? parseProxyUrl(proxyInput) : proxyInput;
  const label = `${proxy.protocol}://${formatHostForUrl(proxy.host)}:${proxy.port}`;
  const cleanTargetHost = targetHost.startsWith('[') && targetHost.endsWith(']')
    ? targetHost.slice(1, -1)
    : targetHost;
  const port = Number(targetPort);
  if (!cleanTargetHost || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw proxyError(`代理目标地址无效：${targetHost}:${targetPort}`);
  }

  let socket;
  try {
    socket = await openProxySocket(proxy, { signal, timeoutMs });
    socket.setNoDelay?.(true);
    if (proxy.protocol === 'socks5' || proxy.protocol === 'socks5h') {
      await handshakeSocks5(socket, proxy, cleanTargetHost, port, { signal, timeoutMs, label });
    } else if (proxy.protocol === 'socks4' || proxy.protocol === 'socks4a') {
      await handshakeSocks4(socket, proxy, cleanTargetHost, port, { signal, timeoutMs, label });
    } else {
      await handshakeHttpConnect(socket, proxy, cleanTargetHost, port, { signal, timeoutMs, label });
    }
    return socket;
  } catch (err) {
    try { socket?.destroy(); } catch {}
    if (signal?.aborted && !err?.code) throw err;
    if (err?.code === 'proxy_error' || err?.code === 'invalid_proxy') throw err;
    if (proxy.protocol === 'https' && /wrong version number|packet length too long|ssl|tls/i.test(String(err?.message || ''))) {
      throw proxyError(`HTTPS 加密代理 TLS 握手失败（${label}）：常规代理商提供的 HTTP/HTTPS 代理请改用 http:// 协议`, { proxy: label });
    }
    throw proxyError(`代理连接失败（${label}）：${err?.message || err}`, { proxy: label });
  }
}

async function connectDirect(targetHost, targetPort, { signal, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS } = {}) {
  const cleanTargetHost = targetHost.startsWith('[') && targetHost.endsWith(']')
    ? targetHost.slice(1, -1)
    : targetHost;
  const port = Number(targetPort);
  if (!cleanTargetHost || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`目标地址无效：${targetHost}:${targetPort}`);
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('已取消'));
    const sock = net.connect({ host: cleanTargetHost, port });
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      sock.off('connect', onConnect);
      sock.off('error', onError);
      sock.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) {
        try { sock.destroy(); } catch {}
        reject(err);
      } else {
        resolve(value);
      }
    };
    const onConnect = () => {
      sock.setNoDelay?.(true);
      sock.setKeepAlive?.(true, 30_000);
      finish(null, sock);
    };
    const onError = (err) => finish(err);
    const onClose = () => finish(new Error('目标服务器在握手前关闭连接'));
    const onAbort = () => finish(signal.reason || new Error('已取消'));
    const timer = setTimeout(() => finish(new Error(`连接目标服务器超时（${timeoutMs}ms）`)), timeoutMs);
    timer.unref?.();
    sock.once('connect', onConnect);
    sock.once('error', onError);
    sock.once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function openProxySocket(proxy, { signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('已取消'));
    const isTls = proxy.protocol === 'https';
    const sock = isTls
      ? tls.connect({
          host: proxy.host,
          port: proxy.port,
          servername: net.isIP(proxy.host) ? undefined : proxy.host,
        })
      : net.connect({ host: proxy.host, port: proxy.port });
    const readyEvent = isTls ? 'secureConnect' : 'connect';
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      sock.off(readyEvent, onReady);
      sock.off('error', onError);
      sock.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) {
        try { sock.destroy(); } catch {}
        reject(err);
      } else {
        resolve(value);
      }
    };
    const onReady = () => {
      sock.setNoDelay?.(true);
      sock.setKeepAlive?.(true, 30_000);
      finish(null, sock);
    };
    const onError = (err) => finish(err);
    const onClose = () => finish(new Error('代理服务器在握手前关闭连接'));
    const onAbort = () => finish(signal.reason || new Error('已取消'));
    const timer = setTimeout(() => finish(new Error(`连接代理服务器超时（${timeoutMs}ms）`)), timeoutMs);
    timer.unref?.();
    sock.once(readyEvent, onReady);
    sock.once('error', onError);
    sock.once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

class SocketReader {
  constructor(socket, { signal, timeoutMs, label }) {
    this.socket = socket;
    this.signal = signal;
    this.label = label;
    this.buf = Buffer.alloc(0);
    this.ended = false;
    this.err = null;
    this.waiter = null;

    this.onData = (chunk) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      this.#wake();
    };
    this.onError = (err) => {
      this.err = err;
      this.#wake();
    };
    this.onEnd = () => {
      this.ended = true;
      this.#wake();
    };
    this.onAbort = () => {
      this.err = signal?.reason || new Error('已取消');
      this.#wake();
    };
    this.timer = setTimeout(() => {
      this.err = proxyError(`代理握手超时（${label}，${timeoutMs}ms）`, { proxy: label });
      this.#wake();
    }, timeoutMs);
    this.timer.unref?.();

    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('end', this.onEnd);
    socket.on('close', this.onEnd);
    signal?.addEventListener('abort', this.onAbort, { once: true });
  }

  #wake() {
    if (this.waiter) {
      const fn = this.waiter;
      this.waiter = null;
      fn();
    }
  }

  async readExact(n) {
    while (this.buf.length < n) {
      if (this.err) throw this.err;
      if (this.ended) throw proxyError(`代理握手意外断开（${this.label}）`, { proxy: this.label });
      await new Promise((resolve) => { this.waiter = resolve; });
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  async readUntil(delimiter, maxBytes) {
    const delim = Buffer.from(delimiter);
    for (;;) {
      const idx = this.buf.indexOf(delim);
      if (idx !== -1) {
        const end = idx + delim.length;
        const out = this.buf.subarray(0, end);
        this.buf = this.buf.subarray(end);
        return out;
      }
      if (this.buf.length > maxBytes) {
        throw proxyError(`代理响应头过大（${this.label}）`, { proxy: this.label });
      }
      if (this.err) throw this.err;
      if (this.ended) throw proxyError(`代理在返回完整响应头前关闭了连接（${this.label}）`, { proxy: this.label });
      await new Promise((resolve) => { this.waiter = resolve; });
    }
  }

  detach() {
    clearTimeout(this.timer);
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('end', this.onEnd);
    this.socket.off('close', this.onEnd);
    this.signal?.removeEventListener('abort', this.onAbort);
    if (this.buf.length > 0) {
      this.socket.unshift(this.buf);
      this.buf = Buffer.alloc(0);
    }
  }
}

function writeSocket(socket, data) {
  return new Promise((resolve, reject) => {
    socket.write(data, (err) => (err ? reject(err) : resolve()));
  });
}

const SOCKS5_REPLIES = {
  0x01: '代理服务器内部错误',
  0x02: '代理规则不允许连接目标',
  0x03: '目标网络不可达',
  0x04: '目标主机不可达',
  0x05: '目标连接被拒绝',
  0x06: 'TTL 超时',
  0x07: '不支持的 SOCKS5 命令',
  0x08: '不支持的目标地址类型',
};

async function handshakeSocks5(socket, proxy, targetHost, targetPort, ctx) {
  const reader = new SocketReader(socket, ctx);
  try {
    const methods = proxy.hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    await writeSocket(socket, methods);
    const [ver, chosen] = await reader.readExact(2);
    if (ver !== 0x05) {
      throw proxyError(`代理协议不匹配（期望 SOCKS5，收到版本 0x${ver.toString(16)}，请确认端口不是 HTTP 代理）`, { proxy: ctx.label });
    }
    if (chosen === 0x02) {
      const u = Buffer.from(proxy.username || '', 'utf8');
      const p = Buffer.from(proxy.password || '', 'utf8');
      const authReq = Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]);
      await writeSocket(socket, authReq);
      const [, status] = await reader.readExact(2);
      if (status !== 0x00) {
        throw proxyError(`SOCKS5 代理认证失败（${ctx.label}），请检查用户名和密码`, { proxy: ctx.label });
      }
    } else if (chosen !== 0x00) {
      throw proxyError(`SOCKS5 代理拒绝了认证方式（${ctx.label}${proxy.hasAuth ? '' : '，该代理可能需要用户名和密码'}）`, { proxy: ctx.label });
    }

    const ipKind = net.isIP(targetHost);
    let addrPart;
    if (ipKind === 4) {
      addrPart = Buffer.from([0x01, ...targetHost.split('.').map((n) => Number(n))]);
    } else if (ipKind === 6) {
      addrPart = Buffer.concat([Buffer.from([0x04]), parseIpv6Bytes(targetHost)]);
    } else {
      // 域名统一发 ATYP=0x03 由远端代理解析 DNS，避免本机 DNS 污染或泄漏
      const hostBuf = Buffer.from(targetHost, 'utf8');
      if (hostBuf.length > 255) throw proxyError('目标域名过长');
      addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
    }
    const portBuf = Buffer.allocUnsafe(2);
    portBuf.writeUInt16BE(targetPort, 0);
    await writeSocket(socket, Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));

    const [repVer, rep, , atyp] = await reader.readExact(4);
    if (repVer !== 0x05) throw proxyError(`SOCKS5 响应版本异常（${ctx.label}）`, { proxy: ctx.label });
    if (rep !== 0x00) {
      throw proxyError(`SOCKS5 代理连接目标失败（${ctx.label}）：${SOCKS5_REPLIES[rep] || `错误码 0x${rep.toString(16)}`}`, { proxy: ctx.label });
    }
    if (atyp === 0x01) {
      await reader.readExact(6);
    } else if (atyp === 0x04) {
      await reader.readExact(18);
    } else if (atyp === 0x03) {
      const [len] = await reader.readExact(1);
      await reader.readExact(len + 2);
    } else {
      throw proxyError(`SOCKS5 代理返回未知绑定地址类型 0x${atyp.toString(16)}`, { proxy: ctx.label });
    }
  } finally {
    reader.detach();
  }
}

async function handshakeSocks4(socket, proxy, targetHost, targetPort, ctx) {
  const reader = new SocketReader(socket, ctx);
  try {
    const ipKind = net.isIP(targetHost);
    if (ipKind === 6) throw proxyError('SOCKS4 代理不支持 IPv6 目标地址，请改用 SOCKS5', { proxy: ctx.label });
    const header = Buffer.allocUnsafe(8);
    header[0] = 0x04;
    header[1] = 0x01;
    header.writeUInt16BE(targetPort, 2);
    if (ipKind === 4) {
      const octets = targetHost.split('.').map(Number);
      header[4] = octets[0]; header[5] = octets[1]; header[6] = octets[2]; header[7] = octets[3];
    } else {
      // SOCKS4a：0.0.0.1 表示后面附带域名由代理解析
      header[4] = 0; header[5] = 0; header[6] = 0; header[7] = 1;
    }
    const userBuf = Buffer.from(proxy.username || '', 'utf8');
    const chunks = [header, userBuf, Buffer.from([0x00])];
    if (ipKind === 0) chunks.push(Buffer.from(targetHost, 'utf8'), Buffer.from([0x00]));
    await writeSocket(socket, Buffer.concat(chunks));

    const reply = await reader.readExact(8);
    if (reply[1] !== 0x5a) {
      throw proxyError(`SOCKS4 代理拒绝连接（${ctx.label}，状态码 0x${reply[1].toString(16)}）`, { proxy: ctx.label });
    }
  } finally {
    reader.detach();
  }
}

async function handshakeHttpConnect(socket, proxy, targetHost, targetPort, ctx) {
  const reader = new SocketReader(socket, ctx);
  try {
    const authority = `${formatHostForUrl(targetHost)}:${targetPort}`;
    const lines = [
      `CONNECT ${authority} HTTP/1.1`,
      `Host: ${authority}`,
      'Proxy-Connection: Keep-Alive',
    ];
    if (proxy.hasAuth) {
      const cred = Buffer.from(`${proxy.username}:${proxy.password}`, 'utf8').toString('base64');
      lines.push(`Proxy-Authorization: Basic ${cred}`);
    }
    lines.push('', '');
    await writeSocket(socket, lines.join('\r\n'));

    const headBuf = await reader.readUntil('\r\n\r\n', MAX_CONNECT_HEADER_BYTES);
    const firstLine = headBuf.toString('latin1').split('\r\n')[0] || '';
    const match = /^HTTP\/1\.[01]\s+(\d{3})\b(.*)$/i.exec(firstLine);
    if (!match) {
      throw proxyError(`HTTP 代理返回无效响应（${ctx.label}，请确认端口不是 SOCKS5 代理）`, { proxy: ctx.label });
    }
    const code = Number(match[1]);
    if (code === 407) {
      throw proxyError(`HTTP 代理认证失败（HTTP 407，${ctx.label}），请检查用户名和密码`, { proxy: ctx.label });
    }
    if (code !== 200) {
      throw proxyError(`HTTP 代理 CONNECT 失败（HTTP ${code}${match[2] ? ` ${match[2].trim()}` : ''}，${ctx.label}）`, { proxy: ctx.label });
    }
  } finally {
    reader.detach();
  }
}

function parseIpv6Bytes(ip) {
  const [left, right] = ip.split('::');
  const leftParts = left ? left.split(':').filter(Boolean) : [];
  const rightParts = right !== undefined ? (right ? right.split(':').filter(Boolean) : []) : [];
  if (right !== undefined && leftParts.length + rightParts.length > 8) throw new Error('IPv6 地址无效');
  const full = right !== undefined
    ? [...leftParts, ...Array(8 - leftParts.length - rightParts.length).fill('0'), ...rightParts]
    : leftParts;
  if (full.length !== 8) throw new Error('IPv6 地址无效');
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) buf.writeUInt16BE(parseInt(full[i], 16) || 0, i * 2);
  return buf;
}

function makeTunnelAgent(tunnel, isSecure, targetHost) {
  const cleanHost = targetHost.startsWith('[') && targetHost.endsWith(']') ? targetHost.slice(1, -1) : targetHost;
  const AgentCls = isSecure ? https.Agent : http.Agent;
  const agent = new AgentCls({ keepAlive: false });
  agent.createConnection = (_opts, cb) => {
    if (isSecure) {
      const tlsSock = tls.connect({
        socket: tunnel,
        servername: net.isIP(cleanHost) ? undefined : cleanHost,
        ALPNProtocols: ['http/1.1'],
      });
      // tunnel 已提前连通，TLSSocket 不会再触发底层 TCP 'connect'；在 TLS 握手与证书校验完成后补发，唤醒 ClientRequest 刷出请求头。
      tlsSock.once('secureConnect', () => {
        if (!tlsSock.destroyed) tlsSock.emit('connect');
      });
      cb?.(null, tlsSock);
      return tlsSock;
    }
    queueMicrotask(() => {
      if (!tunnel.destroyed) tunnel.emit('connect');
    });
    cb?.(null, tunnel);
    return tunnel;
  };
  return agent;
}

// 通过账号代理发送 HTTP / HTTPS 请求，返回标准 Web Response（兼容流式 SSE、getSetCookie、AbortSignal）
export async function proxiedFetch(input, options = {}, proxyUrl) {
  if (!proxyUrl) return fetch(input, options);
  const url = input instanceof URL ? input : new URL(String(input));
  const isHttps = url.protocol === 'https:';
  if (!isHttps && url.protocol !== 'http:') {
    throw new Error(`不支持的请求协议：${url.protocol}`);
  }
  const targetPort = Number(url.port) || (isHttps ? 443 : 80);
  const signal = options.signal;
  const connectTimeoutMs = options.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS;
  const tunnel = await connectThroughProxy(proxyUrl, url.hostname, targetPort, { signal, timeoutMs: connectTimeoutMs });

  return new Promise((resolve, reject) => {
    let settled = false;
    const mod = isHttps ? https : http;
    const reqHeaders = {};
    if (options.headers) {
      const entries = options.headers instanceof Headers
        ? options.headers.entries()
        : Array.isArray(options.headers) ? options.headers : Object.entries(options.headers);
      for (const [k, v] of entries) {
        if (v !== undefined && v !== null) reqHeaders[k] = String(v);
      }
    }
    let req;
    try {
      req = mod.request({
        protocol: url.protocol,
        hostname: url.hostname.startsWith('[') && url.hostname.endsWith(']') ? url.hostname.slice(1, -1) : url.hostname,
        port: targetPort,
        path: `${url.pathname}${url.search}`,
        method: options.method || 'GET',
        headers: reqHeaders,
        agent: makeTunnelAgent(tunnel, isHttps, url.hostname),
      });
    } catch (err) {
      try { tunnel.destroy(); } catch {}
      settled = true;
      reject(err);
      return;
    }

    const onAbort = () => {
      const reason = signal?.reason || Object.assign(new Error('已取消'), { name: 'AbortError' });
      req.destroy(reason);
      if (!settled) {
        settled = true;
        reject(reason);
      }
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });

    req.once('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    req.once('response', (res) => {
      if (options.redirect === 'error' && res.statusCode >= 300 && res.statusCode < 400) {
        signal?.removeEventListener('abort', onAbort);
        res.destroy();
        settled = true;
        reject(new TypeError(`Unexpected redirect (${res.statusCode})`));
        return;
      }
      res.once('close', () => signal?.removeEventListener('abort', onAbort));
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) headers.append(name, item);
        } else {
          headers.set(name, String(value));
        }
      }
      const hasBody = res.statusCode !== 204 && res.statusCode !== 304 && (options.method || 'GET').toUpperCase() !== 'HEAD';
      const webBody = hasBody ? Readable.toWeb(res) : null;
      settled = true;
      resolve(new Response(webBody, {
        status: res.statusCode || 502,
        statusText: res.statusMessage || '',
        headers,
      }));
    });

    if (options.body != null) {
      if (typeof options.body === 'string' || Buffer.isBuffer(options.body) || options.body instanceof Uint8Array) {
        req.end(options.body);
      } else {
        Readable.from(options.body).pipe(req);
      }
    } else {
      req.end();
    }
  });
}

// RFC 6455 WebSocket 客户端（通过代理隧道建立 ws:// 或 wss:// 连接，接口对齐标准 WebSocket EventTarget）
export class ProxiedWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  #socket = null;
  #req = null;
  #buf = Buffer.alloc(0);
  #fragments = [];
  #fragBytes = 0;
  #fragOpcode = 0;
  #closeSent = false;
  #peerEnded = false;

  get bufferedAmount() {
    return this.#socket?.writableLength ?? 0;
  }

  constructor(urlInput, { headers = {}, proxyUrl, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, signal } = {}) {
    super();
    this.url = String(urlInput);
    this.readyState = ProxiedWebSocket.CONNECTING;
    this.handshakeStatus = null;
    this.handshakeHeaders = null;
    this.#connect(new URL(this.url), { headers, proxyUrl, connectTimeoutMs, signal })
      .catch((err) => this.#fail(err));
  }

  async #connect(url, { headers, proxyUrl, connectTimeoutMs, signal }) {
    const isSecure = url.protocol === 'wss:' || url.protocol === 'https:';
    if (!isSecure && url.protocol !== 'ws:' && url.protocol !== 'http:') {
      queueMicrotask(() => this.#fail(new Error(`不支持的 WebSocket 协议：${url.protocol}`)));
      return;
    }
    const targetPort = Number(url.port) || (isSecure ? 443 : 80);
    let tunnel = null;
    try {
      tunnel = proxyUrl
        ? await connectThroughProxy(proxyUrl, url.hostname, targetPort, { signal, timeoutMs: connectTimeoutMs })
        : await connectDirect(url.hostname, targetPort, { signal, timeoutMs: connectTimeoutMs });
      if (this.readyState !== ProxiedWebSocket.CONNECTING) {
        tunnel.destroy();
        return;
      }
    } catch (err) {
      this.#fail(err);
      return;
    }

    const wsKey = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
    const reqHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
      if (v !== undefined && v !== null) reqHeaders[k] = String(v);
    }
    // 禁止请求压缩扩展，确保上游发送未压缩的原始 UTF-8 帧
    delete reqHeaders['sec-websocket-extensions'];
    delete reqHeaders['Sec-WebSocket-Extensions'];
    Object.assign(reqHeaders, {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': wsKey,
    });

    const mod = isSecure ? https : http;
    let req;
    try {
      req = mod.request({
        protocol: isSecure ? 'https:' : 'http:',
        hostname: url.hostname.startsWith('[') && url.hostname.endsWith(']') ? url.hostname.slice(1, -1) : url.hostname,
        port: targetPort,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: reqHeaders,
        agent: makeTunnelAgent(tunnel, isSecure, url.hostname),
      });
    } catch (err) {
      try { tunnel.destroy(); } catch {}
      this.#fail(err);
      return;
    }
    this.#req = req;

    req.once('upgrade', (res, sock, head) => {
      this.#req = null;
      this.handshakeStatus = res.statusCode || 101;
      this.handshakeHeaders = res.headers;
      const accept = String(res.headers['sec-websocket-accept'] || '').trim();
      if (accept !== expectedAccept) {
        try { sock.destroy(); } catch {}
        this.#fail(new Error('WebSocket 握手校验失败（Sec-WebSocket-Accept 不匹配）'));
        return;
      }
      if (this.readyState !== ProxiedWebSocket.CONNECTING) {
        try { sock.destroy(); } catch {}
        return;
      }
      sock.setNoDelay?.(true);
      sock.setKeepAlive?.(true, 30_000);
      this.#socket = sock;
      this.readyState = ProxiedWebSocket.OPEN;
      sock.on('data', (chunk) => this.#onData(chunk));
      sock.on('end', () => { this.#peerEnded = true; });
      sock.on('error', (err) => this.#fail(err));
      sock.on('close', () => this.#onSocketClose(1006, this.#peerEnded ? 'tcp_eof' : ''));
      this.dispatchEvent(new Event('open'));
      if (head && head.length > 0) this.#onData(head);
    });

    req.once('response', (res) => {
      this.#req = null;
      this.handshakeStatus = res.statusCode || 502;
      this.handshakeHeaders = res.headers;
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        if (total < 4096) {
          const slice = chunk.subarray(0, 4096 - total);
          chunks.push(slice);
          total += slice.length;
        }
      });
      res.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8').trim();
        let upstreamCode = null;
        let upstreamMessage = null;
        if (bodyText.startsWith('{')) {
          try {
            const parsed = JSON.parse(bodyText);
            const inner = parsed?.error && typeof parsed.error === 'object' ? parsed.error : parsed;
            if (typeof inner?.code === 'string' && inner.code) upstreamCode = inner.code;
            if (typeof inner?.message === 'string' && inner.message) upstreamMessage = inner.message;
          } catch {}
        }
        const err = Object.assign(
          new Error(`上游拒绝 WebSocket 握手（HTTP ${res.statusCode}${bodyText ? `：${bodyText.slice(0, 200)}` : ''}）`),
          {
            upstreamStatus: res.statusCode,
            upstreamCode,
            upstreamMessage,
            handshakeHeaders: res.headers,
          },
        );
        try { res.socket?.destroy(); } catch {}
        this.#fail(err);
      });
    });

    req.once('error', (err) => {
      this.#req = null;
      this.#fail(err);
    });

    req.end();
  }

  send(data, cb) {
    if (this.readyState !== ProxiedWebSocket.OPEN || !this.#socket) {
      throw new Error('WebSocket 未处于打开状态');
    }
    const isText = typeof data === 'string';
    const payload = isText ? Buffer.from(data, 'utf8') : Buffer.from(data);
    this.#writeFrame(isText ? 0x01 : 0x02, payload, cb);
  }

  ping(data = '') {
    if (this.readyState !== ProxiedWebSocket.OPEN || !this.#socket) return false;
    const payload = Buffer.isBuffer(data)
      ? data.subarray(0, 125)
      : Buffer.from(String(data || ''), 'utf8').subarray(0, 125);
    try {
      this.#writeFrame(0x09, payload);
      return true;
    } catch {
      return false;
    }
  }

  close(code = 1000, reason = '') {
    if (this.readyState === ProxiedWebSocket.CLOSED || this.readyState === ProxiedWebSocket.CLOSING) return;
    if (this.readyState === ProxiedWebSocket.CONNECTING) {
      this.readyState = ProxiedWebSocket.CLOSED;
      try { this.#req?.destroy(); } catch {}
      try { this.#socket?.destroy(); } catch {}
      return;
    }
    this.readyState = ProxiedWebSocket.CLOSING;
    if (this.#socket && !this.#closeSent) {
      this.#closeSent = true;
      const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(Number.isInteger(code) ? code : 1000, 0);
      reasonBuf.copy(payload, 2);
      try { this.#writeFrame(0x08, payload); } catch {}
    }
    const sock = this.#socket;
    setTimeout(() => { try { sock?.destroy(); } catch {} }, 500).unref?.();
  }

  #writeFrame(opcode, payload, cb) {
    const len = payload.length;
    let headerLen = 2;
    if (len >= 65536) headerLen = 10;
    else if (len >= 126) headerLen = 4;

    const frame = Buffer.allocUnsafe(headerLen + 4 + len);
    frame[0] = 0x80 | (opcode & 0x0f);
    if (len < 126) {
      frame[1] = 0x80 | len;
    } else if (len < 65536) {
      frame[1] = 0x80 | 126;
      frame.writeUInt16BE(len, 2);
    } else {
      frame[1] = 0x80 | 127;
      frame.writeBigUInt64BE(BigInt(len), 2);
    }
    const mask = crypto.randomBytes(4);
    mask.copy(frame, headerLen);
    const start = headerLen + 4;
    for (let i = 0; i < len; i++) {
      frame[start + i] = payload[i] ^ mask[i & 3];
    }
    if (typeof cb === 'function') this.#socket.write(frame, cb);
    else this.#socket.write(frame);
  }

  #onData(chunk) {
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
    while (this.#buf.length >= 2) {
      const b0 = this.#buf[0];
      const b1 = this.#buf[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      if (rsv !== 0) {
        this.#fail(new Error('WebSocket 收到未协商的扩展标志位'));
        return;
      }
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.#buf.length < 4) return;
        len = this.#buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.#buf.length < 10) return;
        const big = this.#buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_WS_MESSAGE_BYTES)) {
          this.#fail(new Error('WebSocket 单帧超过大小上限'));
          return;
        }
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_WS_MESSAGE_BYTES) {
        this.#fail(new Error('WebSocket 单帧超过大小上限'));
        return;
      }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (this.#buf.length < offset + len) return;

      const maskKey = masked ? this.#buf.subarray(maskOffset, maskOffset + 4) : null;
      const payload = Buffer.from(this.#buf.subarray(offset, offset + len));
      this.#buf = this.#buf.subarray(offset + len);
      if (maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode >= 0x08) {
        if (opcode === 0x08) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
          if (this.readyState === ProxiedWebSocket.OPEN && !this.#closeSent) {
            this.#closeSent = true;
            try { this.#writeFrame(0x08, payload.subarray(0, 2)); } catch {}
          }
          try { this.#socket?.destroy(); } catch {}
          this.#onSocketClose(code, reason);
          return;
        }
        if (opcode === 0x09 && this.readyState === ProxiedWebSocket.OPEN) {
          try { this.#writeFrame(0x0a, payload.subarray(0, 125)); } catch {}
        }
        continue;
      }

      if (opcode === 0x00) {
        if (!this.#fragOpcode) {
          this.#fail(new Error('WebSocket 收到孤立的分片帧'));
          return;
        }
        this.#fragBytes += payload.length;
        if (this.#fragBytes > MAX_WS_MESSAGE_BYTES) {
          this.#fail(new Error('WebSocket 消息分片总大小超过上限'));
          return;
        }
        this.#fragments.push(payload);
      } else if (opcode === 0x01 || opcode === 0x02) {
        this.#fragOpcode = opcode;
        this.#fragBytes = payload.length;
        this.#fragments = [payload];
      } else {
        this.#fail(new Error(`WebSocket 收到未知操作码 0x${opcode.toString(16)}`));
        return;
      }

      if (fin) {
        const full = this.#fragments.length === 1 ? this.#fragments[0] : Buffer.concat(this.#fragments);
        const messageOpcode = this.#fragOpcode;
        this.#fragments = [];
        this.#fragBytes = 0;
        this.#fragOpcode = 0;
        const data = messageOpcode === 0x01 ? full.toString('utf8') : full;
        this.dispatchEvent(Object.assign(new Event('message'), { data }));
      }
    }
  }

  #fail(err) {
    if (this.readyState === ProxiedWebSocket.CLOSED) return;
    const wasOpen = this.readyState === ProxiedWebSocket.OPEN;
    this.readyState = ProxiedWebSocket.CLOSED;
    try { this.#req?.destroy(); } catch {}
    try { this.#socket?.destroy(); } catch {}
    this.dispatchEvent(Object.assign(new Event('error'), { error: err, message: err?.message || String(err) }));
    if (wasOpen) {
      this.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: err?.message || '' }));
    }
  }

  #onSocketClose(code, reason) {
    if (this.readyState === ProxiedWebSocket.CLOSED) return;
    this.readyState = ProxiedWebSocket.CLOSED;
    this.dispatchEvent(Object.assign(new Event('close'), { code, reason }));
  }
}

// 修正服务端罕见下发掩码帧时的解掩码读取（提前保留 mask 切片）
// 注：RFC 6455 规定服务端发给客户端的帧不加掩码，上述逻辑仅作防御性兼容。

// 为 codex app-server 子进程提供本机 127.0.0.1 HTTP CONNECT 代理桥：
// Rust reqwest 原生支持 HTTP_PROXY / HTTPS_PROXY = http://127.0.0.1:<port>，由桥接层统一转发至账号的 SOCKS5 / HTTP / HTTPS 代理。
export class LocalProxyBridgePool {
  #bridges = new Map();

  async ensure(proxyUrl) {
    if (!proxyUrl) return null;
    const canonical = normalizeProxyUrl(proxyUrl);
    const existing = this.#bridges.get(canonical);
    if (existing) return existing.promise;

    const record = { server: null, url: null, promise: null };
    record.promise = this.#startBridge(canonical, record).catch((err) => {
      this.#bridges.delete(canonical);
      throw err;
    });
    this.#bridges.set(canonical, record);
    return record.promise;
  }

  async envFor(proxyUrl) {
    if (!proxyUrl) return null;
    const bridgeUrl = await this.ensure(proxyUrl);
    return {
      HTTP_PROXY: bridgeUrl,
      HTTPS_PROXY: bridgeUrl,
      ALL_PROXY: bridgeUrl,
      http_proxy: bridgeUrl,
      https_proxy: bridgeUrl,
      all_proxy: bridgeUrl,
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
    };
  }

  close(proxyUrl) {
    if (!proxyUrl) return;
    const entry = this.#bridges.get(proxyUrl);
    if (!entry) return;
    this.#bridges.delete(proxyUrl);
    try { entry.server?.close(); } catch {}
  }

  closeAll() {
    for (const entry of this.#bridges.values()) {
      try { entry.server?.close(); } catch {}
    }
    this.#bridges.clear();
  }

  async #startBridge(proxyUrl, record) {
    const server = http.createServer(async (req, res) => {
      // 兼容少量明文 HTTP 代理请求
      let target;
      try {
        target = new URL(req.url);
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Bad proxy request');
        return;
      }
      try {
        const upstream = await proxiedFetch(target, {
          method: req.method,
          headers: req.headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req,
        }, proxyUrl);
        const outHeaders = {};
        upstream.headers.forEach((v, k) => { outHeaders[k] = v; });
        res.writeHead(upstream.status, outHeaders);
        if (upstream.body) {
          for await (const chunk of upstream.body) res.write(chunk);
        }
        res.end();
      } catch (err) {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(err?.message || 'Proxy error');
      }
    });

    server.on('connect', async (req, clientSocket, head) => {
      const rawAuthority = String(req.url || '');
      const colonIdx = rawAuthority.lastIndexOf(':');
      const host = colonIdx > 0 ? rawAuthority.slice(0, colonIdx) : rawAuthority;
      const port = colonIdx > 0 ? Number(rawAuthority.slice(colonIdx + 1)) : 443;
      let upstreamSocket = null;
      clientSocket.on('error', () => { try { upstreamSocket?.destroy(); } catch {} });
      try {
        upstreamSocket = await connectThroughProxy(proxyUrl, host, port, { timeoutMs: DEFAULT_CONNECT_TIMEOUT_MS });
        if (clientSocket.destroyed) {
          upstreamSocket.destroy();
          return;
        }
        upstreamSocket.on('error', () => { try { clientSocket.destroy(); } catch {} });
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      } catch (err) {
        try { upstreamSocket?.destroy(); } catch {}
        if (!clientSocket.destroyed) {
          const msg = String(err?.message || 'Proxy connect failed').replace(/[\r\n]+/g, ' ');
          try {
            clientSocket.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${msg}`);
          } catch {
            clientSocket.destroy();
          }
        }
      }
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.unref?.();
    record.server = server;
    const addr = server.address();
    record.url = `http://127.0.0.1:${addr.port}`;
    return record.url;
  }
}

// 检测代理到 chatgpt.com 的实际连通性、TLS 握手耗时与出口 IP / 国家地区
export async function probeAccountProxy(proxyUrl, { probeUrl = 'https://chatgpt.com/cdn-cgi/trace', timeoutMs = 12_000, fetchFn = proxiedFetch } = {}) {
  const canonical = normalizeProxyUrl(proxyUrl);
  if (!canonical) throw badProxyConfig('请先填写代理地址');
  const summary = proxySummary(canonical);
  const startedAt = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(proxyError(`代理检测超时（${timeoutMs}ms）`)), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchFn(probeUrl, {
      method: 'GET',
      signal: ctrl.signal,
      connectTimeoutMs: timeoutMs,
      headers: {
        'user-agent': 'curl/8.7.1',
        accept: 'text/plain',
      },
    }, canonical);
    const text = await res.text();
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      throw proxyError(`目标站点返回 HTTP ${res.status}`);
    }
    const fields = Object.fromEntries(
      text.split(/\r?\n/)
        .map((line) => {
          const eq = line.indexOf('=');
          return eq > 0 ? [line.slice(0, eq).trim(), line.slice(eq + 1).trim()] : null;
        })
        .filter(Boolean),
    );
    return {
      ok: true,
      proxy: summary,
      ip: fields.ip || null,
      loc: fields.loc || null,
      colo: fields.colo || null,
      latencyMs,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    let errorMsg = err?.message || String(err);
    // SOCKS5 握手超时时顺手探测一下该端口是不是 HTTP 代理（如 gost/squid 等 HTTP CONNECT 监听在等待 \r\n\r\n），给出明确排查建议
    if ((summary?.protocol === 'socks5' || summary?.protocol === 'socks5h') && /超时/.test(errorMsg) && fetchFn === proxiedFetch) {
      const altHttp = canonical.replace(/^socks5h?:\/\//i, 'http://');
      const target = new URL(probeUrl);
      const targetPort = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
      try {
        const s = await connectThroughProxy(altHttp, target.hostname, targetPort, { timeoutMs: 2500 });
        try { s.destroy(); } catch {}
        errorMsg = 'SOCKS5 握手超时：检测到该端口实际是 HTTP 代理，请将协议改为 http://（选择「HTTP / HTTPS 代理」）后重试';
      } catch (altErr) {
        if (/HTTP 407/.test(String(altErr?.message || ''))) {
          errorMsg = 'SOCKS5 握手超时：检测到该端口实际是 HTTP 代理（返回 HTTP 407），请将协议改为 http:// 并核对账号密码';
        }
      }
    }
    return {
      ok: false,
      proxy: summary,
      ip: null,
      loc: null,
      colo: null,
      latencyMs: Date.now() - startedAt,
      error: errorMsg,
      checkedAt: new Date().toISOString(),
    };
  } finally {
    clearTimeout(timer);
  }
}
