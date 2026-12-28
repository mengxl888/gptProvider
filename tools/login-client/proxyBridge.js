// 独立零依赖本地 SOCKS5 / SOCKS5h / SOCKS4 / HTTP / HTTPS 代理桥与连通性探测。
// 浏览器通过 --proxy-server=http://127.0.0.1:<port> 接入本桥，支持带用户名/密码的 SOCKS5 代理，
// 且对域名目标默认使用 SOCKS5 ATYP=0x03（远端 DNS 解析），避免本机 DNS 泄漏。

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export const PROXY_PROTOCOLS = ['socks5', 'socks5h', 'socks4', 'socks4a', 'http', 'https'];
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const MAX_CONNECT_HEADER_BYTES = 32 * 1024;

function badProxy(message) {
  const err = new Error(message);
  err.code = 'invalid_proxy';
  return err;
}

export function hasMaskedProxyPassword(proxyUrl) {
  if (!proxyUrl || typeof proxyUrl !== 'string') return false;
  try {
    return parseProxyUrl(proxyUrl).password === '***';
  } catch {
    return false;
  }
}

export function normalizeProxyUrl(input, {
  defaultProtocol = 'socks5',
  existingProxy = null,
  existingProxies = null,
  allowMaskedPlaceholder = false,
} = {}) {
  if (input == null) return null;
  if (typeof input !== 'string') throw badProxy('代理地址格式无效');
  const raw = input.trim();
  if (!raw) return null;
  if (/[\r\n\0\s]/.test(raw)) throw badProxy('代理地址不能包含空格或换行符');

  const proto = PROXY_PROTOCOLS.includes(String(defaultProtocol || '').toLowerCase())
    ? String(defaultProtocol).toLowerCase()
    : 'socks5';

  let candidate = raw;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    // 识别常见四段式：ip:port:user:pass
    const fourPart = /^(?<host>\[[^\]]+\]|localhost|\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9-]+(?:\.[a-z0-9-]+)+):(?<port>\d{1,5}):(?<user>[^:]+):(?<pass>[\s\S]+)$/i.exec(candidate);
    if (fourPart?.groups) {
      const { host, port, user, pass } = fourPart.groups;
      candidate = `${proto}://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
    } else {
      candidate = `${proto}://${candidate}`;
    }
  }

  const parsed = parseProxyUrl(candidate);
  // 编辑或复用代理时，若前端传回脱敏密码 *** 且主机/端口/用户名与已保存代理一致，自动沿用真实密码；
  // 若队列中找不到匹配的真实密码，禁止把字面量 *** 当作真实密码保存或探测。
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
    if (!restored && !allowMaskedPlaceholder) {
      throw badProxy('代理密码仍为脱敏占位符 ***，请填写完整代理密码（不要直接粘贴带 *** 的脱敏地址），或选择复用队列中已有代理');
    }
  }
  return formatCanonicalProxyUrl(parsed);
}

export function parseProxyUrl(proxyUrl) {
  if (typeof proxyUrl !== 'string' || !proxyUrl.trim()) throw badProxy('代理地址不能为空');
  let url;
  try {
    url = new URL(proxyUrl.trim());
  } catch {
    throw badProxy('代理地址格式无效，示例：socks5://user:pass@1.2.3.4:1080 或 1.2.3.4:1080:user:pass');
  }
  const protocol = url.protocol.replace(/:$/, '').toLowerCase();
  if (!PROXY_PROTOCOLS.includes(protocol)) {
    throw badProxy(`不支持的代理协议「${protocol}」`);
  }
  if (!url.hostname) throw badProxy('代理地址缺少主机名或 IP');
  const port = Number(url.port);
  if (!url.port || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw badProxy('代理端口必须是 1–65535 的整数');
  }
  const host = url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname;
  let username = '';
  let password = '';
  try {
    username = url.username ? decodeURIComponent(url.username) : '';
    password = url.password ? decodeURIComponent(url.password) : '';
  } catch {
    username = url.username || '';
    password = url.password || '';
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

function formatHost(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function formatCanonicalProxyUrl(parsed) {
  const auth = parsed.hasAuth
    ? `${encodeURIComponent(parsed.username)}:${encodeURIComponent(parsed.password)}@`
    : '';
  return `${parsed.protocol}://${auth}${formatHost(parsed.host)}:${parsed.port}`;
}

export function maskProxyUrl(proxyUrl) {
  if (!proxyUrl) return '';
  try {
    const p = parseProxyUrl(proxyUrl);
    const auth = p.hasAuth ? `${p.username || 'user'}:***@` : '';
    return `${p.protocol}://${auth}${formatHost(p.host)}:${p.port}`;
  } catch {
    return '***';
  }
}

function createSocketReader(socket) {
  let buf = Buffer.alloc(0);
  let ended = false;
  let failure = null;
  let waiter = null;

  const wake = () => {
    if (!waiter) return;
    const { check, resolve, reject } = waiter;
    if (failure) {
      waiter = null;
      reject(failure);
      return;
    }
    const matched = check(buf, ended);
    if (matched !== null) {
      waiter = null;
      resolve(matched);
    } else if (ended) {
      waiter = null;
      reject(new Error('代理连接在握手完成前意外关闭'));
    }
  };

  const onData = (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    wake();
  };
  const onError = (err) => {
    failure = err;
    wake();
  };
  const onClose = () => {
    ended = true;
    wake();
  };

  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);
  socket.on('end', onClose);

  return {
    readExact(n) {
      return new Promise((resolve, reject) => {
        waiter = {
          check(data) {
            if (data.length < n) return null;
            const out = Buffer.from(data.subarray(0, n));
            buf = data.subarray(n);
            return out;
          },
          resolve,
          reject,
        };
        wake();
      });
    },
    readUntil(delimiter, maxBytes = MAX_CONNECT_HEADER_BYTES) {
      const needle = Buffer.from(delimiter);
      return new Promise((resolve, reject) => {
        waiter = {
          check(data) {
            const idx = data.indexOf(needle);
            if (idx !== -1) {
              const end = idx + needle.length;
              const out = Buffer.from(data.subarray(0, end));
              buf = data.subarray(end);
              return out;
            }
            if (data.length > maxBytes) {
              failure = new Error('代理响应头超出长度限制');
              return null;
            }
            return null;
          },
          resolve,
          reject,
        };
        wake();
      });
    },
    detach() {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      socket.off('end', onClose);
      if (buf.length > 0) socket.unshift(buf);
    },
  };
}

function connectRawSocket(host, port, { useTls = false, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('连接已取消'));
    let settled = false;
    const sock = useTls
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host })
      : net.connect({ host, port });

    const done = (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      sock.off('error', onErr);
      sock.off(useTls ? 'secureConnect' : 'connect', onConnect);
      if (err) {
        try { sock.destroy(); } catch {}
        reject(err);
      } else {
        resolve(res);
      }
    };
    const onErr = (err) => done(err);
    const onConnect = () => done(null, sock);
    const onAbort = () => done(signal.reason || new Error('代理连接已取消'));
    const timer = setTimeout(() => done(new Error(`连接代理超时（${timeoutMs}ms）`)), timeoutMs);
    timer.unref?.();

    sock.once('error', onErr);
    sock.once(useTls ? 'secureConnect' : 'connect', onConnect);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function upgradeSocketToTls(socket, host, { timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      try { socket.destroy(); } catch {}
      return reject(signal.reason || new Error('连接已取消'));
    }
    let settled = false;
    const tlsSock = tls.connect({
      socket,
      servername: net.isIP(host) ? undefined : host,
    });
    const done = (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      tlsSock.off('error', onErr);
      tlsSock.off('secureConnect', onSecure);
      if (err) {
        try { tlsSock.destroy(); } catch {}
        reject(err);
      } else {
        resolve(res);
      }
    };
    const onErr = (err) => done(err);
    const onSecure = () => done(null, tlsSock);
    const onAbort = () => done(signal.reason || new Error('代理连接已取消'));
    const timer = setTimeout(() => done(new Error(`HTTPS 代理 TLS 握手超时（${timeoutMs}ms）`)), timeoutMs);
    timer.unref?.();

    tlsSock.once('error', onErr);
    tlsSock.once('secureConnect', onSecure);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function encodeSocks5Address(host) {
  const ipType = net.isIP(host);
  if (ipType === 4) {
    return Buffer.from([0x01, ...host.split('.').map(Number)]);
  }
  if (ipType === 6) {
    const buf = Buffer.alloc(17);
    buf[0] = 0x04;
    const parts = expandIpv6(host);
    for (let i = 0; i < 8; i += 1) buf.writeUInt16BE(parts[i], 1 + i * 2);
    return buf;
  }
  // 域名一律使用 ATYP=0x03（远端解析），避免本机 DNS 泄漏
  const hostBuf = Buffer.from(host, 'utf8');
  if (hostBuf.length > 255) throw new Error('目标主机名过长');
  return Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
}

function expandIpv6(ip) {
  const [leftRaw, rightRaw] = ip.split('::');
  const left = leftRaw ? leftRaw.split(':').filter(Boolean) : [];
  const right = rightRaw ? rightRaw.split(':').filter(Boolean) : [];
  const missing = 8 - left.length - right.length;
  const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  return full.map((h) => parseInt(h, 16) || 0);
}

const SOCKS5_ERRORS = {
  0x01: 'SOCKS5 代理通用失败',
  0x02: 'SOCKS5 规则集拒绝连接',
  0x03: '网络不可达',
  0x04: '目标主机不可达',
  0x05: '目标拒绝连接',
  0x06: 'TTL 超时',
  0x07: '不支持的 SOCKS5 命令',
  0x08: '不支持的地址类型',
};

async function handshakeSocks5(socket, proxy, targetHost, targetPort, { greetTimeoutMs = 0 } = {}) {
  const reader = createSocketReader(socket);
  let greetTimer = null;
  try {
    const methods = proxy.hasAuth ? [0x00, 0x02] : [0x00];
    socket.write(Buffer.from([0x05, methods.length, ...methods]));
    if (greetTimeoutMs > 0) {
      greetTimer = setTimeout(() => {
        const err = new Error(`SOCKS5 握手首包超时（${greetTimeoutMs}ms）`);
        err.code = 'socks5_greet_timeout';
        try { socket.destroy(err); } catch {}
      }, greetTimeoutMs);
      greetTimer.unref?.();
    }
    const greet = await reader.readExact(2);
    if (greetTimer) { clearTimeout(greetTimer); greetTimer = null; }
    if (greet[0] !== 0x05) {
      const err = new Error(`代理返回非 SOCKS5 协议版本（0x${greet[0].toString(16)}）`);
      err.code = 'socks5_protocol_mismatch';
      throw err;
    }
    const chosen = greet[1];
    if (chosen === 0xff) throw new Error('SOCKS5 代理拒绝认证方式（请检查是否需要用户名/密码）');
    if (chosen === 0x02) {
      const userBuf = Buffer.from(proxy.username, 'utf8');
      const passBuf = Buffer.from(proxy.password, 'utf8');
      socket.write(Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf,
      ]));
      const authRes = await reader.readExact(2);
      if (authRes[1] !== 0x00) throw new Error('SOCKS5 代理用户名或密码认证失败');
    } else if (chosen !== 0x00) {
      throw new Error(`SOCKS5 代理选择了不支持的认证方式 0x${chosen.toString(16)}`);
    }

    const addrBuf = encodeSocks5Address(targetHost);
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]));

    const head = await reader.readExact(4);
    if (head[0] !== 0x05) throw new Error('SOCKS5 建连响应格式无效');
    if (head[1] !== 0x00) {
      throw new Error(SOCKS5_ERRORS[head[1]] || `SOCKS5 建连失败（代码 0x${head[1].toString(16)}）`);
    }
    const atyp = head[3];
    if (atyp === 0x01) await reader.readExact(6);
    else if (atyp === 0x04) await reader.readExact(18);
    else if (atyp === 0x03) {
      const len = (await reader.readExact(1))[0];
      await reader.readExact(len + 2);
    } else {
      throw new Error(`SOCKS5 返回未知地址类型 0x${atyp.toString(16)}`);
    }
    reader.detach();
    return socket;
  } catch (err) {
    if (greetTimer) clearTimeout(greetTimer);
    reader.detach();
    try { socket.destroy(); } catch {}
    throw err;
  }
}

async function handshakeSocks4(socket, proxy, targetHost, targetPort) {
  const reader = createSocketReader(socket);
  try {
    const isIpv4 = net.isIP(targetHost) === 4;
    const ipBytes = isIpv4 ? targetHost.split('.').map(Number) : [0, 0, 0, 1];
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    const userBuf = Buffer.from(proxy.username || '', 'utf8');
    const parts = [Buffer.from([0x04, 0x01]), portBuf, Buffer.from(ipBytes), userBuf, Buffer.from([0x00])];
    if (!isIpv4) parts.push(Buffer.from(targetHost, 'utf8'), Buffer.from([0x00]));
    socket.write(Buffer.concat(parts));
    const reply = await reader.readExact(8);
    if (reply[1] !== 0x5a) throw new Error(`SOCKS4 代理拒绝连接（代码 0x${reply[1].toString(16)}）`);
    reader.detach();
    return socket;
  } catch (err) {
    reader.detach();
    try { socket.destroy(); } catch {}
    throw err;
  }
}

async function handshakeHttpConnect(socket, proxy, targetHost, targetPort, { greetTimeoutMs = 0 } = {}) {
  const reader = createSocketReader(socket);
  let greetTimer = null;
  try {
    const authority = `${formatHost(targetHost)}:${targetPort}`;
    const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`, 'Proxy-Connection: Keep-Alive'];
    if (proxy.hasAuth) {
      const token = Buffer.from(`${proxy.username}:${proxy.password}`, 'utf8').toString('base64');
      lines.push(`Proxy-Authorization: Basic ${token}`);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (greetTimeoutMs > 0) {
      greetTimer = setTimeout(() => {
        const err = new Error(`HTTP 代理握手响应超时（${greetTimeoutMs}ms）`);
        err.code = 'http_greet_timeout';
        try { socket.destroy(err); } catch {}
      }, greetTimeoutMs);
      greetTimer.unref?.();
    }
    const rawHeader = (await reader.readUntil('\r\n\r\n')).toString('latin1');
    if (greetTimer) { clearTimeout(greetTimer); greetTimer = null; }
    const statusLine = rawHeader.split('\r\n')[0] || '';
    const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine);
    const status = match ? Number(match[1]) : 0;
    if (status < 200 || status >= 300) {
      const err = new Error(`HTTP 代理 CONNECT 失败：${statusLine || '响应无效'}`);
      if (status === 407) err.code = 'http_proxy_auth_required';
      else if (status === 400) err.code = 'http_bad_request';
      else if (status === 0) err.code = 'http_protocol_mismatch';
      throw err;
    }
    reader.detach();
    return socket;
  } catch (err) {
    if (greetTimer) clearTimeout(greetTimer);
    reader.detach();
    try { socket.destroy(); } catch {}
    throw err;
  }
}

export async function connectThroughProxy(proxyUrl, targetHost, targetPort, {
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  greetTimeoutMs = 0,
  viaProxyUrl = null,
  signal,
} = {}) {
  const proxy = parseProxyUrl(proxyUrl);
  const useTls = proxy.protocol === 'https';
  let socket;
  const canonicalVia = viaProxyUrl ? normalizeProxyUrl(viaProxyUrl) : null;
  if (canonicalVia && canonicalVia !== formatCanonicalProxyUrl(proxy)) {
    const carrier = await connectThroughProxy(canonicalVia, proxy.host, proxy.port, {
      timeoutMs,
      signal,
    });
    socket = useTls ? await upgradeSocketToTls(carrier, proxy.host, { timeoutMs, signal }) : carrier;
  } else {
    socket = await connectRawSocket(proxy.host, proxy.port, { useTls, timeoutMs, signal });
  }
  socket.setNoDelay?.(true);

  const handshakeTimer = setTimeout(() => {
    try { socket.destroy(new Error(`代理握手超时（${timeoutMs}ms）`)); } catch {}
  }, timeoutMs);
  handshakeTimer.unref?.();
  try {
    if (proxy.protocol === 'socks5' || proxy.protocol === 'socks5h') {
      return await handshakeSocks5(socket, proxy, targetHost, targetPort, { greetTimeoutMs });
    }
    if (proxy.protocol === 'socks4' || proxy.protocol === 'socks4a') {
      return await handshakeSocks4(socket, proxy, targetHost, targetPort);
    }
    return await handshakeHttpConnect(socket, proxy, targetHost, targetPort, { greetTimeoutMs });
  } finally {
    clearTimeout(handshakeTimer);
  }
}

export function connectThroughRemoteGatewayTunnel({
  baseUrl,
  adminToken,
  proxyUrl,
  targetHost,
  targetPort,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  signal,
} = {}) {
  const canonicalProxy = normalizeProxyUrl(proxyUrl);
  if (!canonicalProxy) return Promise.reject(badProxy('代理地址不能为空'));
  const gatewayUrl = new URL(`${String(baseUrl || '').replace(/\/+$/, '')}/admin/api/accounts/proxy-tunnel`);
  const isSecure = gatewayUrl.protocol === 'https:';
  const mod = isSecure ? https : http;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('连接已取消'));
    let settled = false;
    const req = mod.request({
      protocol: gatewayUrl.protocol,
      hostname: gatewayUrl.hostname.startsWith('[') && gatewayUrl.hostname.endsWith(']')
        ? gatewayUrl.hostname.slice(1, -1)
        : gatewayUrl.hostname,
      port: Number(gatewayUrl.port) || (isSecure ? 443 : 80),
      path: `${gatewayUrl.pathname}${gatewayUrl.search}`,
      method: 'GET',
      headers: {
        authorization: `Bearer ${String(adminToken || '').trim()}`,
        connection: 'Upgrade',
        upgrade: 'gptprovider-proxy-tunnel',
        'x-proxy-url': Buffer.from(canonicalProxy, 'utf8').toString('base64'),
        'x-target-host': String(targetHost || ''),
        'x-target-port': String(targetPort || ''),
      },
    });

    const done = (err, sock) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      if (err) {
        try { req.destroy(); } catch {}
        try { sock?.destroy(); } catch {}
        reject(err);
      } else {
        resolve(sock);
      }
    };

    const onAbort = () => done(signal.reason || new Error('远端隧道连接已取消'));
    const timer = setTimeout(() => done(new Error(`远端代理中转连接超时（${timeoutMs}ms）`)), timeoutMs);
    timer.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });

    req.once('upgrade', (res, socket, head) => {
      if ((res.statusCode || 0) !== 101) {
        const err = new Error(`远端代理中转握手失败（HTTP ${res.statusCode || 0}）`);
        err.status = res.statusCode || 502;
        return done(err, socket);
      }
      socket.setNoDelay?.(true);
      if (head && head.length > 0) socket.unshift(head);
      done(null, socket);
    });

    req.once('response', (res) => {
      const chunks = [];
      res.on('data', (c) => {
        if (chunks.length < 16) chunks.push(c);
      });
      res.on('end', () => {
        const rawText = Buffer.concat(chunks).toString('utf8').trim();
        let detail = rawText;
        try {
          const parsed = JSON.parse(rawText);
          detail = parsed?.error?.message || parsed?.message || rawText;
        } catch {}
        const status = res.statusCode || 502;
        const err = new Error(detail || `远端代理中转返回 HTTP ${status}`);
        err.status = status;
        if (status === 404 || status === 405 || status === 501) {
          err.code = 'remote_tunnel_unsupported';
        }
        done(err);
      });
      res.on('error', (err) => done(err));
    });

    req.once('error', (err) => done(err));
    req.end();
  });
}

export async function probeRemoteGatewayTunnel({
  baseUrl,
  adminToken,
  proxyUrl,
  targetHost = 'chatgpt.com',
  targetPort = 443,
  timeoutMs = 8_000,
  signal,
} = {}) {
  try {
    const sock = await connectThroughRemoteGatewayTunnel({
      baseUrl,
      adminToken,
      proxyUrl,
      targetHost,
      targetPort,
      timeoutMs,
      signal,
    });
    try { sock.destroy(); } catch {}
    return { supported: true, ok: true };
  } catch (err) {
    const msg = String(err?.message || '');
    const unsupported = err?.code === 'remote_tunnel_unsupported'
      || err?.code === 'ECONNRESET'
      || [404, 405, 426, 501].includes(err?.status)
      || /socket hang up|ECONNRESET|client network socket disconnected/i.test(msg);
    if (unsupported) {
      return { supported: false, ok: false, error: msg };
    }
    return { supported: true, ok: false, error: msg };
  }
}

function makeTunnelAgent(tunnel, isSecure, servername) {
  const cleanHost = String(servername || '').replace(/^\[|\]$/g, '');
  const AgentCtor = isSecure ? https.Agent : http.Agent;
  const agent = new AgentCtor({ keepAlive: false });
  agent.createConnection = (_opts, cb) => {
    if (isSecure) {
      const tlsSock = tls.connect({
        socket: tunnel,
        servername: net.isIP(cleanHost) ? undefined : cleanHost,
        ALPNProtocols: ['http/1.1'],
      });
      tlsSock.once('secureConnect', () => {
        if (!tlsSock.destroyed) tlsSock.emit('connect');
      });
      if (typeof cb === 'function') cb(null, tlsSock);
      return tlsSock;
    }
    queueMicrotask(() => {
      if (!tunnel.destroyed) tunnel.emit('connect');
    });
    if (typeof cb === 'function') cb(null, tunnel);
    return tunnel;
  };
  return agent;
}

export async function proxiedRequest(targetUrl, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  greetTimeoutMs = 0,
  viaProxyUrl = null,
  remoteTunnel = null,
  signal,
} = {}, proxyUrl) {
  const url = typeof targetUrl === 'string' ? new URL(targetUrl) : targetUrl;
  const isSecure = url.protocol === 'https:';
  const targetPort = Number(url.port) || (isSecure ? 443 : 80);
  const host = url.hostname.startsWith('[') && url.hostname.endsWith(']') ? url.hostname.slice(1, -1) : url.hostname;
  const tunnel = remoteTunnel
    ? await connectThroughRemoteGatewayTunnel({
        baseUrl: remoteTunnel.baseUrl,
        adminToken: remoteTunnel.adminToken,
        proxyUrl,
        targetHost: host,
        targetPort,
        timeoutMs,
        signal,
      })
    : await connectThroughProxy(proxyUrl, host, targetPort, { timeoutMs, greetTimeoutMs, viaProxyUrl, signal });

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      try { tunnel.destroy(); } catch {}
      return reject(signal.reason || new Error('代理请求已取消'));
    }
    let settled = false;
    const mod = isSecure ? https : http;
    const reqHeaders = { ...headers };
    delete reqHeaders['proxy-connection'];
    delete reqHeaders['proxy-authorization'];
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      if (err) reject(err);
      else resolve(val);
    };
    const req = mod.request({
      protocol: url.protocol,
      hostname: host,
      port: targetPort,
      path: `${url.pathname}${url.search}`,
      method,
      headers: reqHeaders,
      agent: makeTunnelAgent(tunnel, isSecure, host),
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        finish(null, {
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
      res.on('error', (err) => finish(err));
    });
    const onAbort = () => {
      const reason = signal.reason || new Error('代理请求已取消');
      try { req.destroy(reason); } catch {}
      try { tunnel.destroy(reason); } catch {}
      finish(reason);
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`代理请求超时（${timeoutMs}ms）`));
    });
    req.on('error', (err) => finish(err));
    if (body) req.write(body);
    req.end();
  });
}

async function probeSingleProtocol(canonicalUrl, { probeUrl, timeoutMs, greetTimeoutMs = 0, viaProxyUrl = null, signal = null }) {
  const startedAt = Date.now();
  const res = await proxiedRequest(probeUrl, {
    method: 'GET',
    headers: { 'user-agent': 'curl/8.7.1', accept: 'text/plain' },
    timeoutMs,
    greetTimeoutMs,
    viaProxyUrl,
    signal,
  }, canonicalUrl);
  const latencyMs = Date.now() - startedAt;
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`探测站点返回 HTTP ${res.status}`);
  }
  const text = res.body.toString('utf8');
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
    proxy: maskProxyUrl(canonicalUrl),
    resolvedProxyUrl: canonicalUrl,
    detectedProtocol: parseProxyUrl(canonicalUrl).protocol,
    ip: fields.ip || null,
    loc: fields.loc || null,
    colo: fields.colo || null,
    latencyMs,
  };
}

export async function probeProxy(proxyUrl, {
  probeUrl = 'https://chatgpt.com/cdn-cgi/trace',
  timeoutMs = 12_000,
  greetTimeoutMs = 0,
  autoDetectProtocol = true,
  viaProxyUrl = null,
  signal = null,
} = {}) {
  const canonical = normalizeProxyUrl(proxyUrl);
  const originalProto = parseProxyUrl(canonical).protocol;
  const startedAt = Date.now();
  const isSocks5 = originalProto === 'socks5' || originalProto === 'socks5h';
  const effectiveSocksGreetMs = greetTimeoutMs > 0
    ? Math.min(timeoutMs, greetTimeoutMs)
    : (autoDetectProtocol && isSocks5 ? Math.min(timeoutMs, 4500) : 0);
  const effectiveHttpGreetMs = greetTimeoutMs > 0
    ? Math.min(timeoutMs, Math.max(greetTimeoutMs, 3500))
    : (autoDetectProtocol && originalProto === 'http' ? Math.min(timeoutMs, 6500) : 0);

  try {
    return await probeSingleProtocol(canonical, {
      probeUrl,
      timeoutMs,
      greetTimeoutMs: isSocks5 ? effectiveSocksGreetMs : effectiveHttpGreetMs,
      viaProxyUrl,
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    let errorMsg = err?.message || String(err);

    // 若 SOCKS5 握手首包超时或协议不匹配，很多代理商端口实际是 HTTP CONNECT（如 gost / squid）在等待 \r\n\r\n；
    // 自动尝试以 http:// 协议完成连接，成功则直接无缝切换，407 则给出明确提示。
    if (autoDetectProtocol && isSocks5 && (
      err?.code === 'socks5_greet_timeout'
      || err?.code === 'socks5_protocol_mismatch'
      || /超时|非 SOCKS5/.test(errorMsg)
    )) {
      const altHttp = canonical.replace(/^socks5h?:\/\//i, 'http://');
      const altTimeoutMs = Math.min(timeoutMs, 6500);
      const altGreetMs = Math.min(altTimeoutMs, greetTimeoutMs > 0 ? Math.max(greetTimeoutMs, 3500) : 5500);
      try {
        const altRes = await probeSingleProtocol(altHttp, {
          probeUrl,
          timeoutMs: altTimeoutMs,
          greetTimeoutMs: altGreetMs,
          viaProxyUrl,
          signal,
        });
        return { ...altRes, autoSwitchedFrom: originalProto };
      } catch (altErr) {
        if (signal?.aborted) throw altErr;
        const altMsg = altErr?.message || String(altErr);
        if (altErr?.code === 'http_proxy_auth_required' || /HTTP\/[\d.]+\s+407|HTTP 407/i.test(altMsg)) {
          errorMsg = 'SOCKS5 握手超时：检测到该端口实际是 HTTP 代理（返回 HTTP 407 认证失败），请核对代理用户名/密码并将协议改为 HTTP / HTTPS';
        }
      }
    } else if (autoDetectProtocol && originalProto === 'http' && (
      err?.code === 'http_protocol_mismatch'
      || err?.code === 'http_greet_timeout'
      || err?.code === 'http_bad_request'
      || /意外关闭|响应无效|超时|400/.test(errorMsg)
    )) {
      const altSocks = canonical.replace(/^http:\/\//i, 'socks5://');
      const altTimeoutMs = Math.min(timeoutMs, 6000);
      try {
        const altRes = await probeSingleProtocol(altSocks, {
          probeUrl,
          timeoutMs: altTimeoutMs,
          greetTimeoutMs: Math.min(altTimeoutMs, 3000),
          viaProxyUrl,
          signal,
        });
        return { ...altRes, autoSwitchedFrom: originalProto };
      } catch (altErr) {
        if (signal?.aborted) throw altErr;
        const altMsg = altErr?.message || String(altErr);
        if ((err?.code === 'http_bad_request' || /400/.test(errorMsg)) && /认证失败|用户名或密码/.test(altMsg)) {
          errorMsg = `${altMsg}（该代理端口在 HTTP CONNECT 返回 400，请核对代理密码是否正确）`;
        }
      }
    }

    return {
      ok: false,
      proxy: maskProxyUrl(canonical),
      resolvedProxyUrl: canonical,
      detectedProtocol: originalProto,
      ip: null,
      loc: null,
      colo: null,
      latencyMs: Date.now() - startedAt,
      error: errorMsg,
    };
  }
}

// 启动一个单账号专属的本地 HTTP CONNECT 代理桥，供 Chrome/Edge 的 --proxy-server 使用。
// 支持三种出站路径：本机直连上游代理、经本机前置代理链（viaProxyUrl）、或经远端 gptProvider 隧道中转（remoteTunnel）。
export async function startLocalProxyBridge(proxyUrl, { viaProxyUrl = null, remoteTunnel = null } = {}) {
  const canonical = normalizeProxyUrl(proxyUrl);
  const canonicalVia = viaProxyUrl ? normalizeProxyUrl(viaProxyUrl) : null;
  const activeSockets = new Set();
  const track = (s) => {
    if (!s) return;
    activeSockets.add(s);
    s.once('close', () => activeSockets.delete(s));
  };

  const server = http.createServer(async (req, res) => {
    let target;
    try {
      target = new URL(req.url);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Bad proxy request');
      return;
    }
    try {
      const chunks = [];
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        for await (const c of req) chunks.push(c);
      }
      const upstream = await proxiedRequest(target, {
        method: req.method,
        headers: req.headers,
        body: chunks.length ? Buffer.concat(chunks) : null,
        viaProxyUrl: canonicalVia,
        remoteTunnel,
      }, canonical);
      const outHeaders = { ...upstream.headers };
      delete outHeaders['transfer-encoding'];
      res.writeHead(upstream.status, outHeaders);
      res.end(upstream.body);
    } catch (err) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(err?.message || 'Proxy error');
    }
  });

  server.on('connect', async (req, clientSocket, head) => {
    track(clientSocket);
    const rawAuthority = String(req.url || '');
    const colonIdx = rawAuthority.lastIndexOf(':');
    const host = (colonIdx > 0 ? rawAuthority.slice(0, colonIdx) : rawAuthority).replace(/^\[|\]$/g, '');
    const port = colonIdx > 0 ? Number(rawAuthority.slice(colonIdx + 1)) : 443;
    let upstreamSocket = null;
    clientSocket.on('error', () => { try { upstreamSocket?.destroy(); } catch {} });
    try {
      upstreamSocket = remoteTunnel
        ? await connectThroughRemoteGatewayTunnel({
            baseUrl: remoteTunnel.baseUrl,
            adminToken: remoteTunnel.adminToken,
            proxyUrl: canonical,
            targetHost: host,
            targetPort: port,
            timeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
          })
        : await connectThroughProxy(canonical, host, port, {
            timeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
            viaProxyUrl: canonicalVia,
          });
      track(upstreamSocket);
      if (clientSocket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      upstreamSocket.on('error', () => { try { clientSocket.destroy(); } catch {} });
      clientSocket.once('close', () => { if (!upstreamSocket.destroyed) { try { upstreamSocket.destroy(); } catch {} } });
      upstreamSocket.once('close', () => { if (!clientSocket.destroyed) { try { clientSocket.destroy(); } catch {} } });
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

  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    proxyUrl: canonical,
    mode: remoteTunnel ? 'remote-tunnel' : (canonicalVia ? 'local-upstream' : 'local'),
    close() {
      for (const sock of activeSockets) {
        try { sock.destroy(); } catch {}
      }
      activeSockets.clear();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
