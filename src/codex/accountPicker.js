// 多账号调用策略（「账号」页设置）：
//   active   只用「当前使用」的账号（默认，和以前一样）
//   even     平均轮询：参与轮询的账号轮流分摊
//   weighted 按权重：权重越高分到的请求越多，比例等于权重之比
//   api_key  按 Key 分配：每个 API Key 固定用一个账号，各账号分到的 Key 数按权重均分（权重相同就是平均分），见 KeyBindings
// 权重 0 的账号不参与轮询；没登录好、手动停用的账号跳过；Codex 额度用满的账号在还有别的账号可用时跳过，
// 开启「额度用完自动停用」（pauseExhausted）时一律跳过，额度重置后自动恢复。
// 带会话标识的请求（Codex 的 prompt_cache_key、session_id 等）同一会话固定落在同一个账号：
// 账号上游的提示词缓存才能命中，加密推理也不会被送到别的账号；不同会话再按策略分摊。
// 进行中的会话由 accounts.js 固定在原账号，满了就地等空位；走到这里的是新会话和没有会话标识的请求。
// hasRoom(id) 说账号还有没有限额余量（并发、每分钟次数，见 accountQueue.js）：满了的账号先让给别的账号，
// 都满了才照常选，由限额报繁忙。

import crypto from 'node:crypto';

export const STRATEGIES = ['active', 'even', 'weighted', 'api_key'];
export const DEFAULT_WEIGHT = 1;
export const MAX_WEIGHT = 100;
// 默认在 Codex 主额度已用达到 99% 时提前停用避让，避免踩到 100% 触发 429 限流。
export const DEFAULT_QUOTA_PAUSE_PERCENT = 99;
export const MIN_QUOTA_PAUSE_PERCENT = 50;
export const MAX_QUOTA_PAUSE_PERCENT = 100;

export function quotaPausePercent(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= MIN_QUOTA_PAUSE_PERCENT && n <= MAX_QUOTA_PAUSE_PERCENT
    ? n : DEFAULT_QUOTA_PAUSE_PERCENT;
}

export function accountWeight(account) {
  const w = account?.weight;
  return Number.isInteger(w) && w >= 0 && w <= MAX_WEIGHT ? w : DEFAULT_WEIGHT;
}

// 只看 Codex 主额度（生图额度用满不影响对话）；resetsAt 是秒级时间戳。
// 默认已用达到 99% 即视为额度用尽，提前避开 100% 触发 429。
export function limitExhausted(account, now = Date.now(), threshold = DEFAULT_QUOTA_PAUSE_PERCENT) {
  return (topLimitWindow(account, now)?.usedPercent ?? 0) >= quotaPausePercent(threshold);
}

// Codex 主额度里已用比例最高的窗口（primary / secondary），已经过了重置时间的不算；没有额度信息时为 null。
export function topLimitWindow(account, now = Date.now()) {
  const snap = account?.rateLimitsByLimitId?.codex || account?.rateLimits;
  return [snap?.primary, snap?.secondary]
    .filter((w) => w && Number.isFinite(w.usedPercent) && (!w.resetsAt || w.resetsAt * 1000 > now))
    .reduce((top, w) => (!top || w.usedPercent > top.usedPercent ? w : top), null);
}

// 账号能不能接请求：已登录、没有手动停用；pauseExhausted 时额度达到停用阈值（默认 99%）的也不能用。
export function accountUsable(account, { pauseExhausted = false, quotaThreshold = DEFAULT_QUOTA_PAUSE_PERCENT, now = Date.now() } = {}) {
  return account?.status === 'ready' && account.enabled !== false && !(pauseExhausted && limitExhausted(account, now, quotaThreshold));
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
  // note 是可选的输出：首选账号（会话 / Key 固定的账号）因为限额满了或处于异常冷却被跳过时记下 note.skipped = 账号 id。
  pick(accounts, {
    strategy, filter = () => true, affinityKey: key = null, apiKeyId = null, bindings = null,
    pauseExhausted = false, quotaThreshold = DEFAULT_QUOTA_PAUSE_PERCENT, now = Date.now(), hasRoom = () => true, loadOf = null, isCooling = () => false, note = null,
  }) {
    const general = accounts.filter((a) => accountUsable(a, { pauseExhausted, quotaThreshold, now }) && accountWeight(a) > 0);
    let pool = general.filter(filter);
    const fresh = pool.filter((a) => !limitExhausted(a, now, quotaThreshold));
    if (fresh.length) pool = fresh;
    if (!pool.length) return null;
    if (apiKeyId && bindings && (strategy === 'api_key' || bindings.isPinned?.(apiKeyId))) {
      return bindings.pick(apiKeyId, { accounts, pool, general, hasRoom, loadOf, isCooling, now, note });
    }
    const weightOf = strategy === 'even' ? () => 1 : accountWeight;
    if (key) return firstAvailableForSession(rendezvousRank(pool, key, weightOf), { hasRoom, loadOf, isCooling, now, note });
    const nonCooling = pool.filter((a) => !isCooling(a.id));
    let candidatePool = nonCooling.length ? nonCooling : pool;
    const open = candidatePool.filter((a) => hasRoom(a.id));
    if (open.length) candidatePool = open;
    if (typeof loadOf === 'function') {
      const idle = candidatePool.filter((a) => isIdleLoad(loadOf(a.id)));
      if (idle.length) candidatePool = idle;
    }
    return this.#smooth(candidatePool, weightOf);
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

// 按 Key 分配（api_key 策略）的绑定表，存在 store.data.keyAccountBindings：{ [apiKeyId]: { accountId, pinned?, boundAt, usedAt } }，重启不变。
//   - 新 Key 绑到「绑定的活跃 Key 数 ÷ 权重」最小的账号（并列时优先选当前空闲、低 RPM、额度充裕的账号），见 KeyBindings。
//   - 手动固定（pinned: true）的 Key 始终保持归属该账号（除非账号被删除），不参与空闲重平衡；该账号繁忙/冷却/临时不可用时借用其他空闲账号。
//   - 自动绑定的账号停用、额度用完自动停用、登录失效、权重改成 0 或被删除时，改绑到最空的账号。
//   - 只是这次请求用不了它（限额满了、临时 429/代理故障冷却、要生图但它是 Free 套餐、额度用满但没开自动停用）时，
//     优先临时借用当前空闲（active === 0）且健康的候选账号，不改绑定，原账号恢复后新会话自动回到原账号。
//   - Key 空闲超过 REBALANCE_IDLE_MS（上游的提示词缓存早已过期）后再来请求，别的账号明显更空时才挪过去，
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

  isPinned(apiKeyId) {
    return Boolean(this.#map[apiKeyId]?.pinned);
  }

  bindingOf(apiKeyId) {
    return this.#map[apiKeyId] || null;
  }

  setBinding(apiKeyId, accountId, { pinned = true, now = Date.now() } = {}) {
    if (!apiKeyId) return null;
    if (!accountId) {
      this.clearBinding(apiKeyId);
      return null;
    }
    const entry = {
      accountId,
      pinned: Boolean(pinned),
      boundAt: new Date(now).toISOString(),
      usedAt: now,
    };
    this.#map[apiKeyId] = entry;
    this.store.save();
    return entry;
  }

  clearBinding(apiKeyId) {
    if (this.#map[apiKeyId]) {
      delete this.#map[apiKeyId];
      this.store.save();
    }
  }

  clearAccount(accountId) {
    let changed = false;
    for (const [keyId, binding] of Object.entries(this.#map)) {
      if (binding?.accountId === accountId) {
        delete this.#map[keyId];
        changed = true;
      }
    }
    if (changed) this.store.save();
  }

  // 每个账号绑定的活跃 Key 数（不含 except）；手动固定（pinned）的 Key 始终计入名额；已删除的 Key 不算。
  loads({ except = null, now = Date.now() } = {}) {
    const keys = Array.isArray(this.store.data.apiKeys) ? new Set(this.store.data.apiKeys.map((k) => k.id)) : null;
    const loads = new Map();
    for (const [keyId, binding] of Object.entries(this.#map)) {
      if (keyId === except || (keys && !keys.has(keyId)) || !binding?.accountId) continue;
      if (!binding.pinned && now - (binding.usedAt || 0) >= ACTIVE_KEY_MS) continue;
      loads.set(binding.accountId, (loads.get(binding.accountId) || 0) + 1);
    }
    return loads;
  }

  // pool：这次请求能用的账号；general：不看这次请求的要求、能接请求的账号（判断绑定是否失效用）。
  pick(apiKeyId, { accounts = null, pool, general = pool, hasRoom = () => true, loadOf = null, isCooling = () => false, now = Date.now(), note = null }) {
    if (!pool.length) return null;
    const map = this.#map;
    const binding = map[apiKeyId];
    const loads = this.loads({ except: apiKeyId, now });
    const score = (a) => ((loads.get(a.id) || 0) + 1) / accountWeight(a);
    const betterHome = (a, best) => {
      if (!best) return true;
      const diff = score(a) - score(best);
      if (Math.abs(diff) > 1e-9) return diff < 0;
      return compareIdleLoad(a, best, { loadOf, isCooling, now }) < 0;
    };
    const lightest = (list) => list.reduce((best, a) => (betterHome(a, best) ? a : best), null);

    const allKnown = accounts || this.store.data.accounts || general;
    const pinnedRecord = binding?.pinned ? allKnown.find((a) => a.id === binding.accountId) || null : null;
    let home = binding ? general.find((a) => a.id === binding.accountId) || pinnedRecord : null;
    if (home && !binding?.pinned && now - (binding.usedAt || 0) >= REBALANCE_IDLE_MS) {
      const best = lightest(pool);
      if (best && score(best) < score(home)) home = best;
    }
    home ||= lightest(pool);

    if (!binding || binding.accountId !== home.id) {
      map[apiKeyId] = { accountId: home.id, pinned: false, boundAt: new Date(now).toISOString(), usedAt: now };
      this.store.save();
    } else {
      const stale = now - (binding.usedAt || 0) >= USED_AT_SAVE_MS;
      binding.usedAt = now;
      if (stale) this.store.save();
    }

    const allCooling = pool.every((a) => isCooling(a.id));
    const homeInPool = pool.includes(home);
    const homeCooling = homeInPool && isCooling(home.id) && !allCooling;
    if (homeInPool) {
      if (hasRoom(home.id) && !homeCooling) return home;
      if (note) {
        note.skipped = home.id;
        note.reason = !hasRoom(home.id) ? 'limit' : 'cooling';
      }
    }
    const others = rendezvousRank(pool.filter((a) => a !== home), apiKeyId, accountWeight);
    const otherAllCooling = others.every((a) => isCooling(a.id));
    const available = others.filter((a) => hasRoom(a.id) && (!isCooling(a.id) || otherAllCooling));
    if (available.length) {
      available.sort((a, b) => compareIdleLoad(a, b, { loadOf, isCooling, now }));
      return available[0];
    }
    const withRoom = others.filter((a) => hasRoom(a.id));
    if (withRoom.length) {
      withRoom.sort((a, b) => compareIdleLoad(a, b, { loadOf, isCooling, now }));
      return withRoom[0];
    }
    return homeInPool && !homeCooling ? home : (others.find((a) => !isCooling(a.id)) || (homeInPool ? home : others[0]));
  }
}

export function isIdleLoad(snap) {
  if (!snap) return true;
  return ((snap.active || 0) + (snap.subagentActive || 0)) === 0;
}

// 故障转移 / 溢出借用时的空闲度比较：
//   1. 非冷却账号优先
//   2. 完全空闲（当前并发 active + subagentActive === 0）优先（「优先匹配其他空闲的账号」）
//   3. 当前负载率（并发 ÷ 权重）更低优先
//   4. 最近 1 分钟请求密度（RPM ÷ 权重）更低优先，避免触发上游短窗口限流
//   5. 主额度已用百分比更低优先
export function compareIdleLoad(a, b, { loadOf = null, isCooling = () => false, now = Date.now() } = {}) {
  const coolDiff = Number(Boolean(isCooling(a.id))) - Number(Boolean(isCooling(b.id)));
  if (coolDiff) return coolDiff;
  if (typeof loadOf !== 'function') return 0;

  const la = loadOf(a.id) || { active: 0, subagentActive: 0, recent: 0 };
  const lb = loadOf(b.id) || { active: 0, subagentActive: 0, recent: 0 };
  const inflightA = (la.active || 0) + (la.subagentActive || 0);
  const inflightB = (lb.active || 0) + (lb.subagentActive || 0);

  const idleDiff = Number(inflightA > 0) - Number(inflightB > 0);
  if (idleDiff) return idleDiff;

  const wa = accountWeight(a);
  const wb = accountWeight(b);
  const activeDiff = (inflightA / wa) - (inflightB / wb);
  if (Math.abs(activeDiff) > 1e-9) return activeDiff;

  const rpmDiff = ((la.recent || 0) / wa) - ((lb.recent || 0) / wb);
  if (Math.abs(rpmDiff) > 1e-9) return rpmDiff;

  const qa = topLimitWindow(a, now)?.usedPercent ?? 0;
  const qb = topLimitWindow(b, now)?.usedPercent ?? 0;
  return qa - qb;
}

// 会话固定：排第一的账号满了或冷却中就顺延到候选里最空闲的账号（负载相同时对同一个 key 顺序固定）；都满了仍返回第一个，由限额报繁忙。
function firstAvailableForSession(ranked, { hasRoom, loadOf, isCooling, now, note }) {
  const primary = ranked[0];
  const allCooling = ranked.every((a) => isCooling(a.id));
  const usableNow = (a) => hasRoom(a.id) && (!isCooling(a.id) || allCooling);
  if (usableNow(primary)) return primary;

  const backups = ranked.slice(1).filter(usableNow);
  if (backups.length) {
    backups.sort((a, b) => compareIdleLoad(a, b, { loadOf, isCooling, now }));
    const found = backups[0];
    if (note) {
      note.skipped = primary.id;
      note.reason = !hasRoom(primary.id) ? 'limit' : 'cooling';
    }
    return found;
  }
  if (!allCooling) return ranked.find((a) => !isCooling(a.id)) || primary;
  return primary;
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
