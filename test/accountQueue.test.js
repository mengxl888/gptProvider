import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AccountQueue } from '../src/codex/accountQueue.js';
import { AccountManager } from '../src/codex/accounts.js';
import { runWithFailover } from '../src/failover.js';
import { Store } from '../src/store.js';

const queue = (limits, options = {}) => new AccountQueue({ maxConcurrent: () => limits.maxConcurrent, maxPerMinute: () => limits.perMinute, ...options });
test('two concurrent slots by default; the third fails immediately and a released slot is reusable', () => {
  const q = queue({});
  const slots = Array.from({ length: 2 }, () => q.acquire('a'));
  assert.deepEqual(q.blocked('a'), { limit: 'concurrent', retryAfterMs: null });
  assert.throws(() => q.acquire('a'), { status: 503, code: 'account_busy', limit: 'concurrent' });
  assert.deepEqual(q.snapshot('a'), { active: 2, subagentActive: 0, recent: 2, queued: 0 });
  q.acquire('b').release();
  slots[0].release();
  slots[0].release();
  assert.equal(q.snapshot('a').active, 1);
  assert.equal(q.blocked('a'), null);
  q.acquire('a').release();
});

test('zero limits allow all starts, and new limits take effect on the next request', () => {
  const limits = { maxConcurrent: 0, perMinute: 0 };
  const q = queue(limits);
  const slots = Array.from({ length: 50 }, () => q.acquire('a'));
  limits.maxConcurrent = 50;
  assert.throws(() => q.acquire('a'), { code: 'account_busy', limit: 'concurrent' });
  slots[0].release();
  q.acquire('a').release();
  limits.perMinute = 10;
  assert.throws(() => q.acquire('a'), { code: 'account_busy', limit: 'per_minute' });
});

test('the per-minute limit is a sliding 60 second window and tells the client when to retry', () => {
  let now = 1_000_000;
  const q = queue({ maxConcurrent: 0, perMinute: 2 }, { now: () => now });
  q.acquire('a').release();
  now += 20_000;
  q.acquire('a').release();
  now += 10_000;
  assert.deepEqual(q.blocked('a'), { limit: 'per_minute', retryAfterMs: 30_000 });
  assert.throws(() => q.acquire('a'), (err) => err.code === 'account_busy' && err.limit === 'per_minute' && err.retryAfter === 30);
  assert.equal(q.snapshot('a').recent, 2);
  q.acquire('b').release();
  now += 30_000;
  assert.equal(q.snapshot('a').recent, 1);
  q.acquire('a').release();
  assert.throws(() => q.acquire('a'), { limit: 'per_minute' });
});

test('exempt subagent streams skip the concurrency limit but still count toward the per-minute limit', () => {
  const q = queue({ maxConcurrent: 1, perMinute: 3 });
  q.acquire('a');
  assert.equal(q.blocked('a', { limitExempt: true }), null);
  q.acquire('a', { limitExempt: true });
  q.acquire('a', { limitExempt: true });
  assert.deepEqual(q.snapshot('a'), { active: 1, subagentActive: 2, recent: 3, queued: 0 });
  assert.throws(() => q.acquire('a', { limitExempt: true }), { limit: 'per_minute' });
});

// ---- 和账号选择、失败转发一起：每次尝试结束都归还位置 ----

function setup(t, settings = {}, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-queue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const accounts = ['a', 'b'].map((id) => ({ id, status: 'ready', planType: 'pro', email: `${id}@example.invalid` }));
  const data = { activeAccountId: 'a', settings: { accountStrategy: 'active', accountRetry: true, accountMaxConcurrent: 1, ...settings }, accounts };
  const store = { data, getAccount: (id) => data.accounts.find((a) => a.id === id) || null, save() {} };
  const manager = new AccountManager({ store, dataDir: dir, cmd: null, featureNames: [], ...options });
  return { manager, data };
}

function request() {
  const diag = [];
  const req = { headers: {}, log: { account() {}, diag: (patch) => diag.push(patch), fallback() {} } };
  const res = new EventEmitter();
  Object.assign(res, { destroyed: false, headersSent: false, getHeaderNames: () => [], removeHeader() {} });
  return { req, res, diag };
}

test('a busy explicitly selected account fails without falling back to the active account', async (t) => {
  const { manager, data } = setup(t);
  const first = request();
  const second = request();
  assert.equal((await manager.reserveAccount({ ...first, accountId: 'b' })).id, 'b');
  await assert.rejects(manager.reserveAccount({ ...second, accountId: 'b' }), { code: 'account_busy' });
  assert.equal(manager.queue.snapshot('a').active, 0);
  first.res.emit('close');
  assert.equal((await manager.reserveAccount({ ...second, accountId: 'b' })).id, 'b');
  second.res.emit('close');
  await assert.rejects(manager.reserveAccount({ ...request(), accountId: 'missing' }), { code: 'account_not_found' });
  data.accounts.find((account) => account.id === 'b').enabled = false;
  await assert.rejects(manager.reserveAccount({ ...request(), accountId: 'b' }), { code: 'account_not_ready' });
});

test('a full current account hands new requests to an account with room, without a failed attempt', async (t) => {
  const { manager, data } = setup(t, { accountMaxConcurrent: 2, accountRetry: false });
  const active = Array.from({ length: 2 }, request);
  for (const r of active) assert.equal((await manager.reserveAccount(r)).id, 'a');
  const spill = request();
  let attempts = 0;
  const handle = () => { attempts++; return manager.reserveAccount({ ...spill, retry: spill.req.accountRetry }); };
  const picked = await runWithFailover({ ...spill, accounts: manager, settings: data.settings, upstreams: [], handle });
  assert.equal(picked.id, 'b');
  assert.equal(attempts, 1, 'the busy account is skipped up front, not tried and failed');
  assert.deepEqual(spill.diag.find((d) => d.accountLimitSkipped), { accountLimitSkipped: { account: 'a@example.invalid', limit: 'concurrent' } });

  // 两个账号都满了：仍记在当前账号上报繁忙，不换到同样满了的账号
  const others = [request(), request()];
  for (const r of others) assert.equal((await manager.reserveAccount(r)).id, 'b');
  const busy = request();
  await assert.rejects(runWithFailover({
    ...busy, accounts: manager, settings: { ...data.settings, accountRetry: true }, upstreams: [],
    handle: () => manager.reserveAccount({ ...busy, retry: busy.req.accountRetry }),
  }), { status: 503, code: 'account_busy', limit: 'concurrent' });
  assert.equal(busy.diag.at(-1).accountLimit, 'concurrent');
  assert.equal(busy.req.accountRetry.current, 'a');
  assert.deepEqual(manager.queue.snapshot('a'), { active: 2, subagentActive: 0, recent: 2, queued: 0 });
  for (const r of [...active, spill, ...others]) r.res.emit('close');
  assert.equal(manager.queue.snapshot('b').active, 0);
});

test('accounts over the per-minute limit are skipped too, and the last error carries Retry-After', async (t) => {
  const { manager } = setup(t, { accountMaxConcurrent: 0, accountMaxRequestsPerMinute: 2 });
  const used = [];
  for (let i = 0; i < 4; i++) {
    const r = request();
    used.push((await manager.reserveAccount(r)).id);
    r.res.emit('close');
  }
  assert.deepEqual(used, ['a', 'a', 'b', 'b']);
  const r = request();
  await assert.rejects(manager.reserveAccount(r), (err) => err.limit === 'per_minute' && err.retryAfter >= 1 && err.retryAfter <= 60);
  assert.equal(manager.list().find((a) => a.id === 'a').limited, 'per_minute');
});

test('a backup model retry on the same account does not wait for its own slot', async (t) => {
  const { manager } = setup(t, { modelFallback: true, fallbackModels: ['gpt-backup'] });
  const { req, res } = request();
  const used = [];
  const result = await runWithFailover({
    req, res, accounts: manager, settings: manager.store.data.settings, upstreams: [],
    backupModels: () => ['gpt-backup'],
    handle: async (model) => {
      const account = await manager.reserveAccount({ retry: req.accountRetry, req, res });
      used.push(`${account.id}:${model || 'requested'}:${manager.queue.snapshot(account.id).active}`);
      if (!model) throw Object.assign(new Error('overloaded'), { status: 503, code: 'server_is_overloaded' });
      return 'ok';
    },
  });
  assert.equal(result, 'ok');
  assert.deepEqual(used, ['a:requested:1', 'a:gpt-backup:1']);
  assert.equal(manager.queue.snapshot('a').active, 0);
});

test('switching accounts returns the failed account slot first', async (t) => {
  const { manager } = setup(t);
  const { req, res } = request();
  const seen = [];
  await runWithFailover({
    req, res, accounts: manager, settings: manager.store.data.settings, upstreams: [],
    handle: async () => {
      const account = await manager.reserveAccount({ retry: req.accountRetry, req, res });
      seen.push([account.id, manager.queue.snapshot('a').active, manager.queue.snapshot('b').active]);
      if (account.id === 'a') throw Object.assign(new Error('limited'), { status: 429, code: 'rate_limit_exceeded' });
    },
  });
  assert.deepEqual(seen, [['a', 1, 0], ['b', 0, 1]]);
});

test('a slot taken outside the failover loop is returned when the response closes', async (t) => {
  const { manager } = setup(t);
  const { req, res } = request();
  await manager.reserveAccount({ req, res });
  assert.equal(manager.queue.snapshot('a').active, 1);
  res.emit('close');
  assert.equal(manager.queue.snapshot('a').active, 0);
});

test('an already disconnected client does not take a slot', async (t) => {
  const { manager } = setup(t);
  const closed = request();
  closed.res.destroyed = true;
  await assert.rejects(manager.reserveAccount(closed), { aborted: true });
  assert.deepEqual(manager.queue.snapshot('a'), { active: 0, subagentActive: 0, recent: 0, queued: 0 });
});

test('exempt subagent streams stay observable but do not consume main capacity', async (t) => {
  const { manager } = setup(t);
  const main = request();
  const sub = request();
  await manager.reserveAccount(main);
  assert.equal((await manager.reserveAccount({ ...sub, limitExempt: true })).id, 'a');
  assert.deepEqual(manager.queue.snapshot('a'), { active: 1, subagentActive: 1, recent: 2, queued: 0 });
  assert.deepEqual(sub.diag.at(-1), { accountLimitExempt: 'subagent' });
  // 当前账号的并发满了：下一个受限请求改用 b；b 也满了才报繁忙
  const spill = request();
  assert.equal((await manager.reserveAccount(spill)).id, 'b');
  await assert.rejects(manager.reserveAccount(request()), { limit: 'concurrent' });

  main.res.emit('close');
  const nextMain = request();
  assert.equal((await manager.reserveAccount(nextMain)).id, 'a');
  assert.equal(manager.queue.snapshot('a').active, 1);
  for (const r of [nextMain, sub, spill]) r.res.emit('close');
  assert.deepEqual(manager.queue.snapshot('a'), { active: 0, subagentActive: 0, recent: 3, queued: 0 });
});

test('released slots are immediately reusable even when a legacy minute limit is configured', async (t) => {
  const { manager } = setup(t, { accountMaxPerMinute: 1 });
  for (let i = 0; i < 8; i++) {
    const turn = request();
    assert.equal((await manager.reserveAccount(turn)).id, 'a');
    turn.res.emit('close');
  }
  assert.equal(manager.queue.snapshot('a').active, 0);
});

test('retrying on another account is skipped when every other account is at its limit', async (t) => {
  const { manager } = setup(t);
  const holder = request();
  assert.equal((await manager.reserveAccount({ ...holder, accountId: 'b' })).id, 'b');
  const { req, res } = request();
  const seen = [];
  await assert.rejects(runWithFailover({
    req, res, accounts: manager, settings: manager.store.data.settings, upstreams: [],
    handle: async () => {
      const account = await manager.reserveAccount({ retry: req.accountRetry, req, res });
      seen.push(account.id);
      throw Object.assign(new Error('limited'), { status: 429, code: 'rate_limit_exceeded' });
    },
  }), { status: 429 });
  assert.deepEqual(seen, ['a'], 'b is full, so the request is not moved there just to be refused');
  holder.res.emit('close');
});

test('subagent exemptions are only enabled by explicitly opting a Codex Key in', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const { record } = store.createApiKey({ trustedSubagents: 'true' });
  assert.equal(record.trustedSubagents, false);
  assert.equal(store.updateApiKey(record.id, { trustedSubagents: true }).trustedSubagents, true);
  assert.equal(new Store(dir).data.apiKeys[0].trustedSubagents, true);
  assert.equal(store.updateApiKey(record.id, { channel: 'openai' }).trustedSubagents, false);
  assert.equal(store.createApiKey({ channel: 'openai', trustedSubagents: true }).record.trustedSubagents, false);
});

test('the old default of 6 concurrent streams migrates to 2 once; custom values and later choices are kept', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-limits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'store.json');
  fs.writeFileSync(file, JSON.stringify({ settings: { accountMaxConcurrent: 6 } }));
  const store = new Store(dir);
  assert.equal(store.data.settings.accountMaxConcurrent, 2);
  assert.equal(store.data.settings.accountMaxRequestsPerMinute, 30);
  store.data.settings.accountMaxConcurrent = 6;
  store.save();
  assert.equal(new Store(dir).data.settings.accountMaxConcurrent, 6, 'set back to 6 by hand after the upgrade');
  fs.writeFileSync(file, JSON.stringify({ settings: { accountMaxConcurrent: 1 } }));
  assert.equal(new Store(dir).data.settings.accountMaxConcurrent, 1);
});

test('deleting an API key or an account drops its key-to-account bindings', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'key-bindings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const { record: k1 } = store.createApiKey({});
  const { record: k2 } = store.createApiKey({});
  store.data.accounts.push({ id: 'a' }, { id: 'b' });
  store.data.keyAccountBindings = { [k1.id]: { accountId: 'a' }, [k2.id]: { accountId: 'b' } };
  store.deleteApiKey(k1.id);
  assert.deepEqual(Object.keys(store.data.keyAccountBindings), [k2.id]);
  store.removeAccount('b');
  assert.deepEqual(store.data.keyAccountBindings, {});
});

// ---- 进行中的会话在原账号等空位，不换号 ----

test('waiting sessions get freed slots in order and ahead of new requests', async () => {
  const q = queue({ maxConcurrent: 1, perMinute: 0 });
  const held = q.acquire('a');
  const order = [];
  const [first, second] = ['first', 'second'].map((name) => q.wait('a', { timeoutMs: 1000 }).then((slot) => { order.push(name); return slot; }));
  assert.equal(q.snapshot('a').queued, 2);
  held.release();
  assert.throws(() => q.acquire('a'), { code: 'account_busy', limit: 'concurrent' });
  (await first).release();
  (await second).release();
  assert.deepEqual(order, ['first', 'second']);
  assert.deepEqual(q.snapshot('a'), { active: 0, subagentActive: 0, recent: 3, queued: 0 });
});

test('waiting ends on timeout or cancellation without leaking a slot', async () => {
  const q = queue({ maxConcurrent: 1, perMinute: 0 });
  const held = q.acquire('a');
  await assert.rejects(q.wait('a', { timeoutMs: 10 }), { status: 503, code: 'account_busy', limit: 'concurrent' });
  const controller = new AbortController();
  const cancelled = q.wait('a', { timeoutMs: 1000, signal: controller.signal });
  controller.abort(new Error('gone'));
  await assert.rejects(cancelled, /gone/);
  held.release();
  assert.deepEqual(q.snapshot('a'), { active: 0, subagentActive: 0, recent: 1, queued: 0 });
});

test('waiting also covers the per-minute window and limits raised in the settings', async () => {
  let now = 1_000_000;
  const limits = { maxConcurrent: 1, perMinute: 1 };
  const q = queue(limits, { now: () => now });
  q.acquire('a').release();
  const waiting = q.wait('a', { timeoutMs: 5000 });
  assert.equal(q.blocked('a').limit, 'per_minute');
  now += 60_000;
  assert.equal(q.blocked('a').limit, 'concurrent', 'the waiting session took the slot first');
  const slot = await waiting;
  limits.perMinute = 0;
  const raised = q.wait('a', { timeoutMs: 5000 });
  limits.maxConcurrent = 2;
  (await raised).release();
  slot.release();
  assert.equal(q.snapshot('a').active, 0);
});

async function runningSession(t, settings, options) {
  const { manager, data } = setup(t, { accountStrategy: 'weighted', ...settings }, options);
  const main = request();
  const home = (await manager.reserveAccount({ ...main, affinityKey: 's' })).id;
  return { manager, data, main, home };
}

test('a running session waits for its own full account while new sessions use the free one', async (t) => {
  const { manager, main, home } = await runningSession(t);
  const sub = request();
  let picked = null;
  const pending = manager.reserveAccount({ ...sub, affinityKey: 's' }).then((account) => { picked = account.id; });
  const fresh = request();
  assert.notEqual((await manager.reserveAccount({ ...fresh, affinityKey: 'other' })).id, home);
  assert.equal(picked, null);
  main.res.emit('close');
  await pending;
  assert.equal(picked, home);
  const { accountWait } = sub.diag.find((d) => d.accountWait);
  assert.equal(accountWait.limit, 'concurrent');
  assert.ok(accountWait.ms >= 0);
  assert.equal(manager.queue.snapshot(home).active, 1);
  for (const r of [sub, fresh]) r.res.emit('close');
  assert.equal(manager.queue.snapshot(home).active, 0);
});

test('a session that gets no slot in time reports busy without moving, even with account retry on', async (t) => {
  const { manager, data, home } = await runningSession(t, { accountRetry: true, upstreamFallback: true }, { sessionWaitMs: 20 });
  const next = request();
  const run = (upstreams) => runWithFailover({
    ...next, accounts: manager, settings: data.settings, upstreams, upstream: () => 'api',
    handle: () => manager.reserveAccount({ ...next, affinityKey: 's', retry: next.req.accountRetry }),
  });
  await assert.rejects(run([]), { status: 503, code: 'account_busy', limit: 'concurrent', message: /没有空位/ });
  assert.equal(await run([{ enabled: true }]), 'api');
  assert.deepEqual(manager.queue.snapshot(home), { active: 1, subagentActive: 0, recent: 1, queued: 0 });
  assert.equal(manager.queue.snapshot(home === 'a' ? 'b' : 'a').recent, 0);
});

test('a client that disconnects while its session waits leaves the queue', async (t) => {
  const { manager, main, home } = await runningSession(t);
  const gone = request();
  const pending = manager.reserveAccount({ ...gone, affinityKey: 's' });
  gone.res.emit('close');
  await assert.rejects(pending, { aborted: true, status: 499 });
  main.res.emit('close');
  assert.deepEqual(manager.queue.snapshot(home), { active: 0, subagentActive: 0, recent: 1, queued: 0 });
});

test('a session moves on and returns its slot when the account starts cooling during the wait', async (t) => {
  const { manager, main, home } = await runningSession(t);
  const next = request();
  const pending = manager.reserveAccount({ ...next, affinityKey: 's' });
  manager.observeAttempt({ id: home, ok: false, status: 429, code: 'rate_limit_exceeded', retryAfter: '30' });
  main.res.emit('close');
  const moved = (await pending).id;
  assert.notEqual(moved, home);
  assert.equal(manager.queue.snapshot(home).active, 0);
  assert.equal(manager.queue.snapshot(moved).active, 1);
});

test('an overloaded session retries on its own account even if another session took the slot meanwhile', async (t) => {
  const { manager, data } = setup(t, { accountStrategy: 'weighted', accountRetry: true });
  const { req, res } = request();
  const seen = [];
  let other;
  await runWithFailover({
    req, res, accounts: manager, settings: data.settings, upstreams: [], retryOverloadInPlace: true,
    handle: async () => {
      if (other) setTimeout(async () => (await other).release(), 20);
      const account = await manager.reserveAccount({ affinityKey: 's', retry: req.accountRetry, req, res });
      seen.push(account.id);
      if (other) return;
      other = manager.queue.wait(account.id, { timeoutMs: 5000 });
      throw Object.assign(new Error('overloaded'), { status: 503, code: 'server_is_overloaded' });
    },
  });
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1]);
});

test('a per-minute window that opens right at the deadline admits the waiting session', async () => {
  let now = 1_000_000;
  const q = queue({ maxConcurrent: 0, perMinute: 1 }, { now: () => now });
  q.acquire('a').release();
  const waiting = q.wait('a', { timeoutMs: 10 });
  now += 60_000;
  (await waiting).release();
  assert.deepEqual(q.snapshot('a'), { active: 0, subagentActive: 0, recent: 1, queued: 0 });
});
