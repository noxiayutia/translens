// tests/background/stream-port.test.ts
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TranslationCache } from '../../src/core/cache';
import { EngineError } from '../../src/engines/types';
import { chromeArea } from '../../src/shared/chrome-area';
import { MSG, STREAM_PORT, isStreamStart } from '../../src/shared/messages';
import { CURRENT_VERSION, NO_ENGINE_PROBLEM, SETTINGS_KEY } from '../../src/shared/settings';
import { installChromeStub, type ChromeStub, type StubPort } from '../helpers/chrome-stub';

const stub: ChromeStub = installChromeStub();

let worker!: typeof import('../../src/background/service-worker');
let openAiCompatEngine!: typeof import('../../src/engines/openai-compat').openAiCompatEngine;

let originalStream: typeof openAiCompatEngine.translateStream;

beforeAll(async () => {
  worker = await import('../../src/background/service-worker');
  ({ openAiCompatEngine } = await import('../../src/engines/openai-compat'));
  expect(stub.runtime.onMessage.listeners()).toHaveLength(1);
  expect(stub.runtime.onConnect.listeners()).toHaveLength(1);
  originalStream = openAiCompatEngine.translateStream;
  await worker.cachesInitialized;
});

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function until(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await flush();
  }
}

const ENGINE_BASE_URL = 'https://api.example.com/v1';
const ENGINE_ORIGIN_PATTERN = 'https://api.example.com/*';

function usableProfile(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'p-a',
    label: '我的接口',
    baseUrl: ENGINE_BASE_URL,
    models: ['m'],
    activeModel: 'm',
    apiKey: 'sk-a',
    ...over,
  };
}

async function useUsableEngine(over: Record<string, unknown> = {}): Promise<void> {
  stub.permissions.grantedOrigins.add(ENGINE_ORIGIN_PATTERN);
  await stub.storage.local.set({
    [SETTINGS_KEY]: { version: CURRENT_VERSION, engineId: 'p-a', profiles: [usableProfile()], ...over },
  });
}

function cacheEntries(area: 'local' | 'session'): Array<[string, unknown]> {
  return Object.entries(stub.storage[area].snapshot()).filter(
    ([key]) => key.startsWith('jt:') && key !== 'jt:meta',
  );
}

interface PortHarness {
  port: StubPort;
  events: Array<Record<string, unknown>>;
}

function openStream(text?: string, sender: unknown = { tab: { id: 7 } }): PortHarness {
  const port = stub.runtime.connect(STREAM_PORT, sender);
  const events: Array<Record<string, unknown>> = [];
  port.onMessage.addListener((message) => {
    events.push(message as Record<string, unknown>);
  });
  if (text !== undefined) port.postMessage({ type: 'start', text });
  return { port, events };
}

const isTerminal = (event: Record<string, unknown> | undefined): boolean =>
  event?.type === 'done' || event?.type === 'error';

beforeEach(async () => {
  await stub.reset();
  delete openAiCompatEngine.translateStream;
});

afterEach(() => {
  vi.unstubAllGlobals();
  openAiCompatEngine.translateStream = originalStream;
});

describe('流式协议', () => {
  it('导出端口名并可校验 start 形状', () => {
    expect(STREAM_PORT).toBe('translate-stream');
    expect(isStreamStart({ type: 'start', text: '' })).toBe(false);
    expect(isStreamStart({ type: 'start', text: 'Hello' })).toBe(true);
    expect(isStreamStart({ type: 'start' })).toBe(false);
    expect(isStreamStart({ type: 'start', text: 1 })).toBe(false);
    expect(isStreamStart({ type: 'chunk', delta: 'x' })).toBe(false);
    expect(isStreamStart(null)).toBe(false);
  });

  it('不认识的端口名不启动翻译，也不会推事件', async () => {
    await useUsableEngine();
    const calls: string[] = [];
    openAiCompatEngine.translateStream = async (request) => {
      calls.push(...request.texts);
      return '译文';
    };
    const port = stub.runtime.connect('other-port', { tab: { id: 7 } });
    const events: unknown[] = [];
    port.onMessage.addListener((event) => events.push(event));
    port.postMessage({ type: 'start', text: 'Hello' });
    await flush();
    expect(calls).toEqual([]);
    expect(events).toEqual([]);
  });
});

describe('service worker 流式端口服务', () => {
  it('流式引擎：增量 chunk 后以携带完整译文的 done 收尾，并把完整译文写进两层缓存', async () => {
    await useUsableEngine();
    const seen: Array<{ texts: string[]; from: string; to: string }> = [];
    openAiCompatEngine.translateStream = async (request, _config, onDelta) => {
      seen.push({ texts: [...request.texts], from: request.from, to: request.to });
      expect(request.signal.aborted).toBe(false);
      onDelta('你');
      onDelta('好');
      return '你好';
    };

    const { events } = openStream('Hello');
    await until(() => events.some(isTerminal));

    expect(seen).toEqual([{ texts: ['Hello'], from: 'auto', to: 'zh-Hans' }]);
    expect(events).toEqual([
      { type: 'chunk', delta: '你' },
      { type: 'chunk', delta: '好' },
      { type: 'done', text: '你好' },
    ]);
    for (const area of ['local', 'session'] as const) {
      const entries = cacheEntries(area);
      expect(entries).toHaveLength(1);
      expect(entries[0][1]).toMatchObject({ v: '你好' });
      expect(await new TranslationCache(chromeArea(chrome.storage[area])).count()).toBe(1);
    }
  });

  it('每个端口只接受一次 start：重复 start 不会启动第二次翻译', async () => {
    await useUsableEngine();
    let calls = 0;
    openAiCompatEngine.translateStream = async (request, _config, onDelta) => {
      calls += 1;
      onDelta('译');
      return `译:${request.texts[0]}`;
    };

    const port = stub.runtime.connect(STREAM_PORT, { tab: { id: 7 } });
    const events: Array<Record<string, unknown>> = [];
    port.onMessage.addListener((message) => events.push(message as Record<string, unknown>));
    port.postMessage({ type: 'start', text: 'One' });
    port.postMessage({ type: 'start', text: 'Two' });
    await until(() => events.some(isTerminal));
    await flush();

    expect(calls).toBe(1);
    expect(events).toEqual([
      { type: 'chunk', delta: '译' },
      { type: 'done', text: '译:One' },
    ]);

    // 结束后再发 start 同样被忽略。
    port.postMessage({ type: 'start', text: 'Three' });
    await flush();
    expect(calls).toBe(1);
    expect(events).toHaveLength(2);
  });

  it('缓存命中：不调用引擎、不推 chunk，done 仍带完整译文', async () => {
    await useUsableEngine();
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '你好' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    // 先用批量消息翻一次，证明流式读取的是同一套缓存 key。
    const batch = stub.runtime.dispatchMessage({
      type: MSG.TRANSLATE_TEXTS,
      payload: { items: [{ id: 'a', text: 'Hello' }] },
    });
    await batch.response();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    let engineCalls = 0;
    openAiCompatEngine.translateStream = async () => {
      engineCalls += 1;
      return '不应该被调用';
    };
    const { events } = openStream('Hello');
    await until(() => events.some(isTerminal));

    expect(engineCalls).toBe(0);
    expect(events).toEqual([{ type: 'done', text: '你好' }]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('引擎没有 translateStream 能力时回退普通翻译，并以 done 携带完整译文', async () => {
    await useUsableEngine();
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '你好' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    // 不设置 translateStream，走缺失能力的回退路径。
    const { events } = openStream('Hello');
    await until(() => events.some(isTerminal));

    expect(events).toEqual([{ type: 'done', text: '你好' }]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(cacheEntries('local')).toHaveLength(1);
    expect(cacheEntries('session')).toHaveLength(1);

    // 流式写入的缓存与批量共享 key：随后批量消息直接命中，不再请求接口。
    const batch = stub.runtime.dispatchMessage({
      type: MSG.TRANSLATE_TEXTS,
      payload: { items: [{ id: 'a', text: 'Hello' }] },
    });
    await expect(batch.response()).resolves.toEqual({
      ok: true,
      results: [{ id: 'a', text: '你好' }],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('没有可用引擎：推 AUTH error，一个请求都不发', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await stub.storage.local.set({
      [SETTINGS_KEY]: { version: CURRENT_VERSION, engineId: '', profiles: [] },
    });
    const { events } = openStream('Hello');
    await until(() => events.some(isTerminal));
    expect(events).toEqual([{ type: 'error', code: 'AUTH', message: NO_ENGINE_PROBLEM }]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(cacheEntries('local')).toEqual([]);
  });

  it('已有输出后不再重试：chunk 之后可重试错误直接 error，且不落半成品缓存', async () => {
    await useUsableEngine();
    let calls = 0;
    openAiCompatEngine.translateStream = async (_request, _config, onDelta) => {
      calls += 1;
      onDelta('半');
      throw new EngineError('NETWORK', '断了');
    };

    const { events } = openStream('Hello');
    await until(() => events.some(isTerminal));
    await flush();

    expect(calls).toBe(1);
    expect(events).toEqual([
      { type: 'chunk', delta: '半' },
      { type: 'error', code: 'NETWORK', message: '断了' },
    ]);
    expect(cacheEntries('local')).toEqual([]);
    expect(cacheEntries('session')).toEqual([]);
  });

  it('端口 disconnect 时中止在飞请求：signal abort，不写缓存，也不产生 done', async () => {
    await useUsableEngine();
    let seenSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', (_input: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted.', 'AbortError')),
          { once: true },
        );
      });
    });

    // 未设置 translateStream：走普通翻译回退，fetch 由真实适配器发出。
    const { port, events } = openStream('Hello', { tab: { id: 7 } });
    await until(() => seenSignal !== undefined);
    expect(seenSignal?.aborted).toBe(false);

    port.disconnect();
    await until(() => seenSignal?.aborted === true);
    await flush();
    await flush();

    expect(seenSignal?.aborted).toBe(true);
    expect(events.some((event) => event.type === 'done')).toBe(false);
    expect(cacheEntries('local')).toEqual([]);
    expect(cacheEntries('session')).toEqual([]);
  });

  it('标签页 loading / 移除会中止流式请求（complete 不会）', async () => {
    await useUsableEngine();
    const signals: AbortSignal[] = [];
    openAiCompatEngine.translateStream = (request) => {
      signals.push(request.signal);
      return new Promise<string>((_resolve, reject) => {
        request.signal.addEventListener(
          'abort',
          () => reject(new EngineError('ABORTED', '请求已取消')),
          { once: true },
        );
      });
    };

    stub.tabs.onUpdated.emit(11, { status: 'complete' });
    const first = openStream('Hello', { tab: { id: 11 } });
    await until(() => signals.length === 1);
    expect(signals[0].aborted).toBe(false);
    stub.tabs.onUpdated.emit(11, { status: 'loading' });
    await flush();
    expect(signals[0].aborted).toBe(true);
    expect(first.events).toEqual([]);

    const second = openStream('World', { tab: { id: 12 } });
    await until(() => signals.length === 2);
    stub.tabs.onRemoved.emit(12);
    await flush();
    expect(signals[1].aborted).toBe(true);
    expect(second.events).toEqual([]);
    expect(cacheEntries('local')).toEqual([]);
    expect(cacheEntries('session')).toEqual([]);
  });
});
