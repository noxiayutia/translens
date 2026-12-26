// tests/options/advanced-skip-page-chrome.test.ts
/**
 * @vitest-environment jsdom
 *
 * P2 设置项「跳过导航与页脚」（`skipPageChrome`，默认 true）的接线：
 * 回填、即时保存、不广播已打开标签、保存失败时回滚。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { SETTINGS_KEY } from '../../src/shared/settings';
import { bubble, chromeStub, loadOptions, pick, resetOptionsPage, seedSettings, storedSettings, waitFor } from './harness';

function chromeSwitch(): HTMLInputElement {
  return pick<HTMLInputElement>('skip-page-chrome');
}

function status(): HTMLElement {
  return pick<HTMLElement>('advanced-status');
}

function flip(input: HTMLInputElement, next: boolean): void {
  input.checked = next;
  input.dispatchEvent(bubble('change'));
}

beforeEach(() => {
  resetOptionsPage();
});

describe('设置页：跳过导航与页脚（P2）', () => {
  it('按存储回填：默认开；存了 false 就是 false', async () => {
    await seedSettings();
    await loadOptions();
    expect(chromeSwitch().checked).toBe(true);

    resetOptionsPage();
    await seedSettings({ skipPageChrome: false });
    await loadOptions();
    expect(chromeSwitch().checked).toBe(false);
  });

  it('拨开关即落盘，且不广播标签（改的是下一次采集）', async () => {
    await seedSettings({ skipPageChrome: true });
    await loadOptions();
    chromeStub.tabs.activeTabs = [{ id: 7 }];
    chromeStub.tabs.responder = () => ({ ok: true });

    flip(chromeSwitch(), false);

    await waitFor(async () => (await storedSettings()).skipPageChrome === false);
    expect(chromeStub.tabs.sent).toEqual([]);
    expect(status().dataset.kind).toBe('ok');
    expect(status().textContent ?? '').toContain('下一次翻译生效');
  });

  it('保存失败时回滚到真正生效的那一档（已加载为 true → 存储变高版本 → 拨 false 后回滚 true）', async () => {
    await seedSettings({ skipPageChrome: true });
    await loadOptions();
    expect(chromeSwitch().checked).toBe(true);

    // 已成功加载过一次之后再让存储版本高于本代码：patchSettings 的重读会失败。
    await chromeStub.storage.local.set({ [SETTINGS_KEY]: { version: 99 } });

    flip(chromeSwitch(), false);

    await waitFor(() => status().dataset.kind === 'err');
    expect(chromeSwitch().checked).toBe(true);
    expect(chromeStub.tabs.sent).toEqual([]);
  });

  it('搜索别名（页脚 / 侧边栏 / 导航）只命中高级区块', async () => {
    await seedSettings();
    await loadOptions();
    const input = pick<HTMLInputElement>('search');
    for (const term of ['页脚', '侧边栏', '导航']) {
      input.value = term;
      input.dispatchEvent(bubble('input'));
      const visible = Array.from(document.querySelectorAll<HTMLElement>('[data-section]'))
        .filter((section) => !section.hidden)
        .map((section) => section.dataset.section);
      expect([term, visible]).toEqual([term, ['advanced']]);
    }
  });
});
