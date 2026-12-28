// OAuth 流水线调度引擎：支持多台远端 gptProvider 服务器池、按任务/按批分配目标服务器、
// 均衡/轮询自动分配、每台服务器独立邮箱去重预检、SOCKS5/HTTP 代理桥自动探测、本地回调捕获与安全日志。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assistOAuthLogin, detectBrowserCandidates, launchIsolatedBrowser } from './browserCdp.js';
import { createCallbackHub, parseExpectedOAuthCallback } from './callbackServer.js';
import { GatewayApiClient, normalizeBaseUrl } from './gatewayApi.js';
import { parseAccountsInput } from './parser.js';
import {
  hasMaskedProxyPassword,
  maskProxyUrl,
  normalizeProxyUrl,
  probeProxy,
  probeRemoteGatewayTunnel,
  startLocalProxyBridge,
} from './proxyBridge.js';
import { generateTotp, validateTotpSecret } from './totp.js';

const CLIENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG_FILE = path.join(CLIENT_DIR, '.client-config.json');
const DEFAULT_BACKUP_DIR = path.join(CLIENT_DIR, 'exports');
const MAX_LOGS = 400;
const IN_FLIGHT_STATUSES = new Set(['checking_proxy', 'starting_oauth', 'logging_in', 'manual_required', 'submitting_callback']);
export const DISPATCH_STRATEGIES = ['default', 'least_accounts', 'round_robin'];

const DEFAULT_CONFIG = {
  servers: [],
  defaultServerId: null,
  dispatchStrategy: 'default',
  onDuplicate: 'update',
  proxyProtocol: 'socks5',
  localUpstreamProxy: '',
  probeProxyBeforeLogin: true,
  saveLocalBackup: false,
  backupDir: DEFAULT_BACKUP_DIR,
  browserPath: '',
  loginTimeoutSec: 240,
  autoSyncEnabled: true,
  autoSyncIntervalMin: 5,
  autoReloginExpired: false,
};

const REVOKED_ERROR_RE = /token_revoked|invalid_grant|invalidated oauth token|登录凭据已失效|未登录或登录已失效/i;
const MAX_AUTO_RELOGIN_FAILS = 2;
const AUTO_RELOGIN_FAIL_COOLDOWN_MS = 30 * 60_000;

export function isRemoteAccountExpired(acc) {
  if (!acc || typeof acc !== 'object') return false;
  if (acc.status === 'expired') return true;
  if (acc.status === 'ready' && typeof acc.error === 'string' && REVOKED_ERROR_RE.test(acc.error)) {
    return true;
  }
  return false;
}

function summarizeRemoteAccount(acc) {
  const email = typeof acc?.email === 'string' ? acc.email.trim() : '';
  const isExpired = isRemoteAccountExpired(acc);
  return {
    id: acc?.id || '',
    email,
    normalizedEmail: email ? email.toLowerCase() : '',
    label: (typeof acc?.label === 'string' && acc.label.trim()) || email || acc?.id || '未命名账号',
    status: isExpired ? 'expired' : (acc?.status || 'unknown'),
    rawStatus: acc?.status || 'unknown',
    isExpired,
    enabled: acc?.enabled !== false,
    usable: Boolean(acc?.usable),
    quotaPaused: Boolean(acc?.quotaPaused),
    coolingUntil: acc?.coolingUntil || null,
    planType: acc?.planType || null,
    error: typeof acc?.error === 'string' && acc.error.trim() ? acc.error.trim() : null,
  };
}

function safeFilename(value) {
  const clean = String(value || '').replace(/[^a-z0-9._-]+/gi, '_').replace(/^\.+|\.+$/g, '').slice(0, 80);
  return clean || 'account';
}

function defaultServerName(baseUrl, index = 1) {
  try {
    const u = new URL(normalizeBaseUrl(baseUrl));
    return u.host || `服务器 ${index}`;
  } catch {
    return `服务器 ${index}`;
  }
}

function maskToken(token) {
  const t = String(token || '');
  if (!t) return '';
  if (t.length <= 10) return `${t.slice(0, 2)}…${t.slice(-2)}`;
  return `${t.slice(0, 6)}…${t.slice(-4)}`;
}

function encryptSecret(plaintext, key) {
  if (!plaintext) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decryptSecret(encoded, key) {
  if (!encoded || typeof encoded !== 'string') return '';
  if (!encoded.startsWith('enc:v1:')) return encoded;
  const parts = encoded.split(':');
  if (parts.length !== 5) return '';
  try {
    const iv = Buffer.from(parts[2], 'hex');
    const tag = Buffer.from(parts[3], 'hex');
    const data = Buffer.from(parts[4], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

export class LoginPipelineManager {
  constructor({
    configFile = DEFAULT_CONFIG_FILE,
    tasksFile = null,
    keyFile = null,
    taskExecutor = null,
    browserLauncher = null,
    oauthAssistant = null,
  } = {}) {
    this.configFile = configFile;
    const baseDir = path.dirname(configFile);
    this.tasksFile = tasksFile || path.join(baseDir, '.client-tasks.json');
    this.keyFile = keyFile || path.join(baseDir, '.client-key');
    this._taskExecutor = typeof taskExecutor === 'function' ? taskExecutor : null;
    this._browserLauncher = typeof browserLauncher === 'function' ? browserLauncher : launchIsolatedBrowser;
    this._oauthAssistant = typeof oauthAssistant === 'function' ? oauthAssistant : assistOAuthLogin;
    this.callbackHub = createCallbackHub();
    this.persistentSessions = new Map(); // taskId -> session object
    this._currentExecHandle = null;
    this.serverStates = new Map(); // serverId -> { connected, appVersion, codexVersion, totalAccounts, readyAccounts, expiredAccounts, syncedAt, error, accounts: [], emails: Map }
    this.rrCursor = 0;
    this.config = this.#loadConfig();
    this.tasks = this.#loadTasks();
    if (this._needsTasksSaveAfterLoad) {
      delete this._needsTasksSaveAfterLoad;
      this.#saveTasks();
    }
    this.logs = [];
    this.running = false;
    this.paused = false;
    this.currentTaskId = null;
    this.currentAbort = null;
    this.runTargetIds = null; // Set<taskId> | null（定向重登掉线账号批次时仅运行指定任务）
    this.manualPrompt = null; // { taskId, email, serverName, reason, since }
    this.sseClients = new Set();
    this.syncing = false;
    this._syncAllPromise = null;
    this.lastSyncAt = null;
    this.nextSyncAt = null;
    this._autoSyncActive = false;
    this._autoSyncTimer = null;
    this._knownExpiredKeys = new Set();
    this._remoteTunnelSupport = new Map(); // cacheKey -> { supported, checkedAt }
  }

  #ensureStorageKey() {
    if (this._storageKey) return this._storageKey;
    try {
      if (fs.existsSync(this.keyFile)) {
        const raw = fs.readFileSync(this.keyFile, 'utf8').trim();
        const buf = Buffer.from(raw, 'hex');
        if (buf.length === 32) {
          this._storageKey = buf;
          return buf;
        }
      }
    } catch {}
    const generated = crypto.randomBytes(32);
    try {
      fs.mkdirSync(path.dirname(this.keyFile), { recursive: true });
      fs.writeFileSync(this.keyFile, `${generated.toString('hex')}\n`, { mode: 0o600 });
    } catch {}
    this._storageKey = generated;
    return generated;
  }

  #loadTasks() {
    try {
      if (!fs.existsSync(this.tasksFile)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.tasksFile, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.tasks) ? parsed.tasks : []);
      const key = this.#ensureStorageKey();
      const loaded = [];
      for (const row of list) {
        if (!row || typeof row !== 'object' || typeof row.email !== 'string' || !row.email.trim()) continue;
        const email = row.email.trim();
        const password = row.passwordEnc ? decryptSecret(row.passwordEnc, key) : String(row.password || '');
        const totp = row.totpEnc ? decryptSecret(row.totpEnc, key) : String(row.totp || '');
        const proxy = row.proxyEnc ? decryptSecret(row.proxyEnc, key) : (row.proxy ? String(row.proxy) : null);
        const wasInFlight = IN_FLIGHT_STATUSES.has(row.status);
        const validServerId = row.serverId && this.#findServer(row.serverId) ? row.serverId : null;
        loaded.push({
          id: typeof row.id === 'string' && row.id.trim() ? row.id.trim() : crypto.randomUUID().slice(0, 8),
          email,
          normalizedEmail: email.toLowerCase(),
          password,
          totp,
          proxy: proxy || null,
          proxyMasked: proxy ? maskProxyUrl(proxy) : '',
          label: typeof row.label === 'string' && row.label.trim() ? row.label.trim() : email,
          serverHint: typeof row.serverHint === 'string' ? row.serverHint : '',
          serverId: validServerId,
          resolvedServerId: row.resolvedServerId || null,
          resolvedServerName: row.resolvedServerName || null,
          status: wasInFlight ? 'pending' : (row.status || 'pending'),
          stepMessage: wasInFlight ? '上次运行中断，等待重新执行' : (row.stepMessage || '等待执行'),
          error: wasInFlight ? null : (row.error || null),
          action: row.action || null,
          deduplicated: Boolean(row.deduplicated),
          remoteAccountId: row.remoteAccountId || null,
          planType: row.planType || null,
          exitIp: row.exitIp || null,
          exitLoc: row.exitLoc || null,
          backupPath: row.backupPath || null,
          forceUpdateOnDuplicate: Boolean(row.forceUpdateOnDuplicate),
          autoReloginTriggered: false,
          consecutiveAutoReloginFails: Number(row.consecutiveAutoReloginFails) || 0,
          lastAutoReloginFailAt: Number(row.lastAutoReloginFailAt) || null,
          updatedAt: row.updatedAt || new Date().toISOString(),
        });
      }
      let repairedMasked = false;
      const validProxies = loaded.map((t) => t.proxy).filter((p) => p && !hasMaskedProxyPassword(p));
      if (validProxies.length > 0) {
        for (const t of loaded) {
          if (t.proxy && hasMaskedProxyPassword(t.proxy)) {
            try {
              const recovered = normalizeProxyUrl(t.proxy, { existingProxies: validProxies });
              if (recovered && !hasMaskedProxyPassword(recovered)) {
                t.proxy = recovered;
                t.proxyMasked = maskProxyUrl(recovered);
                repairedMasked = true;
              }
            } catch {}
          }
        }
      }
      if (repairedMasked) {
        this._needsTasksSaveAfterLoad = true;
      }
      return loaded;
    } catch {
      return [];
    }
  }

  #saveTasks() {
    try {
      const key = this.#ensureStorageKey();
      const serialized = this.tasks.map((t) => ({
        id: t.id,
        email: t.email,
        label: t.label,
        passwordEnc: t.password ? encryptSecret(t.password, key) : '',
        totpEnc: t.totp ? encryptSecret(t.totp, key) : '',
        proxyEnc: t.proxy ? encryptSecret(t.proxy, key) : '',
        serverHint: t.serverHint || '',
        serverId: t.serverId || null,
        resolvedServerId: t.resolvedServerId || null,
        resolvedServerName: t.resolvedServerName || null,
        status: t.status,
        stepMessage: t.stepMessage,
        error: t.error,
        action: t.action,
        deduplicated: Boolean(t.deduplicated),
        remoteAccountId: t.remoteAccountId,
        planType: t.planType,
        exitIp: t.exitIp,
        exitLoc: t.exitLoc,
        backupPath: t.backupPath,
        forceUpdateOnDuplicate: Boolean(t.forceUpdateOnDuplicate),
        consecutiveAutoReloginFails: Number(t.consecutiveAutoReloginFails) || 0,
        lastAutoReloginFailAt: Number(t.lastAutoReloginFailAt) || null,
        updatedAt: t.updatedAt,
      }));
      fs.mkdirSync(path.dirname(this.tasksFile), { recursive: true });
      const tmp = `${this.tasksFile}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, tasks: serialized }, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, this.tasksFile);
    } catch {}
  }

  #loadConfig() {
    let parsed = null;
    try {
      if (fs.existsSync(this.configFile)) {
        const raw = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
        if (raw && typeof raw === 'object') parsed = raw;
      }
    } catch {}

    const cfg = { ...DEFAULT_CONFIG, ...(parsed || {}) };
    let servers = Array.isArray(cfg.servers) ? cfg.servers : [];

    // 兼容旧版单服务器配置（顶层 baseUrl / adminToken），自动迁移为第一台服务器
    if (servers.length === 0 && (parsed?.baseUrl || parsed?.adminToken)) {
      const migratedId = `srv_${crypto.randomBytes(3).toString('hex')}`;
      servers = [{
        id: migratedId,
        name: defaultServerName(parsed.baseUrl, 1),
        remark: '',
        baseUrl: normalizeBaseUrl(parsed.baseUrl || ''),
        adminToken: String(parsed.adminToken || '').trim(),
        enabled: true,
      }];
      cfg.defaultServerId = migratedId;
    }

    cfg.servers = servers
      .filter((s) => s && typeof s === 'object')
      .map((s, idx) => ({
        id: typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `srv_${crypto.randomBytes(3).toString('hex')}`,
        name: typeof s.name === 'string' && s.name.trim()
          ? s.name.trim().slice(0, 80)
          : defaultServerName(s.baseUrl, idx + 1),
        remark: typeof s.remark === 'string' ? s.remark.trim().slice(0, 120) : '',
        baseUrl: normalizeBaseUrl(s.baseUrl || ''),
        adminToken: String(s.adminToken || '').trim(),
        enabled: s.enabled !== false,
      }));

    if (!DISPATCH_STRATEGIES.includes(cfg.dispatchStrategy)) cfg.dispatchStrategy = 'default';
    if (!cfg.servers.some((s) => s.id === cfg.defaultServerId)) {
      cfg.defaultServerId = cfg.servers.find((s) => s.enabled)?.id || cfg.servers[0]?.id || null;
    }
    cfg.autoSyncEnabled = cfg.autoSyncEnabled !== false;
    const syncMin = Number(cfg.autoSyncIntervalMin);
    cfg.autoSyncIntervalMin = Number.isFinite(syncMin) && syncMin >= 1 && syncMin <= 1440 ? Math.round(syncMin) : 5;
    cfg.autoReloginExpired = Boolean(cfg.autoReloginExpired);
    if (typeof cfg.localUpstreamProxy === 'string' && cfg.localUpstreamProxy.trim()) {
      try {
        cfg.localUpstreamProxy = normalizeProxyUrl(cfg.localUpstreamProxy.trim(), { defaultProtocol: 'http' }) || '';
      } catch {
        cfg.localUpstreamProxy = '';
      }
    } else {
      cfg.localUpstreamProxy = '';
    }
    delete cfg.baseUrl;
    delete cfg.adminToken;
    return cfg;
  }

  #saveConfig() {
    try {
      fs.writeFileSync(this.configFile, `${JSON.stringify(this.config, null, 2)}\n`, { mode: 0o600 });
    } catch {}
  }

  #findServer(id) {
    if (!id) return null;
    return this.config.servers.find((s) => s.id === id) || null;
  }

  #defaultServer() {
    return this.#findServer(this.config.defaultServerId)
      || this.config.servers.find((s) => s.enabled !== false)
      || this.config.servers[0]
      || null;
  }

  #enabledServers() {
    return this.config.servers.filter((s) => s.enabled !== false && s.baseUrl && s.adminToken);
  }

  #gatewayFor(server) {
    if (!server) throw new Error('请先添加至少一台远端 gptProvider 服务器');
    return new GatewayApiClient({
      baseUrl: server.baseUrl,
      adminToken: server.adminToken,
    });
  }

  #publicServer(server) {
    const st = this.serverStates.get(server.id) || null;
    const assignedPending = this.tasks.filter(
      (t) => t.serverId === server.id && !['success', 'skipped'].includes(t.status),
    ).length;
    return {
      id: server.id,
      name: server.name,
      remark: server.remark || '',
      baseUrl: server.baseUrl,
      enabled: server.enabled !== false,
      isDefault: this.config.defaultServerId === server.id,
      hasAdminToken: Boolean(server.adminToken),
      adminTokenMasked: maskToken(server.adminToken),
      connected: Boolean(st?.connected),
      appVersion: st?.appVersion || null,
      codexVersion: st?.codexVersion || null,
      totalAccounts: st?.totalAccounts ?? null,
      readyAccounts: st?.readyAccounts ?? null,
      expiredAccounts: st?.expiredAccounts ?? 0,
      syncedAt: st?.syncedAt || null,
      error: st?.error || null,
      assignedPending,
    };
  }

  // 汇总全部已连接远端服务器上掉登录（expired）的账号，并与本地队列凭据匹配
  getExpiredAccounts({ serverId = null } = {}) {
    const items = [];
    for (const srv of this.config.servers) {
      if (serverId && srv.id !== serverId) continue;
      const st = this.serverStates.get(srv.id);
      if (!st?.connected || !Array.isArray(st.accounts)) continue;
      for (const acc of st.accounts) {
        if (!acc.isExpired) continue;
        const matchedTask = acc.normalizedEmail
          ? (this.tasks.find((t) => t.normalizedEmail === acc.normalizedEmail) || null)
          : null;
        const hasLocalCredentials = Boolean(matchedTask && matchedTask.password);
        const inFlight = Boolean(
          matchedTask && (
            this.currentTaskId === matchedTask.id
            || this.persistentSessions.has(matchedTask.id)
            || IN_FLIGHT_STATUSES.has(matchedTask.status)
          ),
        );
        items.push({
          serverId: srv.id,
          serverName: srv.name,
          serverRemark: srv.remark || '',
          accountId: acc.id,
          email: acc.email || '',
          normalizedEmail: acc.normalizedEmail || '',
          label: acc.label || acc.email || acc.id,
          status: acc.status,
          enabled: acc.enabled !== false,
          planType: acc.planType || null,
          error: acc.error || '账号登录凭据已失效，请重新登录',
          syncedAt: st.syncedAt || null,
          taskId: matchedTask?.id || null,
          taskStatus: matchedTask?.status || null,
          hasLocalCredentials,
          hasTotp: Boolean(matchedTask && matchedTask.totp),
          hasProxy: Boolean(matchedTask && matchedTask.proxy),
          canAutoRelogin: hasLocalCredentials,
          inFlight,
          consecutiveAutoReloginFails: matchedTask ? (Number(matchedTask.consecutiveAutoReloginFails) || 0) : 0,
        });
      }
    }
    return items;
  }

  startAutoSync() {
    this._autoSyncActive = true;
    this.#scheduleNextAutoSync();
  }

  stopAutoSync() {
    this._autoSyncActive = false;
    if (this._autoSyncTimer) {
      clearTimeout(this._autoSyncTimer);
      this._autoSyncTimer = null;
    }
    this.nextSyncAt = null;
  }

  dispose() {
    this.stopAutoSync();
    for (const session of [...this.persistentSessions.values()]) {
      this.#cleanupPersistentSession(session, { closeBrowser: true, reason: '客户端正在关闭' }).catch(() => {});
    }
    this.callbackHub.closeAll().catch(() => {});
  }

  #scheduleNextAutoSync() {
    if (this._autoSyncTimer) {
      clearTimeout(this._autoSyncTimer);
      this._autoSyncTimer = null;
    }
    if (!this._autoSyncActive || !this.config.autoSyncEnabled) {
      this.nextSyncAt = null;
      return;
    }
    const intervalMin = Math.max(1, Math.min(1440, Number(this.config.autoSyncIntervalMin) || 5));
    const delayMs = intervalMin * 60_000;
    this.nextSyncAt = new Date(Date.now() + delayMs).toISOString();
    this._autoSyncTimer = setTimeout(() => {
      this._autoSyncTimer = null;
      this.#runAutoSyncTick().catch(() => {});
    }, delayMs);
    this._autoSyncTimer.unref?.();
  }

  async #runAutoSyncTick() {
    if (!this._autoSyncActive || !this.config.autoSyncEnabled) {
      this.nextSyncAt = null;
      return;
    }
    try {
      const enabled = this.#enabledServers();
      if (enabled.length > 0) {
        await this.syncAllServers({ includeDisabled: false, source: 'auto' });
      }
    } catch {
      // 单次定时同步异常已在 syncAllServers 中记录，不中断下一次定时调度
    } finally {
      this.#scheduleNextAutoSync();
      this.#emitState();
    }
  }

  log(level, message, meta = null) {
    const entry = {
      id: crypto.randomUUID().slice(0, 8),
      ts: new Date().toISOString(),
      level,
      message,
      ...(meta ? { meta } : {}),
    };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOGS) this.logs.splice(0, this.logs.length - MAX_LOGS);
    this.#broadcast('log', entry);
    return entry;
  }

  #broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of [...this.sseClients]) {
      try {
        res.write(payload);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  #emitState() {
    this.#broadcast('state', this.snapshot());
  }

  attachSse(res) {
    this.sseClients.add(res);
    res.write(`event: state\ndata: ${JSON.stringify(this.snapshot())}\n\n`);
    res.on('close', () => this.sseClients.delete(res));
  }

  snapshot() {
    const now = Date.now();
    const servers = this.config.servers.map((s) => this.#publicServer(s));
    const def = this.#defaultServer();
    const defState = def ? this.serverStates.get(def.id) : null;
    const connectedServers = servers.filter((s) => s.connected);
    const totalRemoteAccounts = connectedServers.reduce((acc, s) => acc + (s.totalAccounts || 0), 0);
    const expiredAccounts = this.getExpiredAccounts();
    const reloginableExpired = expiredAccounts.filter((x) => x.canAutoRelogin).length;

    return {
      config: {
        defaultServerId: this.config.defaultServerId,
        dispatchStrategy: this.config.dispatchStrategy,
        onDuplicate: this.config.onDuplicate,
        proxyProtocol: this.config.proxyProtocol,
        localUpstreamProxy: this.config.localUpstreamProxy ? maskProxyUrl(this.config.localUpstreamProxy) : '',
        probeProxyBeforeLogin: this.config.probeProxyBeforeLogin,
        saveLocalBackup: this.config.saveLocalBackup,
        backupDir: this.config.backupDir,
        browserPath: this.config.browserPath,
        loginTimeoutSec: this.config.loginTimeoutSec,
        autoSyncEnabled: this.config.autoSyncEnabled,
        autoSyncIntervalMin: this.config.autoSyncIntervalMin,
        autoReloginExpired: this.config.autoReloginExpired,
        // 保留顶层兼容字段，方便旧调用方读取默认服务器信息
        baseUrl: def?.baseUrl || '',
        hasAdminToken: Boolean(def?.adminToken),
        adminTokenMasked: maskToken(def?.adminToken || ''),
      },
      servers,
      sync: {
        syncing: this.syncing,
        autoSyncEnabled: this.config.autoSyncEnabled,
        autoSyncIntervalMin: this.config.autoSyncIntervalMin,
        autoReloginExpired: this.config.autoReloginExpired,
        lastSyncAt: this.lastSyncAt,
        nextSyncAt: this.nextSyncAt,
        totalExpired: expiredAccounts.length,
        reloginableExpired,
        expiredAccounts,
      },
      detectedBrowsers: detectBrowserCandidates(),
      remoteInfo: defState?.connected
        ? {
            connected: true,
            serverId: def.id,
            serverName: def.name,
            appVersion: defState.appVersion,
            codexVersion: defState.codexVersion,
            totalAccounts: defState.totalAccounts,
            readyAccounts: defState.readyAccounts,
            syncedAt: defState.syncedAt,
            connectedCount: connectedServers.length,
            serverCount: servers.length,
            totalClusterAccounts: totalRemoteAccounts,
          }
        : (connectedServers.length > 0
            ? {
                connected: true,
                connectedCount: connectedServers.length,
                serverCount: servers.length,
                totalAccounts: totalRemoteAccounts,
                totalClusterAccounts: totalRemoteAccounts,
                appVersion: connectedServers[0].appVersion,
              }
            : null),
      running: this.running,
      paused: this.paused,
      currentTaskId: this.currentTaskId,
      canDetachCurrent: Boolean(this._currentExecHandle?.canDetach?.()),
      manualPrompt: this.manualPrompt,
      persistentSessions: [...this.persistentSessions.values()].map((s) => this.#publicPersistentSession(s, now)),
      summary: this.#summary(),
      tasks: this.tasks.map((t) => this.#publicTask(t, now)),
      logs: this.logs.slice(-120),
    };
  }

  #publicPersistentSession(session, nowMs = Date.now()) {
    const task = this.tasks.find((t) => t.id === session.taskId) || null;
    let totpPreview = null;
    if (task?.totp) {
      try {
        const g = generateTotp(task.totp, { nowMs });
        totpPreview = { code: g.code, remainingSeconds: g.remainingSeconds, period: g.period };
      } catch {}
    }
    return {
      taskId: session.taskId,
      email: task?.email || session.email,
      label: task?.label || session.label,
      serverId: session.serverId,
      serverName: session.serverName,
      serverRemark: session.serverRemark || '',
      phase: session.phase,
      message: session.message || '',
      manualReason: session.manualReason || null,
      error: session.error || null,
      loginCompleted: Boolean(session.loginCompleted),
      canReauth: Boolean(session.browser && !session.browser.exited && session.phase !== 'launching' && session.phase !== 'submitting_callback'),
      canFocus: Boolean(session.browser && !session.browser.exited),
      startedAt: session.startedAt,
      completedAt: session.completedAt || null,
      totpPreview,
    };
  }

  #summary() {
    const s = { total: this.tasks.length, pending: 0, running: 0, success: 0, skipped: 0, failed: 0 };
    for (const t of this.tasks) {
      if (t.status === 'pending') s.pending += 1;
      else if (t.status === 'success') s.success += 1;
      else if (t.status === 'skipped') s.skipped += 1;
      else if (t.status === 'failed' || t.status === 'cancelled') s.failed += 1;
      else s.running += 1;
    }
    return s;
  }

  #previewTargetServer(task) {
    const locked = task.id === this.currentTaskId || ['success', 'skipped'].includes(task.status);
    if (locked && task.resolvedServerId) {
      const resolved = this.#findServer(task.resolvedServerId);
      if (resolved) return resolved;
    }
    if (task.serverId) return this.#findServer(task.serverId);
    if (this.config.dispatchStrategy === 'default') return this.#defaultServer();
    return null;
  }

  #taskFilterKey(task) {
    const locked = task.id === this.currentTaskId || ['success', 'skipped'].includes(task.status);
    if (locked) {
      if (task.resolvedServerId) {
        return this.#findServer(task.resolvedServerId) ? task.resolvedServerId : '__other__';
      }
      if (task.serverId) {
        return this.#findServer(task.serverId) ? task.serverId : '__other__';
      }
      if (this.config.dispatchStrategy === 'default') {
        const def = this.#defaultServer();
        if (def) return def.id;
      }
      return '__other__';
    }
    if (task.serverId && this.#findServer(task.serverId)) {
      return task.serverId;
    }
    if (this.config.dispatchStrategy === 'default') {
      const def = this.#defaultServer();
      if (def) return def.id;
    }
    return '__auto__';
  }

  #normalizeFilterServerId(serverId) {
    if (!serverId || serverId === 'all') return null;
    if (serverId === '__auto__' || serverId === '__other__') return serverId;
    const srv = this.#findServer(serverId);
    if (!srv) throw new Error('所选筛选服务器不存在');
    return srv.id;
  }

  #filterServerLabel(filterKey) {
    if (!filterKey) return '全部服务器';
    if (filterKey === '__auto__') return '自动分配';
    if (filterKey === '__other__') return '已删服务器';
    const srv = this.#findServer(filterKey);
    if (!srv) return filterKey;
    return srv.remark ? `${srv.name} [${srv.remark}]` : srv.name;
  }

  #publicTask(task, nowMs = Date.now()) {
    let totpPreview = null;
    if (task.totp) {
      try {
        const g = generateTotp(task.totp, { nowMs });
        totpPreview = { code: g.code, remainingSeconds: g.remainingSeconds, period: g.period };
      } catch {}
    }

    const explicitServer = task.serverId ? this.#findServer(task.serverId) : null;
    const targetServer = this.#previewTargetServer(task);
    const targetState = targetServer ? this.serverStates.get(targetServer.id) : null;
    const remoteMatch = targetState?.connected
      ? (targetState.emails.get(task.normalizedEmail) || null)
      : null;

    const otherServerMatches = [];
    for (const srv of this.config.servers) {
      if (targetServer && srv.id === targetServer.id) continue;
      const st = this.serverStates.get(srv.id);
      if (!st?.connected) continue;
      const hit = st.emails.get(task.normalizedEmail);
      if (hit) {
        otherServerMatches.push({
          serverId: srv.id,
          serverName: srv.name,
          serverRemark: srv.remark || '',
          accountId: hit.id,
          status: hit.status,
          isExpired: Boolean(hit.isExpired),
          enabled: hit.enabled !== false,
          quotaPaused: Boolean(hit.quotaPaused),
          error: hit.error || null,
        });
      }
    }

    const expiredServers = [];
    if (remoteMatch?.isExpired && targetServer) {
      expiredServers.push({
        serverId: targetServer.id,
        serverName: targetServer.name,
        serverRemark: targetServer.remark || '',
        accountId: remoteMatch.id,
        error: remoteMatch.error || '账号登录凭据已失效，请重新登录',
      });
    }
    for (const m of otherServerMatches) {
      if (m.isExpired) {
        expiredServers.push({
          serverId: m.serverId,
          serverName: m.serverName,
          serverRemark: m.serverRemark || '',
          accountId: m.accountId,
          error: m.error || '账号登录凭据已失效，请重新登录',
        });
      }
    }

    return {
      id: task.id,
      email: task.email,
      label: task.label,
      hasPassword: Boolean(task.password),
      hasTotp: Boolean(task.totp),
      totpPreview,
      proxyMasked: task.proxyMasked,
      hasProxy: Boolean(task.proxy),
      proxyPasswordInvalid: Boolean(task.proxy && hasMaskedProxyPassword(task.proxy)),
      serverId: explicitServer ? explicitServer.id : null,
      filterServerId: this.#taskFilterKey(task),
      targetServerId: targetServer?.id || null,
      targetServerName: targetServer?.name || null,
      targetServerRemark: targetServer?.remark || '',
      targetServerConnected: Boolean(targetState?.connected),
      resolvedServerId: task.resolvedServerId || null,
      resolvedServerName: task.resolvedServerName || null,
      status: task.status,
      stepMessage: task.stepMessage,
      error: task.error,
      action: task.action,
      deduplicated: task.deduplicated,
      remoteAccountId: task.remoteAccountId,
      planType: task.planType,
      exitIp: task.exitIp,
      exitLoc: task.exitLoc,
      backupPath: task.backupPath,
      remoteMatch,
      otherServerMatches,
      remoteExpired: expiredServers.length > 0,
      remoteExpiredServers: expiredServers,
      persistentSession: this.persistentSessions.has(task.id)
        ? this.#publicPersistentSession(this.persistentSessions.get(task.id), nowMs)
        : null,
      updatedAt: task.updatedAt,
    };
  }

  // ---- 服务器池管理 ----

  addServer({ name = '', remark = '', baseUrl = '', adminToken = '', enabled = true, setDefault = false } = {}) {
    const normalizedUrl = normalizeBaseUrl(baseUrl);
    if (!normalizedUrl) throw new Error('请填写远端 gptProvider 服务地址');
    const tok = String(adminToken || '').trim();
    if (!tok) throw new Error('请填写远端 gptProvider 管理口令');
    const id = `srv_${crypto.randomBytes(3).toString('hex')}`;
    const server = {
      id,
      name: String(name || '').trim().slice(0, 80) || defaultServerName(normalizedUrl, this.config.servers.length + 1),
      remark: String(remark || '').trim().slice(0, 120),
      baseUrl: normalizedUrl,
      adminToken: tok,
      enabled: enabled !== false,
    };
    this.config.servers.push(server);
    if (setDefault || !this.config.defaultServerId) {
      this.config.defaultServerId = id;
    }
    this.#saveConfig();
    const remarkLabel = server.remark ? ` [${server.remark}]` : '';
    this.log('info', `已添加远端服务器「${server.name}${remarkLabel}」（${server.baseUrl}）`);
    this.#emitState();
    return this.#publicServer(server);
  }

  updateServer(id, patch = {}) {
    const server = this.#findServer(id);
    if (!server) throw new Error('目标服务器不存在');
    let urlChanged = false;
    if ('name' in patch) {
      const nextName = String(patch.name || '').trim().slice(0, 80);
      if (nextName) server.name = nextName;
    }
    if ('remark' in patch) {
      server.remark = String(patch.remark || '').trim().slice(0, 120);
    }
    if ('baseUrl' in patch) {
      const nextUrl = normalizeBaseUrl(patch.baseUrl);
      if (!nextUrl) throw new Error('服务地址不能为空');
      if (nextUrl !== server.baseUrl) {
        server.baseUrl = nextUrl;
        urlChanged = true;
      }
    }
    if ('adminToken' in patch) {
      const tok = String(patch.adminToken || '').trim();
      if (patch.adminToken === null) server.adminToken = '';
      else if (tok) server.adminToken = tok;
    }
    if ('enabled' in patch) {
      server.enabled = Boolean(patch.enabled);
    }
    if (patch.setDefault) {
      this.config.defaultServerId = server.id;
    }
    if (urlChanged) {
      this.serverStates.delete(server.id);
      for (const k of [...this._remoteTunnelSupport.keys()]) {
        if (k.startsWith(`${server.id}|`)) this._remoteTunnelSupport.delete(k);
      }
    }
    this.#saveConfig();
    this.#emitState();
    return this.#publicServer(server);
  }

  removeServer(id) {
    const server = this.#findServer(id);
    if (!server) throw new Error('目标服务器不存在');
    const activeTask = this.currentTaskId ? this.tasks.find((t) => t.id === this.currentTaskId) : null;
    if (activeTask && (activeTask.resolvedServerId === id || activeTask.serverId === id)) {
      throw new Error(`服务器「${server.name}」正在执行任务，请先等待完成或跳过当前任务后再删除`);
    }
    for (const ps of this.persistentSessions.values()) {
      if (ps.serverId === id) {
        throw new Error(`服务器「${server.name}」存在打开中的常驻浏览器登录会话（${ps.email}），请先关闭浏览器后再删除`);
      }
    }
    this.config.servers = this.config.servers.filter((s) => s.id !== id);
    this.serverStates.delete(id);
    for (const t of this.tasks) {
      if (t.serverId === id && !['success', 'skipped'].includes(t.status)) {
        t.serverId = null;
      }
    }
    if (this.config.defaultServerId === id) {
      this.config.defaultServerId = this.config.servers.find((s) => s.enabled !== false)?.id || this.config.servers[0]?.id || null;
    }
    this.#saveConfig();
    this.#saveTasks();
    this.log('warn', `已删除远端服务器「${server.name}」`);
    this.#emitState();
  }

  getServerAdminLoginUrl(id) {
    const server = this.#findServer(id);
    if (!server) throw new Error('目标服务器不存在');
    if (!server.baseUrl) throw new Error(`服务器「${server.name}」未配置服务地址`);
    const base = server.baseUrl.replace(/\/+$/, '').replace(/\/admin$/i, '');
    const hasAdminToken = Boolean(server.adminToken);
    return {
      serverId: server.id,
      serverName: server.name,
      hasAdminToken,
      url: hasAdminToken
        ? `${base}/admin#login=${encodeURIComponent(server.adminToken)}`
        : `${base}/admin`,
    };
  }

  matchServerByHint(hint) {
    const raw = String(hint || '').trim();
    if (!raw) return null;
    const lower = raw.toLowerCase();
    return this.config.servers.find((s) => s.id === raw || s.id.toLowerCase() === lower)
      || this.config.servers.find((s) => s.name.toLowerCase() === lower)
      || this.config.servers.find((s) => s.remark && s.remark.toLowerCase() === lower)
      || this.config.servers.find((s) => s.remark && s.remark.toLowerCase().includes(lower))
      || this.config.servers.find((s) => s.baseUrl.toLowerCase().includes(lower))
      || null;
  }

  // ---- 运行配置 ----

  updateConfig(patch = {}) {
    const next = { ...this.config };
    // 兼容旧接口：如果传入顶层 baseUrl / adminToken，自动更新或创建默认服务器
    if ('baseUrl' in patch || 'adminToken' in patch) {
      const def = this.#defaultServer();
      const normalizedUrl = 'baseUrl' in patch ? normalizeBaseUrl(patch.baseUrl) : (def?.baseUrl || '');
      const tok = 'adminToken' in patch && patch.adminToken !== null ? String(patch.adminToken || '').trim() : '';
      if (def) {
        if ('baseUrl' in patch && normalizedUrl) {
          if (def.baseUrl !== normalizedUrl) this.serverStates.delete(def.id);
          def.baseUrl = normalizedUrl;
        }
        if ('adminToken' in patch) {
          if (patch.adminToken === null) def.adminToken = '';
          else if (tok) def.adminToken = tok;
        }
      } else if (normalizedUrl && tok) {
        const id = `srv_${crypto.randomBytes(3).toString('hex')}`;
        next.servers = [...next.servers, {
          id,
          name: defaultServerName(normalizedUrl, 1),
          baseUrl: normalizedUrl,
          adminToken: tok,
          enabled: true,
        }];
        next.defaultServerId = id;
      }
    }

    if ('defaultServerId' in patch) {
      if (patch.defaultServerId && this.#findServer(patch.defaultServerId)) {
        next.defaultServerId = patch.defaultServerId;
      }
    }
    if ('dispatchStrategy' in patch && DISPATCH_STRATEGIES.includes(patch.dispatchStrategy)) {
      next.dispatchStrategy = patch.dispatchStrategy;
    }
    if ('onDuplicate' in patch && ['update', 'skip', 'create'].includes(patch.onDuplicate)) {
      next.onDuplicate = patch.onDuplicate;
    }
    if ('proxyProtocol' in patch && ['socks5', 'socks5h', 'http', 'https', 'socks4'].includes(patch.proxyProtocol)) {
      next.proxyProtocol = patch.proxyProtocol;
    }
    if ('localUpstreamProxy' in patch) {
      const rawUpstream = String(patch.localUpstreamProxy || '').trim();
      next.localUpstreamProxy = rawUpstream
        ? (normalizeProxyUrl(rawUpstream, {
            defaultProtocol: 'http',
            existingProxy: this.config.localUpstreamProxy || null,
          }) || '')
        : '';
    }
    if ('probeProxyBeforeLogin' in patch) next.probeProxyBeforeLogin = Boolean(patch.probeProxyBeforeLogin);
    if ('saveLocalBackup' in patch) next.saveLocalBackup = Boolean(patch.saveLocalBackup);
    if ('backupDir' in patch) next.backupDir = String(patch.backupDir || '').trim() || DEFAULT_BACKUP_DIR;
    if ('browserPath' in patch) next.browserPath = String(patch.browserPath || '').trim();
    if ('loginTimeoutSec' in patch) {
      const sec = Number(patch.loginTimeoutSec);
      if (Number.isFinite(sec) && sec >= 30 && sec <= 1800) next.loginTimeoutSec = Math.round(sec);
    }
    let syncScheduleChanged = false;
    if ('autoSyncEnabled' in patch) {
      const nextEnabled = Boolean(patch.autoSyncEnabled);
      if (nextEnabled !== next.autoSyncEnabled) syncScheduleChanged = true;
      next.autoSyncEnabled = nextEnabled;
    }
    if ('autoSyncIntervalMin' in patch) {
      const mins = Number(patch.autoSyncIntervalMin);
      if (Number.isFinite(mins) && mins >= 1 && mins <= 1440) {
        const rounded = Math.round(mins);
        if (rounded !== next.autoSyncIntervalMin) syncScheduleChanged = true;
        next.autoSyncIntervalMin = rounded;
      }
    }
    if ('autoReloginExpired' in patch) {
      next.autoReloginExpired = Boolean(patch.autoReloginExpired);
    }
    this.config = next;
    this.#saveConfig();
    if (syncScheduleChanged && this._autoSyncActive) {
      this.#scheduleNextAutoSync();
    }
    this.#emitState();
    return this.snapshot().config;
  }

  async syncServer(serverId, { quiet = false, source = 'manual' } = {}) {
    const server = this.#findServer(serverId);
    if (!server) throw new Error('目标服务器不存在');
    try {
      const state = await this.#gatewayFor(server).getState();
      const rawAccounts = Array.isArray(state?.accounts) ? state.accounts : [];
      const accounts = rawAccounts.map(summarizeRemoteAccount);
      const emails = new Map();
      for (const acc of accounts) {
        if (acc.normalizedEmail) {
          const prev = emails.get(acc.normalizedEmail);
          // 同邮箱重复时优先保留 ready，其次保留 expired，否则保留第一条
          const shouldReplace = !prev
            || (acc.status === 'ready' && prev.status !== 'ready')
            || (acc.isExpired && prev.status !== 'ready' && !prev.isExpired);
          if (shouldReplace) {
            emails.set(acc.normalizedEmail, acc);
          }
        }
      }
      const expiredCount = accounts.filter((a) => a.isExpired).length;
      const readyCount = accounts.filter((a) => a.status === 'ready').length;
      const nowIso = new Date().toISOString();
      const info = {
        connected: true,
        appVersion: state?.app?.version || null,
        codexVersion: state?.codex?.version || null,
        totalAccounts: accounts.length,
        readyAccounts: readyCount,
        expiredAccounts: expiredCount,
        syncedAt: nowIso,
        error: null,
        accounts,
        emails,
      };
      this.serverStates.set(server.id, info);
      this.lastSyncAt = nowIso;

      // 若之前自动重登失败的账号已在远端恢复为 ready，重置失败退避计数
      for (const t of this.tasks) {
        const hit = emails.get(t.normalizedEmail);
        if (hit && hit.status === 'ready' && !hit.isExpired && t.consecutiveAutoReloginFails > 0) {
          t.consecutiveAutoReloginFails = 0;
          t.lastAutoReloginFailAt = null;
        }
      }

      if (!quiet) {
        const prefix = source === 'auto' ? '[定时同步]' : '';
        const expiredNote = expiredCount > 0 ? `，掉登录 ${expiredCount} 个` : '';
        this.log(
          expiredCount > 0 ? 'warn' : 'info',
          `${prefix}[${server.name}] 已同步 gptProvider（v${info.appVersion || '?'}），共 ${info.totalAccounts} 个账号（就绪 ${info.readyAccounts} 个${expiredNote}）`,
        );
      }
      this.#trackExpiredTransitions(server, accounts, { source, logTransitions: source !== 'post-login' });
      this.#emitState();
      return this.#publicServer(server);
    } catch (err) {
      const prev = this.serverStates.get(server.id);
      this.serverStates.set(server.id, {
        connected: false,
        appVersion: prev?.appVersion || null,
        codexVersion: prev?.codexVersion || null,
        totalAccounts: prev?.totalAccounts ?? null,
        readyAccounts: prev?.readyAccounts ?? null,
        expiredAccounts: prev?.expiredAccounts ?? 0,
        syncedAt: new Date().toISOString(),
        error: err?.message || String(err),
        accounts: prev?.accounts || [],
        emails: prev?.emails || new Map(),
      });
      this.#emitState();
      throw err;
    }
  }

  #trackExpiredTransitions(server, accounts, { source = 'manual', logTransitions = true } = {}) {
    const serverPrefix = `${server.id}:`;
    const currentKeys = new Set();
    const newlyExpired = [];
    for (const acc of accounts) {
      if (!acc.isExpired) continue;
      const key = `${server.id}:${acc.id}`;
      currentKeys.add(key);
      if (!this._knownExpiredKeys.has(key)) {
        newlyExpired.push(acc);
      }
    }
    let recovered = 0;
    for (const oldKey of [...this._knownExpiredKeys]) {
      if (oldKey.startsWith(serverPrefix) && !currentKeys.has(oldKey)) {
        this._knownExpiredKeys.delete(oldKey);
        recovered += 1;
      }
    }
    for (const k of currentKeys) this._knownExpiredKeys.add(k);

    if (logTransitions && newlyExpired.length > 0) {
      const names = newlyExpired.map((a) => a.email || a.label).slice(0, 5).join('、');
      const more = newlyExpired.length > 5 ? ` 等 ${newlyExpired.length} 个` : '';
      this.log('warn', `${source === 'auto' ? '[定时同步]' : ''}[${server.name}] 检测到 ${newlyExpired.length} 个账号掉登录：${names}${more}`);
    } else if (logTransitions && recovered > 0) {
      this.log('info', `[${server.name}] ${recovered} 个掉登录账号已恢复在线`);
    }
  }

  async syncRemoteGateway(serverId = null) {
    const target = serverId ? this.#findServer(serverId) : this.#defaultServer();
    if (!target) throw new Error('请先添加至少一台远端 gptProvider 服务器');
    const info = await this.syncServer(target.id);
    return {
      connected: true,
      serverId: info.id,
      serverName: info.name,
      appVersion: info.appVersion,
      codexVersion: info.codexVersion,
      totalAccounts: info.totalAccounts,
      readyAccounts: info.readyAccounts,
      expiredAccounts: info.expiredAccounts,
      syncedAt: info.syncedAt,
    };
  }

  async syncAllServers({ includeDisabled = true, source = 'manual' } = {}) {
    if (this._syncAllPromise) return this._syncAllPromise;
    const targets = includeDisabled
      ? this.config.servers
      : this.#enabledServers();
    if (targets.length === 0) {
      if (source === 'manual') {
        throw new Error('请先添加至少一台远端 gptProvider 服务器');
      }
      return { total: 0, connected: 0, failed: 0, totalExpired: 0, expiredAccounts: [], results: [] };
    }

    const run = (async () => {
      this.syncing = true;
      this.#emitState();
      try {
        const results = await Promise.all(targets.map(async (srv) => {
          try {
            const info = await this.syncServer(srv.id, { quiet: source === 'auto', source });
            return { id: srv.id, name: srv.name, ok: true, server: info };
          } catch (err) {
            this.log('error', `${source === 'auto' ? '[定时同步]' : ''}[${srv.name}] 同步失败：${err?.message || err}`);
            return { id: srv.id, name: srv.name, ok: false, error: err?.message || String(err) };
          }
        }));
        const okCount = results.filter((r) => r.ok).length;
        const expiredAccounts = this.getExpiredAccounts();
        this.lastSyncAt = new Date().toISOString();
        if (source === 'manual' && this._autoSyncActive && this.config.autoSyncEnabled) {
          this.#scheduleNextAutoSync();
        }
        if (source === 'auto') {
          const totalAcc = results.reduce((acc, r) => acc + (r.ok ? (r.server?.totalAccounts || 0) : 0), 0);
          const readyAcc = results.reduce((acc, r) => acc + (r.ok ? (r.server?.readyAccounts || 0) : 0), 0);
          const expCount = expiredAccounts.length;
          this.log(
            expCount > 0 ? 'warn' : 'info',
            `[定时同步] 已同步 ${okCount}/${results.length} 台服务器（共 ${totalAcc} 账号，就绪 ${readyAcc}${expCount ? `，掉登录 ${expCount}` : ''}）`,
          );
          if (this.config.autoReloginExpired && expCount > 0) {
            this.#maybeTriggerAutoRelogin(expiredAccounts);
          }
        }
        this.#emitState();
        return {
          total: results.length,
          connected: okCount,
          failed: results.length - okCount,
          totalExpired: expiredAccounts.length,
          expiredAccounts,
          results,
        };
      } finally {
        this.syncing = false;
        this._syncAllPromise = null;
        this.#emitState();
      }
    })();

    this._syncAllPromise = run;
    return run;
  }

  #maybeTriggerAutoRelogin(expiredAccounts) {
    if (this.paused) return;
    const now = Date.now();
    const eligible = [];
    for (const exp of expiredAccounts) {
      if (!exp.enabled || !exp.canAutoRelogin || !exp.taskId || exp.inFlight) continue;
      const task = this.tasks.find((t) => t.id === exp.taskId);
      if (!task) continue;
      if ((task.consecutiveAutoReloginFails || 0) >= MAX_AUTO_RELOGIN_FAILS) {
        if (task.lastAutoReloginFailAt && now - task.lastAutoReloginFailAt < AUTO_RELOGIN_FAIL_COOLDOWN_MS) {
          continue;
        }
        task.consecutiveAutoReloginFails = 0;
      }
      eligible.push(exp);
    }
    if (eligible.length === 0) return;

    const queuedIds = [];
    const seenTaskIds = new Set();
    for (const exp of eligible) {
      if (seenTaskIds.has(exp.taskId)) continue;
      const task = this.tasks.find((t) => t.id === exp.taskId);
      if (!task || task.id === this.currentTaskId) continue;
      seenTaskIds.add(task.id);
      task.serverId = exp.serverId;
      task.resolvedServerId = null;
      task.resolvedServerName = null;
      task.status = 'pending';
      task.error = null;
      task.forceUpdateOnDuplicate = true;
      task.autoReloginTriggered = true;
      task.stepMessage = `定时同步检测到「${exp.serverName}」掉登录，等待自动重登`;
      task.updatedAt = new Date().toISOString();
      queuedIds.push(task.id);
    }
    if (queuedIds.length === 0) return;
    this.#saveTasks();
    this.log('warn', `[自动补登] 已将 ${queuedIds.length} 个掉登录账号加入自动重登流程`);
    if (this.running) {
      if (this.runTargetIds) {
        for (const id of queuedIds) this.runTargetIds.add(id);
      }
    } else {
      this.runTargetIds = new Set(queuedIds);
      this.paused = false;
      this.#runLoop().catch((err) => {
        this.log('error', `自动补登流水线异常：${err?.message || err}`);
      });
    }
    this.#emitState();
  }

  async reloginExpiredAccounts({
    serverId = null,
    email = null,
    accountId = null,
    syncFirst = false,
    start = true,
  } = {}) {
    if (syncFirst) {
      if (serverId) await this.syncServer(serverId);
      else await this.syncAllServers({ includeDisabled: true, source: 'manual' });
    }

    const normEmail = typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null;
    const allExpired = this.getExpiredAccounts({ serverId });
    const matched = allExpired.filter((x) => {
      if (accountId && x.accountId !== accountId) return false;
      if (normEmail && x.normalizedEmail !== normEmail) return false;
      return true;
    });

    if (matched.length === 0) {
      throw new Error(normEmail
        ? `未在远端检测到 ${email} 处于掉登录状态，请先同步最新状态`
        : '当前未检测到处于掉登录（已失效）状态的远端账号');
    }

    const missingCredentials = [];
    const queuedTasks = [];
    const seenTaskIds = new Set();

    for (const exp of matched) {
      if (!exp.canAutoRelogin || !exp.taskId) {
        missingCredentials.push({
          serverId: exp.serverId,
          serverName: exp.serverName,
          accountId: exp.accountId,
          email: exp.email,
          label: exp.label,
          reason: exp.taskId ? '本地任务缺少密码' : '本地队列未保存该账号凭据',
        });
        continue;
      }
      if (seenTaskIds.has(exp.taskId)) continue;
      const task = this.tasks.find((t) => t.id === exp.taskId);
      if (!task) continue;
      seenTaskIds.add(task.id);
      if (task.id === this.currentTaskId) {
        queuedTasks.push(task);
        continue;
      }
      task.serverId = exp.serverId;
      task.resolvedServerId = null;
      task.resolvedServerName = null;
      task.status = 'pending';
      task.error = null;
      task.forceUpdateOnDuplicate = true;
      task.autoReloginTriggered = false;
      task.consecutiveAutoReloginFails = 0;
      task.lastAutoReloginFailAt = null;
      task.stepMessage = `远端「${exp.serverName}」掉登录，等待重新登录`;
      task.updatedAt = new Date().toISOString();
      queuedTasks.push(task);
    }

    if (queuedTasks.length === 0) {
      throw new Error(`检测到 ${matched.length} 个掉登录账号，但本地队列均未保存其登录密码，请先导入或编辑补充凭据`);
    }

    this.#saveTasks();
    const targetIds = queuedTasks.map((t) => t.id);
    let started = false;
    if (start) {
      if (this.running) {
        if (this.runTargetIds) {
          for (const id of targetIds) this.runTargetIds.add(id);
        }
        this.paused = false;
        started = true;
      } else {
        this.runTargetIds = new Set(targetIds);
        this.paused = false;
        started = true;
        this.#runLoop().catch((err) => {
          this.log('error', `掉线重登流水线异常：${err?.message || err}`);
        });
      }
    }

    this.log(
      'info',
      `已发起掉线重登：匹配 ${matched.length} 个，已排入 ${queuedTasks.length} 个${missingCredentials.length ? `，缺本地凭据 ${missingCredentials.length} 个` : ''}`,
    );
    this.#emitState();

    return {
      matched: matched.length,
      queued: queuedTasks.length,
      started,
      missingCredentials,
      taskIds: targetIds,
    };
  }

  // ---- 服务器分配策略 ----

  #projectedLoadMap(extraCounts = new Map()) {
    const counts = new Map();
    for (const srv of this.config.servers) {
      const remoteCount = this.serverStates.get(srv.id)?.totalAccounts ?? 0;
      const queuedCount = this.tasks.filter(
        (t) => t.serverId === srv.id && !['success', 'skipped'].includes(t.status),
      ).length;
      counts.set(srv.id, remoteCount + queuedCount + (extraCounts.get(srv.id) || 0));
    }
    return counts;
  }

  #pickServerByStrategy(strategy, extraCounts = new Map()) {
    const enabled = this.#enabledServers();
    if (enabled.length === 0) return null;
    if (strategy === 'default') {
      const def = this.#findServer(this.config.defaultServerId);
      if (def && def.enabled !== false && def.baseUrl && def.adminToken) return def;
      return enabled[0];
    }
    if (strategy === 'round_robin') {
      const chosen = enabled[this.rrCursor % enabled.length];
      this.rrCursor = (this.rrCursor + 1) % 1_000_000;
      return chosen;
    }
    // least_accounts：按（远端已有账号数 + 队列已分配数）最少优先
    const loads = this.#projectedLoadMap(extraCounts);
    let best = enabled[0];
    let bestLoad = loads.get(best.id) ?? 0;
    for (let i = 1; i < enabled.length; i += 1) {
      const cand = enabled[i];
      const candLoad = loads.get(cand.id) ?? 0;
      if (candLoad < bestLoad) {
        best = cand;
        bestLoad = candLoad;
      }
    }
    return best;
  }

  // ---- 队列与分配管理 ----

  addTasksFromText(rawText, { assignMode = 'auto', serverId = null } = {}) {
    const parsed = parseAccountsInput(rawText, { defaultProxyProtocol: this.config.proxyProtocol });
    const explicitBatchServer = assignMode === 'server' && serverId ? this.#findServer(serverId) : null;
    if (assignMode === 'server' && serverId && !explicitBatchServer) {
      throw new Error('所选目标服务器不存在');
    }

    let added = 0;
    let updatedInQueue = 0;

    const pickBatchTargetId = (item) => {
      if (item.serverHint) {
        const matched = this.matchServerByHint(item.serverHint);
        if (matched) return matched.id;
      }
      if (explicitBatchServer) return explicitBatchServer.id;
      if (assignMode === 'least_accounts' || assignMode === 'round_robin') {
        const picked = this.#pickServerByStrategy(assignMode);
        if (picked) return picked.id;
      }
      return null; // 跟随全局默认分配策略
    };

    for (const item of parsed.items) {
      const targetServerId = pickBatchTargetId(item);
      const existing = this.tasks.find((t) => t.normalizedEmail === item.normalizedEmail);
      if (existing && existing.id !== this.currentTaskId) {
        existing.password = item.password;
        existing.totp = item.totp;
        existing.proxy = item.proxy;
        existing.proxyMasked = item.proxyMasked;
        existing.label = item.label;
        if (targetServerId !== null || assignMode === 'server') {
          existing.serverId = targetServerId;
        }
        if (existing.status === 'failed' || existing.status === 'cancelled') {
          existing.status = 'pending';
          existing.error = null;
          existing.stepMessage = '等待执行';
        }
        existing.consecutiveAutoReloginFails = 0;
        existing.lastAutoReloginFailAt = null;
        existing.updatedAt = new Date().toISOString();
        updatedInQueue += 1;
      } else if (!existing) {
        this.tasks.push({
          id: crypto.randomUUID().slice(0, 8),
          ...item,
          serverId: targetServerId,
          resolvedServerId: null,
          resolvedServerName: null,
          status: 'pending',
          stepMessage: '等待执行',
          error: null,
          action: null,
          deduplicated: false,
          remoteAccountId: null,
          planType: null,
          exitIp: null,
          exitLoc: null,
          backupPath: null,
          forceUpdateOnDuplicate: false,
          autoReloginTriggered: false,
          consecutiveAutoReloginFails: 0,
          lastAutoReloginFailAt: null,
          updatedAt: new Date().toISOString(),
        });
        added += 1;
      }
    }

    const assignDesc = explicitBatchServer
      ? `，目标服务器：${explicitBatchServer.name}`
      : assignMode === 'least_accounts'
        ? '，已按账号最少均衡分配服务器'
        : assignMode === 'round_robin'
          ? '，已按轮询分配服务器'
          : '';
    this.#saveTasks();
    this.log('info', `解析导入：新增队列 ${added} 条${updatedInQueue ? `，覆盖队列同邮箱 ${updatedInQueue} 条` : ''}${parsed.duplicatesInBatch ? `，批内去重 ${parsed.duplicatesInBatch} 条` : ''}${assignDesc}${parsed.errors.length ? `，格式错误 ${parsed.errors.length} 条` : ''}`);
    this.#emitState();
    return {
      added,
      updatedInQueue,
      duplicatesInBatch: parsed.duplicatesInBatch,
      errors: parsed.errors,
    };
  }

  updateTask(taskId, patch = {}) {
    if (this.currentTaskId === taskId) {
      throw new Error('该任务正在运行中，无法编辑');
    }
    if (this.persistentSessions.has(taskId)) {
      const keys = patch && typeof patch === 'object' ? Object.keys(patch) : [];
      if (!(keys.length === 1 && keys[0] === 'label')) {
        throw new Error('该账号正在常驻浏览器会话中，请先关闭常驻浏览器后再编辑');
      }
    }
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error('任务不存在');
    if (!patch || typeof patch !== 'object') return this.#publicTask(task);

    // 1. 先完整校验，保证更新原子性
    let nextEmail = task.email;
    let nextNormalizedEmail = task.normalizedEmail;
    if ('email' in patch) {
      const rawEmail = String(patch.email || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
        throw new Error('邮箱格式无效');
      }
      const norm = rawEmail.toLowerCase();
      if (this.tasks.some((t) => t.id !== taskId && t.normalizedEmail === norm)) {
        throw new Error(`队列中已存在相同邮箱：${rawEmail}`);
      }
      nextEmail = rawEmail;
      nextNormalizedEmail = norm;
    }

    let nextLabel = task.label;
    if ('label' in patch) {
      const rawLabel = String(patch.label || '').trim().slice(0, 200);
      nextLabel = rawLabel || nextEmail;
    } else if ('email' in patch && task.label === task.email) {
      nextLabel = nextEmail;
    }

    let nextPassword = task.password;
    if ('password' in patch) {
      const rawPass = String(patch.password || '');
      if (rawPass) nextPassword = rawPass;
    }

    let nextTotp = task.totp;
    if (patch.clearTotp === true || patch.totp === null) {
      nextTotp = '';
    } else if ('totp' in patch) {
      const rawTotp = String(patch.totp || '').trim();
      if (rawTotp) {
        const check = validateTotpSecret(rawTotp);
        if (!check.ok) throw new Error(`谷歌 2FA 密钥无效：${check.error}`);
        nextTotp = /^otpauth:\/\//i.test(rawTotp) ? rawTotp : check.secret;
      }
    }

    let nextProxy = task.proxy;
    let proxyChanged = false;
    if (patch.clearProxy === true || patch.proxy === null) {
      proxyChanged = task.proxy !== null;
      nextProxy = null;
    } else if ('proxy' in patch) {
      const rawProxy = String(patch.proxy || '').trim();
      if (rawProxy) {
        const normalized = normalizeProxyUrl(rawProxy, {
          defaultProtocol: patch.proxyProtocol || this.config.proxyProtocol || 'socks5',
          existingProxy: task.proxy || null,
          existingProxies: this.#savedProxyCandidates(task),
        });
        proxyChanged = normalized !== task.proxy;
        nextProxy = normalized;
      }
    }

    let nextServerId = task.serverId;
    if ('serverId' in patch) {
      const rawSid = patch.serverId;
      if (!rawSid || rawSid === 'auto') {
        nextServerId = null;
      } else {
        const srv = this.#findServer(rawSid);
        if (!srv) throw new Error('目标服务器不存在');
        nextServerId = srv.id;
      }
    }

    // 2. 应用改动并持久化
    task.email = nextEmail;
    task.normalizedEmail = nextNormalizedEmail;
    task.label = nextLabel;
    task.password = nextPassword;
    task.totp = nextTotp;
    task.proxy = nextProxy;
    task.proxyMasked = nextProxy ? maskProxyUrl(nextProxy) : '';
    if (proxyChanged) {
      task.exitIp = null;
      task.exitLoc = null;
    }
    const serverChanged = nextServerId !== task.serverId;
    task.serverId = nextServerId;
    if (serverChanged && !['success', 'skipped'].includes(task.status)) {
      task.resolvedServerId = null;
      task.resolvedServerName = null;
    }
    const isLabelOnly = Object.keys(patch).every((k) => k === 'label');
    if (!isLabelOnly) {
      task.consecutiveAutoReloginFails = 0;
      task.lastAutoReloginFailAt = null;
    }
    if (patch.resetStatus) {
      task.status = 'pending';
      task.stepMessage = '等待执行';
      task.error = null;
      task.resolvedServerId = null;
      task.resolvedServerName = null;
    }
    task.updatedAt = new Date().toISOString();
    this.#saveTasks();
    this.#emitState();
    return this.#publicTask(task);
  }

  #effectiveLocalUpstreamProxy() {
    if (this.config.localUpstreamProxy) return this.config.localUpstreamProxy;
    const envRaw = String(process.env.LOGIN_CLIENT_UPSTREAM_PROXY || '').trim();
    if (!envRaw) return null;
    try {
      return normalizeProxyUrl(envRaw, { defaultProtocol: 'http' });
    } catch {
      return null;
    }
  }

  async #resolveRemoteTunnel(server, proxyUrl, { signal = null } = {}) {
    if (!server?.baseUrl || !server?.adminToken || !proxyUrl) return null;
    const appVersion = this.serverStates.get(server.id)?.appVersion || '';
    const cacheKey = `${server.id}|${server.baseUrl}|${appVersion}`;
    const cached = this._remoteTunnelSupport.get(cacheKey);
    if (cached) {
      if (cached.supported) {
        return { baseUrl: server.baseUrl, adminToken: server.adminToken };
      }
      if (Date.now() - cached.checkedAt < 10 * 60_000) {
        return null;
      }
    }
    const probe = await probeRemoteGatewayTunnel({
      baseUrl: server.baseUrl,
      adminToken: server.adminToken,
      proxyUrl,
      timeoutMs: 6_000,
      signal,
    });
    if (!probe.supported) {
      this._remoteTunnelSupport.set(cacheKey, { supported: false, checkedAt: Date.now() });
      return null;
    }
    if (probe.ok) {
      this._remoteTunnelSupport.set(cacheKey, { supported: true, checkedAt: Date.now() });
      return { baseUrl: server.baseUrl, adminToken: server.adminToken };
    }
    return null;
  }

  async probeProxyWithFallback(proxyUrl, {
    server = null,
    timeoutMs = 15_000,
    probeUrl = undefined,
    autoDetectProtocol = true,
    signal = null,
  } = {}) {
    const canonical = normalizeProxyUrl(proxyUrl, { defaultProtocol: this.config.proxyProtocol || 'socks5' });
    if (!canonical) throw new Error('请先输入要测试的代理地址');
    const viaProxyUrl = this.#effectiveLocalUpstreamProxy();
    const canFallbackRemote = Boolean(server?.baseUrl && server?.adminToken);

    // 当存在远端目标服务器可兜底校验时，缩短本机超时（避免被本地 TUN / 防火墙黑洞拖满 20 秒）
    const localTimeoutMs = canFallbackRemote
      ? (viaProxyUrl ? Math.min(timeoutMs, 10_000) : Math.min(timeoutMs, 5_500))
      : timeoutMs;
    const localGreetMs = canFallbackRemote
      ? (viaProxyUrl ? 4_500 : 3_000)
      : 0;

    const localRes = await probeProxy(canonical, {
      ...(probeUrl ? { probeUrl } : {}),
      timeoutMs: localTimeoutMs,
      greetTimeoutMs: localGreetMs,
      autoDetectProtocol,
      viaProxyUrl,
      signal,
    });
    if (signal?.aborted) throw signal.reason || new Error('代理检测已取消');
    if (localRes.ok) {
      return {
        ...localRes,
        localReachable: true,
        via: viaProxyUrl ? 'local-upstream' : 'local',
        serverId: null,
        serverName: null,
      };
    }

    if (!canFallbackRemote) {
      return {
        ...localRes,
        localReachable: false,
        via: viaProxyUrl ? 'local-upstream' : 'local',
      };
    }

    try {
      const remoteRes = await this.#gatewayFor(server).testProxy({
        proxy: canonical,
        proxyProtocol: this.config.proxyProtocol || 'socks5',
        autoDetectProtocol,
        signal,
      });
      if (remoteRes.ok) {
        return {
          ...remoteRes,
          ok: true,
          localReachable: false,
          remoteReachable: true,
          via: 'remote',
          serverId: server.id,
          serverName: server.name,
          localError: localRes.error || null,
        };
      }
      return {
        ...remoteRes,
        ok: false,
        localReachable: false,
        remoteReachable: false,
        via: 'remote',
        serverId: server.id,
        serverName: server.name,
        localError: localRes.error || null,
        remoteError: remoteRes.error || null,
        error: `本机与目标服务器「${server.name}」均无法连通该代理（远端：${remoteRes.error || '连接失败'}；本机：${localRes.error || '连接失败'}）`,
      };
    } catch (err) {
      if (signal?.aborted) throw err;
      return {
        ...localRes,
        localReachable: false,
        via: viaProxyUrl ? 'local-upstream' : 'local',
      };
    }
  }

  #savedProxyCandidates(preferredTask = null) {
    const out = [];
    if (preferredTask?.proxy) out.push(preferredTask.proxy);
    for (const t of this.tasks) {
      if (t?.proxy && t !== preferredTask) out.push(t.proxy);
    }
    return out;
  }

  async testTaskProxy(taskId, { proxy = '', proxyProtocol = '', serverId = null } = {}) {
    const task = taskId ? this.tasks.find((t) => t.id === taskId) : null;
    const raw = String(proxy || '').trim();
    const candidates = this.#savedProxyCandidates(task);
    const target = raw
      ? normalizeProxyUrl(raw, {
          defaultProtocol: proxyProtocol || this.config.proxyProtocol || 'socks5',
          existingProxy: task?.proxy || null,
          existingProxies: candidates,
        })
      : (task?.proxy
          ? normalizeProxyUrl(task.proxy, {
              defaultProtocol: proxyProtocol || this.config.proxyProtocol || 'socks5',
              existingProxies: candidates,
            })
          : null);
    if (!target) throw new Error('请先输入要测试的代理地址');
    const explicitServer = serverId && serverId !== 'auto' ? this.#findServer(serverId) : null;
    const server = explicitServer
      || (task?.serverId ? this.#findServer(task.serverId) : null)
      || this.#defaultServer()
      || this.#enabledServers()[0]
      || null;
    return this.probeProxyWithFallback(target, { server, timeoutMs: 15_000, autoDetectProtocol: true });
  }

  setTaskServer(taskId, serverId) {
    if (this.currentTaskId === taskId) {
      throw new Error('该任务正在运行中，无法修改目标服务器');
    }
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error('任务不存在');
    if (['success', 'skipped'].includes(task.status)) {
      throw new Error('该任务已完成，无需更改目标服务器');
    }
    return this.updateTask(taskId, { serverId });
  }

  assignTasksToServers({ mode = 'server', serverId = null, scope = 'pending', filterServerId = null } = {}) {
    const filterKey = this.#normalizeFilterServerId(filterServerId);
    const targets = this.tasks.filter((t) => {
      if (t.id === this.currentTaskId || this.persistentSessions.has(t.id)) return false;
      if (filterKey && this.#taskFilterKey(t) !== filterKey) return false;
      if (scope === 'not_done') return !['success', 'skipped'].includes(t.status);
      return t.status === 'pending';
    });
    if (targets.length === 0) return { updated: 0 };

    if (mode === 'auto') {
      for (const t of targets) {
        t.serverId = null;
        t.resolvedServerId = null;
        t.resolvedServerName = null;
        t.updatedAt = new Date().toISOString();
      }
      this.#saveTasks();
      this.log('info', `已将 ${targets.length} 条任务设为「跟随全局分配策略」`);
      this.#emitState();
      return { updated: targets.length };
    }

    if (mode === 'server') {
      const srv = this.#findServer(serverId);
      if (!srv) throw new Error('请选择有效的目标服务器');
      for (const t of targets) {
        t.serverId = srv.id;
        t.resolvedServerId = null;
        t.resolvedServerName = null;
        t.updatedAt = new Date().toISOString();
      }
      this.#saveTasks();
      this.log('info', `已将 ${targets.length} 条任务批量分配至服务器「${srv.name}」`);
      this.#emitState();
      return { updated: targets.length, serverName: srv.name };
    }

    if (mode === 'least_accounts' || mode === 'round_robin') {
      if (this.#enabledServers().length === 0) {
        throw new Error('没有已启用的远端服务器，请先添加并启用服务器');
      }
      // 先清空这些待分配任务原有的 serverId，使均衡计数从干净基准重新计算
      for (const t of targets) {
        t.serverId = null;
        t.resolvedServerId = null;
        t.resolvedServerName = null;
      }
      const distribution = new Map();
      for (const t of targets) {
        const picked = this.#pickServerByStrategy(mode);
        if (!picked) break;
        t.serverId = picked.id;
        t.updatedAt = new Date().toISOString();
        distribution.set(picked.name, (distribution.get(picked.name) || 0) + 1);
      }
      this.#saveTasks();
      const summaryText = [...distribution.entries()].map(([n, c]) => `${n}×${c}`).join('，');
      this.log('info', `已按「${mode === 'least_accounts' ? '账号最少均衡' : '轮询'}」重新分配 ${targets.length} 条任务：${summaryText}`);
      this.#emitState();
      return { updated: targets.length, distribution: Object.fromEntries(distribution) };
    }

    throw new Error(`不支持的分配模式：${mode}`);
  }

  removeTask(id) {
    if (this.currentTaskId === id) {
      throw new Error('该任务正在运行中，请先跳过或中止后再删除');
    }
    if (this.persistentSessions.has(id)) {
      throw new Error('该账号有常驻浏览器正在运行，请先关闭浏览器后再删除');
    }
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this.#saveTasks();
    this.#emitState();
  }

  clearCompleted({ serverId = null } = {}) {
    const filterKey = this.#normalizeFilterServerId(serverId);
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => {
      if (this.persistentSessions.has(t.id)) return true;
      if (!['success', 'skipped'].includes(t.status)) return true;
      if (filterKey && this.#taskFilterKey(t) !== filterKey) return true;
      return false;
    });
    const removed = before - this.tasks.length;
    if (removed > 0) {
      this.#saveTasks();
      const scopeDesc = filterKey ? `「${this.#filterServerLabel(filterKey)}」下的 ` : '';
      this.log('info', `已清理 ${scopeDesc}${removed} 条完成/跳过任务`);
    }
    this.#emitState();
    return { removed };
  }

  clearAllTasks({ serverId = null } = {}) {
    const filterKey = this.#normalizeFilterServerId(serverId);
    if (!filterKey) {
      if (this.running || this.currentTaskId) {
        throw new Error('当前有任务正在运行中，请先暂停或跳过后再清空列表');
      }
      if (this.persistentSessions.size > 0) {
        throw new Error('当前有常驻浏览器窗口正在运行，请先关闭常驻浏览器后再清空列表');
      }
      const removed = this.tasks.length;
      this.tasks = [];
      this.#saveTasks();
      if (removed > 0) this.log('warn', `已清空全部队列任务（共 ${removed} 条）`);
      this.#emitState();
      return { removed };
    }
    const matched = this.tasks.filter((t) => this.#taskFilterKey(t) === filterKey);
    if (matched.some((t) => t.id === this.currentTaskId)) {
      throw new Error('当前筛选服务器有任务正在运行中，请先暂停或跳过后再清空');
    }
    if (matched.some((t) => this.persistentSessions.has(t.id))) {
      throw new Error('当前筛选服务器存在常驻浏览器窗口，请先关闭常驻浏览器后再清空');
    }
    const matchedIds = new Set(matched.map((t) => t.id));
    this.tasks = this.tasks.filter((t) => !matchedIds.has(t.id));
    const removed = matched.length;
    if (removed > 0) {
      this.#saveTasks();
      this.log('warn', `已清空「${this.#filterServerLabel(filterKey)}」下的队列任务（共 ${removed} 条）`);
    }
    this.#emitState();
    return { removed };
  }

  retryFailed({ serverId = null } = {}) {
    const filterKey = this.#normalizeFilterServerId(serverId);
    let count = 0;
    for (const t of this.tasks) {
      if (this.persistentSessions.has(t.id)) continue;
      if (filterKey && this.#taskFilterKey(t) !== filterKey) continue;
      if (t.status === 'failed' || t.status === 'cancelled') {
        t.status = 'pending';
        t.error = null;
        t.resolvedServerId = null;
        t.resolvedServerName = null;
        t.stepMessage = '等待重试';
        t.updatedAt = new Date().toISOString();
        count += 1;
      }
    }
    if (count > 0) {
      this.#saveTasks();
      const scopeDesc = filterKey ? `「${this.#filterServerLabel(filterKey)}」下的 ` : '';
      this.log('info', `已重置 ${scopeDesc}${count} 条失败/取消任务为待执行`);
    }
    this.#emitState();
    return { reset: count };
  }

  startQueue({ serverId = null } = {}) {
    const filterKey = this.#normalizeFilterServerId(serverId);
    if (filterKey) {
      if (this.running) {
        throw new Error('流水线正在运行中，请先等待完成或暂停队列');
      }
      const targetTasks = this.tasks.filter(
        (t) => t.status === 'pending' && !this.persistentSessions.has(t.id) && this.#taskFilterKey(t) === filterKey,
      );
      if (targetTasks.length === 0) {
        throw new Error(`「${this.#filterServerLabel(filterKey)}」下没有待执行的账号任务`);
      }
      if (filterKey !== '__auto__' && filterKey !== '__other__') {
        const srv = this.#findServer(filterKey);
        if (!srv || !srv.baseUrl || !srv.adminToken) {
          throw new Error('所选目标服务器缺少地址或管理口令');
        }
      } else if (this.#enabledServers().length === 0) {
        throw new Error('请先添加并启用至少一台远端 gptProvider 服务器');
      }
      this.runTargetIds = new Set(targetTasks.map((t) => t.id));
      this.paused = false;
      this.log('info', `已启动定向流水线：仅运行「${this.#filterServerLabel(filterKey)}」下的 ${targetTasks.length} 条待执行任务`);
      this.#runLoop().catch((err) => {
        this.log('error', `流水线调度异常：${err?.message || err}`);
      });
      return { queued: targetTasks.length, serverId: filterKey };
    }
    if (this.#enabledServers().length === 0 && !this.tasks.some((t) => t.serverId && this.#findServer(t.serverId))) {
      throw new Error('请先添加并启用至少一台远端 gptProvider 服务器');
    }
    this.runTargetIds = null;
    this.paused = false;
    if (!this.running) {
      this.#runLoop().catch((err) => {
        this.log('error', `流水线调度异常：${err?.message || err}`);
      });
    } else {
      this.#emitState();
    }
    return { queued: this.tasks.filter((t) => t.status === 'pending').length };
  }

  pauseQueue() {
    this.paused = true;
    this.log('warn', '已请求暂停队列：当前账号处理完后将暂停后续任务');
    this.#emitState();
  }

  skipCurrent(reason = '用户手动跳过') {
    if (this.currentAbort) {
      this.log('warn', `正在中止当前任务：${reason}`);
      this.currentAbort.abort(new Error(reason));
    }
  }

  async runSingleTask(id, { serverId = null, forceUpdate = false } = {}) {
    if (this.running) throw new Error('已有任务正在执行，请等待完成或先暂停队列');
    if (this.persistentSessions.has(id)) throw new Error('该账号已打开常驻浏览器，请直接在常驻会话中操作或先关闭浏览器');
    const task = this.tasks.find((t) => t.id === id);
    if (!task) throw new Error('任务不存在');
    if (serverId) {
      const explicit = this.#findServer(serverId);
      if (!explicit) throw new Error('目标服务器不存在');
      task.serverId = explicit.id;
    }
    const previewServer = task.serverId ? this.#findServer(task.serverId) : this.#pickServerByStrategy(this.config.dispatchStrategy);
    if (!previewServer || !previewServer.baseUrl || !previewServer.adminToken) {
      throw new Error('请先配置远端 gptProvider 服务器地址与管理口令并保存');
    }
    task.status = 'pending';
    task.error = null;
    task.resolvedServerId = null;
    task.resolvedServerName = null;
    task.consecutiveAutoReloginFails = 0;
    task.lastAutoReloginFailAt = null;
    task.autoReloginTriggered = false;
    if (forceUpdate) task.forceUpdateOnDuplicate = true;
    this.paused = true;
    this.running = true;
    this.#emitState();
    try {
      await this.#runOneTask(task);
    } finally {
      this.running = false;
      this.paused = false;
      this.currentTaskId = null;
      this.currentAbort = null;
      this.manualPrompt = null;
      this.#emitState();
    }
  }

  async #runOneTask(task) {
    if (this._taskExecutor) {
      const wasAutoRelogin = Boolean(task.autoReloginTriggered);
      this.currentTaskId = task.id;
      this.#emitState();
      try {
        await this._taskExecutor(task, this);
        task.forceUpdateOnDuplicate = false;
        task.autoReloginTriggered = false;
        if (task.status === 'success' || task.status === 'skipped') {
          task.consecutiveAutoReloginFails = 0;
          task.lastAutoReloginFailAt = null;
        } else if (wasAutoRelogin && (task.status === 'failed' || task.status === 'cancelled')) {
          task.consecutiveAutoReloginFails = (task.consecutiveAutoReloginFails || 0) + 1;
          task.lastAutoReloginFailAt = Date.now();
        }
      } catch (err) {
        task.forceUpdateOnDuplicate = false;
        task.autoReloginTriggered = false;
        if (wasAutoRelogin) {
          task.consecutiveAutoReloginFails = (task.consecutiveAutoReloginFails || 0) + 1;
          task.lastAutoReloginFailAt = Date.now();
        }
        this.#setTaskState(task, 'failed', '失败', { error: err?.message || String(err) });
      } finally {
        this.currentTaskId = null;
        this.#saveTasks();
        this.#emitState();
      }
      return;
    }
    return this.#executeTask(task);
  }

  resolveEffectiveOnDuplicate(task, serverId) {
    if (task?.forceUpdateOnDuplicate) return 'update';
    if (this.config.onDuplicate === 'skip' && serverId) {
      const remoteBefore = this.serverStates.get(serverId)?.emails?.get(task.normalizedEmail) || null;
      if (remoteBefore?.isExpired) return 'update';
    }
    return this.config.onDuplicate;
  }

  async importBundlesToRemote(items, { serverId = null } = {}) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('没有可导入的账号 JSON 数据');
    }
    const server = serverId ? this.#findServer(serverId) : this.#defaultServer();
    if (!server) throw new Error('请先选择目标远端 gptProvider 服务器');
    const res = await this.#gatewayFor(server).importBatch(items, {
      onDuplicate: this.config.onDuplicate || 'update',
      proxyProtocol: this.config.proxyProtocol || 'socks5',
    });
    const s = res?.summary || {};
    this.log('info', `[${server.name}] 批量导入授权文件完成：新增 ${s.created || 0}，更新 ${s.updated || 0}，跳过 ${s.skipped || 0}，失败 ${s.failed || 0}`);
    await this.syncServer(server.id).catch(() => {});
    return { ...res, serverId: server.id, serverName: server.name };
  }

  async #runLoop() {
    this.running = true;
    this.#emitState();
    try {
      // 队列启动前同步一下所有已启用且尚未同步的服务器，便于均衡分配和去重预检准确
      const unsynced = this.#enabledServers().filter((s) => !this.serverStates.get(s.id)?.connected);
      if (unsynced.length > 0) {
        await Promise.all(unsynced.map((s) => this.syncServer(s.id).catch(() => {})));
      }
      while (!this.paused) {
        const next = this.runTargetIds
          ? this.tasks.find((t) => this.runTargetIds.has(t.id) && t.status === 'pending' && !this.persistentSessions.has(t.id))
          : this.tasks.find((t) => t.status === 'pending' && !this.persistentSessions.has(t.id));
        if (!next) break;
        if (this.runTargetIds) this.runTargetIds.delete(next.id);
        await this.#runOneTask(next);
      }
      this.log('info', this.paused ? '流水线已暂停' : '流水线队列执行完毕');
    } finally {
      this.running = false;
      this.runTargetIds = null;
      this.currentTaskId = null;
      this.currentAbort = null;
      this.manualPrompt = null;
      this.#emitState();
    }
  }

  #setTaskState(task, status, stepMessage, extra = {}) {
    task.status = status;
    task.stepMessage = stepMessage;
    Object.assign(task, extra);
    task.updatedAt = new Date().toISOString();
    this.#saveTasks();
    this.#emitState();
  }

  #resolveExecutionServer(task) {
    if (task.serverId) {
      const explicit = this.#findServer(task.serverId);
      if (!explicit) throw new Error('该任务指定的远端服务器已被删除，请重新分配服务器');
      if (!explicit.baseUrl || !explicit.adminToken) {
        throw new Error(`服务器「${explicit.name}」缺少服务地址或管理口令`);
      }
      return explicit;
    }
    const picked = this.#pickServerByStrategy(this.config.dispatchStrategy);
    if (!picked) throw new Error('没有可用的远端 gptProvider 服务器，请先添加并启用至少一台服务器');
    return picked;
  }

  async #prepareBrowserProxy(task, server, { tag, signal, onStep = null } = {}) {
    let proxyLocalReachable = false;
    const localUpstreamProxy = this.#effectiveLocalUpstreamProxy();
    if (task.proxy && this.config.probeProxyBeforeLogin) {
      onStep?.('checking_proxy', `正在测试代理连通性（目标：${server.name}）…`);
      this.log('info', `${tag} 测试代理 ${task.proxyMasked}${localUpstreamProxy ? '（经本地前置代理）' : ''}`);
      const probe = await this.probeProxyWithFallback(task.proxy, {
        server,
        timeoutMs: 15_000,
        autoDetectProtocol: true,
        signal,
      });
      if (!probe.ok) {
        throw new Error(`代理不可用：${probe.error}`);
      }
      if (probe.resolvedProxyUrl && probe.resolvedProxyUrl !== task.proxy) {
        const fromProto = (probe.autoSwitchedFrom || task.proxy.split('://')[0]).toUpperCase();
        const toProto = (probe.detectedProtocol || probe.resolvedProxyUrl.split('://')[0]).toUpperCase();
        task.proxy = probe.resolvedProxyUrl;
        task.proxyMasked = maskProxyUrl(probe.resolvedProxyUrl);
        this.log('warn', `${tag} 检测到该代理端口实际为 ${toProto} 代理（原按 ${fromProto} 解析），已自动切换为 ${task.proxyMasked}`);
      }
      task.exitIp = probe.ip;
      task.exitLoc = probe.loc;
      proxyLocalReachable = Boolean(probe.localReachable);
      if (probe.via === 'remote') {
        this.log(
          'warn',
          `${tag} 本机网络无法直连该代理（${probe.localError || '握手超时'}），已由目标服务器「${server.name}」验证连通：出口 IP ${probe.ip || '未知'}${probe.loc ? ` (${probe.loc})` : ''}，延迟 ${probe.latencyMs ?? '?'}ms`,
        );
      } else {
        this.log(
          'info',
          `${tag} 代理连通${probe.via === 'local-upstream' ? '（经本地前置代理）' : ''}：出口 IP ${probe.ip || '未知'}${probe.loc ? ` (${probe.loc})` : ''}，延迟 ${probe.latencyMs ?? '?'}ms`,
        );
      }
    } else if (task.proxy) {
      const quickLocal = await probeProxy(task.proxy, {
        timeoutMs: 4_500,
        greetTimeoutMs: 2_500,
        autoDetectProtocol: false,
        viaProxyUrl: localUpstreamProxy,
        signal,
      }).catch(() => ({ ok: false }));
      if (signal?.aborted) throw signal.reason;
      proxyLocalReachable = Boolean(quickLocal?.ok);
    }

    if (signal?.aborted) throw signal.reason;
    return { proxyLocalReachable, localUpstreamProxy };
  }

  async #startBrowserProxyBridge(task, server, { tag, proxyLocalReachable, localUpstreamProxy, signal } = {}) {
    if (!task.proxy) return null;
    if (proxyLocalReachable) {
      const proxyBridge = await startLocalProxyBridge(task.proxy, { viaProxyUrl: localUpstreamProxy });
      this.log('info', `${tag} 本地代理桥已就绪 ${proxyBridge.url} → ${task.proxyMasked}${localUpstreamProxy ? '（经本地前置代理）' : ''}`);
      return proxyBridge;
    }
    const remoteTunnel = await this.#resolveRemoteTunnel(server, task.proxy, { signal });
    if (remoteTunnel) {
      const proxyBridge = await startLocalProxyBridge(task.proxy, { remoteTunnel });
      this.log('info', `${tag} 本地代理桥已启用远端中转 ${proxyBridge.url} → 「${server.name}」 → ${task.proxyMasked}`);
      return proxyBridge;
    }
    if (localUpstreamProxy) {
      const proxyBridge = await startLocalProxyBridge(localUpstreamProxy);
      this.log('warn', `${tag} 本机无法直连 ${task.proxyMasked} 且「${server.name}」尚未启用远端隧道，本地浏览器将经本地前置代理完成授权（远端账号与令牌换取仍严格绑定 ${task.proxyMasked}）`);
      return proxyBridge;
    }
    this.log('warn', `${tag} 本机无法直连 ${task.proxyMasked} 且「${server.name}」尚未启用远端隧道，本地浏览器将使用本机网络完成授权（远端账号与令牌换取仍严格绑定 ${task.proxyMasked}）`);
    return null;
  }

  async #finalizeOAuthCallback(task, {
    server,
    gateway,
    remoteAccountId,
    isNewRemoteAccount,
    effectiveOnDuplicate,
    callbackResult,
    tag,
  }) {
    if (!callbackResult || !callbackResult.callbackUrl) {
      throw new Error('未捕获到 OAuth 回调地址');
    }
    if (callbackResult.hasError) {
      throw new Error(`OpenAI OAuth 返回错误：${callbackResult.errorDescription || callbackResult.error}`);
    }

    this.#setTaskState(task, 'submitting_callback', `已捕获回调，正在提交至「${server.name}」并按邮箱去重入库…`);
    this.log('info', `${tag} 已捕获回调 URL，提交至目标服务器验证`);
    const done = await gateway.submitLoginCallback(remoteAccountId, {
      callbackUrl: callbackResult.callbackUrl,
      dedupeByEmail: true,
      onDuplicate: effectiveOnDuplicate,
      isNew: isNewRemoteAccount,
    });

    const finalAccount = done.account || {};
    const finalEmail = finalAccount.email || task.email;
    const finalAction = done.action || (isNewRemoteAccount ? 'created' : 'updated');

    // 更新该服务器的本地邮箱缓存与计数（同时清除已失效标记）
    const st = this.serverStates.get(server.id);
    if (st && finalEmail) {
      const updatedSummary = summarizeRemoteAccount({
        ...finalAccount,
        id: finalAccount.id || remoteAccountId,
        email: finalEmail,
        status: finalAccount.status || 'ready',
        label: finalAccount.label || task.label,
        planType: finalAccount.planType || null,
        error: null,
      });
      const key = updatedSummary.normalizedEmail;
      const hadEmail = st.emails.has(key);
      st.emails.set(key, updatedSummary);
      if (Array.isArray(st.accounts)) {
        const idx = st.accounts.findIndex((a) => a.id === updatedSummary.id || (key && a.normalizedEmail === key));
        if (idx >= 0) st.accounts[idx] = updatedSummary;
        else st.accounts.push(updatedSummary);
        st.totalAccounts = st.accounts.length;
        st.readyAccounts = st.accounts.filter((a) => a.status === 'ready').length;
        st.expiredAccounts = st.accounts.filter((a) => a.isExpired).length;
      } else if (!hadEmail && finalAction === 'created') {
        st.totalAccounts = (st.totalAccounts || 0) + 1;
        st.readyAccounts = (st.readyAccounts || 0) + 1;
      }
      this._knownExpiredKeys.delete(`${server.id}:${updatedSummary.id}`);
    }

    // 可选：导出授权 JSON 备份到本地（多服务器时按服务器名分目录保存）
    let backupPath = null;
    if (this.config.saveLocalBackup && finalAccount.id) {
      try {
        const exported = await gateway.exportAccount(finalAccount.id);
        const baseDir = path.resolve(this.config.backupDir || DEFAULT_BACKUP_DIR);
        const dir = this.config.servers.length > 1
          ? path.join(baseDir, safeFilename(server.name))
          : baseDir;
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `codex-account-${safeFilename(finalEmail)}.json`);
        fs.writeFileSync(file, `${JSON.stringify(exported, null, 2)}\n`, { mode: 0o600 });
        backupPath = file;
        this.log('info', `${tag} 已保存本地授权文件备份：${file}`);
      } catch (exportErr) {
        this.log('warn', `${tag} 导入成功，但保存本地备份失败：${exportErr?.message || exportErr}`);
      }
    }

    const actionText = finalAction === 'updated'
      ? `已按邮箱去重并更新至「${server.name}」`
      : finalAction === 'skipped'
        ? `在「${server.name}」按邮箱去重跳过`
        : `已新增导入「${server.name}」`;

    this.#setTaskState(task, finalAction === 'skipped' ? 'skipped' : 'success', actionText, {
      action: finalAction,
      deduplicated: Boolean(done.deduplicated || !isNewRemoteAccount),
      remoteAccountId: finalAccount.id || remoteAccountId,
      planType: finalAccount.planType || null,
      backupPath,
      forceUpdateOnDuplicate: false,
      autoReloginTriggered: false,
      consecutiveAutoReloginFails: 0,
      lastAutoReloginFailAt: null,
      error: null,
    });
    this.log('info', `[${server.name}][${finalEmail}] 完成：${actionText}（套餐：${finalAccount.planType || '未知'}）`);
    await this.syncServer(server.id, { quiet: true, source: 'post-login' }).catch(() => {});
    return { finalAction, actionText, finalAccount };
  }

  // ---- 常驻浏览器自动登录（不设超时、不会自动关闭窗口，适合需要邮箱接码 / 长时间人工验证的账号）----

  async startPersistentLogin(taskId, { serverId = null, forceUpdate = true } = {}) {
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error('任务不存在');
    if (this.currentTaskId === taskId) {
      throw new Error('该账号正在流水线中运行，可点击顶部「转为常驻（不关浏览器）」继续操作');
    }
    const existing = this.persistentSessions.get(taskId);
    if (existing) {
      await existing.browser?.bringToFront?.().catch(() => {});
      return { alreadyOpen: true, session: this.#publicPersistentSession(existing) };
    }
    if (serverId) {
      const explicit = this.#findServer(serverId);
      if (!explicit) throw new Error('目标服务器不存在');
      task.serverId = explicit.id;
    }
    const server = this.#resolveExecutionServer(task);
    const setupAbort = new AbortController();
    const session = {
      taskId: task.id,
      email: task.email,
      label: task.label,
      serverId: server.id,
      serverName: server.name,
      serverRemark: server.remark || '',
      phase: 'launching',
      message: `正在启动常驻浏览器登录（目标：${server.name}）…`,
      manualReason: null,
      error: null,
      startedAt: new Date().toISOString(),
      completedAt: null,
      remoteAccountId: null,
      isNewRemoteAccount: false,
      effectiveOnDuplicate: 'update',
      loginCompleted: false,
      gateway: null,
      server,
      browser: null,
      proxyBridge: null,
      callbackHandle: null,
      attemptCtrl: null,
      setupAbort,
      closing: false,
    };

    task.resolvedServerId = server.id;
    task.resolvedServerName = server.name;
    task.error = null;
    task.consecutiveAutoReloginFails = 0;
    task.lastAutoReloginFailAt = null;
    task.autoReloginTriggered = false;
    this.persistentSessions.set(task.id, session);
    this.#setTaskState(task, 'logging_in', session.message, { error: null });

    this.#bootstrapPersistentSession(task, session, { forceUpdate }).catch((err) => {
      if (session.closing || setupAbort.signal.aborted) return;
      const msg = err?.message || String(err);
      this.log('error', `[常驻][${server.name}][${task.email}] 启动失败：${msg}`);
      this.#setTaskState(task, 'failed', '常驻登录启动失败', { error: msg });
      this.#cleanupPersistentSession(session, { closeBrowser: true, reason: msg, keepTaskError: true }).catch(() => {});
    });

    return { alreadyOpen: false, session: this.#publicPersistentSession(session) };
  }

  async #bootstrapPersistentSession(task, session, { forceUpdate = true } = {}) {
    const server = session.server;
    const gateway = this.#gatewayFor(server);
    session.gateway = gateway;
    const tag = `[常驻][${server.name}][${task.email}]`;
    const signal = session.setupAbort.signal;

    const { proxyLocalReachable, localUpstreamProxy } = await this.#prepareBrowserProxy(task, server, {
      tag,
      signal,
      onStep: (st, msg) => {
        session.message = msg;
        this.#setTaskState(task, st, msg, { error: null });
      },
    });

    const effectiveOnDuplicate = forceUpdate
      ? (this.config.onDuplicate === 'create' ? 'create' : 'update')
      : this.resolveEffectiveOnDuplicate(task, server.id);
    session.effectiveOnDuplicate = effectiveOnDuplicate;
    session.message = `正在向「${server.name}」申请 OAuth 登录链接…`;
    this.#setTaskState(task, 'starting_oauth', session.message);

    const started = await gateway.startPipelineLogin({
      email: task.email,
      label: task.label,
      proxy: task.proxy,
      proxyProtocol: this.config.proxyProtocol,
      onDuplicate: effectiveOnDuplicate,
    });
    if (signal.aborted || session.closing) {
      if (started?.account?.id) {
        await gateway.abortPipelineLogin(started.account.id, { cleanupIfNew: Boolean(started.isNew) }).catch(() => {});
      }
      return;
    }

    const remoteAccountId = started.account?.id;
    const isNewRemoteAccount = Boolean(started.isNew);
    const authUrl = started.login?.authUrl;
    if (!remoteAccountId || !authUrl) {
      throw new Error(`服务器「${server.name}」未返回有效的 OAuth 登录链接`);
    }
    session.remoteAccountId = remoteAccountId;
    session.isNewRemoteAccount = isNewRemoteAccount;
    this.log('info', `${tag} 远端已启动 OAuth（${isNewRemoteAccount ? '新建账号' : '更新已有账号'} ${remoteAccountId}）`);

    const expected = parseExpectedOAuthCallback(authUrl);
    const callbackHandle = await this.callbackHub.register({
      port: expected.port,
      pathname: expected.pathname,
      expectedState: expected.state,
      keepBrowserOpen: true,
    });
    if (signal.aborted || session.closing) {
      await callbackHandle.close().catch(() => {});
      return;
    }
    session.callbackHandle = callbackHandle;
    this.log('info', `${tag} 已注册常驻回调路由 127.0.0.1:${expected.port}${expected.pathname}（不设超时、不会自动关窗）`);

    const proxyBridge = await this.#startBrowserProxyBridge(task, server, {
      tag,
      proxyLocalReachable,
      localUpstreamProxy,
      signal,
    });
    if (signal.aborted || session.closing) {
      await proxyBridge?.close?.().catch(() => {});
      return;
    }
    session.proxyBridge = proxyBridge;

    session.message = `正在打开常驻浏览器窗口（目标：${server.name}）…`;
    this.#setTaskState(task, 'logging_in', session.message);
    const browser = await this._browserLauncher({
      executablePath: this.config.browserPath,
      proxyBridgeUrl: proxyBridge?.url || null,
      startUrl: authUrl,
      signal,
    });
    if (signal.aborted || session.closing) {
      await browser.close().catch(() => {});
      return;
    }
    session.browser = browser;
    this.log('info', `${tag} 常驻浏览器已启动，开始自动填表登录（如需接码或人工验证，窗口将一直保持打开直到手动关闭）`);

    this.#bindPersistentBrowserExit(session);
    this.#attachPersistentOAuthAttempt(task, session, {
      remoteAccountId,
      isNewRemoteAccount,
      effectiveOnDuplicate,
      callbackHandle,
    });
  }

  #bindPersistentBrowserExit(session) {
    if (!session.browser || session._exitBound) return;
    session._exitBound = true;
    session.browser.waitForExit().then(() => {
      if (session.closing) return;
      this.log(
        'info',
        `[常驻][${session.serverName}][${session.email}] 检测到常驻浏览器窗口已手动关闭${session.loginCompleted ? '（授权已完成）' : '（未完成授权）'}`,
      );
      this.#cleanupPersistentSession(session, {
        closeBrowser: true,
        reason: '常驻浏览器窗口已手动关闭',
      }).catch(() => {});
    }).catch(() => {});
  }

  #attachPersistentOAuthAttempt(task, session, {
    remoteAccountId,
    isNewRemoteAccount,
    effectiveOnDuplicate,
    callbackHandle,
  }) {
    const attemptCtrl = new AbortController();
    session.attemptCtrl = attemptCtrl;
    session.remoteAccountId = remoteAccountId;
    session.isNewRemoteAccount = isNewRemoteAccount;
    session.effectiveOnDuplicate = effectiveOnDuplicate;
    session.callbackHandle = callbackHandle;
    session.phase = 'logging_in';
    session.error = null;
    session.manualReason = null;
    session.message = `常驻浏览器自动登录中（目标：${session.serverName}，不会自动关闭窗口）…`;
    this.#setTaskState(task, 'logging_in', session.message, { error: null });

    const tag = `[常驻][${session.serverName}][${task.email}]`;
    const assistPromise = this._oauthAssistant({
      cdp: session.browser.cdp,
      account: task,
      signal: attemptCtrl.signal,
      onLog: (msg) => {
        if (session.attemptCtrl !== attemptCtrl || session.closing) return;
        this.log('info', `${tag} ${msg}`);
        if (session.phase === 'logging_in') {
          session.message = msg;
          this.#setTaskState(task, 'logging_in', msg);
        }
      },
      onManualRequired: (reason) => {
        if (session.attemptCtrl !== attemptCtrl || session.closing) return;
        session.phase = 'manual_required';
        session.manualReason = reason;
        session.message = `${reason}（常驻模式不会超时关闭浏览器）`;
        this.#setTaskState(task, 'manual_required', session.message);
        this.log('warn', `${tag} 等待人工/接码：${reason}`);
      },
      onManualCleared: () => {
        if (session.attemptCtrl !== attemptCtrl || session.closing) return;
        if (session.phase === 'manual_required') {
          session.phase = 'logging_in';
          session.manualReason = null;
          session.message = '验证已完成，继续自动登录…';
          this.#setTaskState(task, 'logging_in', session.message);
          this.log('info', `${tag} 已恢复自动流程`);
        }
      },
    }).catch(() => {});

    callbackHandle.waitForCallback(attemptCtrl.signal)
      .then(async (callbackResult) => {
        if (session.attemptCtrl !== attemptCtrl || session.closing) return;
        attemptCtrl.abort(new Error('OAuth 回调已捕获'));
        await assistPromise;
        await callbackHandle.close().catch(() => {});
        if (session.callbackHandle === callbackHandle) session.callbackHandle = null;

        session.phase = 'submitting_callback';
        session.manualReason = null;
        session.message = `已捕获回调，正在提交至「${session.serverName}」…`;
        this.#emitState();

        const { actionText } = await this.#finalizeOAuthCallback(task, {
          server: session.server,
          gateway: session.gateway,
          remoteAccountId,
          isNewRemoteAccount,
          effectiveOnDuplicate,
          callbackResult,
          tag,
        });
        if (session.closing) return;
        session.loginCompleted = true;
        session.phase = 'completed';
        session.completedAt = new Date().toISOString();
        session.error = null;
        session.manualReason = null;
        session.message = `${actionText} · 浏览器继续常驻（可随时手动关闭）`;
        this.#emitState();
      })
      .catch(async (err) => {
        if (session.attemptCtrl !== attemptCtrl || session.closing) return;
        attemptCtrl.abort(new Error('OAuth 尝试已结束'));
        await assistPromise;
        await callbackHandle.close().catch(() => {});
        if (session.callbackHandle === callbackHandle) session.callbackHandle = null;
        if (session.closing) return;

        const msg = err?.message || String(err);
        session.phase = 'failed';
        session.error = msg;
        session.manualReason = null;
        session.message = `授权未完成（浏览器仍保持打开），完成接码后可点击「重新发起授权」：${msg}`;
        this.#setTaskState(task, 'failed', '常驻登录授权未完成（浏览器保持打开）', { error: msg });
        this.log('error', `${tag} ${msg}（浏览器窗口保持打开，可重新发起授权）`);
        if (session.gateway && remoteAccountId && !session.loginCompleted) {
          await session.gateway.abortPipelineLogin(remoteAccountId, { cleanupIfNew: isNewRemoteAccount }).catch(() => {});
        }
      });
  }

  async reauthPersistentSession(taskId) {
    const session = this.persistentSessions.get(taskId);
    if (!session) throw new Error('该账号当前没有打开的常驻浏览器会话');
    if (session.closing || !session.browser || session.browser.exited) {
      throw new Error('常驻浏览器窗口尚未就绪或已关闭');
    }
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error('任务不存在');

    // 先中止当前旧尝试（不关闭浏览器与代理桥）
    const oldCtrl = session.attemptCtrl;
    session.attemptCtrl = null;
    try { oldCtrl?.abort(new Error('正在重新发起授权')); } catch {}
    if (session.callbackHandle) {
      const oldCb = session.callbackHandle;
      session.callbackHandle = null;
      await oldCb.close().catch(() => {});
    }
    if (!session.loginCompleted && session.gateway && session.remoteAccountId) {
      await session.gateway.abortPipelineLogin(session.remoteAccountId, { cleanupIfNew: session.isNewRemoteAccount }).catch(() => {});
    }

    const effectiveOnDuplicate = this.config.onDuplicate === 'create' ? 'create' : 'update';
    const started = await session.gateway.startPipelineLogin({
      email: task.email,
      label: task.label,
      proxy: task.proxy,
      proxyProtocol: this.config.proxyProtocol,
      onDuplicate: effectiveOnDuplicate,
    });
    const remoteAccountId = started.account?.id;
    const isNewRemoteAccount = Boolean(started.isNew);
    const authUrl = started.login?.authUrl;
    if (!remoteAccountId || !authUrl) {
      throw new Error(`服务器「${session.serverName}」未返回有效的 OAuth 登录链接`);
    }

    const expected = parseExpectedOAuthCallback(authUrl);
    const callbackHandle = await this.callbackHub.register({
      port: expected.port,
      pathname: expected.pathname,
      expectedState: expected.state,
      keepBrowserOpen: true,
    });
    try {
      await session.browser.navigate(authUrl);
    } catch (err) {
      await callbackHandle.close().catch(() => {});
      await session.gateway.abortPipelineLogin(remoteAccountId, { cleanupIfNew: isNewRemoteAccount }).catch(() => {});
      throw err;
    }

    session.loginCompleted = false;
    this.log('info', `[常驻][${session.serverName}][${task.email}] 已在当前浏览器窗口重新发起 OAuth 授权（保留已登录 Cookie）`);
    this.#attachPersistentOAuthAttempt(task, session, {
      remoteAccountId,
      isNewRemoteAccount,
      effectiveOnDuplicate,
      callbackHandle,
    });
    return this.#publicPersistentSession(session);
  }

  async focusPersistentSession(taskId) {
    const session = this.persistentSessions.get(taskId);
    if (!session || !session.browser || session.browser.exited) {
      throw new Error('该账号当前没有可前置的常驻浏览器窗口');
    }
    await session.browser.bringToFront();
    return this.#publicPersistentSession(session);
  }

  async closePersistentSession(taskId, { reason = '已手动关闭常驻浏览器' } = {}) {
    const session = this.persistentSessions.get(taskId);
    if (!session) return { closed: false };
    await this.#cleanupPersistentSession(session, { closeBrowser: true, reason });
    return { closed: true };
  }

  async #cleanupPersistentSession(session, { closeBrowser = true, reason = '常驻浏览器已关闭', keepTaskError = false } = {}) {
    if (session.closing) return;
    session.closing = true;
    try { session.setupAbort?.abort(new Error(reason)); } catch {}
    const attemptCtrl = session.attemptCtrl;
    session.attemptCtrl = null;
    try { attemptCtrl?.abort(new Error(reason)); } catch {}
    if (session.callbackHandle) {
      const cb = session.callbackHandle;
      session.callbackHandle = null;
      await cb.close().catch(() => {});
    }
    if (closeBrowser && session.browser) {
      await session.browser.close().catch(() => {});
    }
    if (session.proxyBridge) {
      await session.proxyBridge.close().catch(() => {});
      session.proxyBridge = null;
    }
    if (!session.loginCompleted && session.gateway && session.remoteAccountId) {
      await session.gateway.abortPipelineLogin(session.remoteAccountId, { cleanupIfNew: session.isNewRemoteAccount }).catch(() => {});
    }
    this.persistentSessions.delete(session.taskId);
    const task = this.tasks.find((t) => t.id === session.taskId);
    if (task && !session.loginCompleted && !keepTaskError && IN_FLIGHT_STATUSES.has(task.status)) {
      this.#setTaskState(task, 'cancelled', reason, { error: reason });
    } else {
      this.#saveTasks();
      this.#emitState();
    }
  }

  detachCurrentToPersistent() {
    if (!this._currentExecHandle || !this._currentExecHandle.canDetach()) {
      throw new Error('当前没有可转为常驻的已打开浏览器窗口');
    }
    return this._currentExecHandle.detachToPersistent();
  }

  async #executeTask(task) {
    this.currentTaskId = task.id;
    const ctrl = new AbortController();
    this.currentAbort = ctrl;

    let server = null;
    let gateway = null;
    let remoteAccountId = null;
    let isNewRemoteAccount = false;
    let effectiveOnDuplicate = this.config.onDuplicate;
    let loginCompleted = false;
    let detachedToPersistent = false;
    let callbackServer = null;
    let proxyBridge = null;
    let browser = null;
    let timeoutTimer = null;
    const wasAutoRelogin = Boolean(task.autoReloginTriggered);

    const timeoutMs = (Number(this.config.loginTimeoutSec) || 240) * 1000;
    timeoutTimer = setTimeout(() => {
      ctrl.abort(new Error(`单账号登录超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);
    timeoutTimer.unref?.();

    const execHandle = {
      canDetach: () => Boolean(!detachedToPersistent && !loginCompleted && browser && !browser.exited && callbackServer && server && gateway && remoteAccountId),
      detachToPersistent: () => {
        if (!execHandle.canDetach()) {
          throw new Error('当前没有可转为常驻的已打开浏览器窗口');
        }
        detachedToPersistent = true;
        clearTimeout(timeoutTimer);
        callbackServer.setKeepBrowserOpen?.(true);
        const prevManualReason = this.manualPrompt?.taskId === task.id ? this.manualPrompt.reason : null;
        if (this.manualPrompt?.taskId === task.id) this.manualPrompt = null;

        const session = {
          taskId: task.id,
          email: task.email,
          label: task.label,
          serverId: server.id,
          serverName: server.name,
          serverRemark: server.remark || '',
          phase: prevManualReason ? 'manual_required' : 'logging_in',
          message: prevManualReason
            ? `${prevManualReason}（已转入常驻浏览器，不会超时关闭）`
            : '已转入常驻浏览器继续自动登录…',
          manualReason: prevManualReason,
          error: null,
          startedAt: new Date().toISOString(),
          completedAt: null,
          remoteAccountId,
          isNewRemoteAccount,
          effectiveOnDuplicate,
          loginCompleted: false,
          gateway,
          server,
          browser,
          proxyBridge,
          callbackHandle: callbackServer,
          attemptCtrl: null,
          setupAbort: null,
          closing: false,
        };
        this.persistentSessions.set(task.id, session);
        this.log('info', `[常驻][${server.name}][${task.email}] 已从流水线转入常驻浏览器模式（不会超时关闭窗口），流水线可继续后续任务`);
        ctrl.abort(new Error('__detached_to_persistent__'));
        this.#bindPersistentBrowserExit(session);
        this.#attachPersistentOAuthAttempt(task, session, {
          remoteAccountId,
          isNewRemoteAccount,
          effectiveOnDuplicate,
          callbackHandle: callbackServer,
        });
        if (prevManualReason) {
          session.phase = 'manual_required';
          session.manualReason = prevManualReason;
          session.message = `${prevManualReason}（常驻模式不会超时关闭浏览器）`;
          this.#setTaskState(task, 'manual_required', session.message);
        }
        return this.#publicPersistentSession(session);
      },
    };
    this._currentExecHandle = execHandle;

    try {
      server = this.#resolveExecutionServer(task);
      task.resolvedServerId = server.id;
      task.resolvedServerName = server.name;
      gateway = this.#gatewayFor(server);
      const tag = `[${server.name}][${task.email}]`;

      // 1. 代理测活
      const { proxyLocalReachable, localUpstreamProxy } = await this.#prepareBrowserProxy(task, server, {
        tag,
        signal: ctrl.signal,
        onStep: (st, msg) => this.#setTaskState(task, st, msg, { error: null }),
      });

      // 2. 向目标远端 gptProvider 发起 OAuth 流水线启动（自动按邮箱预去重；掉登录账号自动按更新凭据处理）
      effectiveOnDuplicate = this.resolveEffectiveOnDuplicate(task, server.id);
      if (effectiveOnDuplicate === 'update' && this.config.onDuplicate === 'skip') {
        this.log('info', `${tag} 远端同邮箱账号已掉登录，自动采用「更新已有账号凭据」模式重新登录`);
      }
      this.#setTaskState(task, 'starting_oauth', `正在向「${server.name}」申请 OAuth 登录链接…`);
      const started = await gateway.startPipelineLogin({
        email: task.email,
        label: task.label,
        proxy: task.proxy,
        proxyProtocol: this.config.proxyProtocol,
        onDuplicate: effectiveOnDuplicate,
      });

      if (started.action === 'skipped') {
        loginCompleted = true;
        this.#setTaskState(task, 'skipped', `「${server.name}」已存在同邮箱账号，按去重策略跳过`, {
          action: 'skipped',
          deduplicated: true,
          remoteAccountId: started.account?.id || null,
          planType: started.account?.planType || null,
        });
        this.log('info', `${tag} 目标服务器已存在同邮箱账号（ID: ${started.account?.id}），已跳过`);
        return;
      }

      remoteAccountId = started.account?.id;
      isNewRemoteAccount = Boolean(started.isNew);
      const authUrl = started.login?.authUrl;
      if (!remoteAccountId || !authUrl) {
        throw new Error(`服务器「${server.name}」未返回有效的 OAuth 登录链接`);
      }
      this.log('info', `${tag} 远端已启动 OAuth（${isNewRemoteAccount ? '新建账号' : '更新已有账号'} ${remoteAccountId}${started.legacyFallback ? '，兼容模式' : ''}）`);

      if (ctrl.signal.aborted) throw ctrl.signal.reason;

      // 3. 在共享多路复用回调中心注册本机回调监听（与常驻浏览器共存不冲突）
      const expected = parseExpectedOAuthCallback(authUrl);
      callbackServer = await this.callbackHub.register({
        port: expected.port,
        pathname: expected.pathname,
        expectedState: expected.state,
        keepBrowserOpen: false,
      });
      this.log('info', `${tag} 本机已监听回调 127.0.0.1:${expected.port}${expected.pathname}`);

      // 4. 启动本机代理桥供本地浏览器使用
      proxyBridge = await this.#startBrowserProxyBridge(task, server, {
        tag,
        proxyLocalReachable,
        localUpstreamProxy,
        signal: ctrl.signal,
      });

      // 5. 启动独立隔离的可见本地浏览器打开 ChatGPT OAuth 授权页
      this.#setTaskState(task, 'logging_in', `正在打开本地浏览器登录（目标：${server.name}）…`);
      browser = await this._browserLauncher({
        executablePath: this.config.browserPath,
        proxyBridgeUrl: proxyBridge?.url || null,
        startUrl: authUrl,
        signal: ctrl.signal,
      });
      this.log('info', `${tag} 本地可见浏览器已启动，开始自动登录流程`);
      this.#emitState();

      // 6. 并发运行：自动填表辅助 + 等待本地回调捕获 + 监听浏览器意外关闭
      const assistCtrl = new AbortController();
      const onParentAbort = () => assistCtrl.abort(ctrl.signal.reason);
      ctrl.signal.addEventListener('abort', onParentAbort, { once: true });

      const assistPromise = this._oauthAssistant({
        cdp: browser.cdp,
        account: task,
        signal: assistCtrl.signal,
        onLog: (msg) => {
          if (detachedToPersistent) return;
          this.log('info', `${tag} ${msg}`);
          if (task.status === 'logging_in') {
            this.#setTaskState(task, 'logging_in', msg);
          }
        },
        onManualRequired: (reason) => {
          if (detachedToPersistent) return;
          this.manualPrompt = {
            taskId: task.id,
            email: task.email,
            serverName: server.name,
            reason,
            since: new Date().toISOString(),
          };
          this.#setTaskState(task, 'manual_required', reason);
          this.log('warn', `${tag} 需要人工协助：${reason}`);
        },
        onManualCleared: () => {
          if (detachedToPersistent) return;
          if (this.manualPrompt?.taskId === task.id) this.manualPrompt = null;
          this.#setTaskState(task, 'logging_in', '人工验证已完成，继续自动登录…');
          this.log('info', `${tag} 已恢复自动流程`);
        },
      }).catch(() => {});

      const browserClosedPromise = browser.waitForExit().then(() => {
        if (!assistCtrl.signal.aborted && !detachedToPersistent) {
          throw new Error('浏览器窗口在完成 OAuth 授权前被关闭');
        }
        return null;
      });

      let callbackResult;
      try {
        callbackResult = await Promise.race([
          callbackServer.waitForCallback(ctrl.signal),
          browserClosedPromise,
        ]);
      } finally {
        assistCtrl.abort(new Error('OAuth 等待已结束'));
        ctrl.signal.removeEventListener('abort', onParentAbort);
        await assistPromise;
        if (this.manualPrompt?.taskId === task.id) this.manualPrompt = null;
      }

      if (detachedToPersistent) return;

      // 7. 将本机捕获的回调提交到目标服务器（按实际登录邮箱二次去重合并）
      await this.#finalizeOAuthCallback(task, {
        server,
        gateway,
        remoteAccountId,
        isNewRemoteAccount,
        effectiveOnDuplicate,
        callbackResult,
        tag,
      });
      loginCompleted = true;
    } catch (err) {
      if (detachedToPersistent) return;
      const msg = err?.message || String(err);
      const isCancelled = /手动跳过|取消/.test(msg);
      const nextAutoFails = wasAutoRelogin
        ? (Number(task.consecutiveAutoReloginFails) || 0) + 1
        : (Number(task.consecutiveAutoReloginFails) || 0);
      this.#setTaskState(task, isCancelled ? 'cancelled' : 'failed', isCancelled ? '已跳过' : '失败', {
        error: msg,
        forceUpdateOnDuplicate: false,
        autoReloginTriggered: false,
        consecutiveAutoReloginFails: nextAutoFails,
        ...(wasAutoRelogin ? { lastAutoReloginFailAt: Date.now() } : {}),
      });
      const prefix = server ? `[${server.name}][${task.email}]` : `[${task.email}]`;
      this.log(isCancelled ? 'warn' : 'error', `${prefix} ${msg}`);
      if (gateway && remoteAccountId && !loginCompleted) {
        await gateway.abortPipelineLogin(remoteAccountId, { cleanupIfNew: isNewRemoteAccount }).catch(() => {});
      }
    } finally {
      clearTimeout(timeoutTimer);
      if (this._currentExecHandle === execHandle) this._currentExecHandle = null;
      if (this.manualPrompt?.taskId === task.id) this.manualPrompt = null;
      if (!detachedToPersistent) {
        if (browser) await browser.close().catch(() => {});
        if (proxyBridge) await proxyBridge.close().catch(() => {});
        if (callbackServer) await callbackServer.close().catch(() => {});
      }
      this.currentAbort = null;
      this.#emitState();
    }
  }
}

export { normalizeProxyUrl };
