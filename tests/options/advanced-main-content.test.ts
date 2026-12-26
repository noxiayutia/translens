// tests/options/advanced-main-content.test.ts
/**
 * @vitest-environment jsdom
 *
 * T4 设置项「只翻正文」（`mainContentOnly`，默认 true）的接线。
 *
 * 三个判据与 `shortcuts.test.ts` 那两个开关**刻意不同**，差别就是这一项的语义：
 * 那两个开关改的是"页面挂不挂监听器"，保存后必须广播；这一项改的是"下一次采集从哪里开始"，
 * **不广播**（已经翻好的页面不会因为存储变了而重采，广播了也没人重翻，只会让用户以为即时生效）。
 * 所以这里多一条"`chrome.tabs.sent` 必须是空的"——那不是顺手加的断言，是这条语义唯一的机器证据。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { SETTINGS_KEY } from '../../src/shared/settings';
import { bubble, chromeStub, loadOptions, pick, resetOptionsPage, seedSettings, storedSettings, waitFor } from './harness';

function mainContentSwitch(): HTMLInputElement {
  return pick<HTMLInputElement>('main-content-only');
}

function status(): HTMLElement {
  return pick<HTMLElement>('advanced-status');
}

/** 拨开关：`checked` 先改掉再派发 change（真机上 change 是在值已经变了之后才发的）。 */
function flip(input: HTMLInputElement, next: boolean): void {
  input.checked = next;
  input.dispatchEvent(bubble('change'));
}

beforeEach(() => {
  resetOptionsPage();
});

describe('设置页：只翻正文（T4）', () => {
  it('按存储回填（默认开；存了 false 就是 false）', async () => {
    await seedSettings();
    await loadOptions();
    expect(mainContentSwitch().checked).toBe(true);

    // 另一半同测：白名单只认 boolean，不该把某一侧吃掉。
    resetOptionsPage();
    await seedSettings({ mainContentOnly: false });
    await loadOptions();
    expect(mainContentSwitch().checked).toBe(false);
  });

  it('拨开关即落盘，且**不广播**标签（改的是下一次采集，不是页面上的监听器）', async () => {
    await seedSettings({ mainContentOnly: true });
    await loadOptions();
    chromeStub.tabs.activeTabs = [{ id: 7 }];
    chromeStub.tabs.responder = () => ({ ok: true });

    flip(mainContentSwitch(), false);

    await waitFor(async () => (await storedSettings()).mainContentOnly === false);
    // 这一条是上面那段注释里那句话的机器证据：一个通知都不发。
    expect(chromeStub.tabs.sent).toEqual([]);
    expect(status().dataset.kind).toBe('ok');
    expect(status().textContent ?? '').toContain('下一次翻译生效');
  });

  it('存储拒绝写入（版本高于本代码）：开关拨回真正生效的那一档，并说出原因', async () => {
    await chromeStub.storage.local.set({ [SETTINGS_KEY]: { version: 99 } });
    await loadOptions();

    flip(mainContentSwitch(), false);

    await waitFor(() => (status().textContent ?? '').includes('设置还没读出来'));
    expect(status().dataset.kind).toBe('err');
    // 界面不许停在一个没生效的值上（这一档没有任何东西确认过）。
    expect(mainContentSwitch().checked).toBe(false);
    expect(chromeStub.tabs.sent).toEqual([]);
  });
});

/**
 * 自动翻译的延时（`autoTranslateDelay`，0 = 关闭）。判据在 `content/auto-translate.ts`，
 * 这里只钉"这一格数字"：回填、落盘、夹紧、以及**不广播**。
 */
describe('设置页：自动翻译延时', () => {
  function delayInput(): HTMLInputElement {
    return pick<HTMLInputElement>('auto-translate-delay');
  }

  function type(value: string): void {
    delayInput().value = value;
    delayInput().dispatchEvent(bubble('change'));
  }

  it('按存储回填：默认 0（关闭），存了 8 就是 8', async () => {
    await seedSettings();
    await loadOptions();
    expect(delayInput().value).toBe('0');

    resetOptionsPage();
    await seedSettings({ autoTranslateDelay: 8 });
    await loadOptions();
    expect(delayInput().value).toBe('8');
  });

  it('改值即落盘，且**不广播**（改的是新页面打开时的行为）', async () => {
    await seedSettings({ autoTranslateDelay: 0 });
    await loadOptions();
    chromeStub.tabs.activeTabs = [{ id: 7 }];
    chromeStub.tabs.responder = () => ({ ok: true });

    type('5');

    await waitFor(async () => (await storedSettings()).autoTranslateDelay === 5);
    expect(chromeStub.tabs.sent).toEqual([]);
    expect(status().dataset.kind).toBe('ok');
  });

  it('夹紧在 0–60，并把夹紧后的值写回输入框；空串与非数字按关闭处理', async () => {
    await seedSettings({ autoTranslateDelay: 0 });
    await loadOptions();

    type('999');
    await waitFor(async () => (await storedSettings()).autoTranslateDelay === 60);
    expect(delayInput().value).toBe('60');

    type('-5');
    await waitFor(async () => (await storedSettings()).autoTranslateDelay === 0);
    expect(delayInput().value).toBe('0');

    type('');
    await waitFor(async () => (await storedSettings()).autoTranslateDelay === 0);
    expect(delayInput().value).toBe('0');
  });
});
