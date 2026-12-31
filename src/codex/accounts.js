// 账号管理：每个账号一个独立的 CODEX_HOME（data/accounts/<id>/home），
// 登录、令牌刷新、凭据保存由官方 codex app-server 完成。
// 原生 Responses 转发通过 getAuthStatus 临时取得 access token，不读取 auth.json、不另存 token。
// 每个请求用哪个账号由调用策略决定（accountPicker.js）：默认只用"当前账号"，也可以多账号轮询。
// "当前账号"同时用于模型列表，并在没有可轮询的账号时兜底。
// 账号可以手动停用（enabled: false）；开启「额度用完自动停用」时，Codex 额度用满的账号也不接请求，重置后自动恢复。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { AccountPicker, KeyBindings, accountUsable, accountWeight, compareIdleLoad, limitExhausted, quotaPausePercent } from './accountPicker.js';
import { AccountQueue } from './accountQueue.js';
import { AppServerClient } from './appServer.js';
import { observeAppServerUserAgent } from './clientCompatibility.js';
import { LocalProxyBridgePool, normalizeProxyUrl, probeAccountProxy, proxySummary } from './proxy.js';
import { POLICY_REJECTION_CODES } from './responseRetry.js';
import { configServiceTier } from './serviceTier.js';

// 网关只做对话和生图：关闭会让 Codex 动本机环境或调用额外服务的工具。
// image_generation 不在这里关，而是每个线程按需通过 thread/start 的 config 覆盖开关。
// 只关闭当前 codex 版本里真实存在的 feature。
// shell_tool=false 会同时去掉 exec_command / unified_exec（core/src/tools/spec_plan.rs add_shell_tools）；
// view_image 能读本机图片文件，是单独的开关。
// 不能关 code_mode_host：gpt-6.x 等新模型通过 Code Mode 调用工具，关掉后所有工具（包括生图）都不可用。
// Code Mode 的 JS 跑在隔离的 V8 里，只能调用这里没关掉的工具，没有文件/网络/进程能力（code-mode-runtime）。
const CHAT_ONLY_DISABLED_FEATURES = [
  'shell_tool',
  'shell_snapshot',
  'view_image',
  'apps',
  'plugins',
  'remote_plugin',
  'browser_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'browser_annotation_api',
  'in_app_browser',
  'in_app_local_automation',
  'computer_use',
  'multi_agent',
  'multi_agent_v2',
  'goals',
  'hooks',
  'memories',
  'skill_search',
  'skill_mcp_dependency_install',
  'sleep_tool',
  'tool_suggest',
];

// app-server 自己每 4.5 分钟在线刷新一次模型目录（models_refresh_worker.rs），
// 网关按 5 分钟读取一次，同时刷新当前账号的额度。
export const BACKGROUND_REFRESH_MS = 5 * 60_000;
// 请求遇到 429（额度用完或限流）后刷新这个账号额度的最短间隔
const LIMIT_REFRESH_MS = 60_000;
// 目录请求包含隐藏模型；旧版本缓存只含选择器可见模型，不能继续复用。
const MODEL_CATALOG_VERSION = 2;
export const ACCOUNT_EXPORT_FORMAT = 'gptprovider-codex-account';
export const ACCOUNT_EXPORT_VERSION = 1;
export const DUPLICATE_EMAIL_MODES = ['update', 'skip', 'create'];
export const MAX_IMPORT_BATCH_SIZE = 200;
const MAX_ACCOUNT_EXPORT_BYTES = 2 * 1024 * 1024;
export const SESSION_OWNER_TTL_MS = 30 * 60_000;
export const SESSION_WAIT_MS = 30_000;
const MAX_SESSION_OWNERS = 2000;
const COOLDOWN_MEMORY_MS = 5 * 60_000;
// 遵循上游返回的 Retry-After（OpenAI 近期 503 server_is_overloaded 常下发 300–370 秒），上限 10 分钟。
export const MAX_UPSTREAM_RETRY_AFTER_MS = 600_000;
export const SHARED_PROXY_COOLDOWN_MS = 90_000;
const COOLING_SHIELD_MIN_RETRY_AFTER_MS = 2_000;
const MAX_MODEL_COOLDOWNS = 2000;
const MAX_PROXY_COOLDOWNS = 1000;
const SESSION_OVERLOAD_WINDOW_MS = 10 * 60_000;
const SESSION_CONTAGION_MAX_ACCOUNTS = 2;
const MAX_SESSION_OVERLOADS = 1000;
const OVERLOAD_ERROR_CODES = new Set(['server_is_overloaded', 'server_overloaded', 'serverOverloaded', 'policy_capacity_unavailable']);
const USAGE_LIMIT_ERROR_CODES = new Set([
  'usage_limit_reached',
  'usage_limit_exceeded',
  'usageLimitExceeded',
  'sessionBudgetExceeded',
]);
const USAGE_LIMIT_REFRESH_MIN_MS = 5_000;
const USAGE_LIMIT_DEFAULT_COOLDOWN_MS = 5 * 60_000;

function isUsageLimitAttempt(code, message) {
  if (typeof code === 'string' && USAGE_LIMIT_ERROR_CODES.has(code)) return true;
  if (typeof message === 'string' && /\busage[_ ]limit\b/i.test(message)) return true;
  return false;
}
const CLIENT_ERROR_CODES = new Set([
  'invalid_json', 'request_body_too_large', 'request_aborted', 'insufficient_quota',
  ...POLICY_REJECTION_CODES, 'invalid_parameter', 'unsupported_parameter', 'invalid_request', 'invalid_model', 'account_busy',
  'account_disabled', 'account_quota_exhausted', 'account_not_ready', 'no_retry_account',
]);

function normalizeModelKey(model) {
  if (typeof model !== 'string') return null;
  const trimmed = model.trim().toLowerCase();
  return trimmed || null;
}

export function parseRetryAfterMs(raw, now = Date.now()) {
  if (raw == null) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.min(MAX_UPSTREAM_RETRY_AFTER_MS, Math.ceil(raw * 1000)) : null;
  }
  const text = String(raw).trim();
  if (!text) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const sec = Number(text);
    return Number.isFinite(sec) && sec > 0 ? Math.min(MAX_UPSTREAM_RETRY_AFTER_MS, Math.ceil(sec * 1000)) : null;
  }
  if (/^[A-Za-z]/.test(text)) {
    const ts = Date.parse(text);
    if (Number.isFinite(ts)) {
      const ms = Math.ceil(ts - now);
      return ms > 0 ? Math.min(MAX_UPSTREAM_RETRY_AFTER_MS, ms) : null;
    }
  }
  return null;
}

export class AccountManager {
  constructor({ store, dataDir, cmd, featureNames, codexVersion = null, fetchImpl = fetch, sessionWaitMs = SESSION_WAIT_MS }) {
    this.store = store;
    this.accountsDir = path.join(dataDir, 'accounts');
    this.cmd = cmd;
    this.featureNames = featureNames;
    this.codexVersion = codexVersion;
    this.fetch = fetchImpl;
    this.clients = new Map();
    this.clientStarts = new Map();
    this.proxyBridges = new LocalProxyBridgePool();
    this.logins = new Map();
    this.loginResults = new Map();
    this.loginWaiters = new Map();
    this.loginCallbacks = new Map();
    this.modelRefreshes = new Map();
    this.loggedWarnings = new Set();
    this.responsesAuthRefreshes = new Map();
    this.installationIds = new Map();
    this.limitRefreshedAt = new Map();
    this.rateLimitResetRequests = new Map();
    this.rateLimitResetVersions = new Map();
    this.accountChanges = new Set();
    this.cooldowns = new Map();
    this.modelCooldowns = new Map();
    this.proxyCooldowns = new Map();
    this.sessionOwners = new Map();
    this.sessionOverloads = new Map();
    this.sessionWaitMs = sessionWaitMs;
    this.picker = new AccountPicker();
    this.keyBindings = new KeyBindings(store);
    this.queue = new AccountQueue({
      maxConcurrent: () => this.store.data.settings.accountMaxConcurrent,
      maxPerMinute: () => this.store.data.settings.accountMaxRequestsPerMinute,
    });
    this.suspended = false;
    fs.mkdirSync(this.accountsDir, { recursive: true });
    this.#expirePersistedRevokedAccounts();
  }

  #expirePersistedRevokedAccounts() {
    const accounts = this.store?.data?.accounts;
    if (!Array.isArray(accounts)) return;
    let changed = false;
    for (const acc of accounts) {
      if (acc?.status === 'ready' && typeof acc.error === 'string' && /token_revoked|invalid_grant|invalidated oauth token/i.test(acc.error)) {
        acc.status = 'expired';
        if (!acc.error.startsWith('账号登录凭据已失效')) {
          acc.error = `账号登录凭据已失效，请重新登录（${acc.error.slice(0, 240)}）`;
        }
        changed = true;
      }
    }
    if (changed) this.store.save?.();
  }

  // 升级 codex 期间停掉所有 app-server，并拒绝新请求。
  async suspend() {
    this.suspended = true;
    this.clientStarts.clear();
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(clients.map((c) => c.closeAndWait()));
  }

  resume(cmd, featureNames, codexVersion = this.codexVersion) {
    this.cmd = cmd;
    this.featureNames = featureNames;
    this.codexVersion = codexVersion;
    this.suspended = false;
    const id = this.store.data.activeAccountId;
    if (id && this.store.getAccount(id)?.status === 'ready') {
      this.refreshModels(id).catch(() => {});
    }
  }

  generatedImagesDir(id) {
    return path.join(this.paths(id).home, 'generated_images');
  }

  startBackgroundRefresh() {
    const tick = async () => {
      if (this.suspended) return;
      const id = this.store.data.activeAccountId;
      const ready = (a) => a?.status === 'ready';
      // 会分到请求的账号也要刷新状态和额度，才能跳过失效或额度用满的账号、额度重置后及时恢复：
      // 轮询时是参与轮询的账号；「当前账号」策略下当前账号不能用时，请求改走其他账号，也要刷新它们。
      const strategy = this.store.data.settings.accountStrategy;
      const mixed = this.store.data.settings.routingMode && this.store.data.settings.routingMode !== 'legacy';
      const active = this.store.getAccount(id);
      const others = mixed || (strategy && strategy !== 'active') || !active || !this.usable(active)
        ? this.store.data.accounts.filter((a) => a.id !== id && ready(a) && a.enabled !== false && accountWeight(a) > 0) : [];
      for (const a of others) {
        await this.refreshStatus(a.id).catch(() => {});
        if (mixed) await this.refreshModels(a.id).catch(() => {});
      }
      if (!id || !ready(this.store.getAccount(id))) return;
      await this.refreshStatus(id).catch(() => {});
      await this.refreshModels(id).catch(() => {});
    };
    setTimeout(tick, 1000).unref();
    setInterval(tick, BACKGROUND_REFRESH_MS).unref();
  }

  paths(id) {
    const root = path.join(this.accountsDir, id);
    return { root, home: path.join(root, 'home'), workspace: path.join(root, 'workspace') };
  }

  list() {
    const now = Date.now();
    return this.store.data.accounts.map((a) => {
      const cooling = this.cooldownInfo?.(a.id, now) || null;
      return {
        ...a,
        proxy: proxySummary(a.proxy),
        proxyCheck: a.proxyCheck || null,
        usable: this.usable(a),
        quotaPaused: a.status === 'ready' && a.enabled !== false && this.#pauseExhausted() && limitExhausted(a, now, this.#quotaThreshold()),
        coolingUntil: cooling ? cooling.until : null,
        cooldownReason: cooling ? cooling.reason : null,
        cooldownModel: cooling?.model ?? null,
        cooldownShield: Boolean(cooling?.shield),
        login: this.logins.get(a.id) || null,
        loginResult: this.loginResults.get(a.id) || null,
        running: this.clients.has(a.id),
        queue: this.queue.snapshot(a.id),
        limited: this.queue.blocked(a.id)?.limit ?? null,
        credentials: this.#credentialsInfo(a.id),
      };
    });
  }

  // 只取 auth.json 的大小和修改时间（Codex 刷新令牌时会重写它），不读内容。
  #credentialsInfo(id) {
    try {
      const stat = fs.statSync(path.join(this.paths(id).home, 'auth.json'));
      return { bytes: stat.size, updatedAt: stat.mtime.toISOString() };
    } catch {
      return null;
    }
  }

  // 导出可迁移的账号包。auth.json 是 Codex 官方凭据，不能放进普通账号列表或日志。
  exportAccount(id) {
    const account = this.store.getAccount(id);
    if (!account) throw httpError(404, '账号不存在', 'account_not_found');
    const authPath = path.join(this.paths(id).home, 'auth.json');
    let auth;
    try {
      const raw = fs.readFileSync(authPath, 'utf8');
      if (Buffer.byteLength(raw, 'utf8') > MAX_ACCOUNT_EXPORT_BYTES) {
        throw httpError(413, '账号凭据文件过大，无法导出', 'account_export_too_large');
      }
      auth = JSON.parse(raw);
    } catch (err) {
      if (err.status) throw err;
      throw httpError(409, '账号没有可导出的登录凭据，请先登录成功', 'account_credentials_unavailable');
    }
    if (!auth || typeof auth !== 'object' || Array.isArray(auth)) {
      throw httpError(409, '账号登录凭据格式无效，请重新登录', 'account_credentials_invalid');
    }
    return {
      format: ACCOUNT_EXPORT_FORMAT,
      version: ACCOUNT_EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      account: {
        label: account.label || account.email || '导入账号',
        email: account.email || null,
        planType: account.planType || null,
        enabled: account.enabled !== false,
        weight: Number.isInteger(account.weight) ? account.weight : 1,
        ...(account.proxy ? { proxy: account.proxy } : {}),
      },
      auth,
    };
  }

  findAccountByEmail(email, { excludeId = null } = {}) {
    const normalized = normalizeAccountEmail(email);
    if (!normalized) return null;
    const matches = this.store.data.accounts.filter(
      (a) => a && a.id !== excludeId && normalizeAccountEmail(a.email) === normalized,
    );
    if (matches.length === 0) return null;
    return matches.find((a) => a.status === 'ready') || matches[0];
  }

  #writeAuthFile(id, auth) {
    const { home, workspace } = this.paths(id);
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    const authPath = path.join(home, 'auth.json');
    const tmpPath = `${authPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpPath, authPath);
    return authPath;
  }

  // 仅清理本机临时账号记录与目录，不调用远端 account/logout，避免把已转移到目标账号的 OAuth 令牌注销。
  #discardLocalAccount(id) {
    const oldProxy = this.store.getAccount(id)?.proxy || null;
    this.logins.delete(id);
    this.loginResults.delete(id);
    this.clientStarts.delete(id);
    const client = this.clients.get(id);
    if (client && !client.exited) client.close();
    this.clients.delete(id);
    this.installationIds.delete(id);
    this.clearCooldown?.(id);
    this.#clearSessionOwnerForAccount?.(id);
    this.keyBindings?.clearAccount?.(id);
    this.store.removeAccount(id);
    this.#releaseUnusedBridge(oldProxy);
    const root = this.paths(id).root;
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      setTimeout(() => { fs.rm(root, { recursive: true, force: true }, () => {}); }, 4000).unref();
    }
  }

  async #mergeCredentialsIntoAccount(targetId, {
    auth = undefined,
    label = null,
    proxy = undefined,
    proxyProtocol = 'socks5',
    enabled = undefined,
    weight = undefined,
  } = {}) {
    const target = this.store.getAccount(targetId);
    if (!target) throw httpError(404, '目标账号不存在');
    const authPath = path.join(this.paths(targetId).home, 'auth.json');
    const previousAuthRaw = fs.existsSync(authPath) ? fs.readFileSync(authPath, 'utf8') : null;
    const previousMeta = {
      label: target.label,
      enabled: target.enabled,
      weight: target.weight,
      proxy: target.proxy || null,
    };

    let proxyChanged = false;
    try {
      if (auth !== undefined) this.#writeAuthFile(targetId, auth);
      const patch = { id: targetId };
      let hasPatch = false;
      if (label && typeof label === 'string' && label.trim()) {
        patch.label = label.trim().slice(0, 200);
        hasPatch = true;
      }
      if (enabled !== undefined) {
        patch.enabled = Boolean(enabled);
        hasPatch = true;
      }
      if (weight !== undefined) {
        patch.weight = weight;
        hasPatch = true;
      }
      if (hasPatch) this.store.upsertAccount(patch);
      if (proxy !== undefined && proxy !== null) {
        const updated = this.updateProxy(targetId, proxy, { defaultProtocol: proxyProtocol });
        proxyChanged = updated.changed;
      } else {
        this.restartAccount(targetId);
      }
      this.clearCooldown?.(targetId);
      const refreshed = await this.refreshStatus(targetId);
      if (refreshed.status !== 'ready') {
        throw httpError(400, '导入的账号凭据已失效，请重新登录', 'account_credentials_invalid');
      }
      this.refreshModels(targetId).catch(() => {});
      return { account: refreshed, proxyChanged };
    } catch (err) {
      if (auth !== undefined) {
        if (previousAuthRaw !== null) {
          try {
            fs.mkdirSync(this.paths(targetId).home, { recursive: true });
            fs.writeFileSync(authPath, previousAuthRaw, { mode: 0o600 });
          } catch {}
        } else {
          try { fs.rmSync(authPath, { force: true }); } catch {}
        }
      }
      this.store.upsertAccount({ id: targetId, ...previousMeta });
      this.restartAccount(targetId);
      throw err;
    }
  }

  // 导入账号并返回去重动作结果（created / updated / skipped），支持按邮箱去重和原生 Codex auth.json。
  async importAccountWithResult(bundle, {
    onDuplicate = 'update',
    allowRawAuth = true,
    defaultProxyProtocol = 'socks5',
  } = {}) {
    const mode = normalizeDuplicateMode(onDuplicate, 'update');
    const parsed = validateAccountExport(bundle, { allowRawAuth, defaultProxyProtocol });

    if (mode === 'skip' && parsed.account.email) {
      const preExisting = this.findAccountByEmail(parsed.account.email);
      if (preExisting) {
        return { account: preExisting, action: 'skipped', deduplicated: true, proxyChanged: false };
      }
    }

    const account = this.createAccount(parsed.account.label, { proxy: parsed.account.proxy, defaultProtocol: defaultProxyProtocol });
    const id = account.id;
    try {
      this.store.upsertAccount({ id, enabled: parsed.account.enabled, weight: parsed.account.weight });
      this.#writeAuthFile(id, parsed.auth);

      const refreshed = await this.refreshStatus(id);
      if (refreshed.status !== 'ready') {
        throw httpError(400, '导入的账号凭据已失效，请重新登录', 'account_credentials_invalid');
      }

      const existing = mode === 'create'
        ? null
        : this.findAccountByEmail(refreshed.email, { excludeId: id });
      if (existing) {
        if (mode === 'skip') {
          this.#discardLocalAccount(id);
          return { account: existing, action: 'skipped', deduplicated: true, proxyChanged: false };
        }
        const merged = await this.#mergeCredentialsIntoAccount(existing.id, {
          auth: parsed.auth,
          label: parsed.account.hasExplicitLabel ? parsed.account.label : null,
          proxy: parsed.account.proxy != null ? parsed.account.proxy : undefined,
          proxyProtocol: defaultProxyProtocol,
          enabled: parsed.account.hasExplicitEnabled ? parsed.account.enabled : undefined,
          weight: parsed.account.hasExplicitWeight ? parsed.account.weight : undefined,
        });
        if (this.store.data.activeAccountId === id) {
          this.store.data.activeAccountId = existing.id;
          this.store.save();
        }
        this.#discardLocalAccount(id);
        return { account: merged.account, action: 'updated', deduplicated: true, proxyChanged: merged.proxyChanged };
      }

      if (!parsed.account.hasExplicitLabel && refreshed.email) {
        this.store.upsertAccount({ id, label: refreshed.email });
      }
      // 模型目录刷新失败不影响凭据导入，后台会按正常周期再次刷新。
      this.refreshModels(id).catch(() => {});
      return { account: this.store.getAccount(id) || refreshed, action: 'created', deduplicated: false, proxyChanged: false };
    } catch (err) {
      this.#discardLocalAccount(id);
      throw err;
    }
  }

  // 导入时始终生成新的内部账号 ID，避免覆盖本机已有账号或写入可控路径。
  async importAccount(bundle, options = null) {
    if (options && typeof options === 'object' && ('onDuplicate' in options || 'allowRawAuth' in options || 'defaultProxyProtocol' in options)) {
      const result = await this.importAccountWithResult(bundle, {
        onDuplicate: options.onDuplicate ?? 'create',
        allowRawAuth: options.allowRawAuth ?? false,
        defaultProxyProtocol: options.defaultProxyProtocol || 'socks5',
      });
      return result.account;
    }
    const result = await this.importAccountWithResult(bundle, {
      onDuplicate: 'create',
      allowRawAuth: false,
    });
    return result.account;
  }

  async importAccountsBatch(items, { onDuplicate = 'update', defaultProxyProtocol = 'socks5' } = {}) {
    const mode = normalizeDuplicateMode(onDuplicate, 'update');
    if (!Array.isArray(items) || items.length === 0) {
      throw httpError(400, '批量导入需要至少 1 条账号数据', 'invalid_parameter');
    }
    if (items.length > MAX_IMPORT_BATCH_SIZE) {
      throw httpError(400, `单次批量导入最多支持 ${MAX_IMPORT_BATCH_SIZE} 个账号`, 'invalid_parameter');
    }
    const summary = { total: items.length, created: 0, updated: 0, skipped: 0, failed: 0 };
    const results = [];
    const proxyChangedIds = [];
    for (let i = 0; i < items.length; i += 1) {
      try {
        const res = await this.importAccountWithResult(items[i], {
          onDuplicate: mode,
          allowRawAuth: true,
          defaultProxyProtocol,
        });
        summary[res.action] += 1;
        if (res.proxyChanged && res.account?.id) proxyChangedIds.push(res.account.id);
        results.push({
          index: i,
          ok: true,
          action: res.action,
          deduplicated: res.deduplicated,
          accountId: res.account?.id || null,
          email: res.account?.email || null,
          label: res.account?.label || null,
        });
      } catch (err) {
        summary.failed += 1;
        results.push({
          index: i,
          ok: false,
          action: 'failed',
          deduplicated: false,
          accountId: null,
          email: null,
          label: null,
          error: err?.message || String(err),
          code: err?.code || null,
        });
      }
    }
    return { summary, results, proxyChangedIds };
  }

  // ---- app-server 进程 ----

  #writeCodexConfig(home, account = null) {
    const settings = this.store.data.settings;
    const lines = [
      '# 由 codex_local_gateway 生成，每次启动该账号的 app-server 时覆盖',
      'cli_auth_credentials_store = "file"',
      'check_for_update_on_startup = false',
      'approval_policy = "never"',
      'sandbox_mode = "read-only"',
      `web_search = "${settings.webSearch === 'live' ? 'live' : settings.webSearch === 'cached' ? 'cached' : 'disabled'}"`,
      ...(configServiceTier(settings.serviceTierMode) ? [`service_tier = "${configServiceTier(settings.serviceTierMode)}"`] : []),
      '',
      '[features]',
    ];
    if (settings.serviceTierMode === 'fast') lines.push('fast_mode = true');
    if (settings.serviceTierMode === 'standard') lines.push('fast_mode = false');
    // 配置了专属代理 IP 时，禁止 Codex 走宿主系统代理或在代理不可用时回退直连，防止真实出口 IP 泄漏
    if (account?.proxy) {
      for (const name of ['respect_system_proxy', 'system_proxy_fallback']) {
        if (this.featureNames.size === 0 || this.featureNames.has(name)) lines.push(`${name} = false`);
      }
    }
    for (const name of CHAT_ONLY_DISABLED_FEATURES) {
      if (this.featureNames.size === 0 || this.featureNames.has(name)) lines.push(`${name} = false`);
    }
    if (this.featureNames.size > 0 && !this.featureNames.has('multi_agent')) {
      lines.push('', '[agents]', 'enabled = false');
    }
    // Codex 自带的系统技能（imagegen、openai-docs、plugin-creator 等）对网关没用，
    // 还会让模型去读 SKILL.md、白白消耗 token。生图走 image_gen.imagegen 工具，不依赖技能。
    lines.push('', '[skills]', 'include_instructions = false', '', '[skills.bundled]', 'enabled = false');
    fs.writeFileSync(path.join(home, 'config.toml'), `${lines.join('\n')}\n`);
  }

  async clientEnv(id) {
    const account = this.store.getAccount(id);
    return account?.proxy ? this.proxyBridges.envFor(account.proxy) : null;
  }

  async getClient(id) {
    if (this.suspended) throw httpError(503, 'Codex 正在升级，请稍后重试', 'codex_upgrading');
    const existing = this.clients.get(id);
    if (existing && !existing.exited) {
      await existing.start();
      return existing;
    }
    const pending = this.clientStarts.get(id);
    if (pending) return pending;

    const startPromise = (async () => {
      const account = this.store.getAccount(id);
      const proxyEnv = account?.proxy ? await this.proxyBridges.envFor(account.proxy) : null;
      const { home, workspace } = this.paths(id);
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(workspace, { recursive: true });
      this.#writeCodexConfig(home, account);

      const client = new AppServerClient({
        cmd: this.cmd,
        codexHome: home,
        cwd: workspace,
        label: id,
        env: proxyEnv,
        clientInfo: { name: 'codex_cli_rs', title: 'Codex CLI', version: this.codexVersion || '0.175.0' },
      });
      this.clients.set(id, client);
      client.on('exit', () => {
        if (this.clients.get(id) === client) this.clients.delete(id);
      });
      client.on('notification', (method, params) => this.#onNotification(id, method, params));
      try {
        observeAppServerUserAgent((await client.start())?.userAgent);
      } catch (err) {
        if (this.clients.get(id) === client) this.clients.delete(id);
        client.close();
        throw err;
      }
      return client;
    })().finally(() => {
      if (this.clientStarts.get(id) === startPromise) this.clientStarts.delete(id);
    });

    this.clientStarts.set(id, startPromise);
    return startPromise;
  }

  restartAccount(id) {
    this.clientStarts.delete(id);
    const client = this.clients.get(id);
    if (client) {
      this.clients.delete(id);
      if (!client.exited) client.close();
    }
  }

  restartAll() {
    this.clientStarts.clear();
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
  }

  shutdown() {
    this.clientStarts.clear();
    for (const client of this.clients.values()) client.close();
    this.proxyBridges.closeAll();
  }

  #releaseUnusedBridge(proxyUrl) {
    if (!proxyUrl) return;
    const stillUsed = this.store.data.accounts.some((a) => a.proxy === proxyUrl);
    if (!stillUsed) this.proxyBridges.close(proxyUrl);
  }

  #onNotification(id, method, params) {
    if (method === 'account/login/completed') {
      const login = this.logins.get(id);
      if (!login || (params.loginId && params.loginId !== login.loginId)) return;
      this.logins.delete(id);
      const done = (success, error) => {
        const result = { startedAt: login.startedAt, success, error: error || null };
        this.loginResults.set(id, result);
        this.#notifyLoginWaiters(id, result);
      };
      if (params.success) {
        this.refreshStatus(id).then(
          (account) => {
            done(account.status === 'ready', account.error);
            this.refreshModels(id).catch(() => {});
          },
          (err) => done(false, err.message),
        );
      } else {
        const error = params.error || '登录失败';
        // 已登录账号重新登录失败时，原有凭据仍然有效，不改状态。
        if (this.store.getAccount(id)?.status !== 'ready') {
          this.store.upsertAccount({ id, status: 'failed', error });
        }
        done(false, error);
      }
    } else if (method === 'account/rateLimits/updated' && params?.rateLimits) {
      this.#mergeRateLimits(id, params.rateLimits);
    } else if (method === 'warning' || method === 'configWarning' || method === 'deprecationNotice') {
      // Codex 的配置/能力问题只会以警告通知出现（比如工具不可用），打印出来方便排查，同一条只打一次。
      const text = params?.message || [params?.summary, params?.details].filter(Boolean).join(' - ');
      const key = `${method}:${text}`;
      if (text && !this.loggedWarnings.has(key)) {
        this.loggedWarnings.add(key);
        console.warn(`[codex ${method}] ${text}`);
      }
    }
  }

  // 供原生 Responses 转发（WebSocket codex.rate_limits 事件或 HTTP 限额响应头）实时同步账号额度。
  observeRateLimits(id, update) {
    if (!update || typeof update !== 'object') return;
    this.#mergeRateLimits(id, update);
  }

  // 滚动更新是稀疏的：只覆盖有值的字段，null 不清掉已知值。
  #mergeRateLimits(id, update) {
    const account = this.store.getAccount(id);
    if (!account) return;
    const limitId = update.limitId || 'codex';
    const byId = { ...(account.rateLimitsByLimitId || {}) };
    const merged = { ...(byId[limitId] || {}) };
    for (const [key, value] of Object.entries(update)) {
      if (value !== null && value !== undefined) merged[key] = value;
    }
    byId[limitId] = merged;
    const patch = { id, rateLimitsByLimitId: byId };
    if (limitId === 'codex') patch.rateLimits = merged;
    this.store.upsertAccount(patch);
  }

  // ---- 登录与代理配置 ----

  createAccount(label, { proxy = null, defaultProtocol = 'socks5' } = {}) {
    const normalizedProxy = proxy != null ? normalizeProxyUrl(proxy, { defaultProtocol }) : null;
    const id = crypto.randomUUID().slice(0, 8);
    return this.store.upsertAccount({
      id,
      label: label || `账号 ${this.store.data.accounts.length + 1}`,
      status: 'pending',
      email: null,
      planType: null,
      error: null,
      proxy: normalizedProxy,
      proxyCheck: null,
      rateLimits: null,
      rateLimitResetCredits: null,
      rateLimitResetCreditsCheckedAt: null,
      rateLimitResetCreditsError: null,
      rateLimitResetSupported: null,
      rateLimitResetPending: null,
      createdAt: new Date().toISOString(),
      lastCheckedAt: null,
    });
  }

  updateProxy(id, rawProxy, { defaultProtocol = 'socks5' } = {}) {
    const before = this.store.getAccount(id);
    if (!before) throw httpError(404, '账号不存在');
    const previousProxy = before.proxy || null;
    const nextProxy = rawProxy == null
      ? null
      : normalizeProxyUrl(rawProxy, { defaultProtocol, existingProxy: previousProxy });
    const changed = previousProxy !== nextProxy;
    const saved = this.store.upsertAccount({
      id,
      proxy: nextProxy,
      proxyCheck: changed ? null : (before.proxyCheck || null),
    });
    this.clearCooldown?.(id);
    if (changed) {
      this.restartAccount(id);
      this.#releaseUnusedBridge(previousProxy);
    }
    return { account: saved, changed, previousProxy };
  }

  async testProxy(id, { proxy, defaultProtocol = 'socks5', probeUrl, timeoutMs, fetchFn } = {}) {
    if (id != null) {
      const before = this.store.getAccount(id);
      if (!before) throw httpError(404, '账号不存在');
      const targetProxy = proxy !== undefined
        ? normalizeProxyUrl(proxy, { defaultProtocol, existingProxy: before.proxy || null })
        : (before.proxy || null);
      if (!targetProxy) throw httpError(400, '该账号尚未配置代理 IP，请先输入代理地址', 'invalid_proxy');
      const result = await probeAccountProxy(targetProxy, { probeUrl, timeoutMs, fetchFn });
      if (this.store.getAccount(id)?.proxy === targetProxy) {
        this.store.upsertAccount({ id, proxyCheck: result });
        if (result.ok) this.clearCooldown?.(id);
      }
      return result;
    }
    const targetProxy = normalizeProxyUrl(proxy, { defaultProtocol });
    if (!targetProxy) throw httpError(400, '请先输入要测试的代理地址', 'invalid_proxy');
    return probeAccountProxy(targetProxy, { probeUrl, timeoutMs, fetchFn });
  }

  // method: 'browser' 走本机浏览器 OAuth 回调；'device' 走设备码。
  async startLogin(id, method) {
    return this.#changeAccount(id, async () => {
      await this.cancelLogin(id);
      const client = await this.getClient(id);
      const result = await client.request('account/login/start', {
        type: method === 'device' ? 'chatgptDeviceCode' : 'chatgpt',
      });
      const login = {
        loginId: result.loginId,
        method,
        authUrl: result.authUrl || null,
        verificationUrl: result.verificationUrl || null,
        userCode: result.userCode || null,
        startedAt: new Date().toISOString(),
      };
      this.logins.set(id, login);
      // 已登录的账号重新登录时保持可用，登录完成后再刷新信息。
      if (this.store.getAccount(id).status !== 'ready') {
        this.store.upsertAccount({ id, status: 'pending', error: null });
      }
      return login;
    });
  }

  async #changeAccount(id, change) {
    if (!this.store.getAccount(id)) throw httpError(404, '账号不存在');
    if (this.rateLimitResetRequests.has(id)) {
      throw httpError(409, '该账号正在兑换额度重置，请等待操作完成后再登录或删除', 'reset_in_progress');
    }
    if (this.accountChanges.has(id)) throw httpError(409, '该账号正在登录或删除，请稍后重试', 'account_busy');
    this.accountChanges.add(id);
    try { return await change(); } finally { this.accountChanges.delete(id); }
  }

  async cancelLogin(id) {
    const login = this.logins.get(id);
    if (!login) return;
    this.logins.delete(id);
    this.#notifyLoginWaiters(id, { startedAt: login.startedAt, success: false, error: '已取消登录', cancelled: true });
    const client = this.clients.get(id);
    if (client && !client.exited) {
      await client.request('account/login/cancel', { loginId: login.loginId }).catch(() => {});
    }
    if (this.store.getAccount(id)?.status === 'pending') {
      this.store.upsertAccount({ id, status: 'failed', error: '已取消登录' });
    }
  }

  // 远端 OAuth 流水线启动：支持按邮箱预去重（skip / update / create），复用或新建账号并发起浏览器登录。
  async startPipelineLogin({
    email = null,
    label = null,
    proxy = null,
    proxyProtocol = 'socks5',
    onDuplicate = 'update',
  } = {}) {
    const mode = normalizeDuplicateMode(onDuplicate, 'update');
    const normalizedEmail = normalizeAccountEmail(email);
    const normalizedProxy = proxy != null && String(proxy).trim()
      ? normalizeProxyUrl(String(proxy), { defaultProtocol: proxyProtocol })
      : null;

    const existing = mode === 'create' || !normalizedEmail ? null : this.findAccountByEmail(normalizedEmail);
    if (existing) {
      if (mode === 'skip') {
        return {
          action: 'skipped',
          targetAction: 'skip',
          deduplicated: true,
          isNew: false,
          proxyChanged: false,
          account: existing,
          login: null,
        };
      }
      let proxyChanged = false;
      if (normalizedProxy) {
        const updated = this.updateProxy(existing.id, normalizedProxy, { defaultProtocol: proxyProtocol });
        proxyChanged = updated.changed;
      }
      if (typeof label === 'string' && label.trim()) {
        this.store.upsertAccount({ id: existing.id, label: label.trim().slice(0, 200) });
      }
      const login = await this.startLogin(existing.id, 'browser');
      return {
        action: 'login',
        targetAction: 'update',
        deduplicated: false,
        isNew: false,
        proxyChanged,
        account: this.store.getAccount(existing.id) || existing,
        login,
      };
    }

    const account = this.createAccount(
      (typeof label === 'string' && label.trim()) || normalizedEmail || '',
      { proxy: normalizedProxy, defaultProtocol: proxyProtocol },
    );
    try {
      const login = await this.startLogin(account.id, 'browser');
      return {
        action: 'login',
        targetAction: 'create',
        deduplicated: false,
        isNew: true,
        proxyChanged: false,
        account: this.store.getAccount(account.id) || account,
        login,
      };
    } catch (err) {
      this.#discardLocalAccount(account.id);
      throw err;
    }
  }

  async abortPipelineLogin(id, { cleanupIfNew = false } = {}) {
    const account = this.store.getAccount(id);
    if (!account) return { ok: true, removed: false };
    await this.cancelLogin(id);
    const current = this.store.getAccount(id);
    if (cleanupIfNew && current && current.status !== 'ready') {
      this.#discardLocalAccount(id);
      return { ok: true, removed: true };
    }
    return { ok: true, removed: false };
  }

  // 远程访问后台或本机无法自动回调 1455/1457 端口时，允许把浏览器跳转后的本地回调 URL 粘贴给网关：
  // 校验 URL 属于本次登录的本机回环回调（防 SSRF / 误贴旧链接），转交给 Codex 本机回调监听，
  // 若 Codex 返回 302 到同端口 /success 则自动完成两步握手（见 codex-rs/login/src/server.rs），
  // 最后等待 account/login/completed + refreshStatus 确认账号真实就绪。
  async completeBrowserLogin(id, callbackUrl, {
    fetchImpl = this.fetch,
    timeoutMs = 30_000,
    dedupeByEmail = false,
    onDuplicate = 'update',
  } = {}) {
    const existing = this.store.getAccount(id);
    if (!existing) throw httpError(404, '账号不存在');
    const mode = dedupeByEmail ? normalizeDuplicateMode(onDuplicate, 'update') : null;

    const finalize = async (done) => {
      if (!dedupeByEmail) return done;
      return this.#dedupeCompletedLogin(id, done, mode);
    };

    const inflight = this.loginCallbacks.get(id);
    if (inflight) return inflight;

    const login = this.logins.get(id);
    if (!login) {
      const previous = this.loginResults.get(id);
      if (previous?.success && existing.status === 'ready') {
        return finalize({ ok: true, alreadyCompleted: true, account: existing });
      }
      throw httpError(409, '当前没有进行中的浏览器登录，请重新发起浏览器登录', 'no_pending_login');
    }
    if (login.method !== 'browser') {
      throw httpError(400, '当前不是浏览器登录流程，无需提交回调链接', 'invalid_login_method');
    }

    const expected = parseExpectedBrowserLogin(login.authUrl);
    const validated = validateBrowserCallbackUrl(callbackUrl, expected);

    const run = (async () => {
      const waiter = this.#waitForLoginResult(id, login.startedAt, timeoutMs);
      const targetUrl = `http://127.0.0.1:${validated.port}${validated.pathname}${validated.search}`;
      let res;
      try {
        res = await fetchImpl(targetUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(Math.min(timeoutMs, 20_000)),
        });
      } catch {
        const settled = this.loginResults.get(id);
        if (settled?.startedAt === login.startedAt) {
          waiter.cancel();
          return finalize(this.#finishBrowserCallback(id, settled));
        }
        waiter.cancel();
        throw httpError(409, '无法连接本机 Codex 登录回调服务（可能已超时或端口已关闭），请重新发起浏览器登录', 'login_server_unavailable');
      }

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.('location') || '';
        await res.body?.cancel?.().catch(() => {});
        const localSuccess = resolveLocalSuccessRedirect(location, targetUrl, validated.port);
        if (localSuccess) {
          try {
            const doneRes = await fetchImpl(localSuccess, {
              method: 'GET',
              redirect: 'manual',
              signal: AbortSignal.timeout(Math.min(timeoutMs, 10_000)),
            });
            await doneRes.body?.cancel?.().catch(() => {});
          } catch {
            // 如果本地服务在回包后立即退出，继续等 account/login/completed 通知即可。
          }
        }
      } else if (res.status === 400) {
        const snippet = await readShortText(res, 1024);
        if (/state mismatch/i.test(snippet)) {
          waiter.cancel();
          throw httpError(400, '回调链接中的 state 校验失败，请重新打开当前登录页并复制最新的回调链接', 'callback_state_mismatch');
        }
      } else {
        await res.body?.cancel?.().catch(() => {});
      }

      const result = await waiter.promise;
      if (!result) {
        // 极端情况下回调已完成但通知延迟：主动查一次 account/read 做最终确认。
        const refreshed = await this.refreshStatus(id).catch(() => null);
        if (refreshed?.status === 'ready') {
          this.logins.delete(id);
          const fallbackResult = { startedAt: login.startedAt, success: true, error: null };
          this.loginResults.set(id, fallbackResult);
          return finalize({ ok: true, account: refreshed });
        }
        throw httpError(504, '已提交回调链接，但等待 Codex 完成登录验证超时，请稍后刷新账号状态或重试', 'login_verify_timeout');
      }
      return finalize(this.#finishBrowserCallback(id, result));
    })().finally(() => {
      if (this.loginCallbacks.get(id) === run) this.loginCallbacks.delete(id);
    });

    this.loginCallbacks.set(id, run);
    return run;
  }

  async #dedupeCompletedLogin(id, done, mode) {
    const account = done?.account;
    if (!account?.email || mode === 'create') {
      return { ...done, action: 'created', deduplicated: false };
    }
    const other = this.findAccountByEmail(account.email, { excludeId: id });
    if (!other) {
      return { ...done, action: 'created', deduplicated: false };
    }
    if (mode === 'skip') {
      this.#discardLocalAccount(id);
      return { ok: true, action: 'skipped', deduplicated: true, account: other };
    }
    const srcAuthPath = path.join(this.paths(id).home, 'auth.json');
    let auth;
    if (fs.existsSync(srcAuthPath)) {
      auth = JSON.parse(fs.readFileSync(srcAuthPath, 'utf8'));
    }
    const merged = await this.#mergeCredentialsIntoAccount(other.id, {
      auth,
      proxy: account.proxy || undefined,
    });
    if (this.store.data.activeAccountId === id) {
      this.store.data.activeAccountId = other.id;
      this.store.save();
    }
    this.#discardLocalAccount(id);
    return {
      ok: true,
      action: 'updated',
      deduplicated: true,
      proxyChanged: merged.proxyChanged,
      account: merged.account,
    };
  }

  #finishBrowserCallback(id, result) {
    if (result.success) {
      const account = this.store.getAccount(id);
      if (account?.status !== 'ready') {
        throw httpError(502, account?.error || '回调已处理，但账号尚未就绪，请刷新检查', 'account_not_ready');
      }
      return { ok: true, account };
    }
    throw httpError(400, result.error || '浏览器登录验证失败，请重新登录', 'login_failed');
  }

  #waitForLoginResult(id, startedAt, timeoutMs) {
    const existing = this.loginResults.get(id);
    if (existing?.startedAt === startedAt) {
      return { promise: Promise.resolve(existing), cancel() {} };
    }
    let settled = false;
    let timer = null;
    let entry = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      const set = this.loginWaiters.get(id);
      if (set && entry) {
        set.delete(entry);
        if (set.size === 0) this.loginWaiters.delete(id);
      }
    };
    let resolvePromise;
    const promise = new Promise((resolve) => {
      resolvePromise = resolve;
      entry = {
        startedAt,
        resolve: (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
      };
      let set = this.loginWaiters.get(id);
      if (!set) this.loginWaiters.set(id, (set = new Set()));
      set.add(entry);
      if (timeoutMs > 0) {
        timer = setTimeout(() => entry.resolve(null), timeoutMs);
        timer.unref?.();
      }
    });
    return {
      promise,
      cancel: () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(null);
      },
    };
  }

  #notifyLoginWaiters(id, result) {
    const set = this.loginWaiters.get(id);
    if (!set) return;
    for (const waiter of [...set]) {
      if (waiter.startedAt === result.startedAt) waiter.resolve(result);
    }
  }

  // ---- 状态 ----

  async refreshStatus(id) {
    if (!this.store.getAccount(id)) throw httpError(404, '账号不存在');
    const client = await this.getClient(id);
    const { account } = await client.request('account/read', { refreshToken: false });
    const patch = { id, lastCheckedAt: new Date().toISOString() };

    if (account?.type === 'chatgpt') {
      Object.assign(patch, { status: 'ready', email: account.email, planType: account.planType, error: null });
      const resetVersion = this.rateLimitResetVersions.get(id);
      try {
        const limits = await client.request('account/rateLimits/read', {});
        // 兑换前发出的读取不能在兑换后覆盖新的额度信息。
        if (resetVersion === this.rateLimitResetVersions.get(id)) Object.assign(patch, rateLimitsPatch(limits));
      } catch (err) {
        const msg = String(err?.message || err);
        if (!this.logins.has(id) && /token_revoked|invalid_grant|invalidated oauth token/i.test(msg)) {
          this.clearCooldown?.(id);
          this.#clearSessionOwnerForAccount?.(id);
          Object.assign(patch, {
            status: 'expired',
            error: `账号登录凭据已失效，请重新登录（${msg.slice(0, 240)}）`,
          });
        } else if (resetVersion === this.rateLimitResetVersions.get(id)) {
          patch.error = `读取额度失败：${msg}`;
          patch.rateLimitResetCreditsError = patch.error;
        }
      }
    } else if (!this.logins.has(id)) {
      Object.assign(patch, {
        status: account ? 'failed' : 'expired',
        error: account ? `不是 ChatGPT 登录（${account.type}）` : '未登录或登录已失效，请重新登录',
        rateLimitResetCredits: null,
        rateLimitResetCreditsCheckedAt: null,
        rateLimitResetSupported: null,
        rateLimitResetCreditsError: null,
      });
    }

    // 读取期间账号可能已被删除，不能通过 upsert 将其重新创建。
    if (!this.store.getAccount(id)) throw httpError(404, '账号已删除');
    const saved = this.store.upsertAccount(patch);
    if (saved.status === 'ready' && !this.store.data.activeAccountId) {
      this.setActive(id);
    }
    return saved;
  }

  // 仅由后台按钮主动兑换。一次逻辑操作始终沿用调用方的 key；未知结果保留待确认记录，
  // 即使超时、刷新页面或网关重启，也不能换一个 key 再消耗一张重置券。
  async consumeRateLimitReset(id, input = {}) {
    const account = this.store.getAccount(id);
    if (!account) throw httpError(404, '账号不存在');
    if (account.status !== 'ready') throw httpError(409, '账号尚未登录成功，请先登录或刷新账号状态', 'account_not_ready');
    if (this.accountChanges.has(id) || this.logins.has(id)) {
      throw httpError(409, '该账号正在登录或删除，请完成当前操作后再兑换额度重置', 'account_busy');
    }
    const { idempotencyKey, creditId } = input || {};
    if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 200) {
      throw httpError(400, 'idempotencyKey 必须是非空字符串（最多 200 字符）', 'invalid_parameter');
    }
    if (creditId !== undefined && (typeof creditId !== 'string' || !creditId.trim() || creditId.length > 500)) {
      throw httpError(400, 'creditId 必须是非空字符串（最多 500 字符）', 'invalid_parameter');
    }
    const matches = (pending) => pending.idempotencyKey === idempotencyKey && pending.creditId === creditId;
    const running = this.rateLimitResetRequests.get(id);
    if (running) {
      if (!matches(running)) throw httpError(409, '该账号正在兑换额度重置，请等待当前操作完成', 'reset_in_progress');
      return running.promise;
    }
    if (account.rateLimitResetPending && !matches(account.rateLimitResetPending)) {
      throw httpError(409, '上一次额度重置结果尚未确认，请沿用原操作重试查询结果', 'reset_pending');
    }
    const run = (async () => {
      const client = await this.getClient(id);
      const current = await client.request('account/read', { refreshToken: false });
      if (current?.account?.type !== 'chatgpt') {
        throw httpError(409, '额度重置需要有效的 ChatGPT 账号登录，请先重新登录', 'account_not_ready');
      }
      // account/read 只含邮箱/套餐，不能区分同邮箱下的不同工作区。
      // 优先使用官方额度快照的 accountId；旧服务没提供时只临时读取已有认证中的 ID。
      let identityLimits;
      try { identityLimits = await client.request('account/rateLimits/read', {}); } catch {}
      const snapshotId = identityLimits?.accountId;
      const accountId = typeof snapshotId === 'string' && snapshotId.trim()
        ? snapshotId : (await this.responsesAuth(id)).accountId;
      const identity = resetAccountIdentity(current.account, accountId);
      if (!identity.email || !identity.accountId) throw httpError(502, 'Codex 未返回账号身份，无法安全兑换额度重置', 'reset_identity_unavailable');
      const prior = account.rateLimitResetPending;
      if (prior && !sameResetAccount(prior.accountIdentity, identity)) {
        throw httpError(409, '待确认的重置操作属于另一个账号，请重新登录原账号后确认；如需更换账号，请删除此账号记录后重新添加', 'reset_account_changed');
      }
      const pending = prior || { idempotencyKey, ...(creditId !== undefined ? { creditId } : {}), accountIdentity: identity, startedAt: new Date().toISOString() };
      this.store.upsertAccount({ id, rateLimitResetPending: pending });
      this.rateLimitResetVersions.set(id, (this.rateLimitResetVersions.get(id) || 0) + 1);
      let result;
      try {
        result = await client.request('account/rateLimitResetCredit/consume', { idempotencyKey, ...(creditId !== undefined ? { creditId } : {}) });
      } catch (err) {
        if (err.rpcError?.code === -32601) {
          const message = '当前 Codex 不支持兑换额度重置，请在后台升级 Codex 后重试';
          this.store.upsertAccount({ id, rateLimitResetPending: null, rateLimitResetSupported: false, rateLimitResetCreditsError: message });
          throw httpError(501, message, 'reset_unsupported');
        }
        this.store.upsertAccount({ id, rateLimitResetCreditsError: '重置结果尚未确认，请沿用原操作重试，避免重复消耗重置次数' });
        throw err;
      }
      if (!['reset', 'alreadyRedeemed', 'nothingToReset', 'noCredit'].includes(result?.outcome)) {
        this.store.upsertAccount({ id, rateLimitResetCreditsError: 'Codex 返回了未知重置结果，请沿用原操作重试确认' });
        throw httpError(502, 'Codex 返回了未知的额度重置结果', 'invalid_reset_response');
      }
      this.rateLimitResetVersions.set(id, (this.rateLimitResetVersions.get(id) || 0) + 1);
      this.store.upsertAccount({ id, rateLimitResetPending: null, rateLimitResetSupported: true });
      let refreshError = null;
      try {
        const limits = await client.request('account/rateLimits/read', {});
        this.store.upsertAccount({ id, ...rateLimitsPatch(limits) });
      } catch (err) {
        refreshError = `重置结果已确认，但刷新额度失败：${err.message}`;
        this.store.upsertAccount({ id, rateLimitResetCreditsError: refreshError });
      }
      return { outcome: result.outcome, account: this.store.getAccount(id), refreshError };
    })().finally(() => this.rateLimitResetRequests.delete(id));
    this.rateLimitResetRequests.set(id, { idempotencyKey, creditId, promise: run });
    return run;
  }

  setActive(id) {
    const account = this.store.getAccount(id);
    if (!account) throw httpError(404, '账号不存在');
    if (account.status !== 'ready') throw httpError(400, '账号还没有登录成功');
    this.store.data.activeAccountId = id;
    this.store.save();
    this.refreshModels(id).catch(() => {});
  }

  async remove(id) {
    return this.#changeAccount(id, async () => {
      const oldProxy = this.store.getAccount(id)?.proxy || null;
      await this.cancelLogin(id);
      this.clientStarts.delete(id);
      const client = this.clients.get(id);
      if (client && !client.exited) {
        await client.request('account/logout', {}).catch(() => {});
        client.close();
      }
      this.clients.delete(id);
      this.installationIds.delete(id);
      this.clearCooldown(id);
      this.#clearSessionOwnerForAccount(id);
      this.keyBindings.clearAccount(id);
      this.store.removeAccount(id);
      this.#releaseUnusedBridge(oldProxy);
      // 等子进程退出后再删目录，Windows 上文件被占用时删除会失败。
      setTimeout(() => {
        fs.rm(this.paths(id).root, { recursive: true, force: true }, () => {});
      }, 4000).unref();
    });
  }

  // ---- 对外服务使用 ----

  activeAccount() {
    const id = this.store.data.activeAccountId;
    const account = id ? this.store.getAccount(id) : null;
    if (!account) throw httpError(503, '没有可用的当前账号，请先在管理后台添加并选择账号', 'no_active_account');
    if (account.status !== 'ready') {
      throw httpError(503, `当前账号状态为 ${account.status}，请在管理后台处理`, 'account_not_ready');
    }
    return account;
  }

  #pauseExhausted() {
    return Boolean(this.store.data.settings.autoDisableOnQuota);
  }

  #quotaThreshold() {
    return quotaPausePercent(this.store.data.settings.quotaDisablePercent);
  }

  // 账号现在能不能接请求：已登录、没有手动停用、没有因为额度达到停用阈值被自动停用。
  usable(account) {
    return accountUsable(account, { pauseExhausted: this.#pauseExhausted(), quotaThreshold: this.#quotaThreshold() });
  }

  // 请求遇到 429 后尽快刷新这个账号的额度：额度真的用完时「额度用完自动停用」立即生效，不用等后台定时刷新。
  // 明确命中 usage_limit_reached 时缩短节流间隔至 5 秒，加速同步真实额度与自动停用状态。
  refreshAfterLimit(id, { force = false } = {}) {
    const last = this.limitRefreshedAt.get(id) || 0;
    const minInterval = force ? USAGE_LIMIT_REFRESH_MIN_MS : LIMIT_REFRESH_MS;
    if (this.suspended || Date.now() - last < minInterval || this.store.getAccount(id)?.status !== 'ready') return;
    this.limitRefreshedAt.set(id, Date.now());
    this.refreshStatus(id).catch(() => {});
  }

  #activeCooldownEntry(map, key, now) {
    const entry = map.get(key);
    if (!entry) return null;
    if (entry.until <= now) {
      // 保留最近 5 分钟的连续失败计数用于指数退避（否则冷却一结束就被删掉，下次失败永远从 failures=1 重新开始）；
      // 超过记忆窗口或单次请求成功后立即清空。
      if (entry.until <= now - COOLDOWN_MEMORY_MS) map.delete(key);
      return null;
    }
    return entry;
  }

  #mergeCooldownEntries(acct, mod) {
    if (acct && mod) {
      const primary = mod.until > acct.until ? mod : acct;
      return {
        ...primary,
        until: Math.max(acct.until, mod.until),
        shield: Boolean(acct.shield || mod.shield),
      };
    }
    return acct || mod || null;
  }

  #longestModelCooldown(id, now) {
    const prefix = `${id}\0`;
    let best = null;
    for (const key of [...this.modelCooldowns.keys()]) {
      if (!key.startsWith(prefix)) continue;
      const entry = this.#activeCooldownEntry(this.modelCooldowns, key, now);
      if (entry && (!best || entry.until > best.until)) best = entry;
    }
    return best;
  }

  #proxyExitKey(account) {
    const ip = account?.proxyCheck?.ip;
    if (typeof ip === 'string' && ip.trim()) return `ip:${ip.trim().toLowerCase()}`;
    const p = account?.proxy;
    if (typeof p === 'string' && p.trim()) return `url:${p.trim()}`;
    return null;
  }

  #sharedProxyPeers(id) {
    const account = this.store.getAccount(id);
    const exitKey = this.#proxyExitKey(account);
    if (!exitKey) return null;
    const peers = [];
    for (const a of this.store.data.accounts || []) {
      if (a && this.usable(a) && this.#proxyExitKey(a) === exitKey) peers.push(a.id);
    }
    return peers.length >= 2 ? { exitKey, peers } : null;
  }

  #effectiveLoad(id, now = Date.now()) {
    const base = this.queue.snapshot(id, now);
    const shared = this.#sharedProxyPeers(id);
    if (!shared) return base;
    let active = 0;
    let subagentActive = 0;
    let recent = 0;
    for (const peerId of shared.peers) {
      const snap = peerId === id ? base : this.queue.snapshot(peerId, now);
      active += snap?.active || 0;
      subagentActive += snap?.subagentActive || 0;
      recent += snap?.recent || 0;
    }
    return { ...base, active, subagentActive, recent };
  }

  #proxyCooldownForAccount(id, now, model = null) {
    const shared = this.#sharedProxyPeers(id);
    if (!shared) return null;
    const base = this.#activeCooldownEntry(this.proxyCooldowns, shared.exitKey, now);
    const modelKey = normalizeModelKey(model);
    if (modelKey) {
      const mod = this.#activeCooldownEntry(this.proxyCooldowns, `${shared.exitKey}\0${modelKey}`, now);
      return this.#mergeCooldownEntries(base, mod);
    }
    const prefix = `${shared.exitKey}\0`;
    let bestMod = null;
    for (const key of [...this.proxyCooldowns.keys()]) {
      if (!key.startsWith(prefix)) continue;
      const entry = this.#activeCooldownEntry(this.proxyCooldowns, key, now);
      if (entry && (!bestMod || entry.until > bestMod.until)) bestMod = entry;
    }
    return this.#mergeCooldownEntries(base, bestMod);
  }

  #setSharedProxyCooldown(exitKey, modelKey, entry) {
    const pKey = modelKey ? `${exitKey}\0${modelKey}` : exitKey;
    const prev = this.proxyCooldowns.get(pKey);
    this.proxyCooldowns.delete(pKey);
    this.proxyCooldowns.set(pKey, {
      ...entry,
      sharedProxy: true,
      until: Math.max(prev?.until || 0, entry.until),
      shield: Boolean(entry.shield || (prev && prev.until > entry.updatedAt && prev.shield)),
    });
    while (this.proxyCooldowns.size > MAX_PROXY_COOLDOWNS) {
      this.proxyCooldowns.delete(this.proxyCooldowns.keys().next().value);
    }
  }

  // 查询账号的活跃冷却信息：
  // - 传入 model 时：返回账号级冷却、该 (账号, 模型) 过载冷却及同代理出口 IP 联动冷却的合并结果；
  // - 未传 model 时（例如后台列表展示）：返回账号级冷却或该账号当前最长的单模型/同代理过载冷却。
  cooldownInfo(id, now = Date.now(), model = null) {
    const acct = this.#activeCooldownEntry(this.cooldowns, id, now);
    const modelKey = normalizeModelKey(model);
    const mod = modelKey
      ? this.#activeCooldownEntry(this.modelCooldowns, `${id}\0${modelKey}`, now)
      : this.#longestModelCooldown(id, now);
    const own = this.#mergeCooldownEntries(acct, mod);
    const proxyCd = this.#proxyCooldownForAccount(id, now, model);
    return this.#mergeCooldownEntries(own, proxyCd);
  }

  #routingCooldown(id, now = Date.now(), model = null) {
    const acct = this.#activeCooldownEntry(this.cooldowns, id, now);
    const modelKey = normalizeModelKey(model);
    const mod = modelKey ? this.#activeCooldownEntry(this.modelCooldowns, `${id}\0${modelKey}`, now) : null;
    const own = this.#mergeCooldownEntries(acct, mod);
    const proxyCd = this.#proxyCooldownForAccount(id, now, model);
    return this.#mergeCooldownEntries(own, proxyCd);
  }

  isCooling(id, now = Date.now(), model = null) {
    return Boolean(this.#routingCooldown(id, now, model));
  }

  isCoolingShielded(id, now = Date.now(), model = null) {
    const info = this.#routingCooldown(id, now, model);
    return Boolean(info && info.shield && info.until > now);
  }

  // 当候选账号全部处于上游明确指示（Retry-After > 2s）或连续过载/限流触发的冷却保护中时，
  // 立即构造带剩余 Retry-After 的 503/429 错误，停止每几秒反复撞击上游导致限流窗口无法衰减。
  coolingShieldError(accounts, model = null, now = Date.now()) {
    const list = Array.isArray(accounts) ? accounts : [];
    if (!list.length) return null;
    let earliestUntil = Infinity;
    let allRateLimit = true;
    let allUsageLimit = true;
    for (const account of list) {
      const info = account ? this.#routingCooldown(account.id, now, model) : null;
      if (!info || !info.shield || info.until <= now) return null;
      if (info.until < earliestUntil) earliestUntil = info.until;
      if (info.reason !== 'rate_limit' && info.reason !== 'usage_limit') allRateLimit = false;
      if (info.reason !== 'usage_limit') allUsageLimit = false;
    }
    if (!Number.isFinite(earliestUntil)) return null;
    const retryAfter = Math.max(1, Math.ceil((earliestUntil - now) / 1000));
    const modelLabel = normalizeModelKey(model);
    const err = allUsageLimit
      ? httpError(429, `所有可用账号当前均已达到额度上限冷却保护中（约 ${retryAfter} 秒后重试）`, 'usage_limit_reached')
      : allRateLimit
        ? httpError(429, `所有可用账号当前均处于上游限流冷却保护中（约 ${retryAfter} 秒后恢复）`, 'rate_limit_exceeded')
        : httpError(503, `所有可用账号当前均处于上游过载冷却保护中（${modelLabel ? `模型 ${modelLabel}，` : ''}约 ${retryAfter} 秒后恢复）`, 'server_is_overloaded');
    err.retryAfter = retryAfter;
    err.coolingShield = true;
    if (allUsageLimit) err.usageLimitReached = true;
    if (!allRateLimit) err.upstreamOverloaded = true;
    err.details = { coolingShield: true, retryAfter, ...(modelLabel ? { model: modelLabel } : {}) };
    return err;
  }

  clearCooldown(id) {
    const account = this.store.getAccount(id);
    const exitKey = this.#proxyExitKey(account);
    this.cooldowns.delete(id);
    const prefix = `${id}\0`;
    for (const key of [...this.modelCooldowns.keys()]) {
      if (key.startsWith(prefix)) this.modelCooldowns.delete(key);
    }
    if (exitKey) {
      this.proxyCooldowns.delete(exitKey);
      const pPrefix = `${exitKey}\0`;
      for (const key of [...this.proxyCooldowns.keys()]) {
        if (key.startsWith(pPrefix)) this.proxyCooldowns.delete(key);
      }
    }
  }

  // 根据每次上游尝试的真实结果自动维护账号短时冷却（429 限流、代理连接失败、过载、上游连接异常）：
  // - 503 过载若带 model，则按 (账号, 模型) 隔离冷却，避免单个模型过载误伤同一账号上的其他模型；
  //   但若同一账号同时出现 >= 2 个不同模型活跃过载，立即升级为账号级冷却保护（shield），阻止第 3/4/5 个模型继续撞击上游；
  // - 遵循上游 Retry-After 最长至 600s（10 分钟）；收到长 Retry-After（>2s）或连续 2 次以上过载/限流后开启冷却保护（shield）；
  // - 仅当成功尝试的开始时间 startedAt >= 冷却记录时间 updatedAt 时才解除冷却，防止先发起的在途旧请求晚到 200 误清刚生效的 503 冷却。
  observeAttempt(event, now = Date.now()) {
    const id = event?.id;
    const account = id ? this.store.getAccount(id) : null;
    if (!account) return;
    const modelKey = normalizeModelKey(event.model);
    const startedAt = Number.isFinite(event.startedAt) ? event.startedAt : now;
    const exitKey = this.#proxyExitKey(account);
    if (event.ok) {
      const acctEntry = this.cooldowns.get(id);
      if (acctEntry && startedAt >= (acctEntry.updatedAt ?? 0)) {
        this.cooldowns.delete(id);
      }
      if (modelKey) {
        const key = `${id}\0${modelKey}`;
        const modEntry = this.modelCooldowns.get(key);
        if (modEntry && startedAt >= (modEntry.updatedAt ?? 0)) {
          this.modelCooldowns.delete(key);
        }
      } else {
        const prefix = `${id}\0`;
        for (const [key, modEntry] of [...this.modelCooldowns.entries()]) {
          if (key.startsWith(prefix) && startedAt >= (modEntry.updatedAt ?? 0)) {
            this.modelCooldowns.delete(key);
          }
        }
      }
      if (exitKey) {
        const pAcct = this.proxyCooldowns.get(exitKey);
        if (pAcct && startedAt >= (pAcct.updatedAt ?? 0)) this.proxyCooldowns.delete(exitKey);
        if (modelKey) {
          const pModKey = `${exitKey}\0${modelKey}`;
          const pMod = this.proxyCooldowns.get(pModKey);
          if (pMod && startedAt >= (pMod.updatedAt ?? 0)) this.proxyCooldowns.delete(pModKey);
        }
      }
      if (event.sessionScope) {
        const sRec = this.sessionOverloads.get(event.sessionScope);
        if (sRec && startedAt >= (sRec.updatedAt ?? 0)) {
          this.sessionOverloads.delete(event.sessionScope);
        }
      }
      return;
    }
    const status = Number(event.status) || 500;
    const code = event.code || null;
    if (CLIENT_ERROR_CODES.has(code) || status === 400 || status === 413 || status === 422 || status === 499) {
      return;
    }
    const isOverload = status === 503 || OVERLOAD_ERROR_CODES.has(code);
    const retryMs = parseRetryAfterMs(event.retryAfter, now);
    const shared = this.#sharedProxyPeers(id);
    if (isOverload && modelKey) {
      const key = `${id}\0${modelKey}`;
      const prev = this.modelCooldowns.get(key);
      const failures = (prev && prev.until > now - COOLDOWN_MEMORY_MS ? prev.failures : 0) + 1;
      const backoffMs = Math.min(120_000, 15_000 * (2 ** Math.min(failures - 1, 3)));
      const durationMs = retryMs != null ? Math.max(backoffMs, retryMs) : backoffMs;
      const shield = Boolean(
        (retryMs != null && retryMs > COOLING_SHIELD_MIN_RETRY_AFTER_MS)
        || failures >= 2
        || (prev && prev.until > now && prev.shield),
      );
      const until = Math.max(prev?.until || 0, now + durationMs);
      this.modelCooldowns.delete(key);
      this.modelCooldowns.set(key, {
        model: modelKey,
        until,
        reason: 'overloaded',
        status,
        code,
        failures,
        retryAfterMs: retryMs,
        shield,
        updatedAt: now,
      });
      while (this.modelCooldowns.size > MAX_MODEL_COOLDOWNS) {
        this.modelCooldowns.delete(this.modelCooldowns.keys().next().value);
      }
      // 多模型同时过载（>= 2 个不同模型处于活跃 503 冷却）说明已升级为账号级限流，立即激活账号级冷却保护。
      const prefix = `${id}\0`;
      let activeOverloadedModels = 0;
      let maxUntil = until;
      for (const [mKey, mEntry] of this.modelCooldowns.entries()) {
        if (!mKey.startsWith(prefix)) continue;
        if (mEntry.reason === 'overloaded' && mEntry.until > now) {
          activeOverloadedModels++;
          if (mEntry.until > maxUntil) maxUntil = mEntry.until;
        }
      }
      if (activeOverloadedModels >= 2) {
        const prevAcct = this.cooldowns.get(id);
        const acctFailures = Math.max(
          activeOverloadedModels,
          (prevAcct && prevAcct.until > now - COOLDOWN_MEMORY_MS ? prevAcct.failures : 0) + 1,
        );
        this.cooldowns.set(id, {
          until: Math.max(prevAcct?.until || 0, maxUntil),
          reason: 'overloaded',
          status,
          code,
          failures: acctFailures,
          retryAfterMs: retryMs,
          shield: true,
          updatedAt: now,
        });
      }
      if (shared) {
        const proxyDur = Math.min(durationMs, SHARED_PROXY_COOLDOWN_MS);
        this.#setSharedProxyCooldown(shared.exitKey, activeOverloadedModels >= 2 ? null : modelKey, {
           ...(activeOverloadedModels >= 2 ? {} : { model: modelKey }),
          until: now + proxyDur,
          reason: 'overloaded',
          status,
          code,
          failures,
          retryAfterMs: retryMs,
          shield,
          updatedAt: now,
        });
      }
      if (shield && event.sessionScope) {
        this.#recordSessionOverload(event.sessionScope, id, until, modelKey, now);
      }
      return;
    }

    const prev = this.cooldowns.get(id);
    const failures = (prev && prev.until > now - COOLDOWN_MEMORY_MS ? prev.failures : 0) + 1;
    let durationMs = 0;
    let reason = null;
    let shield = false;
    if (status === 429) {
      const isUsageLimit = isUsageLimitAttempt(code, event.message);
      if (isUsageLimit) {
        // 账号自身额度用尽（The usage limit has been reached）：立即开启冷却保护避让该账号并尽快刷新真实额度，
        // 同时不联动冷却同代理出口 IP 下的其他健康账号。
        durationMs = retryMs != null ? Math.max(60_000, retryMs) : USAGE_LIMIT_DEFAULT_COOLDOWN_MS;
        reason = 'usage_limit';
        shield = true;
        this.refreshAfterLimit(id, { force: true });
      } else {
        durationMs = retryMs != null ? Math.max(15_000, retryMs) : 30_000;
        reason = 'rate_limit';
        shield = Boolean((retryMs != null && retryMs > COOLING_SHIELD_MIN_RETRY_AFTER_MS) || failures >= 2);
        this.refreshAfterLimit(id);
      }
    } else if (code === 'proxy_error') {
      durationMs = Math.min(120_000, 15_000 * (2 ** Math.min(failures - 1, 3)));
      reason = 'proxy_error';
      shield = failures >= 3;
    } else if (code === 'account_auth_failed' || code === 'responses_auth_unavailable' || status === 401 || status === 403) {
      durationMs = Math.min(120_000, 30_000 * (2 ** Math.min(failures - 1, 2)));
      reason = 'auth_error';
      shield = failures >= 2;
    } else if (isOverload) {
      // 过载按连续失败次数指数退避：15s -> 30s -> 60s -> 120s，上游返回更长 Retry-After 时遵循至 600s；单次成功立即清零。
      const backoffMs = Math.min(120_000, 15_000 * (2 ** Math.min(failures - 1, 3)));
      durationMs = retryMs != null ? Math.max(backoffMs, retryMs) : backoffMs;
      reason = 'overloaded';
      shield = Boolean((retryMs != null && retryMs > COOLING_SHIELD_MIN_RETRY_AFTER_MS) || failures >= 2);
    } else if (status === 502 || status === 504 || code === 'upstream_unreachable' || code === 'websocket_upstream_error' || code === 'upstream_disconnected' || code === 'turn_first_output_timeout') {
      durationMs = Math.min(60_000, 15_000 * (2 ** Math.min(failures - 1, 2)));
      reason = 'transport_error';
      shield = failures >= 3;
    }
    if (durationMs > 0) {
      const until = Math.max(prev?.until || 0, now + durationMs);
      const effectiveShield = Boolean(shield || (prev && prev.until > now && prev.shield));
      this.cooldowns.set(id, {
        until,
        reason,
        status,
        code,
        failures,
        retryAfterMs: retryMs,
        shield: effectiveShield,
        updatedAt: now,
      });
      if (shared && (reason === 'rate_limit' || reason === 'overloaded' || reason === 'proxy_error')) {
        const proxyDur = Math.min(durationMs, SHARED_PROXY_COOLDOWN_MS);
        this.#setSharedProxyCooldown(shared.exitKey, null, {
          until: now + proxyDur,
          reason,
          status,
          code,
          failures,
          retryAfterMs: retryMs,
          shield: effectiveShield,
          updatedAt: now,
        });
      }
      if (isOverload && effectiveShield && event.sessionScope) {
        this.#recordSessionOverload(event.sessionScope, id, until, modelKey, now);
      }
    }
  }

  #sessionScope(apiKeyId, affinity) {
    if (!affinity) return null;
    return `${apiKeyId || 'anon'}\0${affinity}`;
  }

  #rememberSessionOwner(scope, accountId, now = Date.now()) {
    if (!scope || !accountId) return;
    this.sessionOwners.delete(scope);
    this.sessionOwners.set(scope, { accountId, at: now });
    while (this.sessionOwners.size > MAX_SESSION_OWNERS) {
      this.sessionOwners.delete(this.sessionOwners.keys().next().value);
    }
  }

  #activeSessionOwner(scope, { needsImage, model = null, now = Date.now() }) {
    if (!scope) return null;
    const entry = this.sessionOwners.get(scope);
    if (!entry) return null;
    if (now - entry.at > SESSION_OWNER_TTL_MS) {
      this.sessionOwners.delete(scope);
      return null;
    }
    const account = this.store.getAccount(entry.accountId);
    if (!account || !this.usable(account) || accountWeight(account) <= 0) return null;
    if (needsImage && !this.supportsImageGeneration(account)) return null;
    if (limitExhausted(account, now, this.#quotaThreshold()) || this.isCooling(account.id, now, model)) return null;
    return account;
  }

  #clearSessionOwnerForAccount(accountId) {
    for (const [scope, entry] of [...this.sessionOwners.entries()]) {
      if (entry.accountId === accountId) this.sessionOwners.delete(scope);
    }
  }

  #recordSessionOverload(sessionScope, accountId, until, modelKey, now) {
    if (!sessionScope || !accountId) return;
    let rec = this.sessionOverloads.get(sessionScope);
    if (!rec || rec.until <= now - COOLDOWN_MEMORY_MS || now - rec.updatedAt > SESSION_OVERLOAD_WINDOW_MS) {
      rec = { accounts: new Set(), until: 0, model: modelKey || null, updatedAt: now };
    }
    rec.accounts.add(accountId);
    rec.until = Math.max(rec.until, until);
    rec.model = modelKey || rec.model;
    rec.updatedAt = now;
    this.sessionOverloads.delete(sessionScope);
    this.sessionOverloads.set(sessionScope, rec);
    while (this.sessionOverloads.size > MAX_SESSION_OVERLOADS) {
      this.sessionOverloads.delete(this.sessionOverloads.keys().next().value);
    }
  }

  #sessionQuarantineError(sessionScope, model, now) {
    if (!sessionScope) return null;
    const rec = this.sessionOverloads.get(sessionScope);
    if (!rec) return null;
    if (rec.until <= now) {
      if (rec.until <= now - COOLDOWN_MEMORY_MS) this.sessionOverloads.delete(sessionScope);
      return null;
    }
    if (rec.accounts.size < SESSION_CONTAGION_MAX_ACCOUNTS) return null;
    let earliestUntil = rec.until;
    let activeShielded = 0;
    for (const accId of rec.accounts) {
      const acc = this.store.getAccount(accId);
      if (!acc || !this.usable(acc)) continue;
      const info = this.#routingCooldown(accId, now, model);
      // 只要该会话此前试过的任意可用账号已结束保护恢复，立即放行回到该账号
      if (!info || !info.shield || info.until <= now) return null;
      activeShielded++;
      if (info.until < earliestUntil) earliestUntil = info.until;
    }
    if (activeShielded < SESSION_CONTAGION_MAX_ACCOUNTS) return null;
    const retryAfter = Math.max(1, Math.ceil((earliestUntil - now) / 1000));
    const modelLabel = normalizeModelKey(model);
    const err = httpError(
      503,
      `当前重负载会话已连续在 ${rec.accounts.size} 个账号触发上游过载，已暂停跨账号扩散以保护账号池（${modelLabel ? `模型 ${modelLabel}，` : ''}约 ${retryAfter} 秒后恢复）`,
      'server_is_overloaded',
    );
    err.retryAfter = retryAfter;
    err.coolingShield = true;
    err.upstreamOverloaded = true;
    err.sessionQuarantined = true;
    err.details = { coolingShield: true, sessionQuarantined: true, retryAfter, ...(modelLabel ? { model: modelLabel } : {}) };
    return err;
  }

  // 按调用策略给这次请求选账号。needsImage 只在能生图的账号里选；affinityKey 让同一活跃多轮会话粘在同一账号以复用提示词缓存与持久 WS；
  // apiKeyId 在「按 Key 分配」策略（或手动固定绑定）下将 Key 固定到一个主账号。处于冷却的账号优先切换到其他空闲账号；
  // 限额已满时只有新会话会切换，进行中的会话仍返回原账号（先等到空位，见 reserveAccount）。
  // 没有可参与轮询的账号时退回当前账号；「当前账号」策略下当前账号不能用（停用、额度用完自动停用、登录失效、冷却）或已满时改用其他空闲可用账号。
  // retry 是这个请求的换账号记录 {tried, current, needsImage, model}：已经失败过的账号不会再选，见 server.js。
  // note 是可选的输出：首选账号因为限额满了或冷却被跳过时记下 note.skipped。
  pickAccount({ needsImage = false, affinityKey = null, apiKeyId = null, limitExempt = false, model = null, retry = null, note = null, now = Date.now() } = {}) {
    const pinned = retry?.pinned;
    const sessionScope = this.#sessionScope(apiKeyId, affinityKey);
    if (pinned) {
      retry.pinned = null;
      retry.current = pinned;
      const account = this.store.getAccount(pinned);
      if (!this.usable(account) || (needsImage && !this.supportsImageGeneration(account))) {
        throw httpError(503, '原账号当前不可用', 'account_not_ready');
      }
      const shieldErr = this.coolingShieldError([account], model, now);
      if (shieldErr) throw shieldErr;
      return account;
    }
    if (!retry?.tried.size) {
      const quarantineErr = this.#sessionQuarantineError(sessionScope, model, now);
      if (quarantineErr) throw quarantineErr;
    }
    const hasRoom = (id) => !this.queue.blocked(id, { limitExempt });
    const account = retry?.tried.size
      ? this.#pickRetry(retry, needsImage, hasRoom, model, now)
      : this.#pick({ needsImage, affinityKey, sessionScope, apiKeyId, hasRoom, model, note, now });
    if (sessionScope && account) this.#rememberSessionOwner(sessionScope, account.id, now);
    if (retry) Object.assign(retry, { current: account.id, needsImage, model: model ?? null });
    return account;
  }

  #pick({ needsImage, affinityKey, sessionScope, apiKeyId, hasRoom, model = null, note, now }) {
    const picked = this.#pickCandidate({ needsImage, affinityKey, sessionScope, apiKeyId, hasRoom, model, note, now });
    if (picked && this.isCoolingShielded(picked.id, now, model)) {
      // 选中的账号处于上游冷却保护中：先检查池里是否还有未进入冷却保护的其他可用账号，
      // 若全部候选账号均在冷却保护中，则直接快速失败返回 503/429 + Retry-After，保护上游冷却窗口自然恢复。
      const loadOf = (id) => this.#effectiveLoad(id, now);
      const isCooling = (id) => this.isCooling(id, now, model);
      const eligible = this.store.data.accounts.filter((a) => this.usable(a)
        && accountWeight(a) > 0
        && (!needsImage || this.supportsImageGeneration(a)));
      const pool = eligible.length ? eligible : [picked];
      const unshielded = pool.filter((a) => !this.isCoolingShielded(a.id, now, model));
      if (unshielded.length) {
        const fresh = unshielded.filter((a) => !limitExhausted(a, now, this.#quotaThreshold()));
        const base = fresh.length ? fresh : unshielded;
        const open = base.filter((a) => hasRoom(a.id));
        const candidates = [...(open.length ? open : base)];
        candidates.sort((a, b) => compareIdleLoad(a, b, { loadOf, isCooling, now }));
        if (note && candidates[0].id !== picked.id) {
          note.skipped = picked.id;
          note.reason = 'cooling';
        }
        return candidates[0];
      }
      throw this.coolingShieldError(pool, model, now);
    }
    return picked;
  }

  #pickCandidate({ needsImage, affinityKey, sessionScope, apiKeyId, hasRoom, model = null, note, now }) {
    // 活跃多轮会话（如已经溢出到备用空闲账号的长上下文对话）只要当前所属账号仍健康，继续固定在该账号上，
    // 避免主账号恢复后会话中途跳回导致 100k+ 提示词缓存失效与 WebSocket 重连；新会话不受影响，自动回到主账号。
    const stickyOwner = this.#activeSessionOwner(sessionScope, { needsImage, model, now });
    if (stickyOwner) return stickyOwner;

    const strategy = this.store.data.settings.accountStrategy;
    const loadOf = (id) => this.#effectiveLoad(id, now);
    const isCooling = (id) => this.isCooling(id, now, model);
    const options = {
      affinityKey,
      apiKeyId,
      bindings: this.keyBindings,
      hasRoom,
      loadOf,
      isCooling,
      now,
      note,
      pauseExhausted: this.#pauseExhausted(),
      quotaThreshold: this.#quotaThreshold(),
      filter: needsImage ? (a) => this.supportsImageGeneration(a) : undefined,
    };
    // 手动固定绑定的 Key 即便在非 api_key 全局策略下也优先走其指定账号
    if (apiKeyId && this.keyBindings.isPinned(apiKeyId)) {
      const picked = this.picker.pick(this.store.data.accounts, { ...options, strategy: 'api_key' });
      if (picked) return picked;
    }
    const active = this.store.getAccount(this.store.data.activeAccountId);
    const activeUsable = Boolean(active && this.usable(active) && (!needsImage || this.supportsImageGeneration(active)));
    if (!strategy || strategy === 'active') {
      if (activeUsable && hasRoom(active.id) && !isCooling(active.id)) return active;
      if (activeUsable) {
        // 当前账号满了或冷却中：临时借用其他最空闲且有余量的账号；都没有时仍用当前账号。
        const other = this.picker.pick(this.store.data.accounts.filter((a) => a.id !== active.id), { ...options, note: null, strategy: 'weighted' });
        if (!other || !hasRoom(other.id) || (isCooling(active.id) && isCooling(other.id))) return active;
        if (note) {
          note.skipped = active.id;
          note.reason = !hasRoom(active.id) ? 'limit' : 'cooling';
        }
        return other;
      }
      return this.picker.pick(this.store.data.accounts, { ...options, strategy: 'weighted' })
        || (active && this.usable(active) ? active : this.#noAccount());
    }
    return this.picker.pick(this.store.data.accounts, { ...options, strategy })
      || (active && this.usable(active) ? active : this.#noAccount());
  }

  // 没有账号可用：报出当前账号为什么不能用。
  #noAccount() {
    const active = this.activeAccount();
    if (active.enabled === false) {
      throw httpError(503, '当前账号已停用，也没有其他可用的账号，请在管理后台启用账号', 'account_disabled');
    }
    throw httpError(503, '当前账号的 Codex 额度已用完（已自动停用），也没有其他可用的账号', 'account_quota_exhausted');
  }

  // 换账号重试：在没试过的可用账号里优先挑选「非冷却 + 完全空闲（active===0）+ 低 RPM + 额度充裕」的账号，不再回到已经失败的账号。
  #pickRetry(retry, needsImage, hasRoom, model = null, now = Date.now()) {
    const loadOf = (id) => this.#effectiveLoad(id, now);
    const isCooling = (id) => this.isCooling(id, now, model);
    const untried = this.store.data.accounts.filter((a) => !retry.tried.has(a.id)
      && this.usable(a)
      && accountWeight(a) > 0
      && (!needsImage || this.supportsImageGeneration(a)));
    const unshielded = untried.filter((a) => !this.isCoolingShielded(a.id, now, model));
    if (untried.length && !unshielded.length) {
      throw this.coolingShieldError(untried, model, now);
    }
    const fresh = unshielded.filter((a) => !limitExhausted(a, now, this.#quotaThreshold()));
    const base = fresh.length ? fresh : unshielded;
    const open = base.filter((a) => hasRoom(a.id));
    const candidates = [...(open.length ? open : base)];
    if (!candidates.length) throw httpError(503, '没有其他可用的账号可以重试', 'no_retry_account');
    candidates.sort((a, b) => compareIdleLoad(a, b, { loadOf, isCooling, now }));
    return candidates[0];
  }

  // 还有没试过、可以换过去的账号吗：能接请求、权重大于 0、限额没满、未处于冷却保护，需要生图时还要能生图。
  // 其他账号都满了或均在冷却保护中就不换：换过去也只会被拒绝，白白多一次失败。
  hasRetryAccount(retry, now = Date.now()) {
    return this.store.data.accounts.some((a) => !retry.tried.has(a.id) && this.usable(a) && accountWeight(a) > 0
      && (!retry.needsImage || this.supportsImageGeneration(a))
      && !this.queue.blocked(a.id, { limitExempt: Boolean(retry.limitExempt) })
      && !this.isCoolingShielded(a.id, now, retry.model ?? null));
  }

  // 这个账号现在开始一次尝试会不会超限（并发或每分钟次数）：没超限返回 null，否则返回 { limit, retryAfterMs }。
  accountBlocked(id, { limitExempt = false } = {}) {
    return this.queue.blocked(id, { limitExempt });
  }

  // 「按 Key 分配」：在 records（这次请求能用的账号）里给这个 Key 选账号，绑定规则见 accountPicker.js 的 KeyBindings。
  pickForKey(records, apiKeyId, { hasRoom = () => true, note = null, model = null, now = Date.now() } = {}) {
    const general = this.store.data.accounts.filter((a) => this.usable(a) && accountWeight(a) > 0);
    const loadOf = (id) => this.#effectiveLoad(id, now);
    const isCooling = (id) => this.isCooling(id, now, model);
    return this.keyBindings.pick(apiKeyId, { accounts: this.store.data.accounts, pool: records, general, hasRoom, loadOf, isCooling, now, note });
  }

  // 进行中的会话遇到原账号满载时，先在原账号等到空位（最多 sessionWaitMs）再继续，不借用别的账号：
  // 同一会话在账号间来回跳会丢掉提示词缓存，也像是多个账号在共享会话。等待期间原账号冷却或停用了，就放掉空位重新选账号。
  // 其余请求选好账号后立即检查限额；已满则交给失败兜底，不等待空位。
  // 空位在这次尝试结束时归还：runWithFailover 换账号、换备用模型前调用 retry.release()，响应关闭时也会归还。
  async reserveAccount({ req, res, accountId, ...options }) {
    // A unified-pool request already selected a specific account. An explicit
    // accountId (e.g. an administrator's Fast check) retains precedence.
    accountId ??= req?.routeAccountId;
    const sessionScope = this.#sessionScope(req?.apiKeyId ?? null, options.affinityKey ?? null);
    req?.log?.sessionScope?.(sessionScope);
    const full = accountId == null && !res.destroyed ? this.#fullSessionAccount(sessionScope, options) : null;
    const waited = full && { id: full.account.id, slot: await this.#waitForRoom(full, { req, res, limitExempt: options.limitExempt }) };
    try {
      return this.#reserve({ req, res, accountId, waited, ...options });
    } catch (err) {
      waited?.slot.release();
      throw err;
    }
  }

  #fullSessionAccount(scope, { needsImage = false, model = null, retry = null, limitExempt = false }) {
    if (!scope || retry?.tried.size) return null;
    const account = retry?.pinned ? this.store.getAccount(retry.pinned) : this.#activeSessionOwner(scope, { needsImage, model });
    const block = account && this.queue.blocked(account.id, { limitExempt });
    return block ? { account, limit: block.limit } : null;
  }

  async #waitForRoom({ account, limit }, { req, res, limitExempt }) {
    const startedAt = Date.now();
    const disconnect = new AbortController();
    const onClose = () => disconnect.abort(clientClosedError());
    res.once('close', onClose);
    try {
      return await this.queue.wait(account.id, { limitExempt, timeoutMs: this.sessionWaitMs, signal: disconnect.signal });
    } catch (err) {
      if (!err.aborted) {
        err.message = `这个会话所在的账号一直满载，等了 ${Math.round(this.sessionWaitMs / 1000)} 秒仍没有空位，请稍后重试`;
        req?.log?.account?.(account);
        req?.log?.diag?.({ accountLimit: err.limit });
      }
      throw err;
    } finally {
      res.off('close', onClose);
      req?.log?.diag?.({ accountWait: { ms: Date.now() - startedAt, limit } });
    }
  }

  #reserve({ req, res, accountId, waited, ...options }) {
    const note = {};
    let account;
    try {
      account = accountId == null
        ? this.pickAccount({ ...options, apiKeyId: req?.apiKeyId ?? null, note })
        : this.store.getAccount(accountId);
    } catch (err) {
      if (err?.coolingShield) {
        req?.log?.diag?.({
          coolingShield: {
            retryAfter: err.retryAfter,
            model: options.model ?? null,
            code: err.code,
            ...(err.sessionQuarantined ? { sessionQuarantined: true } : {}),
          },
        });
      }
      throw err;
    }
    if (!account) throw httpError(404, '账号不存在', 'account_not_found');
    if (options.retry) options.retry.limitExempt = Boolean(options.limitExempt);
    if (accountId != null && options.retry) {
      Object.assign(options.retry, { current: account.id, needsImage: Boolean(options.needsImage), model: options.model ?? null });
    }
    if (accountId != null && !this.usable(account)) {
      throw httpError(503, '指定账号当前不可用', 'account_not_ready');
    }
    if (note.skipped) {
      const skipped = this.store.getAccount(note.skipped);
      req?.log?.diag?.({ accountLimitSkipped: {
        account: skipped?.email || skipped?.label || note.skipped,
        limit: this.queue.blocked(note.skipped, { limitExempt: options.limitExempt })?.limit ?? note.reason ?? null,
      } });
    }
    if (res.destroyed) throw clientClosedError();
    let slot;
    try {
      if (waited && waited.id !== account.id) waited.slot.release();
      slot = waited?.id === account.id ? waited.slot : this.queue.acquire(account.id, { limitExempt: options.limitExempt });
    } catch (err) {
      req.log?.account?.(account);
      req.log?.diag?.({ accountLimit: err.limit });
      throw err;
    }
    const release = () => {
      res.off('close', release);
      slot.release();
    };
    res.once('close', release);
    if (options.limitExempt) req.log?.diag?.({ accountLimitExempt: 'subagent' });
    if (options.retry) options.retry.release = release;
    return account;
  }

  async pickClient(options) {
    const account = await this.reserveAccount(options);
    const client = await this.getClient(account.id);
    // app-server 自己发上游请求，UA 由它的 initialize 响应给出；网关不改写这条路径的 UA。
    options.req?.log?.upstreamRequest?.({ userAgent: client.initializeResult?.userAgent ?? null, userAgentRewritten: false });
    return { account, client };
  }

  // 读取或持久化该账号专属的 Codex installation_id（与官方 CODEX_HOME/installation_id 一致），
  // 避免代理非 Codex 客户端时缺失该头，或透传多台下游机器的 installation_id 触发共享账号风控。
  installationId(id) {
    if (!id || !this.accountsDir) return null;
    const cached = this.installationIds?.get(id);
    if (cached) return cached;
    try {
      const { home } = this.paths(id);
      const file = path.join(home, 'installation_id');
      if (fs.existsSync(file)) {
        const existing = fs.readFileSync(file, 'utf8').trim();
        if (existing && existing.length <= 128) {
          this.installationIds?.set(id, existing);
          return existing;
        }
      }
      fs.mkdirSync(home, { recursive: true });
      const created = crypto.randomUUID();
      try {
        fs.writeFileSync(file, `${created}\n`, { flag: 'wx', mode: 0o600 });
        this.installationIds?.set(id, created);
        return created;
      } catch (writeErr) {
        if (writeErr?.code === 'EEXIST') {
          const existing = fs.readFileSync(file, 'utf8').trim();
          if (existing && existing.length <= 128) {
            this.installationIds?.set(id, existing);
            return existing;
          }
        }
        return created;
      }
    } catch {
      return null;
    }
  }

  // 上游明确返回 401（例如 token_revoked）且令牌刷新后仍失效时，立即将账号标为已失效，
  // 防止坏号继续留在可用池中反复被选中并连续报错。
  markAuthInvalidated(id, message = null) {
    if (!id || !this.store?.getAccount?.(id)) return null;
    if (this.logins?.has(id)) return null;
    this.clearCooldown?.(id);
    this.#clearSessionOwnerForAccount?.(id);
    const reason = message
      ? `账号登录凭据已失效，请重新登录（${String(message).slice(0, 300)}）`
      : '账号登录凭据已失效（401），请重新登录';
    return this.store.upsertAccount({
      id,
      status: 'expired',
      error: reason,
      lastCheckedAt: new Date().toISOString(),
    });
  }

  // 只向调用方返回本次请求需要的短期令牌；刷新仍由 Codex 的 AuthManager 处理。
  async responsesAuth(id, { rejectedToken } = {}) {
    const read = async (refreshToken) => {
      const client = await this.getClient(id);
      let result;
      try {
        result = await client.request('getAuthStatus', { includeToken: true, refreshToken });
      } catch {
        throw httpError(503, '无法取得 Codex 账号的 Responses 凭据，请升级 Codex 并重新登录', 'responses_auth_unavailable');
      }
      if (result?.authMethod !== 'chatgpt' || !result.authToken) {
        throw httpError(503, '当前 Codex 账号登录已失效或不能导出 Responses 凭据，请重新登录', 'responses_auth_unavailable');
      }
      let claims;
      try {
        claims = JSON.parse(Buffer.from(result.authToken.split('.')[1], 'base64url').toString('utf8'));
      } catch {
        throw httpError(503, 'Codex 返回的 Responses 凭据格式不受支持，请升级 Codex 并重新登录', 'responses_auth_unavailable');
      }
      const auth = claims?.['https://api.openai.com/auth'];
      if (auth?.chatgpt_account_is_fedramp) {
        throw httpError(400, '原生 Responses 转发暂不支持政府工作区', 'unsupported_account');
      }
      if (typeof auth?.chatgpt_account_id !== 'string' || !auth.chatgpt_account_id) {
        throw httpError(503, 'Codex 登录凭据缺少工作区标识，请重新登录', 'responses_auth_unavailable');
      }
      return { accessToken: result.authToken, accountId: auth.chatgpt_account_id };
    };
    const current = await read(false);
    // 并发请求可能已经刷新成功；此时复用新令牌，避免重复使用单次刷新的 refresh token。
    if (!rejectedToken || current.accessToken !== rejectedToken) return current;
    if (!this.responsesAuthRefreshes.has(id)) {
      const pending = read(true).finally(() => this.responsesAuthRefreshes.delete(id));
      this.responsesAuthRefreshes.set(id, pending);
    }
    return this.responsesAuthRefreshes.get(id);
  }

  // 模型目录持久化在 store.modelCatalog[accountId]，后台定时刷新，过期时按需刷新。
  async listModels(id) {
    const entry = this.store.data.modelCatalog[id];
    if (
      entry?.version === MODEL_CATALOG_VERSION &&
      Date.now() - Date.parse(entry.updatedAt) < BACKGROUND_REFRESH_MS * 2
    ) {
      return entry.data;
    }
    return (await this.refreshModels(id)).data;
  }

  refreshModels(id) {
    // 同一账号并发刷新时复用同一个请求。
    if (this.modelRefreshes.has(id)) return this.modelRefreshes.get(id);
    const run = (async () => {
      const client = await this.getClient(id);
      const models = [];
      let cursor = null;
      do {
        // model/list 默认只返回模型选择器中的条目；网关还需要保留隐藏的
        // Codex 系统模型（例如 codex-auto-review），因此显式请求完整目录。
        const page = await client.request('model/list', { cursor, limit: 100, includeHidden: true });
        models.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor);
      const entry = { version: MODEL_CATALOG_VERSION, updatedAt: new Date().toISOString(), data: models };
      if (this.store.getAccount(id)) {
        this.store.data.modelCatalog[id] = entry;
        this.store.save();
      }
      return entry;
    })().finally(() => this.modelRefreshes.delete(id));
    this.modelRefreshes.set(id, run);
    return run;
  }

  modelCatalog(id) {
    return this.store.data.modelCatalog[id] || null;
  }

  // 这个账号的模型目录里，该模型带不带这个速度档位（priority 就是 Fast）；没有目录或目录里没有这个模型时返回 null（不知道）。
  supportsServiceTier(id, model, tier) {
    const info = this.store.data.modelCatalog[id]?.data?.find((m) => m?.id === model || m?.model === model);
    if (!info) return null;
    return (info.serviceTiers || []).some((t) => t?.id === tier)
      || (tier === 'priority' && (info.additionalSpeedTiers || []).includes('fast'));
  }

  // 与 core/src/tools/spec_plan.rs 的 image_generation_available 一致：Free 套餐不可用。
  supportsImageGeneration(account) {
    return account.planType !== 'free';
  }
}

function clientClosedError() {
  return Object.assign(new Error('客户端已断开'), { aborted: true, status: 499 });
}

function resetAccountIdentity(account, accountId) {
  return {
    email: typeof account.email === 'string' ? account.email.trim().toLowerCase() : null,
    ...(typeof accountId === 'string' && accountId ? { accountId } : {}),
    ...(typeof account.planType === 'string' ? { planType: account.planType } : {}),
  };
}

function sameResetAccount(previous, current) {
  return previous?.email === current.email && typeof previous.accountId === 'string' && previous.accountId === current.accountId;
}

export function normalizeAccountEmail(email) {
  if (typeof email !== 'string') return null;
  const trimmed = email.trim().toLowerCase();
  return trimmed || null;
}

export function normalizeDuplicateMode(raw, fallback = 'create') {
  if (raw == null || raw === '') return fallback;
  const mode = String(raw).trim().toLowerCase();
  if (!DUPLICATE_EMAIL_MODES.includes(mode)) {
    throw httpError(400, `onDuplicate 取值无效，仅支持 ${DUPLICATE_EMAIL_MODES.join(' / ')}`, 'invalid_parameter');
  }
  return mode;
}

function extractEmailFromAuth(auth) {
  if (!auth || typeof auth !== 'object') return null;
  const candidates = [
    auth?.tokens?.id_token,
    auth?.tokens?.access_token,
    auth?.id_token,
    auth?.access_token,
    auth?.accessToken,
  ];
  for (const token of candidates) {
    if (typeof token !== 'string') continue;
    const parts = token.split('.');
    if (parts.length < 2) continue;
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      const direct = normalizeAccountEmail(payload?.email);
      if (direct) return direct;
      const profile = normalizeAccountEmail(payload?.['https://api.openai.com/profile']?.email);
      if (profile) return profile;
    } catch {}
  }
  return null;
}

function isRawCodexAuthObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (obj.tokens && typeof obj.tokens === 'object' && !Array.isArray(obj.tokens)) return true;
  if (typeof obj.auth_mode === 'string' && obj.auth_mode.trim()) return true;
  if (typeof obj.authMethod === 'string' && obj.authMethod.trim()) return true;
  return false;
}

function validateAccountExport(bundle, { allowRawAuth = false, defaultProxyProtocol = 'socks5' } = {}) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    throw httpError(400, `账号 JSON 格式无效，需要 ${ACCOUNT_EXPORT_FORMAT} v${ACCOUNT_EXPORT_VERSION}`, 'invalid_account_export');
  }
  const hasFormatOrVersion = bundle.format !== undefined || bundle.version !== undefined;
  let auth = null;
  let source = {};
  if (hasFormatOrVersion) {
    if (bundle.format !== ACCOUNT_EXPORT_FORMAT || bundle.version !== ACCOUNT_EXPORT_VERSION) {
      throw httpError(400, `账号 JSON 格式无效，需要 ${ACCOUNT_EXPORT_FORMAT} v${ACCOUNT_EXPORT_VERSION}`, 'invalid_account_export');
    }
    if (!bundle.auth || typeof bundle.auth !== 'object' || Array.isArray(bundle.auth)) {
      throw httpError(400, '账号 JSON 缺少有效的登录凭据', 'invalid_account_export');
    }
    auth = bundle.auth;
    source = bundle.account && typeof bundle.account === 'object' && !Array.isArray(bundle.account) ? bundle.account : {};
  } else if (allowRawAuth && bundle.auth && typeof bundle.auth === 'object' && !Array.isArray(bundle.auth)) {
    auth = bundle.auth;
    source = bundle.account && typeof bundle.account === 'object' && !Array.isArray(bundle.account) ? bundle.account : {};
  } else if (allowRawAuth && isRawCodexAuthObject(bundle)) {
    auth = bundle;
    source = {};
  } else {
    throw httpError(400, `账号 JSON 格式无效，需要 ${ACCOUNT_EXPORT_FORMAT} v${ACCOUNT_EXPORT_VERSION}`, 'invalid_account_export');
  }

  const authBytes = Buffer.byteLength(JSON.stringify(auth), 'utf8');
  if (authBytes > MAX_ACCOUNT_EXPORT_BYTES) {
    throw httpError(413, '账号凭据文件过大，无法导入', 'account_export_too_large');
  }
  const label = typeof source.label === 'string' ? source.label.trim().slice(0, 200) : '';
  const hasExplicitWeight = source.weight !== undefined;
  const weight = hasExplicitWeight ? Number(source.weight) : 1;
  if (!Number.isInteger(weight) || weight < 0 || weight > 100) {
    throw httpError(400, '账号 JSON 的权重必须是 0–100 的整数', 'invalid_account_export');
  }
  const proxyProto = source.proxyProtocol || defaultProxyProtocol || 'socks5';
  const proxy = source.proxy == null || String(source.proxy).trim() === ''
    ? null
    : normalizeProxyUrl(String(source.proxy), { defaultProtocol: proxyProto });
  const email = normalizeAccountEmail(source.email) || extractEmailFromAuth(auth);
  return {
    account: {
      label: label || email || '导入账号',
      hasExplicitLabel: Boolean(label),
      email,
      enabled: source.enabled !== false,
      hasExplicitEnabled: source.enabled !== undefined,
      weight,
      hasExplicitWeight,
      proxy,
    },
    auth,
  };
}

function rateLimitsPatch(limits) {
  const supported = Object.hasOwn(limits || {}, 'rateLimitResetCredits');
  const snapshot = limits?.rateLimitResetCredits;
  let credits = null;
  let error = supported ? null : '当前 Codex 未返回额度重置次数，请升级 Codex 后重新查询';
  if (snapshot != null) {
    if (!Number.isSafeInteger(snapshot.availableCount) || snapshot.availableCount < 0
      || (snapshot.credits != null && !Array.isArray(snapshot.credits))) {
      error = 'Codex 返回的额度重置次数格式不正确，请重新查询';
    } else {
      credits = {
        availableCount: snapshot.availableCount,
        // 数量来自官方 availableCount；明细可能为 null 或被截断，不能用明细长度代替。
        credits: snapshot.credits == null ? null : snapshot.credits.map((row) => ({
          id: typeof row?.id === 'string' ? row.id : null,
          resetType: typeof row?.resetType === 'string' ? row.resetType : null,
          status: typeof row?.status === 'string' ? row.status : null,
          grantedAt: Number.isFinite(row?.grantedAt) ? row.grantedAt : null,
          expiresAt: Number.isFinite(row?.expiresAt) ? row.expiresAt : null,
          title: typeof row?.title === 'string' ? row.title : null,
          description: typeof row?.description === 'string' ? row.description : null,
        })),
      };
    }
  }
  return {
    rateLimits: limits?.rateLimits ?? null,
    rateLimitsByLimitId: limits?.rateLimitsByLimitId || null,
    rateLimitResetCredits: credits,
    rateLimitResetCreditsCheckedAt: new Date().toISOString(),
    rateLimitResetCreditsError: error,
    rateLimitResetSupported: supported,
  };
}

const DEFAULT_LOGIN_CALLBACK_PORT = 1455;
const DEFAULT_LOGIN_CALLBACK_PATH = '/auth/callback';
const MAX_CALLBACK_URL_LENGTH = 8192;

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

export function parseExpectedBrowserLogin(authUrl) {
  const fallback = { port: DEFAULT_LOGIN_CALLBACK_PORT, pathname: DEFAULT_LOGIN_CALLBACK_PATH, state: null };
  if (typeof authUrl !== 'string' || !authUrl.trim()) return fallback;
  let parsed;
  try { parsed = new URL(authUrl); } catch { return fallback; }
  const state = parsed.searchParams.get('state') || null;
  const redirectUri = parsed.searchParams.get('redirect_uri');
  if (!redirectUri) return { ...fallback, state };
  try {
    const redirect = new URL(redirectUri);
    const port = Number(redirect.port || (redirect.protocol === 'http:' ? 80 : 0));
    if (redirect.protocol === 'http:' && isLoopbackHost(redirect.hostname) && Number.isInteger(port) && port >= 1 && port <= 65535) {
      return { port, pathname: redirect.pathname || DEFAULT_LOGIN_CALLBACK_PATH, state };
    }
  } catch {}
  return { ...fallback, state };
}

export function validateBrowserCallbackUrl(rawUrl, expected = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw httpError(400, '请粘贴浏览器登录完成后的完整回调链接', 'invalid_callback_url');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > MAX_CALLBACK_URL_LENGTH) {
    throw httpError(400, '回调链接过长，请确认只复制了浏览器地址栏中的回调地址', 'invalid_callback_url');
  }
  let parsed;
  try { parsed = new URL(trimmed); } catch {
    throw httpError(400, '回调链接格式无效，请粘贴完整的 http://localhost:1455/auth/callback?... 链接', 'invalid_callback_url');
  }
  if (parsed.protocol !== 'http:') {
    throw httpError(400, '回调链接必须以 http:// 开头（本机回调地址）', 'invalid_callback_url');
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw httpError(400, '回调链接必须是本机地址（localhost 或 127.0.0.1）', 'invalid_callback_host');
  }
  const expectedPath = expected.pathname || DEFAULT_LOGIN_CALLBACK_PATH;
  if (parsed.pathname !== expectedPath) {
    throw httpError(400, `回调链接路径不正确，应为 ${expectedPath}`, 'invalid_callback_path');
  }
  const port = Number(parsed.port || 80);
  const expectedPort = expected.port || DEFAULT_LOGIN_CALLBACK_PORT;
  if (port !== expectedPort) {
    throw httpError(400, `回调链接端口不匹配（当前等待 ${expectedPort} 端口，收到 ${port} 端口），请粘贴本次登录跳转后的链接`, 'callback_port_mismatch');
  }
  const code = parsed.searchParams.get('code');
  const oauthError = parsed.searchParams.get('error');
  if (!code && !oauthError) {
    throw httpError(400, '回调链接缺少授权码（code），请确认已登录完成并复制完整地址', 'missing_callback_code');
  }
  if (expected.state && parsed.searchParams.get('state') !== expected.state) {
    throw httpError(400, '回调链接中的 state 与本次登录不匹配，请重新打开当前登录页并复制最新的回调链接', 'callback_state_mismatch');
  }
  return { port: expectedPort, pathname: parsed.pathname, search: parsed.search, hasError: Boolean(oauthError) };
}

function resolveLocalSuccessRedirect(location, baseUrl, expectedPort) {
  if (!location) return null;
  let loc;
  try { loc = new URL(location, baseUrl); } catch { return null; }
  const port = Number(loc.port || (loc.protocol === 'http:' ? 80 : 0));
  if (loc.protocol !== 'http:' || !isLoopbackHost(loc.hostname) || port !== expectedPort || loc.pathname !== '/success') {
    return null;
  }
  return `http://127.0.0.1:${expectedPort}${loc.pathname}${loc.search}`;
}

async function readShortText(res, maxBytes) {
  if (!res?.body) return typeof res?.text === 'function' ? (await res.text().catch(() => '')).slice(0, maxBytes) : '';
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of res.body) {
      const buf = Buffer.from(chunk);
      const take = Math.min(buf.length, maxBytes - total);
      if (take > 0) chunks.push(buf.subarray(0, take));
      total += take;
      if (total >= maxBytes) {
        await res.body.cancel?.().catch(() => {});
        break;
      }
    }
  } catch {}
  return Buffer.concat(chunks).toString('utf8');
}

export function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}
