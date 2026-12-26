/**
 * @vitest-environment jsdom
 *
 * 站点规则范围动作（`content-only` / `full-page`）在**真实内容脚本链路**上的消费：
 * 采集范围、弹窗临时切换的优先级、诊断来源展示、以及设置变更后对正在进行的会话的影响。
 *
 * 规则解析本身（通配、首条命中、优先级矩阵）由 `tests/core/site-rules.test.ts` 守着；
 * 这里只钉「解析结果真的驱动了内容脚本的行为」。
 */
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MSG } from '../../src/shared/messages';
import { CURRENT_VERSION, SETTINGS_KEY } from '../../src/shared/settings';
import { installChromeStub, type ChromeStub } from '../helpers/chrome-stub';
import { dispatchTrusted } from '../helpers/trusted-events';

type MessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response?: unknown) => void,
) => boolean | undefined;

const PAGE = `
<nav id="site-nav"><a href="/home">Home page</a><a href="/docs">Documentation</a></nav>
<article id="article" class="post-content">
  <p id="p1">The first paragraph of the article explains how the extension chooses the main content root and why it matters for long pages.</p>
  <p id="p2">The second paragraph continues with concrete examples, practical notes, and a clear conclusion about translating web pages.</p>
</article>
<section id="extra"><p id="extra-p">Additional notes outside the article container.</p></section>
<footer id="site-footer"><p id="footer-p">Footer text that should be skipped in full page mode.</p></footer>
`;

const EXTRA_TEXT = 'Additional notes outside the article container.';
const FOOTER_TEXT = 'Footer text that should be skipped in full page mode.';
const P1_PREFIX = 'The first paragraph of the article';
const P2_PREFIX = 'The second paragraph continues';

let chromeStub: ChromeStub;
let clipboardWrites: string[];

async function seed(patch: Record<string, unknown>): Promise<void> {
  await chromeStub.storage.local.set({
    [SETTINGS_KEY]: { version: CURRENT_VERSION, ...patch },
  });
}

async function loadContentScript(): Promise<{
  worker: MockInstance<MessageListener>;
  contentListener: MessageListener;
  mainContent: typeof import('../../src/core/main-content');
}> {
  await import('../../src/content/index');
  // 必须在内容脚本之后动态取，才是它手里那一份 `core/main-content`（见 flag-parity 的注释）。
  const mainContent = await import('../../src/core/main-content');
  const contentListener = chromeStub.runtime.onMessage.listeners()[0];
  if (contentListener === undefined) throw new Error('内容脚本没有注册 onMessage 监听器');
  const worker = vi.fn<MessageListener>(() => undefined);
  chromeStub.runtime.onMessage.addListener(worker);
  return { worker, contentListener, mainContent };
}

async function dispatch(
  contentListener: MessageListener,
  type: string,
  payload?: unknown,
): Promise<unknown> {
  let responded = false;
  let settle: ((response: unknown) => void) | undefined;
  const response = new Promise<unknown>((resolve) => {
    const timer = setTimeout(() => resolve('NO_RESPONSE'), 5000);
    settle = (incoming: unknown) => {
      clearTimeout(timer);
      resolve(incoming);
    };
  });
  const returned = contentListener(
    payload === undefined ? { type } : { type, payload },
    { id: 'jinyi-test' },
    (incoming?: unknown) => {
      if (responded) return;
      responded = true;
      settle?.(incoming);
    },
  );
  if (!responded && returned !== true) throw new Error(`内容脚本没有接管 ${type}`);
  const result = await response;
  if (result === 'NO_RESPONSE') throw new Error(`${type} 的响应在 5000ms 内没有到达`);
  return result;
}

function autoReply(): MessageListener {
  return (message, _sender, sendResponse) => {
    if ((message as { type?: string } | null)?.type !== MSG.TRANSLATE_TEXTS) return false;
    const items = (message as { payload: { items: Array<{ id: string; text: string }> } }).payload.items;
    sendResponse({ ok: true, results: items.map((item) => ({ id: item.id, text: `译:${item.text}` })) });
    return true;
  };
}

function sentTexts(worker: MockInstance<MessageListener>): string[] {
  return worker.mock.calls
    .map(([message]) => message as { type?: string; payload?: { items?: Array<{ text: string }> } })
    .filter((message) => message.type === MSG.TRANSLATE_TEXTS)
    .flatMap((message) => (message.payload?.items ?? []).map((item) => item.text));
}

function mount(): void {
  document.body.innerHTML = PAGE;
}

beforeEach(() => {
  document.body.innerHTML = '';
  for (const host of Array.from(document.querySelectorAll('[data-jy-root]'))) host.remove();
  vi.resetModules();
  chromeStub = installChromeStub();
  clipboardWrites = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    writable: true,
    value: {
      writeText: (text: string) => {
        clipboardWrites.push(text);
        return Promise.resolve();
      },
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('站点规则范围：内容脚本消费', () => {
  it('全局 mainContentOnly=true + 站点规则 full-page：不调用 pickMainRoot，整页采集且仍跳过页面框架', async () => {
    vi.stubGlobal('location', { hostname: 'full.example.com' });
    await seed({
      mainContentOnly: true,
      skipPageChrome: true,
      siteRules: [{ pattern: 'full.example.com', action: 'full-page' }],
    });
    mount();
    const { worker, contentListener, mainContent } = await loadContentScript();
    worker.mockImplementation(autoReply());
    const spy = vi.spyOn(mainContent, 'pickMainRoot');

    const state = (await dispatch(contentListener, MSG.TRANSLATE_PAGE)) as { translated: boolean };

    expect(spy.mock.calls).toHaveLength(0);
    expect(state.translated).toBe(true);
    const texts = sentTexts(worker);
    expect(texts.some((text) => text.includes(P1_PREFIX))).toBe(true);
    expect(texts.some((text) => text.includes(P2_PREFIX))).toBe(true);
    // 正文容器之外的普通区块也翻（证明是整页而不是正文根）
    expect(texts).toContain(EXTRA_TEXT);
    // skipPageChrome 仍然生效：导航与页脚不送翻
    expect(texts.some((text) => text.includes(FOOTER_TEXT))).toBe(false);
    expect(texts.some((text) => text.includes('Home page'))).toBe(false);
  });

  it('全局 mainContentOnly=false + 站点规则 content-only：调用 pickMainRoot，只采正文容器', async () => {
    vi.stubGlobal('location', { hostname: 'content.example.com' });
    await seed({
      mainContentOnly: false,
      skipPageChrome: true,
      siteRules: [{ pattern: 'content.example.com', action: 'content-only' }],
    });
    mount();
    const { worker, contentListener, mainContent } = await loadContentScript();
    worker.mockImplementation(autoReply());
    const spy = vi.spyOn(mainContent, 'pickMainRoot');

    const state = (await dispatch(contentListener, MSG.TRANSLATE_PAGE)) as { translated: boolean };

    expect(spy.mock.calls.length).toBeGreaterThan(0);
    expect(state.translated).toBe(true);
    const texts = sentTexts(worker);
    expect(texts.some((text) => text.includes(P1_PREFIX))).toBe(true);
    expect(texts.some((text) => text.includes(P2_PREFIX))).toBe(true);
    // 正文容器之外的内容不在本轮范围内
    expect(texts).not.toContain(EXTRA_TEXT);
  });

  it.each(['content-only', 'full-page'] as const)(
    '站点规则 %s 不拦截翻译入口',
    async (action) => {
      vi.stubGlobal('location', { hostname: 'entry.example.com' });
      await seed({
        mainContentOnly: true,
        siteRules: [{ pattern: 'entry.example.com', action }],
      });
      mount();
      const { worker, contentListener } = await loadContentScript();
      worker.mockImplementation(autoReply());

      const state = (await dispatch(contentListener, MSG.TRANSLATE_PAGE)) as { translated: boolean };

      expect(state.translated).toBe(true);
      expect(sentTexts(worker).length).toBeGreaterThan(0);
    },
  );

  it('弹窗 SET_PAGE_SCOPE 临时覆盖站点规则，且不修改存储里的 siteRules', async () => {
    vi.stubGlobal('location', { hostname: 'content.example.com' });
    await seed({
      mainContentOnly: false,
      skipPageChrome: true,
      siteRules: [{ pattern: 'content.example.com', action: 'content-only' }],
    });
    mount();
    const { worker, contentListener, mainContent } = await loadContentScript();
    worker.mockImplementation(autoReply());
    const spy = vi.spyOn(mainContent, 'pickMainRoot');

    // 站点规则要求仅正文，但弹窗临时切为整页。
    const reply = await dispatch(contentListener, MSG.SET_PAGE_SCOPE, { mainContentOnly: false });
    expect(reply).toEqual({ ok: true, mainContentOnly: false, translated: false });

    await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(spy.mock.calls).toHaveLength(0);
    expect(sentTexts(worker)).toContain(EXTRA_TEXT);
    // 临时切换不落盘：存储里的站点规则原样
    const stored = (await chromeStub.storage.local.get([SETTINGS_KEY]))[SETTINGS_KEY] as {
      siteRules: Array<{ pattern: string; action: string }>;
    };
    expect(stored.siteRules).toEqual([{ pattern: 'content.example.com', action: 'content-only' }]);
  });

  it('弹窗临时切为仅正文压过站点规则 full-page', async () => {
    vi.stubGlobal('location', { hostname: 'full.example.com' });
    await seed({
      mainContentOnly: false,
      skipPageChrome: true,
      siteRules: [{ pattern: 'full.example.com', action: 'full-page' }],
    });
    mount();
    const { worker, contentListener, mainContent } = await loadContentScript();
    worker.mockImplementation(autoReply());
    const spy = vi.spyOn(mainContent, 'pickMainRoot');

    await dispatch(contentListener, MSG.SET_PAGE_SCOPE, { mainContentOnly: true });
    await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(spy.mock.calls.length).toBeGreaterThan(0);
    expect(sentTexts(worker)).not.toContain(EXTRA_TEXT);
  });
});

describe('站点规则范围：诊断来源展示', () => {
  function clickDiagnose(target: Element): void {
    const event = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      altKey: true,
      shiftKey: true,
    });
    dispatchTrusted(target, event);
  }

  it('formatClipboard 展示站点规则 content-only 来源与仅正文档位', async () => {
    vi.stubGlobal('location', { hostname: 'content.example.com' });
    await seed({
      mainContentOnly: false,
      siteRules: [{ pattern: 'content.example.com', action: 'content-only' }],
    });
    mount();
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());
    await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    clickDiagnose(document.getElementById('p1') as HTMLElement);

    const text = clipboardWrites[0] ?? '';
    expect(text).toContain('mainContentOnly=true');
    expect(text).toContain('仅正文');
    expect(text).toContain('站点规则 content-only');
  });

  it('formatClipboard 展示站点规则 full-page 来源与整页档位', async () => {
    vi.stubGlobal('location', { hostname: 'full.example.com' });
    await seed({
      mainContentOnly: true,
      siteRules: [{ pattern: 'full.example.com', action: 'full-page' }],
    });
    mount();
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());
    await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    clickDiagnose(document.getElementById('p1') as HTMLElement);

    const text = clipboardWrites[0] ?? '';
    expect(text).toContain('mainContentOnly=false');
    expect(text).toContain('整页');
    expect(text).toContain('站点规则 full-page');
  });
});

describe('站点规则范围：设置变更感知', () => {
  it('编辑站点规则导致生效范围变化时复位当前会话，下次翻译按新规则生效', async () => {
    vi.stubGlobal('location', { hostname: 'content.example.com' });
    await seed({ mainContentOnly: false, skipPageChrome: true, siteRules: [] });
    const addListener = vi.fn();
    Object.assign(chromeStub.storage, { onChanged: { addListener } });
    mount();
    const { worker, contentListener, mainContent } = await loadContentScript();
    worker.mockImplementation(autoReply());

    // 第一轮：无规则 + 全局 false → 整页
    await dispatch(contentListener, MSG.TRANSLATE_PAGE);
    expect(document.querySelectorAll('jy-translation').length).toBeGreaterThan(0);
    expect(sentTexts(worker)).toContain(EXTRA_TEXT);

    // 用户在设置页加了 content-only 规则：监听器收到 oldValue/newValue 变化
    const oldValue = { mainContentOnly: false, skipPageChrome: true, siteRules: [] };
    const newValue = {
      mainContentOnly: false,
      skipPageChrome: true,
      siteRules: [{ pattern: 'content.example.com', action: 'content-only' }],
    };
    addListener.mock.calls[0]?.[0](
      { [SETTINGS_KEY]: { oldValue, newValue } },
      'local',
    );

    // 会话被复位
    expect(document.querySelectorAll('jy-translation')).toHaveLength(0);

    // 存储同步成新设置，下一次翻译立刻按新规则走正文容器
    await seed(newValue);
    worker.mockClear();
    const spy = vi.spyOn(mainContent, 'pickMainRoot');
    await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(spy.mock.calls.length).toBeGreaterThan(0);
    expect(sentTexts(worker)).not.toContain(EXTRA_TEXT);
    expect(sentTexts(worker).some((text) => text.includes(P1_PREFIX))).toBe(true);
  });

  it('已有弹窗临时覆盖时，编辑站点规则不会打断当前页面', async () => {
    vi.stubGlobal('location', { hostname: 'content.example.com' });
    await seed({ mainContentOnly: false, skipPageChrome: true, siteRules: [] });
    const addListener = vi.fn();
    Object.assign(chromeStub.storage, { onChanged: { addListener } });
    mount();
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    await dispatch(contentListener, MSG.SET_PAGE_SCOPE, { mainContentOnly: true });
    await dispatch(contentListener, MSG.TRANSLATE_PAGE);
    expect(document.querySelectorAll('jy-translation').length).toBeGreaterThan(0);

    const oldValue = { mainContentOnly: false, skipPageChrome: true, siteRules: [] };
    const newValue = {
      mainContentOnly: false,
      skipPageChrome: true,
      siteRules: [{ pattern: 'content.example.com', action: 'full-page' }],
    };
    addListener.mock.calls[0]?.[0](
      { [SETTINGS_KEY]: { oldValue, newValue } },
      'local',
    );

    // 临时覆盖优先：无论规则怎么改，生效范围仍是 true，不应触发 restorePage
    expect(document.querySelectorAll('jy-translation').length).toBeGreaterThan(0);
    const state = (await dispatch(contentListener, MSG.GET_PAGE_STATE)) as { translated: boolean };
    expect(state.translated).toBe(true);
  });
});
