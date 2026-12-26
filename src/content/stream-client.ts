import { STREAM_PORT, type StreamEvent, type StreamStart } from '../shared/messages';
import type { InlineOptions, InlineTranslation } from './inline-types';

const IDLE_MS = 60_000;

export function streamInline(text: string, options: InlineOptions): Promise<InlineTranslation> {
  const { signal, onDelta } = options;
  return new Promise(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    let port: chrome.runtime.Port | undefined;
    const finish = (result: InlineTranslation): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (port) {
        port.onMessage.removeListener(receive);
        port.onDisconnect.removeListener(disconnected);
        try { port.disconnect(); } catch { /* 扩展已重新加载 */ }
      }
      resolve(result);
    };
    const fail = (message: string) => finish({ ok: false, message });
    const abort = () => fail('请求已取消');
    const disconnected = () => fail(chrome.runtime.lastError?.message ?? '翻译连接已中断，请重试');
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => fail('翻译响应超时，请重试'), IDLE_MS);
    };
    function receive(event: StreamEvent): void {
      if (settled || signal.aborted) return;
      if (event?.type === 'chunk' && typeof event.delta === 'string') {
        arm();
        onDelta(event.delta);
      } else if (event?.type === 'done' && typeof event.text === 'string' && event.text.trim()) {
        finish({ ok: true, text: event.text });
      } else if (event?.type === 'error' && typeof event.message === 'string') {
        fail(event.message);
      } else fail('翻译响应格式不正确，请重试');
    }
    if (signal.aborted) return abort();
    try {
      port = chrome.runtime.connect({ name: STREAM_PORT });
      port.onMessage.addListener(receive);
      port.onDisconnect.addListener(disconnected);
      signal.addEventListener('abort', abort, { once: true });
      arm();
      port.postMessage({
        type: 'start',
        text,
        ...(options.context === undefined ? {} : { context: options.context }),
        ...(options.pageTitle === undefined ? {} : { pageTitle: options.pageTitle }),
      } satisfies StreamStart);
    } catch {
      fail('无法连接翻译服务，请刷新页面后重试');
    }
  });
}
