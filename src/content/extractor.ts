import { containsKana, isStructureToken, isTranslatableText, normalizeText, shouldSkip } from '../core/lang';
import {
  MAX_TOKENS_PER_SEGMENT,
  MAX_TOKEN_TEXT,
  PLACEHOLDER_RE,
  extractToken,
  linkBoundary,
  isTokenElement,
  tokenPlaceholder,
  type InlineToken,
} from './inline-token';
import { snapshotLink } from './inline-link';
import { isBlockMathElement, isInlineMathElement, isMathElement, locateMathElement } from './math';

/** 译文宿主的落点。整元素段落交给渲染器按布局规则决定；松散文本段落必须显式给出位置。 */
export type SegmentAnchor =
  | { kind: 'auto' }
  | { kind: 'before'; node: Node | null }; // null = 追加到 element 末尾

export interface ExtractedSegment {
  id: string;
  text: string;
  order: number;
  /**
   * 段落锚点。整元素段落就是**承载整段文本的元素**；
   * 松散文本段落（见 `textRun`）则是**包裹这些直接文本节点的容器**——
   * 因为文本节点本身没有属性可挂，也没有插入点语义，落点改由 `anchor` 显式给出。
   */
  element: HTMLElement;
  /** 译文宿主的落点；松散文本段落一定是 `before`，见 {@link SegmentAnchor}。 */
  anchor: SegmentAnchor;
  /**
   * 该段只是锚点里的**一部分直接文本**，同容器里还有别的块级子元素（它们的文本各自成段）。
   * 渲染器必须把译文留在锚点**内部**，否则译文与对应原文会被块级子元素隔开。
   */
  textRun?: boolean;
  /**
   * 旧字段，采集端在 Fix 4（显式落点）之后**不再产出**：落点一律由 `anchor` 给出，
   * 这一项只是为了不动对外接口而保留声明（`resolveInsertion` 仍认识它）。
   */
  prepend?: boolean;
  /**
   * 本段里的行内 token（句子里的 `<code>` / `<kbd>` / `<samp>`，见 `content/inline-token.ts`）。
   * 段文本里对应位置是占位符 `{{n}}`；渲染端按它把占位符还原成带样式的节点。
   *
   * **没有这一项 = 本段没有 token**：整块代码、预算超限、开关关闭三种情况都会落到这里，
   * 于是"要不要走还原路径"在渲染端只有一个判据，不需要第二份开关。
   */
  tokens?: InlineToken[];
  /** 关闭占位符时无法定位译文链接，保留可点击原文。 */
  keepOriginalLinks?: boolean;
}

export interface ExtractorOptions {
  targetLang: string;
  /**
   * **只分析、不落笔**：采集判定逐字不变，但不给页面留任何痕迹
   * （不写 `data-jy-id` / `data-jy-translated`、不产出段落）。
   *
   * 只给诊断模式用（`content/diagnose.ts`）：它要在**真实页面上**问"这个元素会不会被采集"，
   * 而真正的采集是有副作用的——写下的 `data-jy-translated` 会把那个元素永久标成已处理，
   * 于是用户点一下诊断，那段内容以后就再也不翻了。自带一份"影子判据"更是本文件开头
   * 反复警告的那种漂移。所以要分析就在这里分析。
   *
   * 省略时行为与本参数出现之前**逐字相同**（历史调用点一个都不用改）。
   */
  readOnly?: boolean;
  /**
   * 页面级判定：**整页**文本里出现过假名（由 {@link pageHasKana} 在采集前算一次，
   * 调用方负责本轮复用）。true 时本段的"看起来已是目标语言"不再构成跳过理由——
   * 汉字是中日共用的书写系统，有假名的页面上纯汉字段落更可能是日文。
   * 省略/false 时行为与逐段判据完全相同。
   */
  pageHasKana?: boolean;
  shouldSkipText?: (text: string) => boolean;
  /**
   * 行内 token 开关（T1 的降级开关 `inlineTokenEnabled`）。
   *
   * **省略 / true = 分词**，false = 逐字回到本参数出现之前的行为（行内 `<code>` 整块跳过，
   * 段文本里没有占位符，段落对象上也没有 `tokens`）。默认值取 true：这是修缺陷，
   * 不是加功能——开关是给"万一真实模型照抄不住占位符"留的退路。
   *
   * 为什么不做成"传了就分词"的另一个参数名：开关只有一处语义，读它的人要能一眼看出
   * 关掉之后会回到哪种行为（T1 验收 9 的 parity 就钉在这句话上）。
   */
  inlineTokenEnabled?: boolean;
  /**
   * 采集根（T4 的「仅正文」）：**只换根，不改任何判据**。
   *
   * 传 `document.body` 时扫 body 的孩子；传正文容器时扫那个容器的孩子——隐藏判定、
   * 噪声闸、假名判定、token 分词、`data-jy-*` 副作用逐字相同，唯一变量是"从哪儿开始"。
   * 这也是验收 8 要的形态：同一个页面全量与缩窄 root 的输出必须逐条相同或为子集。
   *
   * 三条边界：
   * 1. `scope` **不在 `root` 里**（调用方拿着过期的节点、或传错了根）⇒ 退回 `root`；
   * 2. `scope` 已脱离文档 ⇒ 退回 `root`（否则会在一个不在树上的子树里建出无法挂载的段落）；
   * 3. `scope` 是**叶子元素**（没有元素孩子）⇒ 采到 0 段。这是"扫 root 的孩子"这个语义的
   *    直接结果，不是缺陷——调用方要"连元素自身一起采"时用 {@link collectSegmentsWithin}。
   */
  scope?: Element;
  /**
   * 整页模式跳过页面框架（导航 / 页脚 / 侧边栏 / 顶层横幅）：`true` 时 `visitBlock` /
   * `visitContent` / `isSkippable` 遇到 {@link isPageChromeElement} 整棵子树直接跳过、不下钻。
   *
   * **缺省按 `false` 处理**（`options.skipPageChrome === true`）：直接调 `collectSegments`
   * 的旧单测与 v0.1.0 金标准基线因此完全不受影响；真实整页链路由设置里的默认值 `true` 驱动。
   */
  skipPageChrome?: boolean;
}

/**
 * 廉价页面级扫描：给定根（通常是 `document.body`）之下是否出现过假名/片假名。
 *
 * 读的是整棵子树的 `textContent`——**整页一次**的量，不是每段一次，调用方必须
 * 缓存本轮结果（`translatePage` 拿它喂采集，增量轮直接沿用，见 index.ts）。
 * 方向上只会多翻不会漏翻：`<script>`/隐藏节点里的假名也算数（宁可保守），
 * 换来的是日文页面不再整片静默没有译文。
 */
export function pageHasKana(root: ParentNode): boolean {
  return containsKana(root.textContent ?? '');
}

/**
 * 这些标签里的内容一律不翻译：代码、表单控件**的值**、多媒体与元数据。
 *
 * **BUTTON 刻意不在名单里**：当初把 BUTTON 放进来是为了"别翻表单控件"，加错了对象——
 * `<input>` / `<select>` / `<textarea>` / `<option>` 的值不是页面正文，该跳；
 * 而 `<button>` 上承载的正是用户最想翻的界面文字（digitalocean 顶部导航
 * Products / Solutions / Developers / Partners 整排不翻的事故）。图标按钮（`×`、`☰`、`3`）
 * 仍然由 {@link isTranslatableText} 的噪声闸挡在门外，不会送接口。
 */
const SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'CODE',
  'PRE',
  'KBD',
  'SAMP',
  'TEXTAREA',
  'INPUT',
  'SELECT',
  'OPTION',
  'SVG',
  'CANVAS',
  'IFRAME',
  'VIDEO',
  'AUDIO',
  'HEAD',
  'TITLE',
  'META',
  'LINK',
]);

/**
 * `SKIP_TAGS` 的成员判定。**必须按大小写不敏感来对**：`Element.tagName` 只对 HTML
 * 命名空间的元素大写化——内联 `<svg>`（以及它里面的 `<title>` / `<style>` / `<script>`）
 * 的 tagName 是**小写**的，`SKIP_TAGS.has('SVG')` 永远对不上，"svg 一律跳过"其实一直没生效。
 * 两处各写一份大写化的判断迟早漂移，所以只留这一个谓词给三个调用点用。
 *
 * **导出**：诊断模式要单独报出"这类标签本就不翻"（与"可编辑区域"分开——
 * 用户看到 `code` 块不翻，与看到草稿框不翻，该做的事完全不同）。
 */
export function hasSkipTag(element: Element): boolean {
  return SKIP_TAGS.has(element.tagName) || SKIP_TAGS.has(element.tagName.toUpperCase());
}

/** 页面框架噪音标签：整棵子树都不是正文。 */
const PAGE_CHROME_TAGS = new Set(['NAV', 'FOOTER', 'ASIDE']);

/** 页面框架噪音 ARIA role。 */
const PAGE_CHROME_ROLES = new Set(['navigation', 'contentinfo', 'complementary', 'banner']);

/**
 * 页面框架噪音的**唯一判据**（整页模式 `skipPageChrome` 与诊断模式共用）。
 *
 * - `nav` / `footer` / `aside` 与 role 为导航 / 页脚 / 侧边栏 / 横幅的元素一律算；
 * - `<header>` 有防误杀保护：显式 `role="banner"` 算页面横幅（即使套在 `body > div > header`
 *   这种 GitHub 顶栏结构里）；未显式标 banner 时，`<article>` / `<main>` / `[role="main"]`
 *   内部的 `<header>` 是正文标题区，绝不跳过——只有 `body > header` 顶层横幅才跳过。
 */
export function isPageChromeElement(element: Element): boolean {
  const tag = element.tagName.toUpperCase();
  if (PAGE_CHROME_TAGS.has(tag)) return true;
  const role = (element.getAttribute('role') ?? '').trim().toLowerCase();
  if (PAGE_CHROME_ROLES.has(role)) return true;
  if (tag === 'HEADER') {
    if (element.closest('article, main, [role="main"]') !== null) return false;
    return element.parentElement?.tagName.toUpperCase() === 'BODY';
  }
  return false;
}

/**
 * 从给定元素沿祖先链向上找最近的页面框架噪音容器（含自身）。
 * 诊断模式据此报告「自身 / 祖先 <element>」。
 */
export function locatePageChrome(element: Element): Element | undefined {
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    if (isPageChromeElement(node)) return node;
  }
  return undefined;
}

const BLOCK_DISPLAYS = new Set([
  'block',
  'flow-root',
  'list-item',
  'table',
  'table-row',
  'table-row-group',
  'table-header-group',
  'table-footer-group',
  'table-cell',
  'table-caption',
  'flex',
  'grid',
  '-webkit-box',
]);

/** 未知或空 display 一律按行内处理，让最近的块级祖先成为段落边界。 */
export function isBlockDisplay(display: string | undefined): boolean {
  return display !== undefined && BLOCK_DISPLAYS.has(display);
}

/**
 * 递归判定的深度上限。DOM 是树、不可能成环，但病态深树不该把调用栈吃掉。
 *
 * **导出**：测试与诊断要按同一个数说话（"超过多少层仍会漏"是这条上限的真实后果，
 * 见 README 已知限制），不许在别处再抄一份字面量。
 */
export const MAX_WRAPPER_DEPTH = 16;

interface ElementStyle {
  display: string;
  visibility: string;
  /** 只为 sr-only 判据服务：零面积盒只在 `absolute` 上才去量（见 {@link detectHiddenKind}）。 */
  position: string;
  textIndent: string;
  fontSize: string;
}

/** `styleOf` 的读取口径。渲染器要复用 {@link inlineText}，所以这个形状是导出的。 */
export interface StyleLookup {
  (element: Element): ElementStyle;
}

/**
 * `getComputedStyle` 每次都强制样式解析，而一次采集会对同一元素问好几遍
 * （隐藏判定、块级判定、文本段扫描），10k 元素的页面就是 3 万次。
 * 一次采集内同一元素的结果不会变（这期间我们不插节点、不改样式），缓存起来即可。
 * 跨采集必须丢弃：页面可能在这之间改了样式。
 *
 * 渲染器也用同一条口径（见 {@link inlineText}）："这个元素为这一段贡献了哪些文字"
 * 只能有一份实现，两边各写一套必然随改动漂移。
 */
export function createStyleLookup(): StyleLookup {
  const cache = new WeakMap<Element, ElementStyle>();
  return (element) => {
    const cached = cache.get(element);
    if (cached !== undefined) return cached;
    // 不用宿主全局：元素属于哪个文档就问哪个文档的视图，同源 iframe 里也拿得到它自己的样式。
    const view = element.ownerDocument?.defaultView;
    // 计算样式是"尽力而为"的读数：个别引擎（jsdom 对 MathML 元素）会在 getComputedStyle
    // 里抛错，不能因为一个公式节点把整页采集打断——取不到就按未知/空 display 处理。
    let style: CSSStyleDeclaration | undefined;
    try {
      style = view?.getComputedStyle(element);
    } catch {
      style = undefined;
    }
    const entry: ElementStyle = {
      display: style?.display ?? '',
      visibility: style?.visibility ?? '',
      // 同一次 getComputedStyle 上多读三个属性不额外触发样式解析，也就不动
      // 「每次采集的样式读取 ≤ 元素数 ×1.2」那条规模守卫（它数的是读取次数，不是属性数）。
      position: style?.position ?? '',
      textIndent: style?.textIndent ?? '',
      fontSize: style?.fontSize ?? '',
    };
    cache.set(element, entry);
    return entry;
  };
}

/**
 * 「这个元素自己藏没藏」的**唯一**判据（`hidden` / `aria-hidden` / `display:none` /
 * `visibility`，外加 sr-only 一族的三种**视觉隐藏**——完整清单见 {@link detectHiddenKind}）。
 *
 * **导出**：增量观察者的属性路径（`observer.ts`）要用同一条口径判断"被改动的元素
 * 现在到底可不可见"——"什么算看不见"在整页采集与增量触发里必须逐字相同，两处各写
 * 一份必然随改动漂移（`isEditable` 是同一个教训）。
 * 注意它只看元素**自身**：祖先的隐藏由调用方沿祖先链自行处理（见 observer 的
 * `isEffectivelyHidden`），整页采集则是自顶向下把 `ancestorHidden` 传下去。
 */
export function isHidden(element: Element, styleOf: StyleLookup): boolean {
  return detectHiddenKind(element, styleOf) !== undefined;
}

/**
 * {@link isHidden} 的**诊断口径**：返回"自己是怎么藏的"，没藏返回 undefined。
 *
 * 取值共七种，前四条是既有的：`hidden` / `aria-hidden` / `display:none` /
 * `visibility:hidden|collapse`；后三条是**视觉隐藏**（sr-only 一族）：
 * `visually-hidden:zero-box`、`visually-hidden:text-indent`、`visually-hidden:font-size`。
 *
 * 为什么要单独有这三条：`.sr-only` 的经典写法把盒压到 1×1 或用负缩进/零字号把文字推出
 * 可视区，它的 `display` 是 block、`visibility` 是 visible —— 前四条一条都不占，于是
 * "只翻译可见文本"的承诺漏了它（真机实测：MDN 与 arxiv 的「Skip to main content」被翻译了，
 * 用户看不到、额度照烧）。诊断会把这三种取值原样报出，所以名字要能读。
 *
 * **判据必须窄**：零面积盒只在 `position:absolute` 时才去量。`getBoundingClientRect()`
 * 强制布局，对每个元素都调会把规模守卫（`extractor-scale`：样式读取 ≤ 元素数 ×1.2 那一档
 * 的同类约束）打成真回归；而 sr-only 的签名恰恰就是 absolute + 1px。
 * 同理**不能**把 `clip-path !== 'none'` 单独当隐藏——`inset(0 0 50% 0)` 这类装饰裁剪是
 * 看得见的，误杀正常内容比漏掉一条 sr-only 更糟。
 */
export function detectHiddenKind(element: Element, styleOf: StyleLookup): string | undefined {
  if (element.hasAttribute('hidden')) return 'hidden';
  if (element.getAttribute('aria-hidden') === 'true') return 'aria-hidden';
  const style = styleOf(element);
  if (style.display === 'none') return 'display:none';
  if (style.visibility === 'hidden' || style.visibility === 'collapse') return `visibility:${style.visibility}`;
  if (style.position === 'absolute' && isZeroAreaBox(element)) return 'visually-hidden:zero-box';
  if (parseFloat(style.textIndent) <= -999) return 'visually-hidden:text-indent';
  if (parseFloat(style.fontSize) <= 0) return 'visually-hidden:font-size';
  return undefined;
}

/**
 * 盒被压到 1×1 及以下（`clip: rect(0,0,0,0)` 与 `clip-path: inset(50%)` 两种写法都落在这里）。
 *
 * 只在调用方已经确认 `position:absolute` 之后才问——这条读的是布局而非样式，不能白拿。
 *
 * **两侧的环境分歧都记在这里**（单测钉不住它：jsdom 里断言必然通过，没有牙）：
 * - jsdom 不排版，所有盒都是 0×0 ⇒ 绝对定位元素会被判成视觉隐藏。本仓库的夹具里没有
 *   "绝对定位 + 有文本 + 期望被采集"的元素，所以测试侧不会因此出错；
 * - 真 Chrome 里这条不误杀：实测一个 `position:absolute` 的 220×44 可见徽章
 *   （`.qa/fixture/sr-only.html#visible-badge`）**仍被正常采集**，同页四种 sr-only
 *   写法全部被挡。也就是说这一臂的真伪只在真浏览器里可证，改动它必须回真机复验。
 */
function isZeroAreaBox(element: Element): boolean {
  const box = element.getBoundingClientRect();
  return box.width <= 1 && box.height <= 1;
}

/**
 * 这些元素既不贡献文本，也不下钻。文本段扫描与块级判定共用同一份口径，
 * 免得「这里跳过、那里不跳过」两处规则漂移。
 */
function isSkippedForText(element: Element): boolean {
  return (
    hasSkipTag(element) ||
    isEditable(element) ||
    element.closest('[data-jy-root]') !== null ||
    // 数学公式一律不当纯文本读（含块级与行内）：行内公式由 `inlineText` / `visitContent`
    // 在 tokenize 打开时走占位符；块级公式由上游跳过整棵子树。
    isMathElement(element)
  );
}

/**
 * 可编辑区域（`contenteditable`）里的文本一律不采集。
 *
 * 用户**正在写、还没保存**的内容——邮件草稿、笔记、评论框——是隐私：它确实"在网页里可见"，
 * 但它是用户的半成品，不是网页的内容，不该被送去外部接口（README 的隐私承诺）。
 *
 * 两层判定：
 * 1. `element.isContentEditable` 是标准做法，浏览器把可编辑性**继承**给后代
 *    （`<div contenteditable="true"><p>草稿</p></div>` 里的 `p` 也是可编辑的）；
 * 2. 宿主没实现该属性时（老引擎、测试环境）退回按最近的 `[contenteditable]` 祖先判定，
 *    显式的 `contenteditable="false"` 会把它自己与子树重新变回不可编辑（所见即所得编辑器
 *    用它嵌只读片段），`inherit` 则继续往上找。
 *
 * **导出**：划词选区（`selection.ts` 的 `readSelection`）判 anchor/focus 所在祖先时
 * 复用这一份——"什么算可编辑区域"整页采集与划词必须同一口径（README 对两者承诺同一件事），
 * 两处各写一份必然随改动漂移。
 */
export function isEditable(element: Element): boolean {
  if ((element as HTMLElement).isContentEditable === true) return true;
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    const value = node.getAttribute('contenteditable');
    if (value === null || value === 'inherit') continue;
    return value !== 'false';
  }
  return false;
}

/**
 * 「什么算一段」的**向上**判据：从给定元素出发，找最近的叶子文本块。
 * 悬停翻译用它，整页翻译（{@link collectSegments}）按同一批底层谓词向下切段——
 * 两处各写一份判据迟早会漂移，所以这些谓词（{@link isBlockBoundary}、{@link inlineText}、
 * {@link isHidden}、{@link isSkippedForText}）只此一份，谁要用谁就 import。
 *
 * 一个元素是"叶子文本块"，当且仅当：
 * 1. 它自己不在被跳过的范围里（`[data-jy-root]` 子树、`SKIP_TAGS`、可编辑区域）——
 *    命中即**直接返回 null**：右键/悬停落在输入框、下拉框或代码块上不是"段落没找到"，是"这里不该翻译"；
 *    （按钮不在跳过名单里：悬停落在按钮文字上就该翻按钮那段——见 `SKIP_TAGS` 的注释。）
 * 2. 它内部没有块级边界子元素（有就是容器，块级子元素各自成段，见 collectSegments 的注释）；
 * 3. 它的可见文本可翻译（{@link isTranslatableText}，与采集端同一条判据）；
 * 4. 它是"块"——自身是块级边界（{@link isBlockBoundary}），或其父是 body
 *    （采集以 `document.body` 为根，它的直接子元素一律会被 visitBlock，行内也算）。
 *    少了这条，`<p>Hello <b>world</b></p>` 里悬停 `<b>` 会把 `world` 单独当一段，
 *    而采集端认定的是整段 `Hello world`——判据就漂移了。
 *
 * 不满足 2~4 的元素（隐藏元素、容器、行内包裹）继续向上找；到根还没有就返回 null。
 *
 * 已知边界：混合容器（`<div>Intro<p>Body</p></div>` 的 Intro）在采集端是松散文本段，
 * 但它**有**块级子元素，本函数按上面的判据返回 null——指针停在容器留白上时没有可悬停的
 * 整段。这是刻意收紧：宁可少翻一处，也不在悬停路径上重做一遍 textRun 的落点判定。
 */
export function findLeafTextAncestor(element: Element | null): HTMLElement | null {
  const styleOf = createStyleLookup();
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    // 1. 命中即停：这些区域不是"还没找到段落"，是"这里永远不翻译"。
    if (node.closest('[data-jy-root]') !== null) return null;
    // 数学公式：块级公式（含其内部任意后代）不触发悬停翻译；行内公式本身不是段落，
    // 跳过整个公式子树继续向上找包含它的段落块。
    const mathAncestor = locateMathElement(node);
    if (mathAncestor !== undefined) {
      if (isBlockMathElement(mathAncestor, styleOf)) return null;
      continue;
    }
    if (hasSkipTag(node) || isEditable(node)) return null;
    // 隐藏元素本身没有可悬停的字面（display:none 不产生盒），但它的可见祖先照常是段落，
    // 所以不返回、继续向上。（aria-hidden 的可见节点走到下面的正常判定。）
    if (isHidden(node, styleOf)) continue;
    // 2. 含块级边界 → 容器，不是叶子。
    if (hasBlockBoundaryChild(node, styleOf)) continue;
    // 3. 可见文本判据与采集端逐字相同。
    if (!isTranslatableText(inlineText(node, styleOf))) continue;
    // 4. "块"身份判据与 visitBlock 的入口一致。
    const parent = node.parentElement;
    if (parent === null || parent === document.body || isBlockBoundary(node, styleOf, 0)) {
      return node instanceof HTMLElement ? node : null;
    }
  }
  return null;
}

/**
 * 元素里有没有一个「块级边界」子元素（见 {@link isBlockBoundary}）：
 * 有就说明它是**容器**，块级子元素各自成段；没有才是"最内层的文本块"。
 * 与采集端 `visitBlock` 的分叉判据同一份（那边用的是等价的 `blocks.length` 列表）。
 *
 * **导出**：诊断模式要回答"这一级是不是段落"——答案就是这条判据取反。
 * 两处各写一份会在真机上表现为"诊断说这段能翻、实际没翻"。
 */
export function hasBlockBoundaryChild(element: Element, styleOf: StyleLookup): boolean {
  for (const child of Array.from(element.children)) {
    if (isSkippedForText(child) || child.nodeName === 'BR') continue;
    if (isBlockBoundary(child, styleOf, 0)) return true;
  }
  return false;
}

/**
 * 「这个元素自己算不算一个块级边界（该不该被 visitBlock 下钻）」的**唯一**判据。
 *
 * 判据是「**这个元素里有没有需要独立成段的块级内容**」，不是「这个元素自己的 display 是什么」：
 * 块级 display 自身就是边界；其余一切 display（`inline` / `inline-block` / `contents` /
 * 未知或空值）都探查一次内部——只要装着一棵块级内容的子树，父级就必须为它下钻。
 *
 * **为什么纯 `inline` 也曾被漏掉（本判据的历史事故，别再漏第二遍）**：
 * 上一版只对 4 种「透明包裹」display（`inline-block` / `inline-flex` / `inline-grid` /
 * `contents`）做块级后代探查，其余非块级 display 在 `TRANSPARENT_DISPLAYS.has(display)`
 * 处直接判负——**纯 `inline` 恰恰不在豁免名单里**。而 `<a>` 的默认 display 就是 `inline`，
 * 「整张卡片包在一个链接里」（`<a><div class=Card>…<h3>T</h3><p>D</p></div></a>`，
 * digitalocean mega-menu 的实测形状，styled-components 逐层包 div）是极常见的写法。
 * 这种「自身 inline、孩子全是块级」的元素在两条路上都落空：不是边界 → 走 `inlineText()`
 * 拼接，而 `inlineText` 的语义是「块级后代各自成段，这里一概不碰」→ 返回空串 →
 * `visitContent` 的 `if (text === '') continue;` 把它整个跳过 → **整棵子树既不成段也不参与
 * 拼接，那片区域永远没有译文**——旧注释自己就写下过这个失效形态（"于是整棵子树既不成段也不
 * 参与拼接，那片区域永远没有译文"），却只给 4 种 display 开了门。
 * 现在判据统一成「非块级 ⇒ 探查块级后代」，display 的取值不再决定要不要看内部。
 * 历史豁免名单 `TRANSPARENT_DISPLAYS` 因此冗余，已删除。
 *
 * **`display:none` 短路**：隐藏子树整体不可见，由 `isHidden` 那道闸统一处理（一个字符都不采），
 * 不该为了它去遍历一棵可能很大的隐藏子树。这是纯优化，也守住「隐藏内容不做无谓递归」的边界。
 *
 * **已知限制（深度上限从"防御"变成了"会漏翻"）**：探查受 {@link MAX_WRAPPER_DEPTH} 约束，
 * 连续 >16 层的非块级包裹会把探查截断，那片子树仍然采不到。刻意不调大上限
 * （拿栈换正确性不值当）；诊断模式对「从采集根走不到这一段」有专门的可达性闸门点名断点
 * （见 `diagnose.ts` 的 not-drillable 结论），README 的已知限制同步记载。
 *
 * **导出**：诊断模式要用**同一条**判据回答"这个元素自己是不是一段"，渲染器经
 * {@link carriesVisibleText} 复用它——"什么算一段"整页采集、增量、悬停、诊断只此一份
 * （见 {@link findLeafTextAncestor} 的同一段纪律）。
 */
export function isBlockBoundary(element: Element, styleOf: StyleLookup, depth: number): boolean {
  const display = styleOf(element).display;
  if (isBlockDisplay(display)) return true;
  if (display === 'none') return false;
  return hasBlockDescendant(element, styleOf, depth);
}

/**
 * 元素内部（深度上限以内）有没有块级边界后代。{@link isBlockBoundary} 的探查臂。
 *
 * 被 `isSkippedForText` 与 `<br>` 跳过的直接子元素**不往下看**：前者（code/pre/svg/
 * 可编辑区/插件宿主）整棵子树本就不采，后者是换行不是盒容器——为它们下钻既白费也可能
 * 采出根本不会渲染的文字。
 */
function hasBlockDescendant(
  element: Element,
  styleOf: StyleLookup,
  depth: number,
): boolean {
  if (depth > MAX_WRAPPER_DEPTH) return false;
  for (const child of Array.from(element.children)) {
    if (isSkippedForText(child) || child.nodeName === 'BR') continue;
    if (isBlockBoundary(child, styleOf, depth + 1)) return true;
  }
  return false;
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u;

/**
 * 只有两侧都是「词字符」且都不在 CJK 区间时才补一个空格，其余一律直接拼。
 *
 * 判定必须在**拼接处**做，不能做成对整段文本的全局后处理：全局后处理分不清
 * 「插件自己补的分隔符」与「原文本来就有、或者是唯一一个的空格」，
 * 会把 `5 $` / `50 %` / `a + b` / `Well ...` / `plan — announced` 里的空格一起删掉，
 * 抽出来的文本就不再是页面上写的文本，送翻译、算缓存 key、以后术语表匹配全都跟着偏。
 */
function needsSeparator(previous: string, next: string, tokens?: InlineToken[]): boolean {
  // 链接边界本身不可见，拼接相邻英文词时仍按标签内的首尾字符判断。
  if (tokens?.length) {
    const close = previous.endsWith('}}') && /\{\{(\d+)\}\}$/.exec(previous);
    const open = next.startsWith('{{') && /^\{\{(\d+)\}\}/.exec(next);
    if (close && tokens[Number(close[1]) - 1]?.tag === '/A') previous = previous.slice(0, -close[0].length);
    if (open && tokens[Number(open[1]) - 1]?.tag === 'A') next = next.slice(open[0].length);
  }
  if (previous.length === 0 || next.length === 0) return false;
  const last = previous[previous.length - 1];
  const first = next[0];
  if (/\s/.test(last) || /\s/.test(first)) return false;
  // 中日韩之间不加空格；中英之间也不加（宁可贴在一起，也不要凭空多出一个空格）。
  if (CJK_CHAR.test(last) || CJK_CHAR.test(first)) return false;
  // 标点、符号旁边不加空格：`Hello` + `, and italic.` 应该是 `Hello, and italic.`
  if (!WORD_CHAR.test(last) || !WORD_CHAR.test(first)) return false;
  return true;
}

/**
 * 文本片段内部折叠空白，但**不 trim**：片段首尾的空白正是原文的分隔信息，
 * 留给 needsSeparator 判断，段尾统一 normalizeText 时再去掉。
 */
function collapseSpaces(raw: string): string {
  return raw.replace(/\s+/g, ' ');
}

/**
 * 元素**自身和行内后代**的可见文本；块级后代各自成段，这里一概不碰，
 * `<br>` 是硬换行也是段边界，同样不跨。
 * 用文本节点而不是 `innerText`：行为确定、可测，且不依赖布局。
 *
 * 返回空串就是"这个元素没有为本段贡献任何文字"——被跳过的 `<code>` / 可编辑区域、
 * 隐藏元素、块级边界以及插件自己的宿主都是这样。渲染器的「仅译文」模式正是按这条判据
 * 决定哪些节点属于**这一段**（见 `content/renderer.ts` 的 `runNodes`）：多藏一个节点
 * 就可能把兄弟段落连它的译文一起藏掉，所以判据必须与采集端是同一份。
 *
 * **`tokens` 参数（T1）**：传了数组就开启"行内 token"——句子里的 `<code>` / `<kbd>` / `<samp>`
 * 不再整块消失，而是在本段文本里留下占位符 `{{n}}`，token 本身登记进这个数组。
 * **不传 = 本参数出现之前的行为逐字不变**（v0.1.0：整块跳过）。开关的语义就落在这一个
 * 可空参数上：调用方要么给一个数组（分词），要么不给（不分词），没有第三态。
 */
export function inlineText(
  element: Element,
  styleOf: StyleLookup,
  tokens?: InlineToken[],
  skipChrome = false,
): string {
  let result = '';

  // 顶层和嵌套的链接走同一条路径。图片或空锚点留在原位，不占译文位置。
  const walkContents = (child: Element): void => {
    const link = tokens && snapshotLink(child);
    if (!link || !tokens) {
      for (const node of Array.from(child.childNodes)) walk(node);
      return;
    }
    const start = linkBoundary(tokens.length + 1, link);
    tokens.push(start);
    const before = result;
    result = '';
    for (const node of Array.from(child.childNodes)) walk(node);
    if (!result.trim()) {
      result = before;
      tokens.pop();
      return;
    }
    const end = linkBoundary(tokens.length + 1);
    tokens.push(end);
    const gap = needsSeparator(before, result, tokens) ? ' ' : '';
    result = before + gap + tokenPlaceholder(start.index) + result + tokenPlaceholder(end.index);
  };

  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const piece = collapseSpaces(node.nodeValue ?? '');
      if (piece === '') return;
      if (needsSeparator(result, piece, tokens)) result += ' ';
      result += piece;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const child = node as Element;
    if (skipChrome && isPageChromeElement(child)) return;
    if (isSkippedForText(child) || isHidden(child, styleOf) || child.nodeName === 'BR') {
      // 行内 token：句子里的那个词**要进段文本**，只是以占位符的形态进。
      // 隐藏的、可编辑的、整块代码都不算（`isTokenElement` 那四道闸 + 上面这道隐藏闸）；
      // 命中后**不再下钻**——token 内部不会再套一个 token。
      if (tokens === undefined) return;
      const token = extractToken(child, styleOf, tokens.length + 1);
      if (token === null) return;
      if (needsSeparator(result, tokenPlaceholder(token.index))) result += ' ';
      result += tokenPlaceholder(token.index);
      tokens.push(token);
      return;
    }
    if (isBlockBoundary(child, styleOf, 0)) return;
    walkContents(child);
  };

  walkContents(element);
  // 不 trim：首尾空白留给拼接处判断要不要补分隔符。
  return result;
}

/**
 * 「这个子节点为它所在的段落承载可见文字吗」——采集端 `visitContent` 扫子节点用的
 * 同一组谓词（{@link isSkippedForText} / {@link isHidden} / {@link isBlockBoundary} /
 * {@link inlineText}）合成一份，**导出给渲染器复用**（仅译文模式据此决定搬谁、留谁，
 * 见 `content/renderer.ts` 的 `hideOriginals`）。
 *
 * 为什么不直接把 `inlineText` 当判据：`inlineText(element)` 算的是 element **子节点**
 * 贡献的文字，它不检查 element 自己——一个内联 `<svg>` 里带 `<text>` 时，
 * `inlineText(svg)` 会返回那段文字，而采集端根本不会把它并进任何段落（svg 整体被跳过）。
 * 「带文字的图标」要是按 `inlineText` 非空就被搬进隐藏容器，正是本文件开头说的
 * 两处口径漂移。判"自己算不算文字节点"必须连自身的跳过/隐藏/块级判定一起做，
 * 这一份合成只留在这里一处，谁要用谁 import。
 */
export function carriesVisibleText(node: Node, styleOf: StyleLookup, tokenize = false): boolean {
  if (node.nodeType === Node.TEXT_NODE) return (node.nodeValue ?? '').trim() !== '';
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const element = node as Element;
  if (element.nodeName === 'BR') return false;
  if (isHidden(element, styleOf)) return false;
  /**
   * 行内 token **必须判为承载文字**（T1）。
   *
   * 不判的后果就是本任务要修的缺陷本身：`hideOriginals()` 只搬"承载文字"的节点进隐藏
   * 容器，而宿主紧跟第一个容器插入 ⇒ `<code>` 留在宿主**后面** ⇒ 页面上就是
   * `[整句译文] → useEffect`（v0.1.0 的实测形态，见应用版 T1 的问题段）。
   *
   * `tokenize` 由调用方按"这一段有没有 tokens"给：开关关闭 / 整块代码时段落上没有
   * `tokens`，判据就落回 v0.1.0（`<code>` 不承载文字、留在原位可见）。
   */
  if (tokenize && isTokenElement(element, styleOf)) {
    // 行内公式：纯 SVG 公式没有普通文本，只要节点非空就要判为承载文字（否则原文公式
    // 在仅译文模式下会留在原位与译文里的公式重复显示，还原时也会漏搬）。
    if (isInlineMathElement(element, styleOf)) {
      return element.childNodes.length > 0 || (element.textContent ?? '').trim() !== '';
    }
    return (element.textContent ?? '').trim() !== '';
  }
  if (isSkippedForText(element)) return false;
  if (isBlockBoundary(element, styleOf, 0)) return false;
  // tokenize 开启时，行内包裹（如 `<em><span class="katex">x</span></em>`）内部只含 token 也属于本段，
  // 必须判为承载文字，否则仅译文模式下 `hideOriginals` 会把它留在原位导致公式/代码重复出现。
  return inlineText(element, styleOf, tokenize ? [] : undefined) !== '';
}

function isSkippable(element: Element, skipChrome = false): boolean {
  if (hasSkipTag(element)) return true;
  // 可编辑区域整棵子树都不采：用户没写完的草稿不上传到外部翻译接口（见 isEditable）。
  if (isEditable(element)) return true;
  // 数学公式（块级公式整块跳过；行内公式绝不作为独立段落下钻）。
  if (isMathElement(element)) return true;
  // 整页模式跳过页面框架噪音（按设置开关打开；缺省 false，保持直接调用的历史行为）。
  if (skipChrome && isPageChromeElement(element)) return true;
  if (element.hasAttribute('data-jy-translated')) return true;
  // 插件自己注入的译文宿主，避免二次翻译。
  if (element.closest('[data-jy-root]')) return true;
  return false;
}

/** 同时支持传入 Element（通常是 document.body）与 Document。 */
function rootElements(root: ParentNode): Element[] {
  if (root instanceof Element) return Array.from(root.children);
  return Array.from(root.childNodes).filter((node): node is Element => node.nodeType === Node.ELEMENT_NODE);
}

/**
 * 段落识别的核心规则：一个元素若含有块级边界（见 {@link isBlockBoundary}）就继续下钻，
 * 否则它就是最内层的文本块，整块作为一段。
 * 这样 <p>Hello <b>world</b></p> 是一段，而 <div><p>a</p><p>b</p></div> 是两段。
 *
 * 混合内容是常态而不是特例（CMS 正文、带标签的 <li>、卡片），所以容器自己的直接文本
 * 也必须成段，且按文档顺序与块级子元素交错：
 * `<div>Intro<p>Body</p>Outro</div>` → Intro / Body / Outro 三段。
 * 同一容器的多个直接文本段共享容器锚点（`textRun`），落点由 `anchor` 显式给出。
 *
 * **语义是「扫 root 的孩子」**：传 `document.body` 时 body 自己的直接文本不在遍历范围，
 * 传某个新元素时它**自身**的直接文本也采不到。增量翻译要「只扫新增节点本身」，
 * 用的入口是 {@link collectSegmentsWithin}，别拿本函数凑（见那边注释）。
 *
 * **副作用（调用方必须知道）**：会给成段元素打上 `data-jy-id`，
 * 给**真正产出过段落的最内层文本块**打上 `data-jy-translated`。因此**每次调用都会让上一轮的全部 id 失效**，
 * 调用方不能拿旧 id 去索引新结果，也不能预期 id 跨调用稳定；
 * 这两类标记由渲染器的 `restore()` 统一清除。
 */
export function collectSegments(root: ParentNode, options: ExtractorOptions): ExtractedSegment[] {
  return collectFrom(rootElements(narrowRoot(root, options.scope)), options);
}

/**
 * 增量翻译的扫描入口：把 **element 自身**当作一个块，连同它的子树一起采段。
 *
 * 为什么不能复用 `collectSegments(element)`：那个函数的语义是「扫 element 的孩子」，
 * 新增的 `<p>新段落</p>`（它自己就是最内层文本块、没有元素孩子）会被整体漏掉。
 * 除了根语义不同，其余规则——跳过标记、隐藏判定、松散文本段、`data-jy-id` /
 * `data-jy-translated` 副作用——与 {@link collectSegments} 逐字相同（同一个 {@link collectFrom}）。
 *
 * 复杂度 O(这棵子树)：已经成段并标记过的兄弟在被重扫的容器里只付一次属性检查的代价，
 * 这正是增量层「只扫新增节点/混合父容器」敢按节点逐个调用的底气。
 */
export function collectSegmentsWithin(element: Element, options: ExtractorOptions): ExtractedSegment[] {
  return collectFrom([narrowWithin(element, options.scope)], options);
}

/**
 * `scope` 的生效条件（`collectSegments` 用）：必须是 `root` 的后代、且还在文档里。
 *
 * 两个条件都在防同一类事故：拿着一棵**已经不在页面上**的子树采段，产出的段落渲染时无处可挂
 * （`renderer.mount()` 会把宿主插进那个游离节点），用户看到的是"翻译没反应"而页面上多了一堆
 * 看不见的标记。判不了就退回整页——多翻一点是可接受的失败方向。
 */
function narrowRoot(root: ParentNode, scope: Element | undefined): ParentNode {
  if (scope === undefined) return root;
  if (!scope.isConnected) return root;
  const container = root as unknown as Node;
  if (typeof container.contains !== 'function') return root;
  if (container !== scope && !container.contains(scope)) return root;
  return scope;
}

/** `collectSegmentsWithin` 的同一份判据：`scope` 必须是这棵子树里的节点，否则沿用 `element`。 */
function narrowWithin(element: Element, scope: Element | undefined): Element {
  if (scope === undefined) return element;
  if (!scope.isConnected) return element;
  if (scope !== element && !element.contains(scope)) return element;
  return scope;
}

function collectFrom(roots: Element[], options: ExtractorOptions): ExtractedSegment[] {
  const segments: ExtractedSegment[] = [];
  const styleOf = createStyleLookup();
  const marked = new Set<Element>();
  // 只分析不落笔（见 ExtractorOptions.readOnly）：判定流程一个字都不改，只是不写标记、不产出段落。
  const readOnly = options.readOnly === true;
  // 整页模式跳过页面框架：缺省按 false（旧单测与金标准基线不受破坏）。
  const skipChrome = options.skipPageChrome === true;

  const markTranslated = (element: Element): void => {
    if (readOnly) return;
    if (marked.has(element)) return;
    element.setAttribute('data-jy-translated', '1');
    marked.add(element);
  };

  /** 返回是否真的产出了一段：调用方靠它决定要不要把元素标记成「已处理」。 */
  const push = (
    element: Element,
    text: string,
    anchor: SegmentAnchor,
    textRun: boolean,
    tokens?: InlineToken[],
    keepOriginalLinks = false,
  ): boolean => {
    // 边界编号不能让 URL、结构记号或纯代码段变成可翻译文本。
    const visible = tokens?.some((token) => token.kind === 'link')
      ? normalizeText(text.replace(new RegExp(PLACEHOLDER_RE.source, 'g'), ''))
      : text;
    if (!isTranslatableText(visible)) return false;
    // 纯数学公式段落（例如两个行内公式中间只夹符号/空白）：剥离占位符后没有自然语言文字，直接跳过不送翻。
    if (tokens !== undefined && tokens.length > 0 && tokens.every((token) => token.kind === 'math')) {
      const stripped = normalizeText(text.replace(new RegExp(PLACEHOLDER_RE.source, 'g'), ' '));
      if (!isTranslatableText(stripped)) return false;
    }
    // 整段就是一个 `<caption>` / URL / 邮箱 / CSS 属性名 ⇒ 它不是散文，翻出来是废的。
    // 放在 shouldSkip **之前**：那条判据管的是"像不像目标语言"，而记号在任何目标语言下
    // 都不该送出去（且它在日文页面上会被整轮关闭，不能指望它挡这个）。
    if (isStructureToken(visible)) return false;
    if (options.shouldSkipText?.(visible)) return false;
    // 页面级判定为"本页含假名"时，本轮关闭"看起来已是目标语言"的跳过（见 ExtractorOptions）。
    if (shouldSkip(visible, options.targetLang, { allowSameScriptSkip: !options.pageHasKana })) return false;

    const id = `jy-${segments.length + 1}-${Math.random().toString(36).slice(2, 8)}`;
    if (!readOnly) element.setAttribute('data-jy-id', id);
    const segment: ExtractedSegment = {
      id,
      text,
      order: segments.length,
      element: element as HTMLElement,
      anchor,
    };
    if (textRun) segment.textRun = true;
    if (keepOriginalLinks) segment.keepOriginalLinks = true;
    // 只有"真的分词了"才挂 tokens：整块代码 / 预算超限 / 开关关闭三种情况都没有这一项，
    // 渲染端于是只需判 `segment.tokens === undefined`（见 ExtractedSegment.tokens 的注释）。
    if (tokens !== undefined && tokens.length > 0) segment.tokens = tokens;
    segments.push(segment);
    return true;
  };

  /**
   * 处理一个元素的直接内容：自己的文本段与块级子元素**按文档顺序交错**处理，
   * 这样 `<div>Intro<p>Body</p>Outro</div>` 出来就是 Intro / Body / Outro 三段。
   * 块级子元素递归交给 visitBlock。
   */
  const visitContent = (
    element: Element,
    hidden: boolean,
    wholeElementEligible: boolean,
    blockBoundaries: ReadonlySet<Element>,
  ): void => {
    interface TextRun {
      /** 这段文本之后的下一个兄弟节点在 `element.childNodes` 里的下标（即本运行的结束位置）。 */
      after: number;
      /**
       * 段文本，**含**占位符（行内 token 的位置上就是 `{{n}}`）。
       * 只有"本段真的分词"时才会被送翻（见 {@link emit} 的预算闸）。
       */
      text: string;
      /**
       * 同一段的**另一份**文本：不含任何 token（v0.1.0 的口径）。
       *
       * 为什么必须两份：占位符不只是"多出来的字符"，它还吃掉了拼接处的分隔符判定——
       * `Call<code>x</code>now` 带占位符是 `Call{{1}}now`（`{` 不是词字符 ⇒ 不补空格），
       * 而不分词时 v0.1.0 拼的是 `Call` + `now` ⇒ `Call now`。只在超预算/关开关时才用这份，
       * 那时候必须与 v0.1.0 **逐字相同**，所以不能靠"把占位符删掉"倒推。
       */
      plain: string;
      /** 本段登记到的行内 token（`{{n}}` 的 n 与 {@link InlineToken.index} 对应，从 1 起算）。 */
      tokens: InlineToken[];
      keepOriginalLinks?: boolean;
    }
    const runs: TextRun[] = [];
    /** 当前这段文本：{@link appendText} 一次都没跑过时为 undefined。 */
    let run: TextRun | undefined;
    /** 强制下一个文本片段另起一段（`<br>` 这样的硬边界）。 */
    let breakRun = false;
    let hasLineBreak = false;
    /** 行内 token 开关（见 {@link ExtractorOptions.inlineTokenEnabled}）：关掉即逐字 v0.1.0。 */
    const tokenize = options.inlineTokenEnabled !== false;

    /**
     * 这一段文本之后的下一个兄弟节点；走到容器末尾就是 null（追加到末尾）。
     * 跳过插件自己注入的 `[data-jy-root]`：译文宿主不该成为下一段译文的落点参照。
     */
    const anchorNodeAfter = (from: number): Node | null => {
      const nodes = element.childNodes;
      for (let cursor = from; cursor < nodes.length; cursor += 1) {
        const node = nodes[cursor];
        if (node === undefined) continue;
        if (node.nodeType === Node.ELEMENT_NODE && (node as Element).hasAttribute('data-jy-root')) continue;
        return node;
      }
      return null;
    };

    /** 取（必要时先建）当前这段文本。建空段是安全的：空段在 {@link emit} 里产不出段落。 */
    const ensureRun = (after: number): TextRun => {
      if (run === undefined || breakRun) {
        // 同一落点的相邻块合成一段（`Hello <b>bold</b> world` 仍是一段）；
        // 落点不同（夹着块级边界）或遇到硬边界就另起一段。
        run = { after, text: '', plain: '', tokens: [] };
        breakRun = false;
        runs.push(run);
      }
      run.after = after;
      return run;
    };

    /** 分隔符只在拼接处补，而且只在两侧都是词字符时才补。 */
    const join = (acc: string, piece: string): string =>
      needsSeparator(acc, piece, run?.tokens) ? `${acc} ${piece}` : `${acc}${piece}`;

    const appendText = (piece: string, plain: string, after: number): void => {
      if (piece === '' && plain === '') return;
      const target = ensureRun(after);
      target.text = join(target.text, piece);
      target.plain = join(target.plain, plain);
    };

    /**
     * 登记一个行内 token：占位符进段文本，token 进本段的登记表；`plain` **不动**
     * （v0.1.0 的口径里这个词根本不存在）。
     *
     * 返回 null（不是 token / 文本为空）时什么都不做 ⇒ 退回"整块跳过"，与 v0.1.0 一致。
     */
    const appendToken = (child: Element, after: number): void => {
      // 索引按**当前这段**已有的 token 数往下排：段与段之间的编号互不干涉（每段单独送翻），
      // 但同一段内必须连续且从 1 起算，否则渲染端按编号找不到 token。
      const next = (run?.tokens.length ?? 0) + 1;
      const token = extractToken(child, styleOf, next);
      if (token === null) return;
      const target = ensureRun(after);
      target.text = join(target.text, tokenPlaceholder(token.index));
      target.tokens.push(token);
    };

    /** 预算闸（T1 验收 6）：整段分词的前提，不是"超了就截掉几个"。 */
    const withinBudget = (tokens: readonly InlineToken[]): boolean =>
      tokens.length <= MAX_TOKENS_PER_SEGMENT &&
      tokens.every((token) => token.kind === 'math' || token.text.length <= MAX_TOKEN_TEXT);

    const emit = (): void => {
      if (hidden) {
        // Fix 3：隐藏子树一个字符都不产出。这里必须兜住**所有** emit 路径，
        // 不能只管段尾那一处——块级边界处的那次 emit 一样会把隐藏容器的直接文本送出去。
        runs.length = 0;
        run = undefined;
        breakRun = false;
        return;
      }
      // 整元素段落：这个元素就是最内层的文本块，而且这一段覆盖了它的全部内容。
      const whole = wholeElementEligible && runs.length === 1 && !hasLineBreak;
      let pushed = false;
      for (const item of runs) {
        // 链接边界不消耗代码预算（目录可能有很多链接）。不能保留全部时原段不动。
        const content = item.tokens.filter((token) => token.kind !== 'link');
        const tokenized = item.tokens.length > 0 && withinBudget(content);
        if (!tokenized && content.length !== item.tokens.length) continue;
        // 只折叠空白并去掉段首尾的空格：标记之间该不该有空格，拼接时已经判过了。
        const text = normalizeText(tokenized ? item.text : item.plain);
        if (text === '') continue;
        const tokens = tokenized ? item.tokens : undefined;
        if (whole) {
          // 只有「整个元素就是这一段文本」才可以就地替换：多一个块级子元素或 <br> 都不行。
          const replaceable = element.childElementCount === 0;
          pushed = push(element, text, { kind: 'auto' }, !replaceable, tokens, item.keepOriginalLinks) || pushed;
        } else {
          // 松散文本段：落点显式给出，否则渲染器只能猜（恒取第一个块级子元素之前），
          // `<div>Intro<p>Body</p>Outro</div>` 的 Outro 译文就会跑到 Body 原文上面去。
          pushed = push(element, text, { kind: 'before', node: anchorNodeAfter(item.after) }, true, tokens, item.keepOriginalLinks) || pushed;
        }
      }
      runs.length = 0;
      run = undefined;
      breakRun = false;
      /**
       * Fix 5：只在**真产出过段落**的最内层文本块上标记「已处理」。
       * 遍历过但没产出段落的容器一律不标——标了就会让它的块级子元素在重扫时被整棵短路，
       * 「往容器里追加的新内容」就永远不再翻译（X/Twitter 这类 SPA 的增量翻译会整片失效）。
       */
      if (pushed && wholeElementEligible) markTranslated(element);
    };

    let index = 0;
    for (const child of Array.from(element.childNodes)) {
      index += 1;
      if (child.nodeType === Node.TEXT_NODE) {
        // 折叠空白但不 trim：首尾空白是原文的分隔信息，交给 needsSeparator 判断。
        const text = collapseSpaces(child.nodeValue ?? '');
        if (text === '') continue;
        appendText(text, text, index);
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const childElement = child as Element;
      if (skipChrome && isPageChromeElement(childElement)) {
        // 页面框架噪音整棵子树跳过、不下钻；仅在混合容器（非整元素段）下切分前后松散文本，
        // 避免行内噪音节点把整元素段意外截成多段导致 `whole` 错判。
        if (!wholeElementEligible) {
          emit();
          run = undefined;
        }
        continue;
      }
      if (isBlockMathElement(childElement, styleOf)) {
        // 块级公式整块跳过，且作为松散文本的硬边界：先把公式前面的文本落位在公式之前，再继续扫公式之后的文本。
        emit();
        run = undefined;
        continue;
      }
      if (isSkippedForText(childElement)) {
        // 行内 token（句子里的 `<code>` / `<kbd>` / `<samp>`）：不整块跳过，换成占位符进段。
        // 整块代码（`<pre>` 里的、块级 display 的）、可编辑区域、插件宿主都不算，
        // 它们继续走"跳过"（见 inline-token.ts 的 isTokenElement 四道闸）。
        if (tokenize && !isHidden(childElement, styleOf)) appendToken(childElement, index);
        continue;
      }
      if (childElement.nodeName === 'BR') {
        // 硬换行：不跨段，否则 "1 Main St<br>Springfield" 会被粘成一个非词。
        // `index` 已经越过它，所以上一段的落点就是它本身——译文留在本行末尾。
        hasLineBreak = true;
        breakRun = true;
        run = undefined;
        continue;
      }
      if (blockBoundaries.has(childElement)) {
        // 块级边界（含内部还有块级后代的透明包裹）：先把它前面的文本段落定下来，再递归，保证段序 = 文档序。
        emit();
        if (!hidden) visitBlock(childElement, false);
        run = undefined;
        continue;
      }
      // 隐藏的行内子元素既不并入文本、也不成段：display:none / aria-hidden 里的内容
      // （未发布草稿、折叠面板、A/B 变体）不该被送到用户自己付费的翻译 API。
      if (isHidden(childElement, styleOf)) continue;
      // 行内子元素里的 token（`<b><code>x</code></b>`）：token 直接登记进当前这段，
      // 所以先确保这段存在（空段不产段落，见 ensureRun）。
      const target = tokenize ? ensureRun(index) : undefined;
      const text = inlineText(childElement, styleOf, target?.tokens, skipChrome);
      if (text === '') continue;
      // 需要 `plain`（不含 token 的那一份）时再走一遍：只在真的登记到 token 时才付出这次遍历。
      const plain =
        target !== undefined && target.tokens.length > 0
          ? inlineText(childElement, styleOf, undefined, skipChrome)
          : text;
      appendText(text, plain, index);
      if (!tokenize && (childElement.matches('a[href]') || childElement.querySelector('a[href]'))) {
        ensureRun(index).keepOriginalLinks = true;
      }
    }

    emit();
  };

  const visitBlock = (element: Element, ancestorHidden: boolean): void => {
    if (isSkippable(element, skipChrome)) return;

    const hidden = ancestorHidden || isHidden(element, styleOf);
    const children = Array.from(element.children);
    const blocks = children.filter(
      (child) => !isSkippedForText(child) && isBlockBoundary(child, styleOf, 0),
    );
    const boundaries = new Set(blocks);
    // 块级公式虽然走跳过、不下钻，但它视觉上把容器的直接文本劈成前后两段，不能按 wholeElement 粘成一段。
    const hasBlockMathChild = children.some((child) => isBlockMathElement(child, styleOf));

    if (blocks.length === 0 && !hasBlockMathChild) {
      // 整块没有任何块级边界 → 这就是最内层的文本块，整块作为一段（块内含 <br> 时按 <br> 切分）。
      if (hidden) return;
      visitContent(element, false, true, boundaries);
      return;
    }

    // 有块级边界：自己的直接文本也要成段，然后逐块下钻。
    // 这个元素本身**不**标记已处理：它的直接文本是松散文本段，标记了会让新追加的子元素在重扫时被整棵短路。
    visitContent(element, hidden, false, boundaries);
  };

  for (const element of roots) visitBlock(element, false);
  return segments;
}
