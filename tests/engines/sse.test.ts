import { describe, expect, it } from 'vitest';
import { readSse } from '../../src/engines/sse';
import { EngineError } from '../../src/engines/types';

const encoder = new TextEncoder();

function chunk(payload: string): string {
  return `data: ${JSON.stringify({
    choices: [{ index: 0, delta: { content: payload }, finish_reason: null }],
  })}\n\n`;
}

function eventLine(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function streamResponse(
  chunks: Array<string | Uint8Array>,
  options: { close?: boolean; onCancel?: () => void } = {},
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of chunks) {
        controller.enqueue(typeof part === 'string' ? encoder.encode(part) : part);
      }
      if (options.close !== false) controller.close();
    },
    cancel() {
      options.onCancel?.();
    },
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
}

function bytesResponse(bytes: Uint8Array, chunkSize: number): Response {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(bytes.slice(offset, offset + chunkSize));
  }
  return streamResponse(chunks);
}

async function expectBadResponse(promise: Promise<unknown>): Promise<EngineError> {
  const error = await promise.catch((raw: unknown) => raw);
  expect(error).toBeInstanceOf(EngineError);
  expect((error as EngineError).code).toBe('BAD_RESPONSE');
  return error as EngineError;
}

describe('readSse', () => {
  it('忽略空心跳和末尾的用量统计', async () => {
    const response = streamResponse(['data: \n', chunk('ok'), eventLine({ choices: [], usage: {} }), 'data: [DONE]']);
    await expect(readSse(response, new AbortController().signal, () => {})).resolves.toBe('ok');
  });

  it('解析 OpenAI 流式分片，按顺序触发 onDelta 并拼出完整文本', async () => {
    const deltas: string[] = [];
    const response = streamResponse([
      chunk('你'),
      chunk('好'),
      eventLine({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ]);

    await expect(readSse(response, new AbortController().signal, (delta) => deltas.push(delta))).resolves.toBe(
      '你好',
    );
    expect(deltas).toEqual(['你', '好']);
  });

  it('使用流式 UTF-8 解码，跨分片截断的多字节字符不会乱码', async () => {
    const deltas: string[] = [];
    const bytes = encoder.encode(`${chunk('你好，世界')}data: [DONE]\n\n`);
    await expect(
      readSse(bytesResponse(bytes, 1), new AbortController().signal, (delta) => deltas.push(delta)),
    ).resolves.toBe('你好，世界');
    expect(deltas).toEqual(['你好，世界']);
  });

  it('支持 CRLF 行尾，包括 \\r 与 \\n 被切到不同分片的边界', async () => {
    const deltas: string[] = [];
    const body = [
      `: keep-alive\r\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: '甲' } }] })}\r\n\r\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: '乙' } }] })}\r\n\r\n`,
      `data: [DONE]\r\n\r\n`,
    ].join('');
    const cut = body.indexOf('\r\n\r\n') + 1;
    const chunks = [body.slice(0, cut), body.slice(cut)];
    const response = streamResponse(chunks);

    await expect(readSse(response, new AbortController().signal, (delta) => deltas.push(delta))).resolves.toBe(
      '甲乙',
    );
    expect(deltas).toEqual(['甲', '乙']);
  });

  it('忽略注释行与空行', async () => {
    const deltas: string[] = [];
    const response = streamResponse([
      ': ping\n\n',
      `  \n`,
      `: another comment\r\n`,
      chunk('内容'),
      ': tail\n',
      'data: [DONE]\n',
    ]);

    await expect(readSse(response, new AbortController().signal, (delta) => deltas.push(delta))).resolves.toBe(
      '内容',
    );
    expect(deltas).toEqual(['内容']);
  });

  it('同一事件里的多条 data 行各自是一条 JSON', async () => {
    const deltas: string[] = [];
    const body = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: '一' } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: '二' } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: '三' } }] })}`,
      'data: [DONE]',
      '',
      '',
    ].join('\n');
    const response = streamResponse([body]);

    await expect(readSse(response, new AbortController().signal, (delta) => deltas.push(delta))).resolves.toBe(
      '一二三',
    );
    expect(deltas).toEqual(['一', '二', '三']);
  });

  it('处理 EOF 前没有换行符的最后一行（finish_reason stop）', async () => {
    const deltas: string[] = [];
    const lastLine = `data: ${JSON.stringify({
      choices: [{ delta: { content: '尾' }, finish_reason: 'stop' }],
    })}`;
    const response = streamResponse([chunk('头'), lastLine]);

    await expect(readSse(response, new AbortController().signal, (delta) => deltas.push(delta))).resolves.toBe(
      '头尾',
    );
    expect(deltas).toEqual(['头', '尾']);
  });

  it('处理没有换行符且为 [DONE] 的最后一行', async () => {
    const response = streamResponse([chunk('好'), 'data: [DONE]']);

    await expect(readSse(response, new AbortController().signal, () => {})).resolves.toBe('好');
  });

  it('收到 [DONE] 立即结束并取消未关闭的流，不等待 EOF', async () => {
    let cancelCalls = 0;
    const response = streamResponse([chunk('好'), 'data: [DONE]\n\n'], {
      close: false,
      onCancel: () => {
        cancelCalls += 1;
      },
    });

    await expect(readSse(response, new AbortController().signal, () => {})).resolves.toBe('好');
    expect(cancelCalls).toBe(1);
  });

  it('只取 choices[0].delta.content，忽略 reasoning 字段', async () => {
    const deltas: string[] = [];
    const response = streamResponse([
      eventLine({
        choices: [
          {
            delta: { reasoning_content: '思考过程', reasoning: '更多思考', content: '答案' },
            finish_reason: null,
          },
        ],
      }),
      eventLine({ choices: [{ delta: { reasoning_content: '继续思考' }, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ]);

    await expect(readSse(response, new AbortController().signal, (delta) => deltas.push(delta))).resolves.toBe(
      '答案',
    );
    expect(deltas).toEqual(['答案']);
  });

  it('只有 reasoning 没有 content 时按空响应拒绝', async () => {
    const response = streamResponse([
      eventLine({ choices: [{ delta: { reasoning_content: '只有思考' }, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ]);

    await expectBadResponse(readSse(response, new AbortController().signal, () => {}));
  });

  it('接受只有 finish_reason stop、没有 [DONE] 就 EOF 的正常结束', async () => {
    const response = streamResponse([
      chunk('完成'),
      eventLine({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
    ]);

    await expect(readSse(response, new AbortController().signal, () => {})).resolves.toBe('完成');
  });

  it('接受没有 finish_reason stop 但有 [DONE] 的结束', async () => {
    const response = streamResponse([chunk('完成'), 'data: [DONE]\n\n']);

    await expect(readSse(response, new AbortController().signal, () => {})).resolves.toBe('完成');
  });

  it('malformed JSON 抛 BAD_RESPONSE', async () => {
    await expectBadResponse(
      readSse(streamResponse(['data: {not json}\n\n']), new AbortController().signal, () => {}),
    );
  });

  it('malformed SSE 行抛 BAD_RESPONSE', async () => {
    await expectBadResponse(
      readSse(streamResponse(['not-sse\n\n']), new AbortController().signal, () => {}),
    );
  });

  it('空 data 行抛 BAD_RESPONSE', async () => {
    await expectBadResponse(readSse(streamResponse(['data: \n\n']), new AbortController().signal, () => {}));
  });

  it.each([
    ['非对象 JSON', 'data: 123\n\n'],
    ['缺少 choices', eventLine({ id: 'x' })],
    ['choices 不是数组', eventLine({ choices: {} })],
    ['choices 为空数组', eventLine({ choices: [] })],
    ['choices[0] 不是对象', eventLine({ choices: ['x'] })],
    ['delta 不是对象', eventLine({ choices: [{ delta: 'x' }] })],
    ['content 不是字符串', eventLine({ choices: [{ delta: { content: 123 } }] })],
  ])('malformed 载荷（%s）抛 BAD_RESPONSE', async (_name, body) => {
    await expectBadResponse(readSse(streamResponse([body]), new AbortController().signal, () => {}));
  });

  it('SSE 错误载荷抛 BAD_RESPONSE 并带出服务端原因', async () => {
    const error = await expectBadResponse(
      readSse(
        streamResponse([eventLine({ error: { message: 'invalid api key' } })]),
        new AbortController().signal,
        () => {},
      ),
    );
    expect(error.message).toContain('invalid api key');
  });

  it('error 为字符串时也拒绝', async () => {
    await expectBadResponse(
      readSse(streamResponse([eventLine({ error: 'upstream failed' })]), new AbortController().signal, () => {}),
    );
  });

  it('空响应（只有 [DONE]）抛 BAD_RESPONSE', async () => {
    await expectBadResponse(
      readSse(streamResponse(['data: [DONE]\n\n']), new AbortController().signal, () => {}),
    );
  });

  it('空 content 分片不会被当成有效内容', async () => {
    const response = streamResponse([
      eventLine({ choices: [{ delta: { role: 'assistant', content: '' }, finish_reason: null }] }),
      eventLine({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ]);
    await expectBadResponse(readSse(response, new AbortController().signal, () => {}));
  });

  it('只有空白 content 也按空响应拒绝', async () => {
    const response = streamResponse([chunk('  \n\t'), 'data: [DONE]\n\n']);
    await expectBadResponse(readSse(response, new AbortController().signal, () => {}));
  });

  it.each(['length', 'content_filter'])('finish_reason=%s 抛 BAD_RESPONSE', async (reason) => {
    const response = streamResponse([
      chunk('部分'),
      eventLine({ choices: [{ delta: {}, finish_reason: reason }] }),
      'data: [DONE]\n\n',
    ]);
    await expectBadResponse(readSse(response, new AbortController().signal, () => {}));
  });

  it('其他非 stop 的 finish_reason 也抛 BAD_RESPONSE', async () => {
    const response = streamResponse([
      chunk('部分'),
      eventLine({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
      'data: [DONE]\n\n',
    ]);
    await expectBadResponse(readSse(response, new AbortController().signal, () => {}));
  });

  it('没有 [DONE] 也没有 finish_reason stop 就 EOF 抛 BAD_RESPONSE', async () => {
    const response = streamResponse([chunk('半截')]);
    await expectBadResponse(readSse(response, new AbortController().signal, () => {}));
  });

  it('空流提前 EOF 抛 BAD_RESPONSE', async () => {
    await expectBadResponse(
      readSse(streamResponse([]), new AbortController().signal, () => {}),
    );
  });

  it('不把普通 JSON 响应当作 SSE 处理', async () => {
    const body = JSON.stringify({ choices: [{ message: { content: '你好' } }] });
    await expectBadResponse(
      readSse(streamResponse([body]), new AbortController().signal, () => {}),
    );
  });

  it('abort 会立即取消挂起的 reader 并以 ABORTED 拒绝', async () => {
    const controller = new AbortController();
    let cancelCalls = 0;
    const stream = new ReadableStream<Uint8Array>({
      start() {
        // 故意不发送任何数据，让 reader.read() 一直挂起。
      },
      cancel() {
        cancelCalls += 1;
      },
    });

    const pending = readSse(new Response(stream), controller.signal, () => {});
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
    expect(cancelCalls).toBe(1);
  });

  it('已 abort 的 signal 立即取消 reader 并抛 ABORTED', async () => {
    const controller = new AbortController();
    controller.abort();
    let cancelCalls = 0;
    const stream = new ReadableStream<Uint8Array>({
      start() {
        // 不发送数据。
      },
      cancel() {
        cancelCalls += 1;
      },
    });

    await expect(readSse(new Response(stream), controller.signal, () => {})).rejects.toMatchObject({
      code: 'ABORTED',
    });
    expect(cancelCalls).toBe(1);
  });

  it('读取过程中 abort 会立即拒绝而不是等待下一块数据', async () => {
    const controller = new AbortController();
    let cancelCalls = 0;
    let release!: () => void;
    const firstDelta = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(encoder.encode(chunk('部分')));
        // 之后保持打开且不再发送数据。
      },
      cancel() {
        cancelCalls += 1;
      },
    });

    const deltas: string[] = [];
    const pending = readSse(new Response(stream), controller.signal, (delta) => {
      deltas.push(delta);
      release();
    });

    await firstDelta;
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
    expect(deltas).toEqual(['部分']);
    expect(cancelCalls).toBe(1);
  });

  it('清理后移除 abort 监听：完成后再次 abort 不会重复取消 reader', async () => {
    const controller = new AbortController();
    let cancelCalls = 0;
    const response = streamResponse([chunk('好'), 'data: [DONE]\n\n'], {
      close: false,
      onCancel: () => {
        cancelCalls += 1;
      },
    });

    await expect(readSse(response, controller.signal, () => {})).resolves.toBe('好');
    expect(cancelCalls).toBe(1);

    controller.abort();
    await Promise.resolve();
    expect(cancelCalls).toBe(1);
  });

  it('出错时也会取消 reader 并释放流锁', async () => {
    const controller = new AbortController();
    let cancelCalls = 0;
    const response = streamResponse(['data: {bad json}\n\n'], {
      close: false,
      onCancel: () => {
        cancelCalls += 1;
      },
    });

    await expectBadResponse(readSse(response, controller.signal, () => {}));
    expect(cancelCalls).toBe(1);

    controller.abort();
    await Promise.resolve();
    expect(cancelCalls).toBe(1);
  });

  it('response 没有 body 时抛 BAD_RESPONSE', async () => {
    await expectBadResponse(
      readSse(new Response(null, { status: 200 }), new AbortController().signal, () => {}),
    );
  });
});
