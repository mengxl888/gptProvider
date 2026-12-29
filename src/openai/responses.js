// OpenAI Responses API（POST /v1/responses）↔ Codex app-server 回合。
// 支持：文本/图片输入、instructions、多轮（input 数组或 previous_response_id）、流式事件、推理摘要、
// text.format（json_schema / json_object），以及服务端内置工具 image_generation、web_search。
// 客户端自定义工具及其历史项走原生 Responses 转发；其余请求在这里做对话/生图转换。

import crypto from 'node:crypto';

import { affinityKey } from '../codex/accountPicker.js';
import { httpError } from '../codex/accounts.js';
import { finalText, runTurn } from '../codex/turn.js';
import { DeferredStream, canRetryStream, formatDownstreamError, sendJson } from '../http.js';
import { IMAGE_CHAT_INSTRUCTIONS, NO_IMAGE_INSTRUCTIONS, buildPrompt } from './chat.js';
import { IMAGE_MODEL_ID, isImageModel } from './images.js';
import { PREAMBLE_EVENTS, canUseNativeResponses, codexClientMeta, needsNativeResponses, subagentLimitExempt } from '../codex/responsesProxy.js';
import { turnServiceTier } from '../codex/serviceTier.js';

const HOSTED_TOOLS = new Set(['image_generation', 'web_search', 'web_search_preview']);
// 历史里已经产生过的输出项，转成对话记录时跳过即可
const SKIPPED_INPUT_ITEMS = new Set(['reasoning', 'image_generation_call', 'web_search_call']);
const REASONING_SUMMARIES = new Set(['auto', 'concise', 'detailed', 'none']);

// previous_response_id 用的对话记录，只存在内存里（重启后失效）。
const HISTORY_TTL_MS = 6 * 3600_000;
const HISTORY_MAX = 500;
const HISTORY_ENTRY_MAX_BYTES = 2 * 1024 * 1024;
const KEEP_ALIVE_MS = 5_000;
const history = new Map();

export async function handleResponses(req, res, body, ctx) {
  const meta = codexClientMeta(req.headers, body);
  // 客户端标记是自报的，只给管理员明确授权的 Key 使用。
  const limitExempt = subagentLimitExempt(req, body);
  if (needsNativeResponses(body, req.headers)) return ctx.accountResponses.handle(req, res, body, { limitExempt, clientMeta: meta });
  if (ctx.accountResponses && canUseNativeResponses(body)) {
    return ctx.accountResponses.handle(req, res, body, {
      limitExempt,
      clientMeta: meta,
      plainCompat: true,
      onCompleted: body.store === false ? undefined : (response) => rememberNativeResponse(body, response),
    });
  }
  const { accounts, store, images } = ctx;
  req.log?.request({ model: body.model, stream: body.stream });
  if (body.background) throw httpError(400, '不支持 background 模式', 'unsupported_parameter');
  const tools = hostedTools(body.tools);
  const previousEntry = body.previous_response_id ? loadHistoryEntry(body.previous_response_id) : null;
  const incomingMessages = inputToMessages(body.input);
  const messages = [...(previousEntry?.messages || []), ...incomingMessages];

  const imageMode = isImageModel(body.model);
  const imageGeneration = imageMode || tools.imageGeneration;
  // 若上一轮走的是原生 WS v2（没有 app-server 线程），且本轮也不需要生图/联网工具，继续通过原生 WS v2 转发完整历史。
  if (ctx.accountResponses && previousEntry && !previousEntry.thread && !imageGeneration && !tools.webSearch
    && body.conversation == null && body.prompt == null) {
    const expandedBody = { ...body, previous_response_id: undefined, input: messagesToNativeInput(messages) };
    return ctx.accountResponses.handle(req, res, expandedBody, {
      limitExempt,
      clientMeta: meta,
      plainCompat: true,
      onCompleted: body.store === false ? undefined : (response) => rememberNativeMessages(messages, response),
    });
  }
  const requestAffinity = affinityKey(body, req.headers) || previousEntry?.thread?.affinityKey || null;
  const requestedModel = (imageMode ? null : body.model) || store?.data?.settings?.defaultModel || null;
  const { account, client } = await accounts.pickClient({
    needsImage: imageGeneration,
    limitExempt,
    affinityKey: requestAffinity,
    model: requestedModel,
    retry: req.accountRetry,
    req,
    res,
  });
  req.log?.account(account);
  if (imageGeneration && !accounts.supportsImageGeneration(account)) {
    throw httpError(403, 'Free 套餐的账号不能使用 Codex 生图', 'image_generation_unavailable');
  }
  const format = body.text?.format;
  const fullPrompt = buildPrompt({
    messages: body.instructions ? [{ role: 'developer', content: body.instructions }, ...messages] : messages,
    response_format: format?.type === 'json_object' ? { type: 'json_object' } : undefined,
  });
  const fullDeveloperInstructions = [
    imageMode ? IMAGE_CHAT_INSTRUCTIONS : imageGeneration ? null : NO_IMAGE_INSTRUCTIONS,
    fullPrompt.developerInstructions,
  ]
    .filter(Boolean)
    .join('\n\n') || null;

  const settings = store.data.settings;
  const model = (imageMode ? null : body.model) || settings.defaultModel || null;
  const turnOptions = {};
  if (body.reasoning?.effort) turnOptions.effort = body.reasoning.effort;
  if (REASONING_SUMMARIES.has(body.reasoning?.summary)) turnOptions.summary = body.reasoning.summary;
  if (format?.type === 'json_schema' && format.schema) turnOptions.outputSchema = format.schema;
  const serviceTier = turnServiceTier(body, settings.serviceTierMode);
  if (serviceTier) turnOptions.serviceTierForTurn = serviceTier;
  req.log?.request({ model: body.model || settings.defaultModel, stream: body.stream, serviceTier: serviceTier ?? 'default' });

  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) abort.abort();
  });

  const codexImagesDir = accounts.generatedImagesDir(account.id);
  const saveImage = (image) =>
    images.save(image, { prompt: lastUserText(messages), source: 'chat', accountId: account.id, codexImagesDir });
  const builder = new ResponseBuilder({ body, model: imageMode ? IMAGE_MODEL_ID : model, saveImage });

  // previous_response_id 续聊优先复用原 app-server 线程（官方多轮会话路由与服务端缓存），
  // 仅当账号、进程、模型、工具和指令一致且线程空闲时复用；否则回退到新建线程并带上完整历史。
  const priorThread = previousEntry?.thread || null;
  let reusedThread = null;
  let turnInput = fullPrompt.input;
  if (priorThread && !priorThread.busy && priorThread.accountId === account.id
    && priorThread.client === client && !client.exited
    && priorThread.imageGeneration === imageGeneration
    && priorThread.webSearch === tools.webSearch
    && (!model || model === priorThread.model)
    && fullDeveloperInstructions === priorThread.developerInstructions
    && incomingMessages.some((m) => m.role !== 'system' && m.role !== 'developer')) {
    try {
      const deltaPrompt = buildPrompt({
        messages: body.instructions ? [{ role: 'developer', content: body.instructions }, ...incomingMessages] : incomingMessages,
        response_format: format?.type === 'json_object' ? { type: 'json_object' } : undefined,
      });
      if (deltaPrompt.input.length > 0) {
        reusedThread = priorThread;
        reusedThread.busy = true;
        turnInput = deltaPrompt.input;
      }
    } catch {}
  }

  const keepThreadOpen = body.store !== false;
  const channelDiag = { mode: 'app-server', reusedThread: Boolean(reusedThread) };
  req.log?.diag?.({ channel: channelDiag });
  const turnArgs = {
    thread: {
      model,
      developerInstructions: fullDeveloperInstructions,
      // Responses 的语义：只有请求里带了对应工具才允许生图 / 联网搜索
      config: { 'features.image_generation': imageGeneration, web_search: tools.webSearch ? 'live' : 'disabled' },
    },
    ...(reusedThread ? {
      existingThreadId: reusedThread.threadId,
      existingModel: reusedThread.model,
      previousTotalUsage: reusedThread.totalUsage,
    } : {}),
    keepThreadOpen,
    input: turnInput,
    turn: turnOptions,
    signal: abort.signal,
    ...(imageGeneration ? { firstOutputTimeoutMs: 120_000 } : {}),
  };

  // 事件处理里有异步的图片保存，排进同一个队列保证输出顺序
  let queue = Promise.resolve();
  const onEvent = (event) => {
    // Persist cumulative observations immediately: failed/aborted turns reject
    // without returning runTurn's result, and must not lose consumed tokens.
    if (event.type === 'started') req.log?.resolvedModel(event.model);
    if (event.type === 'output_started') req.log?.firstToken?.();
    if (event.type === 'usage') req.log?.usage(event.usage);
    if (event.type === 'retry_error') {
      channelDiag.retries = [...(channelDiag.retries || []), { attempt: event.attempt, code: event.code, status: event.status, message: event.message }].slice(-5);
      req.log?.diag?.({ channel: { ...channelDiag } });
    }
    queue = queue.then(() => builder.handle(event)).catch(() => {});
  };
  const releaseReusedOnFailure = () => {
    if (!reusedThread) return;
    reusedThread.busy = false;
    if (previousEntry?.thread === reusedThread) previousEntry.thread = null;
  };
  const remember = (result) => {
    if (reusedThread) {
      reusedThread.busy = false;
      if (previousEntry?.thread === reusedThread) previousEntry.thread = null;
    }
    if (body.store === false) return;
    const turns = messages.filter((m) => m.role !== 'system' && m.role !== 'developer');
    const threadHandle = result.threadId && !client.exited ? {
      threadId: result.threadId,
      accountId: account.id,
      client,
      model: result.model || model,
      imageGeneration,
      webSearch: tools.webSearch,
      developerInstructions: fullDeveloperInstructions,
      totalUsage: result.threadTotalUsage ?? result.usage ?? null,
      affinityKey: requestAffinity || result.threadId,
      busy: false,
    } : null;
    saveHistory(builder.response.id, [...turns, { role: 'assistant', content: finalText(result.messages) }], threadHandle);
  };
  const logResult = (result) => {
    req.log?.resolvedModel(result.model);
    req.log?.usage(result.usage);
    if (builder.imageCount) req.log?.images(builder.imageCount);
  };

  if (!body.stream) {
    let result;
    try {
      result = await runTurn(client, { ...turnArgs, onEvent });
    } catch (err) {
      releaseReusedOnFailure();
      throw err;
    }
    await queue;
    builder.finish(result);
    logResult(result);
    remember(result);
    req.log?.responseId?.(builder.response.id);
    sendJson(res, 200, builder.response);
    return;
  }

  // 响应头等到第一段输出再发：在这之前失败，还能换账号或改用 API 上游重试
  const stream = new DeferredStream(res, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  }, { sseKind: 'responses' });
  let sequence = 0;
  builder.emit = (type, data) => {
    if (res.destroyed) return;
    if (data.response?.id) req.log?.responseId?.(data.response.id);
    const text = `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`;
    if (PREAMBLE_EVENTS.has(type)) stream.hold(text);
    else stream.write(text);
  };
  const keepAlive = setInterval(() => {
    // Keep the deferred failover window intact. Once headers are committed,
    // send comments often enough to prevent downstream idle timeouts.
    if (stream.committed && !res.destroyed) stream.writeComment(': keep-alive\n\n');
  }, KEEP_ALIVE_MS);
  builder.start();
  try {
    const result = await runTurn(client, { ...turnArgs, onEvent });
    await queue;
    builder.finish(result);
    logResult(result);
    remember(result);
  } catch (err) {
    releaseReusedOnFailure();
    if (err.aborted) {
      req.log?.fail(err);
      return;
    }
    await queue;
    // 还没输出任何内容：按普通错误抛出，交给 failover.js 换账号或改用 API 上游
    if (!stream.committed || (req.accountRetry && canRetryStream(res))) throw err;
    // 流式响应的状态码已经是 200，失败要单独记到日志里；发给下游的错误对 429/额度耗尽做非 429 改写
    req.log?.fail(err);
    builder.fail(formatDownstreamError(err));
  } finally {
    clearInterval(keepAlive);
    stream.close();
  }
  res.end();
}

// 按 Codex 事件逐步拼出 Responses 的 output，流式时同时发出对应事件。
class ResponseBuilder {
  constructor({ body, model, saveImage }) {
    this.saveImage = saveImage;
    this.emit = () => {};
    this.items = new Map(); // Codex 条目 id → 输出项状态
    this.imageCount = 0;
    this.response = {
      id: newId('resp'),
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      status: 'in_progress',
      error: null,
      incomplete_details: null,
      instructions: body.instructions ?? null,
      max_output_tokens: body.max_output_tokens ?? null,
      model,
      output: [],
      parallel_tool_calls: body.parallel_tool_calls ?? true,
      previous_response_id: body.previous_response_id ?? null,
      reasoning: { effort: body.reasoning?.effort ?? null, summary: body.reasoning?.summary ?? null },
      store: body.store ?? true,
      temperature: body.temperature ?? 1,
      text: { format: body.text?.format ?? { type: 'text' } },
      tool_choice: body.tool_choice ?? 'auto',
      tools: body.tools ?? [],
      top_p: body.top_p ?? 1,
      truncation: body.truncation ?? 'disabled',
      usage: null,
      user: body.user ?? null,
      metadata: body.metadata ?? {},
    };
  }

  start() {
    this.emit('response.created', { response: this.snapshot() });
    this.emit('response.in_progress', { response: this.snapshot() });
  }

  async handle(event) {
    switch (event.type) {
      case 'started':
        if (this.response.model !== IMAGE_MODEL_ID) this.response.model = event.model || this.response.model;
        break;
      case 'text':
        this.textDelta(event.itemId, event.delta);
        break;
      case 'reasoning_part':
        this.reasoningSummaryPart(event.itemId, event.summaryIndex ?? 0);
        break;
      case 'reasoning':
        this.reasoningDelta(event.itemId, event.delta, event.summaryIndex ?? 0);
        break;
      case 'reasoning_text':
        this.reasoningContentDelta(event.itemId, event.delta, event.contentIndex ?? 0);
        break;
      case 'item_done':
        this.closeItem(event.itemId, event.text, event.summary, event.content);
        break;
      case 'search_started':
        this.searchStarted(event.itemId);
        break;
      case 'search':
        this.searchDone(event.item);
        break;
      case 'image_started':
        this.imageStarted(event.itemId);
        break;
      case 'image':
        await this.imageDone(event.image);
        break;
    }
  }

  #add(codexId, item, state) {
    const outputIndex = this.response.output.length;
    this.response.output.push(item);
    const entry = { item, outputIndex, open: true, text: '', ...state };
    this.items.set(codexId, entry);
    this.emit('response.output_item.added', { output_index: outputIndex, item: structuredClone(item) });
    return entry;
  }

  textDelta(codexId, delta) {
    let entry = this.items.get(codexId);
    if (!entry) {
      entry = this.#add(codexId, { id: newId('msg'), type: 'message', status: 'in_progress', role: 'assistant', content: [] }, { kind: 'text' });
      this.emit('response.content_part.added', {
        item_id: entry.item.id,
        output_index: entry.outputIndex,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      });
    }
    entry.text += delta;
    this.emit('response.output_text.delta', { item_id: entry.item.id, output_index: entry.outputIndex, content_index: 0, delta });
  }

  #ensureReasoningEntry(codexId) {
    let entry = this.items.get(codexId);
    if (!entry) {
      entry = this.#add(codexId, { id: newId('rs'), type: 'reasoning', summary: [] }, {
        kind: 'reasoning',
        summaryParts: new Map(),
        activeSummaryIndex: null,
        contentParts: new Map(),
        activeContentIndex: null,
      });
    }
    return entry;
  }

  #closeSummaryPart(entry, index) {
    if (index == null || !entry.summaryParts?.has(index)) return;
    const partState = entry.summaryParts.get(index);
    if (partState.closed) return;
    partState.closed = true;
    const ids = { item_id: entry.item.id, output_index: entry.outputIndex };
    const part = { type: 'summary_text', text: partState.text };
    this.emit('response.reasoning_summary_text.done', { ...ids, summary_index: index, text: partState.text });
    this.emit('response.reasoning_summary_part.done', { ...ids, summary_index: index, part });
    entry.item.summary[index] = part;
  }

  reasoningSummaryPart(codexId, summaryIndex = 0) {
    const entry = this.#ensureReasoningEntry(codexId);
    if (entry.summaryParts.has(summaryIndex)) return entry;
    if (entry.activeSummaryIndex != null && entry.activeSummaryIndex !== summaryIndex) {
      this.#closeSummaryPart(entry, entry.activeSummaryIndex);
    }
    entry.activeSummaryIndex = summaryIndex;
    entry.summaryParts.set(summaryIndex, { text: '', closed: false });
    this.emit('response.reasoning_summary_part.added', {
      item_id: entry.item.id,
      output_index: entry.outputIndex,
      summary_index: summaryIndex,
      part: { type: 'summary_text', text: '' },
    });
    return entry;
  }

  reasoningDelta(codexId, delta, summaryIndex = 0) {
    const entry = this.reasoningSummaryPart(codexId, summaryIndex);
    const partState = entry.summaryParts.get(summaryIndex);
    partState.text += delta;
    entry.text += delta;
    this.emit('response.reasoning_summary_text.delta', {
      item_id: entry.item.id,
      output_index: entry.outputIndex,
      summary_index: summaryIndex,
      delta,
    });
  }

  reasoningContentDelta(codexId, delta, contentIndex = 0) {
    const entry = this.#ensureReasoningEntry(codexId);
    let partState = entry.contentParts.get(contentIndex);
    if (!partState) {
      partState = { text: '', closed: false };
      entry.contentParts.set(contentIndex, partState);
    }
    entry.activeContentIndex = contentIndex;
    partState.text += delta;
    this.emit('response.reasoning_text.delta', {
      item_id: entry.item.id,
      output_index: entry.outputIndex,
      content_index: contentIndex,
      delta,
    });
  }

  closeItem(codexId, fullText, fullSummary, fullContent) {
    let entry = this.items.get(codexId);
    // 推理条目没有收到增量事件、直接以 item/completed 给出完整 summary/content 时，补齐条目和事件
    if (!entry && (Array.isArray(fullSummary) && fullSummary.length || Array.isArray(fullContent) && fullContent.length)) {
      entry = this.#ensureReasoningEntry(codexId);
    }
    if (!entry?.open || (entry.kind !== 'text' && entry.kind !== 'reasoning')) return;
    entry.open = false;
    const text = fullText ?? entry.text;
    const ids = { item_id: entry.item.id, output_index: entry.outputIndex };
    if (entry.kind === 'text') {
      const part = { type: 'output_text', text, annotations: [] };
      this.emit('response.output_text.done', { ...ids, content_index: 0, text });
      this.emit('response.content_part.done', { ...ids, content_index: 0, part });
      Object.assign(entry.item, { status: 'completed', content: [part] });
    } else {
      if (entry.summaryParts?.size) {
        for (const [idx] of [...entry.summaryParts.entries()].sort(([a], [b]) => a - b)) {
          if (Array.isArray(fullSummary) && typeof fullSummary[idx] === 'string' && !entry.summaryParts.get(idx).text) {
            entry.summaryParts.get(idx).text = fullSummary[idx];
          }
          this.#closeSummaryPart(entry, idx);
        }
        entry.item.summary = entry.item.summary.filter(Boolean);
      } else if (Array.isArray(fullSummary) && fullSummary.length) {
        fullSummary.forEach((s, idx) => {
          const part = { type: 'summary_text', text: s };
          this.emit('response.reasoning_summary_part.added', { ...ids, summary_index: idx, part: { type: 'summary_text', text: '' } });
          if (s) this.emit('response.reasoning_summary_text.delta', { ...ids, summary_index: idx, delta: s });
          this.emit('response.reasoning_summary_text.done', { ...ids, summary_index: idx, text: s });
          this.emit('response.reasoning_summary_part.done', { ...ids, summary_index: idx, part });
          entry.item.summary.push(part);
        });
      } else if (fullText != null) {
        // commentary 助手消息归为单段 reasoning summary
        const part = { type: 'summary_text', text };
        this.emit('response.reasoning_summary_text.done', { ...ids, summary_index: 0, text });
        this.emit('response.reasoning_summary_part.done', { ...ids, summary_index: 0, part });
        entry.item.summary = [part];
      }
      if (entry.contentParts?.size) {
        const contentOut = [];
        for (const [idx, partState] of [...entry.contentParts.entries()].sort(([a], [b]) => a - b)) {
          if (!partState.closed) {
            partState.closed = true;
            this.emit('response.reasoning_text.done', { ...ids, content_index: idx, text: partState.text });
          }
          contentOut.push({ type: 'reasoning_text', text: partState.text });
        }
        if (contentOut.length) entry.item.content = contentOut;
      } else if (Array.isArray(fullContent) && fullContent.length) {
        entry.item.content = fullContent.map((c, idx) => {
          if (c) this.emit('response.reasoning_text.delta', { ...ids, content_index: idx, delta: c });
          this.emit('response.reasoning_text.done', { ...ids, content_index: idx, text: c });
          return { type: 'reasoning_text', text: c };
        });
      }
    }
    this.emit('response.output_item.done', { output_index: entry.outputIndex, item: structuredClone(entry.item) });
  }

  searchStarted(codexId) {
    const entry = this.#add(codexId, { id: newId('ws'), type: 'web_search_call', status: 'in_progress' }, { kind: 'search' });
    const ids = { item_id: entry.item.id, output_index: entry.outputIndex };
    this.emit('response.web_search_call.in_progress', ids);
    this.emit('response.web_search_call.searching', ids);
  }

  searchDone(codexItem) {
    const entry = this.items.get(codexItem.id) || this.#add(codexItem.id, { id: newId('ws'), type: 'web_search_call', status: 'in_progress' }, { kind: 'search' });
    if (!entry.open) return;
    entry.open = false;
    Object.assign(entry.item, { status: 'completed', action: searchAction(codexItem) });
    this.emit('response.web_search_call.completed', { item_id: entry.item.id, output_index: entry.outputIndex });
    this.emit('response.output_item.done', { output_index: entry.outputIndex, item: structuredClone(entry.item) });
  }

  imageStarted(codexId) {
    const entry = this.#add(codexId, { id: newId('ig'), type: 'image_generation_call', status: 'in_progress' }, { kind: 'image' });
    const ids = { item_id: entry.item.id, output_index: entry.outputIndex };
    this.emit('response.image_generation_call.in_progress', ids);
    this.emit('response.image_generation_call.generating', ids);
  }

  async imageDone(image) {
    const entry = this.items.get(image.id) || this.#add(image.id, { id: newId('ig'), type: 'image_generation_call', status: 'in_progress' }, { kind: 'image' });
    if (!entry.open) return;
    entry.open = false;
    const saved = image.status === 'completed' ? await this.saveImage(image) : null;
    if (saved) {
      this.imageCount++;
      Object.assign(entry.item, {
        status: 'completed',
        result: saved.buf.toString('base64'),
        revised_prompt: image.revisedPrompt ?? null,
        output_format: saved.record.mime.split('/')[1],
      });
      this.emit('response.image_generation_call.completed', { item_id: entry.item.id, output_index: entry.outputIndex });
    } else {
      Object.assign(entry.item, { status: 'failed', result: null });
    }
    this.emit('response.output_item.done', { output_index: entry.outputIndex, item: structuredClone(entry.item) });
  }

  finish(result) {
    // 没收到结束事件的条目（比如被中断的推理）在这里收尾
    for (const [codexId, entry] of this.items) {
      if (entry.open && (entry.kind === 'text' || entry.kind === 'reasoning')) this.closeItem(codexId);
    }
    // 回答没有走增量事件时，用最终文本补一个消息项
    if (![...this.items.values()].some((e) => e.kind === 'text')) {
      const text = finalText(result.messages);
      if (text) {
        this.textDelta('final', text);
        this.closeItem('final', text);
      }
    }
    this.response.status = 'completed';
    this.response.usage = toUsage(result.usage);
    this.emit('response.completed', { response: this.snapshot() });
  }

  fail(err) {
    this.response.status = 'failed';
    this.response.error = { code: String(err.code || 'server_error'), message: err.message };
    this.emit('response.failed', { response: this.snapshot() });
  }

  snapshot() {
    return structuredClone(this.response);
  }
}

// Responses 的 input（字符串或输入项数组）→ /v1/chat/completions 同格式的 messages
function inputToMessages(input) {
  if (typeof input === 'string') return [{ role: 'user', content: input }];
  if (!Array.isArray(input) || input.length === 0) throw httpError(400, 'input 不能为空', 'invalid_request');
  const messages = [];
  for (const item of input) {
    const type = item?.type || (item?.role ? 'message' : null);
    if (type === 'message') {
      messages.push({ role: item.role, content: contentToParts(item.content) });
    } else if (type === 'input_text' || type === 'input_image') {
      messages.push({ role: 'user', content: contentToParts([item]) });
    } else if (SKIPPED_INPUT_ITEMS.has(type)) {
      continue;
    } else {
      throw httpError(400, `本网关不支持工具调用相关的输入项（${type}），只支持纯对话、生图和联网搜索`, 'unsupported_input_item');
    }
  }
  return messages;
}

function contentToParts(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => {
    switch (part?.type) {
      case 'input_text':
      case 'output_text':
      case 'text':
        return { type: 'text', text: part.text ?? '' };
      case 'refusal':
        return { type: 'text', text: part.refusal ?? '' };
      case 'input_image':
        if (!part.image_url) throw httpError(400, 'input_image 只支持 image_url（网址或 data URL），不支持 file_id', 'unsupported_parameter');
        return { type: 'image_url', image_url: { url: part.image_url } };
      default:
        throw httpError(400, `不支持的内容类型：${part?.type}`, 'unsupported_parameter');
    }
  });
}

function hostedTools(tools) {
  const result = { imageGeneration: false, webSearch: false };
  if (!Array.isArray(tools)) return result;
  const unsupported = [...new Set(tools.map((t) => t?.type || 'unknown').filter((t) => !HOSTED_TOOLS.has(t)))];
  if (unsupported.length) {
    throw httpError(
      400,
      `本网关不支持客户端工具调用（${unsupported.join(', ')}），只支持纯对话和 image_generation、web_search 这两个内置工具`,
      'unsupported_tool',
    );
  }
  result.imageGeneration = tools.some((t) => t.type === 'image_generation');
  result.webSearch = tools.some((t) => t.type === 'web_search' || t.type === 'web_search_preview');
  return result;
}

function searchAction(item) {
  const action = item.action;
  if (action?.type === 'openPage') return { type: 'open_page', url: action.url };
  if (action?.type === 'findInPage') return { type: 'find', url: action.url, pattern: action.pattern };
  return { type: 'search', query: action?.query || item.query || '' };
}

function toUsage(usage) {
  const u = usage || {};
  return {
    input_tokens: u.inputTokens ?? 0,
    input_tokens_details: { cached_tokens: u.cachedInputTokens ?? 0 },
    output_tokens: u.outputTokens ?? 0,
    output_tokens_details: { reasoning_tokens: u.reasoningOutputTokens ?? 0 },
    total_tokens: u.totalTokens ?? 0,
  };
}

function loadHistoryEntry(id) {
  const entry = history.get(id);
  if (!entry || Date.now() - entry.at > HISTORY_TTL_MS) {
    if (entry) {
      history.delete(id);
      closeStoredThread(entry.thread);
    }
    throw httpError(400, `找不到 previous_response_id=${id} 对应的对话（网关重启后或 6 小时后失效），请改为在 input 里带上完整对话`, 'previous_response_not_found');
  }
  return entry;
}

function saveHistory(id, messages, thread = null) {
  // 太大的记录（通常是带了大图）去掉图片，只留文字
  let entry = { messages, at: Date.now(), thread };
  if (JSON.stringify(messages).length > HISTORY_ENTRY_MAX_BYTES) {
    entry = {
      at: entry.at,
      thread,
      messages: messages.map((m) => ({
        ...m,
        content: Array.isArray(m.content) ? m.content.map((p) => (p.type === 'image_url' ? { type: 'text', text: '[图片]' } : p)) : m.content,
      })),
    };
  }
  history.set(id, entry);
  while (history.size > HISTORY_MAX) {
    const oldestKey = history.keys().next().value;
    const oldest = history.get(oldestKey);
    history.delete(oldestKey);
    closeStoredThread(oldest?.thread);
  }
}

function closeStoredThread(thread) {
  if (!thread || thread.busy || !thread.client || thread.client.exited) return;
  thread.client.request('thread/unsubscribe', { threadId: thread.threadId }).catch(() => {});
}

function rememberNativeResponse(body, response) {
  if (!response?.id) return;
  let turns = [];
  try {
    turns = inputToMessages(body.input).filter((m) => m.role !== 'system' && m.role !== 'developer');
  } catch {
    return;
  }
  rememberNativeMessages(turns, response);
}

function rememberNativeMessages(messages, response) {
  if (!response?.id) return;
  const turns = messages.filter((m) => m.role !== 'system' && m.role !== 'developer');
  saveHistory(response.id, [...turns, { role: 'assistant', content: extractNativeAssistantText(response) }], null);
}

function extractNativeAssistantText(response) {
  const parts = [];
  for (const item of response?.output || []) {
    if (item?.type !== 'message' || item.role !== 'assistant') continue;
    for (const part of item.content || []) {
      if ((part?.type === 'output_text' || part?.type === 'text') && part.text) parts.push(part.text);
    }
  }
  return parts.join('\n\n');
}

function messagesToNativeInput(messages) {
  return messages.map((msg) => {
    const role = msg.role === 'system' ? 'developer' : msg.role;
    const textType = role === 'assistant' ? 'output_text' : 'input_text';
    const content = typeof msg.content === 'string'
      ? [{ type: textType, text: msg.content }]
      : (Array.isArray(msg.content) ? msg.content.map((part) => {
        if (part?.type === 'image_url' && part.image_url?.url) {
          return { type: 'input_image', image_url: part.image_url.url };
        }
        return { type: textType, text: part?.text ?? '' };
      }) : []);
    return { type: 'message', role, content };
  });
}

function lastUserText(messages) {
  const last = [...messages].reverse().find((m) => m.role === 'user');
  if (!last) return null;
  const text = typeof last.content === 'string' ? last.content : last.content.filter((p) => p.type === 'text').map((p) => p.text).join('');
  return text.slice(0, 2000);
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}
