// tests/background/stream-scheduler.test.ts
import { describe, expect, it } from 'vitest';
import { translateBatch, translateStream, type BatchDeps } from '../../src/background/scheduler';
import { TranslationCache } from '../../src/core/cache';
import {
  EngineError,
  type EngineConfig,
  type TranslateRequest,
  type Translator,
} from '../../src/engines/types';
import { MemoryStorage } from '../helpers/memory-storage';

type StreamFn = (
  request: TranslateRequest,
  config: EngineConfig,
  onDelta: (delta: string) => void,
) => Promise<string>;

function fakeEngine(translate: (request: TranslateRequest) => Promise<string[]>): {
  engine: Translator;
  calls: string[][];
} {
  const calls: string[][] = [];
  const engine: Translator = {
    id: 'fake',
    name: 'Fake',
    needsKey: false,
    supportsGlossary: false,
    needsModel: true,
    async translate(request) {
      calls.push([...request.texts]);
      return translate(request);
    },
  };
  return { engine, calls };
}

function streamingEngine(fn: StreamFn): { engine: Translator; calls: number } {
  const state = { calls: 0 };
  const engine = {
    id: 'fake',
    name: 'Fake',
    needsKey: false,
    supportsGlossary: false,
    needsModel: true,
    async translate(): Promise<string[]> {
      throw new Error('普通 translate 不应被调用');
    },
    translateStream(request: TranslateRequest, config: EngineConfig, onDelta: (delta: string) => void) {
      state.calls += 1;
      return fn(request, config, onDelta);
    },
  } satisfies Translator;
  return {
    engine,
    get calls() {
      return state.calls;
    },
  };
}

function deps(engine: Translator, overrides: Partial<BatchDeps> = {}): BatchDeps {
  return {
    engine,
    engineConfig: {},
    sourceLang: 'auto',
    targetLang: 'zh-Hans',
    cache: new TranslationCache(new MemoryStorage()),
    sleep: async () => {},
    ...overrides,
  };
}

describe('translateStream', () => {
  it('流式引擎的增量透传，完整译文只写一次缓存', async () => {
    const cache = new TranslationCache(new MemoryStorage());
    const streamed = streamingEngine(async (_request, _config, onDelta) => {
      onDelta('你');
      onDelta('好');
      return '你好';
    });
    const deltas: string[] = [];

    const result = await translateStream('Hello', deps(streamed.engine, { cache }), (delta) => deltas.push(delta));

    expect(result).toBe('你好');
    expect(deltas).toEqual(['你', '好']);
    expect(streamed.calls).toBe(1);
    expect(await cache.count()).toBe(1);
  });

  it('与 translateBatch 共享缓存 key：批量写入后流式命中，流式写入后批量命中', async () => {
    const cache = new TranslationCache(new MemoryStorage());
    const batchEngine = fakeEngine(async () => ['你好']);
    const shared = deps(batchEngine.engine, { cache });

    await translateBatch([{ id: 'a', text: 'Hello' }], shared);
    expect(batchEngine.calls).toHaveLength(1);

    const streamed = streamingEngine(async () => {
      throw new Error('缓存命中不应调用引擎');
    });
    const hit = await translateStream('Hello', deps(streamed.engine, { cache }));
    expect(hit).toBe('你好');
    expect(streamed.calls).toBe(0);

    const cache2 = new TranslationCache(new MemoryStorage());
    const writer = streamingEngine(async (_request, _config, onDelta) => {
      onDelta('世界');
      return '世界';
    });
    await translateStream('World', deps(writer.engine, { cache: cache2 }));
    const batchCalls = fakeEngine(async () => {
      throw new Error('缓存命中不应调用引擎');
    });
    const out = await translateBatch([{ id: 'b', text: 'World' }], deps(batchCalls.engine, { cache: cache2 }));
    expect(out).toEqual([{ id: 'b', text: '世界' }]);
    expect(batchCalls.calls).toEqual([]);
  });

  it('缺失 translateStream 能力时回退普通 translate，不产生 chunk，结果写缓存', async () => {
    const cache = new TranslationCache(new MemoryStorage());
    const { engine, calls } = fakeEngine(async () => ['你好']);
    const deltas: string[] = [];

    const result = await translateStream('Hello', deps(engine, { cache }), (delta) => deltas.push(delta));

    expect(result).toBe('你好');
    expect(calls).toEqual([['Hello']]);
    expect(deltas).toEqual([]);
    // 缓存共享：同一 key 再走批量不会打引擎。
    const again = await translateBatch([{ id: 'a', text: 'Hello' }], deps(engine, { cache }));
    expect(again).toEqual([{ id: 'a', text: '你好' }]);
    expect(calls).toHaveLength(1);
  });

  it('已有输出后不重试：即使错误可重试也立即抛出且不写缓存', async () => {
    const cache = new TranslationCache(new MemoryStorage());
    const streamed = streamingEngine(async (_request, _config, onDelta) => {
      onDelta('半');
      throw new EngineError('NETWORK', '断了');
    });
    let sleeps = 0;

    await expect(
      translateStream('Hello', deps(streamed.engine, { cache, sleep: async () => { sleeps += 1; } })),
    ).rejects.toMatchObject({ code: 'NETWORK', message: '断了' });
    expect(streamed.calls).toBe(1);
    expect(sleeps).toBe(0);
    expect(await cache.count()).toBe(0);
  });

  it('尚无输出前允许按退避重试，成功后只落完整结果', async () => {
    const cache = new TranslationCache(new MemoryStorage());
    const attempts: number[] = [];
    let sleeps = 0;
    let calls = 0;
    const streamed = streamingEngine(async (_request, _config, onDelta) => {
      calls += 1;
      if (calls === 1) throw new EngineError('NETWORK', 'socket hang up');
      onDelta('好');
      return '好';
    });
    const deltas: string[] = [];

    const result = await translateStream(
      'Hello',
      deps(streamed.engine, {
        cache,
        sleep: async () => { sleeps += 1; },
        onAttempt: (attempt) => attempts.push(attempt),
      }),
      (delta) => deltas.push(delta),
    );

    expect(result).toBe('好');
    expect(calls).toBe(2);
    expect(streamed.calls).toBe(2);
    expect(sleeps).toBe(1);
    expect(attempts).toEqual([1, 2]);
    expect(deltas).toEqual(['好']);
    expect(await cache.count()).toBe(1);
  });

  it('取消后立即以 ABORTED 结束，不再转发后续增量，也不写缓存', async () => {
    const cache = new TranslationCache(new MemoryStorage());
    const controller = new AbortController();
    const deltas: string[] = [];
    const streamed = streamingEngine(
      (_request, _config, onDelta) =>
        new Promise<string>(() => {
          onDelta('一');
          controller.abort();
          onDelta('二');
        }),
    );

    await expect(
      translateStream(
        'Hello',
        deps(streamed.engine, { cache, signal: controller.signal }),
        (delta) => deltas.push(delta),
      ),
    ).rejects.toMatchObject({ code: 'ABORTED' });
    expect(deltas).toEqual(['一']);
    expect(await cache.count()).toBe(0);
  });

  it('空白文本不调用引擎也不写缓存，原样返回', async () => {
    const cache = new TranslationCache(new MemoryStorage());
    const streamed = streamingEngine(async () => {
      throw new Error('不应调用引擎');
    });
    const deltas: string[] = [];
    const result = await translateStream('  \n ', deps(streamed.engine, { cache }), (delta) => deltas.push(delta));
    expect(result).toBe('  \n ');
    expect(streamed.calls).toBe(0);
    expect(deltas).toEqual([]);
    expect(await cache.count()).toBe(0);
  });
});
