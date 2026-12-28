import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { handleProxyTunnelUpgrade } from '../src/codex/proxyTunnel.js';
import { buildFillInputScript } from '../tools/login-client/browserCdp.js';
import { createCallbackHub, parseExpectedOAuthCallback, startLocalCallbackServer } from '../tools/login-client/callbackServer.js';
import { GatewayApiClient } from '../tools/login-client/gatewayApi.js';
import { createClientServer } from '../tools/login-client/index.js';
import { parseAccountsInput } from '../tools/login-client/parser.js';
import { isRemoteAccountExpired, LoginPipelineManager } from '../tools/login-client/pipeline.js';
import {
  maskProxyUrl,
  normalizeProxyUrl,
  probeProxy,
  probeRemoteGatewayTunnel,
  startLocalProxyBridge,
} from '../tools/login-client/proxyBridge.js';
import { generateTotp, parseTotpInput, validateTotpSecret } from '../tools/login-client/totp.js';

test('RFC 6238 TOTP generator matches standard test vectors and otpauth URI parsing', () => {
  // RFC 6238 SHA-1 secret = "12345678901234567890" -> Base32: GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
  const secret = 'GEZD GNBV-GY3T QOJQ GEZD GNBV GY3T QOJQ';
  assert.equal(generateTotp(secret, { nowMs: 59 * 1000 }).code, '287082');
  assert.equal(generateTotp(secret, { nowMs: 1111111109 * 1000 }).code, '081804');
  assert.equal(generateTotp(secret, { nowMs: 1234567890 * 1000 }).code, '005924');

  const uri = 'otpauth://totp/OpenAI:alice%40example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8&period=30&algorithm=SHA1';
  const parsed = parseTotpInput(uri);
  assert.equal(parsed.digits, 8);
  assert.equal(parsed.period, 30);
  assert.equal(generateTotp(uri, { nowMs: 59 * 1000 }).code, '94287082');

  assert.equal(validateTotpSecret('invalid-char-1890!').ok, false);
  assert.equal(validateTotpSecret('JBSWY3DPEHPK3PXP').ok, true);

  // 支持 https://2fa.show/<SECRET>、https://2fa.live/tok/<SECRET> 与 ?secret= 链接本地离线算码
  assert.equal(generateTotp('https://2fa.show/GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', { nowMs: 59 * 1000 }).code, '287082');
  assert.equal(generateTotp('https://2fa.live/tok/GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', { nowMs: 59 * 1000 }).code, '287082');
  assert.equal(generateTotp('https://example.test/otp?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', { nowMs: 59 * 1000 }).code, '287082');
});

test('parseAccountsInput parses ----, CSV with header, JSON, smart proxy fallback, and dedupes emails', () => {
  const text = [
    '# 注释行会被跳过',
    'alice@example.com----Pass123----JBSWY3DPEHPK3PXP----1.2.3.4:1080:u1:p1----美区01',
    // 跳过 2FA 直接在第 3 列写 SOCKS5 代理，自动识别为 proxy
    'bob@example.com----Pass456----5.6.7.8:1080:u2:p2',
    // 批次内同邮箱去重（保留后一条）
    'ALICE@example.com----PassNew----JBSWY3DPEHPK3PXP----socks5://u3:p3@9.9.9.9:1080----美区01更新',
    'bad-line-without-at----pass',
  ].join('\n');

  const res = parseAccountsInput(text);
  assert.equal(res.duplicatesInBatch, 1);
  assert.equal(res.errors.length, 1);
  assert.equal(res.items.length, 2);

  const alice = res.items.find((x) => x.normalizedEmail === 'alice@example.com');
  assert.equal(alice.password, 'PassNew');
  assert.equal(alice.proxy, 'socks5://u3:p3@9.9.9.9:1080');
  assert.equal(alice.label, '美区01更新');

  const bob = res.items.find((x) => x.normalizedEmail === 'bob@example.com');
  assert.equal(bob.totp, '');
  assert.equal(bob.proxy, 'socks5://u2:p2@5.6.7.8:1080');

  const csv = [
    'email,password,2fa,proxy,label',
    'carol@example.com,Secret9,JBSWY3DPEHPK3PXP,socks5://u:p@10.0.0.1:1080,节点C',
  ].join('\n');
  const csvRes = parseAccountsInput(csv);
  assert.equal(csvRes.errors.length, 0);
  assert.equal(csvRes.items.length, 1);
  assert.equal(csvRes.items[0].email, 'carol@example.com');
  assert.equal(csvRes.items[0].totp, 'JBSWY3DPEHPK3PXP');

  const jsonRes = parseAccountsInput(JSON.stringify([
    { email: 'dave@example.com', pass: 'P@ss', '2fa': 'JBSWY3DPEHPK3PXP', socks5: '10.0.0.2:1080:du:dp' },
  ]));
  assert.equal(jsonRes.errors.length, 0);
  assert.equal(jsonRes.items[0].proxy, 'socks5://du:dp@10.0.0.2:1080');
  assert.equal(maskProxyUrl(jsonRes.items[0].proxy), 'socks5://du:***@10.0.0.2:1080');

  // 2FA 为 https://2fa.show/<BASE32> 链接时（无论是否附带代理），都不应误判为代理地址，且自动提取纯 Base32 密钥
  const twoFaUrlRes = parseAccountsInput([
    'eve@example.com----Pass789----https://2fa.show/GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ----socks5://u:p@1.2.3.4:7690',
    'frank@example.com----Pass000----https://2fa.live/tok/JBSWY3DPEHPK3PXP',
  ].join('\n'));
  assert.equal(twoFaUrlRes.errors.length, 0);
  assert.equal(twoFaUrlRes.items.length, 2);
  assert.equal(twoFaUrlRes.items[0].totp, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.equal(twoFaUrlRes.items[0].proxy, 'socks5://u:p@1.2.3.4:7690');
  assert.equal(twoFaUrlRes.items[1].totp, 'JBSWY3DPEHPK3PXP');
  assert.equal(twoFaUrlRes.items[1].proxy, null);
});

test('local callback server rejects wrong state and captures matching OAuth callback URL', async (t) => {
  const freePort = await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

  const authUrl = `https://auth.openai.com/oauth/authorize?redirect_uri=${encodeURIComponent(`http://localhost:${freePort}/auth/callback`)}&state=state_ok_42`;
  const expected = parseExpectedOAuthCallback(authUrl);
  assert.deepEqual(expected, { port: freePort, pathname: '/auth/callback', state: 'state_ok_42' });

  const srv = await startLocalCallbackServer({
    port: expected.port,
    pathname: expected.pathname,
    expectedState: expected.state,
  });
  t.after(() => srv.close());

  const waitPromise = srv.waitForCallback();
  const badRes = await fetch(`http://127.0.0.1:${freePort}/auth/callback?code=abc&state=wrong`);
  assert.equal(badRes.status, 400);

  const okRes = await fetch(`http://127.0.0.1:${freePort}/auth/callback?code=oauth_code_99&state=state_ok_42`);
  assert.equal(okRes.status, 200);
  const captured = await waitPromise;
  assert.equal(captured.hasError, false);
  assert.equal(captured.code, 'oauth_code_99');
  assert.equal(captured.callbackUrl, `http://localhost:${freePort}/auth/callback?code=oauth_code_99&state=state_ok_42`);
});

test('local HTTP CONNECT proxy bridge tunnels traffic through an authenticated SOCKS5 proxy', async (t) => {
  // 1. 模拟目标 TCP/HTTP 服务
  const targetServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`hello-via-socks5:${req.url}`);
  });
  await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => targetServer.close(resolve)));
  const targetPort = targetServer.address().port;

  // 2. 模拟带用户名密码认证的 SOCKS5 服务器
  let authedUser = null;
  let authedPass = null;
  const socksServer = net.createServer((sock) => {
    let stage = 'greet';
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greet') {
        if (buf.length < 2) return;
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) return;
        buf = buf.subarray(2 + nMethods);
        stage = 'auth';
        sock.write(Buffer.from([0x05, 0x02])); // 要求用户名/密码认证
      }
      if (stage === 'auth') {
        if (buf.length < 2) return;
        const uLen = buf[1];
        if (buf.length < 2 + uLen + 1) return;
        const pLen = buf[2 + uLen];
        if (buf.length < 3 + uLen + pLen) return;
        authedUser = buf.subarray(2, 2 + uLen).toString('utf8');
        authedPass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        buf = buf.subarray(3 + uLen + pLen);
        stage = 'connect';
        sock.write(Buffer.from([0x01, authedUser === 's5u' && authedPass === 's5p' ? 0x00 : 0x01]));
      }
      if (stage === 'connect') {
        if (buf.length < 4) return;
        const atyp = buf[3];
        let destHost = '';
        let offset = 4;
        if (atyp === 0x01) {
          if (buf.length < 10) return;
          destHost = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          offset = 8;
        } else if (atyp === 0x03) {
          if (buf.length < 5) return;
          const len = buf[4];
          if (buf.length < 5 + len + 2) return;
          destHost = buf.subarray(5, 5 + len).toString('utf8');
          offset = 5 + len;
        } else {
          sock.destroy();
          return;
        }
        const destPort = buf.readUInt16BE(offset);
        const rest = buf.subarray(offset + 2);
        buf = Buffer.alloc(0);
        stage = 'piped';

        const upstream = net.connect({ host: destHost === 'localhost' ? '127.0.0.1' : destHost, port: destPort }, () => {
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (rest.length) upstream.write(rest);
          sock.pipe(upstream);
          upstream.pipe(sock);
        });
        upstream.on('error', () => sock.destroy());
      }
    });
  });
  await new Promise((resolve) => socksServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => socksServer.close(resolve)));
  const socksPort = socksServer.address().port;

  // 3. 启动本地 HTTP CONNECT 代理桥并经由它向 targetServer 发起 CONNECT + HTTP 请求
  const proxyUrl = normalizeProxyUrl(`127.0.0.1:${socksPort}:s5u:s5p`);
  const bridge = await startLocalProxyBridge(proxyUrl);
  t.after(() => bridge.close());

  const responseText = await new Promise((resolve, reject) => {
    const client = net.connect(bridge.port, '127.0.0.1', () => {
      client.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
    });
    let raw = '';
    let established = false;
    client.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      if (!established && raw.includes('\r\n\r\n')) {
        established = true;
        assert.match(raw, /^HTTP\/1\.1 200 Connection Established/);
        raw = '';
        client.write(`GET /ping HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`);
      }
    });
    client.on('end', () => resolve(raw));
    client.on('error', reject);
  });

  assert.equal(authedUser, 's5u');
  assert.equal(authedPass, 's5p');
  assert.match(responseText, /hello-via-socks5:\/ping/);
});

test('probeProxy auto-detects gost-style HTTP CONNECT proxy when configured as socks5 and reports 407 clearly', async (t) => {
  // 1. 模拟 trace 探测目标
  const traceServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ip=204.1.88.140\nloc=US\ncolo=SJC\n');
  });
  await new Promise((resolve) => traceServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => traceServer.close(resolve)));
  const tracePort = traceServer.address().port;

  // 2. 模拟 gost HTTP CONNECT 代理：收到 4 字节 SOCKS5 握手包时不回复（等 \r\n\r\n），收到 HTTP CONNECT 时校验 Basic 认证
  const expectedAuth = `Basic ${Buffer.from('gostUser:gostPass').toString('base64')}`;
  const gostProxy = http.createServer((_req, res) => { res.writeHead(400); res.end(); });
  gostProxy.on('connect', (req, clientSocket, head) => {
    if (req.headers['proxy-authorization'] !== expectedAuth) {
      clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="gost"\r\nConnection: close\r\n\r\n');
      return;
    }
    const [host, portStr] = String(req.url).split(':');
    const upstream = net.connect(Number(portStr), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
  });
  await new Promise((resolve) => gostProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => gostProxy.close(resolve)));
  const gostPort = gostProxy.address().port;

  // 以 socks5:// 误配该端口，probeProxy 应在短超时后自动识别并切换为 http:// 成功返回出口 IP
  const okProbe = await probeProxy(`socks5://gostUser:gostPass@127.0.0.1:${gostPort}`, {
    probeUrl: `http://127.0.0.1:${tracePort}/cdn-cgi/trace`,
    timeoutMs: 2500,
    autoDetectProtocol: true,
  });
  assert.equal(okProbe.ok, true);
  assert.equal(okProbe.detectedProtocol, 'http');
  assert.equal(okProbe.autoSwitchedFrom, 'socks5');
  assert.equal(okProbe.resolvedProxyUrl, `http://gostUser:gostPass@127.0.0.1:${gostPort}`);
  assert.equal(okProbe.ip, '204.1.88.140');
  assert.equal(okProbe.loc, 'US');

  // 密码错误时返回明确 HTTP 407 诊断信息
  const badAuthProbe = await probeProxy(`socks5://gostUser:wrong@127.0.0.1:${gostPort}`, {
    probeUrl: `http://127.0.0.1:${tracePort}/cdn-cgi/trace`,
    timeoutMs: 2500,
    autoDetectProtocol: true,
  });
  assert.equal(badAuthProbe.ok, false);
  assert.match(badAuthProbe.error, /HTTP 代理.*407/);
});

test('login client UI inline JS compiles cleanly and server protects loopback host & masks secrets', async (t) => {
  const html = fs.readFileSync(path.resolve('tools/login-client/ui.html'), 'utf8');
  assert.match(html, /<th>账号邮箱<\/th>\s*<th>备注<\/th>/);
  assert.match(html, /colspan="8"/);
  assert.equal(html.includes('colspan="7"'), false);
  assert.match(html, /id="queue-filter-bar"/);
  assert.match(html, /id="server-filter-tabs"/);
  assert.match(html, /data-srv-filter=/);
  assert.match(html, /data-srv-open-admin=/);
  assert.match(html, /data-copy-email=/);
  assert.match(html, /id="persistent-banner"/);
  assert.match(html, /data-persistent-login=/);
  assert.match(html, /id="btn-manual-detach"/);
  const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html);
  assert.ok(scriptMatch, 'ui.html should contain an inline <script> block');
  assert.doesNotThrow(() => new Function(scriptMatch[1]));
  assert.match(scriptMatch[1], /const delBtn = e\.target\.closest\('\[data-del\]'\);[\s\S]*?if \(!confirm\([\s\S]*?api\('DELETE', `\/api\/tasks\/\$\{encodeURIComponent\(taskId\)\}`\)/);

  // 模拟远端 gptProvider 服务
  const fakeGateway = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer adm-remote-secret');
    if (req.url === '/admin/api/state') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        app: { version: '1.7.12' },
        codex: { version: '0.178.0' },
        accounts: [{ id: 'acc001', email: 'existing@example.test', status: 'ready', label: '老号', planType: 'plus' }],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => fakeGateway.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => fakeGateway.close(resolve)));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-client-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const pipeline = new LoginPipelineManager({ configFile: path.join(tmpDir, 'cfg.json') });
  const { server } = createClientServer({ pipeline });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 校验非回环 Host 头被 403 拒绝（防 DNS Rebinding）
  const evilStatus = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/api/state', headers: { Host: 'evil.example:8790' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(evilStatus, 403);

  // 测试连接远端 gptProvider 并同步远端邮箱
  const testRes = await fetch(`${baseUrl}/api/gateway/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      baseUrl: `http://127.0.0.1:${fakeGateway.address().port}`,
      adminToken: 'adm-remote-secret',
    }),
  });
  assert.equal(testRes.status, 200);
  const testJson = await testRes.json();
  assert.equal(testJson.remoteInfo.totalAccounts, 1);

  // 导入待登录任务，校验 /api/state 不泄露明文密码或明文 2FA 密钥，但显示实时 6 位验证码与远端去重预检
  const impRes = await fetch(`${baseUrl}/api/tasks/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: 'existing@example.test----SuperSecretPass999----JBSWY3DPEHPK3PXP----1.2.3.4:1080:u:p',
    }),
  });
  assert.equal(impRes.status, 200);
  const stateRes = await fetch(`${baseUrl}/api/state`);
  const stateText = await stateRes.text();
  assert.equal(stateText.includes('SuperSecretPass999'), false);
  assert.equal(stateText.includes('JBSWY3DPEHPK3PXP'), false);
  const state = JSON.parse(stateText);
  assert.equal(state.tasks.length, 1);
  assert.equal(state.tasks[0].remoteMatch.id, 'acc001');
  assert.match(state.tasks[0].totpPreview.code, /^\d{6}$/);
});

test('GatewayApiClient seamlessly falls back to legacy v1.7.12 routes with email deduplication', async (t) => {
  const accounts = [
    { id: 'old1', label: '旧号', email: 'alice@example.test', status: 'expired', proxy: null },
  ];
  let activeAccountId = 'old1';
  let seq = 1;
  const calls = [];

  const legacyServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const url = new URL(req.url, 'http://127.0.0.1');
    calls.push(`${req.method} ${url.pathname}`);
    const send = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (req.method === 'GET' && url.pathname === '/admin/api/state') {
      return send(200, { activeAccountId, accounts });
    }
    if (req.method === 'POST' && url.pathname === '/admin/api/accounts') {
      const acc = { id: `new${seq++}`, label: body.label || 'new', email: null, status: 'pending', proxy: body.proxy || null };
      accounts.push(acc);
      return send(200, { account: acc, login: { loginId: 'l-new', authUrl: 'https://auth.openai.com/oauth?state=s1' } });
    }
    const patchMatch = /^\/admin\/api\/accounts\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'PATCH' && patchMatch) {
      const acc = accounts.find((a) => a.id === patchMatch[1]);
      Object.assign(acc, body);
      return send(200, { account: acc });
    }
    if (req.method === 'DELETE' && patchMatch) {
      const idx = accounts.findIndex((a) => a.id === patchMatch[1]);
      if (idx >= 0) accounts.splice(idx, 1);
      return send(200, { ok: true });
    }
    const actionMatch = /^\/admin\/api\/accounts\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'POST' && actionMatch) {
      const [, id, action] = actionMatch;
      const acc = accounts.find((a) => a.id === id);
      if (action === 'login') {
        return send(200, { login: { loginId: `l-${id}`, authUrl: 'https://auth.openai.com/oauth?state=s2' } });
      }
      if (action === 'login-callback') {
        acc.status = 'ready';
        acc.email = 'alice@example.test';
        // 旧版不返回 action / deduplicated
        return send(200, { ok: true, account: acc });
      }
      if (action === 'cancel-login') {
        if (acc && acc.status === 'pending') acc.status = 'failed';
        return send(200, { ok: true });
      }
      if (action === 'activate') {
        activeAccountId = id;
        return send(200, { ok: true });
      }
    }
    // 模拟旧版 v1.7.12 对 /pipeline/start、/pipeline-abort、/import-batch 返回 404 未知接口
    return send(404, { error: { message: '未知接口' } });
  });

  await new Promise((resolve) => legacyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => legacyServer.close(resolve)));

  const client = new GatewayApiClient({
    baseUrl: `http://127.0.0.1:${legacyServer.address().port}`,
    adminToken: 'adm-test',
  });

  // 1. skip 命中旧账号直接跳过
  const skipped = await client.startPipelineLogin({ email: 'ALICE@example.test', onDuplicate: 'skip' });
  assert.equal(skipped.action, 'skipped');
  assert.equal(skipped.legacyFallback, true);

  // 2. update 命中旧账号走 PATCH + POST /:id/login
  const updated = await client.startPipelineLogin({
    email: 'alice@example.test',
    proxy: 'http://u:p@204.1.88.140:7690',
    onDuplicate: 'update',
  });
  assert.equal(updated.action, 'login');
  assert.equal(updated.isNew, false);
  assert.equal(updated.account.id, 'old1');
  assert.equal(updated.account.proxy, 'http://u:p@204.1.88.140:7690');

  // 3. 新建账号但回调实际登录成重复邮箱 -> 客户端自动保留新账号、转移 active 并删掉旧重复项
  const created = await client.startPipelineLogin({ email: 'other@example.test', onDuplicate: 'update' });
  assert.equal(created.isNew, true);
  const newId = created.account.id;
  const done = await client.submitLoginCallback(newId, {
    callbackUrl: 'http://localhost:1455/auth/callback?code=c1&state=s1',
    dedupeByEmail: true,
    onDuplicate: 'update',
    isNew: true,
  });
  assert.equal(done.action, 'updated');
  assert.equal(done.deduplicated, true);
  assert.equal(done.account.id, newId);
  assert.equal(activeAccountId, newId);
  assert.equal(accounts.length, 1);

  // 4. abort 在旧版走 cancel-login + DELETE 清理未完成的新建临时账号
  const toAbort = await client.startPipelineLogin({ email: 'cancel@example.test', onDuplicate: 'update' });
  assert.equal(accounts.length, 2);
  const aborted = await client.abortPipelineLogin(toAbort.account.id, { cleanupIfNew: true });
  assert.equal(aborted.removed, true);
  assert.equal(accounts.length, 1);
  assert.ok(calls.includes('POST /admin/api/accounts/pipeline/start'));
  assert.ok(calls.includes(`POST /admin/api/accounts/${toAbort.account.id}/cancel-login`));
});

test('multi-server pool migrates legacy config, balances least_accounts/round_robin, supports row/batch assignment and cross-server duplicate hints', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-client-multi-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const cfgPath = path.join(tmpDir, 'cfg.json');

  // 1. 模拟两台远端 gptProvider：节点 A（已有 3 个账号，含 shared@example.test），节点 B（已有 1 个账号）
  const importedOnB = [];
  const makeRemote = (name, accounts, onImport = null) => http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/admin/api/state') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ app: { version: '1.7.13' }, codex: { version: '0.178.0' }, accounts }));
      return;
    }
    if (req.method === 'POST' && req.url === '/admin/api/accounts/import-batch') {
      onImport?.(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, summary: { total: body.items.length, created: body.items.length, updated: 0, skipped: 0, failed: 0 }, results: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const srvA = makeRemote('Node-A', [
    { id: 'a1', email: 'shared@example.test', status: 'ready', label: 'A1' },
    { id: 'a2', email: 'a2@example.test', status: 'ready', label: 'A2' },
    { id: 'a3', email: 'a3@example.test', status: 'ready', label: 'A3' },
  ]);
  const srvB = makeRemote('Node-B', [
    { id: 'b1', email: 'b1@example.test', status: 'ready', label: 'B1' },
  ], (body) => importedOnB.push(body));

  await Promise.all([
    new Promise((r) => srvA.listen(0, '127.0.0.1', r)),
    new Promise((r) => srvB.listen(0, '127.0.0.1', r)),
  ]);
  t.after(() => Promise.all([
    new Promise((r) => srvA.close(r)),
    new Promise((r) => srvB.close(r)),
  ]));

  // 2. 验证旧版单服务器配置自动迁移为第一台服务器
  fs.writeFileSync(cfgPath, JSON.stringify({
    baseUrl: `http://127.0.0.1:${srvA.address().port}`,
    adminToken: 'adm-a',
  }));
  const pipeline = new LoginPipelineManager({ configFile: cfgPath });
  assert.equal(pipeline.config.servers.length, 1);
  const idA = pipeline.config.servers[0].id;
  pipeline.updateServer(idA, { name: '节点A' });

  const { server } = createClientServer({ pipeline });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const clientBase = `http://127.0.0.1:${server.address().port}`;

  // 3. 通过 API 添加第二台服务器并同步全部服务器
  const addRes = await fetch(`${clientBase}/api/servers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: '节点B',
      baseUrl: `http://127.0.0.1:${srvB.address().port}`,
      adminToken: 'adm-b',
    }),
  });
  assert.equal(addRes.status, 200);
  const { server: addedB } = await addRes.json();
  const idB = addedB.id;

  const syncRes = await fetch(`${clientBase}/api/servers/sync-all`, { method: 'POST' });
  const syncJson = await syncRes.json();
  assert.equal(syncJson.connected, 2);

  // 4. 批量导入：第 1 行第 6 列显式指定「节点A」，其余 3 行按账号最少均衡分配（节点B 仅 1 号、节点A 已有 3 号 + 1 待上）
  const impRes = await fetch(`${clientBase}/api/tasks/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      assignMode: 'least_accounts',
      text: [
        'shared@example.test----P1----JBSWY3DPEHPK3PXP----1.1.1.1:1080:u:p----备注1----节点A',
        'u2@example.test----P2',
        'u3@example.test----P3',
        'u4@example.test----P4',
      ].join('\n'),
    }),
  });
  assert.equal(impRes.status, 200);

  let st = await (await fetch(`${clientBase}/api/state`)).json();
  const tShared = st.tasks.find((x) => x.email === 'shared@example.test');
  assert.equal(tShared.serverId, idA);
  assert.equal(tShared.remoteMatch?.id, 'a1');
  // 节点A 已有 3+1=4，节点B 仅 1，因此 u2/u3/u4 均应优先分配到 节点B 达到 4 vs 4 均衡！
  assert.equal(st.tasks.find((x) => x.email === 'u2@example.test').serverId, idB);
  assert.equal(st.tasks.find((x) => x.email === 'u3@example.test').serverId, idB);
  assert.equal(st.tasks.find((x) => x.email === 'u4@example.test').serverId, idB);

  // 5. 将 shared@example.test 行内改派到 节点B：目标服查重变为新邮箱，同时提示「另存在于 节点A」
  const patchRes = await fetch(`${clientBase}/api/tasks/${tShared.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ serverId: idB }),
  });
  assert.equal(patchRes.status, 200);
  st = await (await fetch(`${clientBase}/api/state`)).json();
  const moved = st.tasks.find((x) => x.email === 'shared@example.test');
  assert.equal(moved.serverId, idB);
  assert.equal(moved.remoteMatch, null);
  assert.equal(moved.otherServerMatches.length, 1);
  assert.equal(moved.otherServerMatches[0].serverName, '节点A');

  // 6. 一键批量轮询分配 + 指定目标服务器推送已有授权 JSON
  const assignRes = await fetch(`${clientBase}/api/tasks/assign-server`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'round_robin', scope: 'pending' }),
  });
  assert.equal(assignRes.status, 200);
  const assignJson = await assignRes.json();
  assert.equal(assignJson.updated, 4);
  assert.equal(assignJson.distribution['节点A'], 2);
  assert.equal(assignJson.distribution['节点B'], 2);

  const bundleRes = await fetch(`${clientBase}/api/bundles/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ serverId: idB, items: [{ auth_mode: 'chatgpt', tokens: { access_token: 'x' } }] }),
  });
  assert.equal(bundleRes.status, 200);
  assert.equal(importedOnB.length, 1);
});

test('server remark and encrypted task queue persist across client restarts and reset interrupted tasks', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-client-persist-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const cfgPath = path.join(tmpDir, 'cfg.json');

  // 1. 首次启动：添加带备注标识的服务器，并通过第 6 列备注标识匹配导入账号
  const p1 = new LoginPipelineManager({ configFile: cfgPath });
  const srv = p1.addServer({
    name: '216.167.117.168:8787',
    remark: '美西主服',
    baseUrl: 'http://216.167.117.168:8787',
    adminToken: 'adm-secret-1',
  });
  assert.equal(srv.remark, '美西主服');

  p1.addTasksFromText([
    'persist1@example.test----MyTopSecretPass----JBSWY3DPEHPK3PXP----http://proxyu:proxyp@1.2.3.4:7690----账号1----美西主服',
    'persist2@example.test----AnotherPass22----JBSWY3DPEHPK3PXP',
  ].join('\n'));
  assert.equal(p1.tasks.length, 2);
  assert.equal(p1.tasks[0].serverId, srv.id);

  // 模拟第一条正在登录中、第二条已完成，落盘前检查磁盘密文不含明文密码/2FA/代理密码
  p1.tasks[0].status = 'logging_in';
  p1.tasks[1].status = 'success';
  p1.tasks[1].planType = 'plus';
  // 触发落盘（改派第二条以外的字段或通过 setTaskServer 触发）
  p1.setTaskServer(p1.tasks[0].id, srv.id);

  const rawTasksDisk = fs.readFileSync(path.join(tmpDir, '.client-tasks.json'), 'utf8');
  assert.equal(rawTasksDisk.includes('MyTopSecretPass'), false);
  assert.equal(rawTasksDisk.includes('JBSWY3DPEHPK3PXP'), false);
  assert.equal(rawTasksDisk.includes('proxyp'), false);
  assert.match(rawTasksDisk, /enc:v1:/);

  // 2. 模拟重启客户端：新建 LoginPipelineManager 实例读取同一目录
  const p2 = new LoginPipelineManager({ configFile: cfgPath });
  assert.equal(p2.config.servers.length, 1);
  assert.equal(p2.config.servers[0].remark, '美西主服');
  assert.equal(p2.tasks.length, 2);

  const restored1 = p2.tasks.find((x) => x.email === 'persist1@example.test');
  assert.equal(restored1.password, 'MyTopSecretPass');
  assert.equal(restored1.totp, 'JBSWY3DPEHPK3PXP');
  assert.equal(restored1.proxy, 'http://proxyu:proxyp@1.2.3.4:7690');
  assert.equal(restored1.serverId, srv.id);
  // 运行中断的任务重启后自动恢复为 pending
  assert.equal(restored1.status, 'pending');

  const restored2 = p2.tasks.find((x) => x.email === 'persist2@example.test');
  assert.equal(restored2.status, 'success');
  assert.equal(restored2.planType, 'plus');

  // 3. 验证 /api/tasks/clear-all 同步清空内存与持久化文件
  const { server } = createClientServer({ pipeline: p2 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const clearRes = await fetch(`http://127.0.0.1:${server.address().port}/api/tasks/clear-all`, { method: 'POST' });
  assert.equal(clearRes.status, 200);
  const p3 = new LoginPipelineManager({ configFile: cfgPath });
  assert.equal(p3.tasks.length, 0);
});

test('buildFillInputScript never clicks help/OAuth buttons like 如何找到验证码 or 使用 Google 继续 and waits for submit to enable', async () => {
  const runInFakeDom = async (script, { inputs, buttons }) => {
    const form = {
      querySelectorAll(sel) {
        if (sel.includes('button')) return buttons;
        return [];
      },
    };
    for (const inp of inputs) inp.closest = () => form;
    const fakeWin = {
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    };
    const fakeDoc = {
      querySelectorAll(sel) {
        if (sel === 'input') return inputs;
        if (sel.includes('button')) return buttons;
        return [];
      },
    };
    const FakeHTMLInputElement = { prototype: {} };
    const fn = new Function('window', 'document', 'HTMLInputElement', 'Event', 'InputEvent', `return (${script});`);
    return fn(fakeWin, fakeDoc, FakeHTMLInputElement, Event, Event);
  };

  // 1. 复现 OpenAI 中文 mfa-challenge 页：帮助按钮「如何找到验证码」先于「继续」且默认可点，真正的 submit 按钮在输入后 150ms 才启用
  const clickedTexts = [];
  const submitBtn = {
    isConnected: true,
    disabled: true,
    innerText: '继续',
    getAttribute: (k) => (k === 'type' ? 'submit' : null),
    getBoundingClientRect: () => ({ width: 120, height: 40 }),
    click() { clickedTexts.push(this.innerText); },
  };
  const helpBtn = {
    isConnected: true,
    disabled: false,
    innerText: '如何找到验证码',
    getAttribute: (k) => (k === 'type' ? 'button' : null),
    getBoundingClientRect: () => ({ width: 120, height: 30 }),
    click() { clickedTexts.push(this.innerText); },
  };
  const otpInput = {
    isConnected: true,
    disabled: false,
    readOnly: false,
    type: 'text',
    name: 'code',
    id: 'code',
    autocomplete: 'one-time-code',
    inputMode: 'numeric',
    placeholder: '一次性验证码',
    value: '',
    focus() {},
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 200, height: 40 }),
    dispatchEvent(ev) {
      if (ev.type === 'input' && this.value === '654321') {
        setTimeout(() => { submitBtn.disabled = false; }, 150);
      }
    },
  };

  const totpRes = await runInFakeDom(buildFillInputScript('totp_step', '654321'), {
    inputs: [otpInput],
    buttons: [helpBtn, submitBtn],
  });
  assert.equal(otpInput.value, '654321');
  assert.equal(totpRes.ok, true);
  assert.equal(totpRes.clicked, true);
  assert.equal(totpRes.buttonText, '继续');
  assert.deepEqual(clickedTexts, ['继续']);

  // 2. 邮箱页存在「使用 Google 继续」按钮时，也不会误点，必须点击真正的 submit 按钮
  const emailClicked = [];
  const googleBtn = {
    isConnected: true,
    disabled: false,
    innerText: '使用 Google 继续',
    getAttribute: (k) => (k === 'type' ? 'button' : null),
    getBoundingClientRect: () => ({ width: 200, height: 40 }),
    click() { emailClicked.push(this.innerText); },
  };
  const emailSubmitBtn = {
    isConnected: true,
    disabled: false,
    innerText: '继续',
    getAttribute: (k) => (k === 'type' ? 'submit' : null),
    getBoundingClientRect: () => ({ width: 200, height: 40 }),
    click() { emailClicked.push(this.innerText); },
  };
  const emailInput = {
    isConnected: true,
    disabled: false,
    readOnly: false,
    type: 'email',
    name: 'email',
    id: 'email',
    autocomplete: 'email',
    value: '',
    focus() {},
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 200, height: 40 }),
    dispatchEvent() {},
  };

  const emailRes = await runInFakeDom(buildFillInputScript('email_step', 'alice@example.test'), {
    inputs: [emailInput],
    buttons: [googleBtn, emailSubmitBtn],
  });
  assert.equal(emailRes.ok, true);
  assert.equal(emailRes.buttonText, '继续');
  assert.deepEqual(emailClicked, ['继续']);
});

test('PATCH /api/tasks/:id edits email, label, password, 2FA, proxy (preserving masked password), server and resets status', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-client-edit-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const cfgPath = path.join(tmpDir, 'cfg.json');

  const pipeline = new LoginPipelineManager({ configFile: cfgPath });
  const srv1 = pipeline.addServer({ name: 'T1', remark: '主服', baseUrl: 'http://127.0.0.1:8787', adminToken: 'adm-1' });
  const srv2 = pipeline.addServer({ name: 'T2', remark: '备服', baseUrl: 'http://127.0.0.1:8788', adminToken: 'adm-2' });

  pipeline.addTasksFromText([
    'one@example.test----OrigPass1----JBSWY3DPEHPK3PXP----socks5://u1:realSecretPass@204.1.88.140:7690----备注1',
    'two@example.test----OrigPass2----JBSWY3DPEHPK3PXP',
  ].join('\n'));
  const t1 = pipeline.tasks[0];
  t1.status = 'failed';
  t1.error = 'old error';

  const { server } = createClientServer({ pipeline });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. 仅把代理从 socks5:// 改成 http:// 并携带脱敏 ***，应保留原密码 realSecretPass；留空密码和 2FA 应保留原值
  const res1 = await fetch(`${baseUrl}/api/tasks/${t1.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'one-new@example.test',
      label: '新备注1',
      proxy: 'http://u1:***@204.1.88.140:7690',
      serverId: srv2.id,
      resetStatus: true,
    }),
  });
  assert.equal(res1.status, 200);
  assert.equal(t1.email, 'one-new@example.test');
  assert.equal(t1.label, '新备注1');
  assert.equal(t1.password, 'OrigPass1');
  assert.equal(t1.totp, 'JBSWY3DPEHPK3PXP');
  assert.equal(t1.proxy, 'http://u1:realSecretPass@204.1.88.140:7690');
  assert.equal(t1.serverId, srv2.id);
  assert.equal(t1.status, 'pending');
  assert.equal(t1.error, null);

  // 2. 禁止改成队列中已存在的其他邮箱
  const dupRes = await fetch(`${baseUrl}/api/tasks/${t1.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'TWO@example.test' }),
  });
  assert.equal(dupRes.status, 400);

  // 3. 更新密码、清除 2FA 与清除代理，并验证重启持久化生效
  const res2 = await fetch(`${baseUrl}/api/tasks/${t1.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      password: 'UpdatedPass999',
      clearTotp: true,
      clearProxy: true,
      serverId: srv1.id,
    }),
  });
  assert.equal(res2.status, 200);

  const reloaded = new LoginPipelineManager({ configFile: cfgPath });
  const r1 = reloaded.tasks.find((x) => x.id === t1.id);
  assert.equal(r1.email, 'one-new@example.test');
  assert.equal(r1.password, 'UpdatedPass999');
  assert.equal(r1.totp, '');
  assert.equal(r1.proxy, null);
  assert.equal(r1.serverId, srv1.id);
});

test('sync detects expired remote accounts, exposes GET /api/expired, and POST /api/tasks/relogin-expired runs only expired tasks with forced update mode', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-client-expired-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const cfgPath = path.join(tmpDir, 'cfg.json');

  assert.equal(isRemoteAccountExpired({ status: 'expired' }), true);
  assert.equal(isRemoteAccountExpired({ status: 'ready', error: 'token_revoked: invalidated oauth token' }), true);
  assert.equal(isRemoteAccountExpired({ status: 'ready', error: null }), false);

  const remoteAccounts = [
    { id: 'acc-ok', email: 'ok@example.test', label: 'ok_01', status: 'ready', enabled: true, planType: 'plus', error: null },
    { id: 'acc-exp1', email: 'drop1@example.test', label: 'plus_01', status: 'expired', enabled: true, planType: 'plus', error: '账号登录凭据已失效，请重新登录（token_revoked）' },
    { id: 'acc-exp2', email: 'drop2@example.test', label: 'plus_02', status: 'ready', enabled: true, planType: 'plus', error: 'token_revoked' },
    { id: 'acc-nocred', email: 'unknown@example.test', label: 'plus_99', status: 'expired', enabled: true, planType: 'plus', error: '未登录或登录已失效' },
  ];

  const remoteServer = http.createServer((req, res) => {
    if (req.url === '/admin/api/state') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ app: { version: '1.7.14' }, codex: { version: '0.179.0' }, accounts: remoteAccounts }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => remoteServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => remoteServer.close(r)));

  const executed = [];
  const pipeline = new LoginPipelineManager({
    configFile: cfgPath,
    taskExecutor: async (task, mgr) => {
      executed.push({
        email: task.email,
        serverId: task.serverId,
        effectiveOnDuplicate: mgr.resolveEffectiveOnDuplicate(task, task.serverId),
      });
      // 模拟重登成功并将远端账号恢复为 ready
      const acc = remoteAccounts.find((a) => a.email === task.email);
      if (acc) {
        acc.status = 'ready';
        acc.error = null;
      }
      task.status = 'success';
      task.stepMessage = '重登成功';
      await mgr.syncServer(task.serverId, { quiet: true, source: 'post-login' });
    },
  });

  // 即使全局设置为 skip，掉登录重登也必须强制采用 update 模式覆盖更新凭据
  pipeline.updateConfig({ onDuplicate: 'skip' });
  const srv = pipeline.addServer({
    name: 'T1',
    remark: '生产服',
    baseUrl: `http://127.0.0.1:${remoteServer.address().port}`,
    adminToken: 'adm-t1',
  });

  // 本地队列：drop1（之前已完成 success）、drop2（之前已完成）、unrelated（全新待执行，不应被一键重登误触发）
  pipeline.addTasksFromText([
    'drop1@example.test----Pass1----JBSWY3DPEHPK3PXP',
    'drop2@example.test----Pass2----JBSWY3DPEHPK3PXP',
    'unrelated@example.test----Pass3----JBSWY3DPEHPK3PXP',
  ].join('\n'));
  pipeline.tasks[0].status = 'success';
  pipeline.tasks[1].status = 'success';

  const { server } = createClientServer({ pipeline });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. GET /api/expired?sync=1 同步并识别全部 3 个掉登录账号（其中 2 个本地有凭据，1 个无凭据）
  const expRes = await fetch(`${baseUrl}/api/expired?sync=1`);
  assert.equal(expRes.status, 200);
  const expJson = await expRes.json();
  assert.equal(expJson.total, 3);
  assert.equal(expJson.reloginable, 2);
  assert.equal(expJson.items.find((x) => x.email === 'drop1@example.test')?.canAutoRelogin, true);
  assert.equal(expJson.items.find((x) => x.email === 'unknown@example.test')?.canAutoRelogin, false);

  const st1 = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(st1.servers[0].expiredAccounts, 3);
  assert.equal(st1.sync.totalExpired, 3);
  assert.equal(st1.tasks.find((x) => x.email === 'drop1@example.test')?.remoteExpired, true);
  assert.equal(st1.tasks.find((x) => x.email === 'unrelated@example.test')?.remoteExpired, false);

  // 2. 触发一键重登全部掉线账号
  const reloginRes = await fetch(`${baseUrl}/api/tasks/relogin-expired`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start: true }),
  });
  assert.equal(reloginRes.status, 200);
  const reloginJson = await reloginRes.json();
  assert.equal(reloginJson.matched, 3);
  assert.equal(reloginJson.queued, 2);
  assert.equal(reloginJson.missingCredentials.length, 1);
  assert.equal(reloginJson.missingCredentials[0].email, 'unknown@example.test');

  // 等待异步 scoped batch 执行完成
  for (let i = 0; i < 40 && pipeline.running; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(pipeline.running, false);
  assert.deepEqual(executed.map((x) => x.email), ['drop1@example.test', 'drop2@example.test']);
  assert.ok(executed.every((x) => x.serverId === srv.id && x.effectiveOnDuplicate === 'update'));
  // 无关待执行账号绝不能被误触发
  assert.equal(pipeline.tasks.find((x) => x.email === 'unrelated@example.test')?.status, 'pending');

  // 恢复后掉登录只剩 1 个（本地无凭据的 unknown@example.test）
  const st2 = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(st2.sync.totalExpired, 1);
  assert.equal(st2.servers[0].expiredAccounts, 1);
});

test('auto-sync scheduler updates nextSyncAt and autoReloginExpired respects failure backoff and disabled accounts', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-client-autosync-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const cfgPath = path.join(tmpDir, 'cfg.json');

  const remoteAccounts = [
    { id: 'e1', email: 'flaky@example.test', label: 'flaky', status: 'expired', enabled: true, error: 'token_revoked' },
    { id: 'e2', email: 'disabled@example.test', label: 'dis', status: 'expired', enabled: false, error: 'token_revoked' },
  ];
  const remoteServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ app: { version: '1.7.14' }, accounts: remoteAccounts }));
  });
  await new Promise((r) => remoteServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => remoteServer.close(r)));

  let attempts = 0;
  const pipeline = new LoginPipelineManager({
    configFile: cfgPath,
    taskExecutor: async (task) => {
      attempts += 1;
      throw new Error(`mock fail #${attempts}`);
    },
  });
  t.after(() => pipeline.dispose());

  pipeline.addServer({
    name: 'T1',
    baseUrl: `http://127.0.0.1:${remoteServer.address().port}`,
    adminToken: 'adm-auto',
  });
  pipeline.addTasksFromText([
    'flaky@example.test----Pass1',
    'disabled@example.test----Pass2',
  ].join('\n'));
  pipeline.tasks[0].status = 'success';
  pipeline.tasks[1].status = 'success';

  // 默认每 5 分钟开启自动同步、默认不开启自动补登
  assert.equal(pipeline.config.autoSyncEnabled, true);
  assert.equal(pipeline.config.autoSyncIntervalMin, 5);
  assert.equal(pipeline.config.autoReloginExpired, false);

  pipeline.startAutoSync();
  assert.ok(pipeline.nextSyncAt);
  const firstNext = Date.parse(pipeline.nextSyncAt);
  assert.ok(firstNext > Date.now() + 4 * 60_000);

  // 关闭定时同步 -> 清空 nextSyncAt；再开启并启用 autoReloginExpired
  pipeline.updateConfig({ autoSyncEnabled: false });
  assert.equal(pipeline.nextSyncAt, null);
  pipeline.updateConfig({ autoSyncEnabled: true, autoSyncIntervalMin: 10, autoReloginExpired: true });
  assert.ok(Date.parse(pipeline.nextSyncAt) > Date.now() + 9 * 60_000);

  // 连续 3 次定时同步：仅启用账号 flaky 最多自动尝试 2 次后触发退避，停用账号 disabled 不自动重登
  for (let round = 0; round < 3; round += 1) {
    await pipeline.syncAllServers({ includeDisabled: false, source: 'auto' });
    for (let i = 0; i < 40 && pipeline.running; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  assert.equal(attempts, 2);
  assert.equal(pipeline.tasks[0].consecutiveAutoReloginFails, 2);
  assert.equal(pipeline.tasks[1].status, 'success');

  // 用户手动编辑修正凭据后，应重置退避计数并允许再次自动重登
  pipeline.updateTask(pipeline.tasks[0].id, { label: '快速备注' });
  assert.equal(pipeline.tasks[0].label, '快速备注');
  assert.equal(pipeline.tasks[0].consecutiveAutoReloginFails, 2);

  pipeline.updateTask(pipeline.tasks[0].id, { password: 'FixedPassword!' });
  assert.equal(pipeline.tasks[0].consecutiveAutoReloginFails, 0);
});

test('local proxy bridge supports 2-hop viaProxyUrl chaining and remote gptProvider proxy-tunnel with auth/SSRF checks', async (t) => {
  // 1. 模拟目标 HTTP 服务
  const targetServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`tunneled-ok:${req.url}`);
  });
  await new Promise((r) => targetServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => targetServer.close(r)));
  const targetPort = targetServer.address().port;

  // 2. 模拟内层 HTTP CONNECT 代理（账号专属代理）与外层 HTTP CONNECT 代理（本地前置代理）
  const hops = [];
  const makeConnectProxy = (name, expectedAuth = null) => {
    const srv = http.createServer((_req, res) => { res.writeHead(400); res.end(); });
    srv.on('connect', (req, clientSock, head) => {
      if (expectedAuth && req.headers['proxy-authorization'] !== expectedAuth) {
        clientSock.end('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n');
        return;
      }
      hops.push(`${name}:${req.url}`);
      const [h, p] = String(req.url).split(':');
      const up = net.connect(Number(p), h, () => {
        clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) up.write(head);
        up.pipe(clientSock);
        clientSock.pipe(up);
      });
      up.on('error', () => clientSock.destroy());
      clientSock.on('error', () => up.destroy());
    });
    return srv;
  };

  const innerAuth = `Basic ${Buffer.from('accUser:accPass').toString('base64')}`;
  const innerProxy = makeConnectProxy('inner', innerAuth);
  const outerProxy = makeConnectProxy('outer', null);
  await Promise.all([
    new Promise((r) => innerProxy.listen(0, '127.0.0.1', r)),
    new Promise((r) => outerProxy.listen(0, '127.0.0.1', r)),
  ]);
  t.after(() => Promise.all([
    new Promise((r) => innerProxy.close(r)),
    new Promise((r) => outerProxy.close(r)),
  ]));

  const innerProxyUrl = `http://accUser:accPass@127.0.0.1:${innerProxy.address().port}`;
  const outerProxyUrl = `http://127.0.0.1:${outerProxy.address().port}`;

  const fetchViaBridge = (bridgePort, reqPath) => new Promise((resolve, reject) => {
    const client = net.connect(bridgePort, '127.0.0.1', () => {
      client.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
    });
    let raw = '';
    let established = false;
    client.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      if (!established && raw.includes('\r\n\r\n')) {
        established = true;
        assert.match(raw, /^HTTP\/1\.1 200 Connection Established/);
        raw = '';
        client.write(`GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`);
      }
    });
    client.on('end', () => resolve(raw));
    client.on('error', reject);
  });

  // 3. 验证二级代理链：bridge -> outerProxy (本地前置代理) -> innerProxy (账号专属代理) -> target
  const chainBridge = await startLocalProxyBridge(innerProxyUrl, { viaProxyUrl: outerProxyUrl });
  t.after(() => chainBridge.close());
  assert.equal(chainBridge.mode, 'local-upstream');
  const chainRes = await fetchViaBridge(chainBridge.port, '/via-chain');
  assert.match(chainRes, /tunneled-ok:\/via-chain/);
  assert.ok(hops.includes(`outer:127.0.0.1:${innerProxy.address().port}`));
  assert.ok(hops.includes(`inner:127.0.0.1:${targetPort}`));

  // 4. 验证远端 gptProvider proxy-tunnel（鉴权、SSRF 防护、101 隧道透传）
  const gatewayTunnel = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  gatewayTunnel.on('upgrade', (req, socket, head) => {
    handleProxyTunnelUpgrade(req, socket, head, {
      verifyAdminToken: (tok) => tok === 'adm-tunnel-secret',
      allowPrivateTargets: true,
    });
  });
  await new Promise((r) => gatewayTunnel.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => gatewayTunnel.close(r)));
  const gwBase = `http://127.0.0.1:${gatewayTunnel.address().port}`;

  // 鉴权失败被 401 拒绝
  const badAuth = await probeRemoteGatewayTunnel({
    baseUrl: gwBase,
    adminToken: 'wrong-token',
    proxyUrl: innerProxyUrl,
    targetHost: '127.0.0.1',
    targetPort,
  });
  assert.equal(badAuth.ok, false);
  assert.equal(badAuth.supported, true);

  // 公网模式下默认禁止回环/内网目标（防 SSRF）
  const strictGateway = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  strictGateway.on('upgrade', (req, socket, head) => {
    handleProxyTunnelUpgrade(req, socket, head, {
      verifyAdminToken: (tok) => tok === 'adm-tunnel-secret',
      allowPrivateTargets: false,
    });
  });
  await new Promise((r) => strictGateway.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => strictGateway.close(r)));
  const ssrfBlocked = await probeRemoteGatewayTunnel({
    baseUrl: `http://127.0.0.1:${strictGateway.address().port}`,
    adminToken: 'adm-tunnel-secret',
    proxyUrl: innerProxyUrl,
    targetHost: '127.0.0.1',
    targetPort,
  });
  assert.equal(ssrfBlocked.ok, false);
  assert.match(ssrfBlocked.error, /禁止.*回环或内网/);

  // 正确口令通过远端隧道中转
  const tunnelProbe = await probeRemoteGatewayTunnel({
    baseUrl: gwBase,
    adminToken: 'adm-tunnel-secret',
    proxyUrl: innerProxyUrl,
    targetHost: '127.0.0.1',
    targetPort,
  });
  assert.equal(tunnelProbe.supported, true);
  assert.equal(tunnelProbe.ok, true);

  const remoteBridge = await startLocalProxyBridge(innerProxyUrl, {
    remoteTunnel: { baseUrl: gwBase, adminToken: 'adm-tunnel-secret' },
  });
  t.after(() => remoteBridge.close());
  assert.equal(remoteBridge.mode, 'remote-tunnel');
  const remoteRes = await fetchViaBridge(remoteBridge.port, '/via-remote-tunnel');
  assert.match(remoteRes, /tunneled-ok:\/via-remote-tunnel/);

  // 5. 模拟旧版 v1.7.14（未注册 upgrade 事件）：probeRemoteGatewayTunnel 自动识别 supported: false
  const legacyNoUpgrade = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  await new Promise((r) => legacyNoUpgrade.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => legacyNoUpgrade.close(r)));
  const legacyProbe = await probeRemoteGatewayTunnel({
    baseUrl: `http://127.0.0.1:${legacyNoUpgrade.address().port}`,
    adminToken: 'adm-tunnel-secret',
    proxyUrl: innerProxyUrl,
    targetHost: '127.0.0.1',
    targetPort,
  });
  assert.equal(legacyProbe.supported, false);
  assert.equal(legacyProbe.ok, false);
});

test('probeProxyWithFallback and POST /api/proxy/test fall back to target remote server when local TUN/network blackholes proxy', async (t) => {
  // 1. 模拟本机 TUN 黑洞端口：TCP 1ms 秒连，但绝不回包（复现 singbox_tun 拦截海外住宅代理握手超时）
  const blackholeSockets = new Set();
  const blackhole = net.createServer((sock) => {
    blackholeSockets.add(sock);
    sock.once('close', () => blackholeSockets.delete(sock));
  });
  await new Promise((r) => blackhole.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const s of blackholeSockets) { try { s.destroy(); } catch {} }
    return new Promise((r) => blackhole.close(r));
  });
  const blackholePort = blackhole.address().port;

  // 2. 模拟远端 T3 服务器：/admin/api/accounts/proxy-test 对 socks5 返回「实际是 HTTP 代理」，对 http 返回连通成功
  let remoteMode = 'auto_switch_http';
  const remoteProxyCalls = [];
  const remoteT3 = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.method === 'POST' && req.url === '/admin/api/accounts/proxy-test') {
      remoteProxyCalls.push(body);
      if (remoteMode === 'both_fail') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ check: { ok: false, latencyMs: 120, error: '远端代理认证失败' } }));
        return;
      }
      if (String(body.proxy || '').startsWith('socks5://')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          check: { ok: false, latencyMs: 410, error: 'SOCKS5 握手超时：检测到该端口实际是 HTTP 代理' },
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        check: {
          ok: true,
          proxy: { protocol: 'http', masked: `http://u1:***@127.0.0.1:${blackholePort}` },
          ip: '66.167.81.91',
          loc: 'US',
          colo: 'IAD',
          latencyMs: 225,
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => remoteT3.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => remoteT3.close(r)));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-client-remote-proxy-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const pipeline = new LoginPipelineManager({ configFile: path.join(tmpDir, 'cfg.json') });
  const srv = pipeline.addServer({
    name: 'T3',
    baseUrl: `http://127.0.0.1:${remoteT3.address().port}`,
    adminToken: 'adm-t3',
  });
  pipeline.addTasksFromText(`bumbler@example.test----Pass1----JBSWY3DPEHPK3PXP----socks5://u1:secretPass@127.0.0.1:${blackholePort}`, {
    assignMode: 'server',
    serverId: srv.id,
  });

  // 验证 localUpstreamProxy 配置持久化且在 /api/state 中脱敏
  pipeline.updateConfig({ localUpstreamProxy: 'http://localu:superSecret@127.0.0.1:7890' });
  assert.equal(pipeline.snapshot().config.localUpstreamProxy, 'http://localu:***@127.0.0.1:7890');
  pipeline.updateConfig({ localUpstreamProxy: '' });
  assert.equal(pipeline.snapshot().config.localUpstreamProxy, '');

  const { server } = createClientServer({ pipeline });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const clientBase = `http://127.0.0.1:${server.address().port}`;

  // 3. 本地黑洞端口超时后自动回退到远端 T3，并自动从 socks5 切换识别为 http 返回出口 IP
  const testRes = await fetch(`${clientBase}/api/proxy/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ taskId: pipeline.tasks[0].id }),
  });
  assert.equal(testRes.status, 200);
  const { check } = await testRes.json();
  assert.equal(check.ok, true);
  assert.equal(check.via, 'remote');
  assert.equal(check.localReachable, false);
  assert.equal(check.remoteReachable, true);
  assert.equal(check.serverName, 'T3');
  assert.equal(check.detectedProtocol, 'http');
  assert.equal(check.autoSwitchedFrom, 'socks5');
  assert.equal(check.resolvedProxyUrl, `http://u1:secretPass@127.0.0.1:${blackholePort}`);
  assert.equal(check.ip, '66.167.81.91');
  assert.equal(check.loc, 'US');
  assert.equal(remoteProxyCalls.length, 2);

  // 4. 若本机与远端 T3 均不可达，返回同时包含远端与本机原因的清晰报错
  remoteMode = 'both_fail';
  const failRes = await fetch(`${clientBase}/api/proxy/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ taskId: pipeline.tasks[0].id }),
  });
  assert.equal(failRes.status, 200);
  const { check: failCheck } = await failRes.json();
  assert.equal(failCheck.ok, false);
  assert.match(failCheck.error, /本机与目标服务器「T3」均无法连通/);
  assert.match(failCheck.error, /远端代理认证失败/);
});

test('server filter computes filterServerId accurately and scopes retry-failed, clear-completed, clear-all, assign-server, and pipeline/start', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-client-filter-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const cfgPath = path.join(tmpDir, 'cfg.json');

  const executed = [];
  const pipeline = new LoginPipelineManager({
    configFile: cfgPath,
    taskExecutor: async (task) => {
      executed.push({ email: task.email, serverId: task.serverId });
      task.status = 'success';
      task.resolvedServerId = task.serverId;
      task.stepMessage = 'mock ok';
    },
  });

  const srv1 = pipeline.addServer({ name: 'T1', remark: '主服', baseUrl: 'http://127.0.0.1:8787', adminToken: 'adm-1', setDefault: true });
  const srv2 = pipeline.addServer({ name: 'T2', remark: '备服', baseUrl: 'http://127.0.0.1:8788', adminToken: 'adm-2' });
  const srv3 = pipeline.addServer({ name: 'T3', baseUrl: 'http://127.0.0.1:8789', adminToken: 'adm-3' });

  // 导入到 T1、T2、T3 与自动分配
  pipeline.addTasksFromText([
    't1-pending@example.test----P1',
    't1-failed@example.test----P2',
    't1-done@example.test----P3',
  ].join('\n'), { assignMode: 'server', serverId: srv1.id });
  pipeline.addTasksFromText([
    't2-pending@example.test----P4',
    't2-failed@example.test----P5',
    't2-done@example.test----P6',
  ].join('\n'), { assignMode: 'server', serverId: srv2.id });
  pipeline.addTasksFromText('t3-done@example.test----P7', { assignMode: 'server', serverId: srv3.id });
  pipeline.addTasksFromText('auto-task@example.test----P8', { assignMode: 'auto' });

  const byEmail = (email) => pipeline.tasks.find((x) => x.email === email);
  byEmail('t1-failed@example.test').status = 'failed';
  byEmail('t1-failed@example.test').resolvedServerId = srv1.id;
  byEmail('t1-done@example.test').status = 'success';
  byEmail('t1-done@example.test').resolvedServerId = srv1.id;
  byEmail('t2-failed@example.test').status = 'failed';
  byEmail('t2-failed@example.test').resolvedServerId = srv2.id;
  byEmail('t2-done@example.test').status = 'success';
  byEmail('t2-done@example.test').resolvedServerId = srv2.id;
  byEmail('t3-done@example.test').status = 'success';
  byEmail('t3-done@example.test').resolvedServerId = srv3.id;

  const { server } = createClientServer({ pipeline });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. 默认分配策略为 default（默认服 T1），auto-task 归属 T1；切为 least_accounts 后归属 __auto__
  let st = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(st.tasks.find((x) => x.email === 'auto-task@example.test').filterServerId, srv1.id);
  pipeline.updateConfig({ dispatchStrategy: 'least_accounts' });
  st = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(st.tasks.find((x) => x.email === 'auto-task@example.test').filterServerId, '__auto__');

  // 2. 删除 T3 后，曾在 T3 上完成的任务归属 __other__
  pipeline.removeServer(srv3.id);
  st = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(st.tasks.find((x) => x.email === 't3-done@example.test').filterServerId, '__other__');

  // 3. 失败任务改派服务器时，立即清除旧 resolvedServerId 并更新 filterServerId / targetServerId
  const t2FailedId = byEmail('t2-failed@example.test').id;
  const moveRes = await fetch(`${baseUrl}/api/tasks/${t2FailedId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ serverId: srv1.id }),
  });
  assert.equal(moveRes.status, 200);
  const movedJson = await moveRes.json();
  assert.equal(movedJson.task.filterServerId, srv1.id);
  assert.equal(movedJson.task.targetServerId, srv1.id);
  assert.equal(movedJson.task.resolvedServerId, null);
  // 改回 T2 以继续测试分服批量操作
  await fetch(`${baseUrl}/api/tasks/${t2FailedId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ serverId: srv2.id }),
  });

  // 4. POST /api/tasks/retry-failed 带 serverId=T1 仅重置 T1 的失败任务，不影响 T2
  const retryRes = await fetch(`${baseUrl}/api/tasks/retry-failed`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ serverId: srv1.id }),
  });
  assert.equal(retryRes.status, 200);
  assert.equal((await retryRes.json()).reset, 1);
  assert.equal(byEmail('t1-failed@example.test').status, 'pending');
  assert.equal(byEmail('t2-failed@example.test').status, 'failed');

  // 5. POST /api/pipeline/start 带 serverId=T1 仅运行 T1 的待执行任务，不触发 T2 和 __auto__
  const startRes = await fetch(`${baseUrl}/api/pipeline/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ serverId: srv1.id }),
  });
  assert.equal(startRes.status, 200);
  assert.equal((await startRes.json()).queued, 2);
  for (let i = 0; i < 40 && pipeline.running; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(executed.map((x) => x.email), ['t1-pending@example.test', 't1-failed@example.test']);
  assert.equal(byEmail('t2-pending@example.test').status, 'pending');
  assert.equal(byEmail('auto-task@example.test').status, 'pending');

  // 6. POST /api/tasks/assign-server 带 filterServerId=__auto__ 仅重分配 __auto__ 下的任务
  const assignRes = await fetch(`${baseUrl}/api/tasks/assign-server`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'server', serverId: srv2.id, scope: 'pending', filterServerId: '__auto__' }),
  });
  assert.equal(assignRes.status, 200);
  assert.equal((await assignRes.json()).updated, 1);
  assert.equal(byEmail('auto-task@example.test').serverId, srv2.id);

  // 7. POST /api/tasks/clear-completed 带 serverId=T1 仅清理 T1 的已完成任务，保留 T2 与 __other__
  const clearDoneRes = await fetch(`${baseUrl}/api/tasks/clear-completed`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ serverId: srv1.id }),
  });
  assert.equal(clearDoneRes.status, 200);
  assert.equal((await clearDoneRes.json()).removed, 3);
  assert.equal(Boolean(byEmail('t1-done@example.test')), false);
  assert.equal(Boolean(byEmail('t2-done@example.test')), true);
  assert.equal(Boolean(byEmail('t3-done@example.test')), true);

  // 8. POST /api/tasks/clear-all 带无效 serverId 必须报错 400，不得误清空
  const badClearRes = await fetch(`${baseUrl}/api/tasks/clear-all`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ serverId: 'srv_nonexistent' }),
  });
  assert.equal(badClearRes.status, 400);
  assert.equal(pipeline.tasks.length, 5);

  // 9. POST /api/tasks/clear-all 带 serverId=T2 仅清空 T2 下的全部 4 条任务，保留 __other__ 的 t3-done
  const clearT2Res = await fetch(`${baseUrl}/api/tasks/clear-all`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ serverId: srv2.id }),
  });
  assert.equal(clearT2Res.status, 200);
  assert.equal((await clearT2Res.json()).removed, 4);
  assert.deepEqual(pipeline.tasks.map((x) => x.email), ['t3-done@example.test']);
});

test('masked *** proxy password resolves from matching saved queue proxy, rejects unknown ***, and auto-repairs corrupted *** on restart', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-client-masked-proxy-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const cfgPath = path.join(tmpDir, 'cfg.json');

  // 1. 无匹配的脱敏占位符 *** 必须被拒绝，不能静默存成字面量密码 ***
  assert.throws(
    () => normalizeProxyUrl('http://user1:***@198.65.14.48:45409'),
    /脱敏占位符 \*\*\*/,
  );
  // 若已有代理池中存在同 host:port:username 的真实密码，应自动沿用真实密码（且支持切协议）
  assert.equal(
    normalizeProxyUrl('socks5://user1:***@198.65.14.48:45409', {
      existingProxy: 'http://other:pwd@66.167.80.195:6187',
      existingProxies: ['http://user1:RealPass1234@198.65.14.48:45409'],
    }),
    'socks5://user1:RealPass1234@198.65.14.48:45409',
  );

  // 2. 模拟队列：账号 A 有有效代理，账号 B 原用坏代理；把账号 A 的脱敏地址粘贴给账号 B，保存时应自动复原真实密码
  const pipeline = new LoginPipelineManager({ configFile: cfgPath });
  pipeline.addTasksFromText([
    'good@example.test----P1----JBSWY3DPEHPK3PXP----http://1LFVrUTNekUn:RealSecret12@198.65.14.48:45409',
    'broken@example.test----P2----JBSWY3DPEHPK3PXP----http://olduser:oldpass@66.167.80.195:6187',
  ].join('\n'));

  const { server } = createClientServer({ pipeline });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const brokenTask = pipeline.tasks.find((x) => x.email === 'broken@example.test');
  const reuseRes = await fetch(`${baseUrl}/api/tasks/${brokenTask.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ proxy: 'http://1LFVrUTNekUn:***@198.65.14.48:45409' }),
  });
  assert.equal(reuseRes.status, 200);
  assert.equal(brokenTask.proxy, 'http://1LFVrUTNekUn:RealSecret12@198.65.14.48:45409');

  // 3. 若粘贴一个队列里完全不存在的 *** 脱敏代理，PATCH 与 /api/proxy/test 均返回 400 明确提示
  const unknownRes = await fetch(`${baseUrl}/api/tasks/${brokenTask.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ proxy: 'http://nobody:***@9.9.9.9:8080' }),
  });
  assert.equal(unknownRes.status, 400);
  assert.match((await unknownRes.json()).error, /脱敏占位符 \*\*\*/);

  // 4. 模拟旧版残留：若磁盘已存有字面量密码 ***，重启加载时自动从队列中同 host:port:user 的有效代理恢复真实密码
  brokenTask.proxy = 'http://1LFVrUTNekUn:%2A%2A%2A@198.65.14.48:45409';
  pipeline.updateTask(brokenTask.id, { label: 'trigger-save' });
  const reloaded = new LoginPipelineManager({ configFile: cfgPath });
  const repaired = reloaded.tasks.find((x) => x.email === 'broken@example.test');
  assert.equal(repaired.proxy, 'http://1LFVrUTNekUn:RealSecret12@198.65.14.48:45409');
});

test('POST /api/servers/:id/admin-login-url builds /admin#login= auto-login URL while keeping /api/state token masked', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-client-admin-url-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const cfgPath = path.join(tmpDir, 'cfg.json');

  const pipeline = new LoginPipelineManager({ configFile: cfgPath });
  const srv = pipeline.addServer({
    name: 'T1',
    baseUrl: 'http://216.167.117.168:8787/admin/',
    adminToken: 'adm-secret+123/xyz',
  });

  const { server } = createClientServer({ pipeline });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // /api/state 仍然不得泄露明文 adminToken
  const stateText = await (await fetch(`${baseUrl}/api/state`)).text();
  assert.equal(stateText.includes('adm-secret+123/xyz'), false);

  // POST /api/servers/:id/admin-login-url 返回带 URL 编码 #login= 的自动登录地址（自动去掉多余 /admin 后缀）
  const urlRes = await fetch(`${baseUrl}/api/servers/${srv.id}/admin-login-url`, { method: 'POST' });
  assert.equal(urlRes.status, 200);
  const urlJson = await urlRes.json();
  assert.equal(urlJson.ok, true);
  assert.equal(urlJson.serverId, srv.id);
  assert.equal(urlJson.serverName, 'T1');
  assert.equal(urlJson.hasAdminToken, true);
  assert.equal(urlJson.url, 'http://216.167.117.168:8787/admin#login=adm-secret%2B123%2Fxyz');

  // 未知服务器返回 400
  const badRes = await fetch(`${baseUrl}/api/servers/srv_missing/admin-login-url`, { method: 'POST' });
  assert.equal(badRes.status, 400);
});

test('createCallbackHub multiplexes concurrent OAuth callbacks by state on one port and frees port when idle', async (t) => {
  const freePort = await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

  const hub = createCallbackHub();
  t.after(() => hub.closeAll());

  const w1 = await hub.register({ port: freePort, pathname: '/auth/callback', expectedState: 'st_persist_1', keepBrowserOpen: true });
  const w2 = await hub.register({ port: freePort, pathname: '/auth/callback', expectedState: 'st_normal_2', keepBrowserOpen: false });
  assert.equal(hub.activeCount(freePort), 2);

  // 未匹配的 state 返回 400
  const wrongRes = await fetch(`http://127.0.0.1:${freePort}/auth/callback?code=c0&state=unknown`);
  assert.equal(wrongRes.status, 400);

  // 先回调 w2，再回调 w1，互不干扰
  const p1 = w1.waitForCallback();
  const p2 = w2.waitForCallback();

  const r2 = await fetch(`http://127.0.0.1:${freePort}/auth/callback?code=code_2&state=st_normal_2`);
  assert.equal(r2.status, 200);
  const r2Html = await r2.text();
  assert.match(r2Html, /即将自动关闭/);
  const cb2 = await p2;
  assert.equal(cb2.code, 'code_2');
  assert.equal(hub.activeCount(freePort), 1);

  const r1 = await fetch(`http://127.0.0.1:${freePort}/auth/callback?code=code_1&state=st_persist_1`);
  assert.equal(r1.status, 200);
  const r1Html = await r1.text();
  assert.match(r1Html, /常驻浏览器模式/);
  const cb1 = await p1;
  assert.equal(cb1.code, 'code_1');
  assert.equal(hub.activeCount(freePort), 0);
});

test('persistent browser login keeps windows open for OTP/接码, supports concurrent sessions, reauth in same browser, detach from pipeline, and manual close', async (t) => {
  const cbPort = await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

  // 模拟远端 gptProvider 服务（发放带唯一 state 的 authUrl，并接受 login-callback / pipeline-abort）
  let loginSeq = 0;
  const remoteAccounts = [];
  const issuedLogins = [];
  const abortedIds = [];
  const remoteGateway = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const send = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.method === 'GET' && req.url === '/admin/api/state') {
      return send(200, { app: { version: '1.7.14' }, accounts: remoteAccounts });
    }
    if (req.method === 'POST' && req.url === '/admin/api/accounts/pipeline/start') {
      loginSeq += 1;
      const stateVal = `st_${loginSeq}`;
      const accId = `acc_${loginSeq}`;
      const authUrl = `https://auth.openai.com/oauth/authorize?redirect_uri=${encodeURIComponent(`http://localhost:${cbPort}/auth/callback`)}&state=${stateVal}`;
      issuedLogins.push({ accId, email: body.email, state: stateVal, authUrl });
      return send(200, {
        ok: true,
        action: 'login',
        isNew: true,
        account: { id: accId, email: body.email, label: body.label || body.email, status: 'pending' },
        login: { loginId: `lid_${loginSeq}`, authUrl },
      });
    }
    const cbMatch = /^\/admin\/api\/accounts\/([^/]+)\/login-callback$/.exec(req.url || '');
    if (req.method === 'POST' && cbMatch) {
      const accId = cbMatch[1];
      const issued = issuedLogins.find((x) => x.accId === accId);
      const finalAcc = { id: accId, email: issued?.email || 'u@example.test', label: issued?.email || accId, status: 'ready', planType: 'plus', enabled: true };
      const idx = remoteAccounts.findIndex((a) => a.email === finalAcc.email);
      if (idx >= 0) remoteAccounts[idx] = finalAcc;
      else remoteAccounts.push(finalAcc);
      return send(200, { ok: true, action: 'created', deduplicated: false, account: finalAcc });
    }
    const abortMatch = /^\/admin\/api\/accounts\/([^/]+)\/pipeline-abort$/.exec(req.url || '');
    if (req.method === 'POST' && abortMatch) {
      abortedIds.push(abortMatch[1]);
      return send(200, { ok: true, removed: true });
    }
    return send(404, { error: { message: '未知接口' } });
  });
  await new Promise((r) => remoteGateway.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => remoteGateway.close(r)));

  const launchedBrowsers = [];
  const createMockBrowser = ({ startUrl }) => {
    let exited = false;
    let resolveExit;
    const exitPromise = new Promise((r) => { resolveExit = r; });
    const mock = {
      startUrl,
      navigatedUrls: [],
      focusedCount: 0,
      closed: false,
      cdp: { closed: false },
      get exited() { return exited; },
      waitForExit() { return exitPromise; },
      async navigate(url) {
        this.navigatedUrls.push(url);
      },
      async bringToFront() {
        this.focusedCount += 1;
      },
      triggerManualExit() {
        if (!exited) {
          exited = true;
          resolveExit(0);
        }
      },
      async close() {
        this.closed = true;
        if (!exited) {
          exited = true;
          resolveExit(0);
        }
      },
    };
    launchedBrowsers.push(mock);
    return mock;
  };

  const waitUntil = async (predicate, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error('waitUntil timeout');
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-client-persistent-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const pipeline = new LoginPipelineManager({
    configFile: path.join(tmpDir, 'cfg.json'),
    browserLauncher: async (opts) => createMockBrowser(opts),
    oauthAssistant: async ({ account, signal, onManualRequired }) => {
      if (account.email === 'otp1@example.test' || account.email === 'detach@example.test') {
        onManualRequired('OpenAI 要求输入邮箱一次性验证码（接码）');
      }
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', resolve, { once: true });
      });
    },
  });
  t.after(() => pipeline.dispose());

  pipeline.addServer({
    name: 'T1',
    baseUrl: `http://127.0.0.1:${remoteGateway.address().port}`,
    adminToken: 'adm-t1',
  });
  pipeline.addTasksFromText([
    'otp1@example.test----Pass1----JBSWY3DPEHPK3PXP',
    'otp2@example.test----Pass2----JBSWY3DPEHPK3PXP',
    'detach@example.test----Pass3----JBSWY3DPEHPK3PXP',
    'normal@example.test----Pass4----JBSWY3DPEHPK3PXP',
  ].join('\n'));

  const { server } = createClientServer({ pipeline });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const taskOf = (email) => pipeline.tasks.find((x) => x.email === email);

  // 1. 同时启动两个常驻浏览器自动登录（共享同一回调端口，不冲突，均不会超时关闭）
  const pRes1 = await fetch(`${baseUrl}/api/tasks/${taskOf('otp1@example.test').id}/persistent-login`, { method: 'POST' });
  assert.equal(pRes1.status, 200);
  const pRes2 = await fetch(`${baseUrl}/api/tasks/${taskOf('otp2@example.test').id}/persistent-login`, { method: 'POST' });
  assert.equal(pRes2.status, 200);

  await waitUntil(() => launchedBrowsers.length === 2 && pipeline.persistentSessions.get(taskOf('otp1@example.test').id)?.phase === 'manual_required');
  assert.equal(pipeline.persistentSessions.size, 2);
  const browser1 = launchedBrowsers[0];
  const browser2 = launchedBrowsers[1];

  // 前置窗口接口生效；运行中的常驻任务不可删除
  const focusRes = await fetch(`${baseUrl}/api/tasks/${taskOf('otp1@example.test').id}/persistent-focus`, { method: 'POST' });
  assert.equal(focusRes.status, 200);
  assert.equal(browser1.focusedCount, 1);
  const delBlocked = await fetch(`${baseUrl}/api/tasks/${taskOf('otp1@example.test').id}`, { method: 'DELETE' });
  assert.equal(delBlocked.status, 400);

  // 2. otp1 接码完成后 OAuth 回调到达 -> 导入成功，但常驻浏览器绝不自动关闭！
  const issued1 = issuedLogins.find((x) => x.email === 'otp1@example.test');
  const cb1Res = await fetch(`http://127.0.0.1:${cbPort}/auth/callback?code=code_otp1&state=${issued1.state}`);
  assert.equal(cb1Res.status, 200);
  await waitUntil(() => taskOf('otp1@example.test').status === 'success');
  assert.equal(browser1.closed, false);
  assert.equal(pipeline.persistentSessions.get(taskOf('otp1@example.test').id)?.phase, 'completed');

  // 3. otp2 在同一已打开浏览器内「重新发起授权」（保留已接码 Cookie）并完成回调
  const reauthRes = await fetch(`${baseUrl}/api/tasks/${taskOf('otp2@example.test').id}/persistent-reauth`, { method: 'POST' });
  assert.equal(reauthRes.status, 200);
  assert.equal(browser2.navigatedUrls.length, 1);
  const latestIssued2 = issuedLogins.filter((x) => x.email === 'otp2@example.test').at(-1);
  const cb2Res = await fetch(`http://127.0.0.1:${cbPort}/auth/callback?code=code_otp2&state=${latestIssued2.state}`);
  assert.equal(cb2Res.status, 200);
  await waitUntil(() => taskOf('otp2@example.test').status === 'success');
  assert.equal(browser2.closed, false);

  // 4. 手动关闭常驻浏览器 -> 关闭窗口且保留 success 状态不变
  const close1Res = await fetch(`${baseUrl}/api/tasks/${taskOf('otp1@example.test').id}/persistent-close`, { method: 'POST' });
  assert.equal(close1Res.status, 200);
  assert.equal(browser1.closed, true);
  assert.equal(taskOf('otp1@example.test').status, 'success');
  assert.equal(pipeline.persistentSessions.has(taskOf('otp1@example.test').id), false);

  // 5. 正常流水线遇到接码 -> 点击「转为常驻」后，浏览器保持打开不关闭，流水线立刻继续执行下一条 normal@example.test
  const startPipeRes = await fetch(`${baseUrl}/api/pipeline/start`, { method: 'POST' });
  assert.equal(startPipeRes.status, 200);
  await waitUntil(() => pipeline.currentTaskId === taskOf('detach@example.test').id && pipeline.snapshot().canDetachCurrent);
  const detachBrowser = launchedBrowsers[2];

  const detachRes = await fetch(`${baseUrl}/api/pipeline/detach-persistent`, { method: 'POST' });
  assert.equal(detachRes.status, 200);
  // 流水线立即推进到 normal@example.test，且 detachBrowser 未被关闭
  await waitUntil(() => pipeline.currentTaskId === taskOf('normal@example.test').id && launchedBrowsers.length === 4);
  assert.equal(detachBrowser.closed, false);
  assert.equal(pipeline.persistentSessions.has(taskOf('detach@example.test').id), true);

  // 完成 normal@example.test（普通模式完成后自动关窗）
  const normalBrowser = launchedBrowsers[3];
  const issuedNormal = issuedLogins.find((x) => x.email === 'normal@example.test');
  await fetch(`http://127.0.0.1:${cbPort}/auth/callback?code=code_norm&state=${issuedNormal.state}`);
  await waitUntil(() => taskOf('normal@example.test').status === 'success' && !pipeline.running);
  assert.equal(normalBrowser.closed, true);

  // 随后 detach@example.test 接码完成，依然自动捕获回调并成功入库，浏览器保持常驻
  const issuedDetach = issuedLogins.find((x) => x.email === 'detach@example.test');
  await fetch(`http://127.0.0.1:${cbPort}/auth/callback?code=code_detach&state=${issuedDetach.state}`);
  await waitUntil(() => taskOf('detach@example.test').status === 'success');
  assert.equal(detachBrowser.closed, false);

  // 模拟用户直接点浏览器窗口 X 关闭，自动清理会话且保留 success
  detachBrowser.triggerManualExit();
  await waitUntil(() => !pipeline.persistentSessions.has(taskOf('detach@example.test').id));
  assert.equal(taskOf('detach@example.test').status, 'success');
  await fetch(`${baseUrl}/api/tasks/${taskOf('otp2@example.test').id}/persistent-close`, { method: 'POST' });
  assert.equal(pipeline.persistentSessions.size, 0);
  assert.equal(pipeline.callbackHub.activeCount(), 0);
});
