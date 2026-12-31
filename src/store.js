// 极简 JSON 持久化：data/store.json。写入先写临时文件并 fsync，同时保留 .bak 备份后再原子改名，
// 避免 XFS/ext4 等文件系统在异常断电或硬重启时出现 0 字节文件导致启动崩溃。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_QUOTA_PAUSE_PERCENT, quotaPausePercent } from './codex/accountPicker.js';
import { DEFAULT_MAX_CONCURRENT, DEFAULT_MAX_PER_MINUTE } from './codex/accountQueue.js';
import { DEFAULT_USER_AGENT_MODE, USER_AGENT_MODES } from './codex/clientCompatibility.js';
import { DEFAULT_RESPONSES_TRANSPORT, RESPONSES_TRANSPORTS } from './codex/responsesProxy.js';
import { DEFAULT_SERVICE_TIER_MODE } from './codex/serviceTier.js';

const DEFAULT_SETTINGS = {
  defaultModel: null,
  webSearch: 'disabled',
  chatImageGeneration: true,
  // Codex 账号渠道失败时先换其他账号重试（不额外计费，默认开启），再改用 API 上游（按 API 用量计费，默认关闭）
  accountRetry: true,
  upstreamFallback: false,
  // 模型过载（server_is_overloaded）时依次换用的备用模型，账号不变；请求的模型本身在列表里时跳过它（见 failover.js）
  modelFallback: false,
  fallbackModels: [],
  // 多账号调用策略：active 只用当前账号；even 平均轮询；weighted 按权重；api_key 按 Key 分配（见 codex/accountPicker.js）
  accountStrategy: 'active',
  // Legacy keeps existing channel behavior until unified routing is enabled.
  routingMode: 'legacy',
  upstreamStrategy: 'priority',
  quotaTimeZone: 'Asia/Shanghai',
  // 账号 Codex 额度达到停用阈值（默认 99%）时自动停用（不再分配请求，「当前账号」策略下改用其他账号），额度重置后自动恢复
  autoDisableOnQuota: true,
  quotaDisablePercent: DEFAULT_QUOTA_PAUSE_PERCENT,
  // 账号限额（见 codex/accountQueue.js）：并发和每分钟开始的请求数，0 不限；满载时新会话先换有余量的账号，进行中的会话在原账号等空位。
  accountMaxConcurrent: DEFAULT_MAX_CONCURRENT,
  accountMaxRequestsPerMinute: DEFAULT_MAX_PER_MINUTE,
  // Codex 速度档位：client 跟随客户端，fast 强制 Fast，standard 强制标准速度。
  serviceTierMode: DEFAULT_SERVICE_TIER_MODE,
  // 原生 Responses 转发的 User-Agent：always 统一改成官方桌面版 UA，non_codex 只改写非 Codex 客户端（见 codex/clientCompatibility.js）
  userAgentMode: DEFAULT_USER_AGENT_MODE,
  // 原生 Responses 转发传输协议：websocket 仅用官方 WebSocket v2（默认），auto 优先 WebSocket v2 并自动回退 HTTP SSE，http 仅用 HTTP SSE
  responsesTransport: DEFAULT_RESPONSES_TRANSPORT,
  // Exact model ids; USD per 1M tokens, optional USD per generated image.
  modelPrices: {},
  pricingAutoSync: true,
  pricingReference: {},
};
const MAX_IMAGE_RECORDS = 500;
const LEGACY_DEFAULT_MAX_CONCURRENT = 6;
const ACCOUNT_LIMITS_VERSION = 2;
export const CHANNELS = ['codex', 'openai'];

export class Store {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'store.json');
    this.backupFile = `${this.file}.bak`;
    this.tmpFile = `${this.file}.tmp`;
    fs.mkdirSync(dataDir, { recursive: true });
    this.data = this.#load();
  }

  #readExisting() {
    if (fs.existsSync(this.file)) {
      const parsed = tryParseJsonFile(this.file);
      if (parsed.ok) return parsed.data;
      // 主文件存在但为空或损坏（如宿主机硬重启丢盘缓存）：优先尝试从 .bak / .tmp 自动恢复。
      for (const candidate of [this.backupFile, this.tmpFile]) {
        const recovered = tryParseJsonFile(candidate);
        if (recovered.ok) {
          const corruptCopy = `${this.file}.corrupt.${Date.now()}`;
          try { fs.renameSync(this.file, corruptCopy); } catch {}
          console.warn(`[store] ${path.basename(this.file)} 损坏或为空（${parsed.error.message}），已自动从 ${path.basename(candidate)} 恢复`);
          return recovered.data;
        }
      }
      throw new Error(`无法读取 ${this.file}（文件为空或 JSON 损坏，且没有可用的备份文件）：${parsed.error.message}`, { cause: parsed.error });
    }
    for (const candidate of [this.backupFile, this.tmpFile]) {
      const recovered = tryParseJsonFile(candidate);
      if (recovered.ok) {
        console.warn(`[store] ${path.basename(this.file)} 缺失，已自动从 ${path.basename(candidate)} 恢复`);
        return recovered.data;
      }
    }
    return {};
  }

  #load() {
    const data = this.#readExisting();
    data.adminToken ||= `adm-${crypto.randomBytes(24).toString('base64url')}`;
    data.apiKeys ||= [];
    data.accounts ||= [];
    data.activeAccountId ??= null;
    data.settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
    // 并发默认值从 6 改为 2：还是旧默认值 6 的安装一并调低，只迁移一次，之后手动改回 6 也会保留。
    if ((data.accountLimitsVersion || 0) < ACCOUNT_LIMITS_VERSION) {
      if (data.settings.accountMaxConcurrent === LEGACY_DEFAULT_MAX_CONCURRENT) data.settings.accountMaxConcurrent = DEFAULT_MAX_CONCURRENT;
      data.accountLimitsVersion = ACCOUNT_LIMITS_VERSION;
    }
    data.keyAccountBindings ||= {};
    if (!['client', 'fast', 'standard'].includes(data.settings.serviceTierMode)) {
      data.settings.serviceTierMode = DEFAULT_SERVICE_TIER_MODE;
    }
    if (!USER_AGENT_MODES.includes(data.settings.userAgentMode)) data.settings.userAgentMode = DEFAULT_USER_AGENT_MODE;
    if (!RESPONSES_TRANSPORTS.includes(data.settings.responsesTransport)) data.settings.responsesTransport = DEFAULT_RESPONSES_TRANSPORT;
    data.settings.quotaDisablePercent = quotaPausePercent(data.settings.quotaDisablePercent);
    data.modelCatalog ||= {};
    data.images ||= [];
    data.upstreams ||= [];
    data.upstreamDailyUsage ||= {};
    // 1.2 之前的 Key 都走 Codex 账号
    for (const k of data.apiKeys) k.channel ||= 'codex';
    this.#write(data);
    return data;
  }

  #snapshotBackup() {
    try {
      const st = fs.statSync(this.file);
      if (!st.isFile() || st.size === 0) return;
      const bakTmp = `${this.backupFile}.tmp`;
      try { fs.rmSync(bakTmp, { force: true }); } catch {}
      try {
        fs.linkSync(this.file, bakTmp);
      } catch {
        writeFileDurable(bakTmp, fs.readFileSync(this.file));
      }
      fs.renameSync(bakTmp, this.backupFile);
    } catch {}
  }

  #write(data) {
    writeFileDurable(this.tmpFile, JSON.stringify(data, null, 2));
    this.#snapshotBackup();
    fs.renameSync(this.tmpFile, this.file);
    fsyncDir(path.dirname(this.file));
  }

  save() {
    this.#write(this.data);
  }

  // ---- accounts ----

  getAccount(id) {
    return this.data.accounts.find((a) => a.id === id) || null;
  }

  upsertAccount(account) {
    const i = this.data.accounts.findIndex((a) => a.id === account.id);
    if (i === -1) this.data.accounts.push(account);
    else this.data.accounts[i] = { ...this.data.accounts[i], ...account };
    this.save();
    return this.getAccount(account.id);
  }

  removeAccount(id) {
    this.data.accounts = this.data.accounts.filter((a) => a.id !== id);
    if (this.data.activeAccountId === id) this.data.activeAccountId = null;
    delete this.data.modelCatalog[id];
    // 绑在这个账号上的 Key 下次请求时重新分配
    for (const [keyId, binding] of Object.entries(this.data.keyAccountBindings || {})) {
      if (binding?.accountId === id) delete this.data.keyAccountBindings[keyId];
    }
    this.save();
  }

  // ---- images：只存元数据，图片文件在 data/images/ ----

  addImage(record) {
    this.data.images.unshift(record);
    const dropped = this.data.images.splice(MAX_IMAGE_RECORDS);
    this.save();
    return dropped;
  }

  removeImage(id) {
    const record = this.data.images.find((r) => r.id === id) || null;
    this.data.images = this.data.images.filter((r) => r.id !== id);
    this.save();
    return record;
  }

  clearImages() {
    const removed = this.data.images;
    this.data.images = [];
    this.save();
    return removed;
  }

  // ---- api keys：只保存哈希，明文只在创建时返回一次 ----
  // channel：codex = 走 Codex 账号；openai = 原样转发到官方 API Key 上游
  // monthlyTokenLimit：本自然月输入 + 输出 token 上限，null 表示不限

  createApiKey({ name, channel, monthlyTokenLimit, trustedSubagents } = {}) {
    channel = validChannel(channel ?? 'codex');
    const key = `sk-local-${crypto.randomBytes(24).toString('base64url')}`;
    const record = {
      id: crypto.randomUUID(),
      name: name || '未命名',
      hash: hashKey(key),
      preview: `${key.slice(0, 13)}…${key.slice(-4)}`,
      channel,
      monthlyTokenLimit: validLimit(monthlyTokenLimit),
      trustedSubagents: channel === 'codex' && trustedSubagents === true,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    };
    this.data.apiKeys.push(record);
    this.save();
    return { record, key };
  }

  updateApiKey(id, patch) {
    const record = this.data.apiKeys.find((k) => k.id === id);
    if (!record) return null;
    // 先校验再写入，避免改了一半
    const channel = 'channel' in patch ? validChannel(patch.channel) : record.channel;
    const limit = 'monthlyTokenLimit' in patch ? validLimit(patch.monthlyTokenLimit) : record.monthlyTokenLimit;
    if ('name' in patch) record.name = String(patch.name || '').trim() || record.name;
    record.channel = channel;
    record.monthlyTokenLimit = limit;
    record.trustedSubagents = channel === 'codex' && ('trustedSubagents' in patch ? patch.trustedSubagents : record.trustedSubagents) === true;
    this.save();
    return record;
  }

  deleteApiKey(id) {
    this.data.apiKeys = this.data.apiKeys.filter((k) => k.id !== id);
    if (this.data.keyAccountBindings) delete this.data.keyAccountBindings[id];
    this.save();
  }

  findApiKey(key) {
    const hash = hashKey(key);
    return this.data.apiKeys.find((k) => safeEqual(k.hash, hash)) || null;
  }

  touchApiKey(record) {
    const now = Date.now();
    if (record.lastUsedAt && now - Date.parse(record.lastUsedAt) < 60_000) return;
    record.lastUsedAt = new Date(now).toISOString();
    this.save();
  }
}

function validChannel(channel) {
  if (!CHANNELS.includes(channel)) throw Object.assign(new Error(`渠道无效：${channel}`), { status: 400 });
  return channel;
}

function validLimit(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw Object.assign(new Error('每月 Token 上限必须是非负数'), { status: 400 });
  return Math.floor(n);
}

function hashKey(key) {
  return crypto.createHash('sha256').update(key).digest('hex');
}

function tryParseJsonFile(file) {
  if (!fs.existsSync(file)) return { ok: false, missing: true };
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, error: new Error('根对象不是 JSON Object') };
    }
    return { ok: true, data };
  } catch (error) {
    return { ok: false, error };
  }
}

function writeFileDurable(file, content) {
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Windows 或部分虚拟文件系统不支持目录 fsync，忽略即可
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
