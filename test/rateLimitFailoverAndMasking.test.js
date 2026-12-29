import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

import { handleAdmin } from '../src/admin/routes.js';
import { AccountManager, httpError } from '../src/codex/accounts.js';
import { CodexResponsesProxy } from '../src/codex/responsesProxy.js';
import { runWithFailover } from '../src/failover.js';
import {
  DOWNSTREAM_RATE_LIMIT_CODE,
  DOWNSTREAM_RATE_LIMIT_MESSAGE,
  DOWNSTREAM_RATE_LIMIT_STATUS,
  canRetryStream,
  endPreDataSseError,
  formatDownstreamError,
  getPreDataStreamState,
  isUpstreamRateLimitError,
} from '../src/http.js';
import { PoolRouter } from '../src/poolRouter.js';
import { RequestLog } from '../src/requestLog.js';
import { Store } from '../src/store.js';
import { UpstreamManager } from '../src/upstreams.js';

const root = fileURLToPath(new URL('../', import.meta.url));

class ResponseSink extends Writable {
  constructor() {
    super({ autoDestroy: false });
    this.chunks = [];
    this.headers = {};
    this.headersSent = false;
    this.statusCode = null;
    this.writeHeadCount = 0;
  }

  _write(chunk, _encoding, done) {
    this.chunks.push(Buffer.from(chunk));
    done();
  }

  setHeader(name, value) {
    if (this.headersSent) throw Object.assign(new Error('ERR_HTTP_HEADERS_SENT'), { code: 'ERR_HTTP_HEADERS_SENT' });
    this.headers[name.toLowerCase()] = value;
  }

  removeHeader(name) {
    if (this.headersSent) throw Object.assign(new Error('ERR_HTTP_HEADERS_SENT'), { code: 'ERR_HTTP_HEADERS_SENT' });
    delete this.headers[name.toLowerCase()];
  }

  getHeader(name) { return this.headers[name.toLowerCase()]; }
  getHeaderNames() { return Object.keys(this.headers); }

  writeHead(status, headers = {}) {
    if (this.headersSent) throw Object.assign(new Error('ERR_HTTP_HEADERS_SENT'), { code: 'ERR_HTTP_HEADERS_SENT' });
    this.writeHeadCount++;
    this.statusCode = status;
    this.headersSent = true;
    for (const [name, value] of Object.entries(headers)) this.headers[name.toLowerCase()] = value;
  }

  get text() { return Buffer.concat(this.chunks).toString('utf8'); }
  get json() { return JSON.parse(this.text); }
}

function createMockWebSocketClass(onSend) {
  const sockets = [];
  class FakeWebSocket extends EventTarget {
    static OPEN = 1;
    constructor(url, options = {}) {
      super();
      this.url = url;
      this.headers = options.headers || {};
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      });
    }

    send(text) {
      const frame = JSON.parse(String(text));
      this.sent.push(frame);
      onSend(this, frame);
    }

    emitJson(event) {
      this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(event) }));
    }

    close(code = 1000, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code, reason }));
    }
  }
  return { FakeWebSocket, sockets };
}

function completedEvents(id, text) {
  return [
    { type: 'response.created', response: { id, model: 'gpt-6.3-astra', status: 'in_progress', service_tier: 'default' } },
    { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] } },
    {
      type: 'response.completed',
      response: {
        id,
        model: 'gpt-6.3-astra',
        status: 'completed',
        service_tier: 'default',
        output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    },
  ];
}

async function startUpstreamServer(t, handler) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    calls.push({ method: req.method, url: req.url, body });
    await handler(req, res, body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { calls, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

test('post-keep-alive-commit WS v2 429 (The usage limit has been reached) fails over to another Codex account and then seamlessly to API upstream on the same SSE stream', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-429-failover-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Mock API upstream returning an SSE stream
  const apiServer = await startUpstreamServer(t, async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    for (const ev of completedEvents('resp_api_fallback', 'from-api-relay')) {
      res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    }
    res.end();
  });

  const store = new Store(dir);
  store.data.accounts = [
    { id: 'acc-1', label: 'A1', email: 'a1@example.invalid', status: 'ready', enabled: true, weight: 1, planType: 'plus' },
    { id: 'acc-2', label: 'A2', email: 'a2@example.invalid', status: 'ready', enabled: true, weight: 1, planType: 'plus' },
  ];
  store.data.activeAccountId = 'acc-1';
  store.data.upstreams = [{
    id: 'oa-relay', type: 'openai', label: 'API Relay', apiKey: 'sk-relay', baseUrl: apiServer.baseUrl,
    priority: 10, weight: 1, enabled: true, status: 'ready', models: null,
  }];
  store.data.settings.accountRetry = true;
  store.data.settings.upstreamFallback = true;
  store.data.settings.responsesTransport = 'websocket';
  store.save();

  const manager = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: new Set() });
  t.after(() => manager.shutdown());
  manager.responsesAuth = async (id) => ({ accessToken: `tok-${id}`, accountId: `ws-${id}` });
  manager.refreshStatus = async (id) => store.getAccount(id);

  const upstreams = new UpstreamManager({ store, codex: { version: '0.179.0' } });
  const log = new RequestLog(db);
  log.onAttempt = (event) => manager.observeAttempt(event);

  // Scenario A: Account 1 delays 35ms (> 10ms streamHoldMs, so HTTP 200 SSE headers commit!),
  // then sends 429 "The usage limit has been reached"; Account 2 succeeds on the SAME SSE stream!
  let failBothAccounts = false;
  const { FakeWebSocket } = createMockWebSocketClass((ws) => {
    const accountId = ws.headers['chatgpt-account-id'];
    if (accountId === 'ws-acc-1' || failBothAccounts) {
      setTimeout(() => {
        ws.emitJson({
          type: 'error',
          status: 429,
          error: {
            type: 'usage_limit_reached',
            message: 'The usage limit has been reached',
            resets_in_seconds: 3600,
          },
        });
      }, 35);
      return;
    }
    setTimeout(() => {
      for (const ev of completedEvents('resp_acc2_ok', 'from-acc-2')) ws.emitJson(ev);
    }, 5);
  });

  const proxy = new CodexResponsesProxy({
    accounts: manager,
    store,
    codex: { version: '0.179.0' },
    WebSocketImpl: FakeWebSocket,
    streamHoldMs: 10,
  });
  t.after(() => proxy.closeSessions());

  const body = {
    model: 'gpt-6.3-astra',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    tools: [{ type: 'function', name: 'exec', parameters: { type: 'object', properties: {} } }],
    stream: true,
  };

  // --- Run Scenario A: Account 1 (429 after keep-alive commit) -> Account 2 (200 SSE) ---
  const entryA = log.begin({ endpoint: 'responses', source: 'api' });
  const reqA = Object.assign(new EventEmitter(), { headers: { 'content-type': 'application/json' }, log: entryA });
  const resA = new ResponseSink();
  await runWithFailover({
    req: reqA,
    res: resA,
    accounts: manager,
    settings: store.data.settings,
    upstreams: upstreams.records,
    handle: () => proxy.handle(reqA, resA, body),
    upstream: (err) => {
      entryA.fallback(err);
      return upstreams.proxy(reqA, resA, { subPath: '/responses', search: '', body: Buffer.from(JSON.stringify(body)) });
    },
  });
  entryA.end(resA);

  assert.equal(resA.statusCode, 200);
  assert.equal(resA.writeHeadCount, 1, 'HTTP 200 SSE headers must only be written once across account failover');
  assert.match(resA.text, /from-acc-2/);
  assert.doesNotMatch(resA.text, /usage limit|429|event: error/i);
  assert.equal(apiServer.calls.length, 0);

  const rowA = log.list().data.find((r) => r.id === entryA.id);
  assert.equal(rowA.status, 'success');
  assert.equal(rowA.account_id, 'acc-2');
  assert.equal(rowA.attempts.length, 1);
  assert.equal(rowA.attempts[0].account_id, 'acc-1');
  assert.equal(rowA.attempts[0].http_status, 429);
  assert.equal(rowA.attempts[0].error_code, 'usage_limit_reached');

  // Account 1 immediately entered usage_limit cooling shield!
  const cd1 = manager.cooldownInfo('acc-1');
  assert.equal(cd1.reason, 'usage_limit');
  assert.equal(cd1.shield, true);

  // --- Run Scenario B: Both Codex accounts hit 429 AFTER keep-alive commit -> falls back to API 中转 seamlessly! ---
  manager.clearCooldown('acc-1');
  failBothAccounts = true;
  const entryB = log.begin({ endpoint: 'responses', source: 'api' });
  const reqB = Object.assign(new EventEmitter(), { headers: { 'content-type': 'application/json' }, log: entryB });
  const resB = new ResponseSink();
  await runWithFailover({
    req: reqB,
    res: resB,
    accounts: manager,
    settings: store.data.settings,
    upstreams: upstreams.records,
    handle: () => proxy.handle(reqB, resB, body),
    upstream: (err) => {
      entryB.fallback(err);
      return upstreams.proxy(reqB, resB, { subPath: '/responses', search: '', body: Buffer.from(JSON.stringify(body)) });
    },
  });
  entryB.end(resB);

  assert.equal(resB.statusCode, 200);
  assert.equal(resB.writeHeadCount, 1, 'HTTP 200 SSE headers must only be written once across API relay fallback');
  assert.match(resB.text, /from-api-relay/);
  assert.doesNotMatch(resB.text, /usage limit|429|event: error/i);
  assert.equal(apiServer.calls.length, 1);

  const rowB = log.list().data.find((r) => r.id === entryB.id);
  assert.equal(rowB.status, 'success');
  assert.equal(rowB.account_id, 'oa-relay');
  assert.equal(rowB.attempts.length, 2);
  assert.deepEqual(rowB.attempts.map((a) => a.http_status), [429, 429]);

  // --- Run Scenario C: PoolRouter (accounts_first) ALSO fails over post-keep-alive 429 to API 中转 ---
  manager.clearCooldown('acc-1');
  manager.clearCooldown('acc-2');
  store.data.settings.routingMode = 'accounts_first';
  const poolRouter = new PoolRouter({ store, accounts: manager, upstreams });
  const entryC = log.begin({ endpoint: 'responses', source: 'api' });
  const reqC = Object.assign(new EventEmitter(), { headers: { 'content-type': 'application/json' }, log: entryC });
  const resC = new ResponseSink();
  await poolRouter.run({
    req: reqC,
    res: resC,
    body,
    endpoint: 'responses',
    handleAccount: () => proxy.handle(reqC, resC, body),
    handleUpstream: (target) => upstreams.proxy(reqC, resC, {
      subPath: '/responses', search: '', body: Buffer.from(JSON.stringify(body)),
      upstreamId: target.id, allowFallback: false, throwOnError: true,
    }),
  });
  entryC.end(resC);

  assert.equal(resC.statusCode, 200);
  assert.equal(resC.writeHeadCount, 1);
  assert.match(resC.text, /from-api-relay/);
  assert.equal(apiServer.calls.length, 2);
});

test('usage_limit_reached isolates cooldown to the exhausted account without poisoning shared-proxy peers', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-limit-iso-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new Store(dir);
  store.data.accounts = [
    { id: 'a1', label: 'A1', email: 'a1@example.invalid', status: 'ready', enabled: true, weight: 1, proxy: 'http://1.2.3.4:8080' },
    { id: 'a2', label: 'A2', email: 'a2@example.invalid', status: 'ready', enabled: true, weight: 1, proxy: 'http://1.2.3.4:8080' },
  ];
  store.data.activeAccountId = 'a1';
  const manager = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: new Set() });
  t.after(() => manager.shutdown());

  let refreshed = [];
  manager.refreshStatus = async (id) => { refreshed.push(id); return store.getAccount(id); };

  const now = Date.now();
  // Account a1 hits 429 "The usage limit has been reached" (even with generic code upstream_error)
  manager.observeAttempt({
    id: 'a1', ok: false, status: 429, code: 'upstream_error',
    message: 'The usage limit has been reached',
  }, now);

  assert.equal(manager.isCoolingShielded('a1', now), true, 'a1 enters immediate usage_limit cooling shield');
  assert.equal(manager.cooldownInfo('a1', now).reason, 'usage_limit');
  assert.equal(manager.isCooling('a2', now), false, 'healthy peer a2 on the same proxy IP is NOT cooled by a1 personal usage limit');
  assert.deepEqual(refreshed, ['a1']);

  // Picking next account immediately selects healthy peer a2
  assert.equal(manager.pickAccount({ now }).id, 'a2');

  // If a2 also hits usage_limit_reached, coolingShieldError throws internal 429 usage_limit_reached
  manager.observeAttempt({
    id: 'a2', ok: false, status: 429, code: 'usage_limit_reached',
    message: 'The usage limit has been reached', retryAfter: '120',
  }, now);
  let shieldErr = null;
  try { manager.pickAccount({ now }); } catch (e) { shieldErr = e; }
  assert.equal(shieldErr.status, 429);
  assert.equal(shieldErr.code, 'usage_limit_reached');
  assert.equal(shieldErr.usageLimitReached, true);

  // Downstream formatter converts internal 429 usage_limit_reached into non-429 HTTP 502 upstream_unavailable
  const out = formatDownstreamError(shieldErr);
  assert.equal(out.status, DOWNSTREAM_RATE_LIMIT_STATUS);
  assert.equal(out.code, DOWNSTREAM_RATE_LIMIT_CODE);
  assert.equal(out.message, DOWNSTREAM_RATE_LIMIT_MESSAGE);
  assert.equal(out.suppressRetryAfter, true);
  assert.equal(out.remapped, true);
});

test('downstream 429 masking: upstream 429 (JSON & SSE) never leaks 429 to sub2api while downstream key monthly quota preserves 429', async (t) => {
  // 1. Unit assertions for formatDownstreamError
  assert.equal(isUpstreamRateLimitError(httpError(429, 'The usage limit has been reached', 'upstream_error')), true);
  assert.equal(isUpstreamRateLimitError(httpError(502, 'The usage limit has been reached', 'usage_limit_reached')), true);
  assert.equal(isUpstreamRateLimitError(Object.assign(httpError(429, 'Key quota used up', 'insufficient_quota'), { downstreamQuota: true })), false);
  const keyQuota = formatDownstreamError(Object.assign(httpError(429, 'Key quota used up', 'insufficient_quota'), { downstreamQuota: true }));
  assert.equal(keyQuota.status, 429);
  assert.equal(keyQuota.code, 'insufficient_quota');

  // 2. When no API upstream exists and pre-data SSE headers already committed, endPreDataSseError emits sanitized SSE error
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-api-429-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  store.data.accounts = [
    { id: 'only', label: 'Only', email: 'only@example.invalid', status: 'ready', enabled: true, weight: 1, planType: 'plus' },
  ];
  store.data.activeAccountId = 'only';
  store.data.settings.accountRetry = true;
  store.data.settings.upstreamFallback = false;

  const manager = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: new Set() });
  t.after(() => manager.shutdown());
  manager.responsesAuth = async () => ({ accessToken: 'tok-only', accountId: 'ws-only' });

  const { FakeWebSocket } = createMockWebSocketClass((ws) => {
    setTimeout(() => {
      ws.emitJson({
        type: 'error',
        status: 429,
        error: { type: 'usage_limit_reached', message: 'The usage limit has been reached' },
      });
    }, 30);
  });
  const proxy = new CodexResponsesProxy({
    accounts: manager,
    store,
    codex: { version: '0.179.0' },
    WebSocketImpl: FakeWebSocket,
    streamHoldMs: 10,
  });
  t.after(() => proxy.closeSessions());

  const req = Object.assign(new EventEmitter(), { headers: {} });
  const res = new ResponseSink();
  let caught = null;
  try {
    await runWithFailover({
      req,
      res,
      accounts: manager,
      settings: store.data.settings,
      upstreams: [],
      handle: () => proxy.handle(req, res, {
        model: 'gpt-6.3-astra',
        input: 'hi',
        tools: [{ type: 'function', name: 'exec', parameters: {} }],
        stream: true,
      }),
      upstream: async () => assert.fail('no upstream configured'),
    });
  } catch (err) {
    caught = err;
  }
  assert.equal(caught.status, 429);
  assert.equal(caught.code, 'usage_limit_reached');
  assert.ok(getPreDataStreamState(res), 'response is still pre-data SSE');
  assert.equal(canRetryStream(res), true);

  // Server sendError path calls endPreDataSseError
  endPreDataSseError(res, caught);
  assert.equal(res.statusCode, 200);
  assert.match(res.text, /event: error/);
  assert.match(res.text, /"code":"upstream_unavailable"/);
  assert.doesNotMatch(res.text, /429|usage_limit_reached|usage limit/i);

  // 3. Direct API upstream returning HTTP 429 through UpstreamManager.#relay -> downstream receives HTTP 502 (never 429!)
  const rateLimitedApi = await startUpstreamServer(t, async (_req, resUpstream) => {
    resUpstream.writeHead(429, { 'content-type': 'application/json', 'retry-after': '180' });
    resUpstream.end(JSON.stringify({ error: { message: 'The usage limit has been reached', type: 'usage_limit_reached', code: 'rate_limit_exceeded' } }));
  });
  store.data.upstreams = [{
    id: 'oa-429', type: 'openai', label: 'RateLimited API', apiKey: 'sk-429', baseUrl: rateLimitedApi.baseUrl,
    priority: 1, weight: 1, enabled: true, status: 'ready', models: null,
  }];
  const upstreams = new UpstreamManager({ store, codex: { version: '0.179.0' } });
  const relayLogFails = [];
  const relayRes = new ResponseSink();
  await upstreams.proxy(
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      log: { request() {}, upstreamRequest() {}, account() {}, resolvedModel() {}, usage() {}, fail: (e) => relayLogFails.push(e) },
    },
    relayRes,
    { subPath: '/responses', search: '', body: Buffer.from(JSON.stringify({ model: 'gpt-6.3-astra', input: 'hi' })) },
  );
  assert.equal(relayRes.statusCode, 502, 'API upstream 429 must be remapped to HTTP 502 for downstream');
  assert.equal(relayRes.headers['retry-after'], undefined, 'Retry-After must not be leaked on remapped 429');
  assert.equal(relayRes.json.error.code, 'upstream_unavailable');
  assert.equal(relayRes.json.error.type, 'server_error');
  assert.doesNotMatch(relayRes.text, /usage limit|rate_limit|429/i);
  assert.equal(relayLogFails.length, 1);
  assert.equal(relayLogFails[0].status, 429, 'internal request log keeps the real 429 status');
  assert.ok(upstreams.list()[0].coolingUntil > Date.now(), 'API upstream still enters cooldown on real 429');
});

test('real HTTP server remaps upstream 429 to HTTP 502 for sub2api while recording real 429 in request logs', { timeout: 15000 }, async (t) => {
  const rateLimited = await startUpstreamServer(t, async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-6.3-astra', object: 'model' }] }));
      return;
    }
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120' });
    res.end(JSON.stringify({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached' } }));
  });

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-429-http-'));
  const adminToken = `adm-${crypto.randomBytes(12).toString('hex')}`;
  const clientKey = `sk-${crypto.randomBytes(12).toString('hex')}`;
  const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
  fs.writeFileSync(path.join(directory, 'store.json'), JSON.stringify({
    adminToken,
    accounts: [],
    upstreams: [{
      id: 'oa-rl', type: 'openai', label: 'rl', status: 'ready', enabled: true,
      apiKey: 'sk-synth', baseUrl: rateLimited.baseUrl, models: ['gpt-6.3-astra'], priority: 1, weight: 1,
    }],
    apiKeys: [{ id: 'k-sub2api', name: 'sub2api', channel: 'codex', hash: hash(clientKey) }],
    settings: { pricingAutoSync: false, routingMode: 'api_first', upstreamFallback: false },
  }));
  const fakeCodex = path.join(directory, 'fake-codex.js');
  fs.writeFileSync(fakeCodex, "if (process.argv.includes('--version')) console.log('codex-cli 9.9.9'); else if (process.argv.includes('features')) console.log(''); else process.exit(78);\n");
  const preload = path.join(directory, 'offline.mjs');
  fs.writeFileSync(preload, "const realFetch = globalThis.fetch; globalThis.fetch = async (input, options) => { const u = new URL(typeof input === 'string' ? input : input.url); return ['127.0.0.1','localhost','[::1]'].includes(u.hostname) ? realFetch(input, options) : new Response('{}', {status:503}); };\n");

  const port = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, path.join(root, 'src', 'server.js')], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env, DATA_DIR: directory, HOST: '127.0.0.1', PORT: String(port), CODEX_BIN: fakeCodex,
      ALLOWED_HOSTS: 'localhost,127.0.0.1,::1', LOGIN_CALLBACK_FORWARD: '0',
    },
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
      try { await exited; } finally { clearTimeout(timer); }
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(250) });
      if (r.ok) break;
    } catch {}
    await delay(25);
  }

  const resp = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${clientKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-6.3-astra', input: 'hi' }),
    signal: AbortSignal.timeout(5000),
  });
  const payload = await resp.json();
  assert.equal(resp.status, 502, 'server.js sendError remaps upstream 429 to HTTP 502');
  assert.equal(resp.headers.get('retry-after'), null, 'no Retry-After header on remapped 429');
  assert.equal(payload.error.code, 'upstream_unavailable');
  assert.equal(payload.error.type, 'server_error');
  assert.doesNotMatch(JSON.stringify(payload), /usage limit|429/i);

  const logsRes = await fetch(`${base}/admin/api/logs`, {
    headers: { authorization: `Bearer ${adminToken}` },
    signal: AbortSignal.timeout(5000),
  });
  const logs = await logsRes.json();
  assert.equal(logs.data[0].http_status, 429, 'admin request log preserves real upstream 429 status');
  assert.match(logs.data[0].error_message, /The usage limit has been reached/);
});

test('quotaDisablePercent defaults to 99% to auto-pause accounts before hitting 429, and is configurable via admin settings', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-99-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const future = Date.now() / 1000 + 3600;
  const store = new Store(dir);
  assert.equal(store.data.settings.quotaDisablePercent, 99);
  store.data.accounts = [
    { id: 'a99', label: 'A99', email: 'a99@example.invalid', status: 'ready', enabled: true, weight: 1, planType: 'plus', rateLimits: { primary: { usedPercent: 99, resetsAt: future } } },
    { id: 'a98', label: 'A98', email: 'a98@example.invalid', status: 'ready', enabled: true, weight: 1, planType: 'plus', rateLimits: { primary: { usedPercent: 98, resetsAt: future } } },
  ];
  store.data.activeAccountId = 'a99';
  store.save();

  const manager = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: new Set() });
  t.after(() => manager.shutdown());
  const upstreams = new UpstreamManager({ store, codex: { version: '0.179.0' } });
  const router = new PoolRouter({ store, accounts: manager, upstreams });

  // At default 99%, a99 is immediately paused while a98 stays usable in both AccountManager and PoolRouter
  assert.equal(manager.usable(store.getAccount('a99')), false);
  assert.equal(manager.usable(store.getAccount('a98')), true);
  assert.equal(manager.list().find((a) => a.id === 'a99').quotaPaused, true);
  assert.equal(manager.list().find((a) => a.id === 'a98').quotaPaused, false);
  assert.equal(manager.pickAccount().id, 'a98');
  assert.deepEqual(router.candidates({ body: { model: 'gpt-6.3-astra' } }).map((n) => n.id), ['a98']);

  // Admin PUT /settings updates quotaDisablePercent to 95 -> both a99 and a98 auto-pause
  let out;
  await handleAdmin(
    { method: 'PUT' },
    { writeHead() {}, end(txt) { out = JSON.parse(txt); } },
    new URL('http://localhost/admin/api/settings'),
    { quotaDisablePercent: 95 },
    { store, accounts: manager, upstreams },
  );
  assert.equal(out.settings.quotaDisablePercent, 95);
  assert.equal(manager.usable(store.getAccount('a98')), false);
  assert.deepEqual(router.candidates({ body: { model: 'gpt-6.3-astra' } }).map((n) => n.id), []);

  // Out-of-range values are rejected cleanly
  for (const invalid of [49, 101, 95.5, 'bad']) {
    await assert.rejects(
      handleAdmin(
        { method: 'PUT' },
        { writeHead() {}, end() {} },
        new URL('http://localhost/admin/api/settings'),
        { quotaDisablePercent: invalid },
        { store, accounts: manager, upstreams },
      ),
      { status: 400 },
    );
  }
});
