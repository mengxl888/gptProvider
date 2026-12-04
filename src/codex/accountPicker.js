// 多账号调用策略（「账号」页设置）：
//   active   只用「当前使用」的账号（默认，和以前一样）
//   even     平均轮询：参与轮询的账号轮流分摊
//   weighted 按权重：权重越高分到的请求越多，比例等于权重之比
//   api_key  按 Key 分配：每个 API Key 固定用一个账号，各账号分到的 Key 数按权重均分（权重相同就是平均分），见 KeyBindings
// 权重 0 的账号不参与轮询；没登录好、手动停用的账号跳过；Codex 额度用满的账号在还有别的账号可用时跳过，
// 开启「额度用完自动停用」（pauseExhausted）时一律跳过，额度重置后自动恢复。
// 带会话标识的请求（Codex 的 prompt_cache_key、session_id 等）同一会话固定落在同一个账号：
// 账号上游的提示词缓存才能命中，加密推理也不会被送到别的账号；不同会话再按策略分摊。
// hasRoom(id) 说账号还有没有限额余量（并发、每分钟次数，见 accountQueue.js）：满了的账号先让给别的账号，
// 会话和 Key 只是临时借用下一个固定的候选账号，不会因此在账号间来回跳；都满了才照常选，由限额报繁忙。

import crypto from 'node:crypto';

export const STRATEGIES = ['active', 'even', 'weighted', 'api_key'];
export const DEFAULT_WEIGHT = 1;
export const MAX_WEIGHT = 100;

export function accountWeight(account) {
  const w = account?.weight;
  return Number.isInteger(w) && w >= 0 && w <= MAX_WEIGHT ? w : DEFAULT_WEIGHT;
}

// 只看 Codex 主额度（生图额度用满不影响对话）；resetsAt 是秒级时间戳。
export function limitExhausted(account, now = Date.now()) {
  return (topLimitWindow(account, now)?.usedPercent ?? 0) >= 100;
}

// Codex 主额度里已用比例最高的窗口（primary / secondary），已经过了重置时间的不算；没有额度信息时为 null。
export function topLimitWindow(account, now = Date.now()) {
  const snap = account?.rateLimitsByLimitId?.codex || account?.rateLimits;
  return [snap?.primary, snap?.secondary]
    .filter((w) => w && Number.isFinite(w.usedPercent) && (!w.resetsAt || w.resetsAt * 1000 > now))
    .reduce((top, w) => (!top || w.usedPercent > top.usedPercent ? w : top), null);
}

// 账号能不能接请求：已登录、没有手动停用；pauseExhausted 时额度用满的也不能用。
export function accountUsable(account, { pauseExhausted = false, now = Date.now() } = {}) {
  return account?.status === 'ready' && account.enabled !== false && !(pauseExhausted && limitExhausted(account, now));
}

// 同一会话的请求都带着同一个标识：Responses 的 prompt_cache_key，或 Codex 发的会话请求头。
export function affinityKey(body, headers = {}) {
  const value = body?.prompt_cache_key || headers.session_id || headers['session-id']
    || headers.conversation_id || headers['thread-id'];
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 256) : null;
}

export class AccountPicker {
  #current = new Map();

  // 返回选中的账号；没有可参与轮询的账号时返回 null，由调用方退回到当前账号。
  // note 是可选的输出：首选账号（会话 / Key 固定的账号）因为限额满了被跳过时记下 note.skipped = 账号 id。
  pick(accounts, {
    strategy, filter = () => true, affinityKey: key = null, apiKeyId = null, bindings = null,
    pauseExhausted = false, now = Date.now(), hasRoom = () => true, note = null,
  }) {
    const general = accounts.filter((a) => accountUsable(a, { pauseExhausted, now }) && accountWeight(a) > 0);
    let pool = general.filter(filter);
    const fresh = pool.filter((a) => !limitExhausted(a, now));
    if (fresh.length) pool = fresh;
    if (!pool.length) return null;
    if (strategy === 'api_key' && apiKeyId && bindings) return bindings.pick(apiKeyId, { pool, general, hasRoom, now, note });
    const weightOf = strategy === 'even' ? () => 1 : accountWeight;
    if (key) return firstWithRoom(rendezvousRank(pool, key, weightOf), hasRoom, note);
    const open = pool.filter((a) => hasRoom(a.id));
    return this.#smooth(open.length ? open : pool, weightOf);
  }

  // 平滑加权轮询（nginx 的算法）：一轮里每个账号被选中的次数等于权重，且尽量交错开。
  // 平均轮询就是权重都为 1；按账号记账，可选的账号临时变少（满了、要生图、重试）时其余账号仍然轮流分摊。
  #smooth(pool, weightOf) {
    let total = 0;
    let best = null;
    for (const a of pool) {
      const w = weightOf(a);
      this.#current.set(a.id, (this.#current.get(a.id) || 0) + w);
      total += w;
      if (!best || this.#current.get(a.id) > this.#current.get(best.id)) best = a;
    }
    this.#current.set(best.id, this.#current.get(best.id) - total);
    return best;
  }
}

// 按 Key 分配（api_key 策略）的绑定表，存在 store.data.keyAccountBindings：{ [apiKeyId]: { accountId, boundAt, usedAt } }，重启不变。
//   - 新 Key 绑到「绑定的活跃 Key 数 ÷ 权重」最小的账号，权重相同就是平均分；活跃指最近 ACTIVE_KEY_MS 内用过。
//   - 绑定的账号停用、额度用完自动停用、登录失效、权重改成 0 或被删除时，改绑到最空的账号。
//   - 只是这次请求用不了它（限额满了、要生图但它是 Free 套餐、重试时已经失败过、额度用满但没开自动停用）时，
//     临时借用按 Key 固定排序的下一个账号，不改绑定，恢复后自动回来。
//   - Key 空闲超过 REBALANCE_IDLE_MS（上游的提示词缓存早已过期）后再来请求，别的账号更空时才挪过去，
//     补回账号恢复或新增账号后的不均；连续使用中的 Key 不会被挪动。
export const ACTIVE_KEY_MS = 24 * 3600_000;
export const REBALANCE_IDLE_MS = 3600_000;
const USED_AT_SAVE_MS = 60_000;

export class KeyBindings {
  constructor(store) {
    this.store = store;
  }

  get #map() {
    return (this.store.data.keyAccountBindings ||= {});
  }

  accountOf(apiKeyId) {
    return this.#map[apiKeyId]?.accountId ?? null;
  }

  // 每个账号绑定的活跃 Key 数（不含 except）；已删除的 Key 不算。
  loads({ except = null, now = Date.now() } = {}) {
    const keys = Array.isArray(this.store.data.apiKeys) ? new Set(this.store.data.apiKeys.map((k) => k.id)) : null;
    const loads = new Map();
    for (const [keyId, binding] of Object.entries(this.#map)) {
      if (keyId === except || (keys && !keys.has(keyId)) || !binding?.accountId) continue;
      if (now - (binding.usedAt || 0) >= ACTIVE_KEY_MS) continue;
      loads.set(binding.accountId, (loads.get(binding.accountId) || 0) + 1);
    }
    return loads;
  }

  // pool：这次请求能用的账号；general：不看这次请求的要求、能接请求的账号（判断绑定是否失效用）。
  pick(apiKeyId, { pool, general = pool, hasRoom = () => true, now = Date.now(), note = null }) {
    if (!pool.length) return null;
    const map = this.#map;
    const binding = map[apiKeyId];
    const loads = this.loads({ except: apiKeyId, now });
    const score = (a) => ((loads.get(a.id) || 0) + 1) / accountWeight(a);
    const lightest = (list) => list.reduce((best, a) => (!best || score(a) < score(best) ? a : best), null);

    let home = binding ? general.find((a) => a.id === binding.accountId) || null : null;
    if (home && now - (binding.usedAt || 0) >= REBALANCE_IDLE_MS) {
      const best = lightest(pool);
      if (best && score(best) < score(home)) home = best;
    }
    home ||= lightest(pool);

    if (!binding || binding.accountId !== home.id) {
      map[apiKeyId] = { accountId: home.id, boundAt: new Date(now).toISOString(), usedAt: now };
      this.store.save();
    } else {
      const stale = now - (binding.usedAt || 0) >= USED_AT_SAVE_MS;
      binding.usedAt = now;
      if (stale) this.store.save();
    }

    if (pool.includes(home)) {
      if (hasRoom(home.id)) return home;
      if (note) note.skipped = home.id;
    }
    const ranked = rendezvousRank(pool.filter((a) => a !== home), apiKeyId, accountWeight);
    return ranked.find((a) => hasRoom(a.id)) || (pool.includes(home) ? home : ranked[0]);
  }
}

// 会话固定：排第一的账号满了就顺延到下一个（顺序对同一个 key 是固定的）；都满了仍返回第一个，由限额报繁忙。
function firstWithRoom(ranked, hasRoom, note) {
  const found = ranked.find((a) => hasRoom(a.id));
  if (found && found !== ranked[0] && note) note.skipped = ranked[0].id;
  return found || ranked[0];
}

// 加权最高随机权重哈希，按得分从高到低排序：同一个 key 总是同一个顺序，各账号排第一的概率与权重成正比；
// 账号增减时只有原本落在变动账号上的会话会换账号。
export function rendezvousRank(pool, key, weightOf = () => 1) {
  return pool
    .map((a) => {
      const hash = crypto.createHash('sha256').update(`${key}\0${a.id}`).digest();
      const u = (hash.readUIntBE(0, 6) + 1) / (2 ** 48 + 1);
      return { a, score: weightOf(a) / -Math.log(u) };
    })
    .sort((x, y) => y.score - x.score)
    .map(({ a }) => a);
}
