import { describe, expect, it } from 'vitest';
import {
  getPromptPresetText,
  isPromptPreset,
  MAX_PAGE_TITLE_CHARS,
  PROMPT_PRESETS,
  sanitizePageTitle,
} from '../../src/core/prompt-presets';

describe('PROMPT_PRESETS 内置风格预设', () => {
  it('提供 default / tech / natural 三套，且 default 的提示词为空串（兼容历史缓存键）', () => {
    expect(PROMPT_PRESETS.map((preset) => preset.value)).toEqual(['default', 'tech', 'natural']);
    expect(PROMPT_PRESETS.map((preset) => preset.label)).toEqual(['标准均衡', '技术文档 / GitHub', '自然意译']);
    const byValue = new Map(PROMPT_PRESETS.map((preset) => [preset.value, preset]));
    expect(byValue.get('default')?.prompt).toBe('');
    for (const preset of PROMPT_PRESETS) {
      expect(preset.description.length).toBeGreaterThan(0);
    }
  });

  it('tech 预设覆盖技术文档语境与常见开发术语保留', () => {
    const prompt = getPromptPresetText('tech');
    expect(prompt).toMatch(/technical documentation/i);
    expect(prompt).toMatch(/software development/i);
    for (const term of ['PR', 'Issue', 'Commit', 'Hook', 'Token', 'SDK', 'CLI']) {
      expect(prompt).toContain(term);
    }
    expect(prompt).toMatch(/identifiers/i);
    expect(prompt).toMatch(/file paths/i);
    expect(prompt).toMatch(/command-line arguments/i);
  });

  it('natural 预设要求减少翻译腔、按母语表达重组并适合长文讨论帖', () => {
    const prompt = getPromptPresetText('natural');
    expect(prompt).toMatch(/translationese/i);
    expect(prompt).toMatch(/native speaker/i);
    expect(prompt).toMatch(/long-form articles/i);
    expect(prompt).toMatch(/discussion threads/i);
    expect(prompt).toMatch(/preserving the original meaning/i);
  });
});

describe('isPromptPreset / getPromptPresetText', () => {
  it('只认三个合法值', () => {
    for (const value of ['default', 'tech', 'natural']) {
      expect(isPromptPreset(value)).toBe(true);
    }
    for (const value of [undefined, null, '', 'fast', 'TECH', 1, {}, []]) {
      expect(isPromptPreset(value)).toBe(false);
    }
  });

  it('缺失或非法预设返回空串；default 也返回空串', () => {
    expect(getPromptPresetText()).toBe('');
    expect(getPromptPresetText('default')).toBe('');
    expect(getPromptPresetText('unknown' as never)).toBe('');
    expect(getPromptPresetText('tech').length).toBeGreaterThan(0);
    expect(getPromptPresetText('natural').length).toBeGreaterThan(0);
  });
});

describe('sanitizePageTitle 页面标题清洗与截断', () => {
  it('非字符串一律视为缺失', () => {
    for (const raw of [undefined, null, 42, true, {}, [], () => 'x']) {
      expect(sanitizePageTitle(raw)).toBeUndefined();
    }
  });

  it('折叠换行与多余空白并 trim；纯空白为空视为缺失', () => {
    expect(sanitizePageTitle('  API\n\nDocs\tHome  ')).toBe('API Docs Home');
    expect(sanitizePageTitle('   \n\t  ')).toBeUndefined();
    expect(sanitizePageTitle('')).toBeUndefined();
  });

  it('不超过 120 字符时原样保留', () => {
    const exact = 'a'.repeat(MAX_PAGE_TITLE_CHARS);
    expect(sanitizePageTitle(exact)).toBe(exact);
    expect(sanitizePageTitle(`\n ${exact} \n`)).toBe(exact);
  });

  it('超过 120 字符时截断到 120 字符', () => {
    const long = 'b'.repeat(MAX_PAGE_TITLE_CHARS + 20);
    const sanitized = sanitizePageTitle(long);
    expect(sanitized).toBe('b'.repeat(MAX_PAGE_TITLE_CHARS));
    expect(sanitized?.length).toBe(MAX_PAGE_TITLE_CHARS);
  });

  it('截断不切裂 UTF-16 高代理对', () => {
    // 119 个 ASCII + 1 个 emoji（占 2 个 UTF-16 码元）刚好跨过 120 的截断线。
    const raw = `${'a'.repeat(MAX_PAGE_TITLE_CHARS - 1)}😀`;
    const sanitized = sanitizePageTitle(raw);
    expect(sanitized).toBe('a'.repeat(MAX_PAGE_TITLE_CHARS - 1));
    expect(sanitized).not.toMatch(/[\uD800-\uDFFF]/);
    expect(sanitized?.length).toBe(MAX_PAGE_TITLE_CHARS - 1);

    // 118 + emoji 恰好是 120 个码元：完整保留，不能平白丢字符。
    const fits = `${'a'.repeat(MAX_PAGE_TITLE_CHARS - 2)}😀`;
    expect(sanitizePageTitle(fits)).toBe(fits);
  });
});
