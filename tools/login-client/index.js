#!/usr/bin/env node
// gptProvider 远端 OAuth 流水线自动登录客户端（独立零依赖，可单独复制到任意装有 Node.js >= 22.13 与 Chrome/Edge 的电脑运行）。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { LoginPipelineManager } from './pipeline.js';
import { validateTotpSecret } from './totp.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = path.join(DIR, 'ui.html');
const MAX_BODY_BYTES = 20 * 1024 * 1024;

function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader) return false;
  const host = hostHeader.startsWith('[')
    ? hostHeader.slice(1, hostHeader.indexOf(']'))
    : hostHeader.split(':')[0];
  const lower = host.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1';
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error('请求体超过大小限制');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('请求体不是有效的 JSON');
    err.status = 400;
    throw err;
  }
}

export function createClientServer({ pipeline = new LoginPipelineManager() } = {}) {
  const server = http.createServer((req, res) => {
    handleRequest(req, res, pipeline).catch((err) => {
      const status = Number.isInteger(err?.status) ? err.status : 400;
      if (!res.headersSent) {
        sendJson(res, status, { ok: false, error: err?.message || String(err) });
      }
    });
  });
  server.on('close', () => pipeline.dispose());
  return { server, pipeline };
}

async function handleRequest(req, res, pipeline) {
  if (!isLoopbackHostHeader(req.headers.host)) {
    return sendJson(res, 403, { ok: false, error: '仅允许通过本机回环地址（127.0.0.1 / localhost）访问客户端控制台' });
  }

  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = url.pathname;
  const method = req.method || 'GET';

  if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    const html = fs.readFileSync(UI_HTML_PATH, 'utf8');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
    return;
  }

  if (method === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, pipeline.snapshot());
  }

  if (method === 'GET' && pathname === '/api/expired') {
    const serverId = url.searchParams.get('serverId') || null;
    const syncParam = url.searchParams.get('sync');
    if (syncParam === '1' || syncParam === 'true') {
      if (serverId) await pipeline.syncServer(serverId);
      else await pipeline.syncAllServers({ includeDisabled: true, source: 'manual' });
    }
    const items = pipeline.getExpiredAccounts({ serverId });
    return sendJson(res, 200, {
      ok: true,
      total: items.length,
      reloginable: items.filter((x) => x.canAutoRelogin).length,
      lastSyncAt: pipeline.lastSyncAt,
      nextSyncAt: pipeline.nextSyncAt,
      items,
    });
  }

  if (method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });
    res.flushHeaders?.();
    pipeline.attachSse(res);
    return;
  }

  if (method === 'PUT' && pathname === '/api/config') {
    const body = await readJsonBody(req);
    const config = pipeline.updateConfig(body);
    return sendJson(res, 200, { ok: true, config });
  }

  if (method === 'POST' && pathname === '/api/gateway/test') {
    const body = await readJsonBody(req);
    if (body && typeof body === 'object' && Object.keys(body).length > 0) {
      pipeline.updateConfig(body);
    }
    const remoteInfo = await pipeline.syncRemoteGateway(body?.serverId || null);
    return sendJson(res, 200, { ok: true, remoteInfo });
  }

  if (method === 'POST' && pathname === '/api/servers') {
    const body = await readJsonBody(req);
    const server = pipeline.addServer(body);
    return sendJson(res, 200, { ok: true, server });
  }

  if (method === 'POST' && pathname === '/api/servers/sync-all') {
    const result = await pipeline.syncAllServers();
    return sendJson(res, 200, { ok: true, ...result });
  }

  const serverMatch = /^\/api\/servers\/([^/]+?)(?:\/(test|admin-login-url|open-admin))?$/.exec(pathname);
  if (serverMatch) {
    const serverId = decodeURIComponent(serverMatch[1]);
    const action = serverMatch[2];
    if (method === 'PUT' && !action) {
      const body = await readJsonBody(req);
      const server = pipeline.updateServer(serverId, body);
      return sendJson(res, 200, { ok: true, server });
    }
    if (method === 'DELETE' && !action) {
      pipeline.removeServer(serverId);
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && action === 'test') {
      const server = await pipeline.syncServer(serverId);
      return sendJson(res, 200, { ok: true, server });
    }
    if (method === 'POST' && action === 'admin-login-url') {
      const info = pipeline.getServerAdminLoginUrl(serverId);
      return sendJson(res, 200, { ok: true, ...info });
    }
    if (method === 'POST' && action === 'open-admin') {
      const info = pipeline.getServerAdminLoginUrl(serverId);
      openBrowserUrl(info.url);
      return sendJson(res, 200, {
        ok: true,
        serverId: info.serverId,
        serverName: info.serverName,
        hasAdminToken: info.hasAdminToken,
      });
    }
  }

  if (method === 'POST' && pathname === '/api/tasks/import') {
    const body = await readJsonBody(req);
    const result = pipeline.addTasksFromText(body?.text || '', {
      assignMode: body?.assignMode || 'auto',
      serverId: body?.serverId || null,
    });
    return sendJson(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/tasks/assign-server') {
    const body = await readJsonBody(req);
    const result = pipeline.assignTasksToServers({
      mode: body?.mode || 'server',
      serverId: body?.serverId || null,
      scope: body?.scope || 'pending',
      filterServerId: body?.filterServerId || null,
    });
    return sendJson(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/tasks/clear-completed') {
    const body = await readJsonBody(req);
    const result = pipeline.clearCompleted({ serverId: body?.serverId || null });
    return sendJson(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/tasks/clear-all') {
    const body = await readJsonBody(req);
    const result = pipeline.clearAllTasks({ serverId: body?.serverId || null });
    return sendJson(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/tasks/retry-failed') {
    const body = await readJsonBody(req);
    const result = pipeline.retryFailed({ serverId: body?.serverId || null });
    return sendJson(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/tasks/relogin-expired') {
    const body = await readJsonBody(req);
    const result = await pipeline.reloginExpiredAccounts({
      serverId: body?.serverId || null,
      email: body?.email || null,
      accountId: body?.accountId || null,
      syncFirst: Boolean(body?.syncFirst),
      start: body?.start !== false,
    });
    return sendJson(res, 200, { ok: true, ...result });
  }

  const taskMatch = /^\/api\/tasks\/([^/]+?)(?:\/(run|persistent-login|persistent-reauth|persistent-focus|persistent-close))?$/.exec(pathname);
  if (taskMatch) {
    const taskId = decodeURIComponent(taskMatch[1]);
    const action = taskMatch[2];
    if (method === 'PATCH' && !action) {
      const body = await readJsonBody(req);
      const isServerOnly = body && typeof body === 'object' && Object.keys(body).length === 1 && 'serverId' in body;
      const task = isServerOnly
        ? pipeline.setTaskServer(taskId, body.serverId ?? null)
        : pipeline.updateTask(taskId, body);
      return sendJson(res, 200, { ok: true, task });
    }
    if (method === 'DELETE' && !action) {
      pipeline.removeTask(taskId);
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && action === 'run') {
      if (pipeline.running) {
        return sendJson(res, 409, { ok: false, error: '已有任务正在运行中，请稍候或先跳过当前任务' });
      }
      const body = await readJsonBody(req);
      pipeline.runSingleTask(taskId, {
        serverId: body?.serverId || null,
        forceUpdate: Boolean(body?.forceUpdate),
      }).catch((err) => {
        pipeline.log('error', `单条任务执行异常：${err?.message || err}`);
      });
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && action === 'persistent-login') {
      const body = await readJsonBody(req);
      const result = await pipeline.startPersistentLogin(taskId, {
        serverId: body?.serverId || null,
        forceUpdate: body?.forceUpdate !== false,
      });
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (method === 'POST' && action === 'persistent-reauth') {
      const session = await pipeline.reauthPersistentSession(taskId);
      return sendJson(res, 200, { ok: true, session });
    }
    if (method === 'POST' && action === 'persistent-focus') {
      const session = await pipeline.focusPersistentSession(taskId);
      return sendJson(res, 200, { ok: true, session });
    }
    if (method === 'POST' && action === 'persistent-close') {
      const body = await readJsonBody(req);
      const result = await pipeline.closePersistentSession(taskId, {
        reason: body?.reason || '已手动关闭常驻浏览器',
      });
      return sendJson(res, 200, { ok: true, ...result });
    }
  }

  if (method === 'POST' && pathname === '/api/pipeline/start') {
    const body = await readJsonBody(req);
    const result = pipeline.startQueue({ serverId: body?.serverId || null });
    return sendJson(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/pipeline/pause') {
    pipeline.pauseQueue();
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'POST' && pathname === '/api/pipeline/skip') {
    const body = await readJsonBody(req);
    pipeline.skipCurrent(body?.reason || '用户手动跳过');
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'POST' && pathname === '/api/pipeline/detach-persistent') {
    const session = pipeline.detachCurrentToPersistent();
    return sendJson(res, 200, { ok: true, session });
  }

  if (method === 'POST' && pathname === '/api/bundles/import') {
    const body = await readJsonBody(req);
    const items = Array.isArray(body) ? body : body?.items;
    const result = await pipeline.importBundlesToRemote(items, {
      serverId: body?.serverId || null,
    });
    return sendJson(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/totp/preview') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, validateTotpSecret(body?.secret || ''));
  }

  if (method === 'POST' && pathname === '/api/proxy/test') {
    const body = await readJsonBody(req);
    const check = await pipeline.testTaskProxy(body?.taskId || null, {
      proxy: body?.proxy,
      proxyProtocol: body?.proxyProtocol,
      serverId: body?.serverId || null,
    });
    return sendJson(res, 200, { ok: true, check });
  }

  sendJson(res, 404, { ok: false, error: '未知接口' });
}

function openBrowserUrl(url) {
  try {
    if (process.platform === 'win32') {
      spawn('rundll32', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore', detached: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { stdio: 'ignore', detached: true }).unref();
    } else {
      spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
    }
  } catch {}
}

function parseCliArgs(argv) {
  let port = Number(process.env.PORT || 8790);
  let open = true;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port' && argv[i + 1]) {
      port = Number(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--no-open') {
      open = false;
    }
  }
  return { port: Number.isInteger(port) && port > 0 ? port : 8790, open };
}

const isEval = process.execArgv.some((a) => a === '-e' || a === '--eval' || a === '-p' || a === '--print');
const isDirectRun = !isEval && Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  const { port, open } = parseCliArgs(process.argv.slice(2));
  const { server, pipeline } = createClientServer();
  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}`;
    console.log('');
    console.log('===============================================================');
    console.log('  gptProvider 多节点远端 OAuth 流水线自动登录客户端已启动');
    console.log(`  本机控制台地址：${url}`);
    console.log(`  已恢复持久化队列：${pipeline.tasks.length} 条任务，已配置服务器：${pipeline.config.servers.length} 台`);
    console.log(`  登录状态同步：${pipeline.config.autoSyncEnabled ? `已开启（每 ${pipeline.config.autoSyncIntervalMin} 分钟自动同步）` : '已关闭（仅手动同步）'}`);
    console.log('  说明：仅绑定 127.0.0.1，队列凭据已 AES-256-GCM 加密保存在本机');
    console.log('===============================================================');
    console.log('');
    pipeline.startAutoSync();
    if (pipeline.config.servers.length > 0) {
      pipeline.syncAllServers({ includeDisabled: true, source: 'manual' }).catch(() => {});
    }
    if (open) openBrowserUrl(url);
  });
}
