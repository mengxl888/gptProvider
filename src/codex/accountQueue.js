// 账号限额：每个账号两条硬上限。
//   并发     正在处理的上游生成尝试数（从预留位置到尝试结束或响应关闭）
//   每分钟   任意 60 秒内开始的上游生成尝试数（滑动窗口），挡住短时间内的密集请求，避免触发账号限流
// 新会话选账号时先用 blocked() 跳过已满的账号（accounts.js），都满了才立即拒绝，由失败兜底转 API 上游。
// 进行中的会话不换号：用 wait() 在原账号排队等空位，先到先得，也排在新请求前面；超时才报繁忙。
// 受信任 Key 明确标记的子 Agent 请求不占并发位置，但照样计入每分钟次数、受每分钟上限约束：
// 上游看到的请求数不分主从，豁免并发不能变成绕过限流保护的口子。

export const DEFAULT_MAX_CONCURRENT = 2;
export const DEFAULT_MAX_PER_MINUTE = 30;
export const MAX_QUEUE_LIMIT = 100;
export const MAX_PER_MINUTE_LIMIT = 1000;
export const LIMIT_WINDOW_MS = 60_000;
const WAIT_RECHECK_MS = 1000;

export function queueLimit(value, fallback, max = MAX_QUEUE_LIMIT) {
  return Number.isInteger(value) && value >= 0 && value <= max ? value : fallback;
}

export class AccountQueue {
  #lanes = new Map();

  constructor({ maxConcurrent, maxPerMinute = () => DEFAULT_MAX_PER_MINUTE, now = () => Date.now() }) {
    this.maxConcurrent = maxConcurrent;
    this.maxPerMinute = maxPerMinute;
    this.now = now;
  }

  limits() {
    return {
      concurrent: queueLimit(this.maxConcurrent(), DEFAULT_MAX_CONCURRENT),
      perMinute: queueLimit(this.maxPerMinute(), DEFAULT_MAX_PER_MINUTE, MAX_PER_MINUTE_LIMIT),
    };
  }

  // 这个账号现在开始一次尝试会不会超限：没超限返回 null，否则返回 { limit, retryAfterMs }。
  blocked(id, { limitExempt = false } = {}) {
    const lane = this.#lanes.get(id);
    if (!lane) return null;
    this.#admit(lane);
    return this.#limitOf(lane, limitExempt);
  }

  acquire(id, { limitExempt = false } = {}) {
    const block = this.blocked(id, { limitExempt });
    if (block) throw busyError(block);
    return this.#occupy(this.#lane(id), limitExempt);
  }

  wait(id, { limitExempt = false, timeoutMs, signal } = {}) {
    const lane = this.#lane(id);
    return new Promise((resolve, reject) => {
      const leave = (settle, value) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        lane.waiters.delete(waiter);
        settle(value);
      };
      const waiter = { limitExempt, grant: (slot) => leave(resolve, slot) };
      const onAbort = () => leave(reject, signal.reason);
      const timer = setTimeout(() => {
        const block = this.#limitOf(lane, limitExempt);
        if (block) leave(reject, busyError(block));
        else waiter.grant(this.#occupy(lane, limitExempt));
      }, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      lane.waiters.add(waiter);
      this.#admit(lane);
    });
  }

  #admit(lane) {
    for (const waiter of [...lane.waiters]) {
      if (!this.#limitOf(lane, waiter.limitExempt)) waiter.grant(this.#occupy(lane, waiter.limitExempt));
    }
    clearTimeout(lane.recheck);
    lane.recheck = lane.waiters.size ? setTimeout(() => this.#admit(lane), WAIT_RECHECK_MS) : null;
  }

  #limitOf(lane, limitExempt) {
    this.#prune(lane);
    const { concurrent, perMinute } = this.limits();
    if (!limitExempt && concurrent && lane.active >= concurrent) return { limit: 'concurrent', retryAfterMs: null };
    if (perMinute && lane.starts.length >= perMinute) {
      return { limit: 'per_minute', retryAfterMs: Math.max(0, lane.starts[lane.starts.length - perMinute] + LIMIT_WINDOW_MS - this.now()) };
    }
    return null;
  }

  #occupy(lane, limitExempt) {
    const counter = limitExempt ? 'subagentActive' : 'active';
    lane.starts.push(this.now());
    lane[counter]++;
    let released = false;
    return { release: () => {
      if (released) return;
      released = true;
      lane[counter]--;
      this.#admit(lane);
    } };
  }

  snapshot(id) {
    const lane = this.#lanes.get(id);
    if (lane) this.#prune(lane);
    return { active: lane?.active ?? 0, subagentActive: lane?.subagentActive ?? 0, recent: lane?.starts.length ?? 0, queued: lane?.waiters.size ?? 0 };
  }

  #prune(lane) {
    const cutoff = this.now() - LIMIT_WINDOW_MS;
    let drop = 0;
    while (drop < lane.starts.length && lane.starts[drop] <= cutoff) drop++;
    if (drop) lane.starts.splice(0, drop);
  }

  #lane(id) {
    let lane = this.#lanes.get(id);
    if (!lane) this.#lanes.set(id, (lane = { active: 0, subagentActive: 0, starts: [], waiters: new Set(), recheck: null }));
    return lane;
  }
}

function busyError({ limit, retryAfterMs }) {
  const message = limit === 'per_minute' ? '账号最近 1 分钟的请求数已达上限，请稍后重试' : '账号繁忙，请稍后重试';
  const err = Object.assign(new Error(message), { status: 503, code: 'account_busy', limit });
  if (retryAfterMs != null) err.retryAfter = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return err;
}
