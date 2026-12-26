/**
 * @vitest-environment jsdom
 *
 * T1 验收 4 / 验收 8：**F1 · 整段零改动**（已拍板）。
 *
 * 占位符数或编号对不上时，这一段必须与翻译前**逐字节相同**：不建宿主、不藏原文、
 * 不搬节点、不打 `data-jy-translated`、不抛错、不重试；`tokenFallback` 按段 +1。
 *
 * 为什么是这四条断言（缺一条就能蒙混过关）：
 * 1. **不建宿主**（`[data-jy-root]` 数 = 0）——建了宿主就已经改动了页面；
 * 2. **`<code>` 原位**（`parentNode === <p>` + `nextSibling` 以 `" once per render."` 开头）——
 *    这条盯的是 v0.1.0 那个缺陷本身：标识符被甩到句末。**搬动过再搬回来也不算过**，
 *    所以看的是"它还在不在原来的兄弟位置上"，不是"它还在不在 `<p>` 里"；
 * 3. **可见文本 === 原文**——用户看到的必须一个字都没变（不是"变了但我们不显示"）；
 * 4. **`restore()` 逐字节相同**——零改动是可逆的，不是"看起来没变"。
 *
 * 喂进去的译文是 `.qa/mock-engine.mjs` 那两个模式的**输出形状**（`译·` 前缀照抄）：
 * - `drop-token`：把 `{{n}}` 删掉；
 * - `mangle-token`：奇数号 → `{{ n }}`，偶数号 → `[n]`。
 * 它们是"模型没照抄占位符"的两种真形态，不是编造的输入。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DomRenderer } from '../../src/content/renderer';
import { collectSegments } from '../../src/content/extractor';
import { planTokenized, renderTokenized } from '../../src/content/inline-token';

const SOURCE = 'Call <code>useEffect</code> once per render.';
/** 采集会写下 `data-jy-id`（已知副作用），`restore()` 会连它一起清掉——基准取采集前的字面量。 */
const SOURCE_HTML = `<p>${SOURCE}</p>`;

/** 元素内的**可见**文本：`textContent` 分不出可见性（藏起来的原文也在里面）。 */
function visibleText(root: Element): string {
  let out = '';
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.nodeValue ?? '';
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as Element;
    if (element.ownerDocument.defaultView?.getComputedStyle(element).display === 'none') return;
    for (const child of Array.from(element.childNodes)) walk(child);
  };
  for (const child of Array.from(root.childNodes)) walk(child);
  return out;
}

function mountFixture(html: string): { segments: ReturnType<typeof collectSegments> } {
  document.body.innerHTML = html;
  return { segments: collectSegments(document.body, { targetLang: 'zh-Hans' }) };
}

/** 取唯一的那一段（断言了长度，调用点不必再判空）。 */
function oneSegment(html: string, index = 0) {
  const { segments } = mountFixture(html);
  expect(segments.length).toBeGreaterThan(index);
  const segment = segments[index];
  if (segment === undefined) throw new Error('没采到段落');
  return segment;
}

/**
 * F1 的四条断言，验收 4 与验收 8 共用。
 *
 * 抽成函数而不是抄两遍：两份断言一旦各自演化，"回退分支是否零改动"就有了两套判据，
 * 那正是本文件要防的事。
 */
function assertZeroChange(paragraph: Element, renderer: DomRenderer, originalHtml: string): void {
  // ① 没有宿主、没有任何插件节点（不建 host 是 F1 的第一条）。
  expect(document.querySelector('jy-translation')).toBeNull();
  expect(paragraph.querySelectorAll('[data-jy-root]')).toHaveLength(0);
  expect(paragraph.querySelectorAll('[data-jy-originals]')).toHaveLength(0);
  // 也没被打上"已翻译"标记：留着它，这一段在增量轮与重扫里都会被采集端跳过。
  expect(paragraph.hasAttribute('data-jy-translated')).toBe(false);

  // ② `<code>` 原位：父节点还是 `<p>`，后面的兄弟文本还是原来那一句的后半截。
  const code = paragraph.querySelector('code');
  if (code === null) throw new Error('<code> 不见了');
  expect(code.parentNode).toBe(paragraph);
  expect((code.nextSibling?.nodeValue ?? '').startsWith(' once per render.')).toBe(true);

  // ③ 可见文本与原文逐字相同。
  expect(visibleText(paragraph)).toBe('Call useEffect once per render.');

  // ④ 零改动是可逆的：`restore()` 之后 outerHTML 与翻译前逐字节相同。
  renderer.restore();
  expect(document.body.innerHTML).toBe(originalHtml);
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('（验收 4）drop-token：译文不含占位符 ⇒ 整段零改动', () => {
  it('不建宿主、<code> 原位、可见文本不变、restore() 逐字节相同', () => {
    const segment = oneSegment(SOURCE_HTML);
    const renderer = new DomRenderer(document, 'translated-only');

    // mock 的 drop-token 输出形状：`译·` + 删掉占位符的原文。
    renderer.mount(segment, 'done', '译·Call once per render.');

    const paragraph = document.querySelector('p');
    if (paragraph === null) throw new Error('段落不见了');
    assertZeroChange(paragraph, renderer, SOURCE_HTML);
  });

  it('tokenFallback = 1，且不抛错、不触发重试回调', () => {
    const segment = oneSegment(SOURCE_HTML);
    const onRetry = vi.fn();
    const renderer = new DomRenderer(document, 'translated-only', onRetry);
    const onError = vi.fn();
    window.addEventListener('error', onError);

    expect(() => renderer.mount(segment, 'done', '译·Call once per render.')).not.toThrow();
    expect(renderer.tokenFallback).toBe(1);
    expect(onRetry).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    window.removeEventListener('error', onError);
  });

  it('真实链路（先排队建宿主、后落地译文）：判定失败时把宿主撤掉、原文搬回原位', () => {
    const segment = oneSegment(SOURCE_HTML);
    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(segment, 'queued');
    // 排队态已经把原文藏进隐藏容器了——这正是"判定必须前移"的反面证据。
    expect(document.querySelector('jy-translation')).not.toBeNull();

    renderer.update(segment.id, '译·Call once per render.');

    const paragraph = document.querySelector('p');
    if (paragraph === null) throw new Error('段落不见了');
    // 撤回到翻译前：宿主没了、原文回到原位、可见文本不变。
    expect(document.querySelector('jy-translation')).toBeNull();
    expect(visibleText(paragraph)).toBe('Call useEffect once per render.');
    expect(paragraph.querySelectorAll('[data-jy-root]')).toHaveLength(0);
    renderer.restore();
    expect(document.body.innerHTML).toBe(SOURCE_HTML);
  });

  it('`renderTokenized()` 对失败段返回 null，且一个节点都没写', () => {
    const segment = oneSegment(SOURCE_HTML);
    const tokens = segment.tokens;
    if (tokens === undefined) throw new Error('这段没有 token，用例前提不成立');

    const body = document.createElement('div');
    // 先塞一个哨兵节点：返回 null 时它必须还在（证明"没写"不是"清空了"）。
    body.append(document.createTextNode('sentinel'));
    expect(renderTokenized(body, document, '译·Call once per render.', tokens)).toBeNull();
    expect(body.childNodes).toHaveLength(1);
    expect(body.textContent).toBe('sentinel');
  });

  it('预检用的 `planTokenized()` 与落盘用的 `renderTokenized()` 对同一输入给同一个答案', () => {
    const segment = oneSegment(SOURCE_HTML);
    const tokens = segment.tokens ?? [];
    // 预检判"不能还原" ⇒ 落盘也必须判"不能还原"，否则 F1 会出现"预检拦下、落盘照写"的分叉。
    expect(planTokenized('译·Call once per render.', tokens)).toBeNull();
    expect(renderTokenized(document.createElement('div'), document, '译·Call once per render.', tokens)).toBeNull();
  });
});

describe('（验收 8）mangle-token：占位符被改写 ⇒ 同样整段零改动', () => {
  it('`{{ 1 }}`（加空格）→ 四条断言全过', () => {
    const segment = oneSegment(SOURCE_HTML);
    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(segment, 'done', '译·Call {{ 1 }} once per render.');

    const paragraph = document.querySelector('p');
    if (paragraph === null) throw new Error('段落不见了');
    assertZeroChange(paragraph, renderer, SOURCE_HTML);
  });

  it('`[1]`（换括号族）→ 四条断言全过', () => {
    const segment = oneSegment(SOURCE_HTML);
    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(segment, 'done', '译·Call [1] once per render.');

    const paragraph = document.querySelector('p');
    if (paragraph === null) throw new Error('段落不见了');
    assertZeroChange(paragraph, renderer, SOURCE_HTML);
  });

  it('两个 token 时改掉其中一个（`{{ 1 }}` + `[2]`）也算对不上', () => {
    const html = '<p>Call <code>useEffect</code> and <code>useLayoutEffect</code> now</p>';
    const segment = oneSegment(html);
    expect(segment.tokens).toHaveLength(2);
    const renderer = new DomRenderer(document, 'translated-only');
    // 只改掉第 2 个：占位符"数量"没变，但编号对不上 ⇒ 同样零改动。
    renderer.mount(segment, 'done', '译·Call {{1}} and [2] now');

    const paragraph = document.querySelector('p');
    if (paragraph === null) throw new Error('段落不见了');
    expect(document.querySelector('jy-translation')).toBeNull();
    expect(paragraph.querySelectorAll('[data-jy-root]')).toHaveLength(0);
    expect(visibleText(paragraph)).toBe('Call useEffect and useLayoutEffect now');
  });

  it('双语模式同样零改动（不建宿主，不会露出一个裸的 {{ 1 }}）', () => {
    const segment = oneSegment(SOURCE_HTML);
    const renderer = new DomRenderer(document, 'bilingual');
    renderer.mount(segment, 'done', '译·Call {{ 1 }} once per render.');

    expect(document.querySelector('jy-translation')).toBeNull();
    expect(renderer.tokenFallback).toBe(1);
    expect(visibleText(document.body)).toBe('Call useEffect once per render.');
  });
});

describe('F1 回退 → 通知接线层删掉这一段的缓存条目（CACHE_DELETE）', () => {
  /**
   * 渲染器**不自己删缓存**（它不碰缓存、不发消息），只把"这一段判定为回退"报出去一次：
   * 缓存键是后台当初算的、由 `TRANSLATE_TEXTS` 的响应带回来的，渲染器连它长什么样都不知道。
   * 接线那一半（`index.ts` 的 `dropCacheForSegment` + 后台的 `CACHE_DELETE`）见
   * `tests/background/cache-delete.test.ts`。
   *
   * 为什么必须删：后台认为那次调用是成功的，坏译文已经进了缓存。不删 ⇒ 下一次命中同 key
   * ⇒ 又回退 ⇒ **这一段永久不翻**，每一轮还白跑一次请求。
   */
  it('（验收 4）回退段回调一次并带上段 id；成功段与无 token 段零次', () => {
    const onTokenFallback = vi.fn();
    const renderer = new DomRenderer(document, 'translated-only', undefined, onTokenFallback);

    // ① 回退段：回调一次，参数是这一段的 id。
    const bad = oneSegment(SOURCE_HTML);
    renderer.mount(bad, 'done', '译·Call once per render.');
    expect(onTokenFallback).toHaveBeenCalledTimes(1);
    expect(onTokenFallback).toHaveBeenCalledWith(bad.id);
    expect(renderer.tokenFallback).toBe(1);

    // ② 成功段（占位符照抄）：一次都不回调。
    onTokenFallback.mockClear();
    const good = oneSegment('<p>Call <code>useState</code> once</p>');
    renderer.mount(good, 'done', '译·Call {{1}} once');
    expect(onTokenFallback).not.toHaveBeenCalled();

    // ③ 无 token 的段：压根不进回退判定，同样零次。
    onTokenFallback.mockClear();
    const plain = oneSegment('<p>A plain paragraph</p>');
    expect(plain.tokens).toBeUndefined();
    renderer.mount(plain, 'done', '译·A plain paragraph');
    expect(onTokenFallback).not.toHaveBeenCalled();

    // ④ 同一段重复落地只回调一次：缓存也只该删一次（后台那条是幂等的，但重复发是白跑）。
    onTokenFallback.mockClear();
    renderer.mount(bad, 'done', '译·Call once per render.');
    renderer.update(bad.id, '译·Call once per render.');
    expect(onTokenFallback).not.toHaveBeenCalled();
    expect(renderer.tokenFallback).toBe(1);
  });
});

describe('tokenFallback 计数：按段去重，两段回退 = 2', () => {
  it('同一 renderer 上一段 drop、一段 mangle ⇒ 计数 2，两段都零改动', () => {
    const { segments } = mountFixture(`<p>${SOURCE}</p><p>Press <kbd>Ctrl</kbd> to copy</p>`);
    expect(segments).toHaveLength(2);
    const [first, second] = segments;
    if (first === undefined || second === undefined) throw new Error('没采到段落');
    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(first, 'done', '译·Call once per render.');
    renderer.mount(second, 'done', '译·Press {{ 1 }} to copy');

    expect(renderer.tokenFallback).toBe(2);
    expect(document.querySelectorAll('jy-translation')).toHaveLength(0);
    expect(document.querySelectorAll('[data-jy-root]')).toHaveLength(0);
    expect(visibleText(document.body)).toBe('Call useEffect once per render.Press Ctrl to copy');
  });

  it('同一段重复落地不重复计数（这个数是"回退了多少段"，不是"回退了多少次"）', () => {
    const segment = oneSegment(SOURCE_HTML);
    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(segment, 'done', '译·Call once per render.');
    renderer.mount(segment, 'done', '译·Call once per render.');
    renderer.update(segment.id, '译·Call once per render.');
    expect(renderer.tokenFallback).toBe(1);
  });

  it('回退之后再来一次**好**译文：照常还原（token 快照不能因为回退被删掉）', () => {
    const segment = oneSegment(SOURCE_HTML);
    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(segment, 'queued');
    renderer.update(segment.id, '译·Call once per render.');
    expect(renderer.tokenFallback).toBe(1);
    expect(document.querySelector('jy-translation')).toBeNull();

    // 重试拿到照抄占位符的译文 → 正常上屏，占位符还原成节点（不是字面 `{{1}}`）。
    renderer.mount(segment, 'done', '译·Call {{1}} once per render.');
    const host = document.querySelector('jy-translation');
    expect(host).not.toBeNull();
    const body = host?.shadowRoot?.querySelector('.jy-body');
    expect(body?.textContent ?? '').not.toContain('{{1}}');
    expect(body?.querySelector('[data-jy-token]')?.textContent).toBe('useEffect');
  });
});
