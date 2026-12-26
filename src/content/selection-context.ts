// src/content/selection-context.ts
import { normalizeText } from '../core/lang';
import { createStyleLookup, isBlockDisplay, isEditable, isHidden } from './extractor';

/**
 * 划词消歧上下文（surrounding sentence）提取。
 *
 * 只给划词用：短选区（≤120 字符、不是整句/多句、没有换行、明显短于所在块）才需要
 * 一句原句帮模型消歧；整句或整段划词本身已经够清楚，再带上下文只是重复发送。
 *
 * 关键点是**按真实 Range 边界定位**：选区出现在块里的哪个偏移必须从 Range 的
 * start/end（文本节点偏移或元素子节点偏移都认）算出来，不能拿选区文本去 `indexOf`——
 * 同一个块里重复出现的词（如两个 `fork`）会定位错，裁出来的原句就来自另一处。
 *
 * 排除区域（`pre`/`code`/`script`/`style`/`data-jy-root`/可编辑区域）不参与提取，
 * 也不跨块：选区两端必须落在最近的同一个局部文本块里（p/li/td/th/blockquote/标题
 * 等，找不到显式标签时退回最近的块级祖先）。
 *
 * 返回的句子已经过 `normalizeText`（空白折叠、去首尾空白）并裁到 ≤300 字符；
 * 返回 `undefined` 表示这次不适合带上下文。后台还会再规范化并限一次长，并把同一份
 * 结果同时用在提示词与缓存键上（见 `background/service-worker.ts`）。
 */

/** 原始选区长度上限（超过它说明用户选的是长句/整段，不需要上下文）。 */
export const MAX_SELECTION_CHARS = 120;
/** 上下文原句规范化后的最大长度；超出时围绕选区前后裁剪。 */
export const MAX_CONTEXT_CHARS = 300;

/** 最近的「局部文本块」候选标签；按向上最近者优先。 */
const LOCAL_BLOCK_TAGS = new Set([
  'P',
  'LI',
  'TD',
  'TH',
  'BLOCKQUOTE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'DD',
  'DT',
  'FIGCAPTION',
  'CAPTION',
  'SUMMARY',
]);

/** 绝不从这些区域取上下文（插件浮层、代码、脚本/样式、可编辑草稿）。 */
const EXCLUDED_SELECTOR = 'pre, code, script, style, textarea, select, svg, canvas, iframe, [inert], [hidden], [aria-hidden="true"], [data-jy-root]';

/**
 * `<br>` 在扁平文本里的硬换行标记。
 *
 * 为什么不用 `\n`：DOM 源码里的换行（格式化缩进）在渲染时只是普通空白，不能当成句界；
 * 只有真正的 `<br>` 才把同一块切成两行。用私用区字符做哨兵，源码换行仍按普通空白折叠。
 */
const LINE_BREAK = '\uE000';
const SENTENCE_ENDS = new Set(['.', '!', '?', '。', '！', '？', '…']);
const CLOSERS = new Set(['"', "'", '”', '’', ')', ']', '}', '）', '】', '》']);

function isExcludedElement(element: Element): boolean {
  if (element.closest(EXCLUDED_SELECTOR) !== null) return true;
  return isEditable(element);
}

function nearestBoundaryBlock(node: Node): Element | null {
  const start = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  if (start === null) return null;
  const doc = start.ownerDocument;
  const body = doc.body;

  const styleOf = createStyleLookup();
  for (let cur: Element | null = start; cur && cur !== body && cur !== doc.documentElement; cur = cur.parentElement) {
    if (isExcludedElement(cur) || isHidden(cur, styleOf)) return null;
    if (LOCAL_BLOCK_TAGS.has(cur.tagName.toUpperCase()) || isBlockDisplay(styleOf(cur).display)) return cur;
  }
  return null;
}

// GitHub 常见的 Node.js、版本号和文件名中的点不是句界。
function endsSentence(text: string, i: number): boolean {
  if (text[i] === '.' && /[\p{L}\p{N}]/u.test(text[i + 1] ?? '')) return false;
  return SENTENCE_ENDS.has(text[i]);
}

interface FlatBlock {
  /** 块内可见文本（排除区域整棵子树跳过；`<br>` 记作 {@link LINE_BREAK}）。 */
  text: string;
  /** 每个被遍历节点在 `text` 里的起点/终点（元素也记，供元素子节点偏移映射）。 */
  starts: Map<Node, number>;
  ends: Map<Node, number>;
}

function flattenBlock(block: Element): FlatBlock {
  const styleOf = createStyleLookup();
  const starts = new Map<Node, number>();
  const ends = new Map<Node, number>();
  let text = '';
  const visit = (node: Node): void => {
    starts.set(node, text.length);
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.nodeValue ?? '';
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const element = node as Element;
      const tag = element.tagName.toUpperCase();
      if (isExcludedElement(element) || isHidden(element, styleOf)) {
        text += ' ';
      } else if (tag === 'BR' || (element !== block && (LOCAL_BLOCK_TAGS.has(tag) || isBlockDisplay(styleOf(element).display)))) {
        text += LINE_BREAK;
      } else {
        for (const child of Array.from(element.childNodes)) visit(child);
      }
    }
    ends.set(node, text.length);
  };
  visit(block);
  return { text, starts, ends };
}

/** 把 Range 边界点（容器 + 偏移）映射成扁平文本里的字符偏移。 */
function offsetOfPoint(flat: FlatBlock, container: Node, offset: number): number | undefined {
  if (container.nodeType === Node.TEXT_NODE) {
    const start = flat.starts.get(container);
    if (start === undefined) return undefined;
    const length = (container.nodeValue ?? '').length;
    return start + Math.max(0, Math.min(offset, length));
  }
  if (container.nodeType !== Node.ELEMENT_NODE) return undefined;
  if (!flat.starts.has(container)) return undefined;
  const children = container.childNodes;
  if (offset < 0) return undefined;
  if (offset < children.length) return flat.starts.get(children[offset]);
  return flat.ends.get(container);
}

function isCompleteSentence(text: string): boolean {
  const trimmed = text.replace(/[\s"'”’)\]}）】》]+$/u, '');
  return /[.!?。！？…]$/u.test(trimmed);
}

function hasMultipleSentences(text: string): boolean {
  // 中日文句末标点通常不带空格；西文句号后要有空白才算新句（避免 `v1.2`、域名误伤）。
  if (/[。！？…]\s*[\p{L}\p{N}]/u.test(text)) return true;
  return /[.!?]\s+[\p{L}\p{N}]/u.test(text);
}

function plainText(raw: string): string {
  return raw.split(LINE_BREAK).join(' ');
}

/**
 * 从真实 Range 边界提取选区所在原句；不满足安全/不冗余条件时返回 `undefined`。
 *
 * `rawSelection` 可传 `selection.toString()` 的原始文本（未规范化）；不传时退回
 * `range.toString()`。它只用于长度/换行/整句判定与核对，偏移定位始终走 Range。
 */
export function extractSelectionContext(range: Range, rawSelection?: string): string | undefined {
  if (!(range.startContainer instanceof Node) || !(range.endContainer instanceof Node)) return undefined;
  if (range.collapsed) return undefined;

  const rawSelected = rawSelection ?? range.toString();
  if (rawSelected.length === 0 || rawSelected.length > MAX_SELECTION_CHARS) return undefined;
  if (/[\r\n]/.test(rawSelected)) return undefined;
  const selectedNorm = normalizeText(rawSelected);
  if (selectedNorm.length === 0 || selectedNorm.length > MAX_SELECTION_CHARS) return undefined;
  // 完整句子或多句选区本身已给足上下文；再补一句只是重复。
  if (isCompleteSentence(selectedNorm) || hasMultipleSentences(selectedNorm)) return undefined;

  const block = nearestBoundaryBlock(range.startContainer);
  if (block === null) return undefined;
  // 禁止跨块：选区两端必须在同一个局部文本块里。
  if (nearestBoundaryBlock(range.endContainer) !== block) return undefined;

  const flat = flattenBlock(block);
  const startOffset = offsetOfPoint(flat, range.startContainer, range.startOffset);
  const endOffset = offsetOfPoint(flat, range.endContainer, range.endOffset);
  if (startOffset === undefined || endOffset === undefined || endOffset <= startOffset) return undefined;

  // Range 偏移算出的选区必须与浏览器报告的选区文本一致；不一致说明里面夹了被排除的
  // 内容（code/可编辑区/`<br>` 等）或边界映射对不上，按不安全处理直接放弃。
  const selectedFlat = flat.text.slice(startOffset, endOffset);
  if (selectedFlat.includes(LINE_BREAK)) return undefined;
  if (normalizeText(selectedFlat) !== selectedNorm) return undefined;

  const blockNorm = normalizeText(plainText(flat.text));
  // 「明显短于所在块」：选区超过块文本一半时不补上下文（没有可消歧的余量）。
  if (selectedNorm.length * 2 > blockNorm.length) return undefined;

  // 向左右扩到所在原句：句末标点或 <br> 为界；源码换行不算句界。
  let left = startOffset;
  while (left > 0) {
    const ch = flat.text[left - 1];
    if (ch === LINE_BREAK || endsSentence(flat.text, left - 1)) break;
    left -= 1;
  }
  if (left > 0 && SENTENCE_ENDS.has(flat.text[left - 1])) {
    // 跳过上一句的收尾引号/括号，避免原句开头粘上上一句的尾巴。
    while (left < startOffset && CLOSERS.has(flat.text[left])) left += 1;
  }
  let right = endOffset;
  while (right < flat.text.length) {
    const ch = flat.text[right];
    if (ch === LINE_BREAK || endsSentence(flat.text, right)) break;
    right += 1;
  }
  if (right < flat.text.length && SENTENCE_ENDS.has(flat.text[right])) {
    right += 1;
    while (
      right < flat.text.length &&
      (SENTENCE_ENDS.has(flat.text[right]) || CLOSERS.has(flat.text[right]))
    ) {
      right += 1;
    }
  }

  let context = normalizeText(flat.text.slice(left, right));
  // 只折叠到选区起点，保留它前面的一个空格，避免按全文长度分配偏移数组。
  const first = startOffset + selectedFlat.length - selectedFlat.trimStart().length;
  const contextStart = flat.text.slice(left, first).trimStart().replace(/\s+/g, ' ').length;
  const contextEnd = contextStart + selectedNorm.length;

  // 原句超过上限时围绕选区居中裁剪，保证选区完整保留在一段 ≤300 的窗口里。
  if (context.length > MAX_CONTEXT_CHARS) {
    const selectionLength = contextEnd - contextStart;
    const budget = Math.max(0, MAX_CONTEXT_CHARS - selectionLength);
    let leftTake = Math.min(contextStart, Math.floor(budget / 2));
    const rightTake = Math.min(context.length - contextEnd, budget - leftTake);
    leftTake = Math.min(contextStart, budget - rightTake);
    let windowStart = contextStart - leftTake;
    let windowEnd = Math.min(context.length, contextEnd + rightTake);
    if (windowStart < contextStart && /[\uDC00-\uDFFF]/.test(context[windowStart] ?? '')) windowStart += 1;
    if (windowEnd > contextEnd && /[\uD800-\uDBFF]/.test(context[windowEnd - 1] ?? '')) windowEnd -= 1;
    context = context.slice(windowStart, windowEnd).trim();
  }

  if (context.length === 0 || context.length > MAX_CONTEXT_CHARS) return undefined;
  // 冗余：原句除了选区之外没有任何实词（例如选中 `fork`，整块就是 `fork.`）。
  const contextWords = context.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
  const selectionWords = selectedNorm.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
  if (contextWords.length === 0 || contextWords === selectionWords) return undefined;
  if (!context.includes(selectedNorm)) return undefined;

  return context;
}
