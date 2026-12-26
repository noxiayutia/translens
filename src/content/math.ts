// src/content/math.ts
//
// 数学公式识别与安全克隆。整页采集、行内 token 协议与诊断模式共用这一份判据：
// 「什么算公式」「哪块是块级公式」「点进去属于哪个公式」两处各写一份必然漂移。
import { isBlockDisplay, isEditable } from './extractor';

/** 被当作数学公式的 class 名（KaTeX / MathJax）。 */
const MATH_CLASSES = new Set(['katex', 'katex-display', 'MathJax', 'MathJax_Display', 'MathJax_SVG', 'MathJax_SVG_Display']);

/** 一出现就说明整块是块级公式的 class 名。 */
const BLOCK_MATH_CLASSES = new Set(['katex-display', 'MathJax_Display', 'MathJax_SVG_Display']);

/** 会被安全克隆剥离的危险标签。 */
const DANGEROUS_TAGS = new Set(['SCRIPT', 'IFRAME', 'OBJECT', 'EMBED']);

/**
 * 常见网页数学公式节点的统一判据。
 *
 * 覆盖 GitHub 原生 `<math-renderer>`、标准 MathML `<math>`、MathJax `mjx-container` 与
 * `.MathJax*`、KaTeX `.katex` / `.katex-display`。大小写不敏感：HTML 元素的 tagName 大写，
 * 内联 MathML / SVG 命名空间里的元素 tagName 可能是小写。
 */
export function isMathElement(element: Element): boolean {
  const tag = element.tagName.toUpperCase();
  if (tag === 'MATH-RENDERER' || tag === 'MATH' || tag === 'MJX-CONTAINER') return true;
  for (const className of Array.from(element.classList)) {
    if (MATH_CLASSES.has(className)) return true;
  }
  return false;
}

/**
 * 块级公式判据：公式节点自身或它的排版语义表明它是独立成块的公式。
 * 最后一条退回计算样式，覆盖页面自己用 `display:block` 排版的公式容器。
 */
export function isBlockMathElement(
  element: Element,
  styleOf: (el: Element) => { display: string },
): boolean {
  if (!isMathElement(element)) return false;
  for (const className of Array.from(element.classList)) {
    if (BLOCK_MATH_CLASSES.has(className)) return true;
  }
  const tag = element.tagName.toUpperCase();
  if (tag === 'MJX-CONTAINER') {
    // `display` 属性：`true` 或无值都算块级，显式 `false` 不算（MathJax 的行内公式）。
    if (element.hasAttribute('display') && element.getAttribute('display')?.toLowerCase() !== 'false') return true;
  }
  if (tag === 'MATH' && element.getAttribute('display')?.toLowerCase() === 'block') return true;
  if (
    tag === 'MATH-RENDERER' &&
    (element.getAttribute('display')?.toLowerCase() === 'block' || element.classList.contains('js-display-math'))
  ) {
    return true;
  }
  let display: string;
  try {
    display = styleOf(element).display;
  } catch {
    // 个别引擎对 MathML 元素取不到计算样式：属性判据已经走完，这里按非块级处理。
    return false;
  }
  return isBlockDisplay(display);
}

/**
 * 行内公式判据：是公式、不是块级公式、不可编辑、也不在插件自己的宿主里。
 * 不可编辑与 `[data-jy-root]` 这两条与行内代码 token 的四道闸完全同源。
 */
export function isInlineMathElement(
  element: Element,
  styleOf: (el: Element) => { display: string },
): boolean {
  if (!isMathElement(element)) return false;
  if (isBlockMathElement(element, styleOf)) return false;
  if (isEditable(element)) return false;
  if (element.closest('[data-jy-root]') !== null) return false;
  return true;
}

/**
 * 从给定元素沿祖先链向上找，返回**最外层**命中的公式节点。
 *
 * 为什么是最外层：点进 `.katex-display > .katex > .katex-mathml > math` 的内部元素时，
 * 真正该被跳过 / 保护的是整块 `.katex-display`，不是里面那层 `<math>`。
 */
export function locateMathElement(element: Element): Element | undefined {
  let found: Element | undefined;
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    if (isMathElement(node)) found = node;
  }
  return found;
}

/**
 * 公式安全深拷贝：保留完整排版子树（KaTeX / MathJax 依赖嵌套结构与 SVG 引用），
 * 同时剥离可执行面（脚本、内联事件、`javascript:` 链接与插件标记），
 * 并去掉克隆根自身的 id（保留内部 `<defs>` / `<path>` 的局部 id，避免破坏 `<use>` 引用）。
 */
export function cloneMathElement(source: Element): Element {
  const clone = source.cloneNode(true) as Element;
  const nodes: Element[] = [clone, ...Array.from(clone.querySelectorAll('*'))];
  for (const node of nodes) {
    for (const attribute of Array.from(node.attributes)) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith('on')) {
        node.removeAttribute(attribute.name);
        continue;
      }
      if (name === 'href' || name === 'xlink:href') {
        const compact = attribute.value.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
        if (compact.startsWith('javascript:')) node.removeAttribute(attribute.name);
        continue;
      }
      if (name.startsWith('data-jy-')) node.removeAttribute(attribute.name);
    }
  }
  for (const dangerous of Array.from(clone.querySelectorAll('script, iframe, object, embed'))) {
    if (DANGEROUS_TAGS.has(dangerous.tagName.toUpperCase())) dangerous.remove();
  }
  clone.removeAttribute('id');
  clone.setAttribute('data-jy-root', '');
  return clone;
}
