// 管理后台 API：/admin/api/*，需要 Authorization: Bearer <adminToken>。

import { MAX_QUOTA_PAUSE_PERCENT, MAX_WEIGHT, MIN_QUOTA_PAUSE_PERCENT, STRATEGIES } from '../codex/accountPicker.js';
import { MAX_PER_MINUTE_LIMIT, MAX_QUEUE_LIMIT } from '../codex/accountQueue.js';
import { BACKGROUND_REFRESH_MS, httpError } from '../codex/accounts.js';
import { sendJson } from '../http.js';
import { handleChatCompletions } from '../openai/chat.js';
import { IMAGE_MODEL_ID, IMAGE_MODEL_IDS, handleImageGenerations } from '../openai/images.js';
import { MAX_EXPORT_ROWS, withLog } from '../requestLog.js';
import { SERVICE_TIER_MODES } from '../codex/serviceTier.js';
import { USER_AGENT_MODES, codexCliUserAgent } from '../codex/clientCompatibility.js';
import { RESPONSES_TRANSPORTS } from '../codex/responsesProxy.js';
import { config } from '../config.js';
import { MAX_BACKUP_MODELS, normalizeBackupModels } from '../failover.js';
import { PricingCatalog } from '../pricingCatalog.js';
import { ROUTING_MODES } from '../poolRouter.js';
import { resolveTimeRange } from '../timeRange.js';

export async function handleAdmin(req, res, url, body, ctx) {
  const { accounts, upstreams, store, codex, images, requestLog, updater, alerts } = ctx;
  const parts = url.pathname.replace(/^\/admin\/api\/?/, '').split('/').filter(Boolean);
  const method = req.method;
  const ok = (payload = { ok: true }) => sendJson(res, 200, payload);
  const pricing = ctx.pricing || new PricingCatalog({ store });

  // GET /admin/api/state
  if (method === 'GET' && parts[0] === 'state') {
    const activeId = store.data.activeAccountId;
    const catalog = activeId ? accounts.modelCatalog(activeId) : null;
    const active = activeId ? store.getAccount(activeId) : null;
    const imageModels = active && accounts.supportsImageGeneration(active) ? IMAGE_MODEL_IDS : [];
    return ok({
      app: updater.info(),
      codex: codex.info(),
      activeAccountId: activeId,
      accounts: accounts.list(),
      upstreams: upstreams.list(),
      apiKeys: apiKeysWithUsage(store, requestLog),
      settings: store.data.settings,
      codexUserAgent: codexCliUserAgent(codex.version),
      pricing: pricing.info(),
      stats: {
        images: store.data.images.length,
        models:
          (catalog?.data.length ?? 0) +
          imageModels.length,
        modelsUpdatedAt: catalog?.updatedAt ?? null,
      },
      refreshIntervalMs: BACKGROUND_REFRESH_MS,
      imageModel: IMAGE_MODEL_ID,
      imageModels,
      logsEnabled: requestLog.enabled,
      alerts: alerts.info(),
    });
  }

  // Refresh reference prices independently from administrator overrides.
  if (parts[0] === 'pricing') {
    if (method === 'GET' && !parts[1]) return ok(pricing.info());
    if (method === 'PUT' && !parts[1]) return ok(pricing.update(body));
    if (method === 'POST' && parts[1] === 'sync' && !parts[2]) return ok(await pricing.sync());
  }

  // PUT /admin/api/alerts       {enabled, feishu: {webhook, secret} | null, rules: {errorRate: {...}, ...}, repeatMinutes, notifyRecovery}
  // POST /admin/api/alerts/test 给飞书机器人发一条测试消息
  if (parts[0] === 'alerts') {
    if (method === 'PUT' && !parts[1]) {
      alerts.update(body);
      return ok({ alerts: alerts.info() });
    }
    if (method === 'POST' && parts[1] === 'test') return ok({ test: await alerts.test(), alerts: alerts.info() });
  }

  // GET /admin/api/stats?window=24h  整体和各账号的成功/失败数与 20 段健康度
  if (method === 'GET' && parts[0] === 'stats') {
    return ok(requestLog.stats(timeFilter(url.searchParams)));
  }

  // GET /admin/api/logs?window=&limit=&offset=&account=&status=&endpoint=&source=
  // GET /admin/api/logs/export?…  同样的筛选，最多导出 MAX_EXPORT_ROWS 条，detail 解析成对象
  // DELETE /admin/api/logs  清空
  if (parts[0] === 'logs') {
    if (method === 'GET' && parts[1] === 'export') {
      const q = url.searchParams;
      const time = timeFilter(q);
      const { total, data } = requestLog.list({
        ...time,
        limit: MAX_EXPORT_ROWS,
        maxLimit: MAX_EXPORT_ROWS,
        account: q.get('account'),
        status: q.get('status'),
        endpoint: q.get('endpoint'),
        source: q.get('source'),
      });
      return ok({
        exportedAt: new Date().toISOString(),
        appVersion: config.appVersion,
        range: { window: time.window, since: time.from, until: time.to },
        total,
        data: data.map((row) => ({ ...row, detail: parseDetail(row.detail) })),
      });
    }
    if (method === 'GET') {
      const q = url.searchParams;
      return ok(
        requestLog.list({
          ...timeFilter(q),
          limit: q.get('limit'),
          offset: q.get('offset'),
          account: q.get('account'),
          status: q.get('status'),
          endpoint: q.get('endpoint'),
          source: q.get('source'),
        }),
      );
    }
    if (method === 'DELETE') {
      requestLog.clear();
      return ok();
    }
  }

  if (parts[0] === 'accounts') {
    const id = parts[1];
    const action = parts[2];
    const publicAccount = (accountId) => (typeof accounts.list === 'function'
      ? accounts.list().find((a) => a.id === accountId) || null
      : null);

    // POST /admin/api/accounts  {label, method, proxy?, proxyProtocol?}
    if (method === 'POST' && !id) {
      const account = accounts.createAccount(body.label?.trim(), {
        proxy: body.proxy,
        defaultProtocol: body.proxyProtocol || 'socks5',
      });
      try {
        const login = await accounts.startLogin(account.id, body.method);
        return ok({ account: publicAccount(account.id) || account, login });
      } catch (err) {
        store.upsertAccount({ id: account.id, status: 'failed', error: err.message });
        throw err;
      }
    }
    // POST /admin/api/accounts/proxy-test  {proxy, proxyProtocol?}  添加账号前测试代理连通性与出口 IP
    if (method === 'POST' && id === 'proxy-test' && !action) {
      return ok({ check: await accounts.testProxy(null, { proxy: body?.proxy, defaultProtocol: body?.proxyProtocol || 'socks5' }) });
    }
    // POST /admin/api/accounts/import  导入一个账号 JSON（支持可选 ?onDuplicate=update|skip|create 或 body.onDuplicate 按邮箱去重）
    if (method === 'POST' && id === 'import' && !action) {
      const hasEnhancedOpts = url.searchParams.has('onDuplicate')
        || url.searchParams.has('allowRawAuth')
        || (body && typeof body === 'object' && !Array.isArray(body) && ('onDuplicate' in body || 'allowRawAuth' in body || 'bundle' in body));
      if (hasEnhancedOpts && typeof accounts.importAccountWithResult === 'function') {
        const payload = body && typeof body === 'object' && !Array.isArray(body) && 'bundle' in body
          ? body.bundle
          : body;
        const onDuplicate = url.searchParams.get('onDuplicate') ?? body?.onDuplicate ?? 'update';
        const allowRawAuth = url.searchParams.has('allowRawAuth')
          ? url.searchParams.get('allowRawAuth') !== 'false'
          : (body?.allowRawAuth !== false);
        const defaultProxyProtocol = url.searchParams.get('proxyProtocol') ?? body?.proxyProtocol ?? 'socks5';
        const result = await accounts.importAccountWithResult(payload, { onDuplicate, allowRawAuth, defaultProxyProtocol });
        if (result.proxyChanged && result.account?.id) ctx.accountResponses?.resetAccountTransport?.(result.account.id);
        return ok({
          account: publicAccount(result.account.id) || result.account,
          action: result.action,
          deduplicated: result.deduplicated,
        });
      }
      const imported = await accounts.importAccount(body);
      return ok({ account: publicAccount(imported.id) || imported });
    }
    // POST /admin/api/accounts/import-batch  批量导入多个账号 JSON（支持原生 auth.json，默认按邮箱去重更新）
    if (method === 'POST' && id === 'import-batch' && !action) {
      const items = Array.isArray(body) ? body : body?.items;
      const onDuplicate = url.searchParams.get('onDuplicate') ?? body?.onDuplicate ?? 'update';
      const defaultProxyProtocol = url.searchParams.get('proxyProtocol') ?? body?.proxyProtocol ?? 'socks5';
      const batch = await accounts.importAccountsBatch(items, { onDuplicate, defaultProxyProtocol });
      for (const accountId of batch.proxyChangedIds || []) {
        ctx.accountResponses?.resetAccountTransport?.(accountId);
      }
      return ok({ ok: true, summary: batch.summary, results: batch.results });
    }
    // POST /admin/api/accounts/pipeline/start  {email?, label?, proxy?, proxyProtocol?, onDuplicate?}  远端 OAuth 流水线启动
    if (method === 'POST' && id === 'pipeline' && action === 'start') {
      const started = await accounts.startPipelineLogin({
        email: body?.email,
        label: body?.label,
        proxy: body?.proxy,
        proxyProtocol: body?.proxyProtocol || 'socks5',
        onDuplicate: body?.onDuplicate ?? 'update',
      });
      if (started.proxyChanged && started.account?.id) ctx.accountResponses?.resetAccountTransport?.(started.account.id);
      return ok({
        ok: true,
        action: started.action,
        targetAction: started.targetAction,
        deduplicated: started.deduplicated,
        isNew: started.isNew,
        account: publicAccount(started.account?.id) || started.account,
        login: started.login,
      });
    }
    if (!id) throw httpError(404, '未知接口');

    if (method === 'POST' && action === 'login') return ok({ login: await accounts.startLogin(id, body.method) });
    if (method === 'POST' && action === 'login-callback') {
      const opts = body?.dedupeByEmail
        ? { dedupeByEmail: true, onDuplicate: body?.onDuplicate ?? 'update' }
        : undefined;
      const done = opts
        ? await accounts.completeBrowserLogin(id, body?.callbackUrl, opts)
        : await accounts.completeBrowserLogin(id, body?.callbackUrl);
      if (done.proxyChanged && done.account?.id) ctx.accountResponses?.resetAccountTransport?.(done.account.id);
      const targetId = done.account?.id || id;
      const { proxyChanged: _ignored, ...rest } = done;
      return ok({ ...rest, account: publicAccount(targetId) || done.account });
    }
    if (method === 'POST' && action === 'pipeline-abort') {
      return ok(await accounts.abortPipelineLogin(id, { cleanupIfNew: Boolean(body?.cleanupIfNew) }));
    }
    if (method === 'POST' && action === 'cancel-login') {
      await accounts.cancelLogin(id);
      return ok();
    }
    if (method === 'POST' && action === 'refresh') {
      const refreshed = await accounts.refreshStatus(id);
      return ok({ account: publicAccount(id) || refreshed });
    }
    if (method === 'POST' && action === 'proxy-test') {
      return ok({ check: await accounts.testProxy(id, { proxy: body?.proxy, defaultProtocol: body?.proxyProtocol || 'socks5' }) });
    }
    if (method === 'POST' && action === 'fast-check') {
      const entry = requestLog.begin({ endpoint: 'responses', source: 'playground', userAgent: req.headers['user-agent'] });
      return withLog(req, res, entry, () => ctx.accountResponses.checkFast(req, res, id, body?.model));
    }
    // POST /admin/api/accounts/:id/fast-benchmark {model, variant}  用一种方式发一次真实请求并计时，见 codex/fastBenchmark.js
    if (method === 'POST' && action === 'fast-benchmark') {
      const entry = requestLog.begin({ endpoint: 'responses', source: 'playground', userAgent: req.headers['user-agent'] });
      return withLog(req, res, entry, () => ctx.fastBenchmark.run(req, res, id, body));
    }
    // GET /admin/api/accounts/:id/export  导出一个可在其他网关导入的账号 JSON
    if (method === 'GET' && action === 'export') {
      const payload = accounts.exportAccount(id);
      const filename = `codex-account-${safeDownloadName(payload.account.email || payload.account.label || id)}.json`;
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="${filename}"`,
        'cache-control': 'no-store',
      });
      res.end(`${JSON.stringify(payload, null, 2)}\n`);
      return;
    }
    if (method === 'POST' && action === 'rate-limit-reset') {
      const reset = await accounts.consumeRateLimitReset(id, body);
      return ok({ ...reset, account: publicAccount(id) || reset.account });
    }
    if (method === 'POST' && action === 'activate') {
      accounts.setActive(id);
      return ok();
    }
    // PATCH /admin/api/accounts/:id {label?, weight?, enabled?, proxy?, proxyProtocol?}  只改传了的字段
    if (method === 'PATCH' && !action) {
      const before = store.getAccount(id);
      if (!before) throw httpError(404, '账号不存在');
      const patch = { id };
      let hasMetaPatch = false;
      if ('label' in body) {
        patch.label = String(body.label || '').trim() || '未命名';
        hasMetaPatch = true;
      }
      if ('enabled' in body) {
        patch.enabled = Boolean(body.enabled);
        hasMetaPatch = true;
      }
      if ('weight' in body) {
        const weight = Number(body.weight);
        if (!Number.isInteger(weight) || weight < 0 || weight > MAX_WEIGHT) {
          throw httpError(400, `权重必须是 0–${MAX_WEIGHT} 的整数`, 'invalid_parameter');
        }
        patch.weight = weight;
        hasMetaPatch = true;
      }
      let proxyChanged = false;
      if ('proxy' in body) {
        const updated = accounts.updateProxy(id, body.proxy, { defaultProtocol: body.proxyProtocol || 'socks5' });
        proxyChanged = updated.changed;
      }
      const account = hasMetaPatch ? store.upsertAccount(patch) : store.getAccount(id);
      if (proxyChanged) ctx.accountResponses?.resetAccountTransport?.(id);
      // 停用期间不刷新状态和额度，重新启用时刷新一次
      if (before.enabled === false && account.enabled !== false && account.status === 'ready') accounts.refreshStatus(id).catch(() => {});
      return ok({ account: publicAccount(id) || account });
    }
    if (method === 'DELETE' && !action) {
      await accounts.remove(id);
      return ok();
    }
  }

  // POST /admin/api/upstreams            {label, apiKey, baseUrl, organization, project, priority}，添加后立即测试
  // PATCH /admin/api/upstreams/:id        同上，apiKey 留空表示不改；也可以只传 {enabled}
  // POST /admin/api/upstreams/:id/test    用 GET /models 检查 Key 是否可用
  // DELETE /admin/api/upstreams/:id
  if (parts[0] === 'upstreams') {
    const id = parts[1];
    if (method === 'POST' && !id) {
      const upstream = upstreams.create(body);
      return ok({ upstream: upstream.id, test: await upstreams.test(upstream.id) });
    }
    if (!id) throw httpError(404, '未知接口');
    if (method === 'POST' && parts[2] === 'test') return ok({ test: await upstreams.test(id) });
    if (method === 'PATCH' && !parts[2]) {
      const before = upstreams.get(id);
      const connection = before && `${before.apiKey}|${before.baseUrl}|${before.organization}|${before.project}`;
      const after = upstreams.update(id, body);
      const changed = connection !== `${after.apiKey}|${after.baseUrl}|${after.organization}|${after.project}`;
      return ok({ test: changed ? await upstreams.test(id) : null });
    }
    if (method === 'DELETE' && !parts[2]) {
      upstreams.remove(id);
      return ok();
    }
  }

  // POST /admin/api/keys        {name, channel, monthlyTokenLimit, trustedSubagents, boundAccountId?}
  // PATCH /admin/api/keys/:id   同上，字段可选（boundAccountId 传 null / '' / 'auto' 恢复自动绑定）
  if (parts[0] === 'keys') {
    if (method === 'POST' && !parts[1]) {
      const targetAccountId = validateBoundAccountId(store, body.boundAccountId);
      const { record, key } = store.createApiKey({
        name: body.name?.trim(),
        channel: body.channel || undefined,
        monthlyTokenLimit: body.monthlyTokenLimit,
        trustedSubagents: body.trustedSubagents,
      });
      if (targetAccountId !== undefined && record.channel !== 'openai') {
        if (targetAccountId) accounts.keyBindings?.setBinding?.(record.id, targetAccountId, { pinned: true });
        else accounts.keyBindings?.clearBinding?.(record.id);
      }
      const { hash, ...rest } = record;
      return ok({ key, record: rest });
    }
    if (method === 'PATCH' && parts[1]) {
      const targetAccountId = validateBoundAccountId(store, body.boundAccountId);
      const updated = store.updateApiKey(parts[1], body);
      if (!updated) throw httpError(404, 'API Key 不存在');
      if (updated.channel === 'openai') {
        accounts.keyBindings?.clearBinding?.(parts[1]);
      } else if (targetAccountId !== undefined) {
        if (targetAccountId) accounts.keyBindings?.setBinding?.(parts[1], targetAccountId, { pinned: true });
        else accounts.keyBindings?.clearBinding?.(parts[1]);
      }
      return ok();
    }
    if (method === 'DELETE' && parts[1]) {
      accounts.keyBindings?.clearBinding?.(parts[1]);
      store.deleteApiKey(parts[1]);
      return ok();
    }
  }

  // PUT /admin/api/settings {defaultModel, webSearch, chatImageGeneration, accountRetry, upstreamFallback, modelFallback, fallbackModels,
  //                          accountStrategy, autoDisableOnQuota, accountMaxConcurrent, accountMaxRequestsPerMinute, serviceTierMode, userAgentMode}
  if (parts[0] === 'settings' && method === 'PUT') {
    const settings = { ...store.data.settings };
    const before = settings.webSearch;
    const beforeServiceTier = settings.serviceTierMode;
    if ('routingMode' in body) {
      if (!ROUTING_MODES.includes(body.routingMode)) throw httpError(400, 'routingMode 取值无效', 'invalid_parameter');
      settings.routingMode = body.routingMode;
    }
    if ('upstreamStrategy' in body) {
      if (!['priority', 'round_robin', 'weighted'].includes(body.upstreamStrategy)) throw httpError(400, 'upstreamStrategy 取值无效', 'invalid_parameter');
      settings.upstreamStrategy = body.upstreamStrategy;
    }
    if ('quotaTimeZone' in body) {
      if (typeof body.quotaTimeZone !== 'string' || !body.quotaTimeZone || body.quotaTimeZone.length > 100) throw httpError(400, '请填写有效的日额度重置时区', 'invalid_parameter');
      try { settings.quotaTimeZone = new Intl.DateTimeFormat('en', { timeZone: body.quotaTimeZone }).resolvedOptions().timeZone; }
      catch { throw httpError(400, '日额度重置时区无效', 'invalid_parameter'); }
    }
    if ('defaultModel' in body) settings.defaultModel = body.defaultModel || null;
    if ('webSearch' in body) {
      if (!['disabled', 'cached', 'live'].includes(body.webSearch)) throw httpError(400, 'webSearch 取值无效');
      settings.webSearch = body.webSearch;
    }
    if ('chatImageGeneration' in body) settings.chatImageGeneration = Boolean(body.chatImageGeneration);
    if ('accountRetry' in body) settings.accountRetry = Boolean(body.accountRetry);
    if ('upstreamFallback' in body) settings.upstreamFallback = Boolean(body.upstreamFallback);
    if ('modelFallback' in body) settings.modelFallback = Boolean(body.modelFallback);
    if ('fallbackModels' in body) {
      if (!Array.isArray(body.fallbackModels) || body.fallbackModels.some((m) => typeof m !== 'string')) {
        throw httpError(400, 'fallbackModels 必须是模型 ID 列表');
      }
      const ids = body.fallbackModels.map((m) => m.trim()).filter(Boolean);
      if (ids.some((m) => m.length > 100 || !/^[\w.:/-]+$/.test(m))) throw httpError(400, '备用模型 ID 只能包含字母、数字和 . _ : / -');
      if (new Set(ids.map((m) => m.toLowerCase())).size > MAX_BACKUP_MODELS) throw httpError(400, `备用模型最多 ${MAX_BACKUP_MODELS} 个`);
      settings.fallbackModels = normalizeBackupModels(ids);
    }
    if ('autoDisableOnQuota' in body) settings.autoDisableOnQuota = Boolean(body.autoDisableOnQuota);
    if ('quotaDisablePercent' in body) {
      const n = Number(body.quotaDisablePercent);
      if (!Number.isInteger(n) || n < MIN_QUOTA_PAUSE_PERCENT || n > MAX_QUOTA_PAUSE_PERCENT) {
        throw httpError(400, `额度自动停用阈值必须是 ${MIN_QUOTA_PAUSE_PERCENT}–${MAX_QUOTA_PAUSE_PERCENT} 的整数`, 'invalid_parameter');
      }
      settings.quotaDisablePercent = n;
    }
    if ('accountMaxConcurrent' in body) {
      const n = body.accountMaxConcurrent;
      if (!Number.isInteger(n) || n < 0 || n > MAX_QUEUE_LIMIT) {
        throw httpError(400, `并发上限必须是 0–${MAX_QUEUE_LIMIT} 的整数，0 表示不限`, 'invalid_parameter');
      }
      settings.accountMaxConcurrent = n;
    }
    if ('accountMaxRequestsPerMinute' in body) {
      const n = body.accountMaxRequestsPerMinute;
      if (!Number.isInteger(n) || n < 0 || n > MAX_PER_MINUTE_LIMIT) {
        throw httpError(400, `每分钟请求上限必须是 0–${MAX_PER_MINUTE_LIMIT} 的整数，0 表示不限`, 'invalid_parameter');
      }
      settings.accountMaxRequestsPerMinute = n;
    }
    if ('accountStrategy' in body) {
      if (!STRATEGIES.includes(body.accountStrategy)) throw httpError(400, 'accountStrategy 取值无效');
      settings.accountStrategy = body.accountStrategy;
    }
    if ('serviceTierMode' in body) {
      if (!SERVICE_TIER_MODES.includes(body.serviceTierMode)) throw httpError(400, 'serviceTierMode 取值无效');
      settings.serviceTierMode = body.serviceTierMode;
    }
    if ('userAgentMode' in body) {
      if (!USER_AGENT_MODES.includes(body.userAgentMode)) throw httpError(400, 'userAgentMode 取值无效');
      settings.userAgentMode = body.userAgentMode;
    }
    if ('responsesTransport' in body) {
      if (!RESPONSES_TRANSPORTS.includes(body.responsesTransport)) throw httpError(400, 'responsesTransport 取值无效');
      settings.responsesTransport = body.responsesTransport;
    }
    const previous = store.data.settings;
    store.data.settings = settings;
    try { store.save(); } catch (err) { store.data.settings = previous; throw err; }
    if (settings.responsesTransport === 'http') ctx.accountResponses?.closeSessions?.();
    // web_search 和 service_tier 写在每个账号的 config.toml 里，变更后重启 app-server 生效。
    if (settings.webSearch !== before || settings.serviceTierMode !== beforeServiceTier) accounts.restartAll();
    return ok({ settings });
  }

  // GET /admin/api/models          当前账号的模型目录（自动刷新的缓存）
  // POST /admin/api/models/refresh 立即从 app-server 重新读取
  if (parts[0] === 'models') {
    const account = accounts.activeAccount();
    if (method === 'POST' && parts[1] === 'refresh') {
      return ok({
        ...(await accounts.refreshModels(account.id)),
        imageModels: accounts.supportsImageGeneration(account) ? IMAGE_MODEL_IDS : [],
      });
    }
    if (method === 'GET') {
      await accounts.listModels(account.id);
      return ok({
        ...accounts.modelCatalog(account.id),
        imageModels: accounts.supportsImageGeneration(account) ? IMAGE_MODEL_IDS : [],
      });
    }
  }

  if (parts[0] === 'images') {
    if (method === 'GET' && !parts[1]) {
      const limit = Math.min(Number(url.searchParams.get('limit')) || 60, 500);
      const offset = Number(url.searchParams.get('offset')) || 0;
      const items = store.data.images.slice(offset, offset + limit).map((r) => ({ ...r, url: `/images/${r.file}` }));
      return ok({ total: store.data.images.length, data: items });
    }
    if (method === 'DELETE' && parts[1]) {
      if (!images.remove(parts[1])) throw httpError(404, '图片不存在');
      return ok();
    }
    if (method === 'DELETE') return ok({ ok: true, removed: images.removeAll() });
  }

  // POST /admin/api/app/check   检查 GitHub 上的最新版本
  // POST /admin/api/app/update  下载新版本并重启（由启动器重启到新版本）
  if (parts[0] === 'app' && method === 'POST') {
    if (parts[1] === 'check') return ok({ app: await updater.check() });
    if (parts[1] === 'update') {
      const { version } = await updater.update();
      ok({ ok: true, version, restarting: true });
      ctx.restart();
      return;
    }
  }

  // POST /admin/api/codex/check    重新检查 npm 上的最新版本
  // POST /admin/api/codex/upgrade  升级项目内置的 @openai/codex，期间暂停所有 app-server
  if (parts[0] === 'codex' && method === 'POST') {
    if (parts[1] === 'check') return ok({ codex: await codex.checkLatest() });
    if (parts[1] === 'upgrade') return ok({ codex: await codex.upgrade(accounts) });
  }

  // 调试台：复用对外接口的同一套处理逻辑，用管理口令鉴权，同样记调用日志。
  if (parts[0] === 'playground' && method === 'POST') {
    const playground = {
      chat: ['chat.completions', () => handleChatCompletions(req, res, body, ctx, 'playground')],
      images: ['images.generations', () => handleImageGenerations(req, res, body, ctx, 'playground')],
    }[parts[1]];
    if (playground) {
      const entry = requestLog.begin({ endpoint: playground[0], source: 'playground', userAgent: req.headers['user-agent'] });
      return withLog(req, res, entry, playground[1]);
    }
  }

  throw httpError(404, '未知接口');
}

function timeFilter(params) {
  const { window, since, until } = resolveTimeRange({
    window: params.get('window'),
    ...(params.has('from') ? { from: params.get('from') } : {}),
    ...(params.has('to') ? { to: params.get('to') } : {}),
  });
  // Resolve once so list/count/export/stats use the same absolute bounds.
  return { window, from: since, to: until };
}

function parseDetail(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function safeDownloadName(value) {
  const name = String(value).replace(/[^a-z0-9._-]+/gi, '_').replace(/^\.+|\.+$/g, '').slice(0, 80);
  return name || 'account';
}

function validateBoundAccountId(store, boundAccountId) {
  if (boundAccountId === undefined) return undefined;
  if (boundAccountId === null || boundAccountId === '' || boundAccountId === 'auto') return null;
  if (typeof boundAccountId !== 'string' || !store.getAccount(boundAccountId)) {
    throw httpError(400, '要绑定的 Codex 账号不存在', 'invalid_parameter');
  }
  return boundAccountId;
}

// 本自然月的请求数和 token 数，和额度检查用的是同一个口径；boundAccountId 是「按 Key 分配」或手动固定下绑定的账号
function apiKeysWithUsage(store, requestLog) {
  const now = new Date();
  const usage = requestLog.keyUsage(new Date(now.getFullYear(), now.getMonth(), 1).getTime());
  const bindings = store.data.keyAccountBindings || {};
  return store.data.apiKeys.map(({ hash, ...rest }) => ({
    ...rest,
    monthUsage: usage[rest.id] || { requests: 0, tokens: 0 },
    boundAccountId: bindings[rest.id]?.accountId ?? null,
    boundPinned: Boolean(bindings[rest.id]?.pinned),
  }));
}
