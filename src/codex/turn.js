// 在一个 app-server 上跑一次"临时线程 + 单个回合"，把流式事件回调出去。
// 每个 API 请求都新建 ephemeral 线程：不落盘、互不串上下文。

// 模型产出的条目；其中第一条开始（对应上游 response.output_item.added）就是首字时间
const OUTPUT_ITEM_TYPES = new Set(['agentMessage', 'reasoning', 'webSearch', 'imageGeneration']);
// 首字前最长等待时间：避免 app-server 遇到上游过载静默重试 3-8 分钟占死并发槽位。
export const DEFAULT_FIRST_OUTPUT_TIMEOUT_MS = 90_000;
export const DEFAULT_MAX_PRE_OUTPUT_RETRIES = 2;
const IMMEDIATE_RETRY_FAIL_CODES = new Set([
  'usageLimitExceeded', 'sessionBudgetExceeded', 'rateLimitExceeded', 'unauthorized',
]);

export async function runTurn(client, {
  thread,
  existingThreadId = null,
  existingModel = null,
  previousTotalUsage = null,
  keepThreadOpen = false,
  input,
  turn,
  onEvent = () => {},
  signal,
  firstOutputTimeoutMs = DEFAULT_FIRST_OUTPUT_TIMEOUT_MS,
  maxPreOutputRetries = DEFAULT_MAX_PRE_OUTPUT_RETRIES,
}) {
  let threadId = existingThreadId;
  let resolvedModel = existingModel || thread?.model || null;
  if (!threadId) {
    const started = await client.request('thread/start', {
      ...thread,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      ephemeral: true,
    });
    threadId = started.thread.id;
    resolvedModel = started.model;
  }
  const result = {
    threadId,
    model: resolvedModel,
    usage: null,
    threadTotalUsage: previousTotalUsage,
    messages: [],
    reasonings: [],
    images: [],
    status: null,
    error: null,
    retryErrors: [],
  };
  const phases = new Map();
  const streamedReasonings = new Map();
  let outputStarted = false;
  let lastRetryError = null;
  onEvent({ type: 'started', model: resolvedModel });

  return new Promise((resolve, reject) => {
    let turnId = null;
    let settled = false;
    let firstOutputTimer = null;

    const clearFirstOutputTimer = () => {
      if (firstOutputTimer) {
        clearTimeout(firstOutputTimer);
        firstOutputTimer = null;
      }
    };

    const interruptTurn = () => {
      if (turnId) client.request('turn/interrupt', { threadId, turnId }).catch(() => {});
    };

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearFirstOutputTimer();
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
      // 仅在调用方明确要求复用且本回合正常完成时保留线程，其余情况立刻取消订阅释放资源。
      if (err || !keepThreadOpen) {
        client.request('thread/unsubscribe', { threadId }).catch(() => {});
      }
      if (err) reject(err);
      else resolve(result);
    };

    const onAbort = () => {
      interruptTurn();
      finish(Object.assign(new Error('客户端已断开'), { aborted: true, status: 499 }));
    };

    if (Number.isFinite(firstOutputTimeoutMs) && firstOutputTimeoutMs > 0) {
      firstOutputTimer = setTimeout(() => {
        if (settled || outputStarted) return;
        interruptTurn();
        if (lastRetryError) {
          finish(turnError(lastRetryError, 'failed'));
          return;
        }
        const secs = Math.max(1, Math.round(firstOutputTimeoutMs / 1000));
        finish(Object.assign(
          new Error(`Codex 回合等待首字超时（${secs}s）`),
          { status: 504, code: 'turn_first_output_timeout' },
        ));
      }, firstOutputTimeoutMs);
      firstOutputTimer.unref?.();
    }

    const unsubscribe = client.subscribeThread(threadId, (method, params) => {
      switch (method) {
        case 'turn/started':
          turnId ||= params?.turn?.id || null;
          break;
        case 'item/started':
          if (!outputStarted && OUTPUT_ITEM_TYPES.has(params.item?.type)) {
            outputStarted = true;
            clearFirstOutputTimer();
            onEvent({ type: 'output_started' });
          }
          if (params.item?.type === 'agentMessage') phases.set(params.item.id, params.item.phase);
          if (params.item?.type === 'imageGeneration') onEvent({ type: 'image_started', itemId: params.item.id });
          if (params.item?.type === 'webSearch') onEvent({ type: 'search_started', itemId: params.item.id });
          break;
        case 'item/agentMessage/delta': {
          // commentary 是模型的中间说明，归到 reasoning，不算正式回复。
          const type = phases.get(params.itemId) === 'commentary' ? 'reasoning' : 'text';
          onEvent({ type, delta: params.delta, itemId: params.itemId });
          break;
        }
        case 'item/reasoning/summaryPartAdded':
          onEvent({ type: 'reasoning_part', itemId: params.itemId, summaryIndex: params.summaryIndex ?? 0 });
          break;
        case 'item/reasoning/summaryTextDelta': {
          const idx = params.summaryIndex ?? 0;
          let parts = streamedReasonings.get(params.itemId);
          if (!parts) streamedReasonings.set(params.itemId, (parts = []));
          parts[idx] = (parts[idx] || '') + (params.delta || '');
          onEvent({ type: 'reasoning', delta: params.delta, itemId: params.itemId, summaryIndex: idx });
          break;
        }
        case 'item/reasoning/textDelta': {
          const idx = params.contentIndex ?? 0;
          let parts = streamedReasonings.get(`${params.itemId}:content`);
          if (!parts) streamedReasonings.set(`${params.itemId}:content`, (parts = []));
          parts[idx] = (parts[idx] || '') + (params.delta || '');
          onEvent({ type: 'reasoning_text', delta: params.delta, itemId: params.itemId, contentIndex: idx });
          break;
        }
        case 'item/completed':
          if (params.item?.type === 'agentMessage') {
            result.messages.push({ text: params.item.text, phase: params.item.phase });
            onEvent({
              type: 'item_done',
              itemId: params.item.id,
              kind: params.item.phase === 'commentary' ? 'reasoning' : 'text',
              text: params.item.text,
            });
          } else if (params.item?.type === 'reasoning') {
            const summary = Array.isArray(params.item.summary) && params.item.summary.length
              ? params.item.summary
              : (streamedReasonings.get(params.item.id) || []).filter(Boolean);
            const content = Array.isArray(params.item.content) && params.item.content.length
              ? params.item.content
              : (streamedReasonings.get(`${params.item.id}:content`) || []).filter(Boolean);
            if (summary.length || content.length) result.reasonings.push({ summary, content });
            streamedReasonings.delete(params.item.id);
            streamedReasonings.delete(`${params.item.id}:content`);
            onEvent({ type: 'item_done', itemId: params.item.id, kind: 'reasoning', summary, content });
          } else if (params.item?.type === 'webSearch') {
            onEvent({ type: 'search', item: params.item });
          } else if (params.item?.type === 'imageGeneration') {
            // 内置 image_gen.imagegen 工具的结果：新版本可能只给 fileId（附件引用）而不内嵌 base64，
            // 但图片总会落盘到 CODEX_HOME/generated_images（app-server/src/extensions.rs），savedPath 指向它。
            const image = {
              id: params.item.id,
              status: params.item.status,
              revisedPrompt: params.item.revisedPrompt,
              b64: params.item.result || null,
              fileId: params.item.fileId || null,
              savedPath: params.item.savedPath || null,
              failure: params.item.failure || null,
            };
            result.images.push(image);
            onEvent({ type: 'image', image });
          }
          break;
        case 'thread/tokenUsage/updated': {
          // 复用已有线程时 total 是整条线程的累计用量，按与上一回合累计值的差计算本回合增量。
          const total = params.tokenUsage?.total || null;
          result.threadTotalUsage = total;
          result.usage = previousTotalUsage ? diffTokenUsage(total, previousTotalUsage, params.tokenUsage?.last) : total;
          onEvent({ type: 'usage', usage: result.usage });
          break;
        }
        case 'error':
          if (params.willRetry) {
            lastRetryError = params.error || { message: 'Codex 上游正在重试' };
            const retryErr = turnError(lastRetryError, 'failed');
            const summary = {
              attempt: result.retryErrors.length + 1,
              code: retryErr.code,
              status: retryErr.status,
              message: String(retryErr.message || '').slice(0, 200),
            };
            result.retryErrors.push(summary);
            onEvent({ type: 'retry_error', ...summary, error: lastRetryError });
            // 首字之前如果已经触发明确限额/认证错误，或连续重试达到上限（常见于 503 serverOverloaded 循环），
            // 立即中断本回合把错误交回 failover.js 换空闲健康账号并触发冷却，避免占死并发槽位。
            if (!outputStarted && (
              IMMEDIATE_RETRY_FAIL_CODES.has(retryErr.code)
              || (Number.isFinite(maxPreOutputRetries) && maxPreOutputRetries > 0 && result.retryErrors.length >= maxPreOutputRetries)
            )) {
              interruptTurn();
              finish(retryErr);
            }
          } else {
            result.error = params.error;
          }
          break;
        case 'turn/completed':
          result.status = params.turn.status;
          if (params.turn.error) result.error = params.turn.error;
          if (result.status === 'completed') finish();
          else finish(turnError(result.error, result.status));
          break;
        case 'process/exited':
          finish(params.error);
          break;
      }
    });

    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort);

    client
      .request('turn/start', { threadId, input, ...turn })
      .then((r) => {
        turnId = r.turn.id;
        if (settled && signal?.aborted) {
          client.request('turn/interrupt', { threadId, turnId }).catch(() => {});
        }
      })
      .catch((err) => finish(err));
  });
}

function diffTokenUsage(total, previous, fallbackLast) {
  if (!total || !previous) return total || fallbackLast || null;
  const delta = (key) => {
    const cur = total[key];
    const prev = previous[key];
    if (typeof cur !== 'number' || typeof prev !== 'number') return cur ?? 0;
    return cur - prev;
  };
  const inputTokens = delta('inputTokens');
  const outputTokens = delta('outputTokens');
  const cachedInputTokens = delta('cachedInputTokens');
  const reasoningOutputTokens = delta('reasoningOutputTokens');
  const totalTokens = delta('totalTokens');
  if (inputTokens < 0 || outputTokens < 0 || cachedInputTokens < 0 || reasoningOutputTokens < 0 || totalTokens < 0) {
    return fallbackLast || total;
  }
  return { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens };
}

// 回合最终文本：partial_answer（稳定的回答片段）和 final_answer 都是正式回答，commentary 是中间说明。
// 没有标注 phase 的旧模型，拼接所有非 commentary 消息。
export function finalText(messages) {
  const answers = messages.filter((m) => m.phase === 'final_answer' || m.phase === 'partial_answer');
  const picked = answers.length ? answers : messages.filter((m) => m.phase !== 'commentary');
  return picked.map((m) => m.text).join('\n\n');
}

// 非流式对话的完整推理文本：包含 reasoning 条目的 summary/content 与模型的 commentary 中间说明。
export function finalReasoning(result) {
  const blocks = [];
  for (const r of result?.reasonings || []) {
    const parts = r.summary?.length ? r.summary : (r.content || []);
    for (const p of parts) {
      if (p) blocks.push(p);
    }
  }
  for (const m of result?.messages || []) {
    if (m.phase === 'commentary' && m.text) blocks.push(m.text);
  }
  return blocks.join('\n\n');
}

const ERROR_STATUS = {
  usageLimitExceeded: 429,
  sessionBudgetExceeded: 429,
  rateLimitExceeded: 429,
  serverOverloaded: 503,
  flexUnavailable: 503,
  modelNotFound: 404,
  contextWindowExceeded: 400,
  badRequest: 400,
  // 上游登录失效不是调用方 API Key 的问题，返回 503 提示去后台重新登录。
  unauthorized: 503,
  cyberPolicy: 400,
  bioPolicy: 400,
  misalignmentPolicyViolation: 400,
  tooManyDenials: 400,
};

function turnError(error, status) {
  const info = error?.codexErrorInfo;
  const code = typeof info === 'string' ? info : info ? Object.keys(info)[0] : status;
  const err = new Error(error?.message || `Codex 回合结束状态：${status}`);
  err.status = ERROR_STATUS[code] || 502;
  err.code = code;
  if (error?.additionalDetails) err.details = error.additionalDetails;
  return err;
}
