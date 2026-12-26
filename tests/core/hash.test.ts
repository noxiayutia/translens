import { describe, expect, it } from 'vitest';
import { buildCacheKey, hashString } from '../../src/core/hash';

describe('hashString', () => {
  it('同样的输入得到同样的输出', () => {
    expect(hashString('hello world')).toBe(hashString('hello world'));
  });

  it('不同输入得到不同输出', () => {
    expect(hashString('hello')).not.toBe(hashString('hellp'));
  });

  it('能处理空字符串', () => {
    expect(hashString('')).toMatch(/^0-[0-9a-z]+-[0-9a-z]+$/);
  });

  it('能处理中文与 emoji', () => {
    expect(hashString('你好🌏')).toBe(hashString('你好🌏'));
    expect(hashString('你好🌏')).not.toBe(hashString('你好🌍'));
  });
});

describe('buildCacheKey', () => {
  const base = {
    engineId: 'p-a',
    configHash: 'cfg-openai-gpt-4o-mini',
    sourceLang: 'auto',
    targetLang: 'zh-Hans',
    glossaryHash: '',
    promptHash: '',
    tokenSignature: '',
    text: 'Hello world',
  };

  it('同样的字段得到同样的 key', () => {
    expect(buildCacheKey(base)).toBe(buildCacheKey({ ...base }));
  });

  it('任一字段变化都会改变 key', () => {
    const key = buildCacheKey(base);
    expect(buildCacheKey({ ...base, text: 'Hello world!' })).not.toBe(key);
    expect(buildCacheKey({ ...base, engineId: 'p-b' })).not.toBe(key);
    expect(buildCacheKey({ ...base, targetLang: 'ja' })).not.toBe(key);
    expect(buildCacheKey({ ...base, glossaryHash: 'abc' })).not.toBe(key);
    expect(buildCacheKey({ ...base, promptHash: 'abc' })).not.toBe(key);
    expect(buildCacheKey({ ...base, configHash: 'cfg-openai-gpt-4o' })).not.toBe(key);
  });

  /**
   * token 指纹（T1 风险第 2 条，静默错译）：段文本里行内代码是占位符，
   * `Call {{1}} once` 在 `useEffect` / `useLayoutEffect` 两种页面上**逐字相同**。
   * 少了这一项就会命中同一条缓存 —— 用户看到后一个标识符被翻成前一个，且无法自愈。
   */
  it('同样的文本 + 不同的 token 指纹得到不同的 key', () => {
    const withToken = { ...base, text: 'Call {{1}} once', tokenSignature: 'useEffect' };
    expect(buildCacheKey(withToken)).not.toBe(buildCacheKey({ ...withToken, tokenSignature: 'useLayoutEffect' }));
    expect(buildCacheKey(withToken)).toBe(buildCacheKey({ ...withToken }));
  });

  /**
   * 源语言是设置项、会一路传到 `TranslateRequest.from`，不参与 key 就会命中按另一种
   * 源语言语义翻出来的旧译文（今天唯一的适配器还没读 `from`——`openai-compat` 从没用过
   * `request.from`，所以这条是防御性的：
   * 等接上就用错语义，而且事后无法自愈）。
   */
  it('源语言变化会改变 key', () => {
    const key = buildCacheKey(base);
    expect(buildCacheKey({ ...base, sourceLang: 'en' })).not.toBe(key);
    expect(buildCacheKey({ ...base, sourceLang: 'ja' })).not.toBe(key);
    // 'auto' 与具体语言是两种语义，不能共用 key。
    expect(buildCacheKey({ ...base, sourceLang: 'zh-Hans' })).not.toBe(key);
  });
});
