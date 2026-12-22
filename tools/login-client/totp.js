// 零依赖 RFC 6238 / RFC 4226 TOTP（兼容 Google Authenticator 谷歌 2FA）实现。
// 支持纯 Base32 密钥（自动忽略空格、横线和大小写）及标准 otpauth://totp/... URI。

import crypto from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const SUPPORTED_ALGORITHMS = {
  SHA1: 'sha1',
  SHA256: 'sha256',
  SHA512: 'sha512',
};

export function parseTotpInput(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('2FA 密钥不能为空');
  }
  const trimmed = raw.trim();
  let secret = trimmed;
  let digits = 6;
  let period = 30;
  let algorithm = 'sha1';

  if (/^otpauth:\/\//i.test(trimmed)) {
    let url;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error('otpauth:// URI 格式无效');
    }
    if (url.hostname.toLowerCase() !== 'totp') {
      throw new Error(`暂不支持 ${url.hostname} 类型，仅支持 TOTP（otpauth://totp/...）`);
    }
    secret = url.searchParams.get('secret') || '';
    const rawDigits = url.searchParams.get('digits');
    if (rawDigits) {
      const parsedDigits = Number(rawDigits);
      if (!Number.isInteger(parsedDigits) || parsedDigits < 6 || parsedDigits > 8) {
        throw new Error('TOTP digits 必须是 6–8 之间的整数');
      }
      digits = parsedDigits;
    }
    const rawPeriod = url.searchParams.get('period');
    if (rawPeriod) {
      const parsedPeriod = Number(rawPeriod);
      if (!Number.isInteger(parsedPeriod) || parsedPeriod < 5 || parsedPeriod > 300) {
        throw new Error('TOTP period 无效');
      }
      period = parsedPeriod;
    }
    const rawAlgo = (url.searchParams.get('algorithm') || 'SHA1').toUpperCase();
    if (!SUPPORTED_ALGORITHMS[rawAlgo]) {
      throw new Error(`不支持的 TOTP 算法：${rawAlgo}`);
    }
    algorithm = SUPPORTED_ALGORITHMS[rawAlgo];
  }

  const normalizedSecret = secret.replace(/[\s-]+/g, '').replace(/=+$/g, '').toUpperCase();
  if (!normalizedSecret || normalizedSecret.length < 8) {
    throw new Error('2FA Base32 密钥长度过短');
  }
  const key = decodeBase32(normalizedSecret);
  return { secret: normalizedSecret, key, digits, period, algorithm };
}

export function decodeBase32(input) {
  const clean = String(input || '').replace(/[\s-]+/g, '').replace(/=+$/g, '').toUpperCase();
  if (!clean) throw new Error('Base32 密钥为空');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (let i = 0; i < clean.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) {
      throw new Error(`2FA 密钥包含非法 Base32 字符「${clean[i]}」`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (bytes.length === 0) throw new Error('2FA 密钥解码后为空');
  return Buffer.from(bytes);
}

export function generateTotp(raw, { nowMs = Date.now() } = {}) {
  const { key, digits, period, algorithm } = typeof raw === 'object' && raw?.key
    ? raw
    : parseTotpInput(raw);
  const epochSec = Math.floor(nowMs / 1000);
  const step = Math.floor(epochSec / period);
  const remainingSeconds = period - (epochSec % period);

  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac(algorithm, key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  const mod = 10 ** digits;
  const code = String(binary % mod).padStart(digits, '0');
  return { code, remainingSeconds, period, step, digits };
}

export function validateTotpSecret(raw) {
  if (raw == null || String(raw).trim() === '') return { ok: true, empty: true };
  try {
    const parsed = parseTotpInput(String(raw));
    const current = generateTotp(parsed);
    return { ok: true, empty: false, secret: parsed.secret, ...current };
  } catch (err) {
    return { ok: false, empty: false, error: err?.message || '2FA 密钥无效' };
  }
}

// 若当前 TOTP 剩余有效期不足 minRemainingSeconds 秒，等待进入下一时间窗口再生成，防止提交瞬间过期。
export async function waitForFreshTotp(raw, { minRemainingSeconds = 4, signal = null, nowFn = Date.now } = {}) {
  const parsed = parseTotpInput(raw);
  let current = generateTotp(parsed, { nowMs: nowFn() });
  if (current.remainingSeconds < minRemainingSeconds) {
    const waitMs = (current.remainingSeconds + 1) * 1000;
    await sleepAbortable(waitMs, signal);
    current = generateTotp(parsed, { nowMs: nowFn() });
  }
  return current;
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
