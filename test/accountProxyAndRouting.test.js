import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { handleAdmin } from '../src/admin/routes.js';
import { AccountManager, SESSION_OWNER_TTL_MS } from '../src/codex/accounts.js';
import {
  LocalProxyBridgePool,
  ProxiedWebSocket,
  normalizeProxyUrl,
  parseProxyUrl,
  probeAccountProxy,
  proxiedFetch,
  proxySummary,
} from '../src/codex/proxy.js';
import { CodexResponsesProxy } from '../src/codex/responsesProxy.js';
import { Store } from '../src/store.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// 轻量本地 SOCKS5 测试代理服务器（支持免密与 RFC 1929 用户名密码认证，记录收到的 ATYP 与目标地址）
async function startSocks5Server({ username = null, password = null, resolveHost = (h) => (h.endsWith('.test.local') ? '127.0.0.1' : h) } = {}) {
  const log = [];
  const sockets = new Set();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});
    let buf = Buffer.alloc(0);
    let stage = 'greeting';

    const tryProcess = () => {
      if (stage === 'greeting') {
        if (buf.length < 2) return;
        const ver = buf[0];
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) return;
        const methods = [...buf.subarray(2, 2 + nMethods)];
        buf = buf.subarray(2 + nMethods);
        if (ver !== 0x05) {
          client.destroy();
          return;
        }
        if (username != null) {
          if (!methods.includes(0x02)) {
            client.end(Buffer.from([0x05, 0xff]));
            return;
          }
          client.write(Buffer.from([0x05, 0x02]));
          stage = 'auth';
          tryProcess();
        } else {
          client.write(Buffer.from([0x05, 0x00]));
          stage = 'request';
          tryProcess();
        }
        return;
      }

      if (stage === 'auth') {
        if (buf.length < 2) return;
        const uLen = buf[1];
        if (buf.length < 3 + uLen) return;
        const pLen = buf[2 + uLen];
        if (buf.length < 3 + uLen + pLen) return;
        const u = buf.subarray(2, 2 + uLen).toString('utf8');
        const p = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        buf = buf.subarray(3 + uLen + pLen);
        if (u !== username || p !== password) {
          client.end(Buffer.from([0x01, 0x01]));
          return;
        }
        client.write(Buffer.from([0x01, 0x00]));
        stage = 'request';
        tryProcess();
        return;
      }

      if (stage === 'request') {
        if (buf.length < 4) return;
        const cmd = buf[1];
        const atyp = buf[3];
        if (cmd !== 0x01) {
          client.end(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
        let targetHost = '';
        let offset = 4;
        if (atyp === 0x01) {
          if (buf.length < 10) return;
          targetHost = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          offset = 8;
        } else if (atyp === 0x03) {
          if (buf.length < 5) return;
          const dLen = buf[4];
          if (buf.length < 5 + dLen + 2) return;
          targetHost = buf.subarray(5, 5 + dLen).toString('utf8');
          offset = 5 + dLen;
        } else {
          client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const targetPort = buf.readUInt16BE(offset);
        const rest = buf.subarray(offset + 2);
        buf = Buffer.alloc(0);
        stage = 'tunnel';
        log.push({ atyp, targetHost, targetPort });

        const connectHost = resolveHost(targetHost);
        const upstream = net.connect({ host: connectHost, port: targetPort }, () => {
          sockets.add(upstream);
          upstream.on('close', () => sockets.delete(upstream));
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (rest.length > 0) upstream.write(rest);
          client.off('data', onData);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.on('error', () => {
          try { client.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])); } catch {}
        });
      }
    };

    const onData = (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      tryProcess();
    };
    client.on('data', onData);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    log,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// 轻量本地 HTTP CONNECT 代理测试服务器（支持 Basic 认证）
async function startHttpConnectProxy({ username = null, password = null } = {}) {
  const log = [];
  const sockets = new Set();
  const server = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.on('connect', (req, clientSocket, head) => {
    if (username != null) {
      const expected = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
      if (req.headers['proxy-authorization'] !== expected) {
        clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        return;
      }
    }
    const [host, portStr] = req.url.split(':');
    const port = Number(portStr) || 80;
    log.push({ host: host === 'upstream.test.local' ? '127.0.0.1' : host, rawHost: host, port });
    const upstream = net.connect({ host: host === 'upstream.test.local' ? '127.0.0.1' : host, port }, () => {
      sockets.add(upstream);
      upstream.on('close', () => sockets.delete(upstream));
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    clientSocket.on('error', () => upstream.destroy());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    log,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// 简易 RFC 6455 服务端帧编解码（供测试上游 Responses WebSocket v2 服务使用）
function encodeServerWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let head;
  if (len < 126) {
    head = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    head = Buffer.allocUnsafe(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.allocUnsafe(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payloadBuf]);
}

function attachClientFrameReader(socket, onFrame) {
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      if (masked) offset += 4;
      if (buf.length < offset + len) return;
      const payload = Buffer.from(buf.subarray(offset, offset + len));
      buf = buf.subarray(offset + len);
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      onFrame(opcode, payload);
    }
  });
}

function makeFakeJwt(accountId = 'org_test_123') {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } })).toString('base64url');
  return `${header}.${payload}.sig`;
}

function mockRes() {
  const res = new EventEmitter();
  const headers = new Map();
  const chunks = [];
  Object.assign(res, {
    statusCode: 200,
    headersSent: false,
    writableFinished: false,
    destroyed: false,
    setHeader(k, v) { headers.set(String(k).toLowerCase(), v); },
    getHeader(k) { return headers.get(String(k).toLowerCase()); },
    getHeaderNames() { return [...headers.keys()]; },
    removeHeader(k) { headers.delete(String(k).toLowerCase()); },
    writeHead(status, hdrs = {}) {
      this.statusCode = status;
      this.headersSent = true;
      for (const [k, v] of Object.entries(hdrs)) this.setHeader(k, v);
    },
    write(chunk) {
      this.headersSent = true;
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) this.write(chunk);
      this.headersSent = true;
      this.writableFinished = true;
      this.emit('close');
    },
    text() { return Buffer.concat(chunks).toString('utf8'); },
    json() { return JSON.parse(this.text()); },
  });
  return res;
}

test('normalizeProxyUrl supports standard URLs, shorthand host:port:user:pass, masking, and password preservation', () => {
  assert.equal(normalizeProxyUrl(null), null);
  assert.equal(normalizeProxyUrl('   '), null);
  assert.equal(normalizeProxyUrl('1.2.3.4:1080'), 'socks5://1.2.3.4:1080');
  assert.equal(normalizeProxyUrl('1.2.3.4:8080', { defaultProtocol: 'http' }), 'http://1.2.3.4:8080');
  assert.equal(normalizeProxyUrl('1.2.3.4:1080:alice:p@ss:word'), 'socks5://alice:p%40ss%3Aword@1.2.3.4:1080');
  assert.equal(normalizeProxyUrl('socks5h://bob:sec@proxy.example.com:1080'), 'socks5h://bob:sec@proxy.example.com:1080');

  const saved = 'socks5://alice:superSecret@10.0.0.8:1080';
  const summary = proxySummary(saved);
  assert.deepEqual(summary, {
    protocol: 'socks5',
    host: '10.0.0.8',
    port: 1080,
    username: 'alice',
    hasAuth: true,
    short: 'socks5://10.0.0.8:1080',
    masked: 'socks5://alice:***@10.0.0.8:1080',
  });
  // 前端提交未改动的脱敏占位 *** 时保留已存密码；切换协议也保留原密码
  assert.equal(normalizeProxyUrl(summary.masked, { existingProxy: saved }), saved);
  assert.equal(normalizeProxyUrl('http://alice:***@10.0.0.8:1080', { existingProxy: saved }), 'http://alice:superSecret@10.0.0.8:1080');
  // 用户显式输入新密码时覆盖
  assert.equal(normalizeProxyUrl('socks5://alice:newPass@10.0.0.8:1080', { existingProxy: saved }), 'socks5://alice:newPass@10.0.0.8:1080');

  assert.equal(parseProxyUrl(saved).password, 'superSecret');
  // 禁止把未匹配的脱敏占位 *** 当作真实密码保存
  assert.throws(() => normalizeProxyUrl('http://alice:***@10.0.0.9:1080', { existingProxy: saved }), { status: 400, code: 'invalid_proxy' });
  assert.throws(() => normalizeProxyUrl('ftp://1.2.3.4:21'), { status: 400, code: 'invalid_proxy' });
  assert.throws(() => normalizeProxyUrl('socks5://1.2.3.4'), { status: 400, code: 'invalid_proxy' });
});

test('SOCKS5 auth tunnel routes CodexResponsesProxy WebSocket v2 (multi-turn reuse + large frames), HTTP SSE, LocalProxyBridgePool, and probeAccountProxy', async (t) => {
  let wsConnections = 0;
  let wsRequests = 0;
  const largePadding = 'x'.repeat(70_000);

  const upstream = http.createServer((req, res) => {
    if (req.url === '/cdn-cgi/trace') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('fl=29f1\nip=198.51.100.88\nts=1700000000\nloc=US\ncolo=SJC\n');
      return;
    }
    if (req.url === '/backend-api/codex/responses' && req.method === 'POST') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'x-request-id': 'req_http_proxied',
        'set-cookie': ['__cflb=lb1; Path=/', '__oailb=lb2; Path=/'],
      });
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_http_1', model: 'gpt-5.4' } })}\n\n`);
      res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'via-http-proxy' }] } })}\n\n`);
      res.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_http_1', model: 'gpt-5.4', status: 'completed', usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 80 }, output_tokens: 10 } } })}\n\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wsSockets = new Set();
  upstream.on('upgrade', (req, socket) => {
    wsConnections++;
    wsSockets.add(socket);
    socket.on('close', () => wsSockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'));

    let pongs = 0;
    attachClientFrameReader(socket, (opcode, payload) => {
      if (opcode === 0x0a) {
        pongs++;
        return;
      }
      if (opcode === 0x08) {
        socket.end(encodeServerWsFrame(0x08, payload.subarray(0, 2)));
        return;
      }
      if (opcode !== 0x01) return;
      const msg = JSON.parse(payload.toString('utf8'));
      assert.equal(msg.type, 'response.create');
      assert.equal(typeof msg.prompt, 'undefined');
      assert.ok(msg.input[0].content.length > 65536, '70KB client masked frame decoded intact');
      wsRequests++;
      // 先发一个 Ping 帧验证客户端自动回 Pong，再回完整 Responses 事件流
      socket.write(encodeServerWsFrame(0x09, Buffer.from('ping')));
      const id = `resp_ws_${wsRequests}`;
      const frames = [
        { type: 'codex.response.metadata', headers: { 'x-request-id': `req_ws_${wsRequests}`, 'x-codex-turn-state': `ts_${wsRequests}` } },
        { type: 'response.created', response: { id, model: 'gpt-5.4' } },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `turn-${wsRequests}-ok-${pongs}` }] } },
        { type: 'response.completed', response: { id, model: 'gpt-5.4', status: 'completed', usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 900 }, output_tokens: 20 } } },
      ];
      for (const f of frames) {
        socket.write(encodeServerWsFrame(0x01, Buffer.from(JSON.stringify(f), 'utf8')));
      }
    });
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  const socks = await startSocks5Server({ username: 'u1', password: 'p1' });
  const httpProxy = await startHttpConnectProxy({ username: 'hu', password: 'hp' });
  const bridgePool = new LocalProxyBridgePool();
  t.after(async () => {
    bridgePool.closeAll();
    for (const s of wsSockets) s.destroy();
    await socks.close();
    await httpProxy.close();
    await new Promise((resolve) => upstream.close(resolve));
  });

  const socksUrl = `socks5://u1:p1@127.0.0.1:${socks.port}`;
  const httpProxyUrl = `http://hu:hp@127.0.0.1:${httpProxy.port}`;

  // 1. probeAccountProxy 出口 IP 检测（验证域名走 ATYP=0x03 远端 DNS 解析，无本地 DNS 泄漏）
  const probe = await probeAccountProxy(socksUrl, {
    probeUrl: `http://chatgpt.test.local:${upstreamPort}/cdn-cgi/trace`,
  });
  assert.equal(probe.ok, true);
  assert.equal(probe.ip, '198.51.100.88');
  assert.equal(probe.loc, 'US');
  assert.equal(probe.colo, 'SJC');
  assert.equal(socks.log.at(-1).atyp, 0x03);
  assert.equal(socks.log.at(-1).targetHost, 'chatgpt.test.local');

  // 错误密码应返回结构化 proxy_error
  const badProbe = await probeAccountProxy(`socks5://u1:wrong@127.0.0.1:${socks.port}`, {
    probeUrl: `http://chatgpt.test.local:${upstreamPort}/cdn-cgi/trace`,
  });
  assert.equal(badProbe.ok, false);
  assert.match(badProbe.error, /认证失败/);

  // 2. LocalProxyBridgePool 将 codex app-server 的 HTTP CONNECT 桥接到上游 SOCKS5 认证代理
  const bridgeEnv = await bridgePool.envFor(socksUrl);
  assert.match(bridgeEnv.HTTPS_PROXY, /^http:\/\/127\.0\.0\.1:\d+$/);
  const viaBridge = await proxiedFetch(`http://chatgpt.test.local:${upstreamPort}/cdn-cgi/trace`, {}, bridgeEnv.HTTPS_PROXY);
  assert.equal(viaBridge.status, 200);
  assert.match(await viaBridge.text(), /ip=198\.51\.100\.88/);

  // 3. CodexResponsesProxy 走账号专属 SOCKS5 代理完成多轮 WebSocket v2 复用 + 切换 HTTP CONNECT 代理后自动断开旧连接
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-e2e-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const acc = store.upsertAccount({ id: 'acc1', label: 'Pro-US', status: 'ready', email: 'us@example.com', planType: 'pro', proxy: socksUrl });
  store.data.activeAccountId = acc.id;
  const accounts = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: new Set(['respect_system_proxy', 'system_proxy_fallback']) });
  t.after(() => accounts.shutdown());
  accounts.responsesAuth = async () => ({ accessToken: makeFakeJwt('org_1'), accountId: 'org_1' });

  const responsesProxy = new CodexResponsesProxy({
    accounts,
    store,
    codex: { version: '0.174.0' },
    httpUrl: `http://upstream.test.local:${upstreamPort}/backend-api/codex/responses`,
    wsUrl: `ws://upstream.test.local:${upstreamPort}/backend-api/codex/responses`,
  });
  t.after(() => responsesProxy.closeSessions());

  const runWsTurn = async (turnId) => {
    const diags = [];
    const req = {
      headers: {
        'user-agent': 'codex_cli_rs/0.174.0',
        'thread-id': 'thread-proxy-1',
        'x-codex-turn-metadata': JSON.stringify({ thread_id: 'thread-proxy-1', turn_id: turnId }),
      },
      log: {
        request() {},
        account() {},
        upstreamRequest() {},
        responseId() {},
        resolvedModel() {},
        usage() {},
        firstToken() {},
        fail() {},
        diag(d) { diags.push(d); },
      },
    };
    const res = mockRes();
    await responsesProxy.handle(req, res, {
      model: 'gpt-5.4',
      stream: false,
      input: `hello ${largePadding}`,
    });
    return { body: res.json(), upstreamDiag: diags.find((d) => d.upstream)?.upstream };
  };

  const t1 = await runWsTurn('turn-1');
  assert.equal(t1.body.id, 'resp_ws_1');
  assert.equal(t1.upstreamDiag.transport, 'websocket');
  assert.equal(t1.upstreamDiag.wsReused, false);
  assert.equal(t1.upstreamDiag.proxy, `socks5://127.0.0.1:${socks.port}`);
  assert.equal(wsConnections, 1);

  const t2 = await runWsTurn('turn-2');
  assert.equal(t2.body.id, 'resp_ws_2');
  assert.equal(t2.upstreamDiag.wsReused, true, 'second turn reuses pooled SOCKS5 WebSocket v2 connection');
  assert.equal(wsConnections, 1);

  // 更新该账号代理为 HTTP CONNECT 代理并重置传输池：下一轮必须走新代理建立新连接
  accounts.updateProxy('acc1', httpProxyUrl);
  responsesProxy.resetAccountTransport('acc1');
  const t3 = await runWsTurn('turn-3');
  assert.equal(t3.body.id, 'resp_ws_3');
  assert.equal(t3.upstreamDiag.wsReused, false);
  assert.equal(t3.upstreamDiag.proxy, `http://127.0.0.1:${httpProxy.port}`);
  assert.equal(wsConnections, 2);
  assert.equal(httpProxy.log.length, 1);
  assert.equal(httpProxy.log[0].rawHost, 'upstream.test.local');

  // 切换传输策略为 http，验证 proxiedFetch 流式 SSE 与 Set-Cookie 正常透传
  store.data.settings.responsesTransport = 'http';
  const reqHttp = { headers: { 'user-agent': 'codex_cli_rs/0.174.0', 'thread-id': 'thread-http-1' }, log: { request() {}, account() {}, upstreamRequest() {}, responseId() {}, resolvedModel() {}, usage() {}, firstToken() {}, fail() {}, diag() {} } };
  const resHttp = mockRes();
  await responsesProxy.handle(reqHttp, resHttp, { model: 'gpt-5.4', stream: false, input: 'hi' });
  assert.equal(resHttp.json().id, 'resp_http_1');
  assert.equal(httpProxy.log.length, 2);
});

test('AccountManager disables system_proxy_fallback in config.toml when account proxy is configured', async (t) => {
  const socks = await startSocks5Server();
  t.after(() => socks.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new Store(dir);
  const manager = new AccountManager({
    store,
    dataDir: dir,
    cmd: { command: process.execPath, prefixArgs: ['-e', 'process.exit(1)'] },
    featureNames: new Set(['shell_tool', 'respect_system_proxy', 'system_proxy_fallback']),
  });
  t.after(() => manager.shutdown());

  const acc = manager.createAccount('ProxyAcc', { proxy: `127.0.0.1:${socks.port}:user1:pass1` });
  assert.equal(acc.proxy, `socks5://user1:pass1@127.0.0.1:${socks.port}`);
  // list() 对外返回脱敏后的代理摘要，绝不暴露明文密码
  const listed = manager.list()[0];
  assert.equal(listed.proxy.masked, `socks5://user1:***@127.0.0.1:${socks.port}`);
  assert.equal(JSON.stringify(listed).includes('pass1'), false);

  await assert.rejects(() => manager.getClient(acc.id));
  const cfg = fs.readFileSync(path.join(manager.paths(acc.id).home, 'config.toml'), 'utf8');
  assert.match(cfg, /respect_system_proxy = false/);
  assert.match(cfg, /system_proxy_fallback = false/);
});

test('Smart traffic distribution: 1-key-1-account affinity, manual pin, idle-first overflow, active session cache stickiness, and auto-cooldown', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-route-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new Store(dir);
  store.data.settings.accountStrategy = 'api_key';
  store.data.settings.accountMaxConcurrent = 2;
  store.data.settings.accountMaxRequestsPerMinute = 30;
  for (const id of ['a', 'b', 'c']) {
    store.upsertAccount({ id, label: `Acc-${id}`, email: `${id}@example.com`, status: 'ready', planType: 'pro', weight: 1 });
  }
  store.data.activeAccountId = 'a';
  const k1 = store.createApiKey({ name: 'Key-1', channel: 'codex' }).record;
  const k2 = store.createApiKey({ name: 'Key-2', channel: 'codex' }).record;

  const m = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: new Set() });
  t.after(() => m.shutdown());

  let now = Date.UTC(2026, 11, 8, 10, 0, 0);

  // 1. 手动将 k1 固定绑定到账号 a
  m.keyBindings.setBinding(k1.id, 'a', { pinned: true, now });
  assert.equal(m.keyBindings.isPinned(k1.id), true);
  assert.equal(m.pickAccount({ apiKeyId: k1.id, affinityKey: 'thread-1', now }).id, 'a');

  // 2. 让账号 b 处于部分忙碌（并发 1/2，仍有余量），账号 c 完全空闲（并发 0/2）：
  //    当账号 a 遇到 429 进入短时冷却时，新会话 thread-2 必须优先匹配完全空闲的 c，且不破坏 k1 -> a 的归属绑定！
  const slotB = m.queue.acquire('b', { now });
  t.after(() => slotB.release());
  m.observeAttempt({ id: 'a', ok: false, status: 429, code: 'rate_limit_exceeded', retryAfter: '30' }, now);
  assert.equal(m.isCooling('a', now), true);

  const note = {};
  const overflowPick = m.pickAccount({ apiKeyId: k1.id, affinityKey: 'thread-2', note, now });
  assert.equal(overflowPick.id, 'c', 'strictly idle account c (active=0) is chosen over partially busy account b (active=1)');
  assert.equal(note.skipped, 'a');
  assert.equal(m.keyBindings.accountOf(k1.id), 'a', 'k1 keeps its home binding on a during transient cooldown');

  // 3. 10 秒后账号 a 成功恢复（解除冷却）：
  //    - 已经在账号 c 上建立了上下文缓存的活跃长会话 thread-2 继续粘在 c 上，避免中途跳号导致 100k+ 提示词缓存失效；
  //    - 全新开启的会话 thread-3 立即回到主绑定账号 a！
  now += 10_000;
  m.observeAttempt({ id: 'a', ok: true, status: 200 }, now);
  assert.equal(m.isCooling('a', now), false);

  assert.equal(m.pickAccount({ apiKeyId: k1.id, affinityKey: 'thread-2', now }).id, 'c', 'ongoing thread-2 stays sticky on c for cache hit');
  assert.equal(m.pickAccount({ apiKeyId: k1.id, affinityKey: 'thread-3', now }).id, 'a', 'new thread-3 immediately returns to home account a');

  // 4. 超过活跃会话缓存周期（SESSION_OWNER_TTL_MS）后，thread-2 再次发起时也自然回到主账号 a
  now += SESSION_OWNER_TTL_MS + 1000;
  assert.equal(m.pickAccount({ apiKeyId: k1.id, affinityKey: 'thread-2', now }).id, 'a');

  // 5. 换账号重试（#pickRetry）同样严格优先挑选完全空闲且未冷却的账号
  const retry = { tried: new Set(['a']), current: 'a', needsImage: false };
  assert.equal(m.pickAccount({ apiKeyId: k2.id, retry, now }).id, 'c', 'failover retry prefers idle account c over busy account b');
});

test('Admin routes manage account proxy config, mask passwords, test proxy exit IP, reset WS pool, and pin API keys', async (t) => {
  const upstream = http.createServer((req, res) => {
    if (req.url === '/cdn-cgi/trace') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ip=203.0.113.9\nloc=JP\ncolo=NRT\n');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const socks = await startSocks5Server({ username: 'adminu', password: 'secretp' });
  t.after(async () => {
    await socks.close();
    await new Promise((resolve) => upstream.close(resolve));
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-proxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const accounts = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: new Set() });
  t.after(() => accounts.shutdown());
  accounts.startLogin = async () => ({ loginId: 'l1', method: 'device', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234', startedAt: new Date().toISOString() });

  const resetIds = [];
  const ctx = {
    store,
    accounts,
    upstreams: { list: () => [] },
    codex: { info: () => ({}), version: '0.174.0' },
    images: {},
    requestLog: { enabled: false, keyUsage: () => ({}) },
    updater: { info: () => ({ version: '1.7.0' }) },
    alerts: { info: () => ({ enabled: false, feishu: {}, firing: [] }) },
    accountResponses: { resetAccountTransport: (id) => resetIds.push(id) },
  };

  const callAdmin = async (method, urlPath, body = {}) => {
    const req = { method, headers: {} };
    const res = mockRes();
    await handleAdmin(req, res, new URL(`http://localhost${urlPath}`), body, ctx);
    return res.json();
  };

  // 1. POST /admin/api/accounts 支持创建时直接附带四段式代理且返回结果不含明文密码
  const created = await callAdmin('POST', '/admin/api/accounts', {
    label: 'JP-Account',
    method: 'device',
    proxy: `127.0.0.1:${socks.port}:adminu:secretp`,
    proxyProtocol: 'socks5',
  });
  const accId = created.account.id;
  assert.equal(created.account.proxy.masked, `socks5://adminu:***@127.0.0.1:${socks.port}`);
  assert.equal(JSON.stringify(created).includes('secretp'), false);

  // 2. PATCH /admin/api/accounts/:id 修改代理时自动触发 accountResponses.resetAccountTransport
  const patched = await callAdmin('PATCH', `/admin/api/accounts/${accId}`, {
    label: 'JP-Pro-01',
    weight: 5,
    proxy: `socks5h://adminu:***@127.0.0.1:${socks.port}`,
  });
  assert.equal(patched.account.label, 'JP-Pro-01');
  assert.equal(patched.account.weight, 5);
  assert.equal(patched.account.proxy.protocol, 'socks5h');
  assert.deepEqual(resetIds, [accId]);
  // 密码通过 *** 保留成功
  assert.equal(store.getAccount(accId).proxy, `socks5h://adminu:secretp@127.0.0.1:${socks.port}`);

  // 3. 测试代理接口并把检测结果写回账号
  const check = await accounts.testProxy(accId, {
    probeUrl: `http://chatgpt.test.local:${upstream.address().port}/cdn-cgi/trace`,
  });
  assert.equal(check.ok, true);
  assert.equal(check.ip, '203.0.113.9');
  assert.equal(check.loc, 'JP');

  // 4. 创建并手动固定绑定下游 API Key 到该账号，再通过 GET /state 验证 boundPinned
  const keyCreated = await callAdmin('POST', '/admin/api/keys', {
    name: 'Dev-Key-JP',
    channel: 'codex',
    boundAccountId: accId,
  });
  const state = await callAdmin('GET', '/admin/api/state');
  const keyInfo = state.apiKeys.find((k) => k.id === keyCreated.record.id);
  assert.equal(keyInfo.boundAccountId, accId);
  assert.equal(keyInfo.boundPinned, true);

  // 解除固定绑定
  await callAdmin('PATCH', `/admin/api/keys/${keyInfo.id}`, { boundAccountId: 'auto' });
  const stateAfter = await callAdmin('GET', '/admin/api/state');
  const keyAfter = stateAfter.apiKeys.find((k) => k.id === keyInfo.id);
  assert.equal(keyAfter.boundAccountId, null);
  assert.equal(keyAfter.boundPinned, false);
});

test('public/admin.html inline JavaScript compiles cleanly without syntax errors', () => {
  const html = fs.readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
  const match = /<script>([\s\S]*?)<\/script>/i.exec(html);
  assert.ok(match, 'inline <script> block exists in public/admin.html');
  assert.doesNotThrow(() => new vm.Script(match[1], { filename: 'public/admin.html' }));

  // 运行时校验冷却标签与共享代理 IP 告警渲染不依赖未定义的局部变量（如 st）
  const snippet = match[1].match(/const COOLDOWN_REASON[\s\S]*?function compactProxyCell[\s\S]*?\n\}/);
  assert.ok(snippet, 'cooldown and proxy helper functions exist in public/admin.html');
  const now = Date.now();
  const ctx = {
    S: {
      state: {
        accounts: [
          { id: 'a1', label: 'A1', status: 'ready', enabled: true, coolingUntil: now + 180_000, cooldownReason: 'overloaded', cooldownModel: 'gpt-6.3-astra', cooldownShield: true, proxy: { host: '1.2.3.4', short: 'socks5://1.2.3.4:1080', hasAuth: true }, proxyCheck: { ok: true, ip: '1.2.3.4', loc: 'US', latencyMs: 25, checkedAt: now } },
          { id: 'a2', label: 'A2', status: 'ready', enabled: true, proxy: { host: '1.2.3.4', short: 'socks5://1.2.3.4:1080', hasAuth: true }, proxyCheck: { ok: true, ip: '1.2.3.4', loc: 'US', latencyMs: 30, checkedAt: now } },
          { id: 'a3', label: 'A3', status: 'ready', enabled: true, proxy: { host: '5.6.7.8', short: 'socks5://5.6.7.8:1080', hasAuth: false } },
        ],
      },
    },
    esc: (v) => String(v ?? ''),
    icon: () => '',
    fmtTime: () => 'now',
  };
  vm.runInNewContext(`${snippet[0]}; this.out = { chip1: cooldownChip(S.state.accounts[0], ${now}), cell1: compactProxyCell(S.state.accounts[0]), bar1: accountProxyBarHtml(S.state.accounts[0]), cell3: compactProxyCell(S.state.accounts[2]) };`, ctx);
  assert.match(ctx.out.chip1, /上游过载避让\(gpt-6\.3-astra\) · 180s/);
  assert.match(ctx.out.chip1, /保护中/);
  assert.match(ctx.out.cell1, /共用 IP（\+1）/);
  assert.match(ctx.out.bar1, /共用 IP（\+1）/);
  assert.doesNotMatch(ctx.out.cell3, /共用 IP/);

  // 校验账号一键复制与批量复制控件及逻辑存在且兼容未登录账号（回退复制备注名）
  assert.match(html, /id="acc-copy-visible"/);
  assert.match(html, /data-acc="copy"/);
  const copyHelper = match[1].match(/const accountCopyValue =[\s\S]*?\n\}/);
  assert.ok(copyHelper, 'accountCopyValue helper exists in public/admin.html');
  const copyCtx = { icon: () => '' };
  vm.runInNewContext(`${copyHelper[0]}; this.out = [accountCopyValue({ email: 'u@example.com', label: 'remark' }), accountCopyValue({ email: null, label: 'pending@icloud.com' }), accountCopyValue({ email: '', label: '' })];`, copyCtx);
  assert.deepEqual([...copyCtx.out], ['u@example.com', 'pending@icloud.com', '']);
});
