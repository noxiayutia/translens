/**
 * 页面级进度条。它存在的唯一理由：几百段的页面上，「翻译中…」/「排队中…」的占位文本
 * 不告诉用户总共多少段、现在到哪儿了（真机读数见 `docs/qa/2026-09-23-p0-throttle-readings.md`）。
 *
 * 进度条挂在 Shadow DOM 里：宿主页面 CSS 进不来，样式全部收在 `PROGRESS_CSS` 中。
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearProgress,
  createRoundProgress,
  showProgress,
  PROGRESS_ELEMENT_ID,
} from '../../src/content/progress';
import { getProgressSharedSheet, PROGRESS_CSS, resetSharedSheets } from '../../src/content/styles';

const find = () => document.getElementById(PROGRESS_ELEMENT_ID);
const box = () => find()?.shadowRoot?.querySelector<HTMLElement>('.jy-progress-box') ?? null;
const boxText = () => box()?.textContent ?? null;

/** jsdom 没有 `adoptedStyleSheets` 落点，这里补一个来测共享表分支（同 renderer 的测试）。 */
const sheetsByRoot = new WeakMap<ShadowRoot, unknown[]>();

function installAdoptedStyleSheets(): void {
  Object.defineProperty(ShadowRoot.prototype, 'adoptedStyleSheets', {
    configurable: true,
    get(this: ShadowRoot): unknown[] {
      return sheetsByRoot.get(this) ?? [];
    },
    set(this: ShadowRoot, value: unknown[]): void {
      sheetsByRoot.set(this, value);
    },
  });
}

function removeAdoptedStyleSheets(): void {
  delete (ShadowRoot.prototype as unknown as Record<string, unknown>).adoptedStyleSheets;
}

let constructions = 0;
const replaced: string[] = [];

class CountingSheet {
  cssText = '';
  constructor() {
    constructions += 1;
  }
  replaceSync(text: string): void {
    this.cssText = text;
    replaced.push(text);
  }
}

function adopted(host: Element | null): unknown {
  return (host?.shadowRoot as unknown as { adoptedStyleSheets?: unknown[] } | null)?.adoptedStyleSheets?.[0];
}

describe('页面级翻译进度', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    document.documentElement.querySelectorAll(`#${PROGRESS_ELEMENT_ID}`).forEach((n) => n.remove());
    resetSharedSheets(document);
    constructions = 0;
    replaced.length = 0;
  });

  afterEach(() => {
    removeAdoptedStyleSheets();
    vi.unstubAllGlobals();
  });

  it('第一次显示就建出 Shadow DOM 宿主，文案是「已译 n/m 段」', () => {
    showProgress(document, 12, 40);
    const host = find();
    expect(host).not.toBeNull();
    expect(host?.shadowRoot).not.toBeNull();
    expect(host?.shadowRoot?.mode).toBe('open');
    expect(boxText()).toBe('已译 12/40 段');
    // 文本只写在 Shadow DOM 内部，宿主自身不带文本、也不带内联样式。
    expect(host?.textContent).toBe('');
    expect(host?.getAttribute('style')).toBeNull();
  });

  /** 每批都建一个新节点的话，一个 40 批的页面会在 documentElement 上堆 40 个浮层。 */
  it('重复更新是就地改文本，复用宿主与内部文本节点，不堆节点', () => {
    showProgress(document, 1, 40);
    const host = find();
    const textNode = box()?.firstChild;
    showProgress(document, 2, 40);
    showProgress(document, 3, 40);
    expect(document.querySelectorAll(`#${PROGRESS_ELEMENT_ID}`)).toHaveLength(1);
    expect(find()).toBe(host);
    expect(box()?.firstChild).toBe(textNode);
    expect(boxText()).toBe('已译 3/40 段');
  });

  /**
   * 进度条挂在 documentElement 上，必须被采集端与观察者一票否决——
   * 否则它自己会被下一轮翻译，或被自己的 MutationObserver 当成页面变动。
   */
  it('带 data-jy-root：插件自己的浮层不参与采集与增量', () => {
    showProgress(document, 1, 2);
    expect(find()?.hasAttribute('data-jy-root')).toBe(true);
  });

  /**
   * 标签写的是「已译」，失败的那几段就不在分子里——混进去会让页面说出一句
   * 与事实差一点的话（「已译 105/215 段」里有 5 段其实没译出来）。
   */
  it('失败不混进「已译」，另起一段露出来；没有失败时不显示后半句', () => {
    showProgress(document, 100, 215, 5);
    expect(boxText()).toBe('已译 100/215 段 · 失败 5');
    showProgress(document, 100, 215, 0);
    expect(boxText()).toBe('已译 100/215 段');
  });

  it('文本走 textContent（纯文本节点），不解析 HTML', () => {
    showProgress(document, 1, 2);
    const container = box();
    expect(container?.childElementCount).toBe(0);
    expect(container?.childNodes).toHaveLength(1);
    expect(container?.firstChild?.nodeType).toBe(Node.TEXT_NODE);
    expect(container?.innerHTML).toBe('已译 1/2 段');
  });

  it('clear 之后节点消失，再显示可以重新建', () => {
    showProgress(document, 5, 5);
    clearProgress(document);
    expect(find()).toBeNull();
    showProgress(document, 1, 9);
    expect(find()?.shadowRoot?.mode).toBe('open');
    expect(boxText()).toBe('已译 1/9 段');
  });

  /** 读屏每批被播报一次会淹掉用户；这条钉住"它只是给人眼看的"这个决定。 */
  it('不带 aria-live：进度不是给读屏的状态公告', () => {
    showProgress(document, 1, 2);
    expect(find()?.getAttribute('aria-live')).toBeNull();
    expect(box()?.getAttribute('aria-live')).toBeNull();
  });

  it('样式隔离：PROGRESS_CSS 显式声明 all: initial / fixed 定位 / z-index / :host([hidden])', () => {
    expect(PROGRESS_CSS).toContain(':host');
    expect(PROGRESS_CSS).toMatch(/:host\s*\{[^}]*all:\s*initial/);
    expect(PROGRESS_CSS).toMatch(/:host\s*\{[^}]*position:\s*fixed/);
    expect(PROGRESS_CSS).toMatch(/:host\s*\{[^}]*z-index:\s*2147483646/);
    expect(PROGRESS_CSS).toMatch(/:host\s*\{[^}]*pointer-events:\s*none/);
    expect(PROGRESS_CSS).toMatch(/:host\(\[hidden\]\)\s*\{\s*display:\s*none\s*!important;\s*\}/);
    expect(PROGRESS_CSS).toMatch(/\.jy-progress-box\s*\{[^}]*all:\s*initial/);
    expect(PROGRESS_CSS).toMatch(/\.jy-progress-box\s*\{[^}]*white-space:\s*nowrap/);
  });

  it('不支持构造式样式表时退回 <style>，内容为 PROGRESS_CSS', () => {
    removeAdoptedStyleSheets();
    showProgress(document, 1, 2);
    const style = find()?.shadowRoot?.querySelector('style');
    expect(style).not.toBeNull();
    expect(style?.textContent).toBe(PROGRESS_CSS);
    expect(adopted(find())).toBeUndefined();
  });

  it('支持构造式样式表时复用共享表，每个 document 只构造一次', () => {
    vi.stubGlobal('CSSStyleSheet', CountingSheet);
    installAdoptedStyleSheets();

    showProgress(document, 1, 4);
    const first = adopted(find());
    expect(first).toBeInstanceOf(CountingSheet);
    expect((first as CountingSheet).cssText).toBe(PROGRESS_CSS);
    expect(constructions).toBe(1);
    expect(replaced).toEqual([PROGRESS_CSS]);
    expect(find()?.shadowRoot?.querySelector('style')).toBeNull();
    expect(adopted(find())).toBe(getProgressSharedSheet(document));

    clearProgress(document);
    showProgress(document, 2, 4);
    expect(adopted(find())).toBe(first);
    expect(constructions).toBe(1);

    resetSharedSheets(document);
    clearProgress(document);
    showProgress(document, 3, 4);
    expect(adopted(find())).not.toBe(first);
    expect(constructions).toBe(2);
  });

  describe('createRoundProgress 懒加载批次进度', () => {
    it('skip 收缩总数、update 累计成功与失败，失败不混进分子', () => {
      const progress = createRoundProgress(document, 4);
      expect(boxText()).toBe('已译 0/4 段');

      progress.skip(1);
      expect(boxText()).toBe('已译 0/3 段');

      progress.update([{ id: 'a' }], new Set(['a']), new Set());
      expect(boxText()).toBe('已译 1/3 段');

      progress.update([{ id: 'b' }], new Set(), new Set(['b']));
      expect(boxText()).toBe('已译 1/3 段 · 失败 1');

      // 补译成功：失败清零、分子只加 1。
      progress.update([{ id: 'b' }], new Set(['b']), new Set());
      expect(boxText()).toBe('已译 2/3 段');
    });

    it('skip(0) 不重绘；总数归零自动 clearProgress 收起', () => {
      const progress = createRoundProgress(document, 2);
      const host = find();
      progress.skip(0);
      expect(find()).toBe(host);

      progress.skip(2);
      expect(find()).toBeNull();
      expect(boxText()).toBeNull();
    });
  });
});
