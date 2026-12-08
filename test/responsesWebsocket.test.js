import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import test from 'node:test';

import { handleAdmin } from '../src/admin/routes.js';
import { CodexResponsesProxy } from '../src/codex/responsesProxy.js';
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

test('WebSocket handshake failure and websocket_connection_limit_reached automatically fall back to HTTP SSE and cache turn-state', async () => {
  const { FakeWebSocket } = createMockWebSocketClass({
    onConnect(ws) {
      ws.dispatchEvent(Object.assign(new Event('error'), { message: '426 Upgrade Required' }));
      return false;
    },
  });
  const h = wsHarness({
    WebSocketImpl: FakeWebSocket,
    fetchImpl: async () => sseResponse(completedEvents('resp_http_fb', 'default', 'via-http'), { 'x-codex-turn-state': 'turn-state-xyz' }),
  });

  const req1 = request({ 'thread-id': 'thread-fb' });
  const res1 = new ResponseSink();
  await h.proxy.handle(req1, res1, toolBody({ stream: false }));
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(res1.json.id, 'resp_http_fb');
  const diag1 = req1.events.find((e) => e.name === 'diag' && e.value.upstream)?.value.upstream;
  assert.equal(diag1.transport, 'http');
  assert.match(diag1.wsFallback, /426 Upgrade Required/);

  // 下一次同线程请求自动带上缓存的 x-codex-turn-state
  const req2 = request({ 'thread-id': 'thread-fb' });
  await h.proxy.handle(req2, new ResponseSink(), toolBody({ stream: false }));
  assert.equal(h.fetchCalls[1][1].headers['x-codex-turn-state'], 'turn-state-xyz');

  // websocket_connection_limit_reached 也自动回退到 HTTP SSE
  const limitWs = createMockWebSocketClass({
    onSend(ws) {
      queueMicrotask(() => ws.emitJson({ type: 'error', error: { code: 'websocket_connection_limit_reached', message: 'too many ws connections' } }));
    },
  });
  const h2 = wsHarness({ WebSocketImpl: limitWs.FakeWebSocket });
  const resLimit = new ResponseSink();
  await h2.proxy.handle(request({ 'thread-id': 'thread-limit' }), resLimit, toolBody({ stream: false }));
  assert.equal(h2.fetchCalls.length, 1);
  assert.equal(resLimit.json.id, 'resp_http_1');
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
