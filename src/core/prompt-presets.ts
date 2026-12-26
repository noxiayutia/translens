import { normalizeText } from './lang';

/** 翻译风格预设的合法取值。 */
export type PromptPreset = 'default' | 'tech' | 'natural';

export interface PromptPresetOption {
  value: PromptPreset;
  label: string;
  description: string;
  prompt: string;
}

/**
 * 内置的三套翻译风格预设。
 *
 * `default` 的 prompt 是空串：它沿用内置翻译约束，因此与历史缓存键逐字节兼容。
 * 另外两套只追加克制的英文风格指令，不覆盖内置的编号/占位符/术语表规则。
 */
export const PROMPT_PRESETS: ReadonlyArray<PromptPresetOption> = [
  {
    value: 'default',
    label: '标准均衡',
    description: '沿用内置翻译约束，准确贴合原文。',
    prompt: '',
  },
  {
    value: 'tech',
    label: '技术文档 / GitHub',
    description: '面向技术文档与软件开发语境，保留标识符与常见开发术语。',
    prompt:
      'Style preference (technical documentation and software development): use precise, concise wording. ' +
      'Keep code identifiers, API names, library names, file paths, command-line arguments and placeholders verbatim. ' +
      'Preserve common development terms and abbreviations such as PR, Issue, Commit, Hook, Token, SDK and CLI instead of force-translating them.',
  },
  {
    value: 'natural',
    label: '自然意译',
    description: '减少翻译腔，按自然流畅的母语表达重组，适合长文与讨论帖。',
    prompt:
      'Style preference (natural phrasing): use fluent, natural phrasing that reads like it was written by a native speaker. ' +
      'Reduce translationese by restructuring word order and expressions to follow natural target-language usage while preserving the original meaning and all key information. ' +
      'This style suits long-form articles, blog posts and discussion threads.',
  },
];

export function isPromptPreset(value: unknown): value is PromptPreset {
  return value === 'default' || value === 'tech' || value === 'natural';
}

/** 取预设对应的风格提示词；缺省或非法值按 `default` 返回空串。 */
export function getPromptPresetText(preset?: PromptPreset): string {
  if (!isPromptPreset(preset)) return '';
  return PROMPT_PRESETS.find((option) => option.value === preset)?.prompt ?? '';
}

/** 页面标题进入提示词前的最大 UTF-16 长度。 */
export const MAX_PAGE_TITLE_CHARS = 120;

/**
 * 清洗页面标题，供提示词的语境消歧使用。
 *
 * 非字符串视为缺失；折叠换行与多余空白并 trim；空串返回 undefined；
 * 超长截断到 120 个 UTF-16 码元，且不切裂高代理对。
 */
export function sanitizePageTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = normalizeText(raw);
  if (normalized === '') return undefined;
  if (normalized.length <= MAX_PAGE_TITLE_CHARS) return normalized;
  let cut = MAX_PAGE_TITLE_CHARS;
  if (/[\uD800-\uDBFF]/.test(normalized[cut - 1] ?? '')) cut -= 1;
  return normalized.slice(0, cut).trim();
}
