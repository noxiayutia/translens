/**
 * @vitest-environment jsdom
 *
 * P2 任务二：整页模式语义噪音过滤（skipPageChrome）。
 *
 * 覆盖：页面框架判据、防误杀边界、采集开关的缺省兼容（默认 false 保持旧行为）、
 * 设置默认值/老数据补齐/存取往返、诊断结论。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { normalizeText } from '../../src/core/lang';
import { diagnoseElement } from '../../src/content/diagnose';
import {
  collectSegments,
  isPageChromeElement,
  locatePageChrome,
  type ExtractedSegment,
  type ExtractorOptions,
} from '../../src/content/extractor';
import {
  CURRENT_VERSION,
  DEFAULT_SETTINGS,
  SETTINGS_KEY,
  loadSettings,
  loadUiSettings,
  mergeSettings,
  saveSettings,
} from '../../src/shared/settings';
import { MemoryStorage } from '../helpers/memory-storage';

function collect(html: string, options: Partial<ExtractorOptions> = {}): ExtractedSegment[] {
  document.body.innerHTML = html;
  return collectSegments(document.body, { targetLang: 'zh-Hans', ...options });
}

const texts = (html: string, options: Partial<ExtractorOptions> = {}): string[] =>
  collect(html, options).map((segment) => normalizeText(segment.text));

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('isPageChromeElement / locatePageChrome 判据', () => {
  it('nav / footer / aside 与四种 role 一律算页面框架', () => {
    document.body.innerHTML =
      '<nav id="a"></nav><footer id="b"></footer><aside id="c"></aside>' +
      '<div role="navigation" id="d"></div><div role="contentinfo" id="e"></div>' +
      '<div role="complementary" id="f"></div><div role="banner" id="g"></div>' +
      '<div role="main" id="h"></div><p id="plain"></p>';
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) {
      expect([id, isPageChromeElement(document.getElementById(id) as Element)]).toEqual([id, true]);
    }
    expect(isPageChromeElement(document.getElementById('h') as Element)).toBe(false);
    expect(isPageChromeElement(document.getElementById('plain') as Element)).toBe(false);
  });

  it('顶层 body > header 是页面横幅；body > div > header（无 role=banner）不是；显式 role=banner 跳过', () => {
    document.body.innerHTML =
      '<header id="top"><p>Top banner</p></header>' +
      '<div id="app"><header id="app-header"><p>App header</p></header>' +
      '<header id="banner" role="banner"><p>GitHub top bar</p></header></div>';
    expect(isPageChromeElement(document.getElementById('top') as Element)).toBe(true);
    expect(isPageChromeElement(document.getElementById('app-header') as Element)).toBe(false);
    expect(isPageChromeElement(document.getElementById('banner') as Element)).toBe(true);
  });

  it('防误杀：article / main / [role=main] 内部的 <header> 不算页面框架', () => {
    document.body.innerHTML =
      '<article><header id="h1"><h1>Article heading</h1></header></article>' +
      '<main><header id="h2"><h1>Main heading</h1></header></main>' +
      '<div role="main"><header id="h3"><h1>Role main heading</h1></header></div>';
    for (const id of ['h1', 'h2', 'h3']) {
      expect([id, isPageChromeElement(document.getElementById(id) as Element)]).toEqual([id, false]);
    }
  });

  it('locatePageChrome：返回最近命中的自身或祖先，误杀保护下返回 undefined', () => {
    document.body.innerHTML =
      '<footer id="f"><div><p id="inside-f">Footer text</p></div></footer>' +
      '<article><header id="article-header"><h1><span id="title">Title</span></h1></header></article>';
    const footer = document.getElementById('f') as Element;
    expect(locatePageChrome(footer)).toBe(footer);
    expect(locatePageChrome(document.getElementById('inside-f') as Element)).toBe(footer);
    expect(locatePageChrome(document.getElementById('title') as Element)).toBeUndefined();
  });
});

describe('采集端：skipPageChrome 开关', () => {
  const chromeMarkup =
    '<nav><div><p>Nav menu item</p></div></nav>' +
    '<footer><p>Footer legal text</p></footer>' +
    '<aside><p>Sidebar related text</p></aside>' +
    '<div role="navigation"><p>Role nav item</p></div>' +
    '<div role="contentinfo"><p>Role footer text</p></div>' +
    '<div role="complementary"><p>Role aside text</p></div>' +
    '<div role="banner"><p>Role banner text</p></div>' +
    '<header><p>Top banner text</p></header>' +
    '<p>Real article body</p>';

  it('skipPageChrome: true 时跳过全部页面框架且不下钻，只留下正文', () => {
    expect(texts(chromeMarkup, { skipPageChrome: true })).toEqual(['Real article body']);
  });

  it('skipPageChrome: false 时正常采集这些元素', () => {
    const result = texts(chromeMarkup, { skipPageChrome: false });
    expect(result).toContain('Nav menu item');
    expect(result).toContain('Footer legal text');
    expect(result).toContain('Sidebar related text');
    expect(result).toContain('Role nav item');
    expect(result).toContain('Role footer text');
    expect(result).toContain('Role aside text');
    expect(result).toContain('Role banner text');
    expect(result).toContain('Top banner text');
    expect(result).toContain('Real article body');
  });

  it('省略 skipPageChrome 等价于 false（直接调 collectSegments 的旧路径不受破坏）', () => {
    const result = texts('<nav><p>Nav menu item</p></nav><p>Real article body</p>');
    expect(result).toEqual(['Nav menu item', 'Real article body']);
  });

  it('防误杀：skipPageChrome: true 时 article / main / [role=main] 内部的 header 照常采集', () => {
    const html =
      '<article><header><h1>Article heading</h1></header><p>Article body</p></article>' +
      '<main><header><h1>Main heading</h1></header></main>' +
      '<div role="main"><header><h1>Role main heading</h1></header></div>';
    const result = texts(html, { skipPageChrome: true });
    expect(result).toContain('Article heading');
    expect(result).toContain('Article body');
    expect(result).toContain('Main heading');
    expect(result).toContain('Role main heading');
  });

  it('body > div > header[role="banner"]（GitHub 顶栏形态）在开启时跳过', () => {
    const html =
      '<div id="app"><header role="banner"><p>Top bar text</p></header><p>Page content</p></div>';
    expect(texts(html, { skipPageChrome: true })).toEqual(['Page content']);
  });
});

describe('设置：skipPageChrome 默认值、老数据补齐与存取往返', () => {
  it('DEFAULT_SETTINGS.skipPageChrome 为 true，CURRENT_VERSION 仍为 9', () => {
    expect(DEFAULT_SETTINGS.skipPageChrome).toBe(true);
    expect(CURRENT_VERSION).toBe(9);
  });

  it('mergeSettings：缺失补 true，非法值回落 true，false 原样保留', () => {
    expect(mergeSettings({}).skipPageChrome).toBe(true);
    expect(mergeSettings({ skipPageChrome: 'no' as never }).skipPageChrome).toBe(true);
    expect(mergeSettings({ skipPageChrome: false }).skipPageChrome).toBe(false);
  });

  it('老数据（v8，缺 skipPageChrome）读出来补 true，且不改写磁盘', async () => {
    const area = new MemoryStorage();
    const stored = { version: 8, targetLang: 'ja', mainContentOnly: false };
    await area.set({ [SETTINGS_KEY]: stored });
    const settings = await loadSettings(area);
    expect(settings.skipPageChrome).toBe(true);
    expect(settings.version).toBe(CURRENT_VERSION);
    expect((await area.get([SETTINGS_KEY]))[SETTINGS_KEY]).toEqual(stored);
  });

  it('存取往返：false / true 都原样回来，不会回弹', async () => {
    const area = new MemoryStorage();
    await saveSettings({ ...DEFAULT_SETTINGS, skipPageChrome: false }, area);
    expect((await loadSettings(area)).skipPageChrome).toBe(false);

    const area2 = new MemoryStorage();
    await saveSettings({ ...DEFAULT_SETTINGS, skipPageChrome: true }, area2);
    expect((await loadSettings(area2)).skipPageChrome).toBe(true);
  });

  it('loadUiSettings 投影保留 skipPageChrome', async () => {
    const area = new MemoryStorage();
    await area.set({ [SETTINGS_KEY]: { version: CURRENT_VERSION, skipPageChrome: false } });
    await expect(loadUiSettings(area)).resolves.toMatchObject({ skipPageChrome: false });
  });
});

describe('诊断模式：页面框架噪音原因文案', () => {
  function diagnose(target: Element, skipPageChrome: boolean | undefined): ReturnType<typeof diagnoseElement> {
    return diagnoseElement(target, {
      scanOptions: () => ({
        targetLang: 'zh-Hans',
        pageHasKana: false,
        ...(skipPageChrome === undefined ? {} : { skipPageChrome }),
      }),
      stats: () => null,
      mainContent: () => ({ enabled: false, reason: 'body · text 0' }),
    });
  }

  it('skipPageChrome: true 时 nav / footer / aside / [role=banner] 返回 page-chrome', () => {
    const cases: Array<[string, string]> = [
      ['<nav><p id="t">Menu item</p></nav>', 'nav'],
      ['<footer><p id="t">Footer text</p></footer>', 'footer'],
      ['<aside><p id="t">Sidebar text</p></aside>', 'aside'],
      ['<div role="banner"><p id="t">Banner text</p></div>', 'div'],
    ];
    for (const [html, expectedTag] of cases) {
      document.body.innerHTML = html;
      const target = document.getElementById('t') as Element;
      const diagnosis = diagnose(target, true);
      expect([html, diagnosis.finding.reason]).toEqual([html, 'page-chrome']);
      expect(diagnosis.finding.text).toContain('导航/页脚区域跳过');
      expect(diagnosis.finding.detail).toContain('祖先');
      const reported = diagnosis.finding.reportedElement;
      expect(reported.tagName.toLowerCase()).toBe(expectedTag);
      expect(reported).toBe(target.parentElement);
    }
  });

  it('点在页面框架容器自身：detail 报「自身」', () => {
    document.body.innerHTML = '<nav id="nav"><p>Menu item</p></nav>';
    const diagnosis = diagnose(document.getElementById('nav') as Element, true);
    expect(diagnosis.finding.reason).toBe('page-chrome');
    expect(diagnosis.finding.detail).toBe('自身 nav#nav');
    expect(diagnosis.finding.reportedElement).toBe(document.getElementById('nav'));
  });

  it('article / main / [role=main] 内的 <header> 不报 page-chrome', () => {
    document.body.innerHTML =
      '<article><header id="h"><h1 id="t">Article heading</h1></header></article>' +
      '<main><header id="h2"><h1 id="t2">Main heading</h1></header></main>' +
      '<div role="main"><header id="h3"><h1 id="t3">Role main heading</h1></header></div>';
    for (const id of ['t', 't2', 't3']) {
      const diagnosis = diagnose(document.getElementById(id) as Element, true);
      expect([id, diagnosis.finding.reason]).not.toEqual([id, 'page-chrome']);
    }
  });

  it('skipPageChrome 为 false 或缺省时不报 page-chrome', () => {
    document.body.innerHTML = '<nav><p id="t">Menu item</p></nav>';
    for (const flag of [false, undefined]) {
      const diagnosis = diagnose(document.getElementById('t') as Element, flag);
      expect(diagnosis.finding.reason).not.toBe('page-chrome');
    }
  });
});
