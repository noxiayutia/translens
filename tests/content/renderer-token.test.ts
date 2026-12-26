/**
 * @vitest-environment jsdom
 *
 * T1 验收 2：行内 token 的**渲染端**结果。
 *
 * 钉的是三件事，缺一件就是 v0.1.0 那个缺陷的某个变体：
 * 1. 页面上**看不见**原来的 `<code>` 实例（它已经进了隐藏容器）——否则就是"双份可见"；
 * 2. 译文里**有**那个词（占位符被还原成了节点，不是被当正文显示出来）；
 * 3. 它出现的位置与 `{{1}}` 在源文本里的位置**偏差 ≤ 10% 段长**——否则就是"词在，但顺序又错了"。
 *
 * 断言"还是原来那个节点"用 `toBe` / `===`（vitest 对 DOM 节点走 `isEqualNode` 结构比较，
 * 同构节点是假通过，见 `tests/content/renderer.test.ts` 顶部的实测读数）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DomRenderer } from '../../src/content/renderer';
import { collectSegments } from '../../src/content/extractor';
import { tokenPlaceholder } from '../../src/content/inline-token';

const SOURCE = 'Call <code>useEffect</code> once per render.';

/** 宿主 Shadow DOM 里的正文文本。 */
function bodyTextOf(host: Element): string {
  return host.shadowRoot?.querySelector('.jy-body')?.textContent ?? '';
}

/**
 * 元素里**可见**的 `<code>` 实例：`textContent` 分不出可见性，藏起来的原文也在里面
 * （那正是「仅译文」模式的实现方式），所以按计算样式走一遍。
 */
function visibleCodes(root: Element): Element[] {
  const out: Element[] = [];
  const walk = (node: Element): void => {
    if (node.tagName === 'CODE') out.push(node);
    for (const child of Array.from(node.children)) {
      if (node.ownerDocument.defaultView?.getComputedStyle(child).display === 'none') continue;
      walk(child);
    }
  };
  for (const child of Array.from(root.children)) {
    if (root.ownerDocument.defaultView?.getComputedStyle(child).display === 'none') continue;
    walk(child);
  }
  return out;
}

function mountFixture(html: string): { root: HTMLElement; segments: ReturnType<typeof collectSegments> } {
  document.body.innerHTML = html;
  return { root: document.body, segments: collectSegments(document.body, { targetLang: 'zh-Hans' }) };
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('仅译文模式：占位符还原', () => {
  it('（验收 2）<p> 内可见的 <code> 为 0，译文里还原出这个词，且位置偏差 ≤ 10% 段长', () => {
    const { segments } = mountFixture(`<p>${SOURCE}</p>`);
    expect(segments).toHaveLength(1);
    const segment = segments[0];
    if (segment === undefined) throw new Error('没采到段落');

    const renderer = new DomRenderer(document, 'translated-only');
    // 译文 = 占位符原样带回（mock 的 token-echo 形态；真实模型照不照抄是另一件事，
    // 见应用版 T1 验收 3 的口径加注）。
    renderer.mount(segment, 'done', `调用 ${tokenPlaceholder(1)} 每次渲染。`);

    const paragraph = document.querySelector('p');
    if (paragraph === null) throw new Error('段落不见了');
    // ① 页面上不再有可见的 <code> 实例（原文连着 <code> 一起进了隐藏容器）。
    expect(visibleCodes(paragraph)).toHaveLength(0);
    // 译文宿主里的 token 节点：标签名与文本都回原样。
    const host = paragraph.querySelector('jy-translation');
    if (host === null) throw new Error('没有译文宿主');
    const token = host.shadowRoot?.querySelector('[data-jy-token]');
    expect(token?.tagName).toBe('CODE');
    expect(token?.textContent).toBe('useEffect');

    // ② 译文的可见文本里有那个词，且 ③ 位置偏差在 10% 段长以内。
    const rendered = bodyTextOf(host);
    expect(rendered).toContain('useEffect');
    const sourceIndex = segment.text.indexOf(tokenPlaceholder(1));
    const renderedIndex = rendered.indexOf('useEffect');
    expect(Math.abs(renderedIndex - sourceIndex) / segment.text.length).toBeLessThanOrEqual(0.1);
  });

  it('token 节点带 data-jy-root（增量轮不会把译文再翻一遍）', () => {
    const { segments } = mountFixture(`<p>${SOURCE}</p>`);
    const segment = segments[0];
    if (segment === undefined) throw new Error('没采到段落');
    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(segment, 'done', `调用 ${tokenPlaceholder(1)}`);

    const token = document.querySelector('jy-translation')?.shadowRoot?.querySelector('[data-jy-token]');
    expect(token?.hasAttribute('data-jy-root')).toBe(true);
  });

  it('还原之后 outerHTML 与翻译前逐字节相同', () => {
    // 比对基准是**采集之前**的 HTML：采集本身就会写下 `data-jy-id` / `data-jy-translated`
    // （那是它的已知副作用），而 `restore()` 会把这些标记一并清掉——拿采集之后的快照比
    // 等于断言"还原之后标记还在"。
    const html = `<p>${SOURCE}</p>`;
    const { segments } = mountFixture(html);
    const segment = segments[0];
    if (segment === undefined) throw new Error('没采到段落');

    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(segment, 'done', `调用 ${tokenPlaceholder(1)}`);
    expect(document.body.innerHTML).not.toBe(html);

    renderer.restore();
    expect(document.body.innerHTML).toBe(html);
  });

  it('双语模式同样还原（否则译文里会露出一个裸的 {{1}}）', () => {
    const { segments } = mountFixture(`<p>${SOURCE}</p>`);
    const segment = segments[0];
    if (segment === undefined) throw new Error('没采到段落');
    const renderer = new DomRenderer(document, 'bilingual');
    renderer.mount(segment, 'done', `调用 ${tokenPlaceholder(1)}`);

    const rendered = bodyTextOf(document.querySelector('jy-translation') as Element);
    expect(rendered).not.toContain('{{1}}');
    expect(rendered).toContain('useEffect');
  });
});

describe('占位符对不上时：F1 整段零改动（已拍板）', () => {
  /**
   * 回退**行为**已按 F1 落地：**整段零改动**（不建宿主、不搬节点、不写缓存、不抛错、
   * 不重试，`tokenFallback` +1，该段保持原文可见）。
   *
   * 这里钉的是三件与 F1 并存的事：① 不抛错；② 计数能被读出来（那个数是"要不要换
   * 占位符协议"的判据，回退率 > 5% 换协议）；③ 页面上没有留下任何插件痕迹。
   * 零改动那四条硬断言在 `tests/content/renderer-token-fallback.test.ts`（验收 4 / 8）。
   */
  it('占位符被吞掉时不抛错，且 tokenFallback 记到这一段', () => {
    const { segments } = mountFixture(`<p>${SOURCE}</p>`);
    const segment = segments[0];
    if (segment === undefined) throw new Error('没采到段落');
    const renderer = new DomRenderer(document, 'translated-only');
    const onError = vi.fn();
    window.addEventListener('error', onError);

    expect(() => renderer.mount(segment, 'done', '调用一次渲染。')).not.toThrow();
    expect(onError).not.toHaveBeenCalled();
    expect(renderer.tokenFallback).toBe(1);
    // F1：一段都没上屏——页面上不留下任何插件节点，原文照旧可见。
    expect(document.querySelector('jy-translation')).toBeNull();
    expect(document.querySelectorAll('[data-jy-root]')).toHaveLength(0);
    // 同一段重复渲染不重复计数：这个数是"回退了多少**段**"。
    renderer.update(segment.id, '调用一次渲染。');
    expect(renderer.tokenFallback).toBe(1);
  });

  it('占位符被改写（{{ 1 }}）同样记数，且不会还原出节点', () => {
    const { segments } = mountFixture(`<p>${SOURCE}</p>`);
    const segment = segments[0];
    if (segment === undefined) throw new Error('没采到段落');
    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(segment, 'done', '调用 {{ 1 }} 每次渲染。');

    expect(renderer.tokenFallback).toBe(1);
    expect(
      document.querySelector('jy-translation')?.shadowRoot?.querySelectorAll('[data-jy-token]').length ?? 0,
    ).toBe(0);
  });
});
