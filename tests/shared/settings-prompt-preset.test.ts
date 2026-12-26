import { describe, expect, it } from 'vitest';
import {
  CURRENT_VERSION,
  DEFAULT_SETTINGS,
  PROMPT_PRESETS,
  SETTINGS_KEY,
  loadSettings,
  loadUiSettings,
  mergeSettings,
  pickPromptPreset,
  saveSettings,
  type Settings,
} from '../../src/shared/settings';
import { PROMPT_PRESETS as CORE_PROMPT_PRESETS } from '../../src/core/prompt-presets';
import { MemoryStorage } from '../helpers/memory-storage';

describe('v9：promptPreset 读取边界与向后兼容', () => {
  it('CURRENT_VERSION 抬到 9，默认值是 default，并 re-export 预设清单', () => {
    expect(CURRENT_VERSION).toBe(9);
    expect(DEFAULT_SETTINGS.promptPreset).toBe('default');
    expect(PROMPT_PRESETS).toBe(CORE_PROMPT_PRESETS);
  });

  it('pickPromptPreset：合法值原样返回，缺失/非法值回落 default', () => {
    expect(pickPromptPreset('default')).toBe('default');
    expect(pickPromptPreset('tech')).toBe('tech');
    expect(pickPromptPreset('natural')).toBe('natural');
    for (const invalid of [undefined, null, '', 'fast', 'TECH', 42, {}, []]) {
      expect(pickPromptPreset(invalid)).toBe('default');
    }
  });

  it('mergeSettings 保留合法预设，缺失或非法时补 default', () => {
    expect(mergeSettings({ promptPreset: 'tech' }).promptPreset).toBe('tech');
    expect(mergeSettings({ promptPreset: 'natural' }).promptPreset).toBe('natural');
    expect(mergeSettings({}).promptPreset).toBe('default');
    expect(mergeSettings({ promptPreset: 'unknown' as never }).promptPreset).toBe('default');
    expect(mergeSettings({ promptPreset: 1 as never }).promptPreset).toBe('default');
  });

  it('v8 老数据缺少 promptPreset：loadSettings 平滑补齐 default，且不改写磁盘', async () => {
    const area = new MemoryStorage();
    const v8 = {
      version: 8,
      engineId: '',
      profiles: [],
      targetLang: 'ja',
      sourceLang: 'en',
      systemPrompt: '保留我的提示词',
    };
    await area.set({ [SETTINGS_KEY]: v8 });

    const settings = await loadSettings(area);

    expect(settings.promptPreset).toBe('default');
    expect(settings.systemPrompt).toBe('保留我的提示词');
    expect(settings.targetLang).toBe('ja');
    expect(settings.version).toBe(CURRENT_VERSION);
    // 读迁移不回写：磁盘上的 v8 原样保留。
    expect((await area.get([SETTINGS_KEY]))[SETTINGS_KEY]).toEqual(v8);
  });

  it('v8 的非法 promptPreset 同样回落 default', async () => {
    const area = new MemoryStorage();
    await area.set({
      [SETTINGS_KEY]: { version: 8, promptPreset: 'bogus' },
    });
    await expect(loadSettings(area)).resolves.toMatchObject({ promptPreset: 'default' });
  });

  it('存取往返：tech / natural 写进去再读回来仍是原值，且其它字段保留', async () => {
    const area = new MemoryStorage();
    const saved: Settings = {
      ...DEFAULT_SETTINGS,
      promptPreset: 'natural',
      systemPrompt: '自定义尾部',
      targetLang: 'fr',
    };
    await saveSettings(saved, area);

    const loaded = await loadSettings(area);
    expect(loaded.promptPreset).toBe('natural');
    expect(loaded.systemPrompt).toBe('自定义尾部');
    expect(loaded.targetLang).toBe('fr');

    await saveSettings({ ...loaded, promptPreset: 'tech' }, area);
    await expect(loadSettings(area)).resolves.toMatchObject({
      promptPreset: 'tech',
      systemPrompt: '自定义尾部',
    });
  });

  it('loadUiSettings 投影保留 promptPreset（供内容脚本比较配置变化）', async () => {
    const area = new MemoryStorage();
    await area.set({
      [SETTINGS_KEY]: { version: CURRENT_VERSION, promptPreset: 'tech' },
    });
    await expect(loadUiSettings(area)).resolves.toMatchObject({ promptPreset: 'tech' });
  });
});
