/**
 * @vitest-environment jsdom
 *
 * 内容脚本的 pageTitle 接线：整页翻译（TRANSLATE_TEXTS）与悬停翻译（STREAM_PORT）
 * 都从 document.title 取清洗后的标题附带上去；标题为空时不带该键。
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { installChromeStub, type ChromeStub } from '../helpers/chrome-stub';
import { dispatchTrusted } from '../helpers/trusted-events';
import { isStreamStart, MSG, STREAM_PORT, type PageState, type TranslateTextsResponse } from '../../src/shared/messages';

type MessageListener = (message: unknown, sender: unknown, sendResponse: (response?: unknown) => void) => boolean | undefined;
type SentMessage = { type: string; payload: { items: Array<{ id: string; text: string }>; pageTitle?: string } };

let chromeStub: ChromeStub;
let contentListener: MessageListener | undefined;

beforeEach(() => {
  document.body.innerHTML = '';
  document.title = '';
  for (const node of Array.from(document.querySelectorAll('[data-jy-root]'))) node.remove();
  vi.resetModules();
  chromeStub = installChromeStub();
  contentListener = undefined;
});

afterEach(async () => {
  const disable = (): void => {
    contentListener?.(
      { type: MSG.APPLY_SETTINGS, payload: { hoverTranslate: false, selectionTranslate: false } },
      { id: 'jinyi-test' },
      () => undefined,
    );
  };
  disable();
  // 首次 APPLY_SETTINGS 可能顺带触发惰性激活的异步读设置；等它落定后再关一次。
  await settle();
  disable();
  for (const node of Array.from(document.querySelectorAll('[data-jy-root]'))) node.remove();
  vi.useRealTimers();
});

async function settle(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function loadContentScript(): Promise<{ worker: MockInstance<MessageListener> }> {
  await import('../../src/content/index');
  const listener = chromeStub.runtime.onMessage.listeners()[0];
  if (listener === undefined) throw new Error('内容脚本没有注册 onMessage 监听器');
  contentListener = listener;
  const worker = vi.fn<MessageListener>(() => undefined);
  chromeStub.runtime.onMessage.addListener(worker);
  return { worker };
}

function translateRequests(worker: MockInstance<MessageListener>): SentMessage[] {
  return worker.mock.calls
    .map(([message]) => message as SentMessage)
    .filter((message) => message?.type === MSG.TRANSLATE_TEXTS);
}

function autoReply(worker: MockInstance<MessageListener>): void {
  worker.mockImplementation((message, _sender, sendResponse) => {
    if ((message as { type?: string } | null)?.type !== MSG.TRANSLATE_TEXTS) return false;
    const items = (message as SentMessage).payload.items;
    sendResponse({
      ok: true,
      results: items.map((item) => ({ id: item.id, text: `译:${item.text}` })),
    } satisfies TranslateTextsResponse);
    return true;
  });
}

async function dispatch(listener: MessageListener, type: string): Promise<PageState> {
  let settleResponse: ((response: unknown) => void) | undefined;
  const response = new Promise<unknown>((resolve) => {
    const timer = setTimeout(() => resolve('NO_RESPONSE'), 2000);
    settleResponse = (incoming: unknown) => {
      clearTimeout(timer);
      resolve(incoming);
    };
  });
  let responded = false;
  const returned = listener({ type }, { id: 'jinyi-test' }, (incoming?: unknown) => {
    responded = true;
    settleResponse?.(incoming);
  });
  if (!responded && returned !== true) throw new Error(`内容脚本没有接管 ${type}`);
  const result = await response;
  if (result === 'NO_RESPONSE') throw new Error(`${type} 响应超时`);
  return result as PageState;
}

describe('整页翻译的 pageTitle', () => {
  it('document.title 非空时附带清洗后的 pageTitle（折叠换行与多余空白）', async () => {
    document.title = '  API\n\nDocs\tHome  ';
    document.body.innerHTML = '<p>Hello world</p>';
    const { worker } = await loadContentScript();
    autoReply(worker);

    const state = await dispatch(contentListener!, MSG.TRANSLATE_PAGE);

    expect(state.translated).toBe(true);
    const [request] = translateRequests(worker);
    expect(request?.payload.pageTitle).toBe('API Docs Home');
  });

  it('document.title 为空或纯空白时不附带 pageTitle 键', async () => {
    document.title = '   ';
    document.body.innerHTML = '<p>Hello world</p>';
    const { worker } = await loadContentScript();
    autoReply(worker);

    const state = await dispatch(contentListener!, MSG.TRANSLATE_PAGE);

    expect(state.translated).toBe(true);
    const [request] = translateRequests(worker);
    expect(request).toBeDefined();
    expect('pageTitle' in (request?.payload ?? {})).toBe(false);
  });
});

describe('悬停（流式）翻译的 pageTitle', () => {
  function pressShift(): void {
    dispatchTrusted(window, new KeyboardEvent('keydown', { key: 'Shift' }));
  }

  function enter(id: string): void {
    const node = document.getElementById(id);
    if (node === null) throw new Error(`没有 #${id}`);
    dispatchTrusted(node, new MouseEvent('mouseover', { bubbles: true }));
  }

  async function afterHoverDelay(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 260));
  }

  function readStreamStarts(): Array<Record<string, unknown>> {
    const starts: Array<Record<string, unknown>> = [];
    chromeStub.runtime.onConnect.addListener((port) => {
      expect(port.name).toBe(STREAM_PORT);
      port.onMessage.addListener((message) => {
        if (!isStreamStart(message)) return;
        starts.push(message as unknown as Record<string, unknown>);
        port.postMessage({ type: 'done', text: `译:${message.text}` });
      });
    });
    return starts;
  }

  it('悬停翻译在 StreamStart 中附带清洗后的 pageTitle', async () => {
    document.title = '  API\nDocs  ';
    document.body.innerHTML = '<article><p id="one">First paragraph</p></article>';
    await loadContentScript();
    const starts = readStreamStarts();
    dispatchTrusted(window, new MouseEvent('pointerdown', { bubbles: true }));
    await settle();

    pressShift();
    enter('one');
    await afterHoverDelay();

    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({
      type: 'start',
      text: 'First paragraph',
      pageTitle: 'API Docs',
    });
  });

  it('document.title 为空时悬停翻译不附带 pageTitle 键', async () => {
    document.title = '  ';
    document.body.innerHTML = '<article><p id="one">First paragraph</p></article>';
    await loadContentScript();
    const starts = readStreamStarts();
    dispatchTrusted(window, new MouseEvent('pointerdown', { bubbles: true }));
    await settle();

    pressShift();
    enter('one');
    await afterHoverDelay();

    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ type: 'start', text: 'First paragraph' });
    expect('pageTitle' in starts[0]).toBe(false);
  });
});
