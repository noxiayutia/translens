/**
 * @vitest-environment jsdom
 *
 * T2 验收 3①：**共享样式表** —— 每个 document、每种模式只解析一次 CSS。
 *
 * 旧行为是 `createHost()` 给**每个**宿主插一份 `<style>`：600 段页面 = 600 次 CSS 解析，
 * 全压在用户按完 Alt+W 的那一个任务里。共享之后宿主只是 `adoptedStyleSheets` 里多一个引用。
 *
 * 三条判据，缺一条就能蒙混过关：
 * 1. **构造次数 = 1**（每 document 每模式）—— 用一个计数的 `CSSStyleSheet` 替身读它，
 *    而不是数 `<style>` 节点（共享生效时页面上根本没有 `<style>`，那是判据 3 的事）；
 * 2. **每个宿主用的是同一个实例**（`toBe`，不是 `toEqual`）—— 结构相等看不出"又造了一份"；
 * 3. **共享是优化不是前提** —— 环境不支持 `adoptedStyleSheets`（jsdom 就是）时必须退回
 *    每个宿主一份 `<style>`，内容与模式对应。绝不因为要优化而挂不上译文。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DomRenderer } from '../../src/content/renderer';
import {
  getSharedSheet,
  resetSharedSheets,
  TRANSLATION_CSS,
  TRANSLATION_INLINE_CSS,
} from '../../src/content/styles';
import type { ExtractedSegment } from '../../src/content/extractor';

/**
 * jsdom 没有构造式样式表的落点（`adoptedStyleSheets`），但**有** `CSSStyleSheet` 构造器。
 * 前者必须自己补一个落点，否则被测代码走的是"不支持 ⇒ 退回 `<style>`"那条分支，
 * 共享这一半就测不到。
 */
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

/** 计数替身：构造一次 = 解析一次。`replaceSync` 的入参记下来，用来核对模式没串。 */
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

function paragraph(index: number, text: string): ExtractedSegment {
  const element = document.createElement('p');
  element.textContent = text;
  document.body.append(element);
  return { id: `jy-${index}`, text, order: index, element, anchor: { kind: 'auto' } };
}

function hosts(): Element[] {
  return Array.from(document.querySelectorAll('jy-translation'));
}

/** 宿主 shadow 上被 adopt 的那一份表（没有落点时是 undefined）。 */
function adopted(host: Element): unknown {
  return (host.shadowRoot as unknown as { adoptedStyleSheets?: unknown[] } | null)?.adoptedStyleSheets?.[0];
}

beforeEach(() => {
  document.body.innerHTML = '';
  resetSharedSheets(document);
  constructions = 0;
  replaced.length = 0;
  vi.stubGlobal('CSSStyleSheet', CountingSheet);
  installAdoptedStyleSheets();
});

afterEach(() => {
  removeAdoptedStyleSheets();
  vi.unstubAllGlobals();
});

describe('getSharedSheet：每 document、每种模式一份', () => {
  it('同模式重复取返回**同一个**实例，只构造一次', () => {
    const first = getSharedSheet(document, 'bilingual');
    const second = getSharedSheet(document, 'bilingual');
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(constructions).toBe(1);
    // 解析的是双语那一份：区分性样式（看得出这是译文）。
    expect(replaced).toEqual([TRANSLATION_CSS]);
  });

  it('换模式另起一份（两种模式的诉求相反，共用一份会互相破坏）', () => {
    const bilingual = getSharedSheet(document, 'bilingual');
    const inline = getSharedSheet(document, 'translated-only');
    expect(inline).not.toBe(bilingual);
    expect(constructions).toBe(2);
    expect(replaced).toEqual([TRANSLATION_CSS, TRANSLATION_INLINE_CSS]);
  });

  it('resetSharedSheets 之后重新构造（模拟新文档 / 重来一次）', () => {
    const first = getSharedSheet(document, 'bilingual');
    resetSharedSheets(document);
    const second = getSharedSheet(document, 'bilingual');
    expect(second).not.toBe(first);
    expect(constructions).toBe(2);
  });
});

describe('（验收 3①）renderer 挂 3 段：只构造一次，且每个宿主用的是同一个实例', () => {
  it('双语模式：构造 1 次、3 个宿主共享同一个表、shadow 里没有 <style>', () => {
    const renderer = new DomRenderer(document, 'bilingual');
    const segments = [paragraph(0, 'Hello world'), paragraph(1, 'Second paragraph'), paragraph(2, 'Third paragraph')];
    for (const segment of segments) renderer.mount(segment, 'pending');

    expect(hosts()).toHaveLength(3);
    expect(constructions).toBe(1);

    const shared = adopted(hosts()[0] as Element);
    expect(shared).toBeDefined();
    for (const host of hosts()) {
      // 身份比较：`toEqual` 对同构对象是结构比较，"又造了一份"会假通过。
      expect(adopted(host)).toBe(shared);
      expect(host.shadowRoot?.querySelectorAll('style')).toHaveLength(0);
    }
  });

  it('同一个 document 上再开一个 renderer：仍然只构造一次（跨 renderer 共享）', () => {
    const first = new DomRenderer(document, 'bilingual');
    first.mount(paragraph(0, 'Hello world'), 'pending');
    const second = new DomRenderer(document, 'bilingual');
    second.mount(paragraph(1, 'Another paragraph'), 'pending');

    expect(hosts()).toHaveLength(2);
    expect(constructions).toBe(1);
    expect(adopted(hosts()[0] as Element)).toBe(adopted(hosts()[1] as Element));
  });

  it('仅译文模式的 renderer 拿到的是另一份（样式透明那一份）', () => {
    new DomRenderer(document, 'bilingual').mount(paragraph(0, 'Hello world'), 'pending');
    new DomRenderer(document, 'translated-only').mount(paragraph(1, 'Second one'), 'pending');

    expect(constructions).toBe(2);
    expect(replaced).toEqual([TRANSLATION_CSS, TRANSLATION_INLINE_CSS]);
    expect(adopted(hosts()[0] as Element)).not.toBe(adopted(hosts()[1] as Element));
  });
});

describe('共享是优化不是前提：拿不到 adoptedStyleSheets 就退回 <style>', () => {
  it('jsdom（无落点）⇒ 每个宿主一份 <style>，内容与模式对应', () => {
    removeAdoptedStyleSheets();
    const renderer = new DomRenderer(document, 'bilingual');
    renderer.mount(paragraph(0, 'Hello world'), 'pending');
    renderer.mount(paragraph(1, 'Second paragraph'), 'pending');

    expect(hosts()).toHaveLength(2);
    for (const host of hosts()) {
      const style = host.shadowRoot?.querySelector('style');
      expect(style).not.toBeNull();
      expect(style?.textContent).toBe(TRANSLATION_CSS);
    }
  });
});
