import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import test from 'node:test';

import {
  AccountManager,
  MAX_UPSTREAM_RETRY_AFTER_MS,
  SHARED_PROXY_COOLDOWN_MS,
  parseRetryAfterMs,
} from '../src/codex/accounts.js';
import { AppServerClient } from '../src/codex/appServer.js';
import { ItemReferenceCache } from '../src/codex/itemReferenceCache.js';
import { ProxiedWebSocket } from '../src/codex/proxy.js';
import {
  CodexResponsesProxy,
  PRIORITY_DOWNGRADE_TTL_MS,
  WS_IDLE_PING_MS,
  WS_IDLE_TTL_MS,
  WsSessionEntry,
  WsSessionPool,
  canUseNativeResponses,
  sanitizeTurnMetadata,
  toAsciiJsonString,
} from '../src/codex/responsesProxy.js';
import { runTurn } from '../src/codex/turn.js';
import { fallbackBody, retryable, runWithFailover } from '../src/failover.js';
import { handleResponses } from '../src/openai/responses.js';
import { PoolRouter } from '../src/poolRouter.js';
import { RequestLog } from '../src/requestLog.js';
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
  assert.equal(sockets.length, 1, 'stateless /v1/responses reuses warm account-level WebSocket');
  const frame2 = sockets[0].sent[1];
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

test('WS v2 pool uses 15-min idle TTL, sends periodic RFC 6455 Ping keepalives, and ProxiedWebSocket.ping writes opcode 0x09', async (t) => {
  assert.equal(WS_IDLE_TTL_MS, 15 * 60_000);
  assert.equal(WS_IDLE_PING_MS, 45_000);

  // 1. WsSessionPool sends periodic pings while idle and clears pingTimer immediately on checkout/close
  let pingCalls = 0;
  const fakeWs = Object.assign(new EventTarget(), {
    readyState: 1,
    ping() { pingCalls++; return true; },
    close() { this.readyState = 3; },
  });
  const pool = new WsSessionPool({ idleTtlMs: 5000, pingIntervalMs: 15 });
  t.after(() => pool.closeAll());
  const entry = new WsSessionEntry(fakeWs, 'tok-1');
  pool.checkin('k1', entry);
  await new Promise((r) => setTimeout(r, 55));
  assert.ok(pingCalls >= 2, `expected at least 2 idle pings, got ${pingCalls}`);
  const checkedOut = pool.checkout('k1', 'tok-1');
  assert.equal(checkedOut, entry);
  assert.equal(entry.pingTimer, null);
  assert.equal(entry.idleTimer, null);
  const pingsAfterCheckout = pingCalls;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(pingCalls, pingsAfterCheckout, 'ping timer stops after checkout');

  // If ping() returns false, entry is evicted and closed automatically
  const deadWs = Object.assign(new EventTarget(), {
    readyState: 1,
    closed: false,
    ping() { return false; },
    close() { this.closed = true; this.readyState = 3; },
  });
  pool.checkin('k-dead', new WsSessionEntry(deadWs, 'tok-1'));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(deadWs.closed, true);
  assert.equal(pool.checkout('k-dead', 'tok-1'), null);

  // 2. Real ProxiedWebSocket.ping() over an HTTP CONNECT tunnel writes masked RFC 6455 Ping (0x09) and ignores server Pong (0x0a)
  const receivedOpcodes = [];
  const wsServer = http.createServer();
  const serverSockets = new Set();
  wsServer.on('upgrade', (req, socket) => {
    serverSockets.add(socket);
    socket.on('close', () => serverSockets.delete(socket));
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', (chunk) => {
      if (chunk.length < 2) return;
      const opcode = chunk[0] & 0x0f;
      receivedOpcodes.push(opcode);
      if (opcode === 0x09) {
        // Reply with unmasked server Pong frame (opcode 0x0a, empty payload)
        socket.write(Buffer.from([0x8a, 0x00]));
      }
    });
  });
  await new Promise((resolve) => wsServer.listen(0, '127.0.0.1', resolve));
  const wsPort = wsServer.address().port;

  const proxyServer = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
  proxyServer.on('connection', (s) => {
    serverSockets.add(s);
    s.on('close', () => serverSockets.delete(s));
  });
  proxyServer.on('connect', (req, clientSock, head) => {
    serverSockets.add(clientSock);
    clientSock.on('close', () => serverSockets.delete(clientSock));
    clientSock.on('error', () => {});
    const [host, portStr] = req.url.split(':');
    const up = net.connect({ host, port: Number(portStr) }, () => {
      serverSockets.add(up);
      up.on('close', () => serverSockets.delete(up));
      up.on('error', () => {});
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) up.write(head);
      up.pipe(clientSock);
      clientSock.pipe(up);
    });
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxyServer.address().port;
  t.after(async () => {
    for (const s of serverSockets) s.destroy();
    await new Promise((r) => proxyServer.close(r));
    await new Promise((r) => wsServer.close(r));
  });

  const ws = new ProxiedWebSocket(`ws://127.0.0.1:${wsPort}/backend-api/codex/responses`, {
    proxyUrl: `http://127.0.0.1:${proxyPort}`,
    headers: {},
    connectTimeoutMs: 5000,
  });
  let unexpectedErrors = 0;
  let unexpectedMessages = 0;
  ws.addEventListener('error', () => { unexpectedErrors++; });
  ws.addEventListener('message', () => { unexpectedMessages++; });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', (e) => reject(e.error || new Error('open failed')), { once: true });
  });
  assert.equal(ws.ping('hb'), true);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(receivedOpcodes.includes(0x09), 'server received RFC 6455 Ping frame');
  assert.equal(unexpectedErrors, 0);
  assert.equal(unexpectedMessages, 0);
  ws.close();
  assert.equal(ws.ping('after-close'), false);
});

test('AccountManager honors retry-after up to 600s, isolates per-model overload cooldown, and activates Cooling Shield', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-cooldown-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  store.data.accounts = [
    { id: 'pro1', label: 'Pro 1', email: 'pro1@example.invalid', planType: 'pro', status: 'ready', enabled: true, weight: 1 },
    { id: 'pro2', label: 'Pro 2', email: 'pro2@example.invalid', planType: 'pro', status: 'ready', enabled: true, weight: 1 },
  ];
  store.data.activeAccountId = 'pro1';
  store.data.settings.accountStrategy = 'api_key';
  const m = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: new Set() });
  t.after(() => m.shutdown());

  let now = Math.floor(Date.now() / 1000) * 1000;

  // parseRetryAfterMs supports numeric seconds, HTTP-date, and 600s cap
  assert.equal(parseRetryAfterMs('340', now), 340_000);
  assert.equal(parseRetryAfterMs('900', now), MAX_UPSTREAM_RETRY_AFTER_MS);
  assert.equal(parseRetryAfterMs(new Date(now + 240_000).toUTCString(), now), 240_000);
  assert.equal(parseRetryAfterMs('0', now), null);

  // 1. pro1 hits 503 server_is_overloaded on gpt-6.3-astra with Retry-After: 340s
  m.observeAttempt({ id: 'pro1', ok: false, status: 503, code: 'server_is_overloaded', retryAfter: '340', model: 'gpt-6.3-astra' }, now);
  const astraInfo = m.cooldownInfo('pro1', now, 'gpt-6.3-astra');
  assert.equal(astraInfo.reason, 'overloaded');
  assert.equal(astraInfo.model, 'gpt-6.3-astra');
  assert.equal(astraInfo.until - now, 340_000);
  assert.equal(astraInfo.shield, true);

  // Per-model isolation: gpt-6.2-sol on pro1 is NOT cooled or shielded!
  assert.equal(m.isCooling('pro1', now, 'gpt-6.3-astra'), true);
  assert.equal(m.isCooling('pro1', now, 'gpt-6.2-sol'), false);
  assert.equal(m.isCoolingShielded('pro1', now, 'gpt-6.3-astra'), true);
  assert.equal(m.isCoolingShielded('pro1', now, 'gpt-6.2-sol'), false);
  // Admin list() without model surfaces cooldownModel & cooldownShield
  const listed = m.list().find((a) => a.id === 'pro1');
  assert.equal(listed.cooldownReason, 'overloaded');
  assert.equal(listed.cooldownModel, 'gpt-6.3-astra');
  assert.equal(listed.cooldownShield, true);

  // With pro2 still healthy, gpt-6.3-astra routes to pro2 cleanly
  assert.equal(m.pickAccount({ model: 'gpt-6.3-astra', now }).id, 'pro2');

  // 2. pro2 hits 503 with Retry-After: 120s on gpt-6.3-astra -> ALL accounts shielded for gpt-6.3-astra!
  m.observeAttempt({ id: 'pro2', ok: false, status: 503, code: 'server_is_overloaded', retryAfter: '120', model: 'gpt-6.3-astra' }, now);
  assert.throws(
    () => m.pickAccount({ model: 'gpt-6.3-astra', now }),
    (err) => err.status === 503 && err.code === 'server_is_overloaded' && err.coolingShield === true && err.retryAfter === 120,
  );

  // Meanwhile gpt-6.2-sol STILL works on both accounts!
  assert.ok(['pro1', 'pro2'].includes(m.pickAccount({ model: 'gpt-6.2-sol', now }).id));

  // Success on gpt-6.2-sol must NOT clear gpt-6.3-astra's active shield
  m.observeAttempt({ id: 'pro1', ok: true, status: 200, model: 'gpt-6.2-sol' }, now);
  assert.equal(m.isCoolingShielded('pro1', now, 'gpt-6.3-astra'), true);

  // 3. Advance 121s: pro2's shield expires -> gpt-6.3-astra immediately resumes on pro2
  now += 121_000;
  assert.equal(m.pickAccount({ model: 'gpt-6.3-astra', now }).id, 'pro2');
  m.observeAttempt({ id: 'pro2', ok: true, status: 200, model: 'gpt-6.3-astra' }, now);
  assert.equal(m.isCooling('pro2', now, 'gpt-6.3-astra'), false);

  // 4. Two consecutive 503s WITHOUT retry-after activate Cooling Shield on hit #2 (30s)
  store.data.accounts = [store.data.accounts[0]];
  m.clearCooldown('pro1');
  m.observeAttempt({ id: 'pro1', ok: false, status: 503, code: 'server_is_overloaded', model: 'gpt-6.3-astra' }, now);
  assert.equal(m.isCoolingShielded('pro1', now, 'gpt-6.3-astra'), false, 'single 503 without retry-after allows probe');
  assert.equal(m.pickAccount({ model: 'gpt-6.3-astra', now }).id, 'pro1');
  m.observeAttempt({ id: 'pro1', ok: false, status: 503, code: 'server_is_overloaded', model: 'gpt-6.3-astra' }, now + 5_000);
  assert.equal(m.isCoolingShielded('pro1', now + 5_000, 'gpt-6.3-astra'), true, '2nd consecutive 503 activates Cooling Shield');
  assert.throws(
    () => m.pickAccount({ model: 'gpt-6.3-astra', now: now + 10_000 }),
    (err) => err.status === 503 && err.coolingShield === true && err.retryAfter === 25,
  );
  // After 30s expires, probing resumes cleanly
  assert.equal(m.pickAccount({ model: 'gpt-6.3-astra', now: now + 36_000 }).id, 'pro1');
});

test('Cooling Shield triggers immediate backup-model / API-upstream fallback in runWithFailover and PoolRouter with zero OpenAI hits', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-failover-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const store = new Store(dir);
  store.data.accounts = [
    { id: 'pro1', label: 'Pro 1', email: 'pro1@example.invalid', planType: 'pro', status: 'ready', enabled: true, weight: 1 },
  ];
  store.data.activeAccountId = 'pro1';
  store.data.settings.modelFallback = true;
  store.data.settings.fallbackModels = ['gpt-6.2-sol'];
  store.data.settings.upstreamFallback = true;
  store.data.settings.accountRetry = true;

  const manager = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: new Set() });
  t.after(() => manager.shutdown());
  const now = Date.now();
  manager.observeAttempt({ id: 'pro1', ok: false, status: 503, code: 'server_is_overloaded', retryAfter: '300', model: 'gpt-6.3-astra' }, now);

  // 1. runWithFailover: shielded gpt-6.3-astra automatically falls back to unshielded backup model gpt-6.2-sol without touching OpenAI for gpt-6.3-astra
  const attempted = [];
  const res1 = { headersSent: false, destroyed: false, getHeaderNames: () => [], removeHeader() {} };
  const req1 = { log: new RequestLog(db).begin({ endpoint: 'responses', source: 'api' }) };
  const out1 = await runWithFailover({
    req: req1,
    res: res1,
    accounts: manager,
    settings: store.data.settings,
    upstreams: [{ id: 'u1', enabled: true }],
    backupModels: () => ['gpt-6.2-sol'],
    retryOverloadInPlace: true,
    handle: async (overrideModel) => {
      const targetModel = overrideModel || 'gpt-6.3-astra';
      const acc = manager.pickAccount({ model: targetModel, retry: req1.accountRetry });
      attempted.push(`${acc.id}:${targetModel}`);
      return `ok:${targetModel}`;
    },
    upstream: async () => 'ok:upstream',
  });
  assert.equal(out1, 'ok:gpt-6.2-sol');
  assert.deepEqual(attempted, ['pro1:gpt-6.2-sol'], 'gpt-6.3-astra never sent upstream while shielded');

  // 2. When no backup model is configured, runWithFailover immediately routes to API upstream with zero OpenAI hits
  let upstreamCalled = 0;
  const attempted2 = [];
  const res2 = { headersSent: false, destroyed: false, getHeaderNames: () => [], removeHeader() {} };
  const req2 = { log: new RequestLog(db).begin({ endpoint: 'responses', source: 'api' }) };
  const out2 = await runWithFailover({
    req: req2,
    res: res2,
    accounts: manager,
    settings: { ...store.data.settings, modelFallback: false },
    upstreams: [{ id: 'u1', enabled: true }],
    backupModels: () => [],
    retryOverloadInPlace: true,
    handle: async () => {
      const acc = manager.pickAccount({ model: 'gpt-6.3-astra', retry: req2.accountRetry });
      attempted2.push(acc.id);
      return 'ok:account';
    },
    upstream: async (err) => {
      upstreamCalled++;
      assert.equal(err.coolingShield, true);
      assert.ok(err.retryAfter >= 290);
      return 'ok:upstream';
    },
  });
  assert.equal(out2, 'ok:upstream');
  assert.deepEqual(attempted2, []);
  assert.equal(upstreamCalled, 1);

  // 3. PoolRouter: skips shielded account when no upstream exists and throws 503 coolingShield with 0 handleAccount calls
  store.data.settings.routingMode = 'accounts_first';
  store.data.settings.modelFallback = false;
  const poolRouter = new PoolRouter({
    store,
    accounts: manager,
    upstreams: { routingCandidates: () => [] },
    now: () => now,
  });
  let accountCalls = 0;
  const res3 = { headersSent: false, destroyed: false, getHeaderNames: () => [], removeHeader() {} };
  const req3 = { headers: {}, log: new RequestLog(db).begin({ endpoint: 'responses', source: 'api' }) };
  await assert.rejects(
    poolRouter.run({
      req: req3,
      res: res3,
      body: { model: 'gpt-6.3-astra', input: 'hi' },
      endpoint: 'responses',
      handleAccount: async () => { accountCalls++; return 'should-not-run'; },
      handleUpstream: async () => 'none',
    }),
    (err) => err.status === 503 && err.code === 'server_is_overloaded' && err.coolingShield === true && err.retryAfter === 300,
  );
  assert.equal(accountCalls, 0);
});

test('CodexResponsesProxy records diag.retryAfter on WS error frames, HTTP 503 responses, and WS handshake rejections', async () => {
  // 1. WebSocket JSON error frame with headers['retry-after']
  const { FakeWebSocket } = createMockWebSocketClass((ws) => {
    queueMicrotask(() => {
      ws.emitJson({
        type: 'error',
        status: 503,
        headers: { 'retry-after': '342', 'x-request-id': 'req_ws_ov' },
        error: { code: 'server_is_overloaded', message: 'Our servers are currently overloaded.' },
      });
    });
  });
  const wsProxy = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => ({ id: 'acc-1', label: 'P1', email: 'p1@example.invalid', planType: 'pro', status: 'ready' }),
      responsesAuth: async () => ({ accessToken: 'tok-1', accountId: 'ws-1' }),
    },
    store: { data: { settings: { defaultModel: 'gpt-6.3-astra', responsesTransport: 'websocket', serviceTierMode: 'client' } } },
    codex: { version: '0.177.3' },
    WebSocketImpl: FakeWebSocket,
  });
  const reqWs = request({ 'thread-id': 'thr-ra-ws' });
  await assert.rejects(
    wsProxy.handle(reqWs, new ResponseSink(), { model: 'gpt-6.3-astra', input: 'hi', tools: [{ type: 'function', name: 'p', parameters: {} }], stream: false }),
    (err) => err.status === 503 && err.code === 'server_is_overloaded' && err.retryAfter === '342',
  );
  const wsUpstreamDiag = reqWs.diagEvents.findLast((e) => e.upstream)?.upstream;
  assert.equal(wsUpstreamDiag.retryAfter, '342');
  wsProxy.closeSessions();

  // 2. HTTP 503 response with Retry-After header records diag.retryAfter and err.retryAfter even when accountRetry is off
  const httpProxy = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => ({ id: 'acc-2', label: 'P2', email: 'p2@example.invalid', planType: 'pro', status: 'ready' }),
      responsesAuth: async () => ({ accessToken: 'tok-2', accountId: 'ws-2' }),
    },
    store: { data: { settings: { defaultModel: 'gpt-6.3-astra', responsesTransport: 'http', serviceTierMode: 'client' } } },
    codex: { version: '0.177.3' },
    fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'server_is_overloaded', message: 'Overloaded' } }), {
      status: 503,
      headers: { 'content-type': 'application/json', 'retry-after': '365', 'x-request-id': 'req_http_ov' },
    }),
  });
  const reqHttp = request({ 'thread-id': 'thr-ra-http' });
  await assert.rejects(
    httpProxy.handle(reqHttp, new ResponseSink(), { model: 'gpt-6.3-astra', input: 'hi', tools: [{ type: 'function', name: 'p', parameters: {} }], stream: false }),
    (err) => err.status === 503 && err.code === 'server_is_overloaded' && err.retryAfter === '365',
  );
  const httpUpstreamDiag = reqHttp.diagEvents.findLast((e) => e.upstream)?.upstream;
  assert.equal(httpUpstreamDiag.retryAfter, '365');

  // 3. WebSocket HTTP 503 handshake rejection preserves status, code, retryAfter, and diag.retryAfter
  class Handshake503Ws extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => {
        const rawErr = Object.assign(new Error('上游拒绝 WebSocket 握手（HTTP 503）'), {
          upstreamStatus: 503,
          upstreamCode: 'server_is_overloaded',
          handshakeHeaders: { 'retry-after': '315' },
        });
        this.dispatchEvent(Object.assign(new Event('error'), { error: rawErr, message: rawErr.message }));
      });
    }
    close() {}
  }
  const hsProxy = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => ({ id: 'acc-3', label: 'P3', email: 'p3@example.invalid', planType: 'pro', status: 'ready' }),
      responsesAuth: async () => ({ accessToken: 'tok-3', accountId: 'ws-3' }),
    },
    store: { data: { settings: { defaultModel: 'gpt-6.3-astra', responsesTransport: 'websocket', serviceTierMode: 'client' } } },
    codex: { version: '0.177.3' },
    WebSocketImpl: Handshake503Ws,
  });
  const reqHs = request({ 'thread-id': 'thr-ra-hs' });
  await assert.rejects(
    hsProxy.handle(reqHs, new ResponseSink(), { model: 'gpt-6.3-astra', input: 'hi', tools: [{ type: 'function', name: 'p', parameters: {} }], stream: false }),
    (err) => err.status === 503 && err.code === 'server_is_overloaded' && err.retryAfter === '315',
  );
  const hsUpstreamDiag = reqHs.diagEvents.findLast((e) => e.upstream)?.upstream;
  assert.equal(hsUpstreamDiag.retryAfter, '315');
  assert.equal(hsUpstreamDiag.status, 503);
});

test('ItemReferenceCache transparently resolves item_reference across multi-turn Responses, isolates by API key, strips unencrypted reasoning, and expands in fallbackBody', async () => {
  const itemRefCache = new ItemReferenceCache();

  // Reproduce exact ai-sdk/openai/4.0.15 two-turn flow:
  // Turn 1 returns reasoning (no encrypted_content), assistant commentary message (with annotations), and function_call.
  // Turn 2 sends item_reference for rs_... and msg_..., plus function_call and function_call_output.
  let turn = 0;
  const { FakeWebSocket, sockets } = createMockWebSocketClass((ws, frame) => {
    turn++;
    queueMicrotask(() => {
      if (turn === 1) {
        const items = [
          { type: 'reasoning', id: 'rs_0c461c78', summary: [{ type: 'summary_text', text: 'thinking' }] },
          {
            type: 'message',
            id: 'msg_0c461c78',
            status: 'completed',
            role: 'assistant',
            phase: 'commentary',
            content: [{ type: 'output_text', text: 'Writing file now.', annotations: [{ type: 'url_citation' }] }],
          },
          {
            type: 'function_call',
            id: 'fc_0c461c78',
            status: 'completed',
            call_id: 'call_write_1',
            name: 'Write',
            arguments: '{"path":"a.txt"}',
          },
        ];
        ws.emitJson({ type: 'response.created', response: { id: 'resp_t1', object: 'response', status: 'in_progress', model: frame.model } });
        items.forEach((item, output_index) => ws.emitJson({ type: 'response.output_item.done', output_index, item }));
        ws.emitJson({
          type: 'response.completed',
          response: { id: 'resp_t1', object: 'response', status: 'completed', model: frame.model, output: items },
        });
        return;
      }
      const finalMsg = {
        type: 'message',
        id: 'msg_t2',
        status: 'completed',
        role: 'assistant',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: 'All done.' }],
      };
      ws.emitJson({ type: 'response.created', response: { id: 'resp_t2', object: 'response', status: 'in_progress', model: frame.model } });
      ws.emitJson({ type: 'response.output_item.done', output_index: 0, item: finalMsg });
      ws.emitJson({
        type: 'response.completed',
        response: { id: 'resp_t2', object: 'response', status: 'completed', model: frame.model, output: [finalMsg] },
      });
    });
  });

  const proxy = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => ({ id: 'acc-ref', label: 'Pro', email: 'pro@example.invalid', planType: 'pro', status: 'ready' }),
      responsesAuth: async () => ({ accessToken: 'tok-ref', accountId: 'ws-ref' }),
    },
    store: { data: { settings: { defaultModel: 'gpt-6.3-astra', responsesTransport: 'websocket', serviceTierMode: 'client' } } },
    codex: { version: '0.177.4' },
    WebSocketImpl: FakeWebSocket,
    itemRefCache,
  });

  const tools = [{ type: 'function', name: 'Write', parameters: { type: 'object', properties: {} } }];

  // Turn 1 under key-A
  const req1 = request({ 'user-agent': 'ai-sdk/openai/4.0.15' });
  req1.apiKeyId = 'key-A';
  const res1 = new ResponseSink();
  await proxy.handle(req1, res1, { model: 'gpt-6.3-astra', input: [{ role: 'user', content: 'Write a.txt' }], tools, stream: false });
  assert.equal(res1.statusCode, 200);

  // Turn 2 under key-A sends item_reference for rs_0c461c78 and msg_0c461c78
  const req2 = request({ 'user-agent': 'ai-sdk/openai/4.0.15' });
  req2.apiKeyId = 'key-A';
  const res2 = new ResponseSink();
  await proxy.handle(req2, res2, {
    model: 'gpt-6.3-astra',
    tools,
    stream: false,
    input: [
      { role: 'user', content: 'Write a.txt' },
      { type: 'item_reference', id: 'rs_0c461c78' },
      { type: 'item_reference', id: 'msg_0c461c78' },
      { type: 'function_call', call_id: 'call_write_1', name: 'Write', arguments: '{"path":"a.txt"}' },
      { type: 'function_call_output', call_id: 'call_write_1', output: 'ok' },
    ],
  });
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.json.id, 'resp_t2');
  const sentTurn2 = sockets.at(-1).sent.at(-1);
  // rs_0c461c78 (no encrypted_content) dropped; msg_0c461c78 expanded cleanly without id/status/annotations!
  assert.deepEqual(sentTurn2.input, [
    { role: 'user', content: 'Write a.txt' },
    { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Writing file now.' }] },
    { type: 'function_call', call_id: 'call_write_1', name: 'Write', arguments: '{"path":"a.txt"}' },
    { type: 'function_call_output', call_id: 'call_write_1', output: 'ok' },
  ]);
  const diag2 = req2.diagEvents.findLast((e) => e.upstream)?.upstream;
  assert.deepEqual(diag2.itemRefs, { expanded: 1, droppedReasoning: 1, droppedMissing: 0, strippedInlineReasoning: 0 });

  // API key isolation: key-B must NOT read key-A's cached msg_0c461c78 (treated as miss -> dropped safely, never leaked!)
  const resolvedB = itemRefCache.resolveInput('key-B', [
    { role: 'user', content: 'hi' },
    { type: 'item_reference', id: 'msg_0c461c78' },
    { type: 'item_reference', id: 'rs_unknown_after_restart' },
  ]);
  assert.deepEqual(resolvedB.input, [{ role: 'user', content: 'hi' }]);
  assert.deepEqual(resolvedB.stats, { expanded: 0, droppedReasoning: 1, droppedMissing: 1, strippedInlineReasoning: 0 });

  // Uncached non-optional item_reference (e.g. fc_unknown) rejects with clear 400 stored_item_reference_unsupported
  assert.throws(
    () => itemRefCache.resolveInput('key-B', [{ type: 'item_reference', id: 'fc_unknown_1' }]),
    { status: 400, code: 'stored_item_reference_unsupported' },
  );

  // Encrypted reasoning item_reference expands for Codex, and is stripped in fallbackBody (while msg_ expands for API upstream!)
  itemRefCache.remember('key-A', [
    { type: 'reasoning', id: 'rs_enc_1', summary: [{ type: 'summary_text', text: 's' }], encrypted_content: 'cipher_blob' },
  ]);
  const resolvedCodex = itemRefCache.resolveInput('key-A', [
    { type: 'item_reference', id: 'rs_enc_1' },
    { type: 'reasoning', id: 'rs_inline_plain', summary: [] },
    { type: 'item_reference', id: 'msg_0c461c78' },
  ]);
  assert.deepEqual(resolvedCodex.input, [
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 's' }], encrypted_content: 'cipher_blob' },
    { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Writing file now.' }] },
  ]);
  assert.equal(resolvedCodex.stats.strippedInlineReasoning, 1);

  const rawFallback = Buffer.from(JSON.stringify({
    model: 'gpt-6.3-astra',
    input: [
      { role: 'user', content: 'next' },
      { type: 'item_reference', id: 'rs_enc_1' },
      { type: 'item_reference', id: 'msg_0c461c78' },
      { type: 'item_reference', id: 'fc_0c461c78' },
    ],
  }));
  const rewritten = JSON.parse(fallbackBody(rawFallback, {
    contentType: 'application/json',
    endpoint: 'responses',
    defaultModel: 'gpt-6.3-astra',
    itemRefCache,
    apiKeyId: 'key-A',
  }).toString('utf8'));
  assert.deepEqual(rewritten.input, [
    { role: 'user', content: 'next' },
    { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Writing file now.' }] },
    { type: 'function_call', call_id: 'call_write_1', name: 'Write', arguments: '{"path":"a.txt"}' },
  ]);
  proxy.closeSessions();
});

test('Codex 0.178.0 alignment: client_metadata.originator matches handshake, default x-codex-exclude-stream-fields, memory_consolidation strip, and 4h priority downgrade TTL', async () => {
  assert.equal(PRIORITY_DOWNGRADE_TTL_MS, 4 * 3600_000);

  // 1. memory_consolidation turn_trigger is stripped in codex_cli_rs mode
  const cleanedMeta = JSON.parse(sanitizeTurnMetadata(
    JSON.stringify({ thread_id: 't1', turn_trigger: 'memory_consolidation', installation_id: 'old-id' }),
    { installationId: 'acct-id', pinInstallationId: true, sanitizeDeviceMetadata: true, originator: 'codex_cli_rs' },
  ));
  assert.equal(cleanedMeta.turn_trigger, undefined);
  assert.equal(cleanedMeta.installation_id, 'acct-id');
  assert.equal(cleanedMeta.thread_id, 't1');

  // 2. WebSocket path overrides foreign client_metadata.originator and fills default x-codex-exclude-stream-fields
  const { FakeWebSocket, sockets } = createMockWebSocketClass((ws, frame) => {
    queueMicrotask(() => {
      ws.emitJson({ type: 'response.created', response: { id: 'resp_0178_ws', object: 'response', status: 'in_progress', model: frame.model } });
      ws.emitJson({ type: 'response.output_text.delta', delta: 'ok' });
      ws.emitJson({ type: 'response.completed', response: { id: 'resp_0178_ws', object: 'response', status: 'completed', model: frame.model, output: [] } });
    });
  });
  const wsProxy = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => ({ id: 'acc-178', label: 'Pro', email: 'pro@example.invalid', planType: 'pro', status: 'ready' }),
      responsesAuth: async () => ({ accessToken: 'tok-178', accountId: 'ws-178' }),
      installationId: () => 'acct-install-178',
    },
    store: { data: { settings: { defaultModel: 'gpt-6.1-sol', responsesTransport: 'websocket', userAgentMode: 'always', serviceTierMode: 'client' } } },
    codex: { version: '0.178.0' },
    WebSocketImpl: FakeWebSocket,
  });

  await wsProxy.handle(
    request({ 'user-agent': 'Codex Desktop/0.178.0-alpha.5 (Windows 10.0.26200; x86_64) unknown' }),
    new ResponseSink(),
    {
      model: 'gpt-6.1-sol',
      input: 'hi',
      tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }],
      client_metadata: { originator: 'Codex Desktop', custom_tag: 'keep-me' },
      stream: false,
    },
  );
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].headers.originator, 'codex_cli_rs');
  assert.equal(sockets[0].headers['x-codex-exclude-stream-fields'], 'delta.sequence_number,reasoning.added.encrypted_content');
  assert.equal(sockets[0].sent[0].client_metadata.originator, 'codex_cli_rs');
  assert.equal(sockets[0].sent[0].client_metadata.custom_tag, 'keep-me');
  wsProxy.closeSessions();

  // 3. HTTP SSE path also aligns client_metadata.originator when client_metadata is present, without injecting it when absent
  const httpBodies = [];
  const httpHeaders = [];
  const httpProxy = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => ({ id: 'acc-178-http', label: 'Pro', email: 'pro@example.invalid', planType: 'pro', status: 'ready' }),
      responsesAuth: async () => ({ accessToken: 'tok-178', accountId: 'ws-178' }),
      installationId: () => 'acct-install-178',
    },
    store: { data: { settings: { defaultModel: 'gpt-6.1-sol', responsesTransport: 'http', userAgentMode: 'always', serviceTierMode: 'client' } } },
    codex: { version: '0.178.0' },
    fetchImpl: async (_url, init) => {
      httpHeaders.push(init.headers);
      httpBodies.push(JSON.parse(init.body));
      const sse = [
        `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_0178_http', object: 'response', status: 'in_progress', model: 'gpt-6.1-sol' } })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_0178_http', object: 'response', status: 'completed', model: 'gpt-6.1-sol', output: [] } })}\n\n`,
      ].join('');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  await httpProxy.handle(
    request({ 'user-agent': 'zed/0.178.0' }),
    new ResponseSink(),
    {
      model: 'gpt-6.1-sol',
      input: 'hi',
      tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }],
      client_metadata: { originator: 'zed', installation_id: 'foreign-http-id' },
      stream: false,
    },
  );
  assert.equal(httpHeaders[0]['x-codex-exclude-stream-fields'], 'delta.sequence_number,reasoning.added.encrypted_content');
  assert.equal(httpBodies[0].client_metadata.originator, 'codex_cli_rs');
  assert.equal(httpBodies[0].client_metadata.installation_id, 'acct-install-178');
});

test('AccountManager guards active cooldown against stale in-flight 200 OK and escalates >=2 overloaded models to account-wide Cooling Shield', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-ok-multi-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const store = new Store(dir);
  store.data.accounts = [
    { id: 'pro1', label: 'Pro 1', email: 'seamateo@example.invalid', planType: 'pro', status: 'ready', enabled: true, weight: 1 },
  ];
  store.data.activeAccountId = 'pro1';
  const m = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: new Set() });
  t.after(() => m.shutdown());

  const t0 = Math.floor(Date.now() / 1000) * 1000;

  // 1. Stale in-flight 200 OK (started BEFORE 503 recorded) must NOT wipe active cooldown!
  // Request A starts at t0, Request B fails 503 (Retry-After: 306s) at t0 + 8s, Request A finishes 200 OK at t0 + 14s.
  m.observeAttempt({ id: 'pro1', ok: false, status: 503, code: 'server_is_overloaded', retryAfter: '306', model: 'gpt-6.1-terra', startedAt: t0 + 2_000 }, t0 + 8_000);
  assert.equal(m.isCoolingShielded('pro1', t0 + 14_000, 'gpt-6.1-terra'), true);

  m.observeAttempt({ id: 'pro1', ok: true, status: 200, model: 'gpt-6.1-terra', startedAt: t0 }, t0 + 14_000);
  assert.equal(m.isCoolingShielded('pro1', t0 + 14_000, 'gpt-6.1-terra'), true, 'older in-flight 200 OK must not wipe newer 503 cooldown');

  // Fresh probe started AFTER cooldown was set (startedAt >= updatedAt) DOES clear it
  m.observeAttempt({ id: 'pro1', ok: true, status: 200, model: 'gpt-6.1-terra', startedAt: t0 + 320_000 }, t0 + 322_000);
  assert.equal(m.isCooling('pro1', t0 + 322_000, 'gpt-6.1-terra'), false);

  // 2. Single-model 503 stays isolated; 2nd distinct model hitting 503 escalates to account-wide Cooling Shield!
  const t1 = t0 + 400_000;
  m.observeAttempt({ id: 'pro1', ok: false, status: 503, code: 'server_is_overloaded', retryAfter: '304', model: 'gpt-6.3-astra' }, t1);
  assert.equal(m.isCoolingShielded('pro1', t1, 'gpt-6.3-astra'), true);
  assert.equal(m.isCoolingShielded('pro1', t1, 'gpt-6.2-sol'), false, 'single overloaded model stays isolated');
  assert.equal(m.isCoolingShielded('pro1', t1, 'gpt-6.1-terra'), false);

  // 2nd distinct model hits 503 at t1 + 10s -> escalates to account-wide Cooling Shield covering 3rd/4th/5th models!
  m.observeAttempt({ id: 'pro1', ok: false, status: 503, code: 'server_is_overloaded', retryAfter: '330', model: 'gpt-6.2-sol' }, t1 + 10_000);
  assert.equal(m.isCoolingShielded('pro1', t1 + 10_000, 'gpt-6.1-terra'), true, '3rd model blocked by account-wide escalation');
  assert.equal(m.isCoolingShielded('pro1', t1 + 10_000, 'gpt-6-luna'), true, '4th model blocked by account-wide escalation');
  const listed = m.list().find((a) => a.id === 'pro1');
  assert.equal(listed.cooldownShield, true);
  assert.equal(listed.cooldownModel, null, 'account-wide escalation clears single-model label in list()');
  assert.throws(
    () => m.pickAccount({ model: 'gpt-6.1-terra', now: t1 + 10_000 }),
    (err) => err.status === 503 && err.coolingShield === true && err.retryAfter === 330,
  );

  // Stale 200 OK from an earlier in-flight 3rd-model request must NOT wipe the account-wide escalated shield!
  m.observeAttempt({ id: 'pro1', ok: true, status: 200, model: 'gpt-6-luna', startedAt: t1 + 2_000 }, t1 + 15_000);
  assert.equal(m.isCoolingShielded('pro1', t1 + 15_000, 'gpt-6.1-terra'), true);

  // 3. Verify RequestLog forwards startedAt on both failedAttempt() and end()
  const observed = [];
  const log = new RequestLog(db);
  log.onAttempt = (ev) => observed.push(ev);
  const entry = log.begin({ endpoint: 'responses', source: 'api', model: 'gpt-6.1-terra' });
  entry.account(store.data.accounts[0]);
  const attemptStart = entry.attemptStartedAt;
  assert.ok(Number.isFinite(attemptStart));
  entry.failedAttempt({ status: 503, code: 'server_is_overloaded', message: 'overloaded', retryAfter: '306' });
  entry.account(store.data.accounts[0]);
  const secondStart = entry.attemptStartedAt;
  entry.end({ statusCode: 200 });
  assert.equal(observed.length, 2);
  assert.equal(observed[0].ok, false);
  assert.equal(observed[0].startedAt, attemptStart);
  assert.equal(observed[1].ok, true);
  assert.equal(observed[1].startedAt, secondStart);
});

test('Stateless warm WS v2 pool: multi-slot LIFO reuse, persistent synthetic session ID, priority downgrade checkin, and guardian_review strip', async () => {
  // 1. guardian_review trigger is stripped under codex_cli_rs
  const cleaned = JSON.parse(sanitizeTurnMetadata(
    JSON.stringify({ thread_id: 'thr_g', turn_trigger: 'guardian_review' }),
    { sanitizeDeviceMetadata: true, originator: 'codex_cli_rs' },
  ));
  assert.equal(cleaned.turn_trigger, undefined);
  assert.equal(cleaned.thread_id, 'thr_g');

  // 2. Two concurrent stateless requests (no thread-id / session-id / prompt_cache_key) open 2 sockets,
  //    both check into the multi-slot LIFO pool without evicting each other, and subsequent stateless requests reuse them!
  let seq = 0;
  const pendingReplies = [];
  const { FakeWebSocket, sockets } = createMockWebSocketClass((ws, frame) => {
    const n = ++seq;
    pendingReplies.push(() => {
      ws.emitJson({ type: 'response.created', response: { id: `resp_sl_${n}`, object: 'response', status: 'in_progress', model: frame.model } });
      ws.emitJson({ type: 'response.output_text.delta', delta: `ok-${n}` });
      ws.emitJson({
        type: 'response.completed',
        response: { id: `resp_sl_${n}`, object: 'response', status: 'completed', model: frame.model, service_tier: 'default', output: [] },
      });
    });
  });

  const proxy = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => ({ id: 'acc-sl', label: 'Plus', email: 'plus@example.invalid', planType: 'plus', status: 'ready' }),
      responsesAuth: async () => ({ accessToken: 'tok-sl', accountId: 'ws-sl' }),
      installationId: () => 'inst-sl-1',
    },
    store: { data: { settings: { defaultModel: 'gpt-6.1-terra', responsesTransport: 'websocket', userAgentMode: 'always', serviceTierMode: 'client' } } },
    codex: { version: '0.178.0' },
    WebSocketImpl: FakeWebSocket,
  });

  const reqA = request({ 'user-agent': 'ai-sdk/openai-compatible/3.0.11' });
  const reqB = request({ 'user-agent': 'ai-sdk/openai-compatible/3.0.11' });
  const pA = proxy.handle(reqA, new ResponseSink(), { model: 'gpt-6.1-terra', input: 'q1', tools: [], service_tier: 'priority', stream: false });
  const pB = proxy.handle(reqB, new ResponseSink(), { model: 'gpt-6.1-terra', input: 'q2', tools: [], service_tier: 'priority', stream: false });

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sockets.length, 2, 'two concurrent stateless requests open 2 sockets');
  while (pendingReplies.length) pendingReplies.shift()();
  await Promise.all([pA, pB]);
  assert.equal(sockets[0].readyState, 1, 'first socket kept warm in multi-slot stateless pool (downgraded to auto)');
  assert.equal(sockets[1].readyState, 1, 'second socket also kept warm without evicting first');
  assert.match(sockets[0].headers['session-id'], /^[0-9a-f-]{36}$/i);
  assert.equal(sockets[0].headers['thread-id'], sockets[0].headers['session-id']);
  assert.equal(sockets[0].headers['x-client-request-id'], sockets[0].headers['session-id']);
  assert.notEqual(sockets[0].headers['session-id'], sockets[1].headers['session-id']);

  // Next two concurrent stateless requests reuse BOTH warm sockets (0 new cold handshakes!) and preserve each socket's synthetic session_id!
  const reqC = request({ 'user-agent': 'ai-sdk/openai-compatible/3.0.11' });
  const reqD = request({ 'user-agent': 'ai-sdk/openai-compatible/3.0.11' });
  const pC = proxy.handle(reqC, new ResponseSink(), { model: 'gpt-6.1-terra', input: 'q3', tools: [], service_tier: 'priority', stream: false });
  const pD = proxy.handle(reqD, new ResponseSink(), { model: 'gpt-6.1-terra', input: 'q4', tools: [], service_tier: 'priority', stream: false });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sockets.length, 2, 'subsequent concurrent stateless requests reuse both warm sockets');
  while (pendingReplies.length) pendingReplies.shift()();
  await Promise.all([pC, pD]);

  assert.equal(sockets[0].sent.length, 2);
  assert.equal(sockets[1].sent.length, 2);
  assert.equal(sockets[0].sent[1].client_metadata.session_id, sockets[0].headers['session-id']);
  assert.equal(sockets[1].sent[1].client_metadata.session_id, sockets[1].headers['session_id'] || sockets[1].headers['session-id']);
  assert.equal(reqC.diagEvents.findLast((e) => e.upstream)?.upstream?.wsReused, true);
  assert.equal(reqD.diagEvents.findLast((e) => e.upstream)?.upstream?.wsReused, true);
  proxy.closeSessions();
});

test('Direct ProxiedWebSocket (!proxyUrl) parses HTTP 401/503 handshakes, auto-expires token_revoked on boot & refreshStatus, and shields 3x transport failures', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-ws-revoked-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Persisted status='ready' account with token_revoked in error is auto-expired immediately on AccountManager startup
  const store = new Store(dir);
  store.data.accounts = [
    {
      id: 'acc-persisted-revoked',
      label: 'TT',
      email: 'poll_untaxed@example.invalid',
      planType: 'plus',
      status: 'ready',
      enabled: true,
      error: '读取额度失败：GET https://chatgpt.com/backend-api/wham/usage failed: 401 Unauthorized; "code": "token_revoked"',
    },
    {
      id: 'acc-direct-live',
      label: 'Direct',
      email: 'direct@example.invalid',
      planType: 'plus',
      status: 'ready',
      enabled: true,
      proxy: null,
    },
  ];
  const m = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: new Set() });
  t.after(() => m.shutdown());
  assert.equal(store.getAccount('acc-persisted-revoked').status, 'expired');

  // 2. Direct (!proxy) account connecting via default ProxiedWebSocket parses HTTP 401 token_revoked & HTTP 503 Retry-After
  let mode = '503';
  const server = http.createServer((_req, res) => {
    if (mode === '503') {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '333' });
      res.end(JSON.stringify({ error: { code: 'server_is_overloaded', message: 'Overloaded direct' } }));
    } else {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'token_revoked', message: 'Encountered invalidated oauth token' } }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  const proxy = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => store.getAccount('acc-direct-live'),
      responsesAuth: async (_id, opts) => {
        if (opts?.rejectedToken) {
          throw Object.assign(new Error('OAuth refresh failed: token_revoked'), { status: 503, code: 'responses_auth_unavailable' });
        }
        return { accessToken: 'tok-direct', accountId: 'ws-direct' };
      },
      markAuthInvalidated: (id, msg) => m.markAuthInvalidated(id, msg),
    },
    store: { data: { settings: { defaultModel: 'gpt-6.1-terra', responsesTransport: 'websocket', serviceTierMode: 'client' } } },
    codex: { version: '0.178.0' },
    httpUrl: `http://127.0.0.1:${port}/backend-api/codex/responses`,
    wsUrl: `ws://127.0.0.1:${port}/backend-api/codex/responses`,
  });

  // HTTP 503 handshake over direct (!proxy) extracts status=503, code=server_is_overloaded, and retryAfter='333'
  await assert.rejects(
    proxy.handle(request(), new ResponseSink(), { model: 'gpt-6.1-terra', input: 'hi', tools: [{ type: 'function', name: 'p', parameters: {} }], stream: false }),
    (err) => err.status === 503 && err.code === 'server_is_overloaded' && err.retryAfter === '333',
  );

  // HTTP 401 token_revoked handshake over direct (!proxy) triggers refresh -> responses_auth_unavailable -> marks account status='expired'!
  mode = '401';
  await assert.rejects(
    proxy.handle(request(), new ResponseSink(), { model: 'gpt-6.1-terra', input: 'hi', tools: [{ type: 'function', name: 'p', parameters: {} }], stream: false }),
    (err) => err.code === 'responses_auth_unavailable',
  );
  assert.equal(store.getAccount('acc-direct-live').status, 'expired');

  // 3. Three consecutive 502 transport_errors activate Cooling Shield so dead transports do not defeat Cooling Shield
  store.upsertAccount({ id: 'acc-flaky', label: 'Flaky', email: 'flaky@example.invalid', planType: 'plus', status: 'ready', enabled: true });
  const now = Date.now();
  m.observeAttempt({ id: 'acc-flaky', ok: false, status: 502, code: 'websocket_upstream_error' }, now);
  assert.equal(m.isCoolingShielded('acc-flaky', now, 'gpt-6.1-terra'), false);
  m.observeAttempt({ id: 'acc-flaky', ok: false, status: 502, code: 'websocket_upstream_error' }, now + 1000);
  assert.equal(m.isCoolingShielded('acc-flaky', now + 1000, 'gpt-6.1-terra'), false);
  m.observeAttempt({ id: 'acc-flaky', ok: false, status: 502, code: 'websocket_upstream_error' }, now + 2000);
  assert.equal(m.isCoolingShielded('acc-flaky', now + 2000, 'gpt-6.1-terra'), true);
});

test('Shared proxy exit-IP cooldown & load aggregation, heavy-session domino contagion quarantine, and cyber_session_blocked no-retry', (t) => {
  assert.equal(retryable({ status: 403, code: 'cyber_session_blocked' }, { headersSent: false, destroyed: false }), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-ip-quarantine-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const sharedSocks = 'socks5://u:p@38.181.253.82:9756';
  store.data.accounts = [
    { id: 'sh1', label: 'Shared 1', email: 'sh1@example.invalid', planType: 'plus', status: 'ready', enabled: true, weight: 1, proxy: sharedSocks },
    { id: 'sh2', label: 'Shared 2', email: 'sh2@example.invalid', planType: 'plus', status: 'ready', enabled: true, weight: 1, proxy: sharedSocks },
    { id: 'ded1', label: 'Dedicated 1', email: 'ded1@example.invalid', planType: 'plus', status: 'ready', enabled: true, weight: 1, proxy: 'socks5://u:p@198.64.75.64:39885' },
    { id: 'ded2', label: 'Dedicated 2', email: 'ded2@example.invalid', planType: 'plus', status: 'ready', enabled: true, weight: 1, proxy: 'socks5://u:p@198.65.17.206:37197' },
  ];
  store.data.activeAccountId = 'sh1';
  store.data.settings.accountStrategy = 'weighted';
  const m = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: new Set() });
  t.after(() => m.shutdown());

  const t0 = Math.floor(Date.now() / 1000) * 1000;

  for (const code of ['cyber_policy', 'bio_policy', 'misalignment_policy_violation', 'invalid_prompt']) {
    m.observeAttempt({ id: 'ded1', ok: false, status: 502, code, model: 'gpt-6.3-astra' }, t0);
    assert.equal(m.isCooling('ded1', t0 + 1, 'gpt-6.3-astra'), false, `${code} says nothing about the account's health`);
  }

  // 1. Shared proxy exit-IP load aggregation: while sh1 has an in-flight slot, sh2 (same proxy IP) is NOT treated as idle ahead of ded1/ded2
  const slot1 = m.queue.acquire('sh1');
  const pickedWhileBusy = m.pickAccount({ model: 'gpt-6.1-terra', now: t0 });
  assert.ok(['ded1', 'ded2'].includes(pickedWhileBusy.id), `expected distinct idle IP account, got ${pickedWhileBusy.id}`);
  slot1.release();

  // 2. Shared proxy exit-IP cooldown: when sh1 hits 503 (Retry-After: 330s) on gpt-6.1-terra, sibling sh2 on the SAME IP is shielded for 90s!
  m.observeAttempt({ id: 'sh1', ok: false, status: 503, code: 'server_is_overloaded', retryAfter: '330', model: 'gpt-6.1-terra' }, t0);
  assert.equal(m.isCoolingShielded('sh1', t0 + 10_000, 'gpt-6.1-terra'), true);
  assert.equal(m.isCoolingShielded('sh2', t0 + 10_000, 'gpt-6.1-terra'), true, 'sibling account sharing identical proxy IP enters 90s shared shield');
  assert.equal(m.isCoolingShielded('ded1', t0 + 10_000, 'gpt-6.1-terra'), false, 'distinct proxy IP unaffected');
  // After SHARED_PROXY_COOLDOWN_MS (90s), sh2 unlocks while sh1 continues its own 330s cooldown
  assert.equal(m.isCoolingShielded('sh2', t0 + SHARED_PROXY_COOLDOWN_MS + 1_000, 'gpt-6.1-terra'), false);
  assert.equal(m.isCoolingShielded('sh1', t0 + SHARED_PROXY_COOLDOWN_MS + 1_000, 'gpt-6.1-terra'), true);

  // 3. Heavy-session domino contagion quarantine:
  //    Suppose heavy thread 'thr-1700kb' hits shielded 503 on ded1 (Turn 1) and then shielded 503 on ded2 (Turn 2).
  //    On Turn 3, 'thr-1700kb' is quarantined from marching onto sh2, while normal session 'thr-clean' still uses sh2 freely!
  const t1 = t0 + 100_000;
  const heavyScope = 'key-T3\0thr-1700kb';
  m.observeAttempt({ id: 'ded1', ok: false, status: 503, code: 'server_is_overloaded', retryAfter: '340', model: 'gpt-6.3-astra', sessionScope: heavyScope }, t1);
  m.observeAttempt({ id: 'ded2', ok: false, status: 503, code: 'server_is_overloaded', retryAfter: '320', model: 'gpt-6.3-astra', sessionScope: heavyScope }, t1 + 5_000);

  assert.throws(
    () => m.pickAccount({ apiKeyId: 'key-T3', affinityKey: 'thr-1700kb', model: 'gpt-6.3-astra', now: t1 + 10_000 }),
    (err) => err.status === 503 && err.coolingShield === true && err.sessionQuarantined === true,
  );
  // Meanwhile, normal clean session 'thr-clean' routes to healthy sh2 without any block!
  const cleanPicked = m.pickAccount({ apiKeyId: 'key-T3', affinityKey: 'thr-clean', model: 'gpt-6.3-astra', now: t1 + 10_000 });
  assert.ok(['sh1', 'sh2'].includes(cleanPicked.id));

  // Once ded2 finishes cooling (t1 + 326s), 'thr-1700kb' automatically unquarantines and resumes on ded2!
  const resumed = m.pickAccount({ apiKeyId: 'key-T3', affinityKey: 'thr-1700kb', model: 'gpt-6.3-astra', now: t1 + 326_000 });
  assert.equal(resumed.id, 'ded2');
});
