// src/content/inline-token.ts
//
// 行内 token 占位符协议（T1）的**唯一实现处**：采集端把句子里的 `<code>` / `<kbd>` /
// `<samp>` 换成一个占位符 `{{n}}` 送翻，渲染端再把占位符还原成带样式的节点。
//
// 为什么要有这一层（v0.1.0 的缺陷，别再复现第二遍）：
// `extractor.ts` 的 `SKIP_TAGS` 含 `CODE` / `KBD` / `SAMP`，所以 `Call <code>useEffect</code>
// once per render.` 送出去的文本是 `Call once per render.` ——**模型根本没看到那个词**。
// 而 `<code>` 节点因为 `carriesVisibleText()` 判 false 不被搬进隐藏容器，于是它留在原位可见，
// 页面上就成了 `[整句译文] → useEffect`：标识符被甩到句末。这不是模型翻错，是**送错**。
//
// 三条纪律：
// 1. **只处理"句子里的 token"，整块代码继续整块跳过**。`<pre><code>` 由 `extractor` 的
//    `visitBlock` 在 `isSkippable` 处整棵短路，本模块的判据再拦一次（见 {@link isTokenElement}），
//    两道闸各守一段，任一道失效时另一道仍在。
// 2. **样式趁节点还在原位抄**。Shadow DOM 把页面 CSS 隔在门外，行内 `code` 的底色、等宽
//    字体不会自动继承；节点一旦被搬进 `display:none` 的容器，抄出来的就不是它在页面上的样子。
// 3. **一律 `textContent` 写文本**。token 文本来自页面，渲染端绝不 `innerHTML`。
import { createInlineLink, type InlineLink } from './inline-link';
import { isEditable } from './extractor';
import { normalizeText } from '../core/lang';
import { hashString } from '../core/hash';
import {
  cloneMathElement,
  isInlineMathElement,
  isMathElement,
} from './math';

export {
  cloneMathElement,
  isBlockMathElement,
  isInlineMathElement,
  isMathElement,
  locateMathElement,
} from './math';

/** 会被当成"行内 token"的标签。与 `extractor.ts` 的 `SKIP_TAGS` 同名成员一一对应。 */
const TOKEN_TAGS = new Set(['CODE', 'KBD', 'SAMP']);

/**
 * 单段 token 数上限 / 单 token 文本上限（T1 验收 6 的预算闸）。
 *
 * 超出即**整段不分词**（按 v0.1.0 的行为送翻），不是"截断"也不是"少翻几个"：
 * 一段里塞 20 个占位符时，模型照抄 20 个占位符的概率塌得比它翻对句子的概率还快，
 * 而一次漏抄就要整段回退。宁可让这类"代码清单式段落"保持今天的行为。
 */
export const MAX_TOKENS_PER_SEGMENT = 8;
export const MAX_TOKEN_TEXT = 80;

/** 占位符的字面形状。`{{n}}` 而不是 `[[n]]` / `<n>`：`<` `>` 会被模型的编号标记 `<<<n>>>` 污染。 */
export function tokenPlaceholder(index: number): string {
  return `{{${index}}}`;
}

/** 占位符的识别式。**非全局**（`exec` 会带着 `lastIndex` 跨调用漂移，全局式是这类 bug 的固定来源）。 */
export const PLACEHOLDER_RE = /\{\{(\d+)\}\}/;

/**
 * token 的样式快照。
 *
 * 只抄"行内代码靠它才像行内代码"的那几项：颜色、底色、字体族/大小/粗细/倾斜、内边距、圆角。
 * 抄**全部** computed 样式既不必要也会把 `display` / `position` 这类布局属性带进译文里
 * （译文是流内文本，不该继承原节点的布局角色）。
 */
export interface TokenStyle {
  color: string;
  backgroundColor: string;
  fontFamily: string;
  fontSize: string;
  fontWeight: string;
  fontStyle: string;
  padding: string;
  borderRadius: string;
}

/** 一段里的一个行内 token。`index` 与占位符 `{{n}}` 的 n 一一对应（段内从 1 起算）。 */
export type InlineTokenKind = 'code' | 'math' | 'link';

export interface InlineToken {
  /** 段内序号，从 1 起算。 */
  index: number;
  /** 缺省视作 `'code'`，保持所有历史测试与代码构造兼容。 */
  kind?: InlineTokenKind;
  /** 原标签名，大写（`CODE` / `KBD` / `SAMP`，公式则为 `SPAN` / `MATH` 等）。 */
  tag: string;
  /** token 的可见文本（已折叠空白、已 trim）。 */
  text: string;
  /** 节点还在原位时抄下的计算样式；抄不到时各项为空串，渲染端据此逐项跳过。 */
  style: TokenStyle;
  /** 仅 `kind === 'math'` 时携带：已安全清洗的公式 DOM 模板节点，供渲染时克隆还原。 */
  mathNode?: Element;
  /** 链接起点携带快照，终点只携带边界标记。 */
  link?: InlineLink;
}

const EMPTY_STYLE: TokenStyle = {
  color: '',
  backgroundColor: '',
  fontFamily: '',
  fontSize: '',
  fontWeight: '',
  fontStyle: '',
  padding: '',
  borderRadius: '',
};

/**
 * 「行内 token」的判据：**不是"标签是 code"，而是"它是句子里的那个词"**。
 *
 * 四道闸，缺一不算：
 * 1. 标签 ∈ {@link TOKEN_TAGS}；
 * 2. **不在 `<pre>` 里**（整块代码一律整块跳过，`<pre>` 里的 `<code>` 是代码块不是 token）；
 * 3. 自身不是块级 display（`display:block` 的 `<code>` 是"代码块"，不是句子里的词）；
 * 4. 不可编辑、也不在插件自己的宿主里 —— 这两类的文本**本来就不送出去**
 *    （草稿是隐私、宿主是插件自己的产物），换成占位符等于绕过那两道闸。
 *
 * 隐藏判定**不在**这里：`isHidden` 由调用方在之前判掉（隐藏子树一个字符都不采，
 * 占位符也一样不该出现）。判据分开摆是为了让"为什么这条不算"在调用点上看得见。
 */
export function isTokenElement(element: Element, styleOf: (element: Element) => { display: string }): boolean {
  const tag = element.tagName.toUpperCase();
  const isCode = TOKEN_TAGS.has(element.tagName) || TOKEN_TAGS.has(tag);
  const isMath = isInlineMathElement(element, styleOf);
  if (!isCode && !isMath) return false;
  // `<pre>` 祖先：大小写两条路都走（`Element.tagName` 只对 HTML 命名空间的元素大写化，
  // 内联 svg 里的元素是小写，这条链上也可能混进来）。
  for (let node: Element | null = element.parentElement; node !== null; node = node.parentElement) {
    const tag = node.tagName.toUpperCase();
    if (tag === 'PRE') return false;
  }
  // 公式嵌套保护：已经在某个公式祖先内部的后代不再是独立 token（采集自顶向下遇到外层公式即停）。
  for (let node: Element | null = element.parentElement; node !== null; node = node.parentElement) {
    if (isMathElement(node)) return false;
  }
  // 行内公式：isInlineMathElement 已经做过「非块级 / 不可编辑 / 不在插件宿主里」三道闸。
  if (isMath) return true;
  if (styleOf(element).display === 'block') return false;
  if (isEditable(element)) return false;
  if (element.closest('[data-jy-root]') !== null) return false;
  return true;
}

/** 抄样式：**趁节点还在原位**（还没被搬进隐藏容器、还没脱离布局流）。 */
function snapshotStyle(element: Element): TokenStyle {
  let computed: CSSStyleDeclaration | undefined;
  try {
    computed = element.ownerDocument?.defaultView?.getComputedStyle(element);
  } catch {
    // 个别引擎对 MathML 元素拿不到计算样式：token 照常登记，样式逐项留空。
    computed = undefined;
  }
  if (computed === undefined) return { ...EMPTY_STYLE };
  return {
    color: computed.color ?? '',
    backgroundColor: computed.backgroundColor ?? '',
    fontFamily: computed.fontFamily ?? '',
    fontSize: computed.fontSize ?? '',
    fontWeight: computed.fontWeight ?? '',
    fontStyle: computed.fontStyle ?? '',
    padding: computed.padding ?? '',
    borderRadius: computed.borderRadius ?? '',
  };
}

/**
 * 把一个元素收成 token。**返回 null = 它不是 token**（调用方据此退回"整块跳过"），
 * 于是"判是不是"与"取出来"只有一处实现，不会漂。
 */
export function extractToken(
  element: Element,
  styleOf: (element: Element) => { display: string },
  index: number,
): InlineToken | null {
  if (!isTokenElement(element, styleOf)) return null;
  if (isInlineMathElement(element, styleOf)) {
    // 纯 SVG 公式没有普通文本：只要节点非空就提取。
    if (element.childNodes.length === 0 && normalizeText(element.textContent ?? '') === '') return null;
    const normalized = normalizeText(element.textContent ?? '');
    // 纯 SVG 公式的 textContent 可能为空：此时取 outerHTML 前 64 字符仅作签名依据。
    const text = normalized !== '' ? normalized : element.outerHTML.slice(0, 64);
    return {
      index,
      kind: 'math',
      tag: element.tagName.toUpperCase(),
      text,
      style: snapshotStyle(element),
      mathNode: cloneMathElement(element),
    };
  }
  // 折叠空白并 trim：token 是"一个词"，前后空白与内部换行都不是它的一部分，
  // 而 `{{n}}` 周围的空格由段文本的拼接规则负责（见 extractor 的 needsSeparator）。
  const text = normalizeText(element.textContent ?? '');
  if (text === '') return null;
  return { index, tag: element.tagName.toUpperCase(), text, style: snapshotStyle(element) };
}

/**
 * 缓存键用的 token 指纹：同文本 + 不同 token 必须落进不同的缓存条目。
 *
 * 不指纹化的后果是**静默错译**（T1 风险第 2 条）：`Call {{1}} once` 在
 * `useEffect` 与 `useLayoutEffect` 两种页面上文本逐字相同，命中同一条缓存，
 * 用户看到 `useLayoutEffect` 被翻成 `useEffect`，而且事后无法自愈。
 */
export function tokenSignature(tokens: readonly InlineToken[] | undefined): string {
  if (tokens === undefined || tokens.length === 0) return '';
  // `\u0001` 分隔：token 文本里出现逗号/空格是常事，分隔符必须是正文里不会出现的字符。
  return tokens
    .map((token) => {
      if (token.kind !== 'math') return `${token.index}\u0002${token.tag}\u0002${token.text}`;
      return `${token.index}\u0002MATH\u0002${token.tag}\u0002${token.text}\u0002${mathStructureHash(token)}`;
    })
    .join('\u0001');
}

/**
 * 公式结构指纹：优先用 TeX 源码（同文本不同排版也要分开），
 * 没有 TeX annotation（纯 SVG 公式等）时退回清洗后模板的 outerHTML 哈希。
 */
function mathStructureHash(token: InlineToken): string {
  const annotation = token.mathNode?.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? '';
  if (normalizeText(annotation) !== '') return normalizeText(annotation);
  return hashString(token.mathNode?.outerHTML ?? token.text);
}

export function linkBoundary(index: number, link?: InlineLink): InlineToken {
  return { index, kind: 'link', tag: link ? 'A' : '/A', text: '', style: EMPTY_STYLE, link };
}

/** 一律用 textContent 写入页面提供的代码。 */
function createTokenNode(doc: Document, token: InlineToken): HTMLElement {
  const tag = TOKEN_TAGS.has(token.tag) ? token.tag.toLowerCase() : 'code';
  const node = doc.createElement(tag);
  node.className = 'jy-token';
  node.setAttribute('data-jy-token', String(token.index));
  // `data-jy-root` 与采集端那条判据对齐：万一有代码拿 `closest('[data-jy-root]')` 问
  // "这是不是插件自己的节点"，译文里的 token 副本必须答"是"，否则增量轮会再翻一遍。
  node.setAttribute('data-jy-root', '');
  node.textContent = token.text;
  const style = token.style;
  if (style.color !== '') node.style.color = style.color;
  if (style.backgroundColor !== '') node.style.backgroundColor = style.backgroundColor;
  if (style.fontFamily !== '') node.style.fontFamily = style.fontFamily;
  if (style.fontSize !== '') node.style.fontSize = style.fontSize;
  if (style.fontWeight !== '') node.style.fontWeight = style.fontWeight;
  if (style.fontStyle !== '') node.style.fontStyle = style.fontStyle;
  if (style.padding !== '') node.style.padding = style.padding;
  if (style.borderRadius !== '') node.style.borderRadius = style.borderRadius;
  return node;
}

/** 切好的一片：要么是一段正文，要么是一个要还原成节点的 token。 */
export type TokenPiece = { text: string } | { token: InlineToken };

/** 移除 host 上残留的旧公式 slot 包装（直接子元素里带 `data-jy-math-slot` 的那些）。 */
export function clearMathSlots(host: HTMLElement | undefined): void {
  if (host === undefined) return;
  for (const child of Array.from(host.children)) {
    if (child.hasAttribute('data-jy-math-slot')) child.remove();
  }
}

/**
 * 只**规划**不落 DOM：把译文按占位符切成一片片，占位符对不上时返回 `null`。
 *
 * 为什么要与 {@link renderTokenized} 分开：F1 的回退判定必须在**建宿主之前**发生
 * （建了宿主就已经改动了页面——藏原文、插节点、打标记，全都得撤），而那时还没有
 * `body` 可写。判定要能"空跑"，就得有一个不碰 DOM 的形态。
 *
 * 对不上的两种情形（都返回 null）：
 * - 编号不在登记表里（`{{99}}` 越界、`{{ 1 }}` 被改写、`[1]` 换了括号族）；
 * - 数量与登记表不符（占位符被吞掉、或同一个编号给了两次）。
 */
export function planTokenized(translation: string, tokens: readonly InlineToken[]): TokenPiece[] | null {
  const byIndex = new Map<number, InlineToken>();
  // 链接外的代码可以随语序移动，但不能进出链接或换到另一条链接里。
  const owners = new Map<number, number>();
  let sourceOwner = 0;
  for (const token of tokens) {
    byIndex.set(token.index, token);
    if (token.kind === 'link') sourceOwner = token.link ? token.index : 0;
    else if (sourceOwner) owners.set(token.index, sourceOwner);
  }

  const pieces: TokenPiece[] = [];
  let owner = 0;
  let lastBoundary = 0;
  let linkStart: number | undefined;
  let cursor = 0;
  let restored = 0;
  const re = new RegExp(PLACEHOLDER_RE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(translation)) !== null) {
    if (match.index > cursor) pieces.push({ text: translation.slice(cursor, match.index) });
    const token = byIndex.get(Number(match[1]));
    // 编号对不上：这个"占位符"不是我们发出的任何一个，它是正文。
    if (token === undefined) return null;
    byIndex.delete(token.index);
    if (match[0] !== tokenPlaceholder(token.index)) return null;
    if (token.kind !== 'link') {
      if ((owners.get(token.index) ?? 0) !== owner) return null;
    } else {
      if (token.index <= lastBoundary) return null;
      lastBoundary = token.index;
      owner = token.link ? token.index : 0;
      if (token.link) {
        if (linkStart !== undefined) return null;
        linkStart = re.lastIndex;
      } else {
        if (linkStart === undefined || !translation.slice(linkStart, match.index).trim()) return null;
        linkStart = undefined;
      }
    }
    pieces.push({ token });
    restored += 1;
    cursor = match.index + match[0].length;
  }
  if (cursor < translation.length) pieces.push({ text: translation.slice(cursor) });
  // 数量不等（含重复编号）⇒ 占位符协议没被照抄，交回调用方。
  if (linkStart !== undefined || restored !== tokens.length) return null;

  return pieces;
}

/**
 * 按占位符切分译文并还原 token 节点，写进 `body`（宿主 Shadow DOM 里的 `.jy-body`）。
 *
 * **返回还原出的 token 节点数**，或 `null` = 占位符对不上（模型吞掉 / 改写 / 多给了一个）。
 * 返回 null 时**一个节点都没写**：调用方拿它决定走哪条路，绝不留下"还原了一半"的译文。
 *
 * 判定与落盘共用 {@link planTokenized} 那一份——"能不能还原"与"还原成什么"永远是同一个答案。
 * 为什么"数量相等"还不够，还要编号对得上：`{{1}}` 被改成 `{{ 1 }}` 时数量也许还是对的，
 * 但那个占位符已经不是占位符了——它是正文；`{{1}}{{1}}` 数量也对，但多出来的那个无处安放。
 */
export function renderTokenized(
  body: Element,
  doc: Document,
  translation: string,
  tokens: readonly InlineToken[],
  host?: HTMLElement,
): number | null {
  clearMathSlots(host);
  const pieces = planTokenized(translation, tokens);
  if (pieces === null) return null;

  body.textContent = '';
  let restored = 0;
  let parent = body;
  let fixedLabel: string | undefined;
  for (const piece of pieces) {
    if ('text' in piece) {
      if (piece.text !== '') parent.append(doc.createTextNode(piece.text));
      continue;
    }
    if (piece.token.kind === 'link') {
      if (piece.token.link) {
        parent = createInlineLink(doc, piece.token.link);
        fixedLabel = piece.token.link.fixedLabel;
        body.append(parent);
      } else {
        if (fixedLabel) parent.textContent = fixedLabel;
        parent = body;
      }
      restored += 1;
      continue;
    }
    if (piece.token.kind === 'math' && piece.token.mathNode !== undefined) {
      // 每次重绘都克隆一份新鲜模板：模板本身留在 token 登记表里，支持多次重试/重绘。
      const fresh = piece.token.mathNode.cloneNode(true) as Element;
      if (host !== undefined) {
        // 公式留在宿主页的 Light DOM（完整继承 KaTeX / MathJax / GitHub CSS 与 webfont），
        // 通过 Named Slot 精确投影到 Shadow DOM 译文句子的原位。
        const wrapper = doc.createElement('span');
        wrapper.setAttribute('slot', `jy-math-${String(piece.token.index)}`);
        wrapper.setAttribute('data-jy-root', '');
        wrapper.setAttribute('data-jy-math-slot', '');
        wrapper.style.display = 'inline';
        wrapper.append(fresh);
        host.append(wrapper);
        const slot = doc.createElement('slot');
        slot.setAttribute('name', `jy-math-${String(piece.token.index)}`);
        slot.className = 'jy-math-slot';
        parent.append(slot);
      } else {
        parent.append(fresh);
      }
      restored += 1;
      continue;
    }
    parent.append(createTokenNode(doc, piece.token));
    restored += 1;
  }
  return restored;
}
