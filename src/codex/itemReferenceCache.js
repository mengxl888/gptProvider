// Responses API item_reference 透明兼容缓存：
// ChatGPT Codex 后端强制 store=false（不持久化历史 item），但部分下游客户端（如默认配置下的 Vercel AI SDK @ai-sdk/openai）
// 会在模型返回 reasoning（rs_...）/ message（msg_...）后，于下一轮将历史条目缩写为 { type: "item_reference", id: "..." }。
// 网关按 API Key 隔离在内存中短期缓存上游返回的完整输出项，收到 item_reference 时自动还原为无状态内联条目；
// 对不含 encrypted_content 的 reasoning 引用安全剔除，使客户端无需改动即可完成多轮工具调用与对话。

import { httpError } from './accounts.js';

export const OUTPUT_ITEM_TTL_MS = 6 * 3600_000;
export const OUTPUT_ITEM_MAX_ENTRIES = 4000;
export const OUTPUT_ITEM_MAX_ITEM_BYTES = 512 * 1024;
export const OUTPUT_ITEM_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

function sanitizeMessageContent(content) {
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    if (!part || typeof part !== 'object') return part;
    if (part.type === 'output_text') {
      return { type: 'output_text', text: typeof part.text === 'string' ? part.text : String(part.text ?? '') };
    }
    if (part.type === 'refusal') {
      return { type: 'refusal', refusal: typeof part.refusal === 'string' ? part.refusal : String(part.refusal ?? '') };
    }
    return structuredClone(part);
  });
}

// 将上游响应里的 output item 归一化为 store=false 可安全回传的 input item（去掉服务端存储 ID 与终态 status）。
export function toStatelessInputEntry(rawItem) {
  if (!rawItem || typeof rawItem !== 'object' || typeof rawItem.id !== 'string' || !rawItem.id.trim()) {
    return null;
  }
  const type = rawItem.type;
  if (typeof type !== 'string' || !type) return null;

  if (type === 'reasoning') {
    if (typeof rawItem.encrypted_content === 'string' && rawItem.encrypted_content.length > 0) {
      return {
        kind: 'item',
        item: {
          type: 'reasoning',
          summary: Array.isArray(rawItem.summary) ? structuredClone(rawItem.summary) : [],
          ...(Array.isArray(rawItem.content) ? { content: structuredClone(rawItem.content) } : {}),
          encrypted_content: rawItem.encrypted_content,
        },
      };
    }
    // 未带 encrypted_content 的 reasoning 无法在 store=false 模式下回传；记住其 ID 以便后续静默剔除。
    return { kind: 'drop_unencrypted_reasoning' };
  }

  if (type === 'message') {
    return {
      kind: 'item',
      item: {
        type: 'message',
        role: typeof rawItem.role === 'string' && rawItem.role ? rawItem.role : 'assistant',
        ...(typeof rawItem.phase === 'string' && rawItem.phase ? { phase: rawItem.phase } : {}),
        content: sanitizeMessageContent(rawItem.content ?? []),
      },
    };
  }

  if (type === 'function_call') {
    return {
      kind: 'item',
      item: {
        type: 'function_call',
        call_id: rawItem.call_id,
        name: rawItem.name,
        arguments: typeof rawItem.arguments === 'string' ? rawItem.arguments : JSON.stringify(rawItem.arguments ?? {}),
      },
    };
  }

  if (type === 'custom_tool_call') {
    return {
      kind: 'item',
      item: {
        type: 'custom_tool_call',
        call_id: rawItem.call_id,
        name: rawItem.name,
        input: typeof rawItem.input === 'string' ? rawItem.input : JSON.stringify(rawItem.input ?? ''),
      },
    };
  }

  const { id: _id, status: _status, ...rest } = rawItem;
  return { kind: 'item', item: structuredClone(rest) };
}

export class ItemReferenceCache {
  #entries = new Map();
  #totalBytes = 0;
  #ttlMs;
  #maxEntries;
  #maxItemBytes;
  #maxTotalBytes;

  constructor({
    ttlMs = OUTPUT_ITEM_TTL_MS,
    maxEntries = OUTPUT_ITEM_MAX_ENTRIES,
    maxItemBytes = OUTPUT_ITEM_MAX_ITEM_BYTES,
    maxTotalBytes = OUTPUT_ITEM_MAX_TOTAL_BYTES,
  } = {}) {
    this.#ttlMs = ttlMs;
    this.#maxEntries = maxEntries;
    this.#maxItemBytes = maxItemBytes;
    this.#maxTotalBytes = maxTotalBytes;
  }

  get size() {
    return this.#entries.size;
  }

  #key(scopeKey, itemId) {
    return `${scopeKey || 'anon'}\0${itemId}`;
  }

  #delete(key) {
    const existing = this.#entries.get(key);
    if (!existing) return;
    this.#entries.delete(key);
    this.#totalBytes = Math.max(0, this.#totalBytes - existing.bytes);
  }

  #prune(now) {
    for (const [key, entry] of this.#entries) {
      if (now - entry.at <= this.#ttlMs) break;
      this.#delete(key);
    }
    while (this.#entries.size > this.#maxEntries || this.#totalBytes > this.#maxTotalBytes) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.#delete(oldestKey);
    }
  }

  remember(scopeKey, items, now = Date.now()) {
    if (!items) return 0;
    let stored = 0;
    for (const raw of items) {
      const entry = toStatelessInputEntry(raw);
      if (!entry) continue;
      const bytes = entry.kind === 'item' ? Buffer.byteLength(JSON.stringify(entry.item), 'utf8') : 64;
      if (bytes > this.#maxItemBytes) continue;
      const key = this.#key(scopeKey, raw.id.trim());
      this.#delete(key);
      this.#entries.set(key, { ...entry, bytes, at: now });
      this.#totalBytes += bytes;
      stored++;
    }
    if (stored > 0) this.#prune(now);
    return stored;
  }

  #lookup(scopeKey, itemId, now) {
    if (typeof itemId !== 'string' || !itemId.trim()) return null;
    const key = this.#key(scopeKey, itemId.trim());
    const entry = this.#entries.get(key);
    if (!entry) return null;
    if (now - entry.at > this.#ttlMs) {
      this.#delete(key);
      return null;
    }
    // 活跃长对话每轮都会重复引用早期历史项，命中时刷新 LRU 位置与时间戳，防止中途被淘汰。
    this.#entries.delete(key);
    entry.at = now;
    this.#entries.set(key, entry);
    return entry;
  }

  // 解析 input 中的 item_reference（以及 store=false 下不可回传的无加密 reasoning）：
  // - 命中缓存的 message / function_call / custom_tool_call / 加密 reasoning：原地展开为完整无状态条目；
  // - 未带 encrypted_content 的 reasoning 引用（或缓存未命中的 rs_* / msg_*）：安全剔除，避免 404 Item not found；
  // - 缓存未命中的其他 item_reference（例如未缓存的 tool call）：若 rejectUnknownNonOptional=true，直接报 400 明确提示。
  resolveInput(scopeKey, input, {
    allowEncryptedReasoning = true,
    stripUnencryptedReasoning = true,
    rejectUnknownNonOptional = true,
    now = Date.now(),
  } = {}) {
    if (!Array.isArray(input) || input.length === 0) {
      return { input, changed: false, stats: null };
    }
    let needsTransform = false;
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'item_reference') {
        needsTransform = true;
        break;
      }
      if (stripUnencryptedReasoning && item.type === 'reasoning'
        && !(typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0)) {
        needsTransform = true;
        break;
      }
    }
    if (!needsTransform) return { input, changed: false, stats: null };

    const out = [];
    const stats = { expanded: 0, droppedReasoning: 0, droppedMissing: 0, strippedInlineReasoning: 0 };
    for (const item of input) {
      if (!item || typeof item !== 'object') {
        out.push(item);
        continue;
      }
      if (item.type === 'reasoning' && stripUnencryptedReasoning
        && !(typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0)) {
        stats.strippedInlineReasoning++;
        continue;
      }
      if (item.type !== 'item_reference') {
        out.push(item);
        continue;
      }
      const refId = typeof item.id === 'string' ? item.id.trim() : '';
      const cached = this.#lookup(scopeKey, refId, now);
      if (cached) {
        if (cached.kind === 'drop_unencrypted_reasoning') {
          stats.droppedReasoning++;
          continue;
        }
        if (cached.item.type === 'reasoning' && !allowEncryptedReasoning) {
          stats.droppedReasoning++;
          continue;
        }
        out.push(structuredClone(cached.item));
        stats.expanded++;
        continue;
      }
      // 缓存未命中（如网关重启或升级前的在途会话）：rs_ 推理项与 msg_ 历史消息可安全略过以保住对话连续性。
      if (/^rs_/i.test(refId)) {
        stats.droppedReasoning++;
        continue;
      }
      if (/^msg_/i.test(refId)) {
        stats.droppedMissing++;
        continue;
      }
      if (rejectUnknownNonOptional) {
        throw httpError(
          400,
          `未找到引用的历史条目（item_reference: ${refId || 'unknown'}）。Codex 账号通道不支持服务端存储（store: false），请确保客户端在 input 中回传完整历史，或设置 store: false。`,
          'stored_item_reference_unsupported',
        );
      }
      stats.droppedMissing++;
    }
    return { input: out, changed: true, stats };
  }
}
