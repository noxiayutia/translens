/**
 * T2：**共享样式表**。
 *
 * 为什么要有它（T2 的问题原文）：`createHost()` 原来给**每个**宿主插一份 `<style>`，
 * 500 段页面 = 500 次 CSS 解析，全压在按完 Alt+W 的那一个任务里。构造式样式表让"解析"
 * 只发生一次（每个 document、每种模式一个 `CSSStyleSheet`），宿主只是 `adoptedStyleSheets`
 * 里多一个引用。
 *
 * 两条纪律：
 * 1. **按 document 单例**：`CSSStyleSheet` 不能跨文档共享（构造式样式表有归属文档的概念，
 *    跨文档 adopt 会抛）。所以这里是 `WeakMap<Document, Map<mode, sheet>>`。
 * 2. **拿不到就返回 null，调用方退回 `<style>`**：jsdom 与老浏览器都没有
 *    `CSSStyleSheet` 构造器 / `adoptedStyleSheets`。共享是**优化**，不是正确性的前提——
 *    没它就退回 T1 之前那份行为，绝不能因此挂不上译文。
 */
import type { DisplayMode } from '../shared/settings';

/** 每个 document、每种模式一份；`WeakMap` 让文档被回收时表也跟着走。 */
const sheets = new WeakMap<Document, Map<string, CSSStyleSheet>>();
/** 页面级进度条的共享样式表：与译文宿主分开一份，按 document 单例。 */
const progressSheets = new WeakMap<Document, CSSStyleSheet>();

/**
 * 取出（必要时构造）这个 document 在这种模式下的共享样式表。
 *
 * @returns 共享表；环境不支持时返回 `null`（调用方负责退回 `<style>` 元素）。
 */
export function getSharedSheet(doc: Document, mode: DisplayMode): CSSStyleSheet | null {
  // 环境不支持构造式样式表：jsdom（单测）与老浏览器都走这条，退回 `<style>` 元素。
  if (typeof CSSStyleSheet === 'undefined') return null;
  let byMode = sheets.get(doc);
  if (byMode === undefined) {
    byMode = new Map<string, CSSStyleSheet>();
    sheets.set(doc, byMode);
  }
  const hit = byMode.get(mode);
  if (hit !== undefined) return hit;
  const sheet = new CSSStyleSheet();
  // `replaceSync`：同步替换，保证"挂上宿主那一刻样式就已经生效"——
  // 换成 `replace()`（异步）会出现一帧无样式的译文闪动，那正是 T2 要消掉的东西。
  sheet.replaceSync(mode === 'translated-only' ? TRANSLATION_INLINE_CSS : TRANSLATION_CSS);
  byMode.set(mode, sheet);
  return sheet;
}

/**
 * 取出（必要时构造）这个 document 上的进度条共享样式表。
 *
 * @returns 共享表；环境不支持构造式样式表时返回 `null`（调用方退回 `<style>`）。
 */
export function getProgressSharedSheet(doc: Document): CSSStyleSheet | null {
  if (typeof CSSStyleSheet === 'undefined') return null;
  const hit = progressSheets.get(doc);
  if (hit !== undefined) return hit;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(PROGRESS_CSS);
  progressSheets.set(doc, sheet);
  return sheet;
}

/** 测试用：丢掉某个 document 上的共享表（模拟"新文档"或重来的场景）。 */
export function resetSharedSheets(doc: Document): void {
  sheets.delete(doc);
  progressSheets.delete(doc);
}

/**
 * 注入译文宿主的 Shadow DOM。
 * 页面 CSS 进不来，译文样式也出不去，双向隔离。
 */
export const TRANSLATION_CSS = `
  :host { display: block; }
  .jy-body {
    display: block;
    margin: 0.35em 0 0.15em;
    line-height: 1.6;
    font-size: 0.97em;
    color: #2b6cb0;
    border-left: 2px solid rgba(43, 108, 176, 0.35);
    padding-left: 0.6em;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .jy-body.jy-pending { color: #9aa5b1; border-left-color: rgba(154, 165, 177, 0.35); }
  .jy-body.jy-error { color: #b3261e; border-left-color: rgba(179, 38, 30, 0.35); }
  .jy-retry {
    margin-left: 0.5em;
    padding: 0 0.5em;
    font: inherit;
    font-size: 0.85em;
    color: inherit;
    background: transparent;
    border: 1px solid currentColor;
    border-radius: 4px;
    cursor: pointer;
  }
`;

/**
 * 「仅译文」模式的译文样式：**刻意做到样式透明**。
 *
 * 这个模式下译文是**替代**原文的，所以它必须长得和原文一模一样。上面那套区分性样式
 * 在这里每一条都是破坏，而且是实测踩出来的（apple.com 的小按钮）：
 *
 * - 硬编码 `color` 会盖掉元素自己的颜色 —— `.button` 是白字蓝底，译文变成蓝底上的深蓝字，
 *   几乎看不见；
 * - `border-left` + `padding-left` 给按钮凭空加了约 11px 宽（用户报的「变长了」）；
 * - `margin` 与 `line-height: 1.6` 撑高行盒（用户报的「大小变了」）；
 * - `font-size: 0.97em` 让字号与周围文字脱节（用户报的「字体大小变了」）；
 * - `display: block` 把 `<a class="button">` 里的行内文字撑成块，直接换行。
 *
 * 所以这里一律走 `inherit`，并用 `display: inline` 让文字回到原来的行内流里。
 * `white-space` 也必须继承：按钮常写 `nowrap`，我们若强行 `pre-wrap` 就会让它撑成两行。
 *
 * 只有**错误态**保留颜色 —— 那是有意要跳出来的信号，不是排版。
 */
export const TRANSLATION_INLINE_CSS = `
  :host { display: inline; }
  .jy-body {
    display: inline;
    margin: 0;
    padding: 0;
    border: 0;
    font: inherit;
    line-height: inherit;
    color: inherit;
    white-space: inherit;
    overflow-wrap: break-word;
  }
  .jy-body.jy-pending { opacity: 0.55; }
  .jy-body.jy-error { color: #b3261e; }
  .jy-retry {
    margin-left: 0.4em;
    padding: 0 0.4em;
    font: inherit;
    font-size: 0.85em;
    color: inherit;
    background: transparent;
    border: 1px solid currentColor;
    border-radius: 4px;
    cursor: pointer;
  }
`;

/**
 * 页面级进度条的样式：全部收在 Shadow DOM 里，宿主网页的全局 CSS 进不来。
 *
 * `:host` 与内部容器都先 `all: initial` 再显式声明需要的属性——宿主页面一条
 * `div { ... }` / `* { ... }` 不能把它改成别的样子。`:host([hidden]) { display: none; }`
 * 必须显式写：`display: block` 的优先级会盖掉 UA 样式表里的 `[hidden]` 规则。
 */
export const PROGRESS_CSS = `
  :host {
    all: initial !important;
    position: fixed !important;
    z-index: 2147483646 !important;
    left: 12px !important;
    bottom: 12px !important;
    pointer-events: none !important;
    display: block !important;
  }
  :host([hidden]) { display: none !important; }
  .jy-progress-box {
    all: initial;
    display: inline-block;
    box-sizing: border-box;
    padding: 6px 10px;
    border-radius: 6px;
    background: rgba(17, 24, 39, 0.85);
    color: #fff;
    font: 12px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
    pointer-events: none;
    white-space: nowrap;
  }
`;
