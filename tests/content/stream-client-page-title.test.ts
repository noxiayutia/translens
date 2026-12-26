import { afterEach, expect, it, vi } from 'vitest';
import { streamInline } from '../../src/content/stream-client';
import { STREAM_PORT, type StreamEvent } from '../../src/shared/messages';

afterEach(() => {
  vi.unstubAllGlobals();
});

function open(options: { pageTitle?: string; context?: string } = {}) {
  let receive!: (event: StreamEvent) => void;
  const port = {
    onMessage: {
      addListener: (fn: typeof receive) => {
        receive = fn;
      },
      removeListener: vi.fn(),
    },
    onDisconnect: { addListener: vi.fn(), removeListener: vi.fn() },
    postMessage: vi.fn(),
    disconnect: vi.fn(),
  };
  const connect = vi.fn(() => port);
  vi.stubGlobal('chrome', { runtime: { connect } });
  const result = streamInline('fork', {
    signal: new AbortController().signal,
    onDelta: vi.fn(),
    ...(options.pageTitle === undefined ? {} : { pageTitle: options.pageTitle }),
    ...(options.context === undefined ? {} : { context: options.context }),
  });
  expect(connect).toHaveBeenCalledWith({ name: STREAM_PORT });
  return { port, result, receive };
}

it('pageTitle 存在时随 start 消息发出，可与 context 共存', async () => {
  const { port, result, receive } = open({ pageTitle: 'API Docs', context: 'Click fork.' });
  expect(port.postMessage).toHaveBeenCalledWith({
    type: 'start',
    text: 'fork',
    context: 'Click fork.',
    pageTitle: 'API Docs',
  });
  receive({ type: 'done', text: '分叉' });
  await expect(result).resolves.toEqual({ ok: true, text: '分叉' });
});

it('pageTitle 未传时不写这个键，与既有 start 消息逐字段兼容', async () => {
  const { port, result, receive } = open();
  expect(port.postMessage).toHaveBeenCalledWith({ type: 'start', text: 'fork' });
  const start = port.postMessage.mock.calls[0]?.[0] as Record<string, unknown>;
  expect('pageTitle' in start).toBe(false);
  receive({ type: 'done', text: '分叉' });
  await expect(result).resolves.toEqual({ ok: true, text: '分叉' });
});
