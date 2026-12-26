import { normalizeText } from './lang';
import { getPromptPresetText, type PromptPreset } from './prompt-presets';

/**
 * 32 位双通道哈希（FNV-1a + murmur 混合）。
 * 同步、无依赖，在 content script 与 service worker 中结果一致。
 */
export function hashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x1000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
  }
  return `${input.length.toString(36)}-${h1.toString(36)}-${h2.toString(36)}`;
}

export interface CacheKeyParts {
  engineId: string;
  /**
   * 引擎配置指纹（接口地址 + 模型名）。
   * 用户可以随时改模型（gpt-4o-mini → gpt-4o）或接口地址，
   * 这两项不参与 key 就会命中上一个模型的旧译文。
   * **apiKey 不进这里**：换 key 不该让全部缓存失效；且哈希输入会落进 storage，
   * 密钥不该出现在缓存键的输入里。它只影响鉴权，不影响译文本身。
   * **档案 id 也不进这里**（v3 的多服务商档案时代）：决定译文的是"哪个地址上的哪个模型"，
   * 同地址同模型的两个档案理应是同一份缓存；把档案 id 混进来会让它们无谓地各存一份。
   */
  configHash: string;
  /**
   * 源语言。`sourceLang` 是设置项，会一路传到 `TranslateRequest.from`；它不参与 key 时，
   * 用户把「自动检测」改成某个具体源语言（或反过来）之后，同一个引擎、同一段文本、同一个
   * 目标语言会命中**按另一种源语言语义**翻出来的旧译文，而且事后无法自愈。
   * 今天唯一的适配器还没真的读 `from`（`openai-compat` 从没用过 `request.from`），所以这条
   * 还没有可观察的错误；等接上就用错语义——key 必须在那之前就带上它。
   */
  sourceLang: string;
  targetLang: string;
  glossaryHash: string;
  promptHash: string;
  /**
   * 行内 token 指纹（T1）。
   *
   * **必填而不是可选**：段文本里行内代码是占位符 `{{n}}`，`Call {{1}} once` 在
   * `useEffect` 与 `useLayoutEffect` 两种页面上**逐字相同**——少了这一项，两条不同的
   * 译文共用同一个 key，用户看到 `useLayoutEffect` 被翻成 `useEffect`，而且事后无法自愈
   * （T1 风险第 2 条）。做成可选就等于给"忘了传"留一个静默错译的位置。
   * 没有 token 的段传 `''`（`inline-token.ts` 的 `tokenSignature(undefined)` 就是这个值）。
   */
  tokenSignature: string;
  /**
   * 选区上下文（单段流式请求的消歧原句）。可选，且**只有非空时才进入 key**：
   * 没有上下文的旧 key 逐字节不变；带上下文的 key 追加一项带版本号的上下文指纹。
   * 传入前必须已规范化（后台统一 `normalizeText` + 限长），避免同一句的空白差异
   * 产出两个缓存条目，也保证提示词与缓存键读到的是同一份字符串。
   */
  context?: string;
  /**
   * 翻译风格预设。可选，且**只有非 default 时才进入 key**：
   * 缺省或 `'default'` 的旧 key 逐字节不变；非默认预设追加带文案指纹的字段，
   * 既隔离不同预设，也让未来微调预设文案时自动失效旧缓存。
   */
  promptPreset?: PromptPreset;
  text: string;
}

/** 上下文指纹的版本标记：将来上下文进入 key 的方式变了，换版本即可让新旧条目自然分家。 */
export const CONTEXT_HASH_VERSION = 'v1';

/** 带版本的上下文指纹：与普通字段分开追加，且不会被误当成文本本身。 */
export function contextHash(context: string): string {
  return hashString(`${CONTEXT_HASH_VERSION}\u0000${context}`);
}

/** 用 \u0000 分隔，避免字段拼接产生歧义（如 ("ab","c") 与 ("a","bc")）。 */
export function buildCacheKey(parts: CacheKeyParts): string {
  const fields = [
    parts.engineId,
    parts.configHash,
    parts.sourceLang,
    parts.targetLang,
    parts.glossaryHash,
    parts.promptHash,
    parts.tokenSignature,
    parts.text,
  ];
  // 空串与缺省同义（后台规范化后空上下文按缺省处理），这样旧 key 永远逐字节不变。
  const context = normalizeText(parts.context);
  if (context) fields.push(`context:${contextHash(context)}`);
  // default 与缺省同义：不追加任何字段，保证历史缓存键逐字节不变。
  if (parts.promptPreset !== undefined && parts.promptPreset !== 'default') {
    fields.push(`preset:${parts.promptPreset}:${hashString(getPromptPresetText(parts.promptPreset))}`);
  }
  return hashString(fields.join('\u0000'));
}
