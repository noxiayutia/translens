// tests/options/prompt-preset.test.ts
/**
 * @vitest-environment jsdom
 *
 * 设置页「翻译风格」预设：选项来自共享清单、change 即存、失败回滚，且与自定义提示词共存。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { CURRENT_VERSION, PROMPT_PRESETS, SETTINGS_KEY } from '../../src/shared/settings';
import { bubble, chromeStub, loadOptions, pick, resetOptionsPage, seedSettings, settle, storedSettings, waitFor } from './harness';

function presetSelect(): HTMLSelectElement {
  return pick<HTMLSelectElement>('prompt-preset');
}

function status(): HTMLElement {
  return pick<HTMLElement>('prompt-status');
}

beforeEach(() => {
  resetOptionsPage();
});

describe('设置页：翻译风格预设', () => {
  it('按共享预设清单渲染选项，并按存储选中当前值（同时保留自定义提示词）', async () => {
    await seedSettings({ promptPreset: 'natural', systemPrompt: 'IT 术语保留英文' });
    await loadOptions();

    expect(Array.from(presetSelect().options).map((option) => [option.value, option.textContent])).toEqual(
      PROMPT_PRESETS.map((preset) => [preset.value, preset.label]),
    );
    expect(presetSelect().value).toBe('natural');
    expect(pick<HTMLTextAreaElement>('system-prompt').value).toBe('IT 术语保留英文');
  });

  it('老数据缺少 promptPreset 时选中 default', async () => {
    await seedSettings({});
    await loadOptions();
    expect(presetSelect().value).toBe('default');
  });

  it('切换预设立即保存，且不动自定义提示词与其它字段', async () => {
    await seedSettings({ promptPreset: 'default', systemPrompt: '保留我的提示词', targetLang: 'ja' });
    await loadOptions();

    presetSelect().value = 'tech';
    presetSelect().dispatchEvent(bubble('change'));

    await waitFor(async () => (await storedSettings()).promptPreset === 'tech');
    const stored = await storedSettings();
    expect(stored.promptPreset).toBe('tech');
    expect(stored.systemPrompt).toBe('保留我的提示词');
    expect(stored.targetLang).toBe('ja');
    expect(status().dataset.kind).toBe('ok');
  });

  it('保存失败时如实报错并把下拉拨回真正生效的那一档', async () => {
    await seedSettings({ promptPreset: 'natural' });
    await loadOptions();

    await chromeStub.storage.local.set({ [SETTINGS_KEY]: { version: CURRENT_VERSION + 1 } });
    presetSelect().value = 'tech';
    presetSelect().dispatchEvent(bubble('change'));

    await waitFor(() => status().dataset.kind === 'err');
    expect(status().textContent).toContain('保存翻译风格失败');
    expect(presetSelect().value).toBe('natural');
    await settle();
    expect((await storedSettings()).version).toBe(CURRENT_VERSION + 1);
  });
});
