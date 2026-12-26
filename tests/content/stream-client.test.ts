import { afterEach, expect, it, vi } from 'vitest';
import { streamInline } from '../../src/content/stream-client';
import { STREAM_PORT, type StreamEvent } from '../../src/shared/messages';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function start() {
  const controller = new AbortController();
  const onDelta = vi.fn();
  let receive!: (event: StreamEvent) => void;
  let close!: () => void;
  const port = {
    onMessage: { addListener: (fn: typeof receive) => { receive = fn; }, removeListener: vi.fn() },
    onDisconnect: { addListener: (fn: typeof close) => { close = fn; }, removeListener: vi.fn() },
    postMessage: vi.fn(), disconnect: vi.fn(),
  };
  const connect = vi.fn(() => port);
  vi.stubGlobal('chrome', { runtime: { connect } });
  const result = streamInline('fork', { signal: controller.signal, onDelta });
  expect(connect).toHaveBeenCalledWith({ name: STREAM_PORT });
  expect(port.postMessage).toHaveBeenCalledWith({ type: 'start', text: 'fork' });
  return { port, result, receive, close, controller, onDelta };
}

it('streams chunks, accepts the authoritative complete text, ignores events after completion', async () => {
  const { result, receive, onDelta, port } = start();
  receive({ type: 'chunk', delta: '分' });
  expect(onDelta).toHaveBeenCalledWith('分');
  receive({ type: 'done', text: '分叉' });
  receive({ type: 'chunk', delta: 'late' });
  expect(await result).toEqual({ ok: true, text: '分叉' });
  expect(port.disconnect).toHaveBeenCalledOnce();
  expect(onDelta).toHaveBeenCalledOnce();
});

it('disconnects on abort and drops even a queued event', async () => {
  const { controller, receive, onDelta, port, result } = start();
  controller.abort();
  expect(port.disconnect).toHaveBeenCalledOnce();
  receive({ type: 'chunk', delta: 'late' });
  expect(onDelta).not.toHaveBeenCalled();
  expect((await result).ok).toBe(false);
});

it('settles an unexpected disconnect or idle timeout', async () => {
  vi.useFakeTimers();
  const first = start();
  first.close();
  expect((await first.result).ok).toBe(false);
  const second = start();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(second.port.disconnect).toHaveBeenCalledOnce();
  expect((await second.result).ok).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});
