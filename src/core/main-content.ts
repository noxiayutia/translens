// src/core/main-content.ts
//
// T4：**正文识别**（"只翻正文"模式下的根选择）。
//
// 为什么放在 `src/core`：它只读 DOM、不写 DOM、不发消息、不认识设置与消息协议——
// 与 `core/segmenter` / `core/lang` 同一层。放在 `src/content` 会让"根选择"和"采集"绑成
// 一件事，而诊断层也要用同一个答案（两边各写一份必然漂移）。
//
// 判据只有五种，都能用一句话解释，也都能在测试里手写出来：
// 1. **文本密度**（每元素多少字符）：正文区是"大段文字、很少的包裹元素"；导航是"很多 `<a>`"。
// 2. **链接密度**（链接文本 / 总文本）：这是最有力的一条——导航栏、相关阅读、页脚全是链接。
// 3. **标点密度**：自然语言的句子有标点；标签云、按钮组没有。
// 4. **语义提示**：`article` / `main` / `[role=main]` 是作者/浏览器给出的现成答案，给固定加分。
// 5. **class / id 词表**：`post-content` / `markdown-body` / `entry-content` 这类命名是 CMS 的
//    事实标准（不猜具体站点，只认词）。
//
// **保守优先**：只有候选**明显**好于 `body`（{@link MIN_SCORE_GAIN}）才换根。判错成"半个正文"
// 比不换更糟——前者会静默漏译半页，后者最多是多翻了导航。

/** 语义标签/角色：命中即给固定加分（不是"直接选定"，仍要参与打分）。 */
const SEMANTIC_SELECTOR = 'article, main, [role="main"]';

/**
 * class / id 词表。
 *
 * 只认**词**不认站点：`(^|分隔符)(article|content|entry|main|markdown|post|prose|story|body)(分隔符|$)`
 * ——`content` 能命中 `post-content` / `page_content`，但不会命中 `contentious`（分隔符边界）。
 * 反例同样重要：`comment` / `comment-content` 是评论区，不该因为含 `content` 就被当正文，
 * 所以在 {@link NEGATIVE_VOCABULARY} 里单独扣分。
 */
const POSITIVE_VOCABULARY = /(^|[\s_-])(article|content|entry|main|markdown|post|prose|story|body)([\s_-]|$)/i;
const NEGATIVE_VOCABULARY = /(^|[\s_-])(comment|footer|header|menu|nav|sidebar|share|related|promo|ad|ads|breadcrumb)([\s_-]|$)/i;

/** 候选上限：只用来防止超大页面（几千个 div）把一次点击变成一次全量打分。 */
const MAX_CANDIDATES = 64;

/**
 * 换根所需的最小分差。
 *
 * 0.08 的量级来自"一个典型正文区 vs body 的差"：正文 8000 字 / 链接密度 0.02 / 语义 +0.25，
 * body 的链接密度通常 0.1 以上且密度分低——两者差 0.2 上下。0.08 只挡"几乎打平"的情况。
 */
export const MIN_SCORE_GAIN = 0.08;

/**
 * 换根还要求：候选得**装下整页文本的这一比例**。
 *
 * 为什么光有分差不够（真机实测）：`textScore` 是对数，300 字的容器能拿到 10k 字容器的
 * 62% 分数；而链接密集的营销首页（apple.com），`body` 会被 `linkPenalty` 扣掉一大截。
 * 两条一叠加，一个"页脚里的小段落"就能以 0.08 的分差赢过整页——实测 apple.com 上
 * 「只翻正文」只采到 **2 段**，整页是 **133 段**，用户看到的就是"按了 Alt+T 没反应"。
 *
 * 与 `MIN_SCORE_GAIN` 的分工：那条管"分差够不够大"，这条管"选中的东西是不是整页"。
 * 覆盖率不够就退回整页——这正是本文件开头那句"判错成半个正文比不换更糟"的机器化。
 */
export const MIN_TEXT_COVERAGE = 0.5;

export interface CandidateScore {
  /** 综合分（未截断，比较用；对外报的 confidence 会夹到 0..1）。 */
  score: number;
  /** 可见文本长度（`textContent`，不含链接单独处理）。 */
  textLength: number;
  /** 链接文本占比 0..1。 */
  linkDensity: number;
  /** 每元素平均字符数。 */
  textDensity: number;
  /** 标点占比 0..1。 */
  punctuationDensity: number;
  /** 候选的来历，进 `reason` 给人和测试看。 */
  kind: 'article' | 'main' | 'role=main' | 'vocabulary' | 'body';
  /** class/id 命中负向词表（评论区/页脚/导航…）时为 true，参与扣分。 */
  negative: boolean;
}

export interface MainRootResult {
  /**
   * 选中的采集根。判不出来时就是页面那个 body。
   *
   * ⚠ 本文件通篇不许出现宿主全局的**裸标识符**（连注释里也不行）：分层守卫
   * （`tests/core/layering.test.ts`）按源码字面扫 `src/core`，含注释，命中即红。
   * 所以上面那句写的是"页面那个 body"而不是那个全局对象的名字。
   */
  root: Element;
  /** 0..1；等于"选中者的综合分"，不是概率。 */
  confidence: number;
  /**
   * 一行可读的理由，形如 `article · score 0.83 · text 8421 · link 0.02`。
   * 进诊断面板与剪贴板——用户问"为什么这页只翻了半截"时，这一行是答案的第一层。
   */
  reason: string;
}

/** 标点集合：中英文的句末与分句标点。刻意不含引号/括号（那种在 UI 文案里也常见）。 */
const PUNCTUATION = /[,.!?;:，。！？；：、]/g;

/**
 * 非正文标签：它们的子树既不算文本长度、标点、链接文本，也不计入元素数。
 *
 * 站点会在正文容器里内嵌 JSON 数据块（例如单页框架的 SSR 载荷）、样式与图标——
 * 把它们算进"文本"会让打分函数看到一个几万字的空壳，正文与包裹容器之间的分差随之失真。
 */
const NON_CONTENT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG']);

/** 大小写不敏感：内联 SVG 的标签名在 HTML 元素上可能保持小写。 */
function isNonContentTag(element: Element): boolean {
  return NON_CONTENT_TAGS.has(element.tagName.toUpperCase());
}

/**
 * 兄弟区域里的噪音容器词表（只用于 {@link hasSubstantiveSiblingContent}）。
 *
 * 刻意不排除 `sidebar` 与 `header`：仓库页的右侧 About 面板正是 `.Layout-sidebar` /
 * `.sidebarSection` / 分栏头部，误杀它们等于把要救的内容又排除一次。
 */
const SIBLING_NOISE_VOCABULARY =
  /(^|[\s_-])(comment|comments|footer|menu|nav|share|related|promo|ad|ads|breadcrumb)([\s_-]|$)/i;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round2(value: number): number {
  return Math.round(clamp01(value) * 100) / 100;
}

/** 元素的 class + id 拼成一条用于词表匹配的字符串（空属性不产生占位）。 */
function nameOf(element: Element): string {
  return `${element.getAttribute('class') ?? ''} ${element.id ?? ''}`.trim();
}

/** 元素自身属于哪一类（语义标签优先，其次词表，最后 `body`）。 */
function kindOf(element: Element): CandidateScore['kind'] {
  const tag = element.tagName.toLowerCase();
  if (tag === 'article') return 'article';
  if (tag === 'main') return 'main';
  if ((element.getAttribute('role') ?? '').toLowerCase() === 'main') return 'role=main';
  if (POSITIVE_VOCABULARY.test(nameOf(element))) return 'vocabulary';
  return 'body';
}

interface SubtreeMeasure {
  textLength: number;
  linkTextLength: number;
  punctuation: number;
  elementCount: number;
}

/**
 * 量一个子树的正文文本：跳过 {@link NON_CONTENT_TAGS} 的整棵子树，并顺带累计
 * 链接文本、标点与元素数。纯读、不改树；`insideLinkStart` 让调用方能把"整段位于
 * 链接内部"的情况也算进链接文本占比。
 */
function measureSubtree(
  element: Element,
  insideLinkStart = false,
  collapseWhitespace = false,
): SubtreeMeasure {
  let textLength = 0;
  let linkTextLength = 0;
  let punctuation = 0;
  let elementCount = 1;

  const walk = (parent: Element, insideLink: boolean): void => {
    for (const node of Array.from(parent.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) {
        const raw = node.nodeValue ?? '';
        const value = collapseWhitespace ? raw.replace(/\s+/g, ' ').trim() : raw;
        textLength += value.length;
        if (insideLink) linkTextLength += value.length;
        punctuation += value.match(PUNCTUATION)?.length ?? 0;
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const child = node as Element;
      if (isNonContentTag(child)) continue;
      elementCount += 1;
      const tag = child.tagName.toUpperCase();
      walk(child, insideLink || (tag === 'A' && child.hasAttribute('href')));
    }
  };

  walk(element, insideLinkStart);
  return { textLength, linkTextLength, punctuation, elementCount };
}

/**
 * 给一个候选打分。**只读**：`textContent` / `querySelectorAll` / `getComputedStyle`。
 *
 * 各项的量纲对齐方式写在各自的 `Math.min(1, …)` 上：正文的典型值是"每元素 80+ 字符、
 * 标点 2% 左右、链接不足 2%"，取到 1 的那条线就放在典型值附近，避免一项把总分独占。
 *
 * 文本类读数一律排除 {@link NON_CONTENT_TAGS} 子树：内嵌 JSON 数据块、样式与图标
 * 不是页面正文，算进去会让空壳容器看起来像长文。
 */
export function scoreCandidate(element: Element): CandidateScore {
  // 没有非正文子树时走整段 `textContent` 的快路径：读数与旧实现逐字相同。
  const hasNonContent = element.querySelector('script, style, noscript, template, svg') !== null;
  let measured: SubtreeMeasure;
  if (hasNonContent) {
    measured = measureSubtree(element);
  } else {
    const text = element.textContent ?? '';
    measured = {
      textLength: text.length,
      linkTextLength: Array.from(element.querySelectorAll('a[href]')).reduce(
        (sum, link) => sum + (link.textContent ?? '').length,
        0,
      ),
      punctuation: text.match(PUNCTUATION)?.length ?? 0,
      elementCount: element.querySelectorAll('*').length + 1,
    };
  }
  const textLength = measured.textLength;
  const linkTextLength = measured.linkTextLength;
  const elementCount = measured.elementCount;
  const punctuation = measured.punctuation;

  const linkDensity = textLength === 0 ? 0 : Math.min(1, linkTextLength / textLength);
  const textDensity = textLength / elementCount;
  const punctuationDensity = textLength === 0 ? 0 : punctuation / textLength;
  const name = nameOf(element);
  const negative = NEGATIVE_VOCABULARY.test(name);

  const textScore = clamp01(Math.log10(1 + textLength) / 4); // 10k 字符 ≈ 1
  const densityScore = clamp01(textDensity / 80); // 每元素 80 字符 ≈ 1
  const punctuationScore = clamp01(punctuationDensity / 0.02); // 2% 标点 ≈ 1
  const linkPenalty = clamp01(linkDensity / 0.4); // 40% 链接文本 ⇒ 扣满
  const semanticBonus =
    element.tagName.toLowerCase() === 'article' || element.tagName.toLowerCase() === 'main'
      ? 0.25
      : (element.getAttribute('role') ?? '').toLowerCase() === 'main'
        ? 0.2
        : POSITIVE_VOCABULARY.test(name)
          ? 0.15
          : 0;

  let score =
    0.45 * textScore + 0.2 * densityScore + 0.15 * punctuationScore + semanticBonus - 0.45 * linkPenalty;
  if (negative) score -= 0.3;
  // 太短的候选（一句话、一个标题）不该压过整页：按 140 字符线性折算。
  if (textLength < 140) score *= textLength / 140;

  return {
    score,
    textLength,
    linkDensity,
    textDensity,
    punctuationDensity,
    kind: kindOf(element),
    negative,
  };
}

/** 候选元素：语义标签 + 词表命中的容器 + `body` 自己。去重、限量、跳过不可见的。 */
function collectCandidates(doc: Document, body: Element): Element[] {
  const seen = new Set<Element>();
  const out: Element[] = [];

  const consider = (element: Element): void => {
    if (out.length >= MAX_CANDIDATES) return;
    if (seen.has(element)) return;
    seen.add(element);
    if (isInvisible(element)) return;
    out.push(element);
  };

  for (const element of Array.from(doc.querySelectorAll(SEMANTIC_SELECTOR))) consider(element);
  // 词表扫描只走容器型标签：`span` / `a` 上出现 post-content 的机会极低，扫它们只是白花钱。
  for (const element of Array.from(body.querySelectorAll('div, section, td, article, main'))) {
    if (POSITIVE_VOCABULARY.test(nameOf(element))) consider(element);
  }
  return out;
}

/**
 * 不可见的候选不参与（`display:none` 的文章模板、移动端隐藏的那一份）。
 *
 * `getComputedStyle` 在极少数环境会抛（元素已脱离文档），那就**当它可见**——
 * 打分函数不该因为"读不到样式"而改变候选集合。
 */
function isInvisible(element: Element): boolean {
  try {
    const view = element.ownerDocument?.defaultView;
    if (view === null || view === undefined) return false;
    const style = view.getComputedStyle(element);
    return style.display === 'none' || style.visibility === 'hidden';
  } catch {
    return false;
  }
}

function describe(score: CandidateScore): string {
  return `${score.kind} · score ${round2(score.score).toFixed(2)} · text ${String(score.textLength)} · link ${score.linkDensity.toFixed(2)}`;
}

/** 显式隐藏（`hidden` / `aria-hidden="true"`）或计算样式不可见。 */
function isHiddenElement(element: Element): boolean {
  if (element.hasAttribute('hidden')) return true;
  if (element.getAttribute('aria-hidden') === 'true') return true;
  return isInvisible(element);
}

function matchesMain(element: Element): boolean {
  if (element.tagName.toUpperCase() === 'MAIN') return true;
  return (element.getAttribute('role') ?? '').trim().toLowerCase() === 'main';
}

/**
 * 从 `element` 的祖先链向上找最近的可见 `main` / `[role="main"]`，不含页面那个 body。
 */
function findMainAncestor(element: Element, body: Element): Element | null {
  for (let node = element.parentElement; node !== null && node !== body; node = node.parentElement) {
    if (matchesMain(node) && !isHiddenElement(node)) return node;
  }
  return null;
}

/**
 * 兄弟区域是否值得跳过（不算"main 里被内层容器漏掉的内容"）。
 * 非正文标签、语义页面框架、隐藏元素与显式噪音容器整棵跳过。
 */
function isSkippedSiblingElement(element: Element): boolean {
  if (isNonContentTag(element)) return true;
  const tag = element.tagName.toUpperCase();
  if (tag === 'NAV' || tag === 'FOOTER' || tag === 'ASIDE') return true;
  const role = (element.getAttribute('role') ?? '').trim().toLowerCase();
  if (role === 'navigation' || role === 'contentinfo' || role === 'complementary' || role === 'banner') {
    return true;
  }
  if (isHiddenElement(element)) return true;
  if (SIBLING_NOISE_VOCABULARY.test(nameOf(element))) return true;
  return false;
}

/**
 * `mainAncestor` 在 `inner` 之外是否还有实质性的可读内容。
 *
 * 两条任一成立即返回 true：
 * (a) 存在一个可见 `<p>`，文本长度 >= 40（或 >= 25 且含标点），且链接文本占比 <= 0.4；
 * (b) 合法兄弟区域的非链接可见净文本累计 >= 200，且整体链接文本占比 <= 0.5。
 *
 * 这条判据保证：即便内层文章（README）长达十万字，外层 `main` 里那段几十字的
 * 仓库描述也能稳定触发提升；反过来，只有侧栏/评论/导航的普通文章页不会被误提升。
 */
function hasSubstantiveSiblingContent(mainAncestor: Element, inner: Element): boolean {
  let totalText = 0;
  let linkText = 0;

  const addText = (value: string, isLink: boolean): void => {
    // 先折叠空白并去首尾：缩进换行的空结构包装不产生"有效可见文本"。
    const compact = value.replace(/\s+/g, ' ').trim();
    totalText += compact.length;
    if (isLink) linkText += compact.length;
  };

  /** 返回 true 表示已找到满足条件的段落，调用方应立即短路。 */
  const scanRegion = (element: Element, insideLink: boolean): boolean => {
    const tag = element.tagName.toUpperCase();
    const linkHere = insideLink || (tag === 'A' && element.hasAttribute('href'));
    if (tag === 'P') {
      const stats = measureSubtree(element, linkHere, true);
      const ratio = stats.textLength === 0 ? 1 : stats.linkTextLength / stats.textLength;
      const qualifies = stats.textLength >= 40 || (stats.textLength >= 25 && stats.punctuation > 0);
      if (qualifies && ratio <= 0.4) return true;
    }
    for (const node of Array.from(element.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) {
        addText(node.nodeValue ?? '', linkHere);
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const child = node as Element;
      if (isSkippedSiblingElement(child)) continue;
      if (scanRegion(child, linkHere)) return true;
    }
    return false;
  };

  const visit = (element: Element): boolean => {
    for (const node of Array.from(element.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) {
        addText(node.nodeValue ?? '', false);
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const child = node as Element;
      if (child === inner) continue;
      if (child.contains(inner)) {
        if (visit(child)) return true;
        continue;
      }
      if (isSkippedSiblingElement(child)) continue;
      if (scanRegion(child, false)) return true;
    }
    return false;
  };

  if (visit(mainAncestor)) return true;
  if (totalText === 0) return false;
  if (totalText - linkText < 200) return false;
  return linkText / totalText <= 0.5;
}

/**
 * 选出"正文根"。
 *
 * 三条边界：
 * 1. **没有 body**（`Document` 还没解析完、或传进来的是一份 XML 文档）→ 退回 `documentElement`，
 *    `confidence` 0，理由写 `fallback:no-body`。调用方据 confidence 判断"别当真"。
 * 2. **候选不比 body 好够多就不换**（{@link MIN_SCORE_GAIN}）：判错成"半个正文"会静默漏译。
 * 3. **纯读**：不写属性、不动树、不发消息。诊断层对同一个页面调它，结果与翻译时一致。
 */
export function pickMainRoot(doc: Document): MainRootResult {
  const body: Element | null = doc.body ?? null;
  if (body === null) {
    const root: Element = doc.documentElement;
    return { root, confidence: 0, reason: 'fallback:no-body · score 0.00 · text 0 · link 0.00' };
  }

  const bodyScore = scoreCandidate(body);
  let best = { element: body, score: bodyScore };

  for (const element of collectCandidates(doc, body)) {
    const score = scoreCandidate(element);
    if (score.score > best.score.score) best = { element, score };
  }

  const gain = best.score.score - bodyScore.score;
  /**
   * 覆盖率：候选装下的文本占整页的比例。
   *
   * body 没有文本时（空页、纯图页）按 1 处理——那种页面上"换不换根"都没有内容可翻，
   * 不该让这道闸把候选一律否掉（否掉也只是回到 body，结果一样，但理由会变得难解释）。
   */
  const coverage = bodyScore.textLength === 0 ? 1 : best.score.textLength / bodyScore.textLength;
  const enoughGain = best.element !== body && gain >= MIN_SCORE_GAIN;
  const enoughCoverage = coverage >= MIN_TEXT_COVERAGE;
  const useBest = enoughGain && enoughCoverage;
  if (useBest) {
    const mainAncestor = findMainAncestor(best.element, body);
    if (mainAncestor !== null) {
      const mainScore = scoreCandidate(mainAncestor);
      const mainGain = mainScore.score - bodyScore.score;
      const mainCoverage = bodyScore.textLength === 0 ? 1 : mainScore.textLength / bodyScore.textLength;
      if (
        mainGain >= MIN_SCORE_GAIN &&
        mainCoverage >= MIN_TEXT_COVERAGE &&
        hasSubstantiveSiblingContent(mainAncestor, best.element)
      ) {
        return {
          root: mainAncestor,
          confidence: round2(mainScore.score),
          reason: `${describe(mainScore)} · sibling-content`,
        };
      }
    }
  }
  const chosen = useBest ? best.score : bodyScore;
  return {
    root: useBest ? best.element : body,
    confidence: round2(chosen.score),
    // 只在**因为覆盖率**才退回整页时加这一段：分差不够是另一回事，写混了会误导诊断。
    reason: `${describe(chosen)}${enoughGain && !enoughCoverage ? ` · fallback:coverage ${coverage.toFixed(2)}` : ''}`,
  };
}
