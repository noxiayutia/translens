import { describe, expect, it } from 'vitest';
import {
  createCacheKeyFactory,
  translateBatch,
  translateStream,
  type BatchDeps,
} from '../../src/background/scheduler';
import { TranslationCache } from '../../src/core/cache';
import type { PromptPreset } from '../../src/core/prompt-presets';
import type { TranslateRequest, Translator } from '../../src/engines/types';
import { MemoryStorage } from '../helpers/memory-storage';

interface SeenRequest {
  texts: string[];
  promptPreset?: PromptPreset;
  pageTitle?: string;
  context?: string;
}

function capturingEngine(): { engine: Translator; requests: SeenRequest[] } {
  const requests: SeenRequest[] = [];
  const engine: Translator = {
    id: 'fake',
    name: 'Fake',
    needsKey: false,
    supportsGlossary: true,
    needsModel: true,
    async translate(request: TranslateRequest): Promise<string[]> {
      requests.push(request);
      return request.texts.map((text) => `译:${text}`);
    },
  };
  return { engine, requests };
}

function streamingEngine(): { engine: Translator; requests: SeenRequest[] } {
  const { engine, requests } = capturingEngine();
  engine.translateStream = async (request: TranslateRequest, _config, onDelta) => {
    requests.push(request);
    const text = `译:${request.texts[0]}`;
    onDelta(text);
    return text;
  };
  return { engine, requests };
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

describe('createCacheKeyFactory：预设隔离与默认兼容', () => {
  const base = {
    engine: { id: 'fake' },
    engineConfig: {},
    sourceLang: 'auto',
    targetLang: 'zh-Hans',
  };

  it('省略预设与 default 完全一致；非默认预设彼此隔离', () => {
    const omitted = createCacheKeyFactory(base);
    const explicitDefault = createCacheKeyFactory({ ...base, promptPreset: 'default' });
    const tech = createCacheKeyFactory({ ...base, promptPreset: 'tech' });
    const natural = createCacheKeyFactory({ ...base, promptPreset: 'natural' });

    expect(explicitDefault('Hello')).toBe(omitted('Hello'));
    expect(tech('Hello')).not.toBe(omitted('Hello'));
    expect(natural('Hello')).not.toBe(omitted('Hello'));
    expect(natural('Hello')).not.toBe(tech('Hello'));
  });
});

describe('translateBatch：pageTitle 不进缓存键、promptPreset 进缓存键', () => {
  it('同一文本换 pageTitle 仍命中同一缓存条目，不重复调用引擎', async () => {
    const cache = new TranslationCache(new MemoryStorage());
    const { engine, requests } = capturingEngine();
    const shared = deps(engine, { cache });

    const first = await translateBatch([{ id: 'a', text: 'Hello' }], { ...shared, pageTitle: 'Page A' });
    const second = await translateBatch([{ id: 'b', text: 'Hello' }], { ...shared, pageTitle: 'Page B' });

    expect(requests).toHaveLength(1);
    expect(requests[0].pageTitle).toBe('Page A');
    expect(first[0].text).toBe('译:Hello');
    expect(second[0].text).toBe('译:Hello');
    await expect(cache.count()).resolves.toBe(1);
  });

  it('换 promptPreset 不命中旧缓存，且预设与 pageTitle 一起透传给引擎', async () => {
    const cache = new TranslationCache(new MemoryStorage());
    const { engine, requests } = capturingEngine();
    const shared = deps(engine, { cache });

    await translateBatch([{ id: 'a', text: 'Hello' }], {
      ...shared,
      promptPreset: 'tech',
      pageTitle: 'API Docs',
    });
    await translateBatch([{ id: 'b', text: 'Hello' }], {
      ...shared,
      promptPreset: 'natural',
      pageTitle: 'API Docs',
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ promptPreset: 'tech', pageTitle: 'API Docs' });
    expect(requests[1]).toMatchObject({ promptPreset: 'natural', pageTitle: 'API Docs' });
    await expect(cache.count()).resolves.toBe(2);
  });

  it('default 预设与省略 preset 共用同一条缓存（历史键兼容）', async () => {
    const cache = new TranslationCache(new MemoryStorage());
    const { engine, requests } = capturingEngine();
    const shared = deps(engine, { cache });

    await translateBatch([{ id: 'a', text: 'Hello' }], shared);
    await translateBatch([{ id: 'b', text: 'Hello' }], { ...shared, promptPreset: 'default' });

    expect(requests).toHaveLength(1);
    await expect(cache.count()).resolves.toBe(1);
  });

  it('省略 pageTitle / promptPreset 时请求对象不凭空带这两个键', async () => {
    const { engine, requests } = capturingEngine();
    await translateBatch([{ id: 'a', text: 'Hello' }], deps(engine));
    expect('pageTitle' in requests[0]).toBe(false);
    expect('promptPreset' in requests[0]).toBe(false);
  });
});

describe('translateStream：与批量共用同一套缓存键规则', () => {
  it('pageTitle 变化不影响缓存命中；promptPreset 不同则分别请求', async () => {
    const cache = new TranslationCache(new MemoryStorage());
    const { engine, requests } = streamingEngine();
    const shared = deps(engine, { cache });

    const first = await translateStream('Hello', { ...shared, pageTitle: 'Page A' });
    const second = await translateStream('Hello', { ...shared, pageTitle: 'Page B' });
    expect(first).toBe('译:Hello');
    expect(second).toBe('译:Hello');
    expect(requests).toHaveLength(1);
    expect(requests[0].pageTitle).toBe('Page A');

    await translateStream('Hello', { ...shared, pageTitle: 'Page A', promptPreset: 'tech' });
    await translateStream('Hello', { ...shared, pageTitle: 'Page A', promptPreset: 'natural' });
    expect(requests.map((request) => request.promptPreset)).toEqual([undefined, 'tech', 'natural']);
    expect(requests[1].pageTitle).toBe('Page A');
    expect(requests[2].pageTitle).toBe('Page A');
    await expect(cache.count()).resolves.toBe(3);
  });

  it('default 预设与省略 preset 的流式缓存键一致', async () => {
    const cache = new TranslationCache(new MemoryStorage());
    const { engine, requests } = streamingEngine();
    const shared = deps(engine, { cache });

    await translateStream('Hello', shared);
    await translateStream('Hello', { ...shared, promptPreset: 'default' });
    expect(requests).toHaveLength(1);
    await expect(cache.count()).resolves.toBe(1);
  });
});
