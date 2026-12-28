// 本地浏览器隔离启动器 + 零依赖 Chrome DevTools Protocol (CDP) 辅助登录状态机。
// 安全边界：
//   - 始终启动可见本地浏览器窗口（绝不使用 headless 或反检测/指纹伪装）。
//   - 绝不尝试点击、计算或绕过任何 CAPTCHA / Cloudflare Turnstile / 人机验证；
//     检测到人机验证、邮箱一次性验证码或多工作区选择时，立即暂停并提示用户在浏览器中手动完成。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { waitForFreshTotp } from './totp.js';

export function detectBrowserCandidates() {
  const candidates = [];
  const platform = process.platform;

  if (platform === 'win32') {
    const roots = [
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.LOCALAPPDATA,
    ].filter(Boolean);
    const rels = [
      'Google\\Chrome\\Application\\chrome.exe',
      'Microsoft\\Edge\\Application\\msedge.exe',
      'BraveSoftware\\Brave-Browser\\Application\\brave.exe',
      'Chromium\\Application\\chrome.exe',
    ];
    for (const root of roots) {
      for (const rel of rels) {
        const full = path.join(root, rel);
        if (fs.existsSync(full) && !candidates.includes(full)) candidates.push(full);
      }
    }
  } else if (platform === 'darwin') {
    const macPaths = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
    for (const full of macPaths) {
      if (fs.existsSync(full)) candidates.push(full);
    }
  } else {
    const linuxPaths = [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/microsoft-edge',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/bin/brave-browser',
    ];
    for (const full of linuxPaths) {
      if (fs.existsSync(full)) candidates.push(full);
    }
  }

  return candidates;
}

export function resolveBrowserExecutable(preferredPath = '') {
  const manual = String(preferredPath || '').trim();
  if (manual) {
    if (!fs.existsSync(manual)) {
      throw new Error(`指定的浏览器路径不存在：${manual}`);
    }
    return manual;
  }
  const detected = detectBrowserCandidates();
  if (detected.length === 0) {
    throw new Error('未自动检测到本机 Chrome 或 Edge 浏览器，请在设置中手动指定浏览器可执行文件路径');
  }
  return detected[0];
}

async function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export class CdpClient {
  #ws;
  #nextId = 1;
  #pending = new Map();
  #closed = false;

  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.#ws = null;
  }

  async connect({ timeoutMs = 15_000 } = {}) {
    if (typeof globalThis.WebSocket !== 'function') {
      throw new Error('当前 Node.js 版本不支持内置 WebSocket，请升级至 Node.js >= 22.13');
    }
    const ws = new globalThis.WebSocket(this.wsUrl);
    this.#ws = ws;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error('连接浏览器 CDP 调试端口超时'));
      }, timeoutMs);
      timer.unref?.();

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener('error', (ev) => {
        clearTimeout(timer);
        reject(new Error(`连接浏览器 CDP 失败：${ev?.message || 'WebSocket error'}`));
      }, { once: true });
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.id && this.#pending.has(msg.id)) {
        const entry = this.#pending.get(msg.id);
        this.#pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
      }
    });

    ws.addEventListener('close', () => {
      this.#closed = true;
      for (const entry of this.#pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error('浏览器 CDP 连接已关闭'));
      }
      this.#pending.clear();
    });
  }

  get closed() {
    return this.#closed;
  }

  send(method, params = {}, { timeoutMs = 15_000 } = {}) {
    if (this.#closed || !this.#ws || this.#ws.readyState !== 1) {
      return Promise.reject(new Error('浏览器 CDP 连接未处于打开状态'));
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP 调用 ${method} 超时`));
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(err);
      }
    });
  }

  async evalJson(expression, { timeoutMs = 12_000 } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }, { timeoutMs });
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || '页面脚本执行异常';
      throw new Error(desc);
    }
    return res?.result?.value;
  }

  close() {
    this.#closed = true;
    try { this.#ws?.close(); } catch {}
  }
}

async function waitForPageTarget(debugPort, { timeoutMs = 20_000, signal = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw signal.reason || new Error('已取消启动浏览器');
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) {
        const list = await res.json();
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && !String(t.url || '').startsWith('devtools://'));
        if (page) return page;
      }
    } catch {}
    await sleepAbortable(250, signal);
  }
  throw new Error('等待本地浏览器开放 CDP 调试目标超时');
}

export async function launchIsolatedBrowser({
  executablePath = '',
  proxyBridgeUrl = null,
  startUrl,
  signal = null,
} = {}) {
  const binary = resolveBrowserExecutable(executablePath);
  const debugPort = await allocateFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gptprovider-oauth-'));

  const args = [
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${debugPort}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps',
    '--disable-sync',
    '--window-size=1080,840',
  ];
  if (proxyBridgeUrl) {
    args.push(`--proxy-server=${proxyBridgeUrl}`);
    // 确保 OAuth 回调地址 http://localhost:1455/auth/callback 直连本机捕获器，不经过 SOCKS5 代理
    args.push('--proxy-bypass-list=localhost;127.0.0.1;[::1]');
  }
  if (startUrl) args.push(startUrl);

  const child = spawn(binary, args, {
    stdio: 'ignore',
    windowsHide: false,
  });

  let exited = false;
  let exitCode = null;
  let resolveExit;
  const exitPromise = new Promise((resolve) => { resolveExit = resolve; });
  child.once('exit', (code) => {
    exited = true;
    exitCode = code;
    resolveExit(code);
  });

  let cdp = null;
  try {
    const target = await waitForPageTarget(debugPort, { timeoutMs: 25_000, signal });
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.connect({ timeoutMs: 15_000 });
    await cdp.send('Page.enable').catch(() => {});
    await cdp.send('Runtime.enable').catch(() => {});
  } catch (err) {
    try { cdp?.close(); } catch {}
    await closeProcessAndDir(child, userDataDir);
    throw err;
  }

  async function ensureCdp({ signal: navSignal = null } = {}) {
    if (exited) throw new Error('常驻浏览器窗口已关闭');
    if (cdp && !cdp.closed) return cdp;
    const nextTarget = await waitForPageTarget(debugPort, { timeoutMs: 8_000, signal: navSignal });
    const nextCdp = new CdpClient(nextTarget.webSocketDebuggerUrl);
    await nextCdp.connect({ timeoutMs: 8_000 });
    await nextCdp.send('Page.enable').catch(() => {});
    await nextCdp.send('Runtime.enable').catch(() => {});
    cdp = nextCdp;
    return cdp;
  }

  return {
    binary,
    debugPort,
    userDataDir,
    get cdp() { return cdp; },
    get exited() { return exited; },
    get exitCode() { return exitCode; },
    waitForExit() { return exitPromise; },
    ensureCdp,
    async navigate(url, { signal: navSignal = null } = {}) {
      const client = await ensureCdp({ signal: navSignal });
      await client.send('Page.navigate', { url });
      await client.send('Page.bringToFront').catch(() => {});
    },
    async bringToFront() {
      const client = await ensureCdp();
      await client.send('Page.bringToFront');
    },
    async close() {
      try { cdp?.close(); } catch {}
      await closeProcessAndDir(child, userDataDir);
    },
  };
}

async function closeProcessAndDir(child, userDataDir) {
  if (child && child.exitCode === null && !child.killed) {
    try { child.kill('SIGTERM'); } catch {}
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve();
      }, 2500);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  // Windows 上浏览器进程刚退出时文件句柄释放略有延迟，稍作重试清理临时目录
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}

// 在页面中只读探测当前登录阶段（绝不触碰任何 CAPTCHA / Turnstile 元素）。
const INSPECT_PAGE_SCRIPT = `(() => {
  const isVisible = (el) => {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const href = String(location.href || '');
  const title = norm(document.title);
  const bodyText = norm(document.body ? document.body.innerText : '').slice(0, 4000);
  const lowerAll = (href + ' ' + title + ' ' + bodyText).toLowerCase();

  // 1. 人机验证 / Cloudflare Turnstile / CAPTCHA 检测（检测到后立即交由人工操作）
  const challengeFrames = [...document.querySelectorAll('iframe')].some((f) => {
    const src = String(f.getAttribute('src') || '').toLowerCase();
    return /challenges\\.cloudflare\\.com|turnstile|recaptcha|hcaptcha|arkoselabs|funcaptcha/.test(src);
  });
  const challengeDom = Boolean(
    document.querySelector('#challenge-running, #challenge-stage, .cf-turnstile, [data-sitekey], [name="cf-turnstile-response"]')
  );
  const challengeText = /just a moment|checking your browser|verify you are human|are you human|human verification|cloudflare|请验证您是真人|人机验证|安全验证/.test(lowerAll);
  if (challengeFrames || challengeDom || challengeText) {
    return { kind: 'challenge', href, title };
  }

  // 2. 明确登录错误提示检测
  const alertEls = [...document.querySelectorAll('[role="alert"], .error-message, [data-error="true"], [class*="error"]')].filter(isVisible);
  const alertTexts = alertEls.map((el) => norm(el.innerText)).filter((t) => t.length >= 4 && t.length <= 260);
  const errorText = alertTexts.find((t) => /wrong|incorrect|invalid|expired|not found|doesn.?t match|deactivated|suspended|too many|try again|错误|不正确|无效|停用|过于频繁/i.test(t)) || '';

  // 3. 收集可见输入控件与按钮
  const inputs = [...document.querySelectorAll('input')].filter((el) => isVisible(el) && !el.disabled && !el.readOnly);
  const buttons = [...document.querySelectorAll('button, a[role="button"], input[type="submit"]')].filter((el) => isVisible(el) && !el.disabled);
  const btnInfo = buttons.map((el) => ({
    text: norm(el.innerText || el.value || el.getAttribute('aria-label') || ''),
    type: String(el.getAttribute('type') || '').toLowerCase(),
  }));

  const passwordInput = inputs.find((el) => el.type === 'password');
  const emailInput = inputs.find((el) => {
    if (el.type === 'password' || el.type === 'hidden' || el.type === 'checkbox' || el.type === 'radio') return false;
    const hint = (el.type + ' ' + el.name + ' ' + el.id + ' ' + el.autocomplete + ' ' + (el.placeholder || '')).toLowerCase();
    return el.type === 'email' || /email|username|identifier|邮箱/.test(hint);
  });

  // 6 格拆分 OTP 或单框 OTP 检测
  const digitInputs = inputs.filter((el) => {
    if (el.type === 'password' || el.type === 'email' || el.type === 'checkbox' || el.type === 'radio') return false;
    const maxLen = Number(el.getAttribute('maxlength') || 0);
    return maxLen === 1;
  });
  const singleOtpInput = inputs.find((el) => {
    if (el.type === 'password' || el.type === 'email' || el.type === 'checkbox' || el.type === 'radio') return false;
    const hint = (el.name + ' ' + el.id + ' ' + el.autocomplete + ' ' + (el.inputMode || '') + ' ' + (el.placeholder || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
    return /one-time-code|totp|otp|code|2fa|mfa|verification|passcode|验证码/.test(hint);
  });

  const hasPasswordSwitchBtn = btnInfo.some((b) =>
    /log\\s*in\\s*with\\s*password|enter\\s*password|continue\\s*with\\s*password|use\\s*password|使用密码|密码登录|改用密码/i.test(b.text)
  );

  // 密码输入页优先（有的页面邮箱和密码同屏出现）
  if (passwordInput) {
    return {
      kind: 'password_step',
      href,
      title,
      hasEmailInput: Boolean(emailInput),
      emailValue: emailInput ? String(emailInput.value || '') : '',
      errorText,
    };
  }

  // 如果当前是邮箱验证码页，但页面提供了「改用密码登录」按钮，先切换回密码方式
  if (hasPasswordSwitchBtn) {
    return { kind: 'switch_to_password', href, title, errorText };
  }

  // OTP / 2FA 页判断：严格区分 谷歌验证器(TOTP) 与 邮箱验证码（接码）
  if (digitInputs.length >= 6 || singleOtpInput) {
    const looksAuthenticator = /authenticator|authentication app|two-factor|2fa|mfa|totp|identity verification|6-digit code from your|验证器|身份验证器|两步验证|动态口令/.test(lowerAll)
      || /\\/(mfa|totp|authenticator|two-factor)/i.test(href);
    const looksEmailOtp = (
      /\\/email-verification\\b/i.test(href)
      || /check your email|check your inbox|sent a code to|we sent a.*code|enter the code we sent|emailed you|verification code to|inbox|邮箱验证码|发送到.*邮箱|查收邮件|查看.*邮件|检查.*邮箱|发送.*验证码|一次性代码|验证.*电子邮箱/.test(lowerAll)
    ) && !looksAuthenticator;
    if (looksEmailOtp) {
      return { kind: 'email_otp', href, title, errorText };
    }
    return {
      kind: 'totp_step',
      href,
      title,
      segmented: digitInputs.length >= 6,
      errorText,
    };
  }

  // 邮箱输入页
  if (emailInput) {
    return {
      kind: 'email_step',
      href,
      title,
      emailValue: String(emailInput.value || ''),
      errorText,
    };
  }

  // OAuth 工作区选择页检测
  const looksWorkspace = /choose a workspace|select a workspace|pick a workspace|select an organization|选择工作区|选择空间/.test(lowerAll);
  if (looksWorkspace) {
    return { kind: 'workspace_select', href, title, errorText };
  }

  // OAuth 授权确认页（auth.openai.com 上的 Continue / Allow / Authorize）
  const onAuthHost = /auth\\.openai\\.com|auth0\\.openai\\.com/i.test(href);
  const consentBtn = btnInfo.find((b) => /^(continue|allow|authorize|accept|继续|允许|授权)$/i.test(b.text));
  if (onAuthHost && consentBtn) {
    return { kind: 'oauth_consent', href, title, buttonText: consentBtn.text, errorText };
  }

  // ChatGPT 落地页「Log in」按钮
  const onChatGpt = /chatgpt\\.com/i.test(href);
  const loginBtn = btnInfo.find((b) => /^(log\\s*in|sign\\s*in|登录)$/i.test(b.text));
  if (onChatGpt && loginBtn) {
    return { kind: 'landing_login', href, title, buttonText: loginBtn.text };
  }

  return { kind: 'unknown', href, title, errorText };
})()`;

export function buildFillInputScript(kind, value, extra = {}) {
  const payload = JSON.stringify({ kind, value, extra });
  return `(async () => {
    const cfg = ${payload};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVisible = (el) => {
      if (!el || !el.isConnected) return false;
      const style = window.getComputedStyle(el);
      if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const textOf = (el) => norm(el.innerText || el.value || el.getAttribute('aria-label') || '');
    // 绝不点击帮助弹窗、找回/切换方式、第三方社交登录或取消/关闭类按钮（例如「如何找到验证码」「使用 Google 继续」）
    const EXCLUDE_BTN_RE = /help|how\\s*to|where|find|can.?t|trouble|other\\s*way|try\\s*another|forgot|resend|back|cancel|close|google|apple|microsoft|phone|sso|passkey|github|如何|找不到|帮助|其他方式|换一种|忘记|重发|重新发送|返回|取消|关闭|使用.*继续/i;
    const isExcludedAction = (el) => {
      const txt = textOf(el);
      if (EXCLUDE_BTN_RE.test(txt)) return true;
      const popup = String(el.getAttribute('aria-haspopup') || '').toLowerCase();
      if (popup === 'dialog' || popup === 'menu' || popup === 'listbox') return true;
      return false;
    };
    const isDisabled = (el) => Boolean(el.disabled || String(el.getAttribute('aria-disabled') || '').toLowerCase() === 'true');
    const isSubmitType = (el) => String(el.getAttribute('type') || '').toLowerCase() === 'submit';

    const setNativeValue = (el, val) => {
      el.focus();
      const proto = Object.getPrototypeOf(el);
      const desc = Object.getOwnPropertyDescriptor(proto, 'value')
        || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      if (desc && desc.set) desc.set.call(el, val);
      else el.value = val;
      try {
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: String(val), inputType: 'insertText' }));
      } catch {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const clickExactButton = (exactRegex) => {
      const buttons = [...document.querySelectorAll('button, a[role="button"], input[type="submit"]')].filter((el) => isVisible(el) && !isDisabled(el));
      const target = buttons.find((el) => exactRegex.test(textOf(el)));
      if (!target) return { clicked: false, buttonText: null };
      target.click();
      return { clicked: true, buttonText: textOf(target) };
    };

    // 表单提交专用：优先等待并点击表单内的 button[type="submit"]，绝不因提交按钮短暂 disabled 而误点旁边的辅助按钮（如「如何找到验证码」）。
    const clickFormSubmit = async (anchorInput, exactFallbackRegex, waitMs = 1500) => {
      const form = anchorInput?.closest?.('form') || null;
      const deadline = Date.now() + waitMs;
      while (Date.now() <= deadline) {
        if (anchorInput && !anchorInput.isConnected) {
          return { clicked: false, autoSubmitted: true, buttonText: null };
        }
        const scopedAll = form
          ? [...form.querySelectorAll('button, input[type="submit"]')].filter((el) => isVisible(el) && !isExcludedAction(el))
          : [];
        const pageAll = [...document.querySelectorAll('button, a[role="button"], input[type="submit"]')].filter((el) => isVisible(el) && !isExcludedAction(el));

        const formSubmits = scopedAll.filter(isSubmitType);
        const enabledFormSubmit = formSubmits.find((el) => !isDisabled(el));
        if (enabledFormSubmit) {
          enabledFormSubmit.click();
          return { clicked: true, buttonText: textOf(enabledFormSubmit) };
        }

        const pageSubmits = pageAll.filter(isSubmitType);
        const enabledPageSubmit = pageSubmits.find((el) => !isDisabled(el));
        if (enabledPageSubmit) {
          enabledPageSubmit.click();
          return { clicked: true, buttonText: textOf(enabledPageSubmit) };
        }

        // 如果页面存在 type="submit" 按钮但正处于 disabled（等待 React 校验状态更新），继续等待而不乱点其他普通按钮
        if (formSubmits.length > 0 || pageSubmits.length > 0) {
          await sleep(60);
          continue;
        }

        // 页面确实没有 type="submit" 按钮时，才用严格整词匹配兜底
        const exactMatch = exactFallbackRegex
          ? (scopedAll.find((el) => !isDisabled(el) && exactFallbackRegex.test(textOf(el)))
            || pageAll.find((el) => !isDisabled(el) && exactFallbackRegex.test(textOf(el))))
          : null;
        if (exactMatch) {
          exactMatch.click();
          return { clicked: true, buttonText: textOf(exactMatch) };
        }
        await sleep(60);
      }
      return { clicked: false, buttonText: null };
    };

    const inputs = [...document.querySelectorAll('input')].filter((el) => isVisible(el) && !el.disabled && !el.readOnly);

    if (cfg.kind === 'landing_login') {
      const r = clickExactButton(/^(log\\s*in|sign\\s*in|登录)$/i);
      return { ok: r.clicked, ...r };
    }
    if (cfg.kind === 'switch_to_password') {
      const r = clickExactButton(/log\\s*in\\s*with\\s*password|enter\\s*password|continue\\s*with\\s*password|use\\s*password|使用密码|密码登录|改用密码/i);
      return { ok: r.clicked, ...r };
    }
    if (cfg.kind === 'oauth_consent') {
      const r = clickExactButton(/^(continue|allow|authorize|accept|继续|允许|授权)$/i);
      return { ok: r.clicked, ...r };
    }
    if (cfg.kind === 'email_step') {
      const emailInput = inputs.find((el) => {
        if (el.type === 'password' || el.type === 'hidden' || el.type === 'checkbox' || el.type === 'radio') return false;
        const hint = (el.type + ' ' + el.name + ' ' + el.id + ' ' + el.autocomplete + ' ' + (el.placeholder || '')).toLowerCase();
        return el.type === 'email' || /email|username|identifier|邮箱/.test(hint);
      });
      if (!emailInput) return { ok: false, reason: 'no_email_input' };
      setNativeValue(emailInput, cfg.value);
      await sleep(80);
      const r = await clickFormSubmit(emailInput, /^(continue|next|继续|下一步)$/i);
      return { ok: true, ...r };
    }
    if (cfg.kind === 'password_step') {
      if (cfg.extra && cfg.extra.email) {
        const emailInput = inputs.find((el) => {
          if (el.type === 'password' || el.type === 'hidden' || el.type === 'checkbox' || el.type === 'radio') return false;
          const hint = (el.type + ' ' + el.name + ' ' + el.id + ' ' + el.autocomplete + ' ' + (el.placeholder || '')).toLowerCase();
          return el.type === 'email' || /email|username|identifier|邮箱/.test(hint);
        });
        if (emailInput && !String(emailInput.value || '').trim()) {
          setNativeValue(emailInput, cfg.extra.email);
        }
      }
      const passwordInput = inputs.find((el) => el.type === 'password');
      if (!passwordInput) return { ok: false, reason: 'no_password_input' };
      setNativeValue(passwordInput, cfg.value);
      await sleep(80);
      const r = await clickFormSubmit(passwordInput, /^(continue|log\\s*in|sign\\s*in|submit|继续|登录|提交)$/i);
      return { ok: true, ...r };
    }
    if (cfg.kind === 'totp_step') {
      const digits = String(cfg.value || '');
      const digitInputs = inputs.filter((el) => {
        if (el.type === 'password' || el.type === 'email' || el.type === 'checkbox' || el.type === 'radio') return false;
        return Number(el.getAttribute('maxlength') || 0) === 1;
      });
      if (digitInputs.length >= digits.length) {
        for (let i = 0; i < digits.length; i += 1) {
          setNativeValue(digitInputs[i], digits[i]);
        }
        await sleep(120);
        const r = await clickFormSubmit(digitInputs[0], /^(continue|verify|submit|confirm|继续|验证|确认|提交)$/i);
        return { ok: true, segmented: true, ...r };
      }
      const singleOtp = inputs.find((el) => {
        if (el.type === 'password' || el.type === 'email' || el.type === 'checkbox' || el.type === 'radio') return false;
        const hint = (el.name + ' ' + el.id + ' ' + el.autocomplete + ' ' + (el.inputMode || '') + ' ' + (el.placeholder || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
        return /one-time-code|totp|otp|code|2fa|mfa|verification|passcode|验证码/.test(hint);
      });
      if (!singleOtp) return { ok: false, reason: 'no_totp_input' };
      setNativeValue(singleOtp, digits);
      await sleep(120);
      const r = await clickFormSubmit(singleOtp, /^(continue|verify|submit|confirm|继续|验证|确认|提交)$/i);
      return { ok: true, segmented: false, ...r };
    }
    return { ok: false, reason: 'unsupported_kind' };
  })()`;
}

// 驱动可见浏览器自动填表并配合人工完成验证，直到 signal 被外部（例如 OAuth 回调成功）中止。
export async function assistOAuthLogin({
  cdp,
  account,
  signal,
  onLog = () => {},
  onManualRequired = () => {},
  onManualCleared = () => {},
} = {}) {
  const attempts = {
    landing: 0,
    email: 0,
    switchPassword: 0,
    password: 0,
    totp: 0,
    consent: 0,
  };
  let lastTotpStep = null;
  let inManualPause = false;
  let lastManualReason = '';
  let lastActionAt = 0;

  const enterManual = (reason) => {
    if (!inManualPause || lastManualReason !== reason) {
      inManualPause = true;
      lastManualReason = reason;
      onManualRequired(reason);
    }
  };
  const leaveManual = () => {
    if (inManualPause) {
      inManualPause = false;
      lastManualReason = '';
      onManualCleared();
    }
  };

  while (!signal?.aborted && !cdp.closed) {
    await sleepAbortable(850, signal).catch(() => {});
    if (signal?.aborted || cdp.closed) break;

    let state;
    try {
      state = await cdp.evalJson(INSPECT_PAGE_SCRIPT, { timeoutMs: 8_000 });
    } catch {
      // 页面正在跳转或刷新，等待下一轮检测
      continue;
    }
    if (!state || typeof state !== 'object') continue;

    // 已经跳到回调页时停止 DOM 干预，等待本地回调服务完成捕获
    if (/^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+\/auth\/callback/i.test(state.href || '')) {
      leaveManual();
      break;
    }

    if (state.kind === 'challenge') {
      enterManual('检测到人机验证（Cloudflare / CAPTCHA），请在打开的浏览器窗口中手动完成验证，完成后将自动继续');
      continue;
    }
    if (state.kind === 'email_otp') {
      enterManual('OpenAI 要求输入邮箱一次性验证码，请在浏览器中手动查收并填写验证码');
      continue;
    }
    if (state.kind === 'workspace_select') {
      enterManual('检测到多个 ChatGPT 工作区，请在浏览器中手动点击选择要授权的工作区');
      continue;
    }

    // 避免刚刚提交完的 1.5 秒内重复点击同一表单
    if (Date.now() - lastActionAt < 1600) continue;

    if (state.kind === 'landing_login' && attempts.landing < 2) {
      leaveManual();
      attempts.landing += 1;
      onLog('检测到登录入口页，自动点击「Log in」');
      await cdp.evalJson(buildFillInputScript('landing_login', '')).catch(() => {});
      lastActionAt = Date.now();
      continue;
    }

    if (state.kind === 'switch_to_password' && attempts.switchPassword < 2) {
      leaveManual();
      attempts.switchPassword += 1;
      onLog('检测到邮箱验证码优先页，自动切换为「密码方式登录」');
      await cdp.evalJson(buildFillInputScript('switch_to_password', '')).catch(() => {});
      lastActionAt = Date.now();
      continue;
    }

    if (state.kind === 'email_step') {
      if (state.errorText && attempts.email > 0) {
        enterManual(`邮箱步骤出现提示：「${state.errorText}」，请在浏览器中检查并手动处理`);
        continue;
      }
      if (attempts.email < 2) {
        leaveManual();
        attempts.email += 1;
        onLog(`自动填入邮箱 ${account.email} 并继续`);
        await cdp.evalJson(buildFillInputScript('email_step', account.email)).catch(() => {});
        lastActionAt = Date.now();
        continue;
      }
      enterManual('邮箱已提交但页面未跳转，请在浏览器中检查是否需要手动点击或完成验证');
      continue;
    }

    if (state.kind === 'password_step') {
      if (state.errorText && attempts.password > 0) {
        enterManual(`密码登录返回错误：「${state.errorText}」，请在浏览器中核对密码或跳过该账号`);
        continue;
      }
      if (attempts.password < 1) {
        leaveManual();
        attempts.password += 1;
        onLog('自动填入密码并提交登录');
        await cdp.evalJson(buildFillInputScript('password_step', account.password, {
          email: state.hasEmailInput ? account.email : '',
        })).catch(() => {});
        lastActionAt = Date.now();
        continue;
      }
      enterManual('密码已提交，若页面需要额外确认或验证请在浏览器中手动处理');
      continue;
    }

    if (state.kind === 'totp_step') {
      if (!account.totp) {
        enterManual('检测到谷歌 2FA 验证页，但该账号未配置 2FA 密钥，请在浏览器中手动输入验证码');
        continue;
      }
      if (state.errorText && attempts.totp >= 2) {
        enterManual(`2FA 验证提示错误：「${state.errorText}」，请在浏览器中手动输入最新验证码`);
        continue;
      }
      if (attempts.totp < 2) {
        leaveManual();
        const totp = await waitForFreshTotp(account.totp, { minRemainingSeconds: 4, signal });
        if (signal?.aborted) break;
        if (lastTotpStep === totp.step) continue;
        lastTotpStep = totp.step;
        attempts.totp += 1;
        onLog(`已自动计算谷歌 2FA 动态码（剩余 ${totp.remainingSeconds}s），正在填入并验证`);
        await cdp.evalJson(buildFillInputScript('totp_step', totp.code)).catch(() => {});
        lastActionAt = Date.now();
        continue;
      }
      enterManual('2FA 已尝试提交，请在浏览器中检查并手动完成后续验证');
      continue;
    }

    if (state.kind === 'oauth_consent' && attempts.consent < 2) {
      leaveManual();
      attempts.consent += 1;
      onLog(`检测到 OAuth 授权确认页，自动点击「${state.buttonText || 'Continue'}」`);
      await cdp.evalJson(buildFillInputScript('oauth_consent', '')).catch(() => {});
      lastActionAt = Date.now();
      continue;
    }

    // 页面离开之前的人机验证后自动清除手动提示（等待新页面加载）
    if (inManualPause && state.kind === 'unknown' && !/challenge|verify/i.test(state.href || '')) {
      // 保持提示直到进入明确下一步或捕获到回调，避免闪烁
    }
  }
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason || new Error('已取消'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('已取消'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}
