/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSelectionTranslator, type SelectionController } from '../../src/content/selection';
import {
  extractSelectionContext,
  MAX_CONTEXT_CHARS,
  MAX_SELECTION_CHARS,
} from '../../src/content/selection-context';
import { hideTooltip } from '../../src/content/tooltip';
import type { InlineOptions, InlineTranslation } from '../../src/content/inline-types';
import { dispatchTrusted } from '../helpers/trusted-events';

const originalGetSelection = window.getSelection;
const live: SelectionController[] = [];

function rangeOf(startNode: Node, startOffset: number, endNode: Node, endOffset: number): Range {
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  return range;
}

function textOf(selector: string): Text {
  const element = document.querySelector(selector);
  const node = element?.firstChild;
  if (!(node instanceof Text)) throw new Error(`没有找到 ${selector} 的文本节点`);
  return node;
}

function offsetOfOccurrence(text: Text, word: string, occurrence: number): number {
  let from = 0;
  let index = -1;
  for (let i = 0; i <= occurrence; i += 1) {
    index = text.data.indexOf(word, from);
    if (index < 0) throw new Error(`文本里找不到第 ${occurrence + 1} 个 ${word}`);
    from = index + word.length;
  }
  return index;
}

function selectOccurrence(text: Text, word: string, occurrence = 0): Range {
  const start = offsetOfOccurrence(text, word, occurrence);
  return rangeOf(text, start, text, start + word.length);
}

function withRect(range: Range): Range {
  Object.defineProperty(range, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      top: 120,
      left: 340,
      right: 440,
      bottom: 136,
      width: 100,
      height: 16,
      x: 340,
      y: 120,
      toJSON: () => ({}),
    }),
  });
  return range;
}

function mockSelectionWithRange(range: Range, rawText: string): void {
  Object.defineProperty(window, 'getSelection', {
    configurable: true,
    writable: true,
    value: () => ({
      rangeCount: 1,
      toString: () => rawText,
      anchorNode: range.startContainer,
      focusNode: range.endContainer,
      getRangeAt: () => range,
    }),
  });
}

function mockSelectionNull(): void {
  Object.defineProperty(window, 'getSelection', {
    configurable: true,
    writable: true,
    value: () => null,
  });
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function bubble(): HTMLElement | null {
  return document.querySelector('[data-jy-tooltip]');
}

function hoverChip(): void {
  const node = bubble();
  if (node === null) throw new Error('没有先出现小气泡');
  dispatchTrusted(node, new MouseEvent('pointerenter'));
  dispatchTrusted(node, new MouseEvent('pointermove'));
}

function captureTranslator(): { translate: (text: string, options?: InlineOptions) => Promise<InlineTranslation>; calls: Array<{ text: string; options?: InlineOptions }> } {
  const calls: Array<{ text: string; options?: InlineOptions }> = [];
  return {
    calls,
    translate: (text, options) => {
      calls.push({ text, options });
      return Promise.resolve({ ok: true, text: `译:${text}` });
    },
  };
}

function givenSelection(
  translate: (text: string, options?: InlineOptions) => Promise<InlineTranslation>,
  hoverDelayMs = 0,
): SelectionController {
  const controller = createSelectionTranslator({ translate, hoverDelayMs });
  controller.enable();
  live.push(controller);
  return controller;
}

beforeEach(() => {
  document.body.innerHTML = '';
  mockSelectionNull();
});

afterEach(() => {
  for (const controller of live.splice(0)) controller.disable();
  hideTooltip();
  for (const node of Array.from(document.querySelectorAll('[data-jy-root]'))) node.remove();
  Object.defineProperty(window, 'getSelection', {
    configurable: true,
    writable: true,
    value: originalGetSelection,
  });
  vi.unstubAllGlobals();
});

describe('extractSelectionContext：真实 Range 边界', () => {
  it('保留软件名称、版本和文件名中的点', () => {
    document.body.innerHTML = '<p id="s">Before. For Node.js v1.2 fork this repo per README.md. After.</p>';
    expect(extractSelectionContext(selectOccurrence(textOf('#s'), 'fork'))).toBe(
      'For Node.js v1.2 fork this repo per README.md.',
    );
  });

  it('排除隐藏文本、表单值和嵌套列表', () => {
    document.body.innerHTML = '<li id="s">Please fork<span style="display:none">draft</span><textarea>private</textarea>this repo<ul><li>other</li></ul></li>';
    expect(extractSelectionContext(selectOccurrence(textOf('#s'), 'fork'))).toBe('Please fork this repo');
  });

  it('超长原句的窗口不切开 emoji', () => {
    // 窗口两侧落进 emoji 序列里，同时窗口内保留真实上下文词避免被判成冗余。
    document.body.innerHTML = '<p id="s">' + '😀'.repeat(100) + ' repo fork button ' + '😀'.repeat(100) + '</p>';
    const context = extractSelectionContext(selectOccurrence(textOf('#s'), 'fork'));
    expect(context).toBeDefined();
    expect(context!.length).toBeLessThanOrEqual(MAX_CONTEXT_CHARS);
    expect(context).toContain('repo fork button');
    expect(context).toEqual(new TextDecoder().decode(new TextEncoder().encode(context)));
  });

  it('重复词按选区所在偏移取对应原句，而不是拿文本 indexOf 找第一个', () => {
    document.body.innerHTML = '<p id="s">First fork here. Second fork there.</p>';
    const text = textOf('#s');

    const second = selectOccurrence(text, 'fork', 1);
    expect(extractSelectionContext(second)).toBe('Second fork there.');
    const first = selectOccurrence(text, 'fork', 0);
    expect(extractSelectionContext(first)).toBe('First fork here.');
  });

  it('嵌套行内元素（span/b）里的文本节点同样取到整个块的句子', () => {
    document.body.innerHTML =
      '<p id="s">Click <span class="wrap"><b>fork</b></span> to copy the repository.</p>';
    const bold = document.querySelector('#s b')?.firstChild;
    if (!(bold instanceof Text)) throw new Error('没有 b 文本节点');
    const range = rangeOf(bold, 0, bold, bold.length);
    expect(extractSelectionContext(range)).toBe('Click fork to copy the repository.');
  });

  it('Range 起点/终点落在元素子节点偏移上（而非文本节点偏移）也能正确定位', () => {
    document.body.innerHTML = '<p id="s">Hello <b>large</b> world.</p>';
    const p = document.querySelector('#s') as HTMLElement;
    const range = rangeOf(p, 1, p, 2);
    expect(range.toString()).toBe('large');
    expect(extractSelectionContext(range)).toBe('Hello large world.');
  });

  it('排除 pre/code/script/style/data-jy-root/contenteditable，跨块选区返回 undefined', () => {
    // 每个排除区域各自建一个真实 Range，选其中的词。
    document.body.innerHTML =
      '<pre id="pre">let fork = 1;</pre>' +
      '<p id="pcode">Use <code id="code">fork</code> here.</p>' +
      '<div id="editable" contenteditable="true"><p id="draft">Private fork draft</p></div>' +
      '<div data-jy-root><p id="overlay">Overlay fork text</p></div>' +
      '<script id="script">const fork = 1;</script>' +
      '<style id="style">.fork { color: red; }</style>';

    const preText = textOf('#pre');
    const preRange = selectOccurrence(preText, 'fork', 0);
    expect(extractSelectionContext(preRange)).toBeUndefined();

    const codeText = textOf('#code');
    const codeRange = selectOccurrence(codeText, 'fork', 0);
    expect(extractSelectionContext(codeRange)).toBeUndefined();

    const draftText = textOf('#draft');
    const draftRange = selectOccurrence(draftText, 'fork', 0);
    expect(extractSelectionContext(draftRange)).toBeUndefined();

    const overlayText = textOf('#overlay');
    const overlayRange = selectOccurrence(overlayText, 'fork', 0);
    expect(extractSelectionContext(overlayRange)).toBeUndefined();

    const scriptText = document.querySelector('#script')?.firstChild;
    if (!(scriptText instanceof Text)) throw new Error('没有 script 文本节点');
    expect(extractSelectionContext(rangeOf(scriptText, 0, scriptText, 10))).toBeUndefined();

    const styleText = document.querySelector('#style')?.firstChild;
    if (!(styleText instanceof Text)) throw new Error('没有 style 文本节点');
    expect(extractSelectionContext(rangeOf(styleText, 0, styleText, 5))).toBeUndefined();

    document.body.innerHTML = '<p id="a">First fork here.</p><p id="b">Second fork there.</p>';
    const a = textOf('#a');
    const b = textOf('#b');
    expect(extractSelectionContext(rangeOf(a, 0, b, b.length))).toBeUndefined();
  });

  it('超长选区（>120）、整句/多句、含换行的选区都跳过', () => {
    const longWord = 'a'.repeat(MAX_SELECTION_CHARS + 1);
    document.body.innerHTML = `<p id="s">prefix ${longWord} suffix</p>`;
    const longText = textOf('#s');
    const start = longText.data.indexOf(longWord);
    expect(extractSelectionContext(rangeOf(longText, start, longText, start + longWord.length))).toBeUndefined();

    document.body.innerHTML = '<p id="s">This is one sentence. Another sentence follows here.</p>';
    const sentences = textOf('#s');
    const firstSentenceEnd = sentences.data.indexOf('.') + 1;
    expect(extractSelectionContext(rangeOf(sentences, 0, sentences, firstSentenceEnd))).toBeUndefined();
    const multiEnd = sentences.data.indexOf('Another') + 'Another'.length;
    expect(extractSelectionContext(rangeOf(sentences, 0, sentences, multiEnd))).toBeUndefined();

    const withNewline = 'alpha\nbeta gamma delta';
    document.body.innerHTML = `<p id="s">${withNewline}</p>`;
    const newlineText = textOf('#s');
    expect(extractSelectionContext(rangeOf(newlineText, 0, newlineText, 'alpha\nbeta'.length))).toBeUndefined();
  });

  it('选区不够明显地短于所在块、或上下文只剩选区本身时跳过；成对用例正常取到原句', () => {
    document.body.innerHTML = '<p id="same">fork</p>';
    const same = textOf('#same');
    expect(extractSelectionContext(rangeOf(same, 0, same, same.length))).toBeUndefined();

    document.body.innerHTML = '<p id="only">fork.</p>';
    const only = textOf('#only');
    expect(extractSelectionContext(rangeOf(only, 0, only, 'fork'.length))).toBeUndefined();

    document.body.innerHTML = '<p id="most">abc def ghi jkl mno</p>';
    const most = textOf('#most');
    expect(extractSelectionContext(rangeOf(most, 0, most, 'abc def ghi jkl'.length))).toBeUndefined();

    document.body.innerHTML = '<p id="s">To fork the repository on GitHub.</p>';
    const good = textOf('#s');
    expect(extractSelectionContext(selectOccurrence(good, 'fork'))).toBe('To fork the repository on GitHub.');
  });

  it('原句超过 300 字符时围绕选区裁剪到 ≤300，保留选区且不跨句', () => {
    const sentence =
      'Earlier sentence stays out. ' +
      'Start ' +
      'word '.repeat(90) +
      'fork ' +
      'tail '.repeat(40) +
      'end.';
    document.body.innerHTML = `<p id="s">${sentence}</p>`;
    const text = textOf('#s');
    const context = extractSelectionContext(selectOccurrence(text, 'fork'));
    expect(context).toBeDefined();
    expect(context!.length).toBeLessThanOrEqual(MAX_CONTEXT_CHARS);
    expect(context).toContain('fork');
    expect(context).not.toContain('Earlier sentence');
    expect(context).not.toMatch(/\s{2,}|\n/);
  });
});

describe('selection.ts 的上下文接线', () => {
  it('小气泡在选区当下快照上下文：之后 DOM/选区变化也不影响发出的 context', async () => {
    document.body.innerHTML = '<p id="s">To fork the repository, click the fork button on GitHub.</p>';
    const text = textOf('#s');
    const range = withRect(selectOccurrence(text, 'fork', 1));
    mockSelectionWithRange(range, 'fork');
    const captured = captureTranslator();
    givenSelection(captured.translate, 0);

    dispatchTrusted(document.body, new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    await settle();
    expect(captured.calls).toEqual([]);

    // 弹出小气泡之后页面内容与选区都变了；快照必须仍是划词那一刻的原句。
    const p = document.querySelector('#s') as HTMLElement;
    p.textContent = 'Replaced fork sentence with different words.';
    const changedText = p.firstChild as Text;
    mockSelectionWithRange(withRect(rangeOf(changedText, 8, changedText, 12)), 'fork');

    hoverChip();
    await settle();
    expect(captured.calls).toHaveLength(1);
    expect(captured.calls[0].text).toBe('fork');
    expect(captured.calls[0].options?.context).toBe('To fork the repository, click the fork button on GitHub.');
  });

  it('右键菜单：规范化后的实时选区与 payload 文本一致才挂上下文，不一致或无选区不挂', async () => {
    document.body.innerHTML = '<p id="s">To fork the repository, click the fork button on GitHub.</p>';
    const text = textOf('#s');
    const range = withRect(selectOccurrence(text, 'fork', 0));
    mockSelectionWithRange(range, 'fork');
    const captured = captureTranslator();
    const controller = givenSelection(captured.translate);

    controller.translateFromMenu('  fork  ');
    await settle();
    expect(captured.calls[0]?.text).toBe('fork');
    expect(captured.calls[0]?.options?.context).toBe(
      'To fork the repository, click the fork button on GitHub.',
    );

    controller.translateFromMenu('fork the');
    await settle();
    expect(captured.calls[1]?.text).toBe('fork');
    expect(captured.calls[1]?.options?.context).toBeUndefined();

    mockSelectionNull();
    controller.translateFromMenu('fork');
    await settle();
    expect(captured.calls[2]?.text).toBe('fork');
    expect(captured.calls[2]?.options?.context).toBeUndefined();
  });
});
