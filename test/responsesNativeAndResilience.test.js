import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';

import { AccountManager } from '../src/codex/accounts.js';
import { CodexResponsesProxy, canUseNativeResponses } from '../src/codex/responsesProxy.js';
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
