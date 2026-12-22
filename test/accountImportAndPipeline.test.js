import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  AccountManager,
  ACCOUNT_EXPORT_FORMAT,
  ACCOUNT_EXPORT_VERSION,
} from '../src/codex/accounts.js';
import { handleAdmin } from '../src/admin/routes.js';

function createStore() {
  return {
    data: { accounts: [], activeAccountId: null, modelCatalog: {}, settings: {}, keyAccountBindings: {} },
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

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function invokeAdmin(method, urlPath, body, ctx) {
  return new Promise((resolve, reject) => {
    const res = {
      status: 200,
      headers: {},
      writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
      end(raw) {
        resolve({ status: this.status, headers: this.headers, body: raw ? JSON.parse(raw) : null });
      },
    };
    handleAdmin({ method, headers: {} }, res, new URL(`http://127.0.0.1${urlPath}`), body, ctx).catch(reject);
  });
}

test('importAccountWithResult deduplicates by email (update / skip) and accepts raw Codex auth.json', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-dedupe-import-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = createStore();
  const manager = new AccountManager({ store, dataDir, cmd: {}, featureNames: new Set() });

  // 按 auth.json 里的 syntheticEmail 模拟 Codex account/read 的验证结果
  manager.refreshStatus = async (id) => {
    const authPath = path.join(manager.paths(id).home, 'auth.json');
    const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    if (auth.invalid) {
      return store.upsertAccount({ id, status: 'expired', error: 'invalid credential' });
    }
    const email = auth.syntheticEmail || 'alice@example.test';
    return store.upsertAccount({ id, status: 'ready', email, planType: 'plus', error: null });
  };
  manager.refreshModels = async () => ({ data: [] });

  // 1. 导入原始 Codex auth.json（无 gptprovider 包装头）
  const rawAuthV1 = {
    auth_mode: 'chatgpt',
    tokens: { id_token: makeJwt({ email: 'Alice@Example.test' }), access_token: 'tok-v1' },
    syntheticEmail: 'alice@example.test',
  };
  const first = await manager.importAccountWithResult(rawAuthV1, { onDuplicate: 'update', allowRawAuth: true });
  assert.equal(first.action, 'created');
  assert.equal(first.deduplicated, false);
  assert.equal(first.account.email, 'alice@example.test');
  assert.equal(store.data.accounts.length, 1);
  const originalId = first.account.id;

  // 2. 同邮箱不同大小写再次导入（update）：应原地更新 auth.json 和代理，不产生重复账号
  const bundleV2 = {
    format: ACCOUNT_EXPORT_FORMAT,
    version: ACCOUNT_EXPORT_VERSION,
    account: { label: 'Alice 新备注', proxy: '1.2.3.4:1080:u1:p1', weight: 5 },
    auth: { auth_mode: 'chatgpt', tokens: { access_token: 'tok-v2' }, syntheticEmail: 'ALICE@example.test' },
  };
  const second = await manager.importAccountWithResult(bundleV2, { onDuplicate: 'update' });
  assert.equal(second.action, 'updated');
  assert.equal(second.deduplicated, true);
  assert.equal(second.account.id, originalId);
  assert.equal(second.account.label, 'Alice 新备注');
  assert.equal(second.account.proxy, 'socks5://u1:p1@1.2.3.4:1080');
  assert.equal(second.account.weight, 5);
  assert.equal(second.proxyChanged, true);
  assert.equal(store.data.accounts.length, 1);
  const savedAuth = JSON.parse(fs.readFileSync(path.join(manager.paths(originalId).home, 'auth.json'), 'utf8'));
  assert.equal(savedAuth.tokens.access_token, 'tok-v2');

  // 3. 同邮箱再次导入（skip）：保留原凭据与代理
  const bundleV3 = {
    format: ACCOUNT_EXPORT_FORMAT,
    version: ACCOUNT_EXPORT_VERSION,
    account: { email: 'alice@example.test', proxy: '9.9.9.9:1080' },
    auth: { auth_mode: 'chatgpt', tokens: { access_token: 'tok-v3' }, syntheticEmail: 'alice@example.test' },
  };
  const third = await manager.importAccountWithResult(bundleV3, { onDuplicate: 'skip' });
  assert.equal(third.action, 'skipped');
  assert.equal(third.deduplicated, true);
  assert.equal(third.account.id, originalId);
  assert.equal(store.data.accounts.length, 1);
  const stillAuth = JSON.parse(fs.readFileSync(path.join(manager.paths(originalId).home, 'auth.json'), 'utf8'));
  assert.equal(stillAuth.tokens.access_token, 'tok-v2');

  // 4. 失效凭据尝试覆盖已有账号时，应回滚且不能破坏原有可用凭据
  await assert.rejects(
    manager.importAccountWithResult({
      format: ACCOUNT_EXPORT_FORMAT,
      version: ACCOUNT_EXPORT_VERSION,
      account: { email: 'alice@example.test' },
      auth: { invalid: true },
    }, { onDuplicate: 'update' }),
    { status: 400, code: 'account_credentials_invalid' },
  );
  assert.equal(store.data.accounts.length, 1);
  assert.equal(store.getAccount(originalId).status, 'ready');
  const intactAuth = JSON.parse(fs.readFileSync(path.join(manager.paths(originalId).home, 'auth.json'), 'utf8'));
  assert.equal(intactAuth.tokens.access_token, 'tok-v2');
});

test('POST /admin/api/accounts/import-batch handles mixed create, email update, and per-item failure', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-batch-import-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = createStore();
  const manager = new AccountManager({ store, dataDir, cmd: {}, featureNames: new Set() });
  manager.refreshStatus = async (id) => {
    const auth = JSON.parse(fs.readFileSync(path.join(manager.paths(id).home, 'auth.json'), 'utf8'));
    if (auth.invalid) return store.upsertAccount({ id, status: 'expired', error: 'bad' });
    return store.upsertAccount({ id, status: 'ready', email: auth.syntheticEmail, planType: 'pro', error: null });
  };
  manager.refreshModels = async () => ({ data: [] });

  const resetIds = [];
  const res = await invokeAdmin('POST', '/admin/api/accounts/import-batch', {
    onDuplicate: 'update',
    items: [
      { auth_mode: 'chatgpt', tokens: { access_token: 'a1' }, syntheticEmail: 'user1@example.test' },
      {
        format: ACCOUNT_EXPORT_FORMAT,
        version: ACCOUNT_EXPORT_VERSION,
        account: { proxy: '2.2.2.2:1080:u:p' },
        auth: { auth_mode: 'chatgpt', tokens: { access_token: 'a2' }, syntheticEmail: 'USER1@example.test' },
      },
      { format: ACCOUNT_EXPORT_FORMAT, version: 99, auth: {} },
      { auth_mode: 'chatgpt', tokens: { access_token: 'b1' }, syntheticEmail: 'user2@example.test' },
    ],
  }, {
    accounts: manager,
    store,
    accountResponses: { resetAccountTransport(id) { resetIds.push(id); } },
  });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.summary, { total: 4, created: 2, updated: 1, skipped: 0, failed: 1 });
  assert.equal(store.data.accounts.length, 2);
  assert.equal(resetIds.length, 1);
  assert.equal(res.body.results[0].action, 'created');
  assert.equal(res.body.results[1].action, 'updated');
  assert.equal(res.body.results[2].ok, false);
  assert.equal(res.body.results[3].action, 'created');
});

class FakePipelineClient extends EventEmitter {
  constructor(authUrl) {
    super();
    this.authUrl = authUrl;
    this.exited = false;
    this.logoutCalled = false;
    this.account = null;
  }

  async start() { return { userAgent: 'codex_cli_rs/0.178.0' }; }

  async request(method) {
    if (method === 'account/login/start') return { loginId: 'login-pipe-1', authUrl: this.authUrl };
    if (method === 'account/read') return { account: this.account };
    if (method === 'account/rateLimits/read') return { rateLimits: null, rateLimitResetCredits: null };
    if (method === 'account/logout') { this.logoutCalled = true; return {}; }
    if (method === 'model/list') return { data: [], nextCursor: null };
    return {};
  }

  close() { this.exited = true; }
}

test('OAuth pipeline start / callback dedupe / abort routes work end-to-end without calling account/logout on merged temp', async (t) => {
  let notifyDone = null;
  const callbackStub = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/auth/callback') {
      res.writeHead(302, { Location: `http://localhost:${callbackStub.address().port}/success` });
      res.end();
      return;
    }
    if (u.pathname === '/success') {
      res.writeHead(200);
      res.end('ok');
      queueMicrotask(() => notifyDone?.());
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => callbackStub.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => callbackStub.close(resolve)));

  const port = callbackStub.address().port;
  const authUrl = `https://auth.openai.com/oauth/authorize?redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/auth/callback`)}&state=st_pipe_1`;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-pipeline-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = createStore();
  const manager = new AccountManager({ store, dataDir, cmd: {}, featureNames: new Set() });

  const clientsById = new Map();
  manager.getClient = async (id) => {
    if (!clientsById.has(id)) {
      const c = new FakePipelineClient(authUrl);
      clientsById.set(id, c);
      manager.clients.set(id, c);
    }
    return clientsById.get(id);
  };

  // 先建立一个已存在的旧账号
  const existing = manager.createAccount('老账号', { proxy: '1.1.1.1:1080' });
  store.upsertAccount({ id: existing.id, status: 'expired', email: 'dup@example.test', error: 'token_revoked' });
  fs.mkdirSync(manager.paths(existing.id).home, { recursive: true });
  fs.writeFileSync(path.join(manager.paths(existing.id).home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'old' } }));

  const resetIds = [];
  const ctx = { accounts: manager, store, accountResponses: { resetAccountTransport(id) { resetIds.push(id); } } };

  // 1. onDuplicate=skip 预去重直接跳过
  const skippedRes = await invokeAdmin('POST', '/admin/api/accounts/pipeline/start', {
    email: 'DUP@example.test',
    onDuplicate: 'skip',
  }, ctx);
  assert.equal(skippedRes.status, 200);
  assert.equal(skippedRes.body.action, 'skipped');
  assert.equal(skippedRes.body.deduplicated, true);
  assert.equal(skippedRes.body.account.id, existing.id);

  // 2. 新建一个未传 email（或登录结果撞邮箱）的流水线任务，回调完成后自动按实际邮箱合并回 existing 且不调用 logout
  const startedRes = await invokeAdmin('POST', '/admin/api/accounts/pipeline/start', {
    email: 'other-input@example.test',
    proxy: '5.5.5.5:1080:u5:p5',
    onDuplicate: 'update',
  }, ctx);
  assert.equal(startedRes.status, 200);
  assert.equal(startedRes.body.action, 'login');
  assert.equal(startedRes.body.isNew, true);
  const tempId = startedRes.body.account.id;
  assert.notEqual(tempId, existing.id);

  const tempClient = clientsById.get(tempId);
  const existingClient = await manager.getClient(existing.id);
  existingClient.account = { type: 'chatgpt', email: 'dup@example.test', planType: 'plus' };

  notifyDone = () => {
    tempClient.account = { type: 'chatgpt', email: 'dup@example.test', planType: 'plus' };
    fs.mkdirSync(manager.paths(tempId).home, { recursive: true });
    fs.writeFileSync(path.join(manager.paths(tempId).home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fresh-token' } }));
    const login = manager.logins.get(tempId);
    manager.logins.delete(tempId);
    manager.refreshStatus(tempId).then((saved) => {
      const result = { startedAt: login.startedAt, success: saved.status === 'ready', error: saved.error || null };
      manager.loginResults.set(tempId, result);
      for (const w of [...(manager.loginWaiters.get(tempId) || [])]) w.resolve(result);
    });
  };

  const cbRes = await invokeAdmin('POST', `/admin/api/accounts/${tempId}/login-callback`, {
    callbackUrl: `http://localhost:${port}/auth/callback?code=code_pipe&state=st_pipe_1`,
    dedupeByEmail: true,
    onDuplicate: 'update',
  }, ctx);
  assert.equal(cbRes.status, 200);
  assert.equal(cbRes.body.ok, true);
  assert.equal(cbRes.body.action, 'updated');
  assert.equal(cbRes.body.deduplicated, true);
  assert.equal(cbRes.body.account.id, existing.id);
  assert.equal(store.data.accounts.length, 1);
  assert.equal(store.getAccount(existing.id).status, 'ready');
  assert.equal(store.getAccount(existing.id).proxy, 'socks5://u5:p5@5.5.5.5:1080');
  assert.equal(tempClient.logoutCalled, false);
  assert.equal(resetIds.includes(existing.id), true);
  const mergedAuth = JSON.parse(fs.readFileSync(path.join(manager.paths(existing.id).home, 'auth.json'), 'utf8'));
  assert.equal(mergedAuth.tokens.access_token, 'fresh-token');

  // 3. pipeline-abort 清理未完成的新建临时账号，但保留已就绪账号
  const startedAbort = await invokeAdmin('POST', '/admin/api/accounts/pipeline/start', {
    email: 'abort-me@example.test',
    onDuplicate: 'update',
  }, ctx);
  const abortId = startedAbort.body.account.id;
  assert.equal(store.data.accounts.length, 2);

  const abortRes = await invokeAdmin('POST', `/admin/api/accounts/${abortId}/pipeline-abort`, { cleanupIfNew: true }, ctx);
  assert.equal(abortRes.status, 200);
  assert.equal(abortRes.body.removed, true);
  assert.equal(store.data.accounts.length, 1);

  const keepReadyRes = await invokeAdmin('POST', `/admin/api/accounts/${existing.id}/pipeline-abort`, { cleanupIfNew: true }, ctx);
  assert.equal(keepReadyRes.status, 200);
  assert.equal(keepReadyRes.body.removed, false);
  assert.equal(store.data.accounts.length, 1);
});
