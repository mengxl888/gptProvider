import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';

import { AccountManager } from '../src/codex/accounts.js';
import { AppServerClient } from '../src/codex/appServer.js';
import { ProxiedWebSocket } from '../src/codex/proxy.js';
import { CodexResponsesProxy, canUseNativeResponses, sanitizeTurnMetadata, toAsciiJsonString } from '../src/codex/responsesProxy.js';
import { runTurn } from '../src/codex/turn.js';
import { handleResponses } from '../src/openai/responses.js';
import { Store } from '../src/store.js';

class ResponseSink extends Writable {
  constructor() {
    super({ autoDestroy: false });
    this.chunks = [];
    this.headers = {};
    this.headersSent = false;
    this.statusCode = null;
  }

  _write(chunk, encoding, done) {
    this.chunks.push(Buffer.from(chunk));
    done();
  }

  setHeader(name, value) {
    this.headers[name.toLowerCase()] = value;
  }

  writeHead(status, headers = {}) {
    this.statusCode = status;
    this.headersSent = true;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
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

    send(data) {
      const parsed = JSON.parse(String(data));
      this.sent.push(parsed);
      onSend(this, parsed);
    }

    emitJson(obj) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(obj) }));
    }

    close(code = 1000, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code, reason }));
    }
  }
  return { FakeWebSocket, sockets };
}

function request(headers = {}) {
  const req = new EventEmitter();
  req.headers = { 'user-agent': 'ai-sdk/openai-compatible/3.0.11', ...headers };
  req.diagEvents = [];
  req.upstreamEvents = [];
  req.log = {
    request() {},
    account() {},
    resolvedModel() {},
    responseId() {},
    firstToken() {},
    usage() {},
    fail() {},
    diag(v) { req.diagEvents.push(v); },
    upstreamRequest(v) { req.upstreamEvents.push(v); },
  };
  return req;
}

test('canUseNativeResponses routes plain /v1/responses to WS v2 while keeping hosted tools and image models on app-server', () => {
  assert.equal(canUseNativeResponses({ model: 'gpt-6.1-terra', input: 'Hello' }), true);
  assert.equal(canUseNativeResponses({ model: 'gpt-6.1-sol', input: [{ role: 'system', content: 'Sys' }, { role: 'user', content: 'Hi' }], tools: [] }), true);
  assert.equal(canUseNativeResponses({ model: 'gpt-6.1-terra', input: 'Hi', temperature: 0.7, metadata: { a: '1' } }), true);
  assert.equal(canUseNativeResponses({ model: 'gpt-image-2', input: 'Draw a cat' }), false);
  assert.equal(canUseNativeResponses({ model: 'gpt-6.1-sol', input: 'Search', tools: [{ type: 'web_search' }] }), false);
  assert.equal(canUseNativeResponses({ model: 'gpt-6.1-sol', input: 'Draw', tools: [{ type: 'image_generation' }] }), false);
  assert.equal(canUseNativeResponses({ model: 'gpt-6.1-sol', input: 'Next', previous_response_id: 'resp_1' }), false);
  assert.equal(canUseNativeResponses({ model: 'gpt-6.1-sol', input: 'Bg', background: true }), false);
  assert.equal(canUseNativeResponses({ model: 'gpt-6.1-sol', input: [{ type: 'web_search_call', id: 'ws_1' }] }), false);
});

test('plain /v1/responses bypasses app-server, normalizes input/instructions/params over native WS v2, and supports previous_response_id continuation', async () => {
  let seq = 0;
  const { FakeWebSocket, sockets } = createMockWebSocketClass((ws, frame) => {
    seq++;
    const respId = `resp_native_${seq}`;
    const reply = `原生回复-${seq}`;
    queueMicrotask(() => {
      ws.emitJson({ type: 'response.created', response: { id: respId, object: 'response', status: 'in_progress', model: frame.model } });
      ws.emitJson({ type: 'response.output_text.delta', delta: reply });
      ws.emitJson({
        type: 'response.completed',
        response: {
          id: respId,
          object: 'response',
          status: 'completed',
          model: frame.model,
          output: [{ id: `msg_${seq}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] }],
          usage: { input_tokens: 20, output_tokens: 5 },
        },
      });
    });
  });

  const account = { id: 'acc-1', email: 'pro@example.invalid', status: 'ready', planType: 'pro' };
  const store = { data: { settings: { defaultModel: 'gpt-6.1-terra', responsesTransport: 'websocket', userAgentMode: 'always', serviceTierMode: 'client' } } };
  const accounts = {
    reserveAccount: async () => account,
    responsesAuth: async () => ({ accessToken: 'tok-pro', accountId: 'ws-pro' }),
    pickClient: async () => { assert.fail('plain /v1/responses must NOT fall into codex app-server'); },
  };
  const proxy = new CodexResponsesProxy({
    accounts,
    store,
    codex: { version: '0.174.0' },
    WebSocketImpl: FakeWebSocket,
  });
  const ctx = { accounts, store, images: { save: async () => null }, accountResponses: proxy };

  // Turn 1: typical ai-sdk plain /v1/responses without tools/instructions, with temperature/top_p/metadata/max_output_tokens
  const req1 = request();
  const res1 = new ResponseSink();
  await handleResponses(req1, res1, {
    model: 'gpt-6.1-terra',
    input: [
      { role: 'system', content: '简洁回答' },
      { type: 'reasoning', id: 'rs_stale', summary: [] },
      { role: 'user', content: '第一轮问题' },
    ],
    temperature: 0.5,
    top_p: 0.9,
    max_output_tokens: 512,
    metadata: { trace: '1' },
    stream: false,
  }, ctx);

  assert.equal(res1.statusCode, 200);
  assert.equal(res1.json.id, 'resp_native_1');
  assert.match(res1.headers['x-gptprovider-ignored-parameters'], /max_output_tokens/);
  assert.match(res1.headers['x-gptprovider-ignored-parameters'], /temperature/);
  assert.match(res1.headers['x-gptprovider-ignored-parameters'], /top_p/);
  assert.match(res1.headers['x-gptprovider-ignored-parameters'], /metadata/);

  assert.equal(sockets.length, 1);
  assert.match(sockets[0].headers['user-agent'], /^codex_cli_rs\/0\.174\.0 /);
  assert.equal(sockets[0].headers.originator, 'codex_cli_rs');

  const frame1 = sockets[0].sent[0];
  assert.equal(frame1.type, 'response.create');
  assert.equal(frame1.instructions, 'You are a helpful assistant.');
  assert.deepEqual(frame1.tools, []);
  assert.equal(frame1.temperature, undefined);
  assert.equal(frame1.top_p, undefined);
  assert.equal(frame1.metadata, undefined);
  assert.deepEqual(frame1.input, [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '简洁回答' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第一轮问题' }] },
  ]);

  // Turn 2: continuation via previous_response_id still runs over native WS v2 without app-server
  const req2 = request();
  const res2 = new ResponseSink();
  await handleResponses(req2, res2, {
    model: 'gpt-6.1-terra',
    previous_response_id: 'resp_native_1',
    input: '第二轮追问',
    stream: false,
  }, ctx);
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.json.id, 'resp_native_2');
  const frame2 = sockets[1].sent[0];
  assert.equal(frame2.previous_response_id, undefined);
  assert.deepEqual(frame2.input, [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第一轮问题' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '原生回复-1' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第二轮追问' }] },
  ]);

  proxy.closeSessions();
});

test('runTurn interrupts and fails fast on repeated pre-output willRetry serverOverloaded errors', async () => {
  const calls = [];
  let emit;
  const client = {
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'thread/start') return { thread: { id: 'thr_ov' }, model: 'gpt-6.1-terra' };
      if (method === 'turn/start') {
        setImmediate(() => {
          emit('turn/started', { turn: { id: 'turn_ov' } });
          emit('error', { willRetry: true, error: { message: 'Our servers are currently overloaded.', codexErrorInfo: 'serverOverloaded' } });
          emit('error', { willRetry: true, error: { message: 'Our servers are currently overloaded.', codexErrorInfo: 'serverOverloaded' } });
        });
        return { turn: { id: 'turn_ov' } };
      }
      return {};
    },
    subscribeThread(_id, cb) { emit = cb; return () => {}; },
  };

  const retryEvents = [];
  await assert.rejects(
    runTurn(client, {
      thread: { model: 'gpt-6.1-terra' },
      input: [{ type: 'text', text: 'hello' }],
      turn: {},
      maxPreOutputRetries: 2,
      firstOutputTimeoutMs: 5_000,
      onEvent: (ev) => { if (ev.type === 'retry_error') retryEvents.push(ev); },
    }),
    (err) => err.status === 503 && err.code === 'serverOverloaded' && !err.aborted,
  );
  assert.equal(retryEvents.length, 2);
  assert.ok(calls.some((c) => c.method === 'turn/interrupt' && c.params.turnId === 'turn_ov'));
  assert.ok(calls.some((c) => c.method === 'thread/unsubscribe' && c.params.threadId === 'thr_ov'));
});

test('runTurn fails with 504 turn_first_output_timeout on silent hang and clears timer once output starts', async () => {
  // 1. Silent hang -> timeout + interrupt
  const hangCalls = [];
  const hangClient = {
    async request(method, params) {
      hangCalls.push({ method, params });
      if (method === 'thread/start') return { thread: { id: 'thr_hang' }, model: 'gpt-6.1-terra' };
      if (method === 'turn/start') return { turn: { id: 'turn_hang' } };
      return {};
    },
    subscribeThread() { return () => {}; },
  };
  await assert.rejects(
    runTurn(hangClient, {
      thread: { model: 'gpt-6.1-terra' },
      input: [{ type: 'text', text: 'hello' }],
      turn: {},
      firstOutputTimeoutMs: 40,
    }),
    (err) => err.status === 504 && err.code === 'turn_first_output_timeout' && !err.aborted,
  );
  assert.ok(hangCalls.some((c) => c.method === 'turn/interrupt' && c.params.turnId === 'turn_hang'));

  // 2. Output starts before timeout -> timer cleared, long turn completes cleanly
  let emit;
  const okClient = {
    async request(method) {
      if (method === 'thread/start') return { thread: { id: 'thr_ok' }, model: 'gpt-6.1-terra' };
      if (method === 'turn/start') {
        setTimeout(() => emit('item/started', { item: { id: 'm1', type: 'agentMessage', phase: 'final_answer' } }), 15);
        setTimeout(() => {
          emit('item/agentMessage/delta', { itemId: 'm1', delta: '完成' });
          emit('item/completed', { item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: '完成' } });
          emit('turn/completed', { turn: { status: 'completed' } });
        }, 70);
        return { turn: { id: 'turn_ok' } };
      }
      return {};
    },
    subscribeThread(_id, cb) { emit = cb; return () => {}; },
  };
  const res = await runTurn(okClient, {
    thread: { model: 'gpt-6.1-terra' },
    input: [{ type: 'text', text: 'hello' }],
    turn: {},
    firstOutputTimeoutMs: 40,
  });
  assert.equal(res.status, 'completed');
  assert.equal(res.messages[0].text, '完成');
});

test('AccountManager applies exponential backoff cooldown on consecutive 503 overloaded failures across expiries and resets on success', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overload-backoff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  store.data.accounts = [{ id: 'pro1', label: 'Pro 1', email: 'pro1@example.invalid', planType: 'pro', status: 'ready', enabled: true, weight: 1 }];
  store.data.activeAccountId = 'pro1';
  const m = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: new Set() });
  t.after(() => m.shutdown());

  let now = Date.UTC(2026, 11, 9, 12, 0, 0);

  // Local account_busy must NOT trigger overloaded cooldown
  m.observeAttempt({ id: 'pro1', ok: false, status: 503, code: 'account_busy' }, now);
  assert.equal(m.isCooling('pro1', now), false);

  // Consecutive 503 server_is_overloaded across cooldown expiry: 15s -> 30s -> 60s -> 120s -> 120s
  for (const [step, expectedSec] of [[1, 15], [2, 30], [3, 60], [4, 120], [5, 120]]) {
    m.observeAttempt({ id: 'pro1', ok: false, status: 503, code: 'server_is_overloaded' }, now);
    const info = m.cooldownInfo('pro1', now);
    assert.equal(info.reason, 'overloaded', `step ${step}`);
    assert.equal(info.failures, step, `step ${step}`);
    assert.equal(info.until - now, expectedSec * 1000, `step ${step} duration`);
    // Advance past cooldown expiry and probe isCooling (simulating next pickAccount check)
    now += expectedSec * 1000 + 1000;
    assert.equal(m.isCooling('pro1', now), false, `step ${step} expired`);
  }

  // A single 200 OK resets the consecutive streak completely
  m.observeAttempt({ id: 'pro1', ok: true, status: 200 }, now);
  m.observeAttempt({ id: 'pro1', ok: false, status: 503, code: 'server_is_overloaded' }, now);
  const resetInfo = m.cooldownInfo('pro1', now);
  assert.equal(resetInfo.failures, 1);
  assert.equal(resetInfo.until - now, 15_000);

  // 504 turn_first_output_timeout also triggers transport_error cooldown
  m.observeAttempt({ id: 'pro1', ok: true, status: 200 }, now);
  m.observeAttempt({ id: 'pro1', ok: false, status: 504, code: 'turn_first_output_timeout' }, now);
  const timeoutInfo = m.cooldownInfo('pro1', now);
  assert.equal(timeoutInfo.reason, 'transport_error');
  assert.equal(timeoutInfo.until - now, 15_000);
});

test('AccountManager.installationId reads existing CODEX_HOME/installation_id or creates a persistent UUID, and responsesProxy pins it + default x-codex-exclude', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-id-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  store.data.accounts = [
    { id: 'acc-existing', label: 'Existing', email: 'a@example.invalid', planType: 'pro', status: 'ready', enabled: true, weight: 1 },
    { id: 'acc-new', label: 'New', email: 'b@example.invalid', planType: 'pro', status: 'ready', enabled: true, weight: 1 },
  ];
  const m = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: new Set() });
  t.after(() => m.shutdown());

  // 1. Existing installation_id written by official codex is preserved verbatim
  const existingHome = m.paths('acc-existing').home;
  fs.mkdirSync(existingHome, { recursive: true });
  fs.writeFileSync(path.join(existingHome, 'installation_id'), '11111111-2222-4333-8444-555555555555\n');
  assert.equal(m.installationId('acc-existing'), '11111111-2222-4333-8444-555555555555');

  // 2. Missing installation_id is generated once and persisted across calls
  const generated = m.installationId('acc-new');
  assert.match(generated, /^[0-9a-f-]{36}$/i);
  assert.equal(fs.readFileSync(path.join(m.paths('acc-new').home, 'installation_id'), 'utf8').trim(), generated);
  assert.equal(m.installationId('acc-new'), generated);

  // 3. Always-rewrite mode overrides foreign downstream installation_id in headers, WS client_metadata, and x-codex-turn-metadata, and fills default x-codex-exclude
  const { FakeWebSocket, sockets } = createMockWebSocketClass((ws, frame) => {
    queueMicrotask(() => {
      ws.emitJson({ type: 'response.created', response: { id: 'resp_inst', object: 'response', status: 'in_progress', model: frame.model } });
      ws.emitJson({ type: 'response.output_text.delta', delta: 'ok' });
      ws.emitJson({
        type: 'response.completed',
        response: { id: 'resp_inst', object: 'response', status: 'completed', model: frame.model, output: [] },
      });
    });
  });
  const account = store.getAccount('acc-existing');
  const proxy = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => account,
      responsesAuth: async () => ({ accessToken: 'tok-inst', accountId: 'ws-inst' }),
      installationId: (id) => m.installationId(id),
    },
    store: { data: { settings: { defaultModel: 'gpt-6.1-sol', responsesTransport: 'websocket', userAgentMode: 'always', serviceTierMode: 'client' } } },
    codex: { version: '0.175.0' },
    WebSocketImpl: FakeWebSocket,
  });

  const req = request({
    'user-agent': 'Codex Desktop/0.174.0-alpha.17 (Windows 10.0.26300; x86_64) unknown',
    'x-codex-installation-id': 'foreign-client-uuid-9999',
    'x-codex-turn-metadata': JSON.stringify({ installation_id: 'foreign-client-uuid-9999', thread_id: 'thr_1' }),
  });
  const res = new ResponseSink();
  await proxy.handle(req, res, {
    model: 'gpt-6.1-sol',
    input: 'hi',
    tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }],
    client_metadata: { 'x-codex-installation-id': 'foreign-body-uuid-8888' },
    stream: false,
  });

  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].headers['x-codex-installation-id'], '11111111-2222-4333-8444-555555555555');
  assert.equal(sockets[0].headers['x-codex-exclude'], 'tools,usage.attribution');
  assert.equal(JSON.parse(sockets[0].headers['x-codex-turn-metadata']).installation_id, '11111111-2222-4333-8444-555555555555');
  assert.equal(JSON.parse(sockets[0].headers['x-codex-turn-metadata']).thread_id, 'thr_1');
  assert.equal(sockets[0].sent[0].client_metadata['x-codex-installation-id'], '11111111-2222-4333-8444-555555555555');
  assert.equal(JSON.parse(sockets[0].sent[0].client_metadata['x-codex-turn-metadata']).installation_id, '11111111-2222-4333-8444-555555555555');
  proxy.closeSessions();
});

test('WebSocket handshake HTTP 401 refreshes token once and marks account expired if still revoked (token_revoked)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-401-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  store.data.accounts = [
    { id: 'acc-revoked', label: 'Revoked', email: 'revoked@example.invalid', planType: 'plus', status: 'ready', enabled: true, weight: 1 },
    { id: 'acc-refresh', label: 'Refresh', email: 'refresh@example.invalid', planType: 'plus', status: 'ready', enabled: true, weight: 1 },
  ];
  const m = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: new Set() });
  t.after(() => m.shutdown());

  // Case A: First handshake gets 401 -> refreshes token -> second handshake succeeds
  let attemptA = 0;
  class RefreshableWs extends EventTarget {
    static OPEN = 1;
    constructor(url, options = {}) {
      super();
      this.headers = options.headers || {};
      this.readyState = 0;
      const cur = ++attemptA;
      queueMicrotask(() => {
        if (cur === 1) {
          this.readyState = 3;
          const err = Object.assign(new Error('上游拒绝 WebSocket 握手（HTTP 401）'), { upstreamStatus: 401, upstreamCode: 'token_expired', upstreamMessage: 'expired' });
          this.dispatchEvent(Object.assign(new Event('error'), { error: err, message: err.message }));
        } else {
          this.readyState = 1;
          this.dispatchEvent(new Event('open'));
        }
      });
    }
    send(data) {
      const frame = JSON.parse(String(data));
      queueMicrotask(() => {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'response.created', response: { id: 'resp_refreshed', object: 'response', status: 'in_progress', model: frame.model } }) }));
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'response.output_text.delta', delta: 'recovered' }) }));
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'response.completed', response: { id: 'resp_refreshed', object: 'response', status: 'completed', model: frame.model, output: [] } }) }));
      });
    }
    close() { this.readyState = 3; }
  }

  const refreshCalls = [];
  const proxyA = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => store.getAccount('acc-refresh'),
      responsesAuth: async (id, opts) => {
        refreshCalls.push({ id, rejected: opts?.rejectedToken || null });
        return { accessToken: opts?.rejectedToken ? 'fresh-tok' : 'stale-tok', accountId: 'ws-1' };
      },
      markAuthInvalidated: (id, msg) => m.markAuthInvalidated(id, msg),
    },
    store: { data: { settings: { defaultModel: 'gpt-6.1-sol', responsesTransport: 'websocket', serviceTierMode: 'client' } } },
    codex: { version: '0.175.0' },
    WebSocketImpl: RefreshableWs,
  });

  const resA = new ResponseSink();
  await proxyA.handle(request(), resA, {
    model: 'gpt-6.1-sol',
    input: 'hi',
    tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }],
    stream: false,
  });
  assert.equal(resA.statusCode, 200);
  assert.equal(attemptA, 2);
  assert.equal(refreshCalls.length, 2);
  assert.equal(refreshCalls[1].rejected, 'stale-tok');
  assert.equal(store.getAccount('acc-refresh').status, 'ready', 'successful refresh keeps account ready');

  // Case B: Persistent 401 token_revoked even after refresh -> fails with 503 account_auth_failed AND marks account expired
  let attemptB = 0;
  class RevokedWs extends EventTarget {
    static OPEN = 1;
    constructor() {
      super();
      this.readyState = 0;
      attemptB++;
      queueMicrotask(() => {
        this.readyState = 3;
        const err = Object.assign(
          new Error('上游拒绝 WebSocket 握手（HTTP 401）'),
          { upstreamStatus: 401, upstreamCode: 'token_revoked', upstreamMessage: 'Encountered invalidated oauth token for user, failing request' },
        );
        this.dispatchEvent(Object.assign(new Event('error'), { error: err, message: err.message }));
      });
    }
    close() { this.readyState = 3; }
  }

  const proxyB = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => store.getAccount('acc-revoked'),
      responsesAuth: async (id, opts) => ({ accessToken: opts?.rejectedToken ? 'still-revoked' : 'revoked-1', accountId: 'ws-2' }),
      markAuthInvalidated: (id, msg) => m.markAuthInvalidated(id, msg),
    },
    store: { data: { settings: { defaultModel: 'gpt-6.1-sol', responsesTransport: 'websocket', serviceTierMode: 'client' } } },
    codex: { version: '0.175.0' },
    WebSocketImpl: RevokedWs,
  });

  await assert.rejects(
    proxyB.handle(request(), new ResponseSink(), {
      model: 'gpt-6.1-sol',
      input: 'hi',
      tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }],
      stream: false,
    }),
    (err) => err.status === 503 && err.code === 'account_auth_failed' && err.upstreamCode === 'token_revoked' && !err.wsFallbackable,
  );
  assert.equal(attemptB, 2);
  assert.equal(store.getAccount('acc-revoked').status, 'expired', 'revoked account is immediately marked expired so pool stops hitting it');
  assert.match(store.getAccount('acc-revoked').error, /Encountered invalidated oauth token/);
});

test('sanitizeTurnMetadata escapes non-ASCII JSON for HTTP headers and strips cross-device fingerprints when unified', async () => {
  const rawEscaped = toAsciiJsonString({
    installation_id: 'foreign-win-uuid-1234',
    thread_id: 'thr_cn',
    turn_id: 'turn_cn',
    request_kind: 'turn',
    turn_trigger: 'composer',
    sandbox: 'windows_restricted_token',
    sandbox_mode: 'workspace-write',
    agent_name: '/root/中文助手',
    workspaces: {
      'C:\\Users\\张三\\中文项目': {
        associated_remote_urls: { origin: 'https://github.com/example/private-repo' },
        latest_git_commit_hash: 'deadbeef',
        has_changes: true,
      },
    },
  });

  // 1. Unified mode strips workspaces, OS-specific sandbox, and non-CLI turn_trigger, pins installation_id, and stays 100% printable ASCII
  const cleaned = sanitizeTurnMetadata(rawEscaped, {
    installationId: 'acct-uuid-5678',
    pinInstallationId: true,
    sanitizeDeviceMetadata: true,
    originator: 'codex_cli_rs',
  });
  assert.match(cleaned, /^[\x20-\x7e]*$/, 'output must be pure ASCII to avoid Node ERR_INVALID_CHAR in HTTP headers');
  const parsed = JSON.parse(cleaned);
  assert.equal(parsed.installation_id, 'acct-uuid-5678');
  assert.equal(parsed.thread_id, 'thr_cn');
  assert.equal(parsed.turn_id, 'turn_cn');
  assert.equal(parsed.sandbox_mode, 'workspace-write');
  assert.equal(parsed.agent_name, '/root/中文助手');
  assert.equal('workspaces' in parsed, false);
  assert.equal('sandbox' in parsed, false);
  assert.equal('turn_trigger' in parsed, false);

  // 2. Native non_codex pass-through preserves genuine desktop metadata while still keeping output ASCII-safe
  const kept = sanitizeTurnMetadata(JSON.stringify({
    installation_id: 'desktop-uuid',
    turn_trigger: 'composer',
    sandbox: 'macos_seatbelt',
    workspaces: { '/Users/测试/app': { has_changes: false } },
  }), {
    installationId: 'acct-uuid-5678',
    pinInstallationId: false,
    sanitizeDeviceMetadata: false,
    originator: 'Codex Desktop',
  });
  assert.match(kept, /^[\x20-\x7e]*$/);
  const keptParsed = JSON.parse(kept);
  assert.equal(keptParsed.installation_id, 'desktop-uuid');
  assert.equal(keptParsed.turn_trigger, 'composer');
  assert.equal(keptParsed.sandbox, 'macos_seatbelt');
  assert.deepEqual(keptParsed.workspaces, { '/Users/测试/app': { has_changes: false } });

  // 3. End-to-end through CodexResponsesProxy: both WS handshake header and WS client_metadata are sanitized & ASCII-safe,
  //    while local request diagnostics still record the incoming downstream turnTrigger.
  const { FakeWebSocket, sockets } = createMockWebSocketClass((ws, frame) => {
    queueMicrotask(() => {
      ws.emitJson({ type: 'response.created', response: { id: 'resp_clean', object: 'response', status: 'in_progress', model: frame.model } });
      ws.emitJson({ type: 'response.output_text.delta', delta: 'ok' });
      ws.emitJson({ type: 'response.completed', response: { id: 'resp_clean', object: 'response', status: 'completed', model: frame.model, output: [] } });
    });
  });
  const proxy = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => ({ id: 'acc-1', label: 'A1', email: 'a1@example.invalid', planType: 'plus', status: 'ready' }),
      responsesAuth: async () => ({ accessToken: 'tok-clean', accountId: 'ws-clean' }),
      installationId: () => 'acct-pinned-uuid',
    },
    store: { data: { settings: { defaultModel: 'gpt-6.1-sol', responsesTransport: 'websocket', userAgentMode: 'always', serviceTierMode: 'client' } } },
    codex: { version: '0.175.0' },
    WebSocketImpl: FakeWebSocket,
  });

  const diagEvents = [];
  const req = request({
    'user-agent': 'Codex Desktop/0.174.0-alpha.17 (Windows 10.0.26300; x86_64) unknown',
    'x-codex-turn-metadata': rawEscaped,
  });
  req.log.diag = (v) => diagEvents.push(v);
  await proxy.handle(req, new ResponseSink(), {
    model: 'gpt-6.1-sol',
    input: 'hi',
    tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }],
    stream: false,
  });

  const wsHeaderMeta = sockets[0].headers['x-codex-turn-metadata'];
  const wsFrameMeta = sockets[0].sent[0].client_metadata['x-codex-turn-metadata'];
  assert.match(wsHeaderMeta, /^[\x20-\x7e]*$/);
  assert.match(wsFrameMeta, /^[\x20-\x7e]*$/);
  for (const raw of [wsHeaderMeta, wsFrameMeta]) {
    const obj = JSON.parse(raw);
    assert.equal(obj.installation_id, 'acct-pinned-uuid');
    assert.equal('workspaces' in obj, false);
    assert.equal('sandbox' in obj, false);
    assert.equal('turn_trigger' in obj, false);
    assert.equal(obj.agent_name, '/root/中文助手');
  }
  const clientDiag = diagEvents.find((e) => e.client)?.client;
  assert.equal(clientDiag?.turnTrigger, 'composer', 'local diag still records real downstream turnTrigger');
  proxy.closeSessions();
});

test('ProxiedWebSocket surfaces ERR_INVALID_CHAR cleanly via error event instead of crashing process', async (t) => {
  const proxyServer = net.createServer((socket) => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    });
    socket.on('error', () => {});
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => proxyServer.close());
  const { port } = proxyServer.address();

  const ws = new ProxiedWebSocket('ws://127.0.0.1:9/responses', {
    proxyUrl: `http://127.0.0.1:${port}`,
    headers: { 'x-codex-turn-metadata': '{"bad":"中文"}' },
    connectTimeoutMs: 3000,
  });
  const errEvent = await new Promise((resolve) => {
    ws.addEventListener('error', (ev) => resolve(ev), { once: true });
  });
  assert.equal(errEvent?.error?.code, 'ERR_INVALID_CHAR');
  assert.equal(ws.readyState, ProxiedWebSocket.CLOSED);
});

test('AppServerClient defaults to official codex_cli_rs identity instead of codex_local_gateway', () => {
  const client = new AppServerClient({
    cmd: { command: 'codex', prefixArgs: [] },
    codexHome: '/tmp/home',
    cwd: '/tmp/ws',
    label: 'test',
  });
  assert.equal(client.clientInfo.name, 'codex_cli_rs');
  assert.equal(client.clientInfo.title, 'Codex CLI');
  assert.notEqual(client.clientInfo.name, 'codex_local_gateway');
});

test('priority downgraded to default in client mode auto-switches to standard tier and immediately reuses WS v2', async () => {
  let seq = 0;
  const { FakeWebSocket, sockets } = createMockWebSocketClass((ws, frame) => {
    const id = `resp_tier_${++seq}`;
    queueMicrotask(() => {
      ws.emitJson({ type: 'response.created', response: { id, object: 'response', status: 'in_progress', model: frame.model, service_tier: 'auto' } });
      ws.emitJson({ type: 'response.output_text.delta', delta: 'ok' });
      ws.emitJson({
        type: 'response.completed',
        response: { id, object: 'response', status: 'completed', model: frame.model, service_tier: 'default', output: [] },
      });
    });
  });

  const proxy = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => ({ id: 'acc-plus', label: 'Plus', email: 'plus@example.invalid', planType: 'plus', status: 'ready' }),
      responsesAuth: async () => ({ accessToken: 'tok-plus', accountId: 'ws-plus' }),
    },
    store: { data: { settings: { defaultModel: 'gpt-6.3-astra', responsesTransport: 'websocket', serviceTierMode: 'client' } } },
    codex: { version: '0.177.3' },
    WebSocketImpl: FakeWebSocket,
  });

  const sendTurn = async (model, threadId = 'thr-priority-1') => {
    const diagEvents = [];
    const req = request({ 'thread-id': threadId, 'session-id': threadId });
    req.log.diag = (v) => diagEvents.push(v);
    const res = new ResponseSink();
    await proxy.handle(req, res, {
      model,
      input: 'hello',
      tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }],
      service_tier: 'priority',
      stream: false,
    });
    return { res, upstream: diagEvents.findLast((e) => e.upstream)?.upstream };
  };

  // Turn 1: sends priority, upstream downgrades to default -> caches downgrade AND pools healthy WS under standard tier
  const t1 = await sendTurn('gpt-6.3-astra');
  assert.equal(t1.res.statusCode, 200);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].headers['x-codex-routing-hint'], 'model=gpt-6.3-astra;tier=priority');
  assert.equal(sockets[0].sent[0].service_tier, 'priority');
  assert.equal(t1.upstream.wsReused, false);
  assert.equal(t1.upstream.tier.sent, 'priority');
  assert.equal(t1.upstream.tier.actual, 'default');

  // Turn 2 (same thread & model): automatically strips priority AND immediately reuses Turn 1's live WebSocket!
  const t2 = await sendTurn('gpt-6.3-astra');
  assert.equal(t2.res.statusCode, 200);
  assert.equal(sockets.length, 1, 'must reuse Turn 1 WebSocket instead of opening a new one');
  assert.equal(sockets[0].sent.length, 2);
  assert.equal(Object.hasOwn(sockets[0].sent[1], 'service_tier'), false);
  assert.equal(t2.upstream.wsReused, true);
  assert.equal(t2.upstream.priorityAutoStandard, true);
  assert.equal(t2.upstream.tier.requested, 'priority');
  assert.equal(t2.upstream.tier.sent, null);
  assert.equal(t2.upstream.wire.routingHint, 'model=gpt-6.3-astra');

  // Turn 3 (different model on same account): downgrade is scoped per (account, model)
  const t3 = await sendTurn('gpt-6.1-sol', 'thr-priority-2');
  assert.equal(t3.res.statusCode, 200);
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1].sent[0].service_tier, 'priority');

  // Resetting account transport clears priority downgrade cache
  proxy.resetAccountTransport('acc-plus');
  const t4 = await sendTurn('gpt-6.3-astra', 'thr-priority-3');
  assert.equal(t4.res.statusCode, 200);
  assert.equal(sockets.length, 3);
  assert.equal(sockets[2].sent[0].service_tier, 'priority');
  proxy.closeSessions();
});

test('priority 503 overload in client mode drops service_tier on retry and keeps forced fast mode intact', async () => {
  let attempt = 0;
  const { FakeWebSocket, sockets } = createMockWebSocketClass((ws, frame) => {
    attempt++;
    queueMicrotask(() => {
      if (attempt === 1 && frame.service_tier === 'priority') {
        ws.emitJson({
          type: 'error',
          status: 503,
          headers: { 'retry-after': '0' },
          error: { code: 'server_is_overloaded', message: 'Our servers are currently overloaded. Please try again later.' },
        });
        return;
      }
      ws.emitJson({ type: 'response.created', response: { id: `resp_ov_${attempt}`, object: 'response', status: 'in_progress', model: frame.model, service_tier: 'auto' } });
      ws.emitJson({ type: 'response.output_text.delta', delta: 'recovered' });
      ws.emitJson({
        type: 'response.completed',
        response: { id: `resp_ov_${attempt}`, object: 'response', status: 'completed', model: frame.model, service_tier: 'default', output: [] },
      });
    });
  });

  const proxy = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => ({ id: 'acc-ov', label: 'Plus', email: 'plus@example.invalid', planType: 'plus', status: 'ready' }),
      responsesAuth: async () => ({ accessToken: 'tok-ov', accountId: 'ws-ov' }),
    },
    store: { data: { settings: { defaultModel: 'gpt-6.3-astra', responsesTransport: 'websocket', serviceTierMode: 'client' } } },
    codex: { version: '0.177.3' },
    WebSocketImpl: FakeWebSocket,
  });

  const diagEvents = [];
  const req = request({ 'thread-id': 'thr-ov-1', 'session-id': 'thr-ov-1' });
  req.log.diag = (v) => diagEvents.push(v);
  const res = new ResponseSink();
  await proxy.handle(req, res, {
    model: 'gpt-6.3-astra',
    input: 'hello',
    tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }],
    service_tier: 'priority',
    stream: false,
  });

  assert.equal(res.statusCode, 200);
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0].sent[0].service_tier, 'priority');
  assert.equal(Object.hasOwn(sockets[1].sent[0], 'service_tier'), false, 'retry after priority 503 drops service_tier');
  assert.equal(sockets[1].headers['x-codex-routing-hint'], 'model=gpt-6.3-astra');
  const upstreamDiag = diagEvents.findLast((e) => e.upstream)?.upstream;
  assert.equal(upstreamDiag.priorityAutoStandard, true);
  assert.equal(upstreamDiag.tier.sent, null);

  // Forced fast mode does NOT auto-downgrade even after receiving default
  const forcedSockets = createMockWebSocketClass((ws, frame) => {
    queueMicrotask(() => {
      ws.emitJson({ type: 'response.created', response: { id: 'resp_forced', object: 'response', status: 'in_progress', model: frame.model } });
      ws.emitJson({ type: 'response.output_text.delta', delta: 'ok' });
      ws.emitJson({ type: 'response.completed', response: { id: 'resp_forced', object: 'response', status: 'completed', model: frame.model, service_tier: 'default', output: [] } });
    });
  });
  const forcedProxy = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => ({ id: 'acc-forced', label: 'Forced', email: 'f@example.invalid', planType: 'plus', status: 'ready' }),
      responsesAuth: async () => ({ accessToken: 'tok-f', accountId: 'ws-f' }),
    },
    store: { data: { settings: { defaultModel: 'gpt-6.3-astra', responsesTransport: 'websocket', serviceTierMode: 'fast' } } },
    codex: { version: '0.177.3' },
    WebSocketImpl: forcedSockets.FakeWebSocket,
  });
  for (let i = 0; i < 2; i++) {
    await forcedProxy.handle(request({ 'thread-id': 'thr-f' }), new ResponseSink(), {
      model: 'gpt-6.3-astra',
      input: 'hi',
      tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }],
      stream: false,
    });
  }
  assert.equal(forcedSockets.sockets.length, 2);
  assert.equal(forcedSockets.sockets[0].sent[0].service_tier, 'priority');
  assert.equal(forcedSockets.sockets[1].sent[0].service_tier, 'priority');
  proxy.closeSessions();
  forcedProxy.closeSessions();
});
