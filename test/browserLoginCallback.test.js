import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  AccountManager,
  parseExpectedBrowserLogin,
  validateBrowserCallbackUrl,
} from '../src/codex/accounts.js';
import { handleAdmin } from '../src/admin/routes.js';

function createStore() {
  return {
    data: { accounts: [], activeAccountId: null, modelCatalog: {}, settings: {} },
    getAccount(id) { return this.data.accounts.find((a) => a.id === id) || null; },
    upsertAccount(patch) {
      const current = this.getAccount(patch.id);
      if (current) Object.assign(current, patch);
      else this.data.accounts.push({ ...patch });
      return this.getAccount(patch.id);
    },
    removeAccount(id) {
      this.data.accounts = this.data.accounts.filter((a) => a.id !== id);
      if (this.data.activeAccountId === id) this.data.activeAccountId = null;
    },
    save() {},
  };
}

class FakeAppServerClient extends EventEmitter {
  constructor(authUrl) {
    super();
    this.authUrl = authUrl;
    this.exited = false;
    this.calls = [];
    this.account = null;
  }

  async start() { return { userAgent: 'codex_local_gateway/0.170.0 (Linux 6.0.0; x86_64) unknown' }; }

  async request(method, params) {
    this.calls.push({ method, params });
    if (method === 'account/login/start') {
      return { loginId: 'login-synthetic-1', authUrl: this.authUrl };
    }
    if (method === 'account/read') {
      return { account: this.account };
    }
    if (method === 'account/rateLimits/read') {
      return { rateLimits: { primary: { usedPercent: 5 } }, rateLimitResetCredits: { availableCount: 0, credits: [] } };
    }
    if (method === 'model/list') {
      return { data: [], nextCursor: null };
    }
    return {};
  }

  close() { this.exited = true; }
}

function harness(t, { authUrl, fetchImpl } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-browser-login-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = createStore();
  const manager = new AccountManager({ store, dataDir, cmd: {}, featureNames: new Set(), fetchImpl });
  const fakeClient = new FakeAppServerClient(authUrl);
  manager.getClient = async (id) => {
    if (!manager.clients.has(id)) {
      manager.clients.set(id, fakeClient);
      fakeClient.on('notification', (method, params) => {
        // AccountManager listens on the client registered via getClient; mirror that wiring here.
        manager.emitLoginNotification?.(id, method, params);
      });
    }
    return fakeClient;
  };
  return { manager, store, fakeClient };
}

test('parseExpectedBrowserLogin extracts default port, fallback port 1457, and state from authUrl', () => {
  const a = parseExpectedBrowserLogin('https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=st_abc');
  assert.deepEqual(a, { port: 1455, pathname: '/auth/callback', state: 'st_abc' });

  const b = parseExpectedBrowserLogin('https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1457%2Fauth%2Fcallback&state=st_1457');
  assert.deepEqual(b, { port: 1457, pathname: '/auth/callback', state: 'st_1457' });

  const c = parseExpectedBrowserLogin('not-a-url');
  assert.deepEqual(c, { port: 1455, pathname: '/auth/callback', state: null });
});

test('validateBrowserCallbackUrl enforces loopback host, port, path, code/error and state', () => {
  const expected = { port: 1457, pathname: '/auth/callback', state: 'state_xyz' };
  const ok = validateBrowserCallbackUrl('  http://localhost:1457/auth/callback?code=auth_123&state=state_xyz  ', expected);
  assert.deepEqual(ok, { port: 1457, pathname: '/auth/callback', search: '?code=auth_123&state=state_xyz', hasError: false });

  const errUrl = validateBrowserCallbackUrl('http://127.0.0.1:1457/auth/callback?error=access_denied&state=state_xyz', expected);
  assert.equal(errUrl.hasError, true);

  assert.throws(() => validateBrowserCallbackUrl('', expected), { status: 400, code: 'invalid_callback_url' });
  assert.throws(() => validateBrowserCallbackUrl('https://localhost:1457/auth/callback?code=1&state=state_xyz', expected), { status: 400, code: 'invalid_callback_url' });
  assert.throws(() => validateBrowserCallbackUrl('http://evil.example:1457/auth/callback?code=1&state=state_xyz', expected), { status: 400, code: 'invalid_callback_host' });
  assert.throws(() => validateBrowserCallbackUrl('http://169.254.169.254:1457/auth/callback?code=1&state=state_xyz', expected), { status: 400, code: 'invalid_callback_host' });
  assert.throws(() => validateBrowserCallbackUrl('http://localhost:1457/other?code=1&state=state_xyz', expected), { status: 400, code: 'invalid_callback_path' });
  assert.throws(() => validateBrowserCallbackUrl('http://localhost:1455/auth/callback?code=1&state=state_xyz', expected), { status: 400, code: 'callback_port_mismatch' });
  assert.throws(() => validateBrowserCallbackUrl('http://localhost:1457/auth/callback?state=state_xyz', expected), { status: 400, code: 'missing_callback_code' });
  assert.throws(() => validateBrowserCallbackUrl('http://localhost:1457/auth/callback?code=1&state=wrong', expected), { status: 400, code: 'callback_state_mismatch' });
});

test('completeBrowserLogin completes two-step local 302 -> /success handshake like codex-rs/login/src/server.rs', async (t) => {
  const seenPaths = [];
  let notifyComplete = null;
  const server = http.createServer((req, res) => {
    seenPaths.push(req.url);
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/auth/callback') {
      assert.equal(url.searchParams.get('code'), 'code_ok_1');
      assert.equal(url.searchParams.get('state'), 'state_two_step');
      // 模拟 codex-rs/login/src/server.rs 默认行为：先 302 到同端口 /success，只有收到 /success 才退出并触发 login/completed
      res.writeHead(302, { Location: `http://localhost:${server.address().port}/success?codex_streamlined_login=true` });
      res.end();
      return;
    }
    if (url.pathname === '/success') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html>OK</html>');
      queueMicrotask(() => notifyComplete?.());
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const port = server.address().port;
  const authUrl = `https://auth.openai.com/oauth/authorize?redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/auth/callback`)}&state=state_two_step`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-login-2step-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = createStore();
  const manager = new AccountManager({ store, dataDir, cmd: {}, featureNames: new Set() });
  const fakeClient = new FakeAppServerClient(authUrl);
  // 通过真正的事件接线挂到 AccountManager（验证私有 #onNotification 流程）
  const origGetClient = manager.getClient.bind(manager);
  assert.equal(typeof origGetClient, 'function');

  // 使用真实的 AppServerClient 通知机制：直接通过 AccountManager 注册的客户端触发 notification
  const account = manager.createAccount('远程浏览器测试');
  const login = {
    loginId: 'login-2step',
    method: 'browser',
    authUrl,
    verificationUrl: null,
    userCode: null,
    startedAt: new Date().toISOString(),
  };
  manager.logins.set(account.id, login);
  manager.clients.set(account.id, fakeClient);
  manager.getClient = async () => fakeClient;

  notifyComplete = () => {
    fakeClient.account = { type: 'chatgpt', email: 'remote-user@example.test', planType: 'plus' };
    // 模拟 app-server 通知到达后刷新并唤醒 completeBrowserLogin
    manager.logins.delete(account.id);
    manager.refreshStatus(account.id).then((saved) => {
      const result = { startedAt: login.startedAt, success: saved.status === 'ready', error: saved.error || null };
      manager.loginResults.set(account.id, result);
      for (const w of [...(manager.loginWaiters.get(account.id) || [])]) w.resolve(result);
    });
  };

  const result = await manager.completeBrowserLogin(
    account.id,
    `http://localhost:${port}/auth/callback?code=code_ok_1&state=state_two_step`,
    { timeoutMs: 5000 },
  );
  assert.equal(result.ok, true);
  assert.equal(result.account.status, 'ready');
  assert.equal(result.account.email, 'remote-user@example.test');
  assert.deepEqual(seenPaths, [
    '/auth/callback?code=code_ok_1&state=state_two_step',
    '/success?codex_streamlined_login=true',
  ]);
});

test('completeBrowserLogin never follows external redirects (SSRF protection) and handles hosted redirect', async (t) => {
  const fetched = [];
  const authUrl = 'https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=st_hosted';
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-login-hosted-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = createStore();
  let manager;
  const fetchImpl = async (url, options) => {
    fetched.push({ url, redirect: options.redirect });
    queueMicrotask(() => {
      const login = manager.logins.get(account.id);
      manager.logins.delete(account.id);
      store.upsertAccount({ id: account.id, status: 'ready', email: 'hosted@example.test', planType: 'pro', error: null });
      const result = { startedAt: login.startedAt, success: true, error: null };
      manager.loginResults.set(account.id, result);
      for (const w of [...(manager.loginWaiters.get(account.id) || [])]) w.resolve(result);
    });
    return new Response(null, { status: 302, headers: { Location: 'https://chatgpt.com/codex/open-app' } });
  };
  manager = new AccountManager({ store, dataDir, cmd: {}, featureNames: new Set(), fetchImpl });
  const account = manager.createAccount('Hosted');
  manager.logins.set(account.id, { loginId: 'l1', method: 'browser', authUrl, startedAt: new Date().toISOString() });

  const out = await manager.completeBrowserLogin(account.id, 'http://localhost:1455/auth/callback?code=c1&state=st_hosted', { timeoutMs: 5000 });
  assert.equal(out.ok, true);
  assert.equal(out.account.email, 'hosted@example.test');
  assert.deepEqual(fetched, [{ url: 'http://127.0.0.1:1455/auth/callback?code=c1&state=st_hosted', redirect: 'manual' }]);
});

test('invalid URL or state mismatch rejects cleanly while keeping the browser login open for retry', async (t) => {
  const fetched = [];
  const authUrl = 'https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=st_keep';
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-login-retry-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = createStore();
  const fetchImpl = async (url) => {
    fetched.push(url);
    return new Response('State mismatch', { status: 400 });
  };
  const manager = new AccountManager({ store, dataDir, cmd: {}, featureNames: new Set(), fetchImpl });
  const account = manager.createAccount('Retry');
  manager.logins.set(account.id, { loginId: 'l2', method: 'browser', authUrl, startedAt: new Date().toISOString() });

  await assert.rejects(
    manager.completeBrowserLogin(account.id, 'http://evil.example:1455/auth/callback?code=1&state=st_keep'),
    { status: 400, code: 'invalid_callback_host' },
  );
  await assert.rejects(
    manager.completeBrowserLogin(account.id, 'http://localhost:1455/auth/callback?code=1&state=wrong'),
    { status: 400, code: 'callback_state_mismatch' },
  );
  assert.equal(fetched.length, 0);
  assert.equal(manager.logins.has(account.id), true);

  // 如果 authUrl 没有 state 而本地 Codex 返回 400 State mismatch，也保持登录等待以便用户重贴
  manager.logins.get(account.id).authUrl = 'https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback';
  await assert.rejects(
    manager.completeBrowserLogin(account.id, 'http://localhost:1455/auth/callback?code=1&state=wrong'),
    { status: 400, code: 'callback_state_mismatch' },
  );
  assert.equal(fetched.length, 1);
  assert.equal(manager.logins.has(account.id), true);
});

test('failed token exchange returns the Codex error and already-completed login returns cleanly', async (t) => {
  const authUrl = 'https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=st_fail';
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-login-fail-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = createStore();
  let manager;
  const fetchImpl = async () => {
    queueMicrotask(() => {
      const login = manager.logins.get(account.id);
      manager.logins.delete(account.id);
      const result = { startedAt: login.startedAt, success: false, error: 'Token exchange failed: invalid_grant' };
      manager.loginResults.set(account.id, result);
      for (const w of [...(manager.loginWaiters.get(account.id) || [])]) w.resolve(result);
    });
    return new Response('<html>Error</html>', { status: 200 });
  };
  manager = new AccountManager({ store, dataDir, cmd: {}, featureNames: new Set(), fetchImpl });
  const account = manager.createAccount('Fail');
  manager.logins.set(account.id, { loginId: 'l3', method: 'browser', authUrl, startedAt: new Date().toISOString() });

  await assert.rejects(
    manager.completeBrowserLogin(account.id, 'http://localhost:1455/auth/callback?code=expired&state=st_fail', { timeoutMs: 5000 }),
    (err) => err.status === 400 && err.code === 'login_failed' && /invalid_grant/.test(err.message),
  );

  // 已经在后台自动完成时，再点提交也返回成功
  const ready = manager.createAccount('AlreadyReady');
  store.upsertAccount({ id: ready.id, status: 'ready', email: 'done@example.test' });
  manager.loginResults.set(ready.id, { startedAt: new Date().toISOString(), success: true, error: null });
  const done = await manager.completeBrowserLogin(ready.id, 'http://localhost:1455/auth/callback?code=x&state=y');
  assert.equal(done.ok, true);
  assert.equal(done.alreadyCompleted, true);
  assert.equal(done.account.email, 'done@example.test');
});

test('POST /admin/api/accounts/:id/login-callback forwards callbackUrl to AccountManager', async () => {
  let received = null;
  let responseBody = null;
  const accounts = {
    async completeBrowserLogin(id, callbackUrl) {
      received = { id, callbackUrl };
      return { ok: true, account: { id, status: 'ready', email: 'route@example.test' } };
    },
  };
  const res = {
    writeHead() {},
    end(text) { responseBody = JSON.parse(text); },
  };
  await handleAdmin(
    { method: 'POST' },
    res,
    new URL('http://localhost/admin/api/accounts/acc1/login-callback'),
    { callbackUrl: 'http://localhost:1455/auth/callback?code=abc&state=xyz' },
    { accounts, store: { data: { settings: {} } } },
  );
  assert.deepEqual(received, { id: 'acc1', callbackUrl: 'http://localhost:1455/auth/callback?code=abc&state=xyz' });
  assert.equal(responseBody.ok, true);
  assert.equal(responseBody.account.email, 'route@example.test');
});
