import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import test from 'node:test';

import { handleAdmin } from '../src/admin/routes.js';
import { CodexResponsesProxy } from '../src/codex/responsesProxy.js';
import { handleChatCompletions } from '../src/openai/chat.js';
import { handleResponses } from '../src/openai/responses.js';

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

  setHeader(name, value) { this.headers[name.toLowerCase()] = value; }

  writeHead(status, headers = {}) {
    this.statusCode = status;
    this.headersSent = true;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
  }

  get text() { return Buffer.concat(this.chunks).toString('utf8'); }
  get json() { return JSON.parse(this.text); }
}

function request(headers = {}) {
  const req = new EventEmitter();
  req.headers = { authorization: 'Bearer synthetic-downstream-key', ...headers };
  req.events = [];
  req.log = Object.fromEntries(
    ['request', 'account', 'resolvedModel', 'usage', 'fail', 'upstreamRequest', 'diag', 'firstToken', 'responseId', 'images'].map((name) => [
      name, (value) => req.events.push({ name, value }),
    ]),
  );
  return req;
}

function completedEvents(id = 'resp_ws_1', tier = 'priority', text = 'ok') {
  return [
    { type: 'response.created', response: { id, model: 'gpt-6.1-sol', status: 'in_progress', service_tier: 'auto' } },
    { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] } },
    {
      type: 'response.completed',
      response: {
        id,
        model: 'gpt-6.1-sol',
        status: 'completed',
        service_tier: tier,
        output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }],
        usage: { input_tokens: 50, output_tokens: 10, input_tokens_details: { cached_tokens: 20 }, output_tokens_details: { reasoning_tokens: 3 } },
      },
    },
  ];
}

function sseResponse(events, headers = {}) {
  const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } });
}

const toolBody = (extra = {}) => ({
  model: 'gpt-6.1-sol',
  input: 'Run the tool',
  tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }],
  ...extra,
});

function createMockWebSocketClass({ onSend, onConnect } = {}) {
  const sockets = [];
  class FakeWebSocket extends EventTarget {
    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      this.sent = [];
      this.closed = false;
      this.readyState = 0;
      sockets.push(this);
      queueMicrotask(() => {
        if (onConnect) {
          const ok = onConnect(this);
          if (ok === false) return;
        }
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      });
    }

    send(text) {
      const frame = JSON.parse(text);
      this.sent.push(frame);
      if (onSend) onSend(this, frame);
    }

    emitJson(event) {
      this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(event) }));
    }

    close(code = 1000, reason = '') {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code, reason }));
    }
  }
  return { FakeWebSocket, sockets };
}

function wsHarness({ WebSocketImpl, fetchImpl, settings = {}, token = () => 'synthetic-token' } = {}) {
  const account = { id: 'acc-ws', label: 'WS Account', status: 'ready', planType: 'pro' };
  const fetchCalls = [];
  const accounts = {
    reserveAccount: async () => account,
    responsesAuth: async () => ({ accessToken: token(), accountId: 'ws-workspace' }),
  };
  const proxy = new CodexResponsesProxy({
    accounts,
    store: { data: { settings: { defaultModel: 'gpt-6.1-sol', ...settings } } },
    codex: { version: '0.170.0' },
    fetchImpl: async (...args) => {
      fetchCalls.push(args);
      return fetchImpl ? fetchImpl(...args) : sseResponse(completedEvents('resp_http_1', 'default'));
    },
    WebSocketImpl,
  });
  return { proxy, fetchCalls, account };
}

test('native Responses uses official WebSocket v2 route, forwards Codex headers, and streams SSE frames', async () => {
  const { FakeWebSocket, sockets } = createMockWebSocketClass({
    onSend(ws) {
      for (const ev of completedEvents('resp_ws_stream', 'priority', 'hello ws')) {
        queueMicrotask(() => ws.emitJson(ev));
      }
    },
  });
  const h = wsHarness({ WebSocketImpl: FakeWebSocket, settings: { serviceTierMode: 'fast' } });
  const req = request({
    'session-id': 'sess-1',
    'thread-id': 'thread-1',
    'x-codex-installation-id': 'inst-abc',
    'x-codex-exclude': 'output.raw',
    'x-codex-exclude-stream-fields': 'delta.sequence_number',
    'x-responsesapi-include-timing-metrics': 'true',
    traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    tracestate: 'vendor=value',
  });
  const res = new ResponseSink();

  await h.proxy.handle(req, res, toolBody({ stream: true }));

  assert.equal(h.fetchCalls.length, 0);
  assert.equal(sockets.length, 1);
  const [ws] = sockets;
  assert.equal(ws.url, 'wss://chatgpt.com/backend-api/codex/responses');
  assert.equal(ws.options.headers['openai-beta'], 'responses_websockets=2026-02-06');
  assert.equal(ws.options.headers['content-type'], undefined);
  assert.equal(ws.options.headers.accept, undefined);
  assert.equal(ws.options.headers['x-codex-routing-hint'], 'model=gpt-6.1-sol;tier=priority');
  assert.equal(ws.options.headers['x-codex-installation-id'], 'inst-abc');
  assert.equal(ws.options.headers['x-codex-exclude'], 'output.raw');
  assert.equal(ws.options.headers['x-codex-exclude-stream-fields'], 'delta.sequence_number');
  assert.equal(ws.options.headers['x-responsesapi-include-timing-metrics'], 'true');
  assert.equal(ws.options.headers.traceparent, '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
  assert.equal(ws.options.headers.tracestate, 'vendor=value');

  assert.deepEqual(Object.keys(ws.sent[0]).slice(0, 4), ['type', 'model', 'stream', 'service_tier']);
  assert.equal(ws.sent[0].type, 'response.create');
  assert.equal(res.statusCode, 200);
  assert.match(res.text, /event: response\.output_text\.delta/);
  assert.match(res.text, /hello ws/);
  assert.match(res.text, /event: response\.completed/);

  const diag = req.events.find((e) => e.name === 'diag' && e.value.upstream)?.value.upstream;
  assert.equal(diag.transport, 'websocket');
  assert.equal(diag.wsReused, false);
  assert.equal(diag.tier.actual, 'priority');
  h.proxy.closeSessions();
  assert.equal(ws.closed, true);
});

test('WebSocket v2 pools and reuses connections for the same account, thread and speed tier', async () => {
  let turn = 0;
  const { FakeWebSocket, sockets } = createMockWebSocketClass({
    onSend(ws) {
      turn++;
      for (const ev of completedEvents(`resp_ws_turn_${turn}`, 'default', `turn-${turn}`)) {
        queueMicrotask(() => ws.emitJson(ev));
      }
    },
  });
  const h = wsHarness({ WebSocketImpl: FakeWebSocket });

  const req1 = request({ 'thread-id': 'thread-reuse' });
  const res1 = new ResponseSink();
  await h.proxy.handle(req1, res1, toolBody({ stream: false }));
  assert.equal(res1.json.id, 'resp_ws_turn_1');
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].closed, false);

  const req2 = request({ 'thread-id': 'thread-reuse' });
  const res2 = new ResponseSink();
  await h.proxy.handle(req2, res2, toolBody({ stream: false }));
  assert.equal(res2.json.id, 'resp_ws_turn_2');
  assert.equal(sockets.length, 1, 'second turn on same thread should reuse open WebSocket');
  assert.equal(sockets[0].sent.length, 2);

  const diag2 = req2.events.find((e) => e.name === 'diag' && e.value.upstream)?.value.upstream;
  assert.equal(diag2.transport, 'websocket');
  assert.equal(diag2.wsReused, true);
  h.proxy.closeSessions();
});

test('stale pooled WebSocket retries on a fresh WebSocket without falling back to HTTP', async () => {
  let calls = 0;
  const { FakeWebSocket, sockets } = createMockWebSocketClass({
    onSend(ws) {
      calls++;
      if (calls === 2) {
        // 模拟复用的连接在发送第二回合后立即被远端关闭（未收到任何事件）
        queueMicrotask(() => ws.close(1006, 'stale'));
        return;
      }
      for (const ev of completedEvents(`resp_ok_${calls}`, 'default', `ok-${calls}`)) {
        queueMicrotask(() => ws.emitJson(ev));
      }
    },
  });
  const h = wsHarness({ WebSocketImpl: FakeWebSocket });

  await h.proxy.handle(request({ 'thread-id': 'thread-stale' }), new ResponseSink(), toolBody({ stream: false }));
  const res2 = new ResponseSink();
  await h.proxy.handle(request({ 'thread-id': 'thread-stale' }), res2, toolBody({ stream: false }));
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(sockets.length, 2);
  assert.equal(res2.json.id, 'resp_ok_3');
  h.proxy.closeSessions();
});

test('responsesTransport=auto falls back from WebSocket handshake or limit errors to HTTP SSE and caches turn-state', async () => {
  const { FakeWebSocket } = createMockWebSocketClass({
    onConnect(ws) {
      ws.dispatchEvent(Object.assign(new Event('error'), { message: '426 Upgrade Required' }));
      return false;
    },
  });
  const h = wsHarness({
    WebSocketImpl: FakeWebSocket,
    settings: { responsesTransport: 'auto' },
    fetchImpl: async () => sseResponse(completedEvents('resp_http_fb', 'default', 'via-http'), { 'x-codex-turn-state': 'turn-state-xyz' }),
  });

  const req1 = request({ 'thread-id': 'thread-fb' });
  const res1 = new ResponseSink();
  await h.proxy.handle(req1, res1, toolBody({ stream: false }));
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(res1.json.id, 'resp_http_fb');
  const diag1 = req1.events.find((e) => e.name === 'diag' && e.value.upstream)?.value.upstream;
  assert.equal(diag1.transport, 'http');
  assert.equal(diag1.transportMode, 'auto');
  assert.match(diag1.wsFallback, /426 Upgrade Required/);

  // 下一次同线程（无 turn_id）请求自动带上缓存的 x-codex-turn-state
  const req2 = request({ 'thread-id': 'thread-fb' });
  await h.proxy.handle(req2, new ResponseSink(), toolBody({ stream: false }));
  assert.equal(h.fetchCalls[1][1].headers['x-codex-turn-state'], 'turn-state-xyz');

  // websocket_connection_limit_reached 在 auto 模式下也自动回退到 HTTP SSE
  const limitWs = createMockWebSocketClass({
    onSend(ws) {
      queueMicrotask(() => ws.emitJson({ type: 'error', error: { code: 'websocket_connection_limit_reached', message: 'too many ws connections' } }));
    },
  });
  const h2 = wsHarness({ WebSocketImpl: limitWs.FakeWebSocket, settings: { responsesTransport: 'auto' } });
  const resLimit = new ResponseSink();
  await h2.proxy.handle(request({ 'thread-id': 'thread-limit' }), resLimit, toolBody({ stream: false }));
  assert.equal(h2.fetchCalls.length, 1);
  assert.equal(resLimit.json.id, 'resp_http_1');
});

test('default responsesTransport=websocket strictly never falls back to HTTP SSE', async () => {
  const { FakeWebSocket } = createMockWebSocketClass({
    onConnect(ws) {
      ws.dispatchEvent(Object.assign(new Event('error'), { message: '426 Upgrade Required' }));
      return false;
    },
  });
  const h = wsHarness({ WebSocketImpl: FakeWebSocket });

  await assert.rejects(
    h.proxy.handle(request({ 'thread-id': 'thread-ws-only' }), new ResponseSink(), toolBody({ stream: false })),
    (err) => err.status === 502 && err.code === 'websocket_upstream_error' && /426 Upgrade Required/.test(err.message),
  );
  assert.equal(h.fetchCalls.length, 0, 'websocket-only default must never call HTTP fetch');

  const hNoWs = wsHarness({ WebSocketImpl: null, settings: { responsesTransport: 'websocket' } });
  await assert.rejects(
    hNoWs.proxy.handle(request({ 'thread-id': 'thread-no-ws' }), new ResponseSink(), toolBody({ stream: false })),
    { status: 502, code: 'websocket_unavailable' },
  );
  assert.equal(hNoWs.fetchCalls.length, 0);
});

test('responsesTransport=http bypasses WebSocket and admin settings endpoint validates and closes WS sessions', async () => {
  const { FakeWebSocket, sockets } = createMockWebSocketClass({
    onSend(ws) {
      for (const ev of completedEvents('resp_ws_only', 'default')) queueMicrotask(() => ws.emitJson(ev));
    },
  });
  const h = wsHarness({ WebSocketImpl: FakeWebSocket, settings: { responsesTransport: 'http' } });
  const res = new ResponseSink();
  await h.proxy.handle(request({ 'thread-id': 'thread-http-only' }), res, toolBody({ stream: false }));
  assert.equal(sockets.length, 0);
  assert.equal(h.fetchCalls.length, 1);

  let closedSessions = 0;
  const store = { data: { settings: { responsesTransport: 'auto', webSearch: 'disabled', serviceTierMode: 'client' } }, save() {} };
  const accounts = { restartAll() {} };
  const accountResponses = { closeSessions() { closedSessions++; } };
  let out;
  await handleAdmin(
    { method: 'PUT' },
    { writeHead() {}, end(t) { out = JSON.parse(t); } },
    new URL('http://localhost/admin/api/settings'),
    { responsesTransport: 'http' },
    { store, accounts, accountResponses },
  );
  assert.equal(out.settings.responsesTransport, 'http');
  assert.equal(closedSessions, 1);

  await assert.rejects(
    handleAdmin(
      { method: 'PUT' },
      { writeHead() {}, end() {} },
      new URL('http://localhost/admin/api/settings'),
      { responsesTransport: 'invalid' },
      { store, accounts, accountResponses },
    ),
    { status: 400 },
  );
});

test('app-server Responses reuses the open thread for previous_response_id and calculates per-turn token deltas', async () => {
  const calls = [];
  let threadSeq = 0;
  let turnSeq = 0;
  const handlers = new Map();
  const fakeClient = {
    exited: false,
    subscribeThread(threadId, fn) {
      handlers.set(threadId, fn);
      return () => { if (handlers.get(threadId) === fn) handlers.delete(threadId); };
    },
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'thread/start') {
        threadSeq++;
        return { thread: { id: `thr_${threadSeq}` }, model: params.model || 'gpt-6.1-sol' };
      }
      if (method === 'turn/start') {
        turnSeq++;
        const thisTurn = turnSeq;
        const fn = handlers.get(params.threadId);
        // 累计 thread tokenUsage：Turn 1 = 100/20，Turn 2 = 260/55（差值应为 160/35）
        const total = thisTurn === 1
          ? { inputTokens: 100, cachedInputTokens: 10, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 120 }
          : thisTurn === 2
            ? { inputTokens: 260, cachedInputTokens: 90, outputTokens: 55, reasoningOutputTokens: 12, totalTokens: 315 }
            : { inputTokens: 320, cachedInputTokens: 120, outputTokens: 70, reasoningOutputTokens: 15, totalTokens: 390 };
        queueMicrotask(() => {
          fn?.('item/started', { item: { type: 'agentMessage', id: `m_${thisTurn}`, phase: 'final_answer' } });
          fn?.('item/agentMessage/delta', { itemId: `m_${thisTurn}`, delta: `reply-${thisTurn}` });
          fn?.('item/completed', { item: { type: 'agentMessage', id: `m_${thisTurn}`, phase: 'final_answer', text: `reply-${thisTurn}` } });
          fn?.('thread/tokenUsage/updated', { tokenUsage: { total, last: total } });
          fn?.('turn/completed', { turn: { status: 'completed' } });
        });
        return { turn: { id: `turn_${thisTurn}` } };
      }
      return {};
    },
  };
  const ctx = {
    accounts: {
      pickClient: async () => ({ account: { id: 'acc-1', planType: 'pro' }, client: fakeClient }),
      supportsImageGeneration: () => true,
      generatedImagesDir: () => '/tmp/unused',
    },
    store: { data: { settings: { defaultModel: 'gpt-6.1-sol', serviceTierMode: 'client' } } },
    images: { save: async () => null },
  };

  // Turn 1: 新建 thread，并保留打开（不发 thread/unsubscribe）
  const res1 = new ResponseSink();
  await handleResponses(request(), res1, { model: 'gpt-6.1-sol', input: '你好' }, ctx);
  const r1 = res1.json;
  assert.equal(r1.usage.input_tokens, 100);
  assert.equal(r1.usage.output_tokens, 20);
  assert.equal(calls.filter((c) => c.method === 'thread/start').length, 1);
  assert.equal(calls.filter((c) => c.method === 'thread/unsubscribe').length, 0);

  // Turn 2: 用 previous_response_id 续聊 -> 复用 thr_1，只发本轮新输入，不拼接 XML 历史，且按差值记本轮用量
  const res2 = new ResponseSink();
  await handleResponses(request(), res2, { model: 'gpt-6.1-sol', previous_response_id: r1.id, input: '我刚才说了什么？' }, ctx);
  const r2 = res2.json;
  assert.equal(calls.filter((c) => c.method === 'thread/start').length, 1, 'should reuse existing app-server thread');
  const turn2Call = calls.filter((c) => c.method === 'turn/start')[1].params;
  assert.equal(turn2Call.threadId, 'thr_1');
  assert.deepEqual(turn2Call.input, [{ type: 'text', text: '我刚才说了什么？', text_elements: [] }]);
  assert.equal(r2.usage.input_tokens, 160);
  assert.equal(r2.usage.input_tokens_details.cached_tokens, 80);
  assert.equal(r2.usage.output_tokens, 35);
  assert.equal(r2.usage.output_tokens_details.reasoning_tokens, 7);

  // Turn 3: store=false 续聊后自动取消订阅关闭线程
  const res3 = new ResponseSink();
  await handleResponses(request(), res3, { model: 'gpt-6.1-sol', previous_response_id: r2.id, input: '再见', store: false }, ctx);
  assert.equal(calls.filter((c) => c.method === 'thread/start').length, 1);
  assert.equal(calls.filter((c) => c.method === 'thread/unsubscribe').length, 1);
  assert.equal(calls.find((c) => c.method === 'thread/unsubscribe').params.threadId, 'thr_1');

  // 从已被消费掉线程的 r1 分叉续聊时，平滑回退到新建线程并带完整历史，不破坏原线程
  const resBranch = new ResponseSink();
  await handleResponses(request(), resBranch, { model: 'gpt-6.1-sol', previous_response_id: r1.id, input: '另一条分支', store: false }, ctx);
  assert.equal(calls.filter((c) => c.method === 'thread/start').length, 2);
  const branchInputText = calls.filter((c) => c.method === 'turn/start')[3].params.input[0].text;
  assert.match(branchInputText, /你好/);
  assert.match(branchInputText, /reply-1/);
  assert.match(branchInputText, /另一条分支/);
});

test('upstream API errors on an open WebSocket are surfaced directly without replaying over HTTP', async () => {
  const { FakeWebSocket } = createMockWebSocketClass({
    onSend(ws) {
      queueMicrotask(() => ws.emitJson({
        type: 'error',
        error: { code: 'invalid_request_error', message: 'Bad tool schema' },
      }));
    },
  });
  const h = wsHarness({ WebSocketImpl: FakeWebSocket });
  await assert.rejects(
    h.proxy.handle(request({ 'thread-id': 'thread-api-err' }), new ResponseSink(), toolBody({ stream: true })),
    (err) => err.code === 'invalid_request_error' && /Bad tool schema/.test(err.message),
  );
  assert.equal(h.fetchCalls.length, 0);
});

test('WebSocket internal control frames sync quota and turn-state headers without leaking into downstream SSE', async () => {
  const observedLimits = [];
  const { FakeWebSocket, sockets } = createMockWebSocketClass({
    onSend(ws) {
      queueMicrotask(() => {
        ws.emitJson({
          type: 'codex.response.metadata',
          headers: { 'x-models-etag': 'etag-ws-1', 'x-request-id': 'req_ws_meta', 'set-cookie': 'SECRET_COOKIE=1' },
        });
        ws.emitJson({
          type: 'response.metadata',
          headers: { 'x-codex-turn-state': 'ws-turn-state-1', 'openai-model': 'gpt-6.1-sol-actual' },
        });
        ws.emitJson({
          type: 'codex.rate_limits',
          metered_limit_name: 'codex',
          rate_limits: {
            primary: { used_percent: 42.5, window_minutes: 300, reset_at: 1999999999 },
            secondary: { used_percent: 10, window_minutes: 10080, reset_at: 2000000000 },
          },
        });
        ws.emitJson({ type: 'responsesapi.websocket_timing', duration_ms: 12 });
        for (const ev of completedEvents('resp_ws_meta', 'priority', 'clean output')) {
          if (ev.type === 'response.completed') delete ev.response.model;
          ws.emitJson(ev);
        }
      });
    },
  });
  const account = { id: 'acc-meta', label: 'Meta', status: 'ready', planType: 'pro' };
  const accounts = {
    reserveAccount: async () => account,
    responsesAuth: async () => ({ accessToken: 'synthetic-token', accountId: 'ws-workspace' }),
    observeRateLimits: (id, snap) => observedLimits.push({ id, snap }),
  };
  const proxy = new CodexResponsesProxy({
    accounts,
    store: { data: { settings: { defaultModel: 'gpt-6.1-sol' } } },
    codex: { version: '0.170.0' },
    fetchImpl: async () => assert.fail('must stay on WebSocket'),
    WebSocketImpl: FakeWebSocket,
  });

  const req1 = request({ 'thread-id': 'thread-meta' });
  const res1 = new ResponseSink();
  await proxy.handle(req1, res1, toolBody({ stream: true }));

  // x-client-request-id 默认从 thread-id 补齐（对齐 codex-rs/codex-api/src/endpoint/responses.rs）
  assert.equal(sockets[0].options.headers['x-client-request-id'], 'thread-meta');
  // 内部控制帧不能泄漏到下游 SSE 流
  assert.doesNotMatch(res1.text, /codex\.rate_limits/);
  assert.doesNotMatch(res1.text, /codex\.response\.metadata/);
  assert.doesNotMatch(res1.text, /responsesapi\.websocket_timing/);
  assert.match(res1.text, /clean output/);
  // 但响应头和实时额度必须同步成功，敏感 set-cookie 不得透传
  assert.equal(res1.headers['x-models-etag'], 'etag-ws-1');
  assert.equal(res1.headers['x-request-id'], 'req_ws_meta');
  assert.equal(res1.headers['x-codex-turn-state'], 'ws-turn-state-1');
  assert.equal(res1.headers['x-codex-primary-used-percent'], '42.5');
  assert.equal(res1.headers['x-codex-primary-window-minutes'], '300');
  assert.equal(res1.headers['set-cookie'], undefined);
  assert.equal(observedLimits.length, 1);
  assert.deepEqual(observedLimits[0], {
    id: 'acc-meta',
    snap: {
      limitId: 'codex',
      primary: { usedPercent: 42.5, windowDurationMins: 300, resetsAt: 1999999999 },
      secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 2000000000 },
    },
  });
  assert.equal(req1.events.find((e) => e.name === 'resolvedModel')?.value, 'gpt-6.1-sol-actual');

  // 下一轮换新连接时自动带回从 WebSocket response.metadata 学到的 x-codex-turn-state
  proxy.closeSessions();
  await proxy.handle(request({ 'thread-id': 'thread-meta' }), new ResponseSink(), toolBody({ stream: false }));
  assert.equal(sockets[1].options.headers['x-codex-turn-state'], 'ws-turn-state-1');
  proxy.closeSessions();
});

test('wrapped WebSocket 401 refreshes token once and policy_capacity_unavailable retries inline', async () => {
  let attempt = 0;
  const authCalls = [];
  const { FakeWebSocket, sockets } = createMockWebSocketClass({
    onSend(ws) {
      attempt++;
      queueMicrotask(() => {
        if (attempt === 1) {
          ws.emitJson({
            type: 'error',
            status: 401,
            error: { code: 'token_expired', message: 'Expired token synthetic-old' },
            headers: { 'x-request-id': 'req_401_ws' },
          });
          return;
        }
        if (attempt === 2) {
          ws.emitJson({
            type: 'error',
            status_code: 503,
            error: { code: 'policy_capacity_unavailable', message: 'Capacity busy', headers: { 'retry-after': '0.01' } },
          });
          return;
        }
        for (const ev of completedEvents('resp_after_refresh_and_retry', 'default', 'recovered')) ws.emitJson(ev);
      });
    },
  });
  const accounts = {
    reserveAccount: async () => ({ id: 'acc-401', label: 'Auth', status: 'ready' }),
    responsesAuth: async (id, opts) => {
      authCalls.push(opts);
      return { accessToken: opts?.rejectedToken ? 'synthetic-fresh' : 'synthetic-old', accountId: 'ws-workspace' };
    },
  };
  const proxy = new CodexResponsesProxy({
    accounts,
    store: { data: { settings: { defaultModel: 'gpt-6.1-sol' } } },
    codex: { version: '0.170.0' },
    fetchImpl: async () => assert.fail('should recover on WebSocket without HTTP fallback'),
    WebSocketImpl: FakeWebSocket,
  });

  const res = new ResponseSink();
  await proxy.handle(request({ 'thread-id': 'thread-recover' }), res, toolBody({ stream: false }));
  assert.equal(res.json.id, 'resp_after_refresh_and_retry');
  assert.equal(authCalls.length, 2);
  assert.equal(authCalls[1].rejectedToken, 'synthetic-old');
  assert.equal(sockets.length, 3);
  assert.equal(sockets[1].options.headers.authorization, 'Bearer synthetic-fresh');
  proxy.closeSessions();
});

test('client disconnect mid-turn sends response.interrupt over WebSocket before closing', async () => {
  let activeWs = null;
  const { FakeWebSocket } = createMockWebSocketClass({
    onSend(ws, frame) {
      activeWs = ws;
      if (frame.type === 'response.create') {
        queueMicrotask(() => {
          ws.emitJson({ type: 'response.created', response: { id: 'resp_to_interrupt', model: 'gpt-6.1-sol', status: 'in_progress' } });
          ws.emitJson({ type: 'response.output_text.delta', delta: 'part-1' });
        });
      }
    },
  });
  const h = wsHarness({ WebSocketImpl: FakeWebSocket });
  const req = request({ 'thread-id': 'thread-abort' });
  const res = new ResponseSink();
  const origWrite = res._write.bind(res);
  res._write = (chunk, enc, done) => {
    origWrite(chunk, enc, () => {
      // 收到第一段输出后模拟客户端主动断开
      res.destroy();
      done();
    });
  };

  await assert.rejects(
    h.proxy.handle(req, res, toolBody({ stream: true })),
    (err) => err.aborted === true && err.status === 499,
  );
  assert.ok(activeWs);
  const interruptFrame = activeWs.sent.find((f) => f.type === 'response.interrupt');
  assert.deepEqual(interruptFrame, {
    type: 'response.interrupt',
    response_id: 'resp_to_interrupt',
    mode: 'discard_partial_items',
  });
  assert.equal(activeWs.closed, true);
});

test('app-server multi-part reasoning summaries and raw reasoning text work in both Responses and non-stream Chat', async () => {
  const handlers = new Map();
  let turnCount = 0;
  const fakeClient = {
    exited: false,
    subscribeThread(threadId, fn) {
      handlers.set(threadId, fn);
      return () => handlers.delete(threadId);
    },
    async request(method, params) {
      if (method === 'thread/start') return { thread: { id: `thr_r_${++turnCount}` }, model: 'gpt-6.1-sol' };
      if (method === 'turn/start') {
        const fn = handlers.get(params.threadId);
        queueMicrotask(() => {
          fn?.('turn/started', { turn: { id: 'turn_early_1' } });
          fn?.('item/started', { item: { type: 'reasoning', id: 'rs_1' } });
          fn?.('item/reasoning/summaryPartAdded', { itemId: 'rs_1', summaryIndex: 0 });
          fn?.('item/reasoning/summaryTextDelta', { itemId: 'rs_1', summaryIndex: 0, delta: '思考第一段' });
          fn?.('item/reasoning/summaryPartAdded', { itemId: 'rs_1', summaryIndex: 1 });
          fn?.('item/reasoning/summaryTextDelta', { itemId: 'rs_1', summaryIndex: 1, delta: '思考第二段' });
          fn?.('item/reasoning/textDelta', { itemId: 'rs_1', contentIndex: 0, delta: '原始推理内容' });
          fn?.('item/completed', { item: { type: 'reasoning', id: 'rs_1', summary: ['思考第一段', '思考第二段'], content: ['原始推理内容'] } });
          fn?.('item/started', { item: { type: 'agentMessage', id: 'm_1', phase: 'final_answer' } });
          fn?.('item/agentMessage/delta', { itemId: 'm_1', delta: '最终回答' });
          fn?.('item/completed', { item: { type: 'agentMessage', id: 'm_1', phase: 'final_answer', text: '最终回答' } });
          fn?.('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 12, totalTokens: 30 } } });
          fn?.('turn/completed', { turn: { status: 'completed' } });
        });
        return { turn: { id: 'turn_early_1' } };
      }
      return {};
    },
  };
  const ctx = {
    accounts: {
      pickClient: async () => ({ account: { id: 'acc-r', planType: 'pro' }, client: fakeClient }),
      supportsImageGeneration: () => true,
      generatedImagesDir: () => '/tmp/unused',
    },
    store: { data: { settings: { defaultModel: 'gpt-6.1-sol', serviceTierMode: 'client' } } },
    images: { save: async () => null },
  };

  // 1) Responses 流式输出包含多段 summary_index=0/1 和 reasoning_text.delta
  const resStream = new ResponseSink();
  await handleResponses(request(), resStream, { model: 'gpt-6.1-sol', input: '请思考', stream: true, store: false }, ctx);
  assert.match(resStream.text, /"summary_index":0,"delta":"思考第一段"/);
  assert.match(resStream.text, /"summary_index":1,"delta":"思考第二段"/);
  assert.match(resStream.text, /event: response\.reasoning_text\.delta/);

  // 2) Chat Completions 非流式也完整保留 reasoning_content（不再丢失 reasoning 条目）
  const chatRes = new ResponseSink();
  await handleChatCompletions(request(), chatRes, { model: 'gpt-6.1-sol', messages: [{ role: 'user', content: '请思考' }], stream: false }, ctx);
  assert.equal(chatRes.json.choices[0].message.content, '最终回答');
  assert.equal(chatRes.json.choices[0].message.reasoning_content, '思考第一段\n\n思考第二段');
});

test('WebSocket response.create projects Responses Lite, trace, timestamp, and turn-scoped x-codex-turn-state into client_metadata', async () => {
  let sendCount = 0;
  const { FakeWebSocket, sockets } = createMockWebSocketClass({
    onSend(ws) {
      sendCount++;
      queueMicrotask(() => {
        ws.emitJson({
          type: 'response.metadata',
          headers: { 'x-codex-turn-state': `ts-step-${sendCount}` },
        });
        for (const ev of completedEvents(`resp_meta_${sendCount}`, 'default', `step-${sendCount}`)) {
          ws.emitJson(ev);
        }
      });
    },
  });
  const h = wsHarness({ WebSocketImpl: FakeWebSocket });

  // Turn A 第 1 步：尚未有 turn-state，但带 Responses Lite、traceparent、turn_id
  const reqA1 = request({
    'thread-id': 'thread-meta-1',
    'session-id': 'sess-meta-1',
    'x-codex-installation-id': 'inst-meta-1',
    'x-codex-window-id': 'thread-meta-1:0',
    'x-codex-turn-metadata': JSON.stringify({ thread_id: 'thread-meta-1', turn_id: 'turn-A', request_kind: 'turn' }),
    'x-openai-internal-codex-responses-lite': 'true',
    traceparent: '00-11111111111111111111111111111111-2222222222222222-01',
    tracestate: 'congo=t61rcWkgMzE',
  });
  await h.proxy.handle(reqA1, new ResponseSink(), toolBody({ stream: false }));

  // Turn A 第 2 步（同一 turn_id，假设客户端未手动带 x-codex-turn-state 头）：网关锁定并自动注入首次收到的 ts-step-1，而不是被后续覆盖
  const reqA2 = request({
    'thread-id': 'thread-meta-1',
    'session-id': 'sess-meta-1',
    'x-codex-turn-metadata': JSON.stringify({ thread_id: 'thread-meta-1', turn_id: 'turn-A', request_kind: 'turn' }),
    'x-openai-internal-codex-responses-lite': 'true',
  });
  await h.proxy.handle(reqA2, new ResponseSink(), toolBody({ stream: false }));

  // Turn B 第 1 步（同一 thread-id，但开启了新回合 turn_id=turn-B）：连接仍复用，但绝不能把 Turn A 的 x-codex-turn-state 串到新回合
  const reqB1 = request({
    'thread-id': 'thread-meta-1',
    'session-id': 'sess-meta-1',
    'x-codex-turn-metadata': JSON.stringify({ thread_id: 'thread-meta-1', turn_id: 'turn-B', request_kind: 'turn' }),
    'x-openai-internal-codex-responses-lite': 'true',
  });
  await h.proxy.handle(reqB1, new ResponseSink(), toolBody({ stream: false }));

  assert.equal(sockets.length, 1, 'all 3 requests on same thread reuse one WebSocket');
  const [frameA1, frameA2, frameB1] = sockets[0].sent;

  assert.equal(frameA1.client_metadata.ws_request_header_x_openai_internal_codex_responses_lite, 'true');
  assert.equal(frameA1.client_metadata.ws_request_header_traceparent, '00-11111111111111111111111111111111-2222222222222222-01');
  assert.equal(frameA1.client_metadata.ws_request_header_tracestate, 'congo=t61rcWkgMzE');
  assert.equal(frameA1.client_metadata['x-codex-installation-id'], 'inst-meta-1');
  assert.equal(frameA1.client_metadata.session_id, 'sess-meta-1');
  assert.equal(frameA1.client_metadata.thread_id, 'thread-meta-1');
  assert.match(frameA1.client_metadata['x-codex-ws-stream-request-start-ms'], /^\d{13,}$/);
  assert.equal(frameA1.client_metadata['x-codex-turn-state'], undefined);

  assert.equal(frameA2.client_metadata['x-codex-turn-state'], 'ts-step-1');
  assert.equal(frameA2.client_metadata.ws_request_header_x_openai_internal_codex_responses_lite, 'true');

  assert.equal(frameB1.client_metadata['x-codex-turn-state'], undefined, 'new turn_id must not replay previous turn sticky token');

  // 后台设置接口支持切回 websocket 默认档
  const store = { data: { settings: { responsesTransport: 'auto', webSearch: 'disabled', serviceTierMode: 'client' } }, save() {} };
  let out;
  await handleAdmin(
    { method: 'PUT' },
    { writeHead() {}, end(t) { out = JSON.parse(t); } },
    new URL('http://localhost/admin/api/settings'),
    { responsesTransport: 'websocket' },
    { store, accounts: { restartAll() {} }, accountResponses: h.proxy },
  );
  assert.equal(out.settings.responsesTransport, 'websocket');
  h.proxy.closeSessions();
});

test('WebSocket stream retries transparently after keep-alive headers commit when zero SSE events were written, and records closeReason on final failure', async () => {
  // 1. Reused WS drops with 0 events AFTER 15ms DeferredStream keep-alive header commit -> retries on fresh WS seamlessly without duplicate writeHead
  let sendCalls = 0;
  const { FakeWebSocket: ReuseDropWs, sockets: reuseSockets } = createMockWebSocketClass({
    onSend(ws) {
      sendCalls++;
      if (sendCalls === 2) {
        setTimeout(() => ws.close(1006, 'tcp_eof'), 35);
        return;
      }
      queueMicrotask(() => {
        for (const ev of completedEvents(`resp_reuse_${sendCalls}`, 'default', `ok-${sendCalls}`)) ws.emitJson(ev);
      });
    },
  });
  const account = { id: 'acc-ka', label: 'KA', status: 'ready', planType: 'pro' };
  const proxy1 = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => account,
      responsesAuth: async () => ({ accessToken: 'tok-ka', accountId: 'ws-ka' }),
    },
    store: { data: { settings: { defaultModel: 'gpt-6.1-sol', responsesTransport: 'websocket' } } },
    codex: { version: '0.179.0' },
    WebSocketImpl: ReuseDropWs,
    streamHoldMs: 10,
  });

  await proxy1.handle(request({ 'thread-id': 'thr-ka-reuse' }), new ResponseSink(), toolBody({ stream: false }));
  let writeHeadCount = 0;
  const resReuse = new ResponseSink();
  const origWriteHead = resReuse.writeHead.bind(resReuse);
  resReuse.writeHead = (...args) => {
    writeHeadCount++;
    return origWriteHead(...args);
  };
  const reqReuse = request({ 'thread-id': 'thr-ka-reuse' });
  await proxy1.handle(reqReuse, resReuse, toolBody({ stream: true }));
  assert.equal(writeHeadCount, 1, 'HTTP 200 headers must only be written once across post-commit retry');
  assert.equal(reuseSockets.length, 2, 'must open a fresh WebSocket after stale pooled drop');
  assert.match(resReuse.text, /ok-3/);
  assert.equal(resReuse.text.match(/event: response\.created/g).length, 1);
  const diagReuse = reqReuse.events.findLast((e) => e.name === 'diag' && e.value.upstream)?.value.upstream;
  assert.equal(diagReuse.attempts, 2);
  assert.equal(diagReuse.end, 'completed');
  assert.ok(diagReuse.committedMs != null);
  assert.equal(diagReuse.closeReason, undefined);
  proxy1.closeSessions();

  // 2. Fresh WS drops with 0 events after headers commit -> retries once; if retry also drops, ends SSE with error and records closeReason + wsCloseCode
  let freshCalls = 0;
  const { FakeWebSocket: FreshDropWs, sockets: freshSockets } = createMockWebSocketClass({
    onSend(ws) {
      freshCalls++;
      setTimeout(() => ws.close(1006, `drop-${freshCalls}`), freshCalls === 1 ? 30 : 5);
    },
  });
  const proxy2 = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => account,
      responsesAuth: async () => ({ accessToken: 'tok-ka', accountId: 'ws-ka' }),
    },
    store: { data: { settings: { defaultModel: 'gpt-6.1-sol', responsesTransport: 'websocket' } } },
    codex: { version: '0.179.0' },
    WebSocketImpl: FreshDropWs,
    streamHoldMs: 10,
  });
  const reqFresh = request({ 'thread-id': 'thr-ka-fresh' });
  const resFresh = new ResponseSink();
  await proxy2.handle(reqFresh, resFresh, toolBody({ stream: true }));
  assert.equal(freshSockets.length, 2, 'fresh WS 0-event drop retries once');
  assert.match(resFresh.text, /"code":"upstream_disconnected"/);
  const diagFresh = reqFresh.events.findLast((e) => e.name === 'diag' && e.value.upstream)?.value.upstream;
  assert.equal(diagFresh.attempts, 2);
  assert.equal(diagFresh.wsCloseCode, 1006);
  assert.match(diagFresh.closeReason, /drop-2/);
  proxy2.closeSessions();
});

test('active WebSocket turn sends periodic Ping keepalives while silent and skips Ping when write buffer is busy', async () => {
  const pings = [];
  let activeWs = null;
  class PingAwareWs extends EventTarget {
    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      this.readyState = 0;
      this.bufferedAmount = 0;
      activeWs = this;
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      });
    }
    send() {
      // Simulate large frame still flushing for the first 35ms, then idle waiting for upstream
      this.bufferedAmount = 1024 * 1024;
      setTimeout(() => { this.bufferedAmount = 0; }, 35);
      setTimeout(() => {
        for (const ev of completedEvents('resp_active_ping', 'default', 'done')) {
          this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(ev) }));
        }
      }, 115);
    }
    ping() {
      pings.push({ at: Date.now(), buffered: this.bufferedAmount });
      return true;
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code: 1000, reason: '' }));
    }
  }

  const proxy = new CodexResponsesProxy({
    accounts: {
      reserveAccount: async () => ({ id: 'acc-ping', label: 'Ping', status: 'ready', planType: 'pro' }),
      responsesAuth: async () => ({ accessToken: 'tok-ping', accountId: 'ws-ping' }),
    },
    store: { data: { settings: { defaultModel: 'gpt-6.1-sol', responsesTransport: 'websocket' } } },
    codex: { version: '0.179.0' },
    WebSocketImpl: PingAwareWs,
    wsActivePingMs: 25,
  });

  const res = new ResponseSink();
  await proxy.handle(request({ 'thread-id': 'thr-active-ping' }), res, toolBody({ stream: false }));
  assert.equal(res.json.id, 'resp_active_ping');
  assert.ok(pings.length >= 2, `expected >=2 active-turn pings, got ${pings.length}`);
  assert.ok(pings.every((p) => p.buffered === 0), 'never sends active ping while write buffer has pending bytes');
  assert.ok(activeWs);
  proxy.closeSessions();
});

test('WebSocket handshake strips HTTP-only responses=experimental and upgrades legacy responses_websockets beta headers', async () => {
  const { FakeWebSocket, sockets } = createMockWebSocketClass({
    onSend(ws) {
      for (const ev of completedEvents('resp_beta_clean', 'default', 'ok')) {
        queueMicrotask(() => ws.emitJson(ev));
      }
    },
  });
  const h = wsHarness({ WebSocketImpl: FakeWebSocket });

  // 1. HTTP-only `responses=experimental` must not be concatenated with responses_websockets (which causes upstream WS close 1011)
  await h.proxy.handle(
    request({ 'thread-id': 'thr-beta-1', 'openai-beta': 'responses=experimental' }),
    new ResponseSink(),
    toolBody({ stream: false }),
  );
  assert.equal(sockets[0].options.headers['openai-beta'], 'responses_websockets=2026-02-06');

  // 2. Legacy `responses_websockets=2026-02-04` must be upgraded to 2026-02-06 instead of causing HTTP 426
  await h.proxy.handle(
    request({ 'thread-id': 'thr-beta-2', 'openai-beta': 'responses_websockets=2026-02-04' }),
    new ResponseSink(),
    toolBody({ stream: false }),
  );
  assert.equal(sockets[1].options.headers['openai-beta'], 'responses_websockets=2026-02-06');

  // 3. Unrelated custom beta tokens are preserved alongside responses_websockets=2026-02-06
  await h.proxy.handle(
    request({ 'thread-id': 'thr-beta-3', 'openai-beta': 'custom=v1, responses=experimental' }),
    new ResponseSink(),
    toolBody({ stream: false }),
  );
  assert.equal(sockets[2].options.headers['openai-beta'], 'custom=v1, responses_websockets=2026-02-06');
  h.proxy.closeSessions();
});

test('WebSocket v2 captures routing cookies and cf-ray from HTTP 101 handshake, replays them on new handshakes, and isolates tiers', async () => {
  let connectIndex = 0;
  const handshakePlan = [
    {
      headers: {
        'cf-ray': 'ws-ray-LAX',
        'set-cookie': [
          '__cflb=ws-pool-1; HttpOnly; Secure; Path=/; Max-Age=3600',
          'chatgpt_session=SECRET_SHOULD_NOT_STORE; Path=/',
        ],
      },
      tier: 'default',
    },
    {
      headers: {
        'cf-ray': 'ws-ray-SJC',
        'set-cookie': ['__oailb=ws-pool-2; HttpOnly; Secure; Path=/; Max-Age=3600'],
      },
      tier: 'default',
    },
    {
      headers: {
        'cf-ray': 'ws-ray-FAST1',
        'set-cookie': ['__oailb=ws-downgraded-std; Path=/; Max-Age=3600'],
      },
      tier: 'default',
    },
    {
      headers: {
        'cf-ray': 'ws-ray-FAST2',
        'set-cookie': ['__oailb=ws-real-fast; Path=/; Max-Age=3600'],
      },
      tier: 'priority',
    },
    {
      headers: {
        'cf-ray': 'ws-ray-FAST3',
      },
      tier: 'priority',
    },
    {
      headers: {
        'cf-ray': 'ws-ray-CHECK',
        'set-cookie': ['__oailb=ws-probe-only; Path=/; Max-Age=3600'],
      },
      tier: 'default',
    },
  ];

  const { FakeWebSocket, sockets } = createMockWebSocketClass({
    onConnect(ws) {
      const plan = handshakePlan[connectIndex++];
      ws.handshakeHeaders = plan.headers;
      ws._planTier = plan.tier;
    },
    onSend(ws) {
      const tier = ws._planTier || 'default';
      for (const ev of completedEvents(`resp_cookie_${connectIndex}`, tier, 'ok')) {
        queueMicrotask(() => ws.emitJson(ev));
      }
    },
  });
  const h = wsHarness({ WebSocketImpl: FakeWebSocket });

  // 1. First WS handshake receives __cflb and cf-ray; non-whitelisted session cookie is ignored
  const req1 = request({ 'thread-id': 'thr-ck-1' });
  await h.proxy.handle(req1, new ResponseSink(), toolBody({ stream: false }));
  assert.equal(sockets[0].options.headers.cookie, undefined);
  const diag1 = req1.events.findLast((e) => e.name === 'diag' && e.value.upstream).value.upstream;
  assert.deepEqual(diag1.routing, { sent: [], received: ['__cflb'], cfRay: 'ws-ray-LAX' });

  // 2. Reused turn on same thread keeps the handshake cf-ray without duplicating received cookies
  const req2 = request({ 'thread-id': 'thr-ck-1' });
  await h.proxy.handle(req2, new ResponseSink(), toolBody({ stream: false }));
  assert.equal(sockets.length, 1);
  const diag2 = req2.events.findLast((e) => e.name === 'diag' && e.value.upstream).value.upstream;
  assert.equal(diag2.wsReused, true);
  assert.deepEqual(diag2.routing, { sent: [], received: [], cfRay: 'ws-ray-LAX' });

  // 3. New thread opens a fresh WS and replays __cflb, then stores __oailb
  const req3 = request({ 'thread-id': 'thr-ck-2' });
  await h.proxy.handle(req3, new ResponseSink(), toolBody({ stream: false }));
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1].options.headers.cookie, '__cflb=ws-pool-1');
  const diag3 = req3.events.findLast((e) => e.name === 'diag' && e.value.upstream).value.upstream;
  assert.deepEqual(diag3.routing, { sent: ['__cflb'], received: ['__oailb'], cfRay: 'ws-ray-SJC' });

  // 4. Reused turn on thread 2 reflects the cookies sent at its WS handshake and its cf-ray
  const req4 = request({ 'thread-id': 'thr-ck-2' });
  await h.proxy.handle(req4, new ResponseSink(), toolBody({ stream: false }));
  assert.equal(sockets.length, 2);
  const diag4 = req4.events.findLast((e) => e.name === 'diag' && e.value.upstream).value.upstream;
  assert.deepEqual(diag4.routing, { sent: ['__cflb'], received: [], cfRay: 'ws-ray-SJC' });

  // 5. Fast tier isolation: priority request downgraded to default must not pollute priority scope
  const hFast = wsHarness({ WebSocketImpl: FakeWebSocket, settings: { serviceTierMode: 'fast' } });
  const reqFast1 = request({ 'thread-id': 'thr-fast-1' });
  await hFast.proxy.handle(reqFast1, new ResponseSink(), toolBody({ stream: false }));
  const diagFast1 = reqFast1.events.findLast((e) => e.name === 'diag' && e.value.upstream).value.upstream;
  assert.deepEqual(diagFast1.routing, { sent: [], received: ['__oailb'], cfRay: 'ws-ray-FAST1' });

  const reqFast2 = request({ 'thread-id': 'thr-fast-2' });
  await hFast.proxy.handle(reqFast2, new ResponseSink(), toolBody({ stream: false }));
  assert.equal(sockets[3].options.headers.cookie, undefined, 'downgraded default cookie must not be sent on next priority WS handshake');

  const reqFast3 = request({ 'thread-id': 'thr-fast-3' });
  await hFast.proxy.handle(reqFast3, new ResponseSink(), toolBody({ stream: false }));
  assert.equal(sockets[4].options.headers.cookie, '__oailb=ws-real-fast');

  // 6. fastCheck neither sends nor mutates the account's WS routing cookies
  const reqProbe = request();
  await hFast.proxy.checkFast(reqProbe, new ResponseSink(), hFast.account.id, 'gpt-6.1-sol');
  assert.equal(sockets[5].options.headers.cookie, undefined);
  assert.equal(hFast.proxy.routingCookies.get(`${hFast.account.id}\0direct\0priority`, 'https://chatgpt.com/backend-api/codex/responses').header, '__oailb=ws-real-fast');
  const diagProbe = reqProbe.events.findLast((e) => e.name === 'diag' && e.value.upstream).value.upstream;
  assert.equal(diagProbe.routing.cfRay, 'ws-ray-CHECK');
  assert.deepEqual(diagProbe.routing.received, []);

  h.proxy.closeSessions();
  hFast.proxy.closeSessions();
});

test('WebSocket handshake failure records cf-ray from error handshakeHeaders', async () => {
  const { FakeWebSocket } = createMockWebSocketClass({
    onConnect(ws) {
      const err = Object.assign(new Error('HTTP 503'), {
        upstreamStatus: 503,
        handshakeHeaders: { 'cf-ray': 'ws-err-NRT', 'retry-after': '12' },
      });
      ws.dispatchEvent(Object.assign(new Event('error'), { error: err, message: err.message }));
      return false;
    },
  });
  const h = wsHarness({ WebSocketImpl: FakeWebSocket });
  const req = request({ 'thread-id': 'thr-ws-err-ray' });
  await assert.rejects(
    h.proxy.handle(req, new ResponseSink(), toolBody({ stream: false })),
    (err) => err.status === 503,
  );
  const diag = req.events.findLast((e) => e.name === 'diag' && e.value.upstream).value.upstream;
  assert.equal(diag.routing.cfRay, 'ws-err-NRT');
  assert.equal(diag.retryAfter, '12');
});

test('non_codex mode preserves official client originator header in WS handshake and client_metadata while rejecting non-official values', async () => {
  const { FakeWebSocket, sockets } = createMockWebSocketClass({
    onSend(ws) {
      for (const ev of completedEvents('resp_orig', 'default', 'ok')) {
        queueMicrotask(() => ws.emitJson(ev));
      }
    },
  });
  const desktopUa = 'Codex Desktop/0.180.0-alpha.5.1 (Windows 10.0.26300; x86_64) unknown (Codex Desktop; 26.1218.102019)';

  // 1. Official Codex originator header is preserved in non_codex mode
  const hNonCodex = wsHarness({ WebSocketImpl: FakeWebSocket, settings: { userAgentMode: 'non_codex' } });
  await hNonCodex.proxy.handle(
    request({
      'thread-id': 'thr-orig-1',
      'user-agent': desktopUa,
      originator: 'codex_chatgpt_desktop',
    }),
    new ResponseSink(),
    toolBody({ stream: false }),
  );
  assert.equal(sockets[0].options.headers['user-agent'], desktopUa);
  assert.equal(sockets[0].options.headers.originator, 'codex_chatgpt_desktop');
  assert.equal(sockets[0].options.headers.version, '0.180.0-alpha.5.1');
  assert.equal(sockets[0].sent[0].client_metadata.originator, 'codex_chatgpt_desktop');

  // 2. Non-official or gateway-internal originator falls back to UA prefix in non_codex mode
  for (const [idx, badOriginator] of ['third_party_bot', 'codex_local_gateway'].entries()) {
    await hNonCodex.proxy.handle(
      request({
        'thread-id': `thr-orig-bad-${idx}`,
        'user-agent': desktopUa,
        originator: badOriginator,
      }),
      new ResponseSink(),
      toolBody({ stream: false }),
    );
    assert.equal(sockets[idx + 1].options.headers.originator, 'Codex Desktop');
    assert.equal(sockets[idx + 1].sent[0].client_metadata.originator, 'Codex Desktop');
  }

  // 3. always mode still overrides originator to codex_cli_rs
  const hAlways = wsHarness({ WebSocketImpl: FakeWebSocket, settings: { userAgentMode: 'always' } });
  await hAlways.proxy.handle(
    request({
      'thread-id': 'thr-orig-always',
      'user-agent': desktopUa,
      originator: 'codex_chatgpt_desktop',
    }),
    new ResponseSink(),
    toolBody({ stream: false }),
  );
  assert.equal(sockets[3].options.headers.originator, 'codex_cli_rs');
  assert.equal(sockets[3].options.headers.version, '0.170.0');
  assert.equal(sockets[3].sent[0].client_metadata.originator, 'codex_cli_rs');

  hNonCodex.proxy.closeSessions();
  hAlways.proxy.closeSessions();
});

const loggedModel = (req) => ({
  resolved: req.events.findLast((e) => e.name === 'resolvedModel')?.value,
  reported: req.events.findLast((e) => e.name === 'diag' && e.value.upstream)?.value.upstream.serverModel,
});

test('the log records the model reported by openai-model instead of the echoed response.model', async () => {
  const metadata = (headers) => ({ type: 'response.metadata', headers });
  for (const [name, handshake, event, reported] of [
    ['handshake header', { 'openai-model': 'gpt-5.2' }, null, 'gpt-5.2'],
    ['event header overrides the handshake', { 'openai-model': 'gpt-6.1-sol' }, metadata({ 'openai-model': 'gpt-5.2' }), 'gpt-5.2'],
    ['x-openai-model alias', {}, metadata({ 'X-OpenAI-Model': 'gpt-5.2' }), 'gpt-5.2'],
    ['not reported', {}, null, null],
  ]) {
    const { FakeWebSocket } = createMockWebSocketClass({
      onConnect: (ws) => { ws.handshakeHeaders = handshake; },
      onSend: (ws) => { for (const ev of [...(event ? [event] : []), ...completedEvents()]) queueMicrotask(() => ws.emitJson(ev)); },
    });
    const h = wsHarness({ WebSocketImpl: FakeWebSocket });
    const req = request({ 'thread-id': 'thread-reroute' });
    const res = new ResponseSink();
    await h.proxy.handle(req, res, toolBody({ stream: false }));
    assert.deepEqual(loggedModel(req), { resolved: reported ?? 'gpt-6.1-sol', reported }, name);
    assert.equal(res.json.model, 'gpt-6.1-sol', `${name}: the reply itself is unchanged`);
    h.proxy.closeSessions();
  }
});

test('a pooled connection only vouches for the model it was opened with', async () => {
  const { FakeWebSocket, sockets } = createMockWebSocketClass({
    onConnect: (ws) => { ws.handshakeHeaders = { 'openai-model': 'gpt-5.2' }; },
    onSend: (ws) => { for (const ev of completedEvents()) queueMicrotask(() => ws.emitJson(ev)); },
  });
  const h = wsHarness({ WebSocketImpl: FakeWebSocket });
  const seen = [];
  for (const model of ['gpt-6.1-sol', 'gpt-6-luna', 'gpt-6.1-sol']) {
    const req = request({ 'thread-id': 'thread-pooled-model' });
    await h.proxy.handle(req, new ResponseSink(), toolBody({ model, stream: false }));
    seen.push(loggedModel(req).reported);
  }
  assert.equal(sockets.length, 1);
  assert.deepEqual(seen, ['gpt-5.2', null, 'gpt-5.2']);
  h.proxy.closeSessions();
});

test('the HTTP transport records openai-model from the response headers', async () => {
  const h = wsHarness({
    settings: { responsesTransport: 'http' },
    fetchImpl: () => sseResponse(completedEvents('resp_http_model', 'default'), { 'openai-model': 'gpt-5.2' }),
  });
  const req = request();
  await h.proxy.handle(req, new ResponseSink(), toolBody({ stream: true }));
  assert.deepEqual(loggedModel(req), { resolved: 'gpt-5.2', reported: 'gpt-5.2' });
});
