/**
 * @vitest-environment jsdom
 *
 * 悬停/划词与内容脚本编排（index.ts）的接线测试（WU·Plan 2）：
 * 设置读取 → 挂/摘监听、后台 Port 链路、右键菜单消息、
 * `APPLY_SETTINGS` 的即时生效、还原时的浮层清理，以及本单元的验收重点——
 * **布局不变式**（一切浮层都挂在 documentElement 上，body 逐字节不动）。
 *
 * 用例间的隔离：每个用例 `vi.resetModules()` 后重新 import 内容脚本，**上一份模块实例
 * 的事件监听器还挂在共享的 window/document 上**（DOM 监听器不受模块重置影响），
 * 所以下面前置步骤是先通过当前 contentListener 发一条 `APPLY_SETTINGS(false,false)`
 * 把这一例的监听器摘掉（afterEach），否则下一例会收到两份请求。
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { installChromeStub, type ChromeStub } from '../helpers/chrome-stub';
import { dispatchTrusted } from '../helpers/trusted-events';
import { isStreamStart, MSG, STREAM_PORT, type TranslateTextsResponse } from '../../src/shared/messages';
import { SETTINGS_KEY } from '../../src/shared/settings';

type MessageListener = (message: unknown, sender: unknown, sendResponse: (response?: unknown) => void) => boolean | undefined;
type SentMessage = { type: string; payload: { items: Array<{ id: string; text: string }>; targetLang?: string } };

const originalGetSelection = window.getSelection;

let chromeStub: ChromeStub;
let contentListener: MessageListener | undefined;

function mount(html: string): void {
  document.body.innerHTML = html;
}

async function loadContentScript(): Promise<{ worker: MockInstance<MessageListener> }> {
  await import('../../src/content/index');
  const listener = chromeStub.runtime.onMessage.listeners()[0];
  if (listener === undefined) throw new Error('内容脚本没有注册 onMessage 监听器');
  contentListener = listener;
  const worker = vi.fn<MessageListener>(() => undefined);
  chromeStub.runtime.onMessage.addListener(worker);
  // 两种通道共用同一个可延迟应答的测试引擎。
  chromeStub.runtime.onConnect.addListener(port => {
    expect(port.name).toBe(STREAM_PORT);
    port.onMessage.addListener(start => {
      if (!isStreamStart(start)) throw new Error('invalid start');
      worker({ type: MSG.TRANSLATE_TEXTS, payload: { items: [{ id: 'inline', text: start.text }] } }, {}, raw => {
        if (port.disconnected) return;
        const response = raw as TranslateTextsResponse;
        if (response.ok) port.postMessage({ type: 'done', text: response.results[0].text });
        else port.postMessage({ type: 'error', code: response.code, message: response.message });
      });
    });
  });
  // T2：内容脚本改成**惰性化**——真实手势之后才读设置、才挂悬停/划词的监听。
  // 真机上这就是"用户按下鼠标"那一下（武装点是 pointerdown，必须早于松手，
  // 否则第一次划词会被吞掉）。不补这一步，本文件每一条正路都会静默失灵。
  dispatchTrusted(window, new MouseEvent('pointerdown', { bubbles: true }));
  return { worker };
}

function isTranslateRequest(message: unknown): boolean {
  return (message as { type?: string } | null)?.type === MSG.TRANSLATE_TEXTS;
}

function asTranslateRequest(message: unknown): SentMessage {
  return message as SentMessage;
}

function autoReply(): MessageListener {
  return (message, _sender, sendResponse) => {
    if (!isTranslateRequest(message)) return false;
    const { items } = asTranslateRequest(message).payload;
    sendResponse({
      ok: true,
      results: items.map((item) => ({ id: item.id, text: `译:${item.text}` })),
    });
    return true;
  };
}

/** 直接把消息投给内容脚本自己的监听器（真机上这就是 tabs.sendMessage 的接收端）。 */
function dispatch(type: string, payload?: unknown): Promise<unknown> {
  if (contentListener === undefined) throw new Error('还没有加载内容脚本');
  let settleResponse: ((response: unknown) => void) | undefined;
  const response = new Promise<unknown>((resolve) => {
    const timer = setTimeout(() => resolve('NO_RESPONSE'), 1000);
    settleResponse = (incoming: unknown) => {
      clearTimeout(timer);
      resolve(incoming);
    };
  });
  contentListener(
    payload === undefined ? { type } : { type, payload },
    { id: 'jinyi-test' },
    (incoming?: unknown) => settleResponse?.(incoming),
  );
  return response;
}

async function settle(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 悬停默认延时 180ms + 微任务链：真实时间等一轮。 */
async function afterHoverDelay(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 260));
}

function translateRequests(worker: MockInstance<MessageListener>): SentMessage[] {
  return worker.mock.calls
    .map(([message]) => message as SentMessage)
    .filter((message) => isTranslateRequest(message));
}

function sentTexts(worker: MockInstance<MessageListener>): string[][] {
  return translateRequests(worker).map((message) => message.payload.items.map((item) => item.text));
}

function bubble(): HTMLElement | null {
  return document.querySelector('[data-jy-tooltip]');
}

function bubbleText(): string {
  return bubble()?.shadowRoot?.querySelector('.jy-text')?.textContent ?? '';
}

/** 气泡的视觉状态（data-state）：pending / error / done。 */
function bubbleState(): string | null {
  return bubble()?.shadowRoot?.querySelector('.jy-bubble')?.getAttribute('data-state') ?? null;
}

function highlightHost(): HTMLElement | null {
  return document.querySelector('[data-jy-hover-highlight]');
}

function mockSelection(text: string | null): void {
  Object.defineProperty(window, 'getSelection', {
    configurable: true,
    writable: true,
    value:
      text === null
        ? () => null
        : () => ({
            rangeCount: text === '' ? 0 : 1,
            toString: () => text,
            anchorNode: document.body,
            focusNode: document.body,
            getRangeAt: () => ({
              getBoundingClientRect: () => ({ top: 120, left: 340, width: 100, height: 16 }),
            }),
          }),
  });
}

/**
 * 划词/悬停入口只响应真实用户手势（isTrusted 安全闸门，见 selection.ts / hover.ts）。
 * 本文件测接线正路，派发一律走 {@link dispatchTrusted}；合成事件被拒的负路在
 * selection/hover 各自的测试里成对覆盖。
 */
function mouseup(): void {
  dispatchTrusted(document.body, new MouseEvent('mouseup', { bubbles: true, button: 0 }));
}

/**
 * 划词第二段：把真实指针停到小气泡上。生产默认停留 150ms，所以调用之后要等
 * {@link afterHoverDelay} 那一轮（本文件测的是真接线，不去改内容脚本自带的默认值）。
 */
function hoverChip(): void {
  const node = bubble();
  if (node === null) throw new Error('划词没有先出小气泡');
  dispatchTrusted(node, new MouseEvent('pointerenter'));
  dispatchTrusted(node, new MouseEvent('pointermove'));
}

function pressShift(): void {
  dispatchTrusted(window, new KeyboardEvent('keydown', { key: 'Shift' }));
}

function enter(id: string): void {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`没有 #${id}`);
  dispatchTrusted(node, new MouseEvent('mouseover', { bubbles: true }));
}

async function seedSettings(patch: Record<string, unknown>): Promise<void> {
  await chromeStub.storage.local.set({ [SETTINGS_KEY]: { version: 2, ...patch } });
}

/**
 * 通过当前 contentListener 把两个开关关掉：摘掉本例内容脚本挂在 window/document 上的
 * 监听器。放在独立函数里而不是内联调用——内联处若先有 `contentListener = undefined`
 * 赋值，TS 会把它收窄成 undefined，后面的调用就"编译不过"了（运行时其实是监听器）。
 */
function disableCurrentContentScript(): void {
  if (contentListener === undefined) return;
  contentListener(
    { type: MSG.APPLY_SETTINGS, payload: { hoverTranslate: false, selectionTranslate: false } },
    { id: 'jinyi-test' },
    () => undefined,
  );
}

beforeEach(() => {
  document.body.innerHTML = '';
  for (const node of Array.from(document.querySelectorAll('[data-jy-root]'))) node.remove();
  mockSelection(null);
  vi.resetModules();
  chromeStub = installChromeStub();
  contentListener = undefined;
});

afterEach(() => {
  disableCurrentContentScript();
  for (const node of Array.from(document.querySelectorAll('[data-jy-root]'))) node.remove();
  Object.defineProperty(window, 'getSelection', {
    configurable: true,
    writable: true,
    value: originalGetSelection,
  });
  vi.useRealTimers();
});

describe('接线：设置决定监听器', () => {
  it('默认设置（两个开关都是 true）：划词两段走通后台请求，译文出现在浮层里', async () => {
    mount('<p>Hello world</p>');
    const { worker } = await loadContentScript();
    worker.mockImplementation(autoReply());
    await settle(); // 等上面那次手势触发的设置读取完成（挂监听）

    mockSelection('Hello world');
    mouseup();
    await settle();
    // 第一段只弹小气泡：一次请求都不该发出去。
    expect(sentTexts(worker)).toEqual([]);
    expect(bubbleState()).toBe('done');
    hoverChip();
    await afterHoverDelay();

    expect(sentTexts(worker)).toEqual([['Hello world']]);
    // targetLang 故意不传：后台当场读设置，永远是最新的那个（内容脚本手里不缓存密钥语言）。
    expect(translateRequests(worker)[0]?.payload.targetLang).toBeUndefined();
    expect(bubbleText()).toBe('译:Hello world');
    expect(bubble()?.parentElement).toBe(document.documentElement);
    expect(document.body.innerHTML).toBe('<p>Hello world</p>');
  });

  it('默认设置：Shift + 悬停段落同样挂着监听（到点发请求，描边出现）', async () => {
    mount('<article><p id="one">First paragraph</p></article>');
    const { worker } = await loadContentScript();
    worker.mockImplementation(autoReply());
    await settle();

    pressShift();
    enter('one');
    await afterHoverDelay();

    expect(sentTexts(worker)).toEqual([['First paragraph']]);
    expect(bubbleText()).toBe('译:First paragraph');
    expect(highlightHost()).not.toBeNull();
  });

  it('两个开关都 false：不挂任何监听，划词与悬停全都无响应', async () => {
    await seedSettings({ hoverTranslate: false, selectionTranslate: false });
    mount('<article><p id="one">First paragraph</p></article>');
    const { worker } = await loadContentScript();
    worker.mockImplementation(autoReply());
    await settle();

    pressShift();
    enter('one');
    await afterHoverDelay();
    mockSelection('Hello world');
    mouseup();
    await settle();

    expect(sentTexts(worker)).toEqual([]);
    expect(bubble()).toBeNull();
    expect(highlightHost()).toBeNull();
  });

  it('APPLY_SETTINGS 即时生效：false 的页面被推 true 后监听立刻可用，推回 false 立刻失效', async () => {
    await seedSettings({ hoverTranslate: false, selectionTranslate: false });
    mount('<article><p id="one">First paragraph</p></article>');
    const { worker } = await loadContentScript();
    worker.mockImplementation(autoReply());
    await settle();

    const off = await dispatch(MSG.APPLY_SETTINGS, { hoverTranslate: true, selectionTranslate: true });
    expect(off).toEqual({ ok: true });

    mockSelection('Hello world');
    mouseup();
    await settle();
    hoverChip();
    await afterHoverDelay();
    expect(sentTexts(worker)).toEqual([['Hello world']]);

    await dispatch(MSG.APPLY_SETTINGS, { hoverTranslate: false, selectionTranslate: false });
    mouseup();
    pressShift();
    enter('one');
    await afterHoverDelay();
    // 请求数没有增加：监听器已经摘掉（当前页面上的开关真的停了）。
    expect(sentTexts(worker)).toEqual([['Hello world']]);
    expect(bubble()).toBeNull();
  });

  it('APPLY_SETTINGS 只带一半字段：缺的那项按现状保持，不当 false 处理', async () => {
    await seedSettings({ hoverTranslate: false, selectionTranslate: false });
    mount('<article><p id="one">First paragraph</p></article>');
    const { worker } = await loadContentScript();
    worker.mockImplementation(autoReply());
    await settle();

    await dispatch(MSG.APPLY_SETTINGS, { selectionTranslate: true }); // 没带 hoverTranslate
    mockSelection('Hello world');
    mouseup();
    await settle();
    hoverChip();
    await afterHoverDelay();
    expect(sentTexts(worker)).toEqual([['Hello world']]); // 划词这一项开成功了

    // 悬停那项没带 → 按现状仍是 false：即便按住 Shift 进入段落也不该有第三次请求。
    pressShift();
    enter('one');
    await afterHoverDelay();
    expect(sentTexts(worker)).toEqual([['Hello world']]);
  });
});

describe('接线：右键菜单与还原', () => {
  it('TRANSLATE_SELECTION：接管并回执；读不到选区时用 payload 文本兜底、视口中央出气泡', async () => {
    mount('<p>Hello world</p>');
    const { worker } = await loadContentScript();
    worker.mockImplementation(autoReply());
    await settle();
    mockSelection(null);

    const response = dispatch(MSG.TRANSLATE_SELECTION, { text: 'Hello world' });
    await settle();
    expect(await response).toEqual({ ok: true });
    expect(sentTexts(worker)).toEqual([['Hello world']]);
    expect(bubbleText()).toBe('译:Hello world');
    // 视口中央兜底：jsdom 1024×768 → 中心 (512, 384) + 下间距 8。
    expect(bubble()?.style.left).toBe('512px');
    expect(bubble()?.style.top).toBe('392px');
    expect(document.body.innerHTML).toBe('<p>Hello world</p>');
  });

  it('TRANSLATE_SELECTION：选区优先于 payload（菜单点的是刚划的那段）', async () => {
    mount('<p>Hello world</p>');
    const { worker } = await loadContentScript();
    worker.mockImplementation(autoReply());
    await settle();
    mockSelection('Live selection');

    await dispatch(MSG.TRANSLATE_SELECTION, { text: 'Stale payload' });
    await settle();
    expect(sentTexts(worker)).toEqual([['Live selection']]);
  });

  it('restorePage：关掉气泡浮层、撤掉悬停描边', async () => {
    mount('<article><p id="one">First paragraph</p></article>');
    const { worker } = await loadContentScript();
    worker.mockImplementation(autoReply());
    await settle();

    pressShift();
    enter('one');
    await afterHoverDelay();
    expect(bubble()).not.toBeNull();
    expect(highlightHost()).not.toBeNull();

    const state = await dispatch(MSG.RESTORE_PAGE);
    expect(state).toMatchObject({ translated: false });
    expect(bubble()).toBeNull();
    expect(highlightHost()).toBeNull();
  });

  it('还原之后在飞的划词结果被丢弃：不许把气泡弹回来', async () => {
    mount('<p>Hello world</p>');
    const { worker } = await loadContentScript();
    const queued: (() => void)[] = [];
    worker.mockImplementation((message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      const { items } = asTranslateRequest(message).payload;
      queued.push(() =>
        sendResponse({ ok: true, results: items.map((item) => ({ id: item.id, text: `译:${item.text}` })) }),
      );
      return true; // 全部挂起：还原之后才放行，验证迟到的结果被丢弃
    });
    await settle();

    mockSelection('Hello world');
    mouseup();
    await settle();
    hoverChip();
    await afterHoverDelay();
    expect(bubbleText()).toBe('翻译中…');

    await dispatch(MSG.RESTORE_PAGE);
    expect(bubble()).toBeNull();
    queued.forEach((release) => release());
    await settle();
    expect(bubble()).toBeNull();
  });
});

describe('接线：与整页翻译共存', () => {
  it('整页翻译在飞时，划词照常可用（独立浮层、互不干扰）', async () => {
    await seedSettings({ maxSegmentsPerBatch: 1, concurrency: 1 });
    mount('<p id="slow">Slow page paragraph</p><p id="hover">Hover target text</p>');
    const { worker } = await loadContentScript();
    let releasePageBatch: (() => void) | undefined;
    worker.mockImplementation((message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      const { items } = asTranslateRequest(message).payload;
      const results = items.map((item) => ({ id: item.id, text: `译:${item.text}` }));
      if (items.some((item) => item.text === 'Slow page paragraph')) {
        releasePageBatch = () => sendResponse({ ok: true, results });
        return true; // 挂住页面那一批
      }
      sendResponse({ ok: true, results }); // 划词/悬停这一批立刻回
      return true;
    });
    await settle();

    const pendingPage = dispatch(MSG.TRANSLATE_PAGE);
    await settle();
    expect(releasePageBatch).toBeDefined();

    mockSelection('Hover target text');
    mouseup();
    await settle();
    hoverChip();
    await afterHoverDelay();

    // 页面那批还在飞，划词的气泡已经出了结果。
    expect(sentTexts(worker)).toEqual([['Slow page paragraph'], ['Hover target text']]);
    expect(bubbleText()).toBe('译:Hover target text');
    expect(bubble()?.parentElement).toBe(document.documentElement);

    releasePageBatch?.();
    const state = await pendingPage;
    expect(state).toMatchObject({ translated: true, done: 2 });
  });

  it('双语与仅译文两种显示模式下，悬停/划词浮层都与显示模式无关地工作', async () => {
    for (const displayMode of ['bilingual', 'translated-only'] as const) {
      vi.resetModules();
      document.body.innerHTML = '';
      chromeStub = installChromeStub();
      contentListener = undefined;
      await seedSettings({ displayMode });
      mount('<article><p id="one">First paragraph</p></article>');
      const { worker } = await loadContentScript();
      worker.mockImplementation(autoReply());
      await settle();

      // 悬停
      pressShift();
      enter('one');
      await afterHoverDelay();
      expect(sentTexts(worker), displayMode).toEqual([['First paragraph']]);
      expect(bubbleText(), displayMode).toBe('译:First paragraph');

      // 划词
      for (const node of Array.from(document.querySelectorAll('[data-jy-root]'))) node.remove();
      mockSelection('Hello world');
      mouseup();
      await settle();
      hoverChip();
      await afterHoverDelay();
      expect(sentTexts(worker), displayMode).toEqual([
        ['First paragraph'],
        ['Hello world'],
      ]);
      expect(bubbleText(), displayMode).toBe('译:Hello world');

      disableCurrentContentScript();
    }
  });
});

describe('验收重点：布局不变式', () => {
  it('悬停 + 划词全流程前后，document.body.innerHTML 逐字节不变', async () => {
    mount(
      [
        '<article>',
        '  <h1>Title text here</h1>',
        '  <p>Click <a href="/x">here</a> now</p>',
        '  <ul><li>Item text</li></ul>',
        '  <table><tbody><tr><td>Cell text</td></tr></tbody></table>',
        '  <p><button type="button">Do it</button></p>',
        '</article>',
      ].join('\n'),
    );
    const { worker } = await loadContentScript();
    worker.mockImplementation(autoReply());
    await settle();
    const before = document.body.innerHTML;

    // 悬停一整个来回：进入、出结果、换段、离开、松 Shift。（事件一律真实手势；keyup 不是
    // 请求入口、只做状态清理，保持普通派发。）
    pressShift();
    const h1 = document.querySelector('h1') as HTMLElement;
    dispatchTrusted(h1, new MouseEvent('mouseover', { bubbles: true }));
    await afterHoverDelay();
    const li = document.querySelector('li') as HTMLElement;
    dispatchTrusted(li, new MouseEvent('mouseover', { bubbles: true }));
    await afterHoverDelay();
    dispatchTrusted(document, new MouseEvent('mouseover', { bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift' }));
    expect(bubbleText()).toContain('译:');

    // 划词一轮：出小气泡、停上去出译文、点复制。
    mockSelection('Copy me');
    mouseup();
    await settle();
    hoverChip();
    await afterHoverDelay();
    const copy = bubble()?.shadowRoot?.querySelector('button');
    // 真实手势：浮层里的按钮委托只认 isTrusted 的 click。
    if (copy !== null && copy !== undefined) {
      dispatchTrusted(copy, new MouseEvent('click', { bubbles: true, composed: true }));
    }
    await settle();

    // —— 以上全流程，body 一个字节都不动；一切痕迹只在 documentElement 上。
    expect(document.body.innerHTML).toBe(before);
    expect(document.querySelectorAll('body [data-jy-root], body [data-jy-id], body [data-jy-translated]')).toHaveLength(0);
    // 段落没有被打上任何 inline style。
    for (const node of Array.from(document.querySelectorAll('article, h1, p, li, td, button, a'))) {
      expect((node as HTMLElement).hasAttribute('style'), node.tagName).toBe(false);
    }
  });

  /**
   * 第二轮（界面美化）在真实链路上的验收：观感都在浮层自己的 shadow 里，
   * 页面拿不到、也不被改动——气泡的状态位、图标按钮、高亮框全挂 documentElement。
   */
  it('划词全流程：小气泡零请求 → 停上去 pending → done，按钮带内联 SVG 图标，页面 body 仍逐字节不变', async () => {
    mount('<p>Hello world</p>');
    const { worker } = await loadContentScript();
    const queued: (() => void)[] = [];
    worker.mockImplementation((message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      const { items } = asTranslateRequest(message).payload;
      queued.push(() =>
        sendResponse({ ok: true, results: items.map((item) => ({ id: item.id, text: `译:${item.text}` })) }),
      );
      return true; // 挂住：先看 pending 态，再放行看 done 态
    });
    await settle();
    const before = document.body.innerHTML;

    mockSelection('Hello world');
    mouseup();
    await settle();
    // 第一段：请求还没出去，页面上是一颗待触发的圆点——没有可见文字，名字只在 aria-label 里。
    expect(queued).toHaveLength(0);
    expect(bubbleState()).toBe('done');
    const dot = bubble()?.shadowRoot?.querySelector('button') as HTMLButtonElement | null;
    expect(dot?.textContent).toBe('');
    expect(dot?.getAttribute('aria-label')).toBe('翻译选中的文字');
    expect(dot?.querySelector('svg')).not.toBeNull();

    hoverChip();
    await afterHoverDelay();
    expect(bubbleText()).toBe('翻译中…');
    expect(bubbleState()).toBe('pending');

    queued.forEach((release) => release());
    await settle();
    expect(bubbleState()).toBe('done');
    expect(bubbleText()).toBe('译:Hello world');

    const iconButtons = Array.from(bubble()?.shadowRoot?.querySelectorAll('button') ?? []);
    expect(iconButtons.map((button) => button.textContent)).toEqual(['复制']);
    expect(iconButtons.every((button) => button.querySelector('svg') !== null)).toBe(true);
    // 按钮仍是可点的普通按钮（不能为了好看变成 pointer-events:none 的装饰）。
    expect(bubble()?.style.pointerEvents).toBe('auto');

    expect(document.body.innerHTML).toBe(before);
    for (const node of Array.from(document.querySelectorAll('p, h1, article'))) {
      expect((node as HTMLElement).hasAttribute('style'), node.tagName).toBe(false);
    }
  });
});
