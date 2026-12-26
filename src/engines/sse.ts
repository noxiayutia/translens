// src/engines/sse.ts
import { EngineError, toEngineError } from './types';

function badResponse(message: string, cause?: unknown): EngineError {
  return new EngineError('BAD_RESPONSE', message, cause === undefined ? undefined : { cause });
}

function abortedError(cause?: unknown): EngineError {
  return new EngineError('ABORTED', '请求已取消', cause === undefined ? undefined : { cause });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function payloadErrorDetail(error: unknown): string {
  if (typeof error === 'string') return error.trim();
  if (isPlainObject(error)) {
    const message = error.message;
    if (typeof message === 'string' && message.trim().length > 0) return message.trim();
  }
  return '';
}

/**
 * 读取 OpenAI chat completions 的 SSE 流。
 *
 * 只把 `choices[0].delta.content` 交给调用方（并拼成完整文本返回），不碰 reasoning 字段。
 * 一旦看到 `[DONE]` 就立刻结束，不等待流真正关闭；流提前结束但既没有 `[DONE]`
 * 也没有 `finish_reason: "stop"` 时按坏响应处理。
 */
export async function readSse(
  response: Response,
  signal: AbortSignal,
  onDelta: (delta: string) => void,
): Promise<string> {
  const body = response.body;
  if (!body) {
    if (signal.aborted) throw abortedError(signal.reason);
    throw badResponse('响应没有可读取的流');
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch (raw) {
    if (signal.aborted) throw abortedError(raw);
    throw badResponse(`无法读取响应流：${toEngineError(raw).message}`, raw);
  }

  // cancel 会让挂起的 read 立即结束，不为每个分片保留一个等待取消的 Promise。
  let cancelled = false;
  const onAbort = (): void => {
    if (cancelled) return;
    cancelled = true;
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let output = '';
  let sawDone = false;
  let sawStop = false;
  const assertNotAborted = (): void => {
    if (signal.aborted) throw abortedError(signal.reason);
  };

  const handleJson = (rawPayload: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawPayload);
    } catch (raw) {
      throw badResponse('SSE 数据不是合法 JSON', raw);
    }
    if (!isPlainObject(parsed)) {
      throw badResponse('SSE 数据不是 JSON 对象');
    }
    if (parsed.error !== undefined && parsed.error !== null) {
      const detail = payloadErrorDetail(parsed.error);
      throw badResponse(detail ? `SSE 返回错误：${detail}` : 'SSE 返回错误');
    }

    const choices = parsed.choices;
    if (!Array.isArray(choices)) {
      throw badResponse('SSE 数据缺少 choices 数组');
    }
    // 部分代理会在最后追加 usage 统计或内容过滤元数据。
    if (choices.length === 0) return;
    const choice = choices[0];
    if (!isPlainObject(choice)) {
      throw badResponse('SSE 数据的 choices[0] 格式不正确');
    }

    const finishReason = choice.finish_reason;
    if (finishReason !== undefined && finishReason !== null) {
      if (typeof finishReason !== 'string') {
        throw badResponse('SSE 数据的 finish_reason 格式不正确');
      }
      if (finishReason === 'stop') {
        sawStop = true;
      } else if (finishReason === 'length') {
        throw badResponse('模型输出因长度限制被截断（finish_reason=length）');
      } else if (finishReason === 'content_filter') {
        throw badResponse('模型输出被内容过滤（finish_reason=content_filter）');
      } else {
        throw badResponse(`模型未正常结束（finish_reason=${finishReason}）`);
      }
    }

    const delta = choice.delta;
    if (delta === undefined || delta === null) return;
    if (!isPlainObject(delta)) {
      throw badResponse('SSE 数据的 choices[0].delta 格式不正确');
    }
    const content = delta.content;
    if (content === undefined || content === null) return;
    if (typeof content !== 'string') {
      throw badResponse('SSE 数据的 choices[0].delta.content 不是字符串');
    }
    if (content.length === 0) return;
    output += content;
    onDelta(content);
  };

  const processLine = (line: string): void => {
    assertNotAborted();
    if (line.trim().length === 0) return;
    if (line.startsWith(':')) return;
    if (!line.startsWith('data:')) {
      if (line.startsWith('event:') || line.startsWith('id:') || line.startsWith('retry:')) return;
      throw badResponse('SSE 行格式不正确');
    }
    let payload = line.slice(5);
    if (payload.startsWith(' ')) payload = payload.slice(1);
    const trimmed = payload.trim();
    if (trimmed.length === 0) {
      return;
    }
    if (trimmed === '[DONE]') {
      sawDone = true;
      return;
    }
    handleJson(trimmed);
  };

  const drainLines = (final: boolean): void => {
    let start = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      const ch = buffer[i];
      if (ch !== '\n' && ch !== '\r') continue;
      const line = buffer.slice(start, i);
      if (ch === '\r' && i + 1 < buffer.length && buffer[i + 1] === '\n') i += 1;
      start = i + 1;
      processLine(line);
      if (sawDone) {
        buffer = '';
        return;
      }
    }
    buffer = buffer.slice(start);
    if (final && buffer.length > 0) {
      const line = buffer;
      buffer = '';
      processLine(line);
    }
  };

  try {
    while (!sawDone) {
      assertNotAborted();
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (raw) {
        if (raw instanceof EngineError) throw raw;
        if (signal.aborted) throw abortedError(signal.reason);
        const mapped = toEngineError(raw);
        if (mapped.code === 'ABORTED') throw abortedError(raw);
        throw badResponse(`读取流式响应失败：${mapped.message}`, raw);
      }
      assertNotAborted();
      if (chunk.done) {
        const tail = decoder.decode();
        if (tail.length > 0) buffer += tail;
        drainLines(true);
        break;
      }
      const text = decoder.decode(chunk.value, { stream: true });
      if (text.length > 0) buffer += text;
      drainLines(false);
    }

    assertNotAborted();
    if (!sawDone && !sawStop) {
      throw badResponse('响应流提前结束：未收到 [DONE] 或 finish_reason stop');
    }
    if (output.trim().length === 0) {
      throw badResponse('接口返回内容为空');
    }
    return output;
  } finally {
    signal.removeEventListener('abort', onAbort);
    onAbort();
    try {
      reader.releaseLock();
    } catch {
      // 锁可能已经被取消流程释放。
    }
  }
}
