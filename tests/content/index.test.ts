/**
 * @vitest-environment jsdom
 *
 * 内容脚本编排（WU8）的集成测试：抽取 → 分批 → 消息 → 渲染 → 还原，一条链路走通。
 *
 * 消息链路的对端是**测试自己注册的** `onMessage` 监听器（见 `loadContentScript` 的 `worker`），
 * 它按 `background/service-worker.ts` + `background/scheduler.ts` 的真实契约回话：
 * 响应形状是 `TranslateTextsResponse`，引擎类失败一律表现为
 * `{ ok: true, results: [{ id, text: null, code, message }] }`（条目级，不是 `ok: false`）。
 * 这里不 import service worker 本身——它 import 时就要 `storage.session`、还会拉起
 * 缓存对账，与被测的编排层无关。
 *
 * 断言约定：断言"留下的还是原来那个节点"必须用 `toBe` / `===`，不能用 `toEqual`。
 * vitest 的 `equals` 对 DOM 节点走 DOM3 `isEqualNode`（**结构比较**，见本仓库 vitest 5.0.0 的
 * `node_modules/vitest/dist/chunks/index.OVGXnVRj.js:1289`）。实测探针读数：
 *   `expect(宿主.cloneNode(true)).toEqual(宿主)` → **PASS**（克隆体连 shadow DOM 都没有、
 *   `shadowRoot` 是 null，`toEqual` 照样绿） vs `expect(克隆体).toBe(宿主)` → FAIL。
 * 所以"宿主被换成新挂的一个"这类回归，`toEqual(hosts(), firstHosts)` 看不见。
 */
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installChromeStub, type ChromeStub } from '../helpers/chrome-stub';
import { MSG, type PageState, type TranslateItemResult } from '../../src/shared/messages';
import { AUTO_TRANSLATE_HINT_KEY, CURRENT_VERSION, SETTINGS_KEY } from '../../src/shared/settings';

/** 从生产消息类型里取"内容脚本发出的那一条"的形状，不手抄 payload 结构。 */
type SentMessage = { type: string; payload: { items: Array<{ id: string; text: string }>; targetLang?: string } };

type SendResponse = (response?: unknown) => void;

/** `onMessage` 的监听器签名（与 `@types/chrome` / chrome-stub 一致）。 */
type MessageListener = (message: unknown, sender: unknown, sendResponse: SendResponse) => boolean | undefined;

/**
 * 对端（service worker）替身：由每个用例决定怎么回话，`sendMessage` 的响应契约由它驱动。
 * 参数按 `unknown` 收（跨进程边界上消息本来就是 unknown），用例内部再按形状校验。
 */
type FakeWorker = MessageListener;

/** 内容脚本模块的句柄；每个用例都重新 import 一份（模块里持有一整页的状态）。 */
type ContentScript = typeof import('../../src/content/index');

/**
 * 与 `src/content/index.ts` 里的同名实现一致。不 import 它：静态 import 会在装 DOM
 * 之前执行内容脚本模块（那里一 import 就注册消息监听器）。超时时长是用户看得见的
 * 行为（失败文案里就写着秒数），钉在这里是有意的。
 */
const BACKGROUND_TIMEOUT_MS = 60_000;
/** 超时随批字符数缩放：每字符 +100ms，下限 60 秒、上限 300 秒（见 `src/content/index.ts`）。 */
const batchTimeoutMs = (chars: number): number =>
  Math.min(300_000, Math.max(BACKGROUND_TIMEOUT_MS, BACKGROUND_TIMEOUT_MS + chars * 100));

let chromeStub: ChromeStub;

async function loadContentScript(): Promise<{
  module: ContentScript;
  worker: MockInstance<MessageListener>;
  contentListener: MessageListener;
}> {
  const module = await import('../../src/content/index');
  // 内容脚本自己在 import 时就注册了监听器，此时它是唯一的一个。
  const contentListener = chromeStub.runtime.onMessage.listeners()[0];
  if (contentListener === undefined) throw new Error('内容脚本没有注册 onMessage 监听器');

  // 对端替身 = "service worker 那一侧的 onMessage"。`chrome.runtime.sendMessage`
  // 会把内容脚本发出去的翻译请求派给它；走 `chrome.tabs.sendMessage` 的消息在真机上
  // 到不了它手里，用例用 `dispatch` 直接投给内容脚本（见下）。
  const worker = vi.fn<MessageListener>(() => undefined);
  chromeStub.runtime.onMessage.addListener(worker);
  return { module, worker, contentListener };
}

/**
 * 收到的这条是不是"内容脚本 → 后台"的翻译请求。
 *
 * 对端替身与内容脚本共用同一个 `onMessage` 通道（替身就是拿它当"service worker 那一侧"
 * 用的）。真机上只有 `chrome.runtime.sendMessage` 会跨进程到后台，`chrome.tabs.sendMessage`
 * 发的那些（TRANSLATE_PAGE 等）不会，所以替身必须先把它们筛掉，否则它会对着
 * "发给内容脚本的消息"做响应。
 */
function isTranslateRequest(message: unknown): boolean {
  return (message as { type?: string } | null)?.type === MSG.TRANSLATE_TEXTS;
}

/**
 * 把消息投给内容脚本并等它的响应（真机上这就是"弹窗 / 右键菜单 → tabs.sendMessage"那一步）。
 *
 * **直接调用内容脚本自己的监听器**，不走 `runtime.dispatchMessage`：那会把同一条消息
 * 广播给对端替身，而替身若抢先 `sendResponse`，这里拿到的就是替身的响应而不是内容脚本的
 * （`ok: false` 那条用例当初就是这么假失败的）。
 */
async function dispatch(contentListener: MessageListener, type: string, payload?: unknown): Promise<PageState> {
  let responded = false;
  let settle: ((response: unknown) => void) | undefined;
  const response = new Promise<unknown>((resolve) => {
    const timer = setTimeout(() => resolve('NO_RESPONSE'), 1000);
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

  // chrome 的响应契约：同步 sendResponse（GET_PAGE_STATE / RESTORE_PAGE）或者
  // 返回 true 保持通道（TRANSLATE_PAGE / TOGGLE_PAGE）。两条都不成立就是没人处理。
  if (!responded && returned !== true) {
    throw new Error(`内容脚本没有接管 ${type}：既没有响应，也没有保持消息通道`);
  }

  const result = await response;
  if (result === 'NO_RESPONSE') throw new Error(`${type} 的响应在 1000ms 内没有到达`);
  return result as PageState;
}

/**
 * 投一条**内容脚本有意不处理**的消息：返回监听器的返回值与它有没有响应。
 * 用来钉住"这条消息没人管"（右键菜单的划词消息、陌生的 type 都该走这条路）。
 */
function dispatchIgnored(
  contentListener: MessageListener,
  message: unknown,
): { returned: boolean | undefined; responded: boolean } {
  let responded = false;
  const returned = contentListener(message, { id: 'jinyi-test' }, () => {
    responded = true;
  });
  return { returned, responded };
}

/**
 * 与 `dispatch` 同形，但**不挂兜底计时器**。只在用例自己推动假定时器时使用：
 * `dispatch` 那个 1000ms 的兜底计时器同样是假的，推时间时会先于被测的 60 秒超时触发，
 * 用例就变成了"测试自己超时"而不是"被测超时"。
 */
async function dispatchWithoutFallbackTimer(
  contentListener: MessageListener,
  type: string,
  payload?: unknown,
): Promise<PageState> {
  let responded = false;
  let settle: ((response: unknown) => void) | undefined;
  const response = new Promise<unknown>((resolve) => {
    settle = resolve;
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
  if (!responded && returned !== true) {
    throw new Error(`内容脚本没有接管 ${type}：既没有响应，也没有保持消息通道`);
  }

  return (await response) as PageState;
}

/**
 * 内容脚本发出的翻译请求，按顺序解析出 items（id 是随机的，只取文本）。
 *
 * `dispatch` 直接投给内容脚本，所以对端替身的 `mock.calls` 里本来就只该有翻译请求
 * （真机上后台也只收得到这一类）；仍然筛一遍，免得将来别处再走 `dispatchMessage` 时静默串味。
 */
function translateRequests(worker: MockInstance<MessageListener>): SentMessage[] {
  return worker.mock.calls
    .map(([message]) => message as SentMessage)
    .filter((message) => isTranslateRequest(message));
}

function sentBatches(worker: MockInstance<MessageListener>): Array<Array<{ id: string; text: string }>> {
  return translateRequests(worker).map((message) => message.payload.items);
}

function mount(html: string): void {
  document.body.innerHTML = html;
}

function hosts(): Element[] {
  return Array.from(document.querySelectorAll('jy-translation'));
}

function bodyTextOf(host: Element): string {
  return host.shadowRoot?.querySelector('.jy-body')?.textContent ?? '';
}

/**
 * 元素里**可见**的文本：跳过被藏起来的原文（`display:none` 的 span），译文读宿主的
 * Shadow DOM。`textContent` 分不出可见性——「仅译文」模式正是靠"原文还在、只是不可见"
 * 实现的，用它断言"只剩译文"会永远成立。
 */
function visibleTextOf(element: Element): string {
  const pieces: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      pieces.push(node.nodeValue ?? '');
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const child = node as Element;
    if (child.tagName === 'JY-TRANSLATION') {
      pieces.push(bodyTextOf(child));
      return;
    }
    if (child.ownerDocument.defaultView?.getComputedStyle(child).display === 'none') return;
    for (const grandChild of Array.from(child.childNodes)) walk(grandChild);
  };
  for (const child of Array.from(element.childNodes)) walk(child);
  return pieces.join('');
}

function hasRetryButton(host: Element): boolean {
  return host.shadowRoot?.querySelector('.jy-retry') !== null;
}

function authedHosts(): Element[] {
  return hosts().filter((host) => bodyTextOf(host).includes('译'));
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时：条件始终不成立');
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** 让已经排队的微任务链（替身的即时响应 → 浮层渲染）跑完。 */
async function settle(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * 把已经排队的微任务链跑到底。并发、阀、轮末补译这套编排全是 promise，中间没有真定时器，
 * 所以"再等一会儿"就是要再转几轮——轮数给足，否则负向断言（"没有放出第三个请求"）会因为
 * 转得不够而假绿。
 */
async function flush(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

/**
 * 等到第 `n` 个请求真的发出去（并发/阀/补译这些改的都是"什么时候发下一个请求"，
 * 用例只能以请求数为同步点）。转不到就带着当前读数失败——不要写成恒真的等待。
 */
async function waitForRequests(resolvers: unknown[], n: number): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    await flush(3);
    if (resolvers.length >= n) return;
  }
  throw new Error(`只发出 ${String(resolvers.length)} 个请求，等不到第 ${String(n)} 个`);
}

/**
 * 参照实现：与 `core/lang.ts` 的 `isTranslatableText` 无关地算一遍"这段文字值不值得翻"，
 * 用来在用例里独立算出期望的段落集合（含 `\p{N}`，见那边 2 个字母/数字的门槛）。
 */
function looksTranslatable(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length >= 2 && (trimmed.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 2;
}

/** `Hello world` → `译:Hello world`：让"哪段原文对应哪条译文"一眼可辨。 */
function translate(text: string): string {
  return `译:${text}`;
}

function failure(id: string, code: TranslateItemResult['code'], message: string): TranslateItemResult {
  return { id, text: null, code, message };
}

/** 跨进程边界上的消息是 unknown：按形状收窄，顺带钉住"内容脚本发的是翻译请求"。 */
function asTranslateRequest(message: unknown): SentMessage {
  const received = message as SentMessage;
  expect(received.type).toBe(MSG.TRANSLATE_TEXTS);
  expect(Array.isArray(received.payload.items)).toBe(true);
  return received;
}

/** 对端替身：逐条成功回话。 */
function autoReply(textOf: (text: string) => string = translate): FakeWorker {
  return (message, _sender, sendResponse) => {
    if (!isTranslateRequest(message)) return false;
    const { items } = asTranslateRequest(message).payload;
    sendResponse({ ok: true, results: items.map((item) => ({ id: item.id, text: textOf(item.text) })) });
    return true;
  };
}

/** 对端替身：每个条目都按给的错误回话（条目级失败的真实形状）。 */
function engineErrorReply(code: TranslateItemResult['code'], message: string): FakeWorker {
  return (received, _sender, sendResponse) => {
    if (!isTranslateRequest(received)) return false;
    const { items } = asTranslateRequest(received).payload;
    sendResponse({ ok: true, results: items.map((item) => failure(item.id, code, message)) });
    return true;
  };
}

/**
 * 用例之间必须把 toast 也清掉：它挂在 `documentElement` 上（有意不受页面布局影响），
 * 清 `body.innerHTML` 是清不掉的，上一条用例的提示会漏到下一条里。
 */
function clearToast(): void {
  for (const host of Array.from(document.querySelectorAll('[data-jy-root]'))) host.remove();
}

/**
 * 数"这一轮一共新建了几个 toast 节点"，也就是 `toast()` 真实被调用的次数。
 *
 * `toast()` 每次都先删旧节点再建新节点（`content/toast.ts`），所以 `#jy-toast` 的数量
 * 在任何时刻都只有 0 或 1——调用 3 次也仍然只有 1 个节点，数节点证明不了"只弹一次"。
 * MutationObserver 记的是每一次新增，`count()` 会把还没投递的记录一起收进来
 * （回调与 `takeRecords()` 是两条互斥的投递路径，同一条记录只会计一次）。
 */
function watchToastInserts(): { count: () => number; stop: () => void } {
  const inserted: Element[] = [];
  const collect = (records: MutationRecord[]): void => {
    for (const record of records) {
      for (const node of Array.from(record.addedNodes)) {
        if (node instanceof Element && node.id === 'jy-toast') inserted.push(node);
      }
    }
  };
  const observer = new MutationObserver(collect);
  observer.observe(document.documentElement, { childList: true });
  return {
    count: () => {
      collect(observer.takeRecords());
      return inserted.length;
    },
    stop: () => observer.disconnect(),
  };
}

beforeEach(async () => {
  document.body.innerHTML = '';
  clearToast();
  vi.resetModules();
  chromeStub = installChromeStub();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('内容脚本编排：翻译整页', () => {
  it('页面上没有可翻译内容时给出提示，且一次请求都不发', async () => {
    mount('<div><button>点击</button></div>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(sentBatches(worker)).toEqual([]);
    expect(state).toEqual({ translated: false, mode: 'translated-only', total: 0, done: 0, failed: 0 });

    const toastHost = document.getElementById('jy-toast');
    expect(toastHost).not.toBeNull();
    expect(toastHost?.shadowRoot?.textContent).toContain('没有找到需要翻译的内容');
  });

  it('正常链路：抽取 → 分批 → 渲染，译文宿主出现在对应原文旁边', async () => {
    mount(
      [
        '<article>',
        '  <h1>Hello world</h1>',
        '  <p>Second paragraph here</p>',
        '  <div id="box">Intro sentence<p id="body">Nested body text</p></div>',
        '  <p>42</p>',
        '</article>',
      ].join(''),
    );
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    const expected = ['Hello world', 'Second paragraph here', 'Intro sentence', 'Nested body text'].filter(
      looksTranslatable,
    );
    expect(state).toEqual({ translated: true, mode: 'translated-only', total: 4, done: 4, failed: 0 });

    // 每段原文都被藏进自己的 `[data-jy-originals]` span，且它的译文宿主紧跟在这个 span 后面：
    // 整元素段落（h1 / p）里就是宿主在元素内部、span 之后；
    // 松散文本段（#box 的直接文本）里 span 与宿主也都留在容器内部，落在紧随其后的块级子元素之前。
    for (const text of expected) {
      const hidden = Array.from(document.querySelectorAll('article [data-jy-originals]')).find(
        (span) => span.textContent === text,
      );
      expect(hidden, `找不到这段原文藏在哪里：${text}`).toBeDefined();
      const host = hidden?.nextElementSibling;
      expect(host?.tagName, `${text} 的译文宿主不在它的原文后面`).toBe('JY-TRANSLATION');
      expect(bodyTextOf(host as Element)).toBe(translate(text));
    }
    // 松散文本段的原文与宿主都必须留在容器内部、在 Body 之前（跑出去或被隔开就错位了）。
    const box = document.getElementById('box') as HTMLElement;
    const body = document.getElementById('body') as HTMLElement;
    const boxOrder = Array.from(box.childNodes).map((node) =>
      node.nodeType === Node.TEXT_NODE ? '#text' : (node as Element).nodeName,
    );
    expect(boxOrder).toEqual(['SPAN', 'JY-TRANSLATION', 'P']);
    // Intro 的隐藏原文与译本都排在 Body 之前 —— 否则「Intro 译文 / Outro 译文」会一起挤到 Body 后面。
    expect(box.firstElementChild?.hasAttribute('data-jy-originals')).toBe(true);
    expect(box.firstElementChild?.nextElementSibling?.tagName).toBe('JY-TRANSLATION');
    expect(box.lastElementChild).toBe(body);
    expect(hosts()).toHaveLength(expected.length);

    const batches = sentBatches(worker);
    expect(batches.flat().map((item) => item.text).sort()).toEqual([...expected].sort());
  });

  /**
   * 用户主诉求（digitalocean 顶部导航 Products/Solutions/Developers/Partners 完全没被翻）：
   * 按钮文字从 SKIP_TAGS 放开后，双语与仅译文两种显示模式都要走到"发请求→渲染"。
   */
  it('仅译文模式：导航按钮里的文字被翻译', async () => {
    // P2 起 `skipPageChrome` 默认 true（整页模式跳过导航 / 页脚）。这条用例专门测试
    // 「关闭导航跳过时 `<nav>` 内按钮文字的仅译文渲染」，所以显式把它关掉。
    await chromeStub.storage.local.set({
      [SETTINGS_KEY]: { version: CURRENT_VERSION, skipPageChrome: false },
    });
    mount(
      '<nav><ul><li><button type="button" aria-expanded="false">' +
        '<span>Products</span><svg viewBox="0 0 12 12"><polyline points="2,4 6,8 10,4"/></svg>' +
        '</button></li><li><p>Pricing</p></li></ul></nav>',
    );
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(sentBatches(worker).flat().map((item) => item.text)).toEqual(['Products', 'Pricing']);
    expect(state.mode).toBe('translated-only');
    expect(state.total).toBe(2);
    expect(authedHosts().map((host) => bodyTextOf(host))).toEqual(['译:Products', '译:Pricing']);
  });

  it('双语模式：按钮文字同样被翻译，原文留在原位', async () => {
    await chromeStub.storage.local.set({
      [SETTINGS_KEY]: { version: CURRENT_VERSION, displayMode: 'bilingual' },
    });
    mount('<button>Products</button>');
    const button = document.querySelector('button') as HTMLElement;
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(sentBatches(worker).flat().map((item) => item.text)).toEqual(['Products']);
    expect(state.mode).toBe('bilingual');
    expect(bodyTextOf(hosts()[0] as Element)).toBe('译:Products');
    // 原文一个字符没动，双语宿主插在按钮之后。
    expect(button.textContent).toBe('Products');
    expect(button.nextElementSibling?.tagName).toBe('JY-TRANSLATION');
  });

  it('图标按钮不送接口：× / ☰ / 3 一个请求都不发（噪声闸还在）', async () => {
    mount(
      '<div><button type="button" aria-label="Close">×</button>' +
        '<button aria-label="Menu">☰</button><button>3</button></div>',
    );
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(sentBatches(worker)).toEqual([]);
    expect(state.total).toBe(0);
  });

  it('批次按设置切分：maxSegmentsPerBatch 为 1 时逐条发请求', async () => {
    await chromeStub.storage.local.set({
      'jinyi:settings': { version: 1, maxSegmentsPerBatch: 1, concurrency: 2 },
    });
    mount('<p>Alpha text</p><p>Beta text</p><p>Gamma text</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(sentBatches(worker).map((batch) => batch.length)).toEqual([1, 1, 1]);
    expect(authedHosts()).toHaveLength(3);
  });

  it('某条目返回 text: null 时渲染失败态且带重试按钮', async () => {
    mount('<p>Okay text</p><p>Broken text</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation((message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      const { items } = asTranslateRequest(message).payload;
      sendResponse({
        ok: true,
        results: items.map((item) =>
          item.text === 'Broken text'
            ? failure(item.id, 'NETWORK', '网络错误')
            : { id: item.id, text: translate(item.text) },
        ),
      });
      return true;
    });

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(state).toEqual({ translated: true, mode: 'translated-only', total: 2, done: 1, failed: 1 });

    const broken = hosts().find((host) => bodyTextOf(host).includes('网络错误'));
    expect(broken).toBeDefined();
    expect(hasRetryButton(broken as Element)).toBe(true);
    // 部分失败不弹 toast：逐条标注已经够了。
    expect(document.getElementById('jy-toast')).toBeNull();
  });

  /**
   * 重试按钮的判据只有 `engines/types.ts` 的 `RETRYABLE_CODES` 一份，内容脚本复用它
   * （`isRetryable`）。这条用例逐码钉住"点了有没有用"：只有网络抖动与限流重发还有机会成功；
   * `AUTH` 重试多少次都是同一个结果（规格 §8：不重试，改为页面 toast）、`TOO_LONG` 该走
   * 切分降级、`BAD_RESPONSE` 重试同一个输入没有意义——给它们挂上按钮，用户只会对着注定
   * 失败的段落反复点。
   *
   * 期望值是**手写**的，不从 `RETRYABLE_CODES` 推导：用被测集合自己算期望值等于没测。
   */
  it('重试按钮只挂在可重试的错误码上（判据来自 RETRYABLE_CODES）', async () => {
    const cases: Array<{ code: TranslateItemResult['code']; label: string; retry: boolean }> = [
      { code: 'NETWORK', label: '网络抖动', retry: true },
      { code: 'RATE_LIMIT', label: '接口限流', retry: true },
      { code: 'AUTH', label: '鉴权失败', retry: false },
      { code: 'TOO_LONG', label: '文本过长', retry: false },
      { code: 'BAD_RESPONSE', label: '响应分段错乱', retry: false },
      { code: 'UNKNOWN', label: '未知错误', retry: false },
      // 没有错误码的失败（响应形状不符、后台漏了这条）是"这次没拿到结果"，不是"这段翻不了"。
      { code: undefined, label: '没有错误码', retry: true },
    ];
    mount(cases.map((_entry, index) => `<p>Paragraph ${index}</p>`).join(''));
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation((message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      const { items } = asTranslateRequest(message).payload;
      sendResponse({
        ok: true,
        results: items.map((item) => {
          const entry = cases[Number(item.text.replace('Paragraph ', ''))];
          return failure(item.id, entry?.code, entry?.label ?? '未知错误');
        }),
      });
      return true;
    });

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(state).toEqual({
      translated: true,
      mode: 'translated-only',
      total: cases.length,
      done: 0,
      failed: cases.length,
    });
    for (const entry of cases) {
      const host = hosts().find((candidate) => bodyTextOf(candidate).includes(entry.label));
      expect(host, `找不到「${entry.label}」的失败宿主`).toBeDefined();
      expect(hasRetryButton(host as Element), `${entry.code ?? '(无错误码)'} 的重试判据不对`).toBe(entry.retry);
    }
  });

  it('全部条目网络失败时，toast 要指出「接口到不了」并指向设置页', async () => {
    // 这不是假想场景：用户自己填的那个接口在某张网络下到不了，表现就是整批 NETWORK 失败。
    // 只说"翻译失败"会让用户以为插件坏了，而真正该做的两句是"说清原因 + 指路设置页"。
    // ⚠ 旧断言里那三个词换了：原文案的主语是"默认的免费 Google 接口"与"改用自定义 API"，
    // 那两件事随免费引擎一起删掉了（今天用户配的**就是**他自己的接口）。**不许**把它们
    // 换成"自定义接口"之类"看起来还在"的同义词——那句话描述的行为已经不是本插件的使用路径。
    mount('<p>First text</p><p>Second text</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(engineErrorReply('NETWORK', '接口请求失败：The operation was aborted'));

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(state.failed).toBe(2);
    const toastText = document.getElementById('jy-toast')?.shadowRoot?.textContent ?? '';
    // 引擎给的那半句原样带出来（它是这轮最有信息量的部分）。
    expect(toastText).toContain('接口请求失败');
    // 承重的两个词：说清原因（到不了）+ 指路（扩展设置）。这两件事缺一个，用户就只能干瞪眼。
    expect(toastText).toContain('到不了');
    expect(toastText).toContain('扩展设置');
    // 反向：旧的"改用自定义 API"这条出路不再存在（它就是被删掉的那条路径）。
    expect(toastText).not.toContain('自定义 API');
    // 网络错误是瞬时错误（RETRYABLE_CODES），逐段重试按钮要保留。
    for (const host of hosts()) expect(hasRetryButton(host)).toBe(true);
  });

  it('全部条目同码失败（AUTH）时整轮只弹一次 toast，且不挂重试按钮', async () => {
    // 必须按 1 条一批：默认 12 条一批会把三段塞进同一个请求，那样"等整批回完才弹"只是
    // "请求还没回来"的同义反复（审查实测：requestCount = 1）。
    await chromeStub.storage.local.set({
      'jinyi:settings': { version: 1, maxSegmentsPerBatch: 1, concurrency: 1 },
    });
    mount('<p>First text</p><p>Second text</p><p>Third text</p>');
    const { worker, contentListener } = await loadContentScript();
    const toasts = watchToastInserts();
    // 第三条故意挂住：验证 toast 是**整轮跑完**才弹的，不是前几批回来就弹。
    let releaseThird: (() => void) | undefined;
    worker.mockImplementation((message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      const { items } = asTranslateRequest(message).payload;
      const results = items.map((item) => failure(item.id, 'AUTH', '尚未填写 API Key，请在设置中配置'));
      if (items.some((item) => item.text === 'Third text')) {
        releaseThird = () => sendResponse({ ok: true, results });
        return true;
      }
      sendResponse({ ok: true, results });
      return true;
    });

    const pending = dispatch(contentListener, MSG.TRANSLATE_PAGE);
    await waitFor(() => releaseThird !== undefined);
    // 前两批已经回来、错误标注已经落地——所以下面"还没弹"不是"请求还没回来"的同义反复。
    expect(hosts().filter((host) => bodyTextOf(host).includes('尚未填写 API Key'))).toHaveLength(2);
    expect(toasts.count()).toBe(0);

    releaseThird?.();
    const state = await pending;

    expect(state).toEqual({ translated: true, mode: 'translated-only', total: 3, done: 0, failed: 3 });
    expect(hosts()).toHaveLength(3);
    for (const host of hosts()) {
      expect(bodyTextOf(host)).toContain('尚未填写 API Key');
      // 重试多少次都是同一个结果（规格 §8）：不挂按钮，只标原因。
      expect(hasRetryButton(host)).toBe(false);
    }

    const toastHost = document.getElementById('jy-toast');
    expect(toastHost).not.toBeNull();
    expect(toastHost?.shadowRoot?.textContent).toContain('尚未填写 API Key');
    // 用户必须知道该去哪儿解决。
    expect(toastHost?.shadowRoot?.textContent).toContain('扩展设置');
    // 三个批次全 AUTH，但整轮只弹这一次（每批各弹一次的写法在这里是 3 次）。
    expect(toasts.count()).toBe(1);
    toasts.stop();
  });

  it('重复触发翻译不会重复挂宿主（renderer 守卫）', async () => {
    mount('<p>Hello world</p><p>Second paragraph here</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    await dispatch(contentListener, MSG.TRANSLATE_PAGE);
    const firstHosts = hosts();
    expect(firstHosts).toHaveLength(2);

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(hosts()).toHaveLength(2);
    // 身份比较：`toEqual` 在 DOM 节点上是结构比较（`isEqualNode`），宿主换成同构克隆体
    //（`cloneNode` 连 shadow root 都不带）也会假通过。这里要钉的是"留下的还是那两个宿主对象"。
    const hostsAfterRetrigger = hosts();
    expect(hostsAfterRetrigger.map((host, index) => host === firstHosts[index])).toEqual(
      firstHosts.map(() => true),
    );
    expect(state).toEqual({ translated: true, mode: 'translated-only', total: 2, done: 2, failed: 0 });
    expect(translateRequests(worker)).toHaveLength(1);
    // 光数宿主钉不住这条守卫：首次翻译已经给原文打了 `data-jy-translated`，第二次采集本
    // 来就采不到东西，删掉守卫也会走"没有找到需要翻译的内容"早退（审查实测照样全绿）。
    // 那次早退会弹提示，所以"一条提示都没有"才是守卫真正生效的读数。
    expect(document.getElementById('jy-toast')).toBeNull();

    // 页面在两次触发之间长出新内容也一样：已经有 renderer 就不再接管（要重来先还原），
    // 否则会再建一个 renderer 只翻新段落，先前那些宿主则永远失去还原入口。
    const extra = document.createElement('p');
    extra.textContent = 'Third paragraph here';
    document.body.append(extra);

    const again = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(hosts()).toHaveLength(2);
    expect(translateRequests(worker)).toHaveLength(1);
    expect(again).toEqual({ translated: true, mode: 'translated-only', total: 2, done: 2, failed: 0 });
    expect(document.getElementById('jy-toast')).toBeNull();
  });

  it('翻译进行中再触发两次都不会重复挂宿主（running 守卫）', async () => {
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    let releaseFirstBatch: (() => void) | undefined;
    let requests = 0;
    worker.mockImplementation((message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      requests += 1;
      // 挂住第一批，让第一次翻译停在"进行中"（不用计时器：真/假计时器切换容易假通过）。
      if (requests === 1) {
        releaseFirstBatch = () => sendResponse({ ok: true, results: [] });
        return true;
      }
      // 真有第二次请求就立刻回话：删掉守卫的变异体停在断言上，而不是 1000ms 超时上。
      sendResponse({ ok: true, results: [] });
      return true;
    });
    const first = dispatch(contentListener, MSG.TRANSLATE_PAGE);
    await waitFor(() => releaseFirstBatch !== undefined);
    expect(hosts()).toHaveLength(1);

    // 没有还原、这一轮还在飞：第二次与第三次触发都必须被 running 拦住，
    // 于是它们看到的是**在飞那一轮**的状态（renderer 已建好、还没跑完），而不是新起一轮。
    // 两次早退分别发生在"renderer 还没建好"与"renderer 已经建好"两种页面状态下，
    // 所以这条用例同时钉住了守卫的存在和它在 renderer 守卫之前的位置。
    const secondState = await dispatch(contentListener, MSG.TRANSLATE_PAGE);
    const thirdState = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(hosts()).toHaveLength(1);
    expect(translateRequests(worker)).toHaveLength(1);
    expect(secondState).toEqual({ translated: true, mode: 'translated-only', total: 1, done: 0, failed: 0 });
    expect(thirdState).toEqual(secondState);

    releaseFirstBatch?.();
    await first;
    expect(hosts()).toHaveLength(1);
  });

  /**
   * 这条用例原来钉的是**错误行为**：还原之后立刻再触发翻译时，第二次触发被 running 守卫
   * 静默吞掉（响应照回，页面什么都不做）。它当时把"没有第二个宿主、没有第二个请求"当成
   * 期望，而那个现象正是缺陷本身——还原已经把 renderer 置空，此刻唯一能拦住第二次触发的
   * 就是 running，而 running 是上一轮的事，跟"页面现在是否需要翻译"无关。
   * Alt+W 连按两下（第一次翻译、第二次还原，再按一下翻译）就能触到这条路径。
   * 现在改成钉正确行为：还原接管在飞的一轮并当场放行下一次翻译。
   */
  it('还原后立即再触发翻译（running 守卫已释放）：第二轮真的跑起来', async () => {
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    let releaseFirst: (() => void) | undefined;
    worker.mockImplementation((message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      if (releaseFirst === undefined) {
        // 挂住第一批，让第一次翻译停在"进行中"（不用计时器：真/假计时器切换容易假通过）。
        releaseFirst = () => sendResponse({ ok: true, results: [] });
        return true;
      }
      const { items } = asTranslateRequest(message).payload;
      sendResponse({ ok: true, results: items.map((item) => ({ id: item.id, text: translate(item.text) })) });
      return true;
    });
    const first = dispatch(contentListener, MSG.TRANSLATE_PAGE);
    await waitFor(() => releaseFirst !== undefined);
    expect(hosts()).toHaveLength(1);

    // 还原把 renderer 置空了，但第一次翻译还在跑；此刻唯一还立着的守卫就是 running，
    // 所以"还原之后能不能再翻译"这条用例真正钉住的是它有没有被释放。
    expect(await dispatch(contentListener, MSG.RESTORE_PAGE)).toEqual({
      translated: false,
      mode: 'translated-only',
      total: 0,
      done: 0,
      failed: 0,
    });

    const secondState = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    // 第二轮必须真的发请求、真的挂宿主——不能被入口守卫吞掉（吞掉的表现是监听器
    // 照常回状态，用户却看到"没有译文、也没有任何提示"）。
    expect(translateRequests(worker)).toHaveLength(2);
    expect(hosts()).toHaveLength(1);
    expect(bodyTextOf(hosts()[0])).toBe(translate('Hello world'));
    expect(secondState).toEqual({ translated: true, mode: 'translated-only', total: 1, done: 1, failed: 0 });

    // 第一轮仍然在飞（它的响应还没回）：它收尾时不许再动这一轮的页面状态。
    releaseFirst?.();
    await first;

    expect(hosts()).toHaveLength(1);
    expect(bodyTextOf(hosts()[0])).toBe(translate('Hello world'));
    expect(document.getElementById('jy-toast')).toBeNull();
  });

  /**
   * 这条用例钉的是「跨世代不会互相破坏」这个**可观察结果**，不是 `if (mine === generation)`
   * 那道守卫本身。
   *
   * 变异测试的结论要如实记下来：把 finally 改成无条件 `running = false`（即去掉世代判断）后，
   * 这条用例**仍然通过**。插桩定位到的原因是——第三次触发必须与「还原后立即再触发」处于
   * 同一个同步调用栈才会被 running 守卫拦住，而任何异步延迟都会让它先撞上 `renderer` 守卫
   * （第二轮挂好宿主之后 renderer 恒非空）。也就是说在当前所有可达时序下，真正起作用的是
   * renderer 守卫，世代号是**防御性**的：它防的是将来有人在 renderer 建好之前插入 await。
   * 保留它是对的，但不要再声称某条用例「删掉守卫就会红」——那是没有证据的。
   */
  it('旧的一轮收尾不会破坏新一轮的状态与宿主（跨世代互不干扰）', async () => {
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    const releases = new Map<number, () => void>();
    let requests = 0;
    worker.mockImplementation((message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      const { items } = asTranslateRequest(message).payload;
      requests += 1;
      releases.set(requests, () => {
        sendResponse({ ok: true, results: items.map((item) => ({ id: item.id, text: translate(item.text) })) });
      });
      return true;
    });

    const first = dispatch(contentListener, MSG.TRANSLATE_PAGE);
    await waitFor(() => releases.has(1));
    await dispatch(contentListener, MSG.RESTORE_PAGE);

    const second = dispatch(contentListener, MSG.TRANSLATE_PAGE);
    await waitFor(() => releases.has(2));
    const secondHost = hosts()[0];
    expect(secondHost).toBeDefined();
    expect(bodyTextOf(secondHost)).toContain('翻译中…');

    // 第一轮先结束，第二轮还在飞：第一轮的 finally 不能把第二轮的 running 守卫清掉。
    releases.get(1)?.();
    await first;
    // 身份比较：留下来的必须是**第二轮那一个**宿主对象，不是结构相同的新宿主（`toEqual`
    // 对 DOM 节点是结构比较，换成同构克隆体照样绿）。
    expect(hosts().map((host) => host === secondHost)).toEqual([true]);

    const thirdState = await dispatch(contentListener, MSG.TRANSLATE_PAGE);
    expect(translateRequests(worker)).toHaveLength(2);
    expect(hosts().map((host) => host === secondHost)).toEqual([true]);
    expect(thirdState).toEqual({ translated: true, mode: 'translated-only', total: 1, done: 0, failed: 0 });

    releases.get(2)?.();
    const secondState = await second;

    expect(secondState).toEqual({ translated: true, mode: 'translated-only', total: 1, done: 1, failed: 0 });
    expect(hosts()).toHaveLength(1);
    expect(bodyTextOf(hosts()[0])).toBe(translate('Hello world'));
  });

  it('还原后页面回到原状：无残留节点、无残留属性', async () => {
    const html = '<article><h1>Hello world</h1><div id="box">Intro sentence<p>Nested body text</p></div></article>';
    mount(html);
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    await dispatch(contentListener, MSG.TRANSLATE_PAGE);
    expect(hosts().length).toBeGreaterThan(0);

    const state = await dispatch(contentListener, MSG.RESTORE_PAGE);

    expect(state).toEqual({ translated: false, mode: 'translated-only', total: 0, done: 0, failed: 0 });
    expect(hosts()).toHaveLength(0);
    expect(document.body.innerHTML).toBe(html);
    expect(document.querySelector('[data-jy-root]')).toBeNull();
    expect(document.querySelector('[data-jy-id]')).toBeNull();
    expect(document.querySelector('[data-jy-translated]')).toBeNull();
  });

  it('默认显示模式就是「仅译文」：正文只剩译文，原文（含链接）完整地藏在 display:none 里', async () => {
    // 存储里什么都不写 —— 这条钉的就是**默认值**本身（DEFAULT_SETTINGS.displayMode）。
    mount('<p id="p">Click <a href="/x">here</a> now</p>');
    const p = document.getElementById('p') as HTMLElement;
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(state).toEqual({ translated: true, mode: 'translated-only', total: 1, done: 1, failed: 0 });

    const hidden = p.querySelector('[data-jy-originals]') as HTMLElement;
    expect(hidden).not.toBeNull();
    expect(hidden.style.display).toBe('none');
    // 原文一个节点都没销毁：文本、行内链接、href 全在，只是不可见。
    expect(hidden.textContent).toBe('Click here now');
    expect(hidden.querySelector('a')?.getAttribute('href')).toBe('/x');
    // 宿主在元素内部，可见文本只剩译文（双语模式是"原文 + 译文"两段）。
    const host = p.querySelector('jy-translation') as Element;
    expect(host.parentElement).toBe(p);
    expect(visibleTextOf(p)).toBe(translate('Click here now'));
    expect(host.shadowRoot?.querySelector('a')?.pathname).toBe('/x');
  });

  it('还原逐字节：body.outerHTML 与翻译前完全相同（含链接、图片与嵌套结构）', async () => {
    const html = [
      '<article>',
      '<h1>Hello world</h1>',
      '<p>Click <a href="/x">here</a> now</p>',
      '<p>An image <img src="a.png" alt="pic"> inside</p>',
      '<div id="box">Intro sentence<p>Nested body text</p>Outro sentence</div>',
      '<table><tbody><tr><td>Cell text</td><td>Second cell</td></tr></tbody></table>',
      '<ul><li>Item text</li></ul>',
      '<p>Line one<br>Line two</p>',
      '</article>',
    ].join('');
    mount(html);
    const before = document.body.outerHTML;
    const { worker, contentListener } = await loadContentScript();
    // 译文用固定标记、不含原文：这样"可见文本里只有译文"才是一条真断言。
    worker.mockImplementation(autoReply((text) => text.includes('{{1}}') ? '{{1}}MOCK{{2}}' : 'MOCK'));

    await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    // 一段可能有多个隐藏容器（不承载文字的节点留原位会把搬走的断成几串），
    // 所以"可见的只有译文"的计数基准是译文宿主数，不是 span 数。
    const hidden = document.querySelectorAll('[data-jy-originals]');
    expect(hidden.length).toBeGreaterThan(5);
    expect(visibleTextOf(document.body)).toBe('MOCK'.repeat(hosts().length));
    expect(hosts().length).toBeGreaterThan(5);
    expect(hidden.length).toBeGreaterThanOrEqual(hosts().length);

    await dispatch(contentListener, MSG.RESTORE_PAGE);

    expect(document.body.outerHTML).toBe(before);
    expect(
      document.querySelectorAll(
        '[data-jy-root],[data-jy-originals],[data-jy-id],[data-jy-translated],[data-jy-for]',
      ),
    ).toHaveLength(0);
  });

  it('TOGGLE_PAGE 在"已翻译"与"还原"之间切换', async () => {
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const translated = await dispatch(contentListener, MSG.TOGGLE_PAGE);
    expect(translated.translated).toBe(true);
    expect(hosts()).toHaveLength(1);

    const restored = await dispatch(contentListener, MSG.TOGGLE_PAGE);
    expect(restored.translated).toBe(false);
    expect(hosts()).toHaveLength(0);

    /**
     * 主帧定完方向要请后台扇出（`all_frames: true` 之后子帧靠这条跟上）。
     * 方向必须与主帧实际做的动作一致：`translate` → `restore` 的顺序就是按两次键的顺序。
     */
    const fanouts = worker.mock.calls
      .map(([message]) => message as { type?: string; payload?: { action?: string } })
      .filter((message) => message.type === MSG.FANOUT_ACTION)
      .map((message) => message.payload?.action);
    expect(fanouts).toEqual(['translate', 'restore']);
  });
});

describe('内容脚本编排：消息接口', () => {
  it('GET_PAGE_STATE 同步返回当前状态', async () => {
    mount('<p>Hello world</p>');
    const { contentListener } = await loadContentScript();

    const state = await dispatch(contentListener, MSG.GET_PAGE_STATE);
    expect(state).toEqual({ translated: false, mode: 'translated-only', total: 0, done: 0, failed: 0 });
  });

  /**
   * 右键菜单的选区消息从 Plan 1 的"有意忽略"变成实际实现（WU·Plan2 划词单元）：
   * 内容脚本接管并回执 `{ok:true}`；读不到选区时用菜单带来的 payload.text 兜底
   * （jsdom 的 `window.getSelection().rangeCount` 恒为 0，正是这条路径），
   * 通过独立 Port 请求译文，结果进浮层，不动页面。
   */
  it('TRANSLATE_SELECTION 走划词路径：兜底文本发起一次翻译并显示在气泡里', async () => {
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    chromeStub.runtime.onConnect.addListener(port => {
      expect(port.name).toBe('translate-stream');
      port.onMessage.addListener(message => {
        expect(message).toEqual({ type: 'start', text: 'Hello world' });
        port.postMessage({ type: 'done', text: '译:Hello world' });
      });
    });

    const result = dispatchIgnored(contentListener, {
      type: MSG.TRANSLATE_SELECTION,
      payload: { text: 'Hello world' },
    });
    expect(result.returned).toBe(false);
    expect(result.responded).toBe(true);
    await settle();
    expect(sentBatches(worker)).toEqual([]);
    const bubble = document.querySelector('[data-jy-tooltip]');
    expect(bubble?.shadowRoot?.textContent).toContain('译:Hello world');
    // 浮层挂 documentElement：页面内容一个字节都不动。
    expect(document.body.innerHTML).toBe('<p>Hello world</p>');
    expect(hosts()).toHaveLength(0);
  });

  it('只处理自己的消息，陌生的 type 不会被误当成翻译请求', async () => {
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const result = dispatchIgnored(contentListener, { type: 'jinyi:unknown-message' });

    expect(result.returned).toBe(false);
    expect(result.responded).toBe(false);
    expect(translateRequests(worker)).toHaveLength(0);
    expect(hosts()).toHaveLength(0);
  });
});

describe('内容脚本编排：失败与边界', () => {
  it('后台连不上（没有接收方）时给出失败态而不是永远停在翻译中', async () => {
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());
    chromeStub.runtime.noReceiver = true;

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(state.failed).toBe(1);
    expect(bodyTextOf(hosts()[0])).toContain('无法连接后台');
    // 这种失败是可重试的（SW 可能只是被回收了）：给按钮。
    expect(hasRetryButton(hosts()[0])).toBe(true);
  });

  /**
   * MV3 的 service worker 空闲约 30 秒会被回收。翻译中途被回收时 `sendMessage` 的
   * promise **可能永不兑现**（端口既不关闭也不报错），这一批就永远停在「翻译中…」：
   * `runPool` 永不 settle、`running` 永不释放，页面卡死且无法重试。
   *
   * 用一个**永不回话**的发送端钉住它。时间用假定时器推：推过 60 秒之前必须还停在
   * 「翻译中…」（超时不是立刻发生的），推过去之后这一批必须进失败态。
   */
  it('后台永不响应时本批超时进失败态：页面不卡死、可重试、重新翻译仍能工作', async () => {
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const originalSendMessage = chromeStub.runtime.sendMessage;
    const delivered: unknown[] = [];
    const neverSettles = new Promise<never>(() => {});
    chromeStub.runtime.sendMessage = (message: unknown) => {
      delivered.push(message);
      return neverSettles;
    };

    vi.useFakeTimers();
    const pending = dispatchWithoutFallbackTimer(contentListener, MSG.TRANSLATE_PAGE);
    // 让设置读取、采集、分批这条微任务链走完，请求真的发出去。
    for (let i = 0; i < 8; i += 1) await vi.advanceTimersByTimeAsync(0);
    expect(delivered).toHaveLength(1);
    expect(bodyTextOf(hosts()[0])).toContain('翻译中…');

    // 差 1 毫秒到点：仍在等（这条断言同时挡掉"把超时写成 0 或写在别处"的实现）。
    // 预算按**这一批实际送出的字符数**算，不写死 60 秒——超时随批大小缩放（见
    // `src/content/index.ts` 的 `batchTimeoutMs`），写死就会把这条用例钉成一个假数。
    const sentChars = (delivered[0] as { payload: { items: Array<{ text: string }> } })
      .payload.items.reduce((sum, item) => sum + item.text.length, 0);
    const deadline = batchTimeoutMs(sentChars);
    await vi.advanceTimersByTimeAsync(deadline - 1);
    expect(bodyTextOf(hosts()[0])).toContain('翻译中…');

    await vi.advanceTimersByTimeAsync(1);
    const state = await pending;

    // 整批进失败态：不是永远 pending，也不是静默什么都不做。
    expect(state).toEqual({ translated: true, mode: 'translated-only', total: 1, done: 0, failed: 1 });
    expect(bodyTextOf(hosts()[0])).toContain('没有响应');
    expect(bodyTextOf(hosts()[0])).not.toContain('翻译中…');
    expect(hasRetryButton(hosts()[0])).toBe(true);

    // 超时后 running 守卫必须已经释放：还原 + 重新翻译要真的跑起来（卡死的实现里
    // 第二次触发会被入口守卫吞掉，表现是"响应照回、页面什么都不做"）。
    chromeStub.runtime.sendMessage = originalSendMessage;
    expect(await dispatchWithoutFallbackTimer(contentListener, MSG.RESTORE_PAGE)).toEqual({
      translated: false,
      mode: 'translated-only',
      total: 0,
      done: 0,
      failed: 0,
    });
    const again = await dispatchWithoutFallbackTimer(contentListener, MSG.TRANSLATE_PAGE);

    expect(again).toEqual({ translated: true, mode: 'translated-only', total: 1, done: 1, failed: 0 });
    expect(hosts()).toHaveLength(1);
    expect(bodyTextOf(hosts()[0])).toBe(translate('Hello world'));
  });

  /**
   * 超时随批大小缩放。真机读数：MDN 那页平均每批 449 字符，而单请求实测要 ≈100 秒——
   * 固定 60 秒意味着**每一批都在超时线附近**，用户拿到的是假的"后台没响应"。
   * 反过来，把批次调大（设置里可到 8000 字符）时 60 秒更不够用。
   */
  it('大批次的超时按字符数放大：60 秒时仍在等，到点才失败', async () => {
    mount(`<p>${'x'.repeat(1000)}</p>`);
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const originalSendMessage = chromeStub.runtime.sendMessage;
    chromeStub.runtime.sendMessage = () => new Promise<never>(() => {});
    vi.useFakeTimers();
    const pending = dispatchWithoutFallbackTimer(contentListener, MSG.TRANSLATE_PAGE);
    for (let i = 0; i < 8; i += 1) await vi.advanceTimersByTimeAsync(0);

    const expected = batchTimeoutMs(1000);
    // 旧的固定 60 秒在这里就会误杀这一批。
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bodyTextOf(hosts()[0])).toContain('翻译中…');

    await vi.advanceTimersByTimeAsync(expected - 60_000 + 1);
    await pending;
    // 文案里的秒数必须是**实际**超时值，否则它就成了新的假话。
    expect(bodyTextOf(hosts()[0])).toContain(`${expected / 1000} 秒没有响应`);
    chromeStub.runtime.sendMessage = originalSendMessage;
  });

  it('超时上限 300 秒：再大的批次也不会让用户无限等下去', async () => {
    mount(`<p>${'y'.repeat(4000)}</p>`);
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const originalSendMessage = chromeStub.runtime.sendMessage;
    chromeStub.runtime.sendMessage = () => new Promise<never>(() => {});
    vi.useFakeTimers();
    const pending = dispatchWithoutFallbackTimer(contentListener, MSG.TRANSLATE_PAGE);
    for (let i = 0; i < 8; i += 1) await vi.advanceTimersByTimeAsync(0);

    expect(batchTimeoutMs(4000)).toBe(300_000);
    await vi.advanceTimersByTimeAsync(299_999);
    expect(bodyTextOf(hosts()[0])).toContain('翻译中…');
    await vi.advanceTimersByTimeAsync(2);
    await pending;
    expect(bodyTextOf(hosts()[0])).toContain('300 秒没有响应');
    chromeStub.runtime.sendMessage = originalSendMessage;
  });

  /**
   * 冻结缺口看门狗。真机症状：MDN 一页上百段停在「翻译中…」十分钟，无错误、无重试按钮。
   * 根因不是接口慢（实测 L₁=1.5s / L₁₂=5.2s），而是**标签页被 Chrome 冻结**：
   * 内容脚本的定时器一次都不跑，所以连超时都不会触发——超时随批缩放对它完全无效。
   *
   * 用假定时器复现冻结必须"墙上时间跳、tick 不跑"：`advanceTimersByTime` 会让
   * `Date.now()` 与定时器一起推进，缺口永远测不出来（那才是真的自证循环）。
   * 所以这里用 `setSystemTime` 只动时钟、不动定时器，再推一个 tick 让看门狗自己发现。
   */
  it('页面曾被冻结：未完成的批标 stale、写明原因并重发', async () => {
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const originalSendMessage = chromeStub.runtime.sendMessage;
    const delivered: unknown[] = [];
    // 用数组装 resolver：直接写 `let r: ((v: unknown) => void) | null = null` 会被
    // 控制流分析收窄成 `null`（赋值发生在闭包里，TS 看不见），调用处就成了 never。
    const resolvers: Array<(value: unknown) => void> = [];
    chromeStub.runtime.sendMessage = (message: unknown) => {
      delivered.push(message);
      // 第一条永不兑现 = 挂起期间"请求发出去了、响应永远回不来"的真实形态。
      if (delivered.length === 1) return new Promise<never>(() => {});
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    };

    vi.useFakeTimers();
    const pending = dispatchWithoutFallbackTimer(contentListener, MSG.TRANSLATE_PAGE);
    for (let i = 0; i < 8; i += 1) await vi.advanceTimersByTimeAsync(0);
    expect(delivered).toHaveLength(1);
    expect(bodyTextOf(hosts()[0])).toContain('翻译中…');

    // 正常心跳与被节流的隐藏页（每分钟一次）都不该动手——阈值 120 秒正是为此而设。
    await vi.advanceTimersByTimeAsync(5_000);
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(delivered).toHaveLength(1);

    // 真挂起：时钟又跳 150 秒，回调一次都没跑。
    vi.setSystemTime(Date.now() + 150_000);
    await vi.advanceTimersByTimeAsync(5_000);

    // 看门狗必须发现缺口：把这一批标成 stale 并**重发**（不是静默、也不是直接判失败）。
    expect(delivered.length).toBeGreaterThanOrEqual(2);
    const text = bodyTextOf(hosts()[0]);
    expect(text).toContain('挂起');
    expect(text).not.toContain('翻译中…');

    // 重发的那一次正常回来后，这一批要能从 stale 走到成功，且**整轮能收尾**——
    // 首发那个僵尸请求永远不兑现，等它的实现会让弹窗进度永远停在 0/1。
    expect(resolvers).toHaveLength(1);
    const items = (delivered[0] as { payload: { items: Array<{ id: string; text: string }> } }).payload.items;
    resolvers[0]?.({ ok: true, results: items.map((item) => ({ id: item.id, text: translate(item.text) })) });
    const state = await pending;
    expect(state).toEqual({ translated: true, mode: 'translated-only', total: 1, done: 1, failed: 0 });
    expect(bodyTextOf(hosts()[0])).toBe(translate('Hello world'));

    chromeStub.runtime.sendMessage = originalSendMessage;
  });

  /**
   * 排队态与请求态在 DOM 上必须分得开。40 段 / 每批 12 段 = 4 批，并发设定 3 但
   * **slow start 从 2 档起步** ⇒ 两批在飞、两批还在排队；两批混在一起显示同一句占位文本时，
   * 用户无法判断"是没在动，还是动得慢"——这正是真机上被当成卡死的那个体感。
   */
  it('整页翻译中：在飞的批显示「翻译中…」、还在排队的批显示「排队中…」', async () => {
    mount(Array.from({ length: 40 }, (_, i) => `<p>Paragraph number ${i + 1} has enough letters here</p>`).join(''));
    const { contentListener } = await loadContentScript();

    const originalSendMessage = chromeStub.runtime.sendMessage;
    const delivered: unknown[] = [];
    chromeStub.runtime.sendMessage = (message: unknown) => {
      delivered.push(message);
      return new Promise<never>(() => {});
    };
    vi.useFakeTimers();
    void dispatchWithoutFallbackTimer(contentListener, MSG.TRANSLATE_PAGE);
    for (let i = 0; i < 8; i += 1) await vi.advanceTimersByTimeAsync(0);

    const texts = hosts().map((h) => bodyTextOf(h));
    const fetching = texts.filter((t) => t === '翻译中…').length;
    const queued = texts.filter((t) => t === '排队中…').length;
    expect(texts).toHaveLength(40);
    expect(fetching).toBeGreaterThan(0);
    expect(queued).toBeGreaterThan(0);
    expect(fetching + queued).toBe(40);
    // 在飞的数量应与"起步档 × 每批段数"对上（2 批 × 12 段），排队的是剩下两批。
    expect(fetching).toBe(24);
    expect(queued).toBe(16);
    expect(delivered).toHaveLength(2);

    chromeStub.runtime.sendMessage = originalSendMessage;
    // 这一轮故意不收尾（所有请求都不兑现）：`pending` 不 await，用例只验 DOM 两态。
  });

  /**
   * 进度条按批推进，且**每步都不超过总数**（`finished + failedIds ≤ segments` 这条不变量
   * 在挂起重发路径下同样成立——重发前会先收回失败标记，见 `freezeWatch.add` 那段）。
   * 一轮结束、以及还原之后，进度条必须消失：留着它就是一句过期的话。
   *
   * 顺带钉住轮末补译的**记账**：那 12 段补译成功之后要从「失败」挪回「已译」，
   * 不能同一段既算已译又算失败。
   */
  it('页面级进度按批推进，收尾与还原时撤掉', async () => {
    mount(Array.from({ length: 40 }, (_, i) => `<p>Paragraph number ${i + 1} has enough letters here</p>`).join(''));
    const { contentListener } = await loadContentScript();

    const originalSendMessage = chromeStub.runtime.sendMessage;
    const resolvers: Array<(value: unknown) => void> = [];
    const items: Array<Array<{ id: string; text: string }>> = [];
    chromeStub.runtime.sendMessage = (message: unknown) => {
      items.push((message as { payload: { items: Array<{ id: string; text: string }> } }).payload.items);
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    };

    const progressText = () =>
      document.getElementById('jy-progress')?.shadowRoot?.querySelector('.jy-progress-box')?.textContent ?? null;
    const assertInvariant = () => {
      const matched = /已译 (\d+)\/(\d+) 段/.exec(progressText() ?? '');
      expect(matched).not.toBeNull();
      expect(Number(matched?.[1])).toBeLessThanOrEqual(Number(matched?.[2]));
      return Number(matched?.[1]);
    };

    const state = dispatchWithoutFallbackTimer(contentListener, MSG.TRANSLATE_PAGE);
    await flush();

    expect(resolvers).toHaveLength(2);
    expect(progressText()).toBe('已译 0/40 段');

    const reply = (n: number) =>
      resolvers[n]?.({ ok: true, results: items[n].map((item) => ({ id: item.id, text: translate(item.text) })) });
    /** 整批条目级失败（限流的真实形状：`ok: true` + 每条 `text: null`）。 */
    const failAll = (n: number) =>
      resolvers[n]?.({
        ok: true,
        results: items[n].map((item) => ({ id: item.id, text: null, code: 'RATE_LIMIT', message: '接口限流，请稍后重试' })),
      });

    reply(0);
    await flush();
    expect(assertInvariant()).toBe(12);
    // 第一批落地后排队的那一批进池（slow start 的 2 档里空出一个位子）。
    expect(resolvers).toHaveLength(3);

    // 失败的一批**不进「已译」**，而是单独露出来：标签说的是"已译"。
    failAll(1);
    await flush();
    expect(progressText()).toBe('已译 12/40 段 · 失败 12');
    expect(assertInvariant()).toBe(12);
    // 这一批的 429 同时把阀降到 1：在飞的那一批之外不再放新的。
    expect(resolvers).toHaveLength(3);

    reply(2);
    await flush();
    expect(progressText()).toBe('已译 24/40 段 · 失败 12');

    reply(3);
    await waitForRequests(resolvers, 5);
    // 第四批只有 4 段（40 = 12 + 12 + 12 + 4）。
    expect(progressText()).toBe('已译 28/40 段 · 失败 12');
    // 轮末补译：那 12 段这一遍译出来了，「失败」跟着清零。
    reply(4);
    expect(await state).toMatchObject({ done: 40, failed: 0 });
    expect(progressText()).toBeNull();

    chromeStub.runtime.sendMessage = originalSendMessage;
  });

  /**
   * 后台推来的"第 n 次尝试"要落在**正在飞的那几段**上：排队中的段还没开始，
   * 已经出结果的段更不该被改回去。这是页面上唯一能区分"接口在退避"与"接口就是慢"的信号。
   */
  it('收到 jinyi:attempt 时，在飞的那几段显示「重试中(第 n 次)」', async () => {
    mount(Array.from({ length: 40 }, (_, i) => `<p>Paragraph number ${i + 1} has enough letters here</p>`).join(''));
    const { contentListener } = await loadContentScript();

    const originalSendMessage = chromeStub.runtime.sendMessage;
    let sessionId = '';
    const sentItems: Array<Array<{ id: string }>> = [];
    chromeStub.runtime.sendMessage = (message: unknown) => {
      sessionId = (message as { payload: { sessionId: string } }).payload.sessionId;
      sentItems.push((message as { payload: { items: Array<{ id: string }> } }).payload.items);
      return new Promise<never>(() => {});
    };
    vi.useFakeTimers();
    void dispatchWithoutFallbackTimer(contentListener, MSG.TRANSLATE_PAGE);
    for (let i = 0; i < 8; i += 1) await vi.advanceTimersByTimeAsync(0);
    expect(sentItems).toHaveLength(2); // slow start 的起步档

    const firstBatchIds = sentItems[0].map((item) => item.id);
    // 这是一条"推"消息：内容脚本处理完**不回应也不保持通道**（后台发它只是为了改文案）。
    const handled = contentListener({ type: MSG.ATTEMPT, payload: { sessionId, ids: firstBatchIds, attempt: 2 } }, {}, () => {});
    expect(handled).toBe(false);

    const textFor = (id: string) =>
      bodyTextOf(document.querySelector(`jy-translation[data-jy-for="${id}"]`) as Element);
    expect(textFor(firstBatchIds[0])).toBe('重试中(第 2 次)');
    // 没被点名的段：另一批在飞（翻译中…）、剩下两批排队（排队中…），都不该被改。
    const others = hosts().filter((h) => !firstBatchIds.includes(h.getAttribute('data-jy-for') ?? ''));
    expect(others.map(bodyTextOf).every((t) => t === '翻译中…' || t === '排队中…')).toBe(true);

    chromeStub.runtime.sendMessage = originalSendMessage;
  });

  /**
   * 阀与 slow start 真的接在池上：开局只有 2 路在飞（不是用户设定的 3 路），一批回报
   * 429 之后腾出来的那个位子**不该**立刻被下一批占走，回升要攒够连续干净批次。
   * 只测 throttle 自己的升降档不算数——那几档并发是 `runPool` 读的，接线断了单元全绿
   * 页面照样满并发。
   *
   * 顺带走完补译的**成功**分支：第一遍只丢回 10 段，补译那一遍就该把它们译出来
   * （`done` 40 / `failed` 0 钉住"失败标记被收回、没被双计"）。
   */
  it('一批里出现 429 时本轮并发立刻降一档：后续批次不再并行发出', async () => {
    mount(Array.from({ length: 40 }, (_, i) => `<p>Paragraph number ${i + 1} has enough letters here</p>`).join(''));
    const { contentListener } = await loadContentScript();

    const originalSendMessage = chromeStub.runtime.sendMessage;
    const resolvers: Array<(value: unknown) => void> = [];
    const items: Array<Array<{ id: string; text: string }>> = [];
    chromeStub.runtime.sendMessage = (message: unknown) => {
      items.push((message as { payload: { items: Array<{ id: string; text: string }> } }).payload.items);
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    };
    const rateLimited = async (n: number) => {
      resolvers[n]?.({
        ok: true,
        results: items[n].map((item) => ({ id: item.id, text: null, code: 'RATE_LIMIT', message: '接口限流，请稍后重试' })),
      });
      await flush();
    };
    const replied = async (n: number) => {
      resolvers[n]?.({ ok: true, results: items[n].map((item) => ({ id: item.id, text: translate(item.text) })) });
      await flush();
    };

    const state = dispatchWithoutFallbackTimer(contentListener, MSG.TRANSLATE_PAGE);
    await waitForRequests(resolvers, 2);
    expect(resolvers).toHaveLength(2); // slow start：2 路起步，不是满宽的 3

    // 第一批整批 429 → 阀降一档到 1：它腾出来的位子不该被下一批占走（没有阀就会放出第 3 路）。
    await rateLimited(0);
    expect(resolvers).toHaveLength(2);

    // 第二批干净落地 → 在飞的归零，池这时只放出**一个**（不是两个）。
    await replied(1);
    expect(resolvers).toHaveLength(3);

    await replied(2);
    expect(resolvers).toHaveLength(4);

    // 四批都有结论 → 轮末补译那一遍开始，且**只带第一批那几段**（其余 30 段已经译好了）。
    await replied(3);
    await waitForRequests(resolvers, 5);
    expect(items[4].map((item) => item.id)).toEqual(items[0].map((item) => item.id));

    await replied(4);
    expect(await state).toMatchObject({ done: 40, failed: 0 });
    // 补译译出来的那 10 段落在页面上就是译文，不留红字。
    expect(hosts().filter((host) => bodyTextOf(host).includes('重试')).length).toBe(0);

    chromeStub.runtime.sendMessage = originalSendMessage;
  });

  /**
   * 轮末补译**只跑一遍**：供应商持续限流时，"补译完还是失败"就该停在失败态给用户
   * 「重试」按钮，而不是在轮末无限补译。
   * 同时钉住进度条的撤除时机——它必须等补译那遍也结束才消失，否则用户先看到 100%、
   * 再看着红字一批批冒出来。
   */
  it('轮末补译只跑一遍，进度条等补译结束才撤掉', async () => {
    mount(Array.from({ length: 40 }, (_, i) => `<p>Paragraph number ${i + 1} has enough letters here</p>`).join(''));
    const { contentListener } = await loadContentScript();

    const originalSendMessage = chromeStub.runtime.sendMessage;
    const resolvers: Array<(value: unknown) => void> = [];
    const items: Array<Array<{ id: string; text: string }>> = [];
    chromeStub.runtime.sendMessage = (message: unknown) => {
      items.push((message as { payload: { items: Array<{ id: string; text: string }> } }).payload.items);
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    };
    const rateLimited = (n: number) => {
      resolvers[n]?.({
        ok: true,
        results: items[n].map((item) => ({ id: item.id, text: null, code: 'RATE_LIMIT', message: '接口限流，请稍后重试' })),
      });
    };
    const progressText = () =>
      document.getElementById('jy-progress')?.shadowRoot?.querySelector('.jy-progress-box')?.textContent ?? null;

    const state = dispatchWithoutFallbackTimer(contentListener, MSG.TRANSLATE_PAGE);
    // 40 段 → 4 批，每一批都整批 429。
    for (let n = 0; n < 4; n += 1) {
      await waitForRequests(resolvers, n + 1);
      rateLimited(n);
    }

    // 补译那一遍开始了：进度条还在，且仍然如实报着失败（它不能先宣布"全译完了"）。
    await waitForRequests(resolvers, 5);
    expect(progressText()).toContain('失败');
    // 四批全部 429 → 补译那一遍同样是 4 批，一共 8 个请求，不会有第三遍。
    for (let n = 4; n < 8; n += 1) {
      await waitForRequests(resolvers, n + 1);
      rateLimited(n);
    }
    expect(await state).toMatchObject({ done: 0, failed: 40 });

    expect(resolvers).toHaveLength(8);
    expect(progressText()).toBeNull();
    expect(hosts().every((host) => bodyTextOf(host).includes('重试'))).toBe(true);

    chromeStub.runtime.sendMessage = originalSendMessage;
  });

  /** 退避表与页面超时的对账：延长退避不能延长成"必定超时"。 */
  it('429 的退避总时长必须小于页面超时的下限', async () => {
    const { BACKOFF_TABLES } = await import('../../src/background/scheduler');
    const longest = Math.max(
      BACKOFF_TABLES.default.reduce((a, b) => a + b, 0),
      BACKOFF_TABLES.rateLimit.reduce((a, b) => a + b, 0),
    );
    expect(longest).toBeLessThan(BACKGROUND_TIMEOUT_MS);
  });

  it('响应级失败（ok: false）时标注该批条目并弹一次提示', async () => {
    mount('<p>Hello world</p><p>Second paragraph here</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation((_message, _sender, sendResponse) => {
      sendResponse({ ok: false, code: 'RATE_LIMIT', message: '接口限流，请稍后重试' });
      return true;
    });

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(state.failed).toBe(2);
    expect(hosts().every((host) => hasRetryButton(host))).toBe(true);
    expect(document.getElementById('jy-toast')?.shadowRoot?.textContent).toContain('限流');
  });

  it('响应级失败只算在本批头上：另一批已经译好的片段不会被算成失败', async () => {
    // 一批失败、一批成功要真的分成两批才会发生（审查探针用的是 1 条一批）。
    await chromeStub.storage.local.set({
      'jinyi:settings': { version: 1, maxSegmentsPerBatch: 1, concurrency: 1 },
    });
    mount('<p>First text</p><p>Second text</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation((message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      const { items } = asTranslateRequest(message).payload;
      if (items[0]?.text === 'First text') {
        sendResponse({ ok: false, code: 'RATE_LIMIT', message: '接口限流，请稍后重试' });
        return true;
      }
      sendResponse({ ok: true, results: items.map((item) => ({ id: item.id, text: translate(item.text) })) });
      return true;
    });

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    // 标整页的写法会让"已经显示译文"的那段也算进 failed：done + failed > total（审查实测 1 + 2 > 2）。
    expect(state).toEqual({ translated: true, mode: 'translated-only', total: 2, done: 1, failed: 1 });
    expect(authedHosts()).toHaveLength(1);
    expect(bodyTextOf(authedHosts()[0])).toBe(translate('Second text'));
    // 失败批的条目照常标注并带重试按钮，整轮跑完弹一次提示。
    expect(hosts().filter((host) => hasRetryButton(host))).toHaveLength(1);
    expect(document.getElementById('jy-toast')?.shadowRoot?.textContent).toContain('限流');
  });

  it('响应里 results 是 undefined 时整批标注失败态并给重试，页面不会卡在「翻译中…」', async () => {
    mount('<p>Hello world</p><p>Second paragraph here</p>');
    const { worker, contentListener } = await loadContentScript();
    // 形状不符的响应：跨进程边界上类型断言是拦不住它的（真机上这就是后台/引擎版本不匹配）。
    worker.mockImplementation((message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      sendResponse({ ok: true });
      return true;
    });

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(hosts()).toHaveLength(2);
    for (const host of hosts()) {
      expect(bodyTextOf(host)).not.toContain('翻译中…');
      expect(hasRetryButton(host)).toBe(true);
    }
    expect(state).toEqual({ translated: true, mode: 'translated-only', total: 2, done: 0, failed: 2 });
    // 响应形状不对是一种失败，不是"什么也没发生"：用户至少要知道出了什么事。
    expect(document.getElementById('jy-toast')?.shadowRoot?.textContent).toContain('响应');
  });

  it('results 里的元素形状不对时：好的条目照常显示译文，坏的条目失败态可重试', async () => {
    mount('<p>Hello world</p><p>Second paragraph here</p><p>Third paragraph here</p>');
    const { worker, contentListener } = await loadContentScript();
    // 逐条坏形状混一条好的：一条是字符串（连对象都不是）、一条缺 id，
    // 剩下那条带着真 id 的必须照常落地（不能因为同批里有坏形状就整批丢弃）。
    worker.mockImplementation((message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      const { items } = asTranslateRequest(message).payload;
      sendResponse({
        ok: true,
        results: items.map((item) => {
          if (item.text === 'Hello world') return 'oops';
          if (item.text === 'Second paragraph here') return { text: '没有 id' };
          return { id: item.id, text: translate(item.text) };
        }),
      });
      return true;
    });

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(state).toEqual({ translated: true, mode: 'translated-only', total: 3, done: 1, failed: 2 });
    expect(hosts()).toHaveLength(3);
    // 带真 id 的那条照常显示译文。注意不能用 `authedHosts()`（它按"含译字"筛）：
    // 失败文案「翻译响应格式不正确」里也有"译"字，那样三条都算"有译文"。
    const done = hosts().filter((host) => bodyTextOf(host).startsWith('译:'));
    expect(done).toHaveLength(1);
    expect(bodyTextOf(done[0])).toBe(translate('Third paragraph here'));
    // 形状不对的两条：明确失败态 + 可重试，绝不停在 pending。
    for (const host of hosts()) expect(bodyTextOf(host)).not.toContain('翻译中…');
    const broken = hosts().filter((host) => bodyTextOf(host).includes('翻译响应格式不正确'));
    expect(broken).toHaveLength(2);
    for (const host of broken) expect(hasRetryButton(host)).toBe(true);
    expect(document.getElementById('jy-toast')?.shadowRoot?.textContent).toContain('响应');
  });

  it('同一条消息重复发送不会出现第二个 toast 节点', async () => {
    mount('<p>First text</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(engineErrorReply('AUTH', '尚未填写 API Key，请在设置中配置'));

    await dispatch(contentListener, MSG.TRANSLATE_PAGE);
    // 还原后重来一次：第二次的 toast 应该替换掉第一个，而不是叠两个。
    await dispatch(contentListener, MSG.RESTORE_PAGE);
    await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(document.querySelectorAll('#jy-toast')).toHaveLength(1);
  });

  it('设置读不出来（版本高于本代码）时给出提示，而不是把弹窗吊死', async () => {
    // loadSettings 遇到比本代码更新的版本号会抛错——这是设置损坏/扩展回退的真实路径。
    await chromeStub.storage.local.set({ 'jinyi:settings': { version: 99 } });
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    // 响应必须到达（否则弹窗那边等到端口超时，用户只看到按钮没反应）。
    expect(state).toEqual({ translated: false, mode: 'translated-only', total: 0, done: 0, failed: 0 });
    expect(translateRequests(worker)).toHaveLength(0);
    expect(document.getElementById('jy-toast')?.shadowRoot?.textContent).toContain('设置版本');
  });
});

/**
 * 页面级提示的**择一**规则：`AUTH` > `RATE_LIMIT` > 其它。
 *
 * 反例（曾经的行为）：`lastError` 是无条件覆盖——第 1 批 AUTH（用户该去设置页填 Key）、
 * 第 5 批 NETWORK（瞬时抖动）时，最后弹出的是 NETWORK 那条。最需要用户采取行动
 * 的提示恰好最容易被后到的批次顶掉。以下用例两个方向都钉：把先后反过来，弹出的
 * **仍然**必须是优先级高的那条——证明判据是错误码，不是写入顺序。
 *
 * 每段独立成批（maxSegmentsPerBatch: 1）且并发 1：批次按文档顺序**依次**跑完，
 * "先到/后到"才由用例说了算，不是竞速的偶然结果。
 */
describe('内容脚本编排：页面级提示按错误码优先级择一', () => {
  const AUTH_MESSAGE = '尚未填写 API Key，请在设置中配置';
  // ⚠ **只改前缀，必须留着 `socket hang up`**：下面四条用例（共六处断言）用 `not.toContain('socket hang up')`
  // 证明"这条 toast 没被后到的 NETWORK 顶掉"。把整句换掉会让那四条**静默变成恒真式**。
  const NETWORK_MESSAGE = '接口请求失败：socket hang up';
  const RATE_LIMIT_MESSAGE = '请求过于频繁（429），已暂停写入';

  /** 逐条失败（条目级，后台 translateBatch 的真实形状）；映射外的文本回成功。 */
  function codedFailureReply(
    byText: Record<string, { code: TranslateItemResult['code']; message: string }>,
  ): FakeWorker {
    return (message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      const { items } = asTranslateRequest(message).payload;
      sendResponse({
        ok: true,
        results: items.map((item) => {
          const entry = byText[item.text];
          return entry === undefined
            ? { id: item.id, text: translate(item.text) }
            : failure(item.id, entry.code, entry.message);
        }),
      });
      return true;
    };
  }

  async function serialSingleSegmentBatches(): Promise<void> {
    await chromeStub.storage.local.set({
      'jinyi:settings': { version: 1, maxSegmentsPerBatch: 1, concurrency: 1 },
    });
  }

  function toastText(): string {
    return document.getElementById('jy-toast')?.shadowRoot?.textContent ?? '';
  }

  /** 跑一整轮并返回 toast 文案；结束后还原并清掉节点，供同一个用例做正反两轮。 */
  async function round(contentListener: MessageListener): Promise<string> {
    await dispatch(contentListener, MSG.TRANSLATE_PAGE);
    const text = toastText();
    await dispatch(contentListener, MSG.RESTORE_PAGE);
    clearToast();
    return text;
  }

  it('AUTH 优先于 NETWORK：无论谁先到（NETWORK 文案绝不吞掉填 Key 的提示）', async () => {
    await serialSingleSegmentBatches();
    mount('<p>Alpha text</p><p>Beta text</p>');
    const { worker, contentListener } = await loadContentScript();

    // 正向：第 1 批 AUTH、第 2 批 NETWORK——旧实现弹出的是后写入的 NETWORK。
    worker.mockImplementation(
      codedFailureReply({
        'Alpha text': { code: 'AUTH', message: AUTH_MESSAGE },
        'Beta text': { code: 'NETWORK', message: NETWORK_MESSAGE },
      }),
    );
    const forward = await round(contentListener);
    expect(forward).toContain('尚未填写 API Key');
    expect(forward).not.toContain('socket hang up');

    // 反向：第 1 批 NETWORK、第 2 批 AUTH——弹出的仍然是 AUTH。
    // 两条合在一起证明"弹哪条"不由批次先后决定。
    worker.mockImplementation(
      codedFailureReply({
        'Alpha text': { code: 'NETWORK', message: NETWORK_MESSAGE },
        'Beta text': { code: 'AUTH', message: AUTH_MESSAGE },
      }),
    );
    const backward = await round(contentListener);
    expect(backward).toContain('尚未填写 API Key');
    expect(backward).not.toContain('socket hang up');
  });

  it('AUTH 优先于 NETWORK 且整轮只弹一次（同码多条也只在收尾弹一条）', async () => {
    await serialSingleSegmentBatches();
    mount('<p>Alpha text</p><p>Beta text</p><p>Gamma text</p>');
    const { worker, contentListener } = await loadContentScript();
    const toasts = watchToastInserts();
    worker.mockImplementation(
      codedFailureReply({
        'Alpha text': { code: 'AUTH', message: AUTH_MESSAGE },
        'Beta text': { code: 'NETWORK', message: NETWORK_MESSAGE },
        'Gamma text': { code: 'NETWORK', message: NETWORK_MESSAGE },
      }),
    );

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(state.failed).toBe(3);
    expect(toastText()).toContain('尚未填写 API Key');
    expect(toastText()).not.toContain('socket hang up');
    // 三个批次都有页面级候选，弹出次数仍然只有 1。
    expect(toasts.count()).toBe(1);
    toasts.stop();
  });

  it('RATE_LIMIT 优先于 NETWORK（但低于 AUTH）：两个方向都钉', async () => {
    await serialSingleSegmentBatches();
    mount('<p>Alpha text</p><p>Beta text</p>');
    const { worker, contentListener } = await loadContentScript();

    // 限流先到、网络抖动后到：弹限流。
    worker.mockImplementation(
      codedFailureReply({
        'Alpha text': { code: 'RATE_LIMIT', message: RATE_LIMIT_MESSAGE },
        'Beta text': { code: 'NETWORK', message: NETWORK_MESSAGE },
      }),
    );
    const forward = await round(contentListener);
    expect(forward).toContain('429');
    expect(forward).not.toContain('socket hang up');

    // 反过来：仍然弹限流。
    worker.mockImplementation(
      codedFailureReply({
        'Alpha text': { code: 'NETWORK', message: NETWORK_MESSAGE },
        'Beta text': { code: 'RATE_LIMIT', message: RATE_LIMIT_MESSAGE },
      }),
    );
    const backward = await round(contentListener);
    expect(backward).toContain('429');
    expect(backward).not.toContain('socket hang up');

    // AUTH 高于 RATE_LIMIT：限流先到也要被鉴权失败顶掉。
    worker.mockImplementation(
      codedFailureReply({
        'Alpha text': { code: 'RATE_LIMIT', message: RATE_LIMIT_MESSAGE },
        'Beta text': { code: 'AUTH', message: AUTH_MESSAGE },
      }),
    );
    const withAuth = await round(contentListener);
    expect(withAuth).toContain('尚未填写 API Key');
    expect(withAuth).not.toContain('429');
  });

  it('响应级失败（ok: false）也参与优先级：后到的 ok:false NETWORK 不顶掉先到的条目级 AUTH', async () => {
    await serialSingleSegmentBatches();
    mount('<p>Alpha text</p><p>Beta text</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation((message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      const { items } = asTranslateRequest(message).payload;
      if (items[0]?.text === 'Alpha text') {
        sendResponse({ ok: true, results: items.map((item) => failure(item.id, 'AUTH', AUTH_MESSAGE)) });
        return true;
      }
      sendResponse({ ok: false, code: 'NETWORK', message: NETWORK_MESSAGE });
      return true;
    });

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(state.failed).toBe(2);
    expect(toastText()).toContain('尚未填写 API Key');
    expect(toastText()).not.toContain('socket hang up');
  });
});

/**
 * 整页翻译的**页内文本去重**（分批之前归并，见 translatePage）：
 *
 * 调度器只在单批内按文本去重，批次之间互相看不见——实测 apple.com 首页「Store」出现
 * 59 次、「Learn more」9 次，按默认 12 段/批要发 5 次重复请求。这里要求内容脚本在
 * **分批之前**按文本归并：唯一文本只请求一次，结果摊回给所有同文本段。
 *
 * 注意两条不变式（同样是断言的一部分）：
 * - 渲染、失败态、`finished`/`failedIds` 计数都按**段**算——去重省的是请求，不是段落；
 * - 重试只重试被点的那一段，不连带把同文本的其他段一起重译。
 */
describe('内容脚本编排：同一页面的重复文本去重到一次请求', () => {
  it('60 段相同 + 2 段不同：唯一文本各请求一次，62 段全部落地译文，计数按段算', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 60; i += 1) lines.push('<p>Learn more</p>');
    lines.push('<p>Unique one</p>', '<p>Unique two</p>');
    mount(lines.join(''));
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    const texts = sentBatches(worker).flat().map((item) => item.text);
    // 每个唯一文本恰好一次——60 段 'Learn more' 不再摊成 5 批重发。
    expect(texts.filter((text) => text === 'Learn more')).toHaveLength(1);
    expect(texts.filter((text) => text === 'Unique one')).toHaveLength(1);
    expect(texts.filter((text) => text === 'Unique two')).toHaveLength(1);
    // 3 个唯一文本远不到 12 段/批的上限：整页恰好一个请求。
    expect(sentBatches(worker)).toHaveLength(1);
    // 统计按段：62 段全部完成，不是"去重后 3 段"。
    expect(state).toEqual({ translated: true, mode: 'translated-only', total: 62, done: 62, failed: 0 });
    expect(hosts()).toHaveLength(62);
    expect(hosts().filter((host) => bodyTextOf(host) === translate('Learn more'))).toHaveLength(60);
    expect(hosts().filter((host) => bodyTextOf(host) === translate('Unique one'))).toHaveLength(1);
    expect(hosts().filter((host) => bodyTextOf(host) === translate('Unique two'))).toHaveLength(1);
  });

  it('同文本段全部进失败态；点其中一段的重试只重译那一段', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 60; i += 1) lines.push('<p>Dup text</p>');
    lines.push('<p>Unique one</p>');
    mount(lines.join(''));
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation((message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      const { items } = asTranslateRequest(message).payload;
      sendResponse({
        ok: true,
        results: items.map((item) =>
          item.text === 'Dup text' ? failure(item.id, 'NETWORK', '网络抖动') : { id: item.id, text: translate(item.text) },
        ),
      });
      return true;
    });

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    // 去重后整页只有 2 个唯一文本 → 一个请求；但失败计数仍是 60 段。
    expect(sentBatches(worker)).toHaveLength(1);
    expect(state).toEqual({ translated: true, mode: 'translated-only', total: 61, done: 1, failed: 60 });
    const broken = hosts().filter((host) => bodyTextOf(host).includes('网络抖动'));
    expect(broken).toHaveLength(60);
    for (const host of broken) expect(hasRetryButton(host)).toBe(true);

    // 重试那一段**之前**先把对端换成回成功：只有被点的那一段会重发。
    worker.mockImplementation(autoReply());
    worker.mockClear();
    const firstBroken = broken[0]?.shadowRoot?.querySelector('.jy-retry') as HTMLButtonElement | null;
    expect(firstBroken).not.toBeNull();
    firstBroken?.click();
    await settle();

    const requests = translateRequests(worker);
    expect(requests).toHaveLength(1);
    expect(requests[0].payload.items).toHaveLength(1);
    expect(requests[0].payload.items[0]?.text).toBe('Dup text');
    // 只那一段有了译文；其余 59 段仍停在失败态（**没有**被连带重译）。
    expect(hosts().filter((host) => bodyTextOf(host) === translate('Dup text'))).toHaveLength(1);
    expect(hosts().filter((host) => bodyTextOf(host).includes('网络抖动'))).toHaveLength(59);
    const after = await dispatch(contentListener, MSG.GET_PAGE_STATE);
    expect(after).toEqual({ translated: true, mode: 'translated-only', total: 61, done: 2, failed: 59 });
  });

  it('同文本段的重试各自独立：再点另一段也只重发那一段', async () => {
    mount('<p>Dup text</p><p>Dup text</p><p>Dup text</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(engineErrorReply('NETWORK', '网络抖动'));

    await dispatch(contentListener, MSG.TRANSLATE_PAGE);
    expect(sentBatches(worker).flat().map((item) => item.text)).toEqual(['Dup text']);

    worker.mockImplementation(autoReply());
    worker.mockClear();
    const buttons = hosts().map((host) => host.shadowRoot?.querySelector('.jy-retry') as HTMLButtonElement | null);
    buttons[2]?.click();
    await settle();

    expect(translateRequests(worker)).toHaveLength(1);
    expect(hosts().filter((host) => bodyTextOf(host) === translate('Dup text'))).toHaveLength(1);
    expect(hosts().filter((host) => bodyTextOf(host).includes('网络抖动'))).toHaveLength(2);
    // 前两段仍可各自点重试（互不牵连）。
    expect(hasRetryButton(hosts().find((host) => bodyTextOf(host).includes('网络抖动')) as Element)).toBe(true);
    void buttons;
  });
});

/**
 * 页面级假名上下文（修「纯汉字日文被静默跳过」的已知限制）：
 *
 * `shouldSkip` 在单段层面分不出"中文"与"只用汉字的日文"，所以采集前对整页做一次
 * 廉价扫描（`document.body.textContent` 是否含假名），结果作为本轮判据传给采集层：
 * 含假名 → 本轮不因"看起来已是中文"而跳过；不含假名 → 行为与今天逐字相同
 * （中文页面翻中文仍然零请求）。扫描每轮只做一次，绝不是每段一次。
 */
describe('内容脚本编排：含假名页面的纯汉字段落不再被跳过', () => {
  /**
   * 数 `document.body.textContent` 被读了多少次（假名扫描的读数）。
   * 在 body 上盖一个**自有**访问器、代理回原型 getter：jsdom 里现有生产代码
   * 没有任何一处读 body.textContent（extractor 走 childNodes / nodeValue），
   * 所以这里的计数只可能来自本轮页面扫描。用例结束必须还原，否则会漏进后续用例。
   */
  function spyOnBodyTextContent(): { count: () => number; restore: () => void } {
    const descriptor = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
    const originalGet = descriptor?.get;
    if (typeof originalGet !== 'function') throw new Error('textContent 必须是 Node.prototype 上的访问器');
    let reads = 0;
    Object.defineProperty(document.body, 'textContent', {
      configurable: true,
      get(): string | null {
        reads += 1;
        return originalGet.call(this) as string | null;
      },
    });
    return {
      count: () => reads,
      restore: () => {
        delete (document.body as unknown as { textContent?: unknown }).textContent;
      },
    };
  }

  it('日文页面（含假名）：纯汉字段落照常送翻并落地译文', async () => {
    // '日本橋三丁目' 不含任何假名、也没有简繁特征字——默认判据下"已是简体中文"，
    // 修复前会被整段静默跳过；但它躺在一个有假名的页面上，更可能是日文地名。
    mount('<p>本日はお日柄もよく</p><p>日本橋三丁目</p><p>English side note here</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    const texts = sentBatches(worker).flat().map((item) => item.text);
    expect(texts).toContain('日本橋三丁目');
    expect(state).toEqual({ translated: true, mode: 'translated-only', total: 3, done: 3, failed: 0 });
    expect(hosts().filter((host) => bodyTextOf(host) === translate('日本橋三丁目'))).toHaveLength(1);
  });

  it('纯中文页面（无假名）目标中文：仍然整体跳过、零请求——旧行为逐字不变', async () => {
    mount('<p>这是一段中文内容</p><p>另一段中文内容在这里</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(sentBatches(worker)).toEqual([]);
    expect(state).toEqual({ translated: false, mode: 'translated-only', total: 0, done: 0, failed: 0 });
    expect(document.getElementById('jy-toast')?.shadowRoot?.textContent).toContain('没有找到需要翻译的内容');
  });

  it('页面扫描整轮只做一次：60 段页面里 body 全文只读一遍', async () => {
    const lines: string[] = ['<p>本日はお日柄もよく</p>'];
    for (let i = 0; i < 60; i += 1) lines.push(`<p>段落${String(i)}号の内容です</p>`);
    mount(lines.join(''));
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());
    const scan = spyOnBodyTextContent();
    try {
      await dispatch(contentListener, MSG.TRANSLATE_PAGE);
      // 恰好 2 次（T4 之前是 1 次）：
      //   ① 页面级假名扫描 1 次；
      //   ② 正文识别给 body 打的那个基线分 1 次（`pickMainRoot` 要比"候选 vs 整页"）。
      // 两个都是**每轮一次**，不是每段一次。0 = 没扫描（纯汉字段会被跳过），
      // 61 = 每段扫一遍（性能红线，这条用例真正要挡的那一头）。
      expect(scan.count()).toBe(2);
      // 扫描确实用上了：全部段落都进了请求（含无假名的纯汉字段）。
      expect(sentBatches(worker).flat()).toHaveLength(61);
    } finally {
      scan.restore();
    }
  });
});

/**
 * 重试的语言来源（一致性问题）：整页与增量都吃 `pageSnapshot`——"中途改语言，
 * 本页面要重来才生效"是快照写明的语义。重试若改用**当前**设置，用户改过目标语言后
 * 点某个旧失败段的重试，就会出现"那一段新语言、其余旧语言"的一语双语墙。
 * 另一半分工（Key / 接口配置走最新值）由 `tests/background/service-worker.test.ts`
 * 钉：后台每条消息现读设置，内容脚本这条路上本来就不携带任何凭据。
 */
describe('内容脚本编排：重试语言跟随页面快照', () => {
  it('翻译时快照 zh-Hans、之后设置改成 ja：点失败段的重试仍按 zh-Hans 发请求', async () => {
    await chromeStub.storage.local.set({
      [SETTINGS_KEY]: { version: CURRENT_VERSION, targetLang: 'zh-Hans' },
    });
    mount('<p>First broken paragraph</p><p>Second fine paragraph</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation((message, _sender, sendResponse) => {
      if (!isTranslateRequest(message)) return false;
      const { items } = asTranslateRequest(message).payload;
      sendResponse({
        ok: true,
        results: items.map((item) =>
          item.text === 'First broken paragraph'
            ? failure(item.id, 'NETWORK', '网络抖动')
            : { id: item.id, text: translate(item.text) },
        ),
      });
      return true;
    });

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);
    expect(state.failed).toBe(1);
    // 整页那一批带的是快照语言。
    expect(translateRequests(worker)[0]?.payload.targetLang).toBe('zh-Hans');

    // 用户去设置页把目标语言改成 ja。
    await chromeStub.storage.local.set({
      [SETTINGS_KEY]: { version: CURRENT_VERSION, targetLang: 'ja' },
    });

    // 点失败那一段的「重试」。
    const retry = hosts()
      .find((host) => bodyTextOf(host).includes('网络抖动'))
      ?.shadowRoot?.querySelector('.jy-retry') as HTMLButtonElement | null;
    expect(retry).not.toBeNull();
    retry?.click();
    await settle();

    const requests = translateRequests(worker);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.payload.items.map((item) => item.text)).toEqual(['First broken paragraph']);
    // 承重断言：重试的语言仍是**页面快照**的 zh-Hans，不是当前设置里的 ja。
    expect(requests[1]?.payload.targetLang).toBe('zh-Hans');
  });
});

/**
 * 站点规则「永不翻译」在内容脚本里的**唯一**拦截点（规格 2026-09-18 §5 与 §11）。
 *
 * 夹具一律沿用本文件已有的三样，不另造机制：
 * ① 写设置 = `chromeStub.storage.local.set({ [SETTINGS_KEY]: { … } })`（设置每轮翻译现读，
 *    所以同一条用例中间还能改它——「守卫已收回」那条就靠这个模拟"用户去设置页解除规则"）；
 * ② 派发消息 = `dispatch(contentListener, MSG.*)`；
 * ③ "零请求" = `translateRequests(worker)`（对端替身真实收到的 TRANSLATE_TEXTS 条数）。
 * toast 的读法也用文件里到处都在用的那句
 * `document.getElementById('jy-toast')?.shadowRoot?.textContent`：已有的 `toastText()`
 * 只住在"页面级提示择一"那个 describe 内部，在本 describe 的作用域之外。
 *
 * 主机名由 `vi.stubGlobal('location', …)` 控制（实测本仓库 jsdom + vitest 5 下 `location`
 * 是可配置的访问器，stub 与 `unstubAllGlobals()` 都生效）。清理挂在下面的 `afterEach` 上而
 * **不是**每条用例末尾那一句：断言一失败就走不到末尾，泄漏的 `location` 会被后面的用例读到
 * （实测：A 条失败后 B 条读到上一条的主机名）。本仓库 `vitest.config.ts` 只有
 * `restoreMocks: true`，没有 `unstubGlobals: true`，所以 vitest 不会替谁自动 unstub——
 * "每条自己收尾"那种写法今天不出事纯属两个隐式前提（每条都先自己 stub + 这个 describe
 * 恰好住在文件末尾），而前提是会被人打破的：将来在文件尾部再追一个 describe，
 * 它就会静默继承 `blocked.example.com`。
 */
describe('内容脚本编排：站点规则「永不翻译」只拦整页翻译', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('站点规则命中 never：不采集、零请求、给一句能读懂的话', async () => {
    // 主机名要可控：内容脚本读的是 location.hostname。
    vi.stubGlobal('location', { hostname: 'blocked.example.com' });
    await chromeStub.storage.local.set({
      [SETTINGS_KEY]: {
        version: CURRENT_VERSION,
        siteRules: [{ pattern: '*.example.com', action: 'never' }],
      },
    });
    // 页面上必须有**本来会被翻走**的内容，否则"零请求"可能只是"没东西可翻"的同义反复。
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());
    const before = document.body.innerHTML;

    await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(translateRequests(worker).length).toBe(0); // 一个翻译请求都不许发出去
    expect(document.body.innerHTML).toBe(before); // 一个字节都不许多（采集的副作用也没落地）
    const toastText = document.getElementById('jy-toast')?.shadowRoot?.textContent ?? '';
    expect(toastText).toContain('永不翻译');
    // 光有"永不翻译"三个字不够：得告诉用户去哪儿解除，否则这是一句查不出原因的拒绝。
    // 解除入口是**扩展弹窗**里那条站点规则提示行的「解除」按钮（Task 3 落的）；这里指名的
    // 必须是那个真实存在的入口——"设置 › 站点规则"编辑器属单元 B，今天还不存在。
    expect(toastText).toContain('弹窗');
    // 反向也钉住：不许再指向设置页（那是把用户指进空处），也不许含糊地只说"设置里"。
    expect(toastText).not.toContain('设置');
    // 采集没跑 → 连 `data-jy-id` / `data-jy-translated` 这类"已处理"标记都不该留下
    // （innerHTML 相等已经覆盖，这里点名是因为这几处标记是"拦晚了就永久脏掉页面"的东西）。
    // 查询限定在 body 内：toast 自己就带 `data-jy-root` 且有意挂在 documentElement 上，
    // 从 document 往下找会把那句提示当成一个残留的译文宿主。
    expect(
      document.body.querySelector('[data-jy-id],[data-jy-translated],[data-jy-root],[data-jy-originals]'),
    ).toBeNull();
  });

  /**
   * 钉住**闸的落点**，而不是只钉"有没有闸"。
   *
   * 三个整页翻译入口里只有右键菜单发 `TRANSLATE_PAGE`（`background/service-worker.ts:76`）；
   * Alt+W（同文件 `:70` 的 `toggle-translate`）与弹窗主按钮（`popup/popup.ts:278`）
   * 发的都是 `TOGGLE_PAGE`——**两个入口走这一条**。拦在 `translatePage()` 里对两条都成立，
   * 但这句话必须有读数：把闸挪进消息层 `if (type === MSG.TRANSLATE_PAGE)` 那个分支
   * （最自然的错误落点）时，本 describe 其余用例派发的是 TRANSLATE_PAGE、TOGGLE_PAGE 的
   * **还原方向**与划词消息，没有一条走"未翻译 + TOGGLE_PAGE"这条路——全仓 853 条全绿。
   * 这条就是那一个读数。
   *
   * 前提是页面**还没翻译**（未翻译态才会进 `runTranslate()`；已翻译态走 restorePage()，
   * 那是隔壁那条"还原不受约束"的用例管的方向）。
   */
  it('Alt+W / 弹窗主按钮那条路（TOGGLE_PAGE）同样被拦：未翻译的 never 站不新起一轮', async () => {
    vi.stubGlobal('location', { hostname: 'blocked.example.com' });
    await chromeStub.storage.local.set({
      [SETTINGS_KEY]: {
        version: CURRENT_VERSION,
        siteRules: [{ pattern: '*.example.com', action: 'never' }],
      },
    });
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const state = await dispatch(contentListener, MSG.TOGGLE_PAGE);

    // 三条读数是同一件事的三个面：没发请求、没建宿主、状态也说"这一页没在翻译"。
    expect(translateRequests(worker).length).toBe(0);
    expect(hosts()).toHaveLength(0);
    expect(state.translated).toBe(false);
    expect(document.getElementById('jy-toast')?.shadowRoot?.textContent ?? '').toContain('永不翻译');
  });

  /**
   * 这条是「命中就拦、不看 action」那个错误实现的**唯一**见证：其余用例都只喂 never 规则，
   * 把判据写成"`matchSiteRule(...) !== null`（任意动作都拦）"在它们身上读数不变；
   * 只有这条喂 translate 动作，它一红就说明 action 被忽略了。别当成冗余删掉。
   */
  it('站点规则是 translate 动作时不拦（今天它没有可观察行为）', async () => {
    vi.stubGlobal('location', { hostname: 'other.example.com' });
    await chromeStub.storage.local.set({
      [SETTINGS_KEY]: {
        version: CURRENT_VERSION,
        siteRules: [{ pattern: 'other.example.com', action: 'translate' }],
      },
    });
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(translateRequests(worker).length).toBeGreaterThan(0);
    // "有请求出去过"太弱：一轮全失败的请求也有请求。要的是**真的翻好了**（与守卫收回那条同强度）。
    expect(state.translated).toBe(true);
    expect(hosts()).toHaveLength(1);
    expect(bodyTextOf(hosts()[0])).toBe(translate('Hello world'));
  });

  it('还原不受规则约束：已翻译的页面命中 never 也要能撤掉', async () => {
    vi.stubGlobal('location', { hostname: 'blocked.example.com' });
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());
    // 先让页面处于已翻译状态（这条用例的前提是"规则落地时页面已经翻了"：
    // never 规则在翻译完成后才写进存储，正是用户"翻完这站好烦，去设置里拉黑"的真实顺序）。
    await dispatch(contentListener, MSG.TRANSLATE_PAGE);
    expect(hosts()).toHaveLength(1);
    await chromeStub.storage.local.set({
      [SETTINGS_KEY]: {
        version: CURRENT_VERSION,
        siteRules: [{ pattern: '*.example.com', action: 'never' }],
      },
    });

    // TOGGLE_PAGE 在已翻译时走 restorePage()，不经过 translatePage()：撤掉翻译不需要规则许可。
    await dispatch(contentListener, MSG.TOGGLE_PAGE);

    expect(document.querySelector('[data-jy-root]')).toBeNull();
    expect(hosts()).toHaveLength(0);
    // 还原也没有顺手再起一轮"被拦掉的"翻译：请求数还是翻译那一轮的那 1 条。
    expect(translateRequests(worker)).toHaveLength(1);
  });

  /**
   * 本 describe 最有价值的一条：**被拦下不等于把守卫卡住**。
   *
   * `translatePage()` 提前 return 之前必须把 `running` 收回 false，否则下一次翻译会被
   * 它自己的入口守卫静默吞掉——用户"解除规则后再按 Alt+W"看到的就是一片安静。
   * 这个 bug 本仓库真踩过（`restorePage()` 漏清 running，Alt+W 连按两下没反应），
   * 一个忘了复位的早退就是它换了个入口复发。删掉实现里那行 `running = false` 必须让这条红。
   */
  it('命中 never 被拦下之后守卫已收回：解除规则再触发一次要真的翻译', async () => {
    vi.stubGlobal('location', { hostname: 'blocked.example.com' });
    await chromeStub.storage.local.set({
      [SETTINGS_KEY]: {
        version: CURRENT_VERSION,
        siteRules: [{ pattern: '*.example.com', action: 'never' }],
      },
    });
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    // 第一轮：拦住，页面仍未翻译。
    expect((await dispatch(contentListener, MSG.TRANSLATE_PAGE)).translated).toBe(false);
    expect(translateRequests(worker)).toHaveLength(0);

    // 用户去设置页把这条规则删掉（存储现读，等同真机上的"解除后再按一下"）。
    await chromeStub.storage.local.set({
      [SETTINGS_KEY]: { version: CURRENT_VERSION, siteRules: [] },
    });

    // 第二轮：必须真的跑起来，而不是被卡住的 running 悄悄吞掉。
    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(translateRequests(worker)).toHaveLength(1);
    expect(hosts()).toHaveLength(1);
    expect(bodyTextOf(hosts()[0])).toBe(translate('Hello world'));
    expect(state).toEqual({ translated: true, mode: 'translated-only', total: 1, done: 1, failed: 0 });
  });

  /**
   * 划词**故意**不受本规则约束（规格 §11 已与用户确认：那是用户逐次主动发起的单段翻译，
   * 与"这站整页不该翻"是两件事）。这条钉的是别把闸拦到 `TRANSLATE_SELECTION` 分支上去。
   */
  it('命中 never 的站上右键划词照常翻：规则只管整页', async () => {
    vi.stubGlobal('location', { hostname: 'blocked.example.com' });
    await chromeStub.storage.local.set({
      [SETTINGS_KEY]: {
        version: CURRENT_VERSION,
        siteRules: [{ pattern: '*.example.com', action: 'never' }],
      },
    });
    mount('<p>Hello world</p>');
    const { worker, contentListener } = await loadContentScript();
    chromeStub.runtime.onConnect.addListener(port => {
      expect(port.name).toBe('translate-stream');
      port.onMessage.addListener(message => {
        expect(message).toEqual({ type: 'start', text: 'Hello world' });
        port.postMessage({ type: 'done', text: '译:Hello world' });
      });
    });

    const result = dispatchIgnored(contentListener, {
      type: MSG.TRANSLATE_SELECTION,
      payload: { text: 'Hello world' },
    });
    expect(result.responded).toBe(true);
    await settle();
    expect(sentBatches(worker)).toEqual([]);
    expect(document.querySelector('[data-jy-tooltip]')?.shadowRoot?.textContent).toContain('译:Hello world');
    // 页面一个字节都不动：划词本来就不写页面，规则也不该把它一起掐掉。
    expect(document.body.innerHTML).toBe('<p>Hello world</p>');
  });
});

/**
 * 自动翻译的接线：判据在 `content/auto-translate.ts`（纯函数、有单测），这里只钉
 * **它真的接到了整页翻译那条路上**——打开页面、不按任何键，请求自己发出去。
 *
 * 内容脚本读的是 `AUTO_TRANSLATE_HINT_KEY` 那个小键（不是整份设置，见 T2 的惰性化），
 * 所以这里种的是提示而不是设置。提示由 `saveSettings` 与设置同一次写入。
 *
 * 时序：`scheduleAutoTranslate()` 在模块 import 时启动，先 `await` 一次存储读取，再
 * `setTimeout`。所以每个用例都要先 `loadContentScript()` 装好对端替身，再等条件成立。
 */
describe('内容脚本编排：自动翻译', () => {
  interface HintRule {
    pattern: string;
    action: 'never' | 'translate';
  }

  async function seedHint(hint: { delay: number; rules: HintRule[]; engineReady: boolean }): Promise<void> {
    await chromeStub.storage.local.set({ [AUTO_TRANSLATE_HINT_KEY]: hint });
  }

  it('规则「总是翻译」+ 引擎可用：打开页面就发请求，不用按键', async () => {
    await seedHint({
      delay: 0,
      rules: [{ pattern: location.hostname, action: 'translate' }],
      engineReady: true,
    });
    mount('<p>Hello world</p>');

    const { worker } = await loadContentScript();
    worker.mockImplementation(autoReply());

    await waitFor(() => translateRequests(worker).length > 0);
    expect(sentBatches(worker).flat().map((item) => item.text)).toEqual(['Hello world']);
  });

  it('没有规则、延时 0（默认）：不自动翻', async () => {
    await seedHint({ delay: 0, rules: [], engineReady: true });
    mount('<p>Hello world</p>');

    const { worker } = await loadContentScript();
    worker.mockImplementation(autoReply());

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(translateRequests(worker)).toHaveLength(0);
  });

  it('延时 5 秒时不会立刻发：定时器真的在等', async () => {
    await seedHint({ delay: 5, rules: [], engineReady: true });
    mount('<p>Hello world</p>');

    const { worker } = await loadContentScript();
    worker.mockImplementation(autoReply());

    // 30ms 远小于 5 秒：这里要证明的是"没有立刻发"，不是"永远不发"。
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(translateRequests(worker)).toHaveLength(0);
  });

  it('「永不翻译」压过延时：等多久都不发', async () => {
    await seedHint({
      delay: 0,
      rules: [{ pattern: location.hostname, action: 'never' }],
      engineReady: true,
    });
    mount('<p>Hello world</p>');

    const { worker } = await loadContentScript();
    worker.mockImplementation(autoReply());

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(translateRequests(worker)).toHaveLength(0);
  });

  it('引擎没配好（engineReady = false）：不自动翻，也不弹错误', async () => {
    await seedHint({
      delay: 0,
      rules: [{ pattern: location.hostname, action: 'translate' }],
      engineReady: false,
    });
    mount('<p>Hello world</p>');

    const { worker } = await loadContentScript();
    worker.mockImplementation(autoReply());

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(translateRequests(worker)).toHaveLength(0);
    expect(document.querySelector('.jinyi-toast')).toBeNull();
  });

  it('没有提示（老用户没保存过设置）：不自动翻，也不报错', async () => {
    mount('<p>Hello world</p>');

    const { worker } = await loadContentScript();
    worker.mockImplementation(autoReply());

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(translateRequests(worker)).toHaveLength(0);
  });
});


describe('整页会话取消', () => {
  it.each(['item', 'batch', 'transport'])('取消不计失败、不弹提示且不残留宿主（%s）', async (kind) => {
    mount('<p>This paragraph should remain untouched.</p>');
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(engineErrorReply('ABORTED', '请求已取消'));
    if (kind !== 'item') {
      chromeStub.runtime.sendMessage = async () => {
        if (kind === 'transport') throw new DOMException('Cancelled', 'AbortError');
        return { ok: false, code: 'ABORTED', message: '请求已取消' };
      };
    }
    const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);
    expect(state).toMatchObject({ translated: false, failed: 0 });
    expect(hosts()).toHaveLength(0);
    expect(document.getElementById('jy-toast')).toBeNull();
  });

  it.each(['turbo:before-visit', 'popstate', 'pagehide', 'pjax:start', 'href', 'scope', 'model', 'language', 'toggle'])(
    '%s 中止在飞请求、排队任务与冻结重发',
    async (event) => {
      mount(Array.from({ length: 80 }, (_, i) => `<p>Long enough paragraph number ${i}</p>`).join(''));
      const addListener = vi.fn();
      Object.assign(chromeStub.storage, { onChanged: { addListener } });
      const { contentListener } = await loadContentScript();
      const messages: Array<{ type: string; payload: { sessionId: string } }> = [];
      chromeStub.runtime.sendMessage = (message: unknown) => {
        messages.push(message as typeof messages[number]);
        return new Promise<never>(() => {});
      };
      vi.useFakeTimers();
      const pending = dispatchWithoutFallbackTimer(contentListener, MSG.TRANSLATE_PAGE);
      await vi.advanceTimersByTimeAsync(0);
      const requests = () => messages.filter(isTranslateRequest);
      expect(requests()).toHaveLength(2);
      const id = requests()[0].payload.sessionId;
      expect(id).toBeTruthy();
      expect(requests()[1].payload.sessionId).toBe(id);
      if (event === 'scope') await dispatch(contentListener, MSG.SET_PAGE_SCOPE, { mainContentOnly: false });
      else if (event === 'toggle') await dispatch(contentListener, MSG.TOGGLE_PAGE);
      else if (event === 'href') {
        history.pushState({}, '', '?new-page');
        await vi.advanceTimersByTimeAsync(250);
        history.replaceState({}, '', '/');
      } else if (event === 'language') {
        addListener.mock.calls[0][0]({
          [SETTINGS_KEY]: { oldValue: { targetLang: 'en' }, newValue: { targetLang: 'ja' } },
        }, 'local');
      } else if (event === 'model') {
        const config = (activeModel: string) => ({ engineId: 'x', profiles: [{ id: 'x', activeModel }] });
        addListener.mock.calls[0][0]({ [SETTINGS_KEY]: { oldValue: config('a'), newValue: config('b') } }, 'local');
      } else {
        const target = event === 'pagehide' || event === 'popstate' ? window : document;
        target.dispatchEvent(new Event(event));
      }
      expect(messages.filter((m) => m.type === MSG.CANCEL_TRANSLATION)).toEqual([
        { type: MSG.CANCEL_TRANSLATION, payload: { sessionId: id } },
      ]);
      await pending;
      vi.setSystemTime(Date.now() + 150_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(requests()).toHaveLength(2);
      expect(hosts()).toHaveLength(0);
      expect(document.querySelector('#jy-toast, #jy-progress')).toBeNull();
    },
  );
});

describe('整页翻译的视口调度', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  interface Place {
    top: number;
    left?: number;
    width?: number;
    height?: number;
  }

  async function viewportPage(
    texts: string[],
    options: { single?: boolean; positions?: Place[] } = {},
  ) {
    mount(texts.map(text => '<p>' + text + '</p>').join(''));
    const paragraphs = Array.from(document.querySelectorAll('p'));
    options.positions?.forEach((place, index) => {
      const paragraph = paragraphs[index] as HTMLElement;
      vi.spyOn(paragraph, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(place.left ?? 0, place.top, place.width ?? 100, place.height ?? 40),
      );
    });
    if (options.single) {
      await chromeStub.storage.local.set({
        [SETTINGS_KEY]: { version: CURRENT_VERSION, maxSegmentsPerBatch: 1, concurrency: 1 },
      });
    }
    const observe = vi.fn();
    const unobserve = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal('IntersectionObserver', class {
      constructor() {}
      observe = observe;
      unobserve = unobserve;
      disconnect = disconnect;
      takeRecords() { return []; }
    });
    const { worker, contentListener } = await loadContentScript();
    vi.useFakeTimers();
    const replies: Array<() => void> = [];
    worker.mockImplementation((message, sender, respond) => {
      if (!isTranslateRequest(message)) return false;
      replies.push(() => autoReply()(message, sender, respond));
      return true;
    });
    const done = dispatch(contentListener, MSG.TRANSLATE_PAGE);
    for (let i = 0; i < 50 && translateRequests(worker).length === 0; i += 1) await flush(10);
    expect(translateRequests(worker).length).toBeGreaterThan(0);
    return {
      paragraphs, worker, contentListener, observe, unobserve, disconnect, replies, done,
      sent: () => sentBatches(worker).flat().map(item => item.text),
    };
  }

  it('存在 IntersectionObserver 时立即翻译并挂载全部段落，含远在屏外的段落', async () => {
    const page = await viewportPage(['Near paragraph', 'Far paragraph'], {
      positions: [{ top: 100 }, { top: 3000 }],
    });
    expect(page.observe).not.toHaveBeenCalled();
    expect(page.sent()).toEqual(['Near paragraph', 'Far paragraph']);
    expect(hosts()).toHaveLength(2);
    page.replies[0]();
    await flush();
    expect(hosts().map(bodyTextOf)).toEqual([translate('Near paragraph'), translate('Far paragraph')]);
    await page.done;
  });

  it('视口内段落优先打包先发出，前后屏外段落紧随其后在同一轮内全部翻完', async () => {
    const page = await viewportPage(['Above fold', 'In viewport', 'Below fold'], {
      single: true,
      positions: [{ top: -120 }, { top: 100 }, { top: 3000 }],
    });
    expect(page.sent()).toEqual(['In viewport']);
    page.replies[0]();
    await flush();
    expect(page.sent()).toEqual(['In viewport', 'Above fold']);
    page.replies[1]();
    await flush();
    expect(page.sent()).toEqual(['In viewport', 'Above fold', 'Below fold']);
    page.replies[2]();
    await flush();
    expect(hosts()).toHaveLength(3);
    expect(page.paragraphs.map(paragraph => {
      const host = paragraph.querySelector('jy-translation');
      return host === null ? null : bodyTextOf(host);
    })).toEqual([translate('Above fold'), translate('In viewport'), translate('Below fold')]);
    await page.done;
  });

  it('增量新增段落立即翻译，无需滚动；turbo:before-visit 立即取消并完整还原', async () => {
    const page = await viewportPage(['Original issue'], { positions: [{ top: 100 }] });
    page.replies[0]();
    await flush();
    await page.done;

    const comment = document.createElement('p');
    comment.textContent = 'Expanded comment';
    vi.spyOn(comment, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 3000, 100, 40));
    document.body.append(comment);
    await flush();
    await vi.advanceTimersByTimeAsync(500);
    expect(page.sent()).toEqual(['Original issue', 'Expanded comment']);
    page.replies[1]();
    await flush();
    const commentHost = comment.querySelector('jy-translation');
    expect(commentHost).not.toBeNull();
    expect(bodyTextOf(commentHost as Element)).toBe(translate('Expanded comment'));

    const inFlight = document.createElement('p');
    inFlight.textContent = 'In flight comment';
    vi.spyOn(inFlight, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 3000, 100, 40));
    document.body.append(inFlight);
    await flush();
    await vi.advanceTimersByTimeAsync(500);
    expect(page.sent()).toEqual(['Original issue', 'Expanded comment', 'In flight comment']);
    document.dispatchEvent(new Event('turbo:before-visit'));
    expect(hosts()).toHaveLength(0);
    expect(document.querySelector('[data-jy-id], [data-jy-translated]')).toBeNull();
    page.replies[2]();
    await flush();
    expect(page.sent()).toEqual(['Original issue', 'Expanded comment', 'In flight comment']);
    expect(hosts()).toHaveLength(0);
  });

  it('RESTORE_PAGE 立即取消在飞翻译并完整还原', async () => {
    const page = await viewportPage(['Blocking paragraph'], { positions: [{ top: 100 }] });
    expect(page.sent()).toEqual(['Blocking paragraph']);
    await dispatch(page.contentListener, MSG.RESTORE_PAGE);
    expect(hosts()).toHaveLength(0);
    expect(document.querySelector('[data-jy-id], [data-jy-translated]')).toBeNull();
    page.replies[0]();
    await flush();
    expect(hosts()).toHaveLength(0);
    await page.done;
  });

  it('同文重复段落跨视口与屏外去重发送一次并渲染到全部副本', async () => {
    const page = await viewportPage(['Duplicate paragraph', 'Duplicate paragraph'], {
      positions: [{ top: 3000 }, { top: 100 }],
    });
    expect(translateRequests(page.worker)).toHaveLength(1);
    expect(page.sent()).toEqual(['Duplicate paragraph']);
    page.replies[0]();
    await flush();
    expect(hosts()).toHaveLength(2);
    expect(hosts().map(bodyTextOf)).toEqual([
      translate('Duplicate paragraph'),
      translate('Duplicate paragraph'),
    ]);
    await page.done;
    await dispatch(page.contentListener, MSG.RESTORE_PAGE);
    expect(hosts()).toHaveLength(0);
  });

  it('混合批次先显示缓存命中，忽略旧会话推送，最终响应不重复挂载', async () => {
    const page = await viewportPage(['Cached paragraph', 'Slow paragraph'], {
      positions: [{ top: 100 }, { top: 200 }],
    });
    const { items, sessionId } = translateRequests(page.worker)[0].payload as SentMessage['payload'] & { sessionId: string };
    const push = (id: string) => dispatchIgnored(page.contentListener, {
      type: MSG.CACHE_HITS,
      payload: { sessionId: id, results: [{ id: items[0].id, text: translate(items[0].text) }] },
    });
    push('old-session');
    expect(hosts().map(bodyTextOf)).not.toContain(translate('Cached paragraph'));
    push(sessionId);
    expect(hosts().map(bodyTextOf)).toContain(translate('Cached paragraph'));
    expect(hosts().map(bodyTextOf)).not.toContain(translate('Slow paragraph'));
    const cached = hosts()[0];
    page.replies[0]();
    await flush();
    expect(hosts()[0]).toBe(cached);
    expect(hosts().map(bodyTextOf)).toEqual([translate('Cached paragraph'), translate('Slow paragraph')]);
    await page.done;
    await dispatch(page.contentListener, MSG.RESTORE_PAGE);
  });
});
