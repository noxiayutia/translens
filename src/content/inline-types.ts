// src/content/inline-types.ts

/**
 * 悬停/划词共用的翻译入口类型。
 *
 * 它是一个**契约**而不是消息协议：index.ts 负责把它接到 `STREAM_PORT` +
 * `streamInline`（流式解析、缓存、取消都在后台那一侧），hover/selection 只消费这个形状，
 * 于是两个模块都能在没有 chrome 替身的环境里单测。
 */
export type InlineTranslation = { ok: true; text: string } | { ok: false; message: string };

/**
 * 流式/可取消的调用选项。两个字段都必填：
 * - `signal`：浮层关闭或被替换时必须立刻中止在飞请求（不只是忽略结果）；
 * - `onDelta`：译文增量；接收方只按安全文本追加，迟到的增量必须自行忽略。
 */
export interface InlineOptions {
  signal: AbortSignal;
  onDelta: (delta: string) => void;
  /**
   * 划词时的选区上下文（选区所在原句；悬停不传）。
   *
   * 只在划词链路里由 `selection.ts` 在选区当下快照下来、经 `stream-client.ts` 送进
   * `StreamStart.context`；后台会重新规范化并限长，同一份规范化结果同时用于
   * 提示词与缓存键（见 `content/selection-context.ts` 与 `background/scheduler.ts`）。
   */
  context?: string;
  /**
   * 当前页面标题（可选）：悬停/划词未显式传入时由内容脚本从页面标题清洗得到，
   * 只用于提示词语境消歧，不影响缓存键。
   */
  pageTitle?: string;
}

export type InlineTranslator = (text: string, options?: InlineOptions) => Promise<InlineTranslation>;

/** 请求在飞时气泡里的占位文案。两个模块共用，措辞与整页翻译的 pending 态一致。 */
export const PENDING_TEXT = '翻译中…';
