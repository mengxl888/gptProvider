// OAuth 流水线调度引擎：队列管理、远端邮箱去重、SOCKS5 代理桥生命周期、本地回调捕获、
// 可选本地授权 JSON 备份、SSE 状态推送与安全日志（不输出密码和 2FA 明文）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assistOAuthLogin, detectBrowserCandidates, launchIsolatedBrowser } from './browserCdp.js';
import { parseExpectedOAuthCallback, startLocalCallbackServer } from './callbackServer.js';
import { GatewayApiClient, normalizeBaseUrl } from './gatewayApi.js';
import { parseAccountsInput } from './parser.js';
import { maskProxyUrl, normalizeProxyUrl, probeProxy, startLocalProxyBridge } from './proxyBridge.js';
import { generateTotp } from './totp.js';

const CLIENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG_FILE = path.join(CLIENT_DIR, '.client-config.json');
const DEFAULT_BACKUP_DIR = path.join(CLIENT_DIR, 'exports');
const MAX_LOGS = 400;

const DEFAULT_CONFIG = {
  baseUrl: '',
  adminToken: '',
  onDuplicate: 'update',
  proxyProtocol: 'socks5',
  probeProxyBeforeLogin: true,
  saveLocalBackup: false,
  backupDir: DEFAULT_BACKUP_DIR,
  browserPath: '',
  loginTimeoutSec: 240,
};

function safeFilename(value) {
  const clean = String(value || '').replace(/[^a-z0-9._-]+/gi, '_').replace(/^\.+|\.+$/g, '').slice(0, 80);
  return clean || 'account';
}

export class LoginPipelineManager {
  constructor({ configFile = DEFAULT_CONFIG_FILE } = {}) {
    this.configFile = configFile;
    this.config = this.#loadConfig();
    this.tasks = [];
    this.logs = [];
    this.remoteAccounts = [];
    this.remoteEmails = new Map(); // normalizedEmail -> { id, status, label, planType }
    this.remoteInfo = null;
    this.running = false;
    this.paused = false;
    this.currentTaskId = null;
    this.currentAbort = null;
    this.manualPrompt = null; // { taskId, email, reason, since }
    this.sseClients = new Set();
  }

  #loadConfig() {
    try {
      if (fs.existsSync(this.configFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
        return { ...DEFAULT_CONFIG, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
      }
    } catch {}
    return { ...DEFAULT_CONFIG };
  }

  #saveConfig() {
    try {
      fs.writeFileSync(this.configFile, `${JSON.stringify(this.config, null, 2)}\n`, { mode: 0o600 });
    } catch {}
  }

  #gateway() {
    return new GatewayApiClient({
      baseUrl: this.config.baseUrl,
      adminToken: this.config.adminToken,
    });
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
    return {
      config: {
        ...this.config,
        hasAdminToken: Boolean(this.config.adminToken),
        adminTokenMasked: this.config.adminToken
          ? `${this.config.adminToken.slice(0, 6)}…${this.config.adminToken.slice(-4)}`
          : '',
      },
      detectedBrowsers: detectBrowserCandidates(),
      remoteInfo: this.remoteInfo,
      running: this.running,
      paused: this.paused,
      currentTaskId: this.currentTaskId,
      manualPrompt: this.manualPrompt,
      summary: this.#summary(),
      tasks: this.tasks.map((t) => this.#publicTask(t, now)),
      logs: this.logs.slice(-120),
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

  #publicTask(task, nowMs = Date.now()) {
    let totpPreview = null;
    if (task.totp) {
      try {
        const g = generateTotp(task.totp, { nowMs });
        totpPreview = { code: g.code, remainingSeconds: g.remainingSeconds, period: g.period };
      } catch {}
    }
    const remoteMatch = this.remoteEmails.get(task.normalizedEmail) || null;
    return {
      id: task.id,
      email: task.email,
      label: task.label,
      hasPassword: Boolean(task.password),
      hasTotp: Boolean(task.totp),
      totpPreview,
      proxyMasked: task.proxyMasked,
      hasProxy: Boolean(task.proxy),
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
      updatedAt: task.updatedAt,
    };
  }

  updateConfig(patch = {}) {
    const next = { ...this.config };
    if ('baseUrl' in patch) next.baseUrl = normalizeBaseUrl(patch.baseUrl);
    if ('adminToken' in patch) {
      const tok = String(patch.adminToken || '').trim();
      // 允许前端在未修改口令时传空字符串保留原值；传 null 显式清空
      if (patch.adminToken === null) next.adminToken = '';
      else if (tok) next.adminToken = tok;
    }
    if ('onDuplicate' in patch && ['update', 'skip', 'create'].includes(patch.onDuplicate)) {
      next.onDuplicate = patch.onDuplicate;
    }
    if ('proxyProtocol' in patch && ['socks5', 'socks5h', 'http', 'https', 'socks4'].includes(patch.proxyProtocol)) {
      next.proxyProtocol = patch.proxyProtocol;
    }
    if ('probeProxyBeforeLogin' in patch) next.probeProxyBeforeLogin = Boolean(patch.probeProxyBeforeLogin);
    if ('saveLocalBackup' in patch) next.saveLocalBackup = Boolean(patch.saveLocalBackup);
    if ('backupDir' in patch) next.backupDir = String(patch.backupDir || '').trim() || DEFAULT_BACKUP_DIR;
    if ('browserPath' in patch) next.browserPath = String(patch.browserPath || '').trim();
    if ('loginTimeoutSec' in patch) {
      const sec = Number(patch.loginTimeoutSec);
      if (Number.isFinite(sec) && sec >= 30 && sec <= 1800) next.loginTimeoutSec = Math.round(sec);
    }
    this.config = next;
    this.#saveConfig();
    this.#emitState();
    return this.snapshot().config;
  }

  async syncRemoteGateway() {
    const state = await this.#gateway().getState();
    const accounts = Array.isArray(state?.accounts) ? state.accounts : [];
    this.remoteAccounts = accounts;
    this.remoteEmails.clear();
    for (const acc of accounts) {
      if (typeof acc?.email === 'string' && acc.email.trim()) {
        const key = acc.email.trim().toLowerCase();
        if (!this.remoteEmails.has(key) || acc.status === 'ready') {
          this.remoteEmails.set(key, {
            id: acc.id,
            status: acc.status,
            label: acc.label,
            planType: acc.planType || null,
          });
        }
      }
    }
    this.remoteInfo = {
      connected: true,
      appVersion: state?.app?.version || null,
      codexVersion: state?.codex?.version || null,
      totalAccounts: accounts.length,
      readyAccounts: accounts.filter((a) => a.status === 'ready').length,
      syncedAt: new Date().toISOString(),
    };
    this.log('info', `已连接远端 gptProvider（v${this.remoteInfo.appVersion || '?'}），当前共 ${accounts.length} 个账号（就绪 ${this.remoteInfo.readyAccounts} 个）`);
    this.#emitState();
    return this.remoteInfo;
  }

  addTasksFromText(rawText) {
    const parsed = parseAccountsInput(rawText, { defaultProxyProtocol: this.config.proxyProtocol });
    let added = 0;
    let updatedInQueue = 0;
    for (const item of parsed.items) {
      const existing = this.tasks.find((t) => t.normalizedEmail === item.normalizedEmail);
      if (existing && existing.id !== this.currentTaskId) {
        existing.password = item.password;
        existing.totp = item.totp;
        existing.proxy = item.proxy;
        existing.proxyMasked = item.proxyMasked;
        existing.label = item.label;
        if (existing.status === 'failed' || existing.status === 'cancelled') {
          existing.status = 'pending';
          existing.error = null;
          existing.stepMessage = '等待执行';
        }
        existing.updatedAt = new Date().toISOString();
        updatedInQueue += 1;
      } else if (!existing) {
        this.tasks.push({
          id: crypto.randomUUID().slice(0, 8),
          ...item,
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
          updatedAt: new Date().toISOString(),
        });
        added += 1;
      }
    }
    this.log('info', `解析导入：新增队列 ${added} 条${updatedInQueue ? `，覆盖队列同邮箱 ${updatedInQueue} 条` : ''}${parsed.duplicatesInBatch ? `，批内去重 ${parsed.duplicatesInBatch} 条` : ''}${parsed.errors.length ? `，格式错误 ${parsed.errors.length} 条` : ''}`);
    this.#emitState();
    return {
      added,
      updatedInQueue,
      duplicatesInBatch: parsed.duplicatesInBatch,
      errors: parsed.errors,
    };
  }

  removeTask(id) {
    if (this.currentTaskId === id) {
      throw new Error('该任务正在运行中，请先跳过或中止后再删除');
    }
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this.#emitState();
  }

  clearCompleted() {
    this.tasks = this.tasks.filter((t) => !['success', 'skipped'].includes(t.status));
    this.#emitState();
  }

  retryFailed() {
    let count = 0;
    for (const t of this.tasks) {
      if (t.status === 'failed' || t.status === 'cancelled') {
        t.status = 'pending';
        t.error = null;
        t.stepMessage = '等待重试';
        t.updatedAt = new Date().toISOString();
        count += 1;
      }
    }
    if (count > 0) this.log('info', `已重置 ${count} 条失败/取消任务为待执行`);
    this.#emitState();
    return { reset: count };
  }

  startQueue() {
    if (!this.config.baseUrl || !this.config.adminToken) {
      throw new Error('请先配置远端 gptProvider 地址与管理口令并保存');
    }
    this.paused = false;
    if (!this.running) {
      this.#runLoop().catch((err) => {
        this.log('error', `流水线调度异常：${err?.message || err}`);
      });
    } else {
      this.#emitState();
    }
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

  async runSingleTask(id) {
    if (this.running) throw new Error('已有任务正在执行，请等待完成或先暂停队列');
    if (!this.config.baseUrl || !this.config.adminToken) {
      throw new Error('请先配置远端 gptProvider 地址与管理口令并保存');
    }
    const task = this.tasks.find((t) => t.id === id);
    if (!task) throw new Error('任务不存在');
    task.status = 'pending';
    task.error = null;
    this.paused = true; // 单条运行完后不自动续跑整队
    this.running = true;
    this.#emitState();
    try {
      await this.#syncRemoteQuietly();
      await this.#executeTask(task);
    } finally {
      this.running = false;
      this.paused = false;
      this.currentTaskId = null;
      this.currentAbort = null;
      this.manualPrompt = null;
      this.#emitState();
    }
  }

  async importBundlesToRemote(items) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('没有可导入的账号 JSON 数据');
    }
    const res = await this.#gateway().importBatch(items, {
      onDuplicate: this.config.onDuplicate || 'update',
      proxyProtocol: this.config.proxyProtocol || 'socks5',
    });
    const s = res?.summary || {};
    this.log('info', `批量导入授权文件完成：新增 ${s.created || 0}，更新 ${s.updated || 0}，跳过 ${s.skipped || 0}，失败 ${s.failed || 0}`);
    await this.#syncRemoteQuietly();
    return res;
  }

  async #syncRemoteQuietly() {
    try {
      await this.syncRemoteGateway();
    } catch (err) {
      this.log('warn', `刷新远端账号列表失败（继续执行）：${err?.message || err}`);
    }
  }

  async #runLoop() {
    this.running = true;
    this.#emitState();
    try {
      await this.#syncRemoteQuietly();
      while (!this.paused) {
        const next = this.tasks.find((t) => t.status === 'pending');
        if (!next) break;
        await this.#executeTask(next);
      }
      this.log('info', this.paused ? '流水线已暂停' : '流水线队列执行完毕');
    } finally {
      this.running = false;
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
    this.#emitState();
  }

  async #executeTask(task) {
    this.currentTaskId = task.id;
    const ctrl = new AbortController();
    this.currentAbort = ctrl;
    const gateway = this.#gateway();

    let remoteAccountId = null;
    let isNewRemoteAccount = false;
    let loginCompleted = false;
    let callbackServer = null;
    let proxyBridge = null;
    let browser = null;
    let timeoutTimer = null;

    const timeoutMs = (Number(this.config.loginTimeoutSec) || 240) * 1000;
    timeoutTimer = setTimeout(() => {
      ctrl.abort(new Error(`单账号登录超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);
    timeoutTimer.unref?.();

    try {
      // 1. 代理测活（可选，支持自动识别端口实际是 SOCKS5 还是 HTTP 代理并无缝切换）
      if (task.proxy && this.config.probeProxyBeforeLogin) {
        this.#setTaskState(task, 'checking_proxy', '正在测试代理连通性…', { error: null });
        this.log('info', `[${task.email}] 测试本地代理 ${task.proxyMasked}`);
        const probe = await probeProxy(task.proxy, { timeoutMs: 15_000, autoDetectProtocol: true });
        if (!probe.ok) {
          throw new Error(`本地代理不可用：${probe.error}`);
        }
        if (probe.resolvedProxyUrl && probe.resolvedProxyUrl !== task.proxy) {
          const fromProto = (probe.autoSwitchedFrom || task.proxy.split('://')[0]).toUpperCase();
          const toProto = (probe.detectedProtocol || probe.resolvedProxyUrl.split('://')[0]).toUpperCase();
          task.proxy = probe.resolvedProxyUrl;
          task.proxyMasked = maskProxyUrl(probe.resolvedProxyUrl);
          this.log('warn', `[${task.email}] 检测到该代理端口实际为 ${toProto} 代理（原按 ${fromProto} 解析），已自动切换为 ${task.proxyMasked}`);
        }
        task.exitIp = probe.ip;
        task.exitLoc = probe.loc;
        this.log('info', `[${task.email}] 代理连通：出口 IP ${probe.ip || '未知'}${probe.loc ? ` (${probe.loc})` : ''}，延迟 ${probe.latencyMs}ms`);
      }

      if (ctrl.signal.aborted) throw ctrl.signal.reason;

      // 2. 向远端 gptProvider 发起 OAuth 流水线启动（自动按邮箱预去重）
      this.#setTaskState(task, 'starting_oauth', '正在向远端 gptProvider 申请 OAuth 登录链接…');
      const started = await gateway.startPipelineLogin({
        email: task.email,
        label: task.label,
        proxy: task.proxy,
        proxyProtocol: this.config.proxyProtocol,
        onDuplicate: this.config.onDuplicate,
      });

      if (started.action === 'skipped') {
        loginCompleted = true;
        this.#setTaskState(task, 'skipped', '远端已存在同邮箱账号，按去重策略跳过', {
          action: 'skipped',
          deduplicated: true,
          remoteAccountId: started.account?.id || null,
          planType: started.account?.planType || null,
        });
        this.log('info', `[${task.email}] 远端已存在同邮箱账号（ID: ${started.account?.id}），已跳过`);
        return;
      }

      remoteAccountId = started.account?.id;
      isNewRemoteAccount = Boolean(started.isNew);
      const authUrl = started.login?.authUrl;
      if (!remoteAccountId || !authUrl) {
        throw new Error('远端 gptProvider 未返回有效的 OAuth 登录链接');
      }
      this.log('info', `[${task.email}] 远端已启动 OAuth（${isNewRemoteAccount ? '新建账号' : '更新已有账号'} ${remoteAccountId}${started.legacyFallback ? '，兼容模式' : ''}）`);

      if (ctrl.signal.aborted) throw ctrl.signal.reason;

      // 3. 启动本机回调捕获服务（监听 authUrl 中的 127.0.0.1:<port>）
      const expected = parseExpectedOAuthCallback(authUrl);
      callbackServer = await startLocalCallbackServer({
        port: expected.port,
        pathname: expected.pathname,
        expectedState: expected.state,
      });
      this.log('info', `[${task.email}] 本机已监听回调 127.0.0.1:${expected.port}${expected.pathname}`);

      // 4. 启动本机 SOCKS5 -> HTTP CONNECT 代理桥供本地浏览器使用
      if (task.proxy) {
        proxyBridge = await startLocalProxyBridge(task.proxy);
        this.log('info', `[${task.email}] 本地代理桥已就绪 ${proxyBridge.url} → ${task.proxyMasked}`);
      }

      // 5. 启动独立隔离的可见本地浏览器打开 ChatGPT OAuth 授权页
      this.#setTaskState(task, 'logging_in', '正在打开本地浏览器并自动执行登录…');
      browser = await launchIsolatedBrowser({
        executablePath: this.config.browserPath,
        proxyBridgeUrl: proxyBridge?.url || null,
        startUrl: authUrl,
        signal: ctrl.signal,
      });
      this.log('info', `[${task.email}] 本地可见浏览器已启动，开始自动登录流程`);

      // 6. 并发运行：自动填表辅助 + 等待本地回调捕获 + 监听浏览器意外关闭
      const assistCtrl = new AbortController();
      const onParentAbort = () => assistCtrl.abort(ctrl.signal.reason);
      ctrl.signal.addEventListener('abort', onParentAbort, { once: true });

      const assistPromise = assistOAuthLogin({
        cdp: browser.cdp,
        account: task,
        signal: assistCtrl.signal,
        onLog: (msg) => {
          this.log('info', `[${task.email}] ${msg}`);
          if (task.status === 'logging_in') {
            this.#setTaskState(task, 'logging_in', msg);
          }
        },
        onManualRequired: (reason) => {
          this.manualPrompt = {
            taskId: task.id,
            email: task.email,
            reason,
            since: new Date().toISOString(),
          };
          this.#setTaskState(task, 'manual_required', reason);
          this.log('warn', `[${task.email}] 需要人工协助：${reason}`);
        },
        onManualCleared: () => {
          if (this.manualPrompt?.taskId === task.id) this.manualPrompt = null;
          this.#setTaskState(task, 'logging_in', '人工验证已完成，继续自动登录…');
          this.log('info', `[${task.email}] 已恢复自动流程`);
        },
      }).catch(() => {});

      const browserClosedPromise = browser.waitForExit().then(() => {
        if (!assistCtrl.signal.aborted) {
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

      if (!callbackResult || !callbackResult.callbackUrl) {
        throw new Error('未捕获到 OAuth 回调地址');
      }
      if (callbackResult.hasError) {
        throw new Error(`OpenAI OAuth 返回错误：${callbackResult.errorDescription || callbackResult.error}`);
      }

      // 7. 将本机捕获的回调提交到远端 gptProvider（按实际登录邮箱二次去重合并）
      this.#setTaskState(task, 'submitting_callback', '已捕获回调，正在提交远端 gptProvider 并按邮箱去重入库…');
      this.log('info', `[${task.email}] 已捕获回调 URL，提交至远端 gptProvider 验证`);
      const done = await gateway.submitLoginCallback(remoteAccountId, {
        callbackUrl: callbackResult.callbackUrl,
        dedupeByEmail: true,
        onDuplicate: this.config.onDuplicate,
        isNew: isNewRemoteAccount,
      });

      loginCompleted = true;
      const finalAccount = done.account || {};
      const finalEmail = finalAccount.email || task.email;
      const finalAction = done.action || (isNewRemoteAccount ? 'created' : 'updated');

      // 更新远端邮箱缓存，供后续任务实时去重参考
      if (finalEmail) {
        this.remoteEmails.set(finalEmail.toLowerCase(), {
          id: finalAccount.id || remoteAccountId,
          status: finalAccount.status || 'ready',
          label: finalAccount.label || task.label,
          planType: finalAccount.planType || null,
        });
      }

      // 8. 可选：同步导出一份 gptprovider 授权 JSON 到本地备份目录
      let backupPath = null;
      if (this.config.saveLocalBackup && finalAccount.id) {
        try {
          const exported = await gateway.exportAccount(finalAccount.id);
          const dir = path.resolve(this.config.backupDir || DEFAULT_BACKUP_DIR);
          fs.mkdirSync(dir, { recursive: true });
          const file = path.join(dir, `codex-account-${safeFilename(finalEmail)}.json`);
          fs.writeFileSync(file, `${JSON.stringify(exported, null, 2)}\n`, { mode: 0o600 });
          backupPath = file;
          this.log('info', `[${task.email}] 已保存本地授权文件备份：${file}`);
        } catch (exportErr) {
          this.log('warn', `[${task.email}] 导入成功，但保存本地备份失败：${exportErr?.message || exportErr}`);
        }
      }

      const actionText = finalAction === 'updated'
        ? '已按邮箱去重并更新凭据'
        : finalAction === 'skipped'
          ? '按邮箱去重跳过'
          : '已新增导入远端账号列表';

      this.#setTaskState(task, finalAction === 'skipped' ? 'skipped' : 'success', actionText, {
        action: finalAction,
        deduplicated: Boolean(done.deduplicated || !isNewRemoteAccount),
        remoteAccountId: finalAccount.id || remoteAccountId,
        planType: finalAccount.planType || null,
        backupPath,
        error: null,
      });
      this.log('info', `[${finalEmail}] 完成：${actionText}（套餐：${finalAccount.planType || '未知'}）`);
    } catch (err) {
      const msg = err?.message || String(err);
      const isCancelled = /手动跳过|取消/.test(msg);
      this.#setTaskState(task, isCancelled ? 'cancelled' : 'failed', isCancelled ? '已跳过' : '失败', {
        error: msg,
      });
      this.log(isCancelled ? 'warn' : 'error', `[${task.email}] ${msg}`);
      if (remoteAccountId && !loginCompleted) {
        await gateway.abortPipelineLogin(remoteAccountId, { cleanupIfNew: isNewRemoteAccount }).catch(() => {});
      }
    } finally {
      clearTimeout(timeoutTimer);
      if (this.manualPrompt?.taskId === task.id) this.manualPrompt = null;
      if (browser) await browser.close().catch(() => {});
      if (proxyBridge) await proxyBridge.close().catch(() => {});
      if (callbackServer) await callbackServer.close().catch(() => {});
      this.currentAbort = null;
      this.#emitState();
    }
  }
}

export { normalizeProxyUrl };
