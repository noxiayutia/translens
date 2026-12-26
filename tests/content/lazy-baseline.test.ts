/**
 * @vitest-environment jsdom
 *
 * T2 验收 1：**惰性化**（全站注入口径下，"没用就等于没发生"）。
 *
 * 旧行为是模块顶层 `initFeatureSettings()`：无条件 `loadUiSettings()`（会把**整份设置**、含每个
 * 档案的 `apiKey` 反序列化出来），再 `hover.enable()` + `selection.enable()` —— 悬停 5 条 +
 * 划词 1 条 = **6 个** capture 监听。配合全站 `content_scripts`，**每个站点每个标签页都要付
 * 这一次**，哪怕用户从来不悬停、也从来不划词。
 *
 * 新行为的判据有三条，缺一条就能蒙混过关：
 * 1. **不读设置** —— `chrome.storage.local.get` 在"模块加载 + 静置 60 秒"之后仍然是 0 次；
 * 2. **不挂功能监听** —— 模块加载那一步只武装两条**自摘**的手势监听，悬停/划词的 6 条一条都
 *    没有（`mouseover` / `mouseup` 那两条是它们的指纹）；
 * 3. **手势之后真的起来了** —— 按下 Shift（或 mouseup、或弹窗问一次状态）之后 `get` = 1，
 *    且那 6 条监听挂上、武装监听自摘（第二次手势不再读第二次设置）。
 *
 * 60 秒用假时钟推进：真等 60 秒的用例不是慢，是没人愿意跑。
 */
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installChromeStub, type ChromeStub } from '../helpers/chrome-stub';
import { MSG } from '../../src/shared/messages';
import { AUTO_TRANSLATE_HINT_KEY, SETTINGS_KEY } from '../../src/shared/settings';

/** 悬停/划词那 6 条 capture 监听的指纹：缺一个就说明"惰性化"变成了"功能没了"。 */
const FEATURE_LISTENER_FINGERPRINTS = ['mouseover', 'mouseup'];

let chromeStub: ChromeStub;

/**
 * 只数"读**整份设置**"的次数。
 *
 * 自动翻译是唯一必须在页面加载时就知道答案的功能，它读的是 `AUTO_TRANSLATE_HINT_KEY`
 * 那个小键（不含 Key、不含凭据，见 `shared/settings.ts`）。所以 T2 的承诺要说得更准：
 * **不读设置**（不反序列化每个档案的 apiKey），而不是"一个字节都不读"。
 * 直接数 `storageGet` 会把那一次小键读也算进来，这里按 key 过滤。
 */
function settingsReads(): number {
  return storageGet.mock.calls.filter((call) => {
    const keys = call[0] as unknown;
    if (Array.isArray(keys)) return keys.includes(SETTINGS_KEY);
    return keys === SETTINGS_KEY;
  }).length;
}
let storageGet: MockInstance;
let windowAdd: MockInstance;
let documentAdd: MockInstance;

/**
 * 跨用例累计的"挂过哪些 window 监听"。
 *
 * 真机上一个页面只有**一份**内容脚本，测试里每个用例都 `resetModules` + 重新 import，
 * 于是上一个用例那份模块的武装监听**仍然挂在同一个 window 上**。不管它的话，一次 Shift
 * 会唤醒所有历史实例：实测 `storage.get` 从第 2 个用例起就是 3 次（1 个当前 + 2 个旧实例），
 * "惰性化之后只读一次"这条断言读到的其实是"有几个僵尸实例"。
 * 所以每用例收尾把它们全部摘掉——测的是这一份实例的行为，不是它和前几份的合奏。
 */
interface AddedListener {
  type: string;
  fn: EventListenerOrEventListenerObject;
  options?: boolean | AddEventListenerOptions;
}
const addedOnWindow: AddedListener[] = [];
const realWindowAdd = window.addEventListener.bind(window);

/**
 * 每次都重新 import 一份内容脚本模块：它在模块层持有整页状态（renderer / segments /
 * `activationArmed`），跨用例复用会让"武装"这种一次性行为只发生一次。
 */
async function loadContentScript(): Promise<{
  addedToWindow: string[];
  addedToDocument: string[];
}> {
  const windowBefore = windowAdd.mock.calls.length;
  const documentBefore = documentAdd.mock.calls.length;
  await import('../../src/content/index');
  return {
    addedToWindow: windowAdd.mock.calls.slice(windowBefore).map((call) => String(call[0])),
    addedToDocument: documentAdd.mock.calls.slice(documentBefore).map((call) => String(call[0])),
  };
}

/** 让 `loadUiSettings()` 那条 promise 链把微任务跑完（不用假时钟的用例）。 */
async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function pressShift(): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
}

function press(key: string): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { key }));
}

/**
 * 划词的**起点**（按下），不是收尾（松手）。
 *
 * 武装点必须早于收尾动作：在 `mouseup` 上武装会吞掉第一次划词（监听是在这一次 mouseup
 * 派发完之后才挂上的）。`pointerdown` 在 jsdom 里用 MouseEvent 派发即可——监听器按
 * 事件**类型**匹配，这里不关心它是不是真的 PointerEvent。
 */
function pressPointer(): void {
  window.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
}

beforeEach(() => {
  document.body.innerHTML = '';
  vi.resetModules();
  chromeStub = installChromeStub();
  storageGet = vi.spyOn(chromeStub.storage.local, 'get');
  windowAdd = vi.spyOn(window, 'addEventListener').mockImplementation(
    (type: string, fn: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void => {
      addedOnWindow.push({ type, fn, options });
      realWindowAdd(type, fn, options);
    },
  );
  documentAdd = vi.spyOn(document, 'addEventListener');
});

afterEach(() => {
  vi.useRealTimers();
  // 摘掉本用例（与之前各用例）挂上的全部 window 监听：见 addedOnWindow 的注释。
  for (const { type, fn, options } of addedOnWindow.splice(0)) {
    window.removeEventListener(type, fn, options);
  }
});

describe('（验收 1）模块加载 + 静置 60 秒：不读设置、不挂功能监听', () => {
  it('不读设置键（只读一次自动翻译的小键），且只武装 keydown / pointerdown 两条自摘监听', async () => {
    vi.useFakeTimers();
    const { addedToWindow, addedToDocument } = await loadContentScript();

    // ① 加载那一刻没读设置。
    expect(settingsReads()).toBe(0);

    // ② 静置 60 秒（假时钟）之后仍然没读设置：`armActivation()` 只是挂监听，不排任何活。
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settingsReads()).toBe(0);
    // 唯一允许的那一次读是小键——它决定了自动翻译要不要起定时器。
    const keys = storageGet.mock.calls.map((call) => call[0]);
    expect(keys).toContain(AUTO_TRANSLATE_HINT_KEY);

    // ③ 模块加载只往 window 上挂了武装用的两条，且都是 capture（要在页面脚本之前拿到）。
    expect(addedToWindow).toEqual(['keydown', 'pointerdown']);
    const captureFlags = windowAdd.mock.calls.slice(-2).map((call) => call[2]);
    expect(captureFlags).toEqual([true, true]);

    // ④ 悬停/划词那 6 条一条都没挂（`mouseover` 属悬停、`mouseup` 属划词）。
    //    document 上只有诊断那条 click（`installDiagnose`，与开关无关地常驻）。
    for (const fingerprint of FEATURE_LISTENER_FINGERPRINTS) {
      expect(addedToDocument).not.toContain(fingerprint);
    }
  });

  it('非 Shift 的按键不算手势（在搜索框里打字不该为此读一次设置）', async () => {
    await loadContentScript();
    press('a');
    press('Enter');
    await flushMicrotasks();
    expect(settingsReads()).toBe(0);
  });
});

describe('（验收 1）真实手势之后才读设置、才建控制器', () => {
  it('按下 Shift ⇒ storage.local.get = 1，悬停/划词的监听挂上', async () => {
    await loadContentScript();
    expect(settingsReads()).toBe(0);

    pressShift();
    expect(settingsReads()).toBe(1);
    await flushMicrotasks();

    // 控制器真的起来了：悬停的 `mouseover` 与划词的 `mouseup` 都在 document 上。
    const types = documentAdd.mock.calls.map((call) => String(call[0]));
    for (const fingerprint of FEATURE_LISTENER_FINGERPRINTS) {
      expect(types).toContain(fingerprint);
    }
  });

  it('武装监听自摘：第二次手势不再读第二次设置（activateFeatures 幂等）', async () => {
    await loadContentScript();
    pressShift();
    await flushMicrotasks();
    expect(settingsReads()).toBe(1);

    pressShift();
    pressPointer();
    await flushMicrotasks();
    expect(settingsReads()).toBe(1);
  });

  it('按下同样算手势（打开页面直接划词、全程不按 Shift 的用户不能静默失灵）', async () => {
    await loadContentScript();
    pressPointer();
    await flushMicrotasks();
    expect(settingsReads()).toBe(1);
  });

  it('松手不再武装：武装点是"按下"，否则第一次划词会被吞掉', async () => {
    await loadContentScript();
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    await flushMicrotasks();
    // mouseup 不是武装事件 ⇒ 一个不按 Shift、不点图标、只划词的用户，第一次按下时已经激活了。
    expect(settingsReads()).toBe(0);
  });

  it('点图标也算手势：弹窗一打开就问 GET_PAGE_STATE ⇒ 那时就把控制器建起来', async () => {
    await loadContentScript();
    chromeStub.runtime.dispatchMessage({ type: MSG.GET_PAGE_STATE });
    await flushMicrotasks();
    expect(settingsReads()).toBe(1);

    // 再来一次同样只算一次：弹窗每次打开都会问，读设置不能跟着弹窗的次数走。
    chromeStub.runtime.dispatchMessage({ type: MSG.GET_PAGE_STATE });
    await flushMicrotasks();
    expect(settingsReads()).toBe(1);
  });
});
