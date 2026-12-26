import { afterEach, expect, it, vi } from 'vitest';
import { streamInline } from '../../src/content/stream-client';
import { STREAM_PORT, type StreamEvent } from '../../src/shared/messages';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('InlineOptions.context 被原样带进 StreamStart 的 start 消息', async () => {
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

  const controller = new AbortController();
  const result = streamInline('fork', {
    signal: controller.signal,
    onDelta: vi.fn(),
    context: 'Click the fork button to copy the repository.',
  });

  expect(connect).toHaveBeenCalledWith({ name: STREAM_PORT });
  expect(port.postMessage).toHaveBeenCalledWith({
    type: 'start',
    text: 'fork',
    context: 'Click the fork button to copy the repository.',
  });

  receive({ type: 'done', text: '分叉' });
  await expect(result).resolves.toEqual({ ok: true, text: '分叉' });
  expect(port.disconnect).toHaveBeenCalledOnce();
});
