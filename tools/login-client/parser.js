// 批量解析导入的账号列表：支持 JSON、CSV、TSV、----、|、空白分隔，
// 自动识别 邮箱 / 密码 / 谷歌 2FA 密钥（可选） / SOCKS5 代理（可选） / 备注（可选），并在批次内按邮箱去重。

import { maskProxyUrl, normalizeProxyUrl } from './proxyBridge.js';
import { extractTotpSecretFromUrl, validateTotpSecret } from './totp.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PROXY_HINT_RE = /^(?:socks5h?|socks4a?):\/\/|^(?:\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9-]+(?:\.[a-z0-9-]+)+):\d{1,5}(?::|$)|^[^@\s]+@(?:\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9-]+(?:\.[a-z0-9-]+)+):\d{1,5}$/i;

function looksLikeProxy(value) {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  if (!s || EMAIL_RE.test(s)) return false;
  // 2FA 网页链接（如 https://2fa.show/<SECRET>）绝不是代理
  if (extractTotpSecretFromUrl(s)) return false;
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      // HTTP/HTTPS 代理必须带显式端口且不包含业务路径
      return Boolean(u.port) && (!u.pathname || u.pathname === '/');
    } catch {
      return false;
    }
  }
  return PROXY_HINT_RE.test(s);
}

function looksLikeTotp(value) {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  if (!s) return false;
  if (/^otpauth:\/\/totp\//i.test(s)) return true;
  if (extractTotpSecretFromUrl(s)) return true;
  if (looksLikeProxy(s) || EMAIL_RE.test(s)) return false;
  const clean = s.replace(/[\s-]+/g, '').replace(/=+$/g, '').toUpperCase();
  return clean.length >= 16 && /^[A-Z2-7]+$/.test(clean);
}

function splitCsvLine(line, delimiter = ',') {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function splitTextLine(line) {
  if (line.includes('----')) return line.split('----').map((s) => s.trim());
  if (line.includes('\t')) return line.split('\t').map((s) => s.trim());
  if (line.includes('|')) return line.split('|').map((s) => s.trim());
  if (line.includes(',')) return splitCsvLine(line, ',');
  return line.trim().split(/\s+/);
}

function isHeaderRow(cols) {
  const joined = cols.map((c) => c.toLowerCase()).join('|');
  return /\b(email|mail|account|username|邮箱)\b/.test(joined)
    && /\b(password|pass|pwd|密码)\b/.test(joined)
    && !cols.some((c) => EMAIL_RE.test(c));
}

function pickField(obj, keys) {
  for (const key of keys) {
    if (obj[key] != null && String(obj[key]).trim() !== '') return String(obj[key]).trim();
  }
  return '';
}

function normalizeEntry(raw, { lineNo, defaultProxyProtocol = 'socks5' }) {
  const email = String(raw.email || '').trim();
  const password = String(raw.password || '');
  const totp = String(raw.totp || '').trim();
  const proxyRaw = String(raw.proxy || '').trim();
  const label = String(raw.label || '').trim();
  const server = String(raw.server || '').trim();

  if (!email || !EMAIL_RE.test(email)) {
    return { error: `第 ${lineNo} 行：邮箱格式无效（${email || '空'}）` };
  }
  if (!password) {
    return { error: `第 ${lineNo} 行（${email}）：缺少登录密码` };
  }

  let normalizedTotp = '';
  if (totp) {
    const check = validateTotpSecret(totp);
    if (!check.ok) {
      return { error: `第 ${lineNo} 行（${email}）：谷歌 2FA 密钥无效（${check.error}）` };
    }
    normalizedTotp = /^otpauth:\/\//i.test(totp) ? totp : check.secret;
  }

  let proxy = null;
  if (proxyRaw) {
    try {
      proxy = normalizeProxyUrl(proxyRaw, { defaultProtocol: defaultProxyProtocol });
    } catch (err) {
      return { error: `第 ${lineNo} 行（${email}）：代理格式无效（${err.message}）` };
    }
  }

  return {
    item: {
      email,
      normalizedEmail: email.toLowerCase(),
      password,
      totp: normalizedTotp,
      proxy,
      proxyMasked: proxy ? maskProxyUrl(proxy) : '',
      label: label || email,
      serverHint: server,
    },
  };
}

export function parseAccountsInput(rawText, { defaultProxyProtocol = 'socks5' } = {}) {
  const text = String(rawText || '').trim();
  if (!text) return { items: [], errors: [], duplicatesInBatch: 0 };

  const entries = [];
  const errors = [];

  // 优先尝试 JSON 数组或 { accounts: [...] }
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.accounts) ? parsed.accounts : Array.isArray(parsed?.items) ? parsed.items : [parsed]);
      for (let i = 0; i < list.length; i += 1) {
        const row = list[i];
        if (!row || typeof row !== 'object') {
          errors.push(`第 ${i + 1} 项：不是有效的对象`);
          continue;
        }
        const normalized = normalizeEntry({
          email: pickField(row, ['email', 'mail', 'account', 'username', '邮箱']),
          password: pickField(row, ['password', 'pass', 'pwd', '密码']),
          totp: pickField(row, ['totp', 'totpSecret', '2fa', 'twoFactor', 'mfa', 'secret', 'otp', 'otpauth', '谷歌2fa', '2FA']),
          proxy: pickField(row, ['proxy', 'socks5', 'proxyUrl', 'ip', '代理']),
          label: pickField(row, ['label', 'name', 'remark', '备注']),
          server: pickField(row, ['server', 'serverId', 'serverName', 'targetServer', 'node', 'gateway', '服务器', '节点']),
        }, { lineNo: i + 1, defaultProxyProtocol });
        if (normalized.error) errors.push(normalized.error);
        else entries.push(normalized.item);
      }
      return dedupeBatch(entries, errors);
    } catch {
      // 不是合法 JSON，按文本行继续解析
    }
  }

  const lines = text.split(/\r?\n/);
  let headerMap = null;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx].trim();
    if (!rawLine || rawLine.startsWith('#') || rawLine.startsWith('//')) continue;
    const cols = splitTextLine(rawLine);
    if (cols.length < 2) {
      errors.push(`第 ${idx + 1} 行：字段不足（至少需要邮箱和密码）`);
      continue;
    }
    if (!headerMap && isHeaderRow(cols)) {
      headerMap = mapHeaderColumns(cols);
      continue;
    }

    let rawObj;
    if (headerMap) {
      rawObj = {
        email: headerMap.email >= 0 ? cols[headerMap.email] : cols[0],
        password: headerMap.password >= 0 ? cols[headerMap.password] : cols[1],
        totp: headerMap.totp >= 0 ? cols[headerMap.totp] : '',
        proxy: headerMap.proxy >= 0 ? cols[headerMap.proxy] : '',
        label: headerMap.label >= 0 ? cols[headerMap.label] : '',
        server: headerMap.server >= 0 ? cols[headerMap.server] : '',
      };
    } else {
      const [email, password, col3 = '', col4 = '', col5 = '', col6 = ''] = cols;
      let totp = col3;
      let proxy = col4;
      let label = col5;
      let server = col6;
      // 智能纠偏：若第 3 列其实是代理（未填 2FA），自动归入 proxy
      if (looksLikeProxy(col3) && !looksLikeProxy(col4)) {
        proxy = col3;
        if (looksLikeTotp(col4)) {
          totp = col4;
        } else {
          totp = '';
          label = col4 || col5;
          server = col5 && col4 ? col5 : col6;
        }
      }
      rawObj = { email, password, totp, proxy, label, server };
    }

    const normalized = normalizeEntry(rawObj, { lineNo: idx + 1, defaultProxyProtocol });
    if (normalized.error) errors.push(normalized.error);
    else entries.push(normalized.item);
  }

  return dedupeBatch(entries, errors);
}

function mapHeaderColumns(cols) {
  const find = (re) => cols.findIndex((c) => re.test(c.trim().toLowerCase()));
  return {
    email: find(/^(email|mail|account|username|邮箱)$/),
    password: find(/^(password|pass|pwd|密码)$/),
    totp: find(/^(totp|totpsecret|2fa|twofactor|mfa|secret|otp|otpauth|谷歌2fa|验证码密钥)$/),
    proxy: find(/^(proxy|socks5|proxyurl|s5|ip|代理|代理ip)$/),
    label: find(/^(label|name|remark|备注|备注名)$/),
    server: find(/^(server|serverid|servername|targetserver|node|gateway|服务器|节点|目标服务器)$/),
  };
}

function dedupeBatch(entries, errors) {
  const byEmail = new Map();
  let duplicatesInBatch = 0;
  for (const item of entries) {
    if (byEmail.has(item.normalizedEmail)) duplicatesInBatch += 1;
    byEmail.set(item.normalizedEmail, item);
  }
  return {
    items: [...byEmail.values()],
    errors,
    duplicatesInBatch,
  };
}
