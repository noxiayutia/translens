/**
 * @vitest-environment jsdom
 *
 * **T4 验收 8（硬门禁）：降级开关 parity**——`mainContentOnly: false` 必须逐字回到 T4 之前。
 *
 * 四条里最容易漏的是 ①（`pickMainRoot` 的调用）：设置读回来是 `false`，但采集调用点没接这个
 * 开关，整页照样被换成正文根 —— 界面上"关了"，页面行为上是"开"，而且**没有任何报错**。
 * 所以 ① 不是可选项，且必须钉在**真实链路**上（直接调 `collectSegments` 的话，
 * 那条断言在任何实现下都是 0 次，没有牙）。
 *
 * 与 T1 的 parity（`flag-parity-inline-token.test.ts`）拆成两个文件（A-B.1-8）：
 * 两个开关一起测时，红的那条没法归因到哪个开关。
 *
 * ② 用的金标准是 `tests/golden/v010-plus-t1/segments.json`（"v0.1.0 + T1" 的整页输出）；
 * 它的来历与录制命令写在同目录的 `record.test.ts` 里。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { diagnoseElement, formatClipboard } from '../../src/content/diagnose';
import { collectSegments } from '../../src/content/extractor';
import { MSG } from '../../src/shared/messages';
import { CURRENT_VERSION, DEFAULT_SETTINGS, SETTINGS_KEY, loadSettings, saveSettings } from '../../src/shared/settings';
import { installChromeStub, type ChromeStub } from '../helpers/chrome-stub';
import { MemoryStorage } from '../helpers/memory-storage';

const GOLDEN = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'golden', 'v010-plus-t1', 'segments.json'), 'utf8'),
) as { pages: Record<string, string[]>; options: { targetLang: string; pageHasKana: boolean; inlineTokenEnabled: boolean } };

const FIXTURE_DIR = join(import.meta.dirname, '..', '..', '.qa', 'fixture');

/** 与录制器**逐字相同**的采集参数（整页、T1 开）。 */
const OPTIONS = GOLDEN.options;
// 保留历史快照，只明确更新 article.html 中作者链接的两个边界。
function withLinkBoundaries(text: string): string {
  return text === 'By Jane Doe' ? 'By {{1}}Jane Doe{{2}}' : text;
}

type MessageListener = (message: unknown, sender: unknown, sendResponse: (response?: unknown) => void) => boolean | undefined;

let chromeStub: ChromeStub;

/** 夹具的 `<head>` 里有 `<style>`，隐藏判定依赖它，所以整页 `document.write`。 */
function loadPage(name: string): void {
  const html = readFileSync(join(FIXTURE_DIR, name), 'utf8');
  document.open();
  document.write(html);
  document.close();
}

async function loadContentScript(): Promise<{
  worker: MockInstance<MessageListener>;
  contentListener: MessageListener;
  mainContent: typeof import('../../src/core/main-content');
}> {
  await import('../../src/content/index');
  /**
   * ⚠ `core/main-content` 必须**动态**取，且必须在内容脚本之后取。
   *
   * 顶部静态 import 拿到的是**文件加载那一刻**的那一份；`vi.resetModules()` 之后内容脚本
   * 重新 import 的是**另一份**新实例——钉在旧实例上的 spy 一次调用都看不见，
   * 「调用 0 次」那条断言就退化成恒真（实测：静态 import 版下反空转那条红，
   * 而"整页模式 0 次"那三条照样绿）。在内容脚本之后取，取到的才是它手里那一份。
   */
  const mainContent = await import('../../src/core/main-content');
  const contentListener = chromeStub.runtime.onMessage.listeners()[0];
  if (contentListener === undefined) throw new Error('内容脚本没有注册 onMessage 监听器');
  const worker = vi.fn<MessageListener>(() => undefined);
  chromeStub.runtime.onMessage.addListener(worker);
  return { worker, contentListener, mainContent };
}

/**
 * 投一条消息给内容脚本并等它的响应（真机上这就是"弹窗 → tabs.sendMessage"那一步）。
 *
 * 直接调监听器，不走 `runtime.dispatchMessage`：那会把消息也投给对端替身，
 * 替身若抢先 `sendResponse`，拿到的就不是内容脚本的回执（`ok: false` 那条当初就这么假失败过）。
 */
async function dispatch(contentListener: MessageListener, type: string, payload?: unknown): Promise<unknown> {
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

/** 对端替身：逐条把原文原样译回（译文内容不影响本文件的断言，只用来让这一轮跑到收尾）。 */
function autoReply(): MessageListener {
  return (message, _sender, sendResponse) => {
    if ((message as { type?: string } | null)?.type !== MSG.TRANSLATE_TEXTS) return false;
    const items = (message as { payload: { items: Array<{ id: string; text: string }> } }).payload.items;
    sendResponse({ ok: true, results: items.map((item) => ({ id: item.id, text: `译:${item.text}` })) });
    return true;
  };
}

/** 内容脚本送出去的全部段文本，按发送顺序（去重后的代表段，见 index.ts 的页内去重）。 */
function sentTexts(worker: MockInstance<MessageListener>): string[] {
  return worker.mock.calls
    .map(([message]) => message as { type?: string; payload?: { items?: Array<{ text: string }> } })
    .filter((message) => message.type === MSG.TRANSLATE_TEXTS)
    .flatMap((message) => (message.payload?.items ?? []).map((item) => item.text));
}

beforeEach(async () => {
  vi.resetModules();
  chromeStub = installChromeStub();
  // 金标准 `v010-plus-t1` 是 P2 之前录制的（article.html 含 `body > header > nav`），而 P2 起
  // `skipPageChrome` 默认 true。这里显式设成 false，让整页模式逐字回到录制时的语义，
  // 继续守住 T4 `mainContentOnly: false` 与金标准的 parity。
  await chromeStub.storage.local.set({
    [SETTINGS_KEY]: { version: CURRENT_VERSION, skipPageChrome: false },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('验收 8① 开关关闭 ⇒ pickMainRoot 一次都不调用（真实链路，不是直接调采集器）', () => {
  for (const [page, expected] of Object.entries(GOLDEN.pages)) {
    it(`${page}：整页模式下 pickMainRoot 调用 0 次`, async () => {
      loadPage(page);
      const { worker, contentListener, mainContent } = await loadContentScript();
      worker.mockImplementation(autoReply());
      const spy = vi.spyOn(mainContent, 'pickMainRoot');

      // 弹窗那条路：当页临时切成「整页」（设置默认是 true，所以不切就是正文模式）。
      const scope = await dispatch(contentListener, MSG.SET_PAGE_SCOPE, { mainContentOnly: false });
      expect(scope).toEqual({ ok: true, mainContentOnly: false, translated: false });

      const state = await dispatch(contentListener, MSG.TRANSLATE_PAGE);

      expect(spy.mock.calls).toHaveLength(0);
      expect((state as { translated: boolean; total: number }).translated).toBe(true);
      expect((state as { total: number }).total).toBe(expected.length);
    });
  }

  /**
   * **反空转**：上面那条 0 次必须是"开关真的接进了采集调用点"，不是"spy 没接上"或
   * "这条路上压根不会调它"。同一页、同一条链路，只把开关拨到 true，调用次数就该 > 0。
   */
  it('（反空转）开关打开时同一条链路会调用 pickMainRoot', async () => {
    loadPage('article.html');
    const { worker, contentListener, mainContent } = await loadContentScript();
    worker.mockImplementation(autoReply());
    const spy = vi.spyOn(mainContent, 'pickMainRoot');

    // 设置默认就是 true，但这里**显式**切一次：让两条用例的差异只有开关那一档。
    await dispatch(contentListener, MSG.SET_PAGE_SCOPE, { mainContentOnly: true });
    await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(spy.mock.calls.length).toBeGreaterThan(0);
  });
});

describe('验收 8② 整页输出与「v0.1.0 + T1」金标准逐条相等', () => {
  for (const [page, expected] of Object.entries(GOLDEN.pages)) {
    it(`${page}：段文本逐条相等（${String(expected.length)} 段）`, () => {
      loadPage(page);
      // 与录制器同一个入口、同一份参数：不传 `scope` = 整页。
      const texts = collectSegments(document.body, OPTIONS).map((segment) => segment.text);
      expect(texts).toEqual(expected.map(withLinkBoundaries));
    });
  }

  /**
   * 上面那组比的是**采集器**，这一条比的是**整页翻译这一轮真的送出去的那些文本**。
   *
   * 两者不重复：页内去重（index.ts）会把字面相同的段并成一个请求单元，所以送出去的
   * 是"去重后的代表段"，条数可以少于段落数（`article.html` 实测 14 段 / 13 条）。
   * 因此这里比的是去重后的序列，段落总数由上面 ① 里的 `state.total` 钉住。
   */
  it('整页模式下送出去的段文本 = 金标准去重后的序列', async () => {
    loadPage('article.html');
    const expected = GOLDEN.pages['article.html'] as string[];
    const { worker, contentListener } = await loadContentScript();
    worker.mockImplementation(autoReply());

    await dispatch(contentListener, MSG.SET_PAGE_SCOPE, { mainContentOnly: false });
    await dispatch(contentListener, MSG.TRANSLATE_PAGE);

    expect(sentTexts(worker)).toEqual(Array.from(new Set(expected.map(withLinkBoundaries))));
    // 反空转：这一页确实有重复段（去重真的发生过），否则"去重后 == 去重后"是句废话。
    expect(Array.from(new Set(expected)).length).toBeLessThan(expected.length);
  });
});

describe('验收 8③ 存取往返（防 mergeSettings 白名单漏项）', () => {
  it('saveSettings → loadSettings 之后仍是 false（不会回弹成默认 true）', async () => {
    const area = new MemoryStorage();
    await saveSettings({ ...DEFAULT_SETTINGS, mainContentOnly: false }, area);
    expect((await loadSettings(area)).mainContentOnly).toBe(false);

    // 另一半也钉住：true 存进去也要原样回来（白名单只认 boolean，不该把某一侧吃掉）。
    const area2 = new MemoryStorage();
    await saveSettings({ ...DEFAULT_SETTINGS, mainContentOnly: true }, area2);
    expect((await loadSettings(area2)).mainContentOnly).toBe(true);
  });

  it('默认值是 true（只翻正文是默认档；完整迁移矩阵见 settings-migrate-v8.test.ts）', () => {
    expect(DEFAULT_SETTINGS.mainContentOnly).toBe(true);
  });
});

describe('验收 8④ 诊断面板报得出开关状态', () => {
  function diagnose(enabled: boolean): string {
    document.body.innerHTML = '<p id="p">Ready to deploy</p>';
    const target = document.getElementById('p');
    if (target === null) throw new Error('段落不见了');
    return formatClipboard(
      diagnoseElement(target, {
        scanOptions: () => ({ targetLang: 'zh-Hans', pageHasKana: false, inlineTokenEnabled: true }),
        stats: () => null,
        mainContent: () => ({ enabled, reason: enabled ? 'article · score 0.83 · text 8421 · link 0.02' : 'body · text 14' }),
      }),
    );
  }

  it('formatClipboard 含 mainContentOnly=false 与它选中的根', () => {
    const text = diagnose(false);
    expect(text).toContain('mainContentOnly=false');
    expect(text).toContain('整页');
  });

  it('开关开着时报 true，并带上选根理由（"只翻了半截"的排查第一眼看的是这一行）', () => {
    const text = diagnose(true);
    expect(text).toContain('mainContentOnly=true');
    expect(text).toContain('仅正文');
    // 理由带分数与文本长度：这一行是**字段级**可 grep 的，不许只写一句"已开启"。
    expect(text).toContain('score 0.83');
    expect(text).toContain('text 8421');
  });
});
