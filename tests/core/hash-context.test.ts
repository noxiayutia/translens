import { describe, expect, it } from 'vitest';
import {
  buildCacheKey,
  CONTEXT_HASH_VERSION,
  contextHash,
  hashString,
  type CacheKeyParts,
} from '../../src/core/hash';

const base: CacheKeyParts = {
  engineId: 'p-a',
  configHash: 'cfg-openai-gpt-4o-mini',
  sourceLang: 'auto',
  targetLang: 'zh-Hans',
  glossaryHash: '',
  promptHash: '',
  tokenSignature: '',
  text: 'fork',
};

const legacyFields = [
  base.engineId,
  base.configHash,
  base.sourceLang,
  base.targetLang,
  base.glossaryHash,
  base.promptHash,
  base.tokenSignature,
  base.text,
];

describe('buildCacheKey：上下文只追加、旧 key 不变', () => {
  it('缺省/undefined/空串 context 的 key 与旧算法逐字节一致', () => {
    const legacy = hashString(legacyFields.join('\u0000'));
    expect(buildCacheKey(base)).toBe(legacy);
    expect(buildCacheKey({ ...base, context: undefined })).toBe(legacy);
    expect(buildCacheKey({ ...base, context: '' })).toBe(legacy);
  });

  it('带 context 时追加带版本的指纹：与旧 key 不同、同 context 稳定、不同 context 分离', () => {
    const legacy = buildCacheKey(base);
    const withContext = buildCacheKey({ ...base, context: 'Click the fork button to copy the repo.' });
    expect(withContext).not.toBe(legacy);
    expect(buildCacheKey({ ...base, context: 'Click the fork button to copy the repo.' })).toBe(withContext);
    expect(buildCacheKey({ ...base, context: 'Fork the repository to start a new stage.' })).not.toBe(withContext);
    // 规范化后的同一句得到同一 key（规范化在后台做，这里验证给定同一规范化串结果稳定）。
    expect(buildCacheKey({ ...base, context: 'Click the fork button to copy the repo.' })).toBe(withContext);
  });

  it('上下文指纹带版本号、与普通文本哈希区分开', () => {
    expect(CONTEXT_HASH_VERSION).toBe('v1');
    const context = 'Click the fork button to copy the repo.';
    expect(contextHash(context)).not.toBe(hashString(context));
    expect(contextHash(context)).toBe(hashString(`${CONTEXT_HASH_VERSION}\u0000${context}`));
    const expected = hashString([...legacyFields, `context:${contextHash(context)}`].join('\u0000'));
    expect(buildCacheKey({ ...base, context })).toBe(expected);
  });
});

it('缓存键统一折叠上下文空白，纯空白等同无上下文', () => {
  const key = (context: string) => buildCacheKey({ ...base, context });
  expect(key('  Use\n a fork. ')).toBe(key('Use a fork.'));
  expect(key('  \t')).toBe(buildCacheKey(base));
});
