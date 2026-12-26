import { describe, expect, it } from 'vitest';
import { buildCacheKey, hashString, type CacheKeyParts } from '../../src/core/hash';
import { getPromptPresetText } from '../../src/core/prompt-presets';

const base: CacheKeyParts = {
  engineId: 'p-a',
  configHash: 'cfg-openai-gpt-4o-mini',
  sourceLang: 'auto',
  targetLang: 'zh-Hans',
  glossaryHash: '',
  promptHash: '',
  tokenSignature: '',
  text: 'Hello world',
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

describe('buildCacheKey：promptPreset 兼容与隔离', () => {
  it('省略 promptPreset 与 default 的缓存键逐字节一致，且等于旧算法', () => {
    const legacy = hashString(legacyFields.join('\u0000'));
    expect(buildCacheKey(base)).toBe(legacy);
    expect(buildCacheKey({ ...base, promptPreset: 'default' })).toBe(legacy);
  });

  it('不同非默认预设产生不同缓存键，且彼此隔离', () => {
    const tech = buildCacheKey({ ...base, promptPreset: 'tech' });
    const natural = buildCacheKey({ ...base, promptPreset: 'natural' });
    const fallback = buildCacheKey(base);
    expect(tech).not.toBe(fallback);
    expect(natural).not.toBe(fallback);
    expect(tech).not.toBe(natural);
  });

  it('非默认预设的键按约定追加 preset:<预设>:<文案哈希>', () => {
    for (const preset of ['tech', 'natural'] as const) {
      const expected = hashString(
        [...legacyFields, `preset:${preset}:${hashString(getPromptPresetText(preset))}`].join('\u0000'),
      );
      expect(buildCacheKey({ ...base, promptPreset: preset })).toBe(expected);
    }
  });

  it('pageTitle 不进入 CacheKeyParts；即使误传额外字段也不影响缓存键', () => {
    expect(base).not.toHaveProperty('pageTitle');
    const withTitle = { ...base, pageTitle: 'API Docs' } as CacheKeyParts;
    expect(buildCacheKey(withTitle)).toBe(buildCacheKey(base));
    expect(buildCacheKey({ ...base, promptPreset: 'tech', pageTitle: 'A' } as CacheKeyParts)).toBe(
      buildCacheKey({ ...base, promptPreset: 'tech', pageTitle: 'B' } as CacheKeyParts),
    );
  });
});
