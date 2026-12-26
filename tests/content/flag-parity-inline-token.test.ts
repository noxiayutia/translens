/**
 * @vitest-environment jsdom
 *
 * T1 验收 9（硬门禁）：**降级开关 parity**——`inlineTokenEnabled: false` 必须逐字回到 v0.1.0。
 *
 * 四条里最容易漏的是 ③（`mergeSettings` 白名单）：开关的值存进去了，但白名单没这一项，
 * 读回来又被默认值盖回 `true` —— 界面上"关了"，页面行为上是"开"，而且**没有任何报错**。
 * 这种"开关回弹"只有存取往返测得出来，所以 ③ 不是可选项。
 *
 * 与 T4 的 parity 拆成两个文件（A-B.1-8）：两个开关一起测时，红的那条没法归因到哪个开关。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as inlineToken from '../../src/content/inline-token';
import { collectSegments } from '../../src/content/extractor';
import { DomRenderer } from '../../src/content/renderer';
import { diagnoseElement, formatClipboard } from '../../src/content/diagnose';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../../src/shared/settings';
import { MemoryStorage } from '../helpers/memory-storage';

/** v0.1.0 一次性录下的段落序列（来历与录制命令写在 JSON 里）。 */
const GOLDEN = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'golden', 'v0.1.0', 'segments.json'), 'utf8'),
) as { pages: Record<string, string[]> };

const FIXTURE_DIR = join(import.meta.dirname, '..', '..', '.qa', 'fixture');

function loadPage(name: string): void {
  const html = readFileSync(join(FIXTURE_DIR, name), 'utf8');
  // `document.write` 而不是 `body.innerHTML`：夹具的 `<head>` 里有 `<style>`，
  // sr-only / 隐藏判定那些结论依赖它（详见 golden/record.test.ts 的同一条注释）。
  document.open();
  document.write(html);
  document.close();
}

describe('验收 9① 采集输出与 v0.1.0 基线逐条相等', () => {
  for (const [page, expected] of Object.entries(GOLDEN.pages)) {
    it(`${page}：inlineTokenEnabled=false 的输出与基线逐条相等`, () => {
      loadPage(page);
      const texts = collectSegments(document.body, { targetLang: 'zh-Hans', inlineTokenEnabled: false }).map(
        (segment) => segment.text,
      );
      expect(texts).toEqual(expected);
      // 顺手钉住"没有 tokens"：开关关掉时段落上不该有 token 登记表，
      // 渲染端据此走 v0.1.0 的路径（见 ExtractedSegment.tokens 的注释）。
      expect(
        collectSegments(document.body, { targetLang: 'zh-Hans', inlineTokenEnabled: false }).filter(
          (segment) => segment.tokens !== undefined,
        ),
      ).toHaveLength(0);
    });
  }
});

describe('验收 9② 渲染端不走还原路径（renderTokenized 调用次数 = 0）', () => {
  /**
   * 句子里带行内 code 的段落：开关两边都用它，差异才只可能来自开关。
   *
   * 译文必须**照抄占位符**（`调用 {{1}} 每次渲染。`）：F1 之后回退判定前移到了
   * `planTokenized()`（建宿主之前），占位符对不上时根本不会走到 `renderTokenized()`，
   * 用"没有占位符的译文"当反空转只会得到 0 次——那是 F1 生效的结果，不是 spy 没接上。
   */
  function mountWithCode(enabled: boolean): { spy: ReturnType<typeof vi.spyOn>; calls: number } {
    document.body.innerHTML = '<p>Call <code>useEffect</code> once per render.</p>';
    const segments = collectSegments(document.body, { targetLang: 'zh-Hans', inlineTokenEnabled: enabled });
    const spy = vi.spyOn(inlineToken, 'renderTokenized');
    const renderer = new DomRenderer(document, 'translated-only');
    for (const segment of segments) renderer.mount(segment, 'done', '调用 {{1}} 每次渲染。');
    return { spy, calls: spy.mock.calls.length };
  }

  it('开关关闭时 renderTokenized 一次都不调用', () => {
    const { spy, calls } = mountWithCode(false);
    expect(calls).toBe(0);
    spy.mockRestore();
  });

  /**
   * 反空转：开关打开时同一段必须**调用过**——否则上面那条 0 次只是"spy 没接上"。
   */
  it('（反空转）开关打开时同一段会调用它', () => {
    const { spy, calls } = mountWithCode(true);
    expect(calls).toBeGreaterThan(0);
    spy.mockRestore();
  });
});

describe('验收 9③ 存取往返（防 mergeSettings 白名单漏项）', () => {
  it('saveSettings → loadSettings 之后仍是 false（不会回弹成默认 true）', async () => {
    const area = new MemoryStorage();
    await saveSettings({ ...DEFAULT_SETTINGS, inlineTokenEnabled: false }, area);

    const loaded = await loadSettings(area);
    expect(loaded.inlineTokenEnabled).toBe(false);
    // 另一半也钉住：true 存进去也要原样回来（白名单只认 boolean，不该把某一侧吃掉）。
    const area2 = new MemoryStorage();
    await saveSettings({ ...DEFAULT_SETTINGS, inlineTokenEnabled: true }, area2);
    expect((await loadSettings(area2)).inlineTokenEnabled).toBe(true);
  });

  it('默认值是 true（修缺陷，不是加功能）', () => {
    expect(DEFAULT_SETTINGS.inlineTokenEnabled).toBe(true);
  });
});

describe('验收 9④ 诊断面板报得出开关状态', () => {
  it('formatClipboard 含 inlineTokenEnabled=false', () => {
    document.body.innerHTML = '<p id="p">Ready to deploy</p>';
    const target = document.getElementById('p');
    if (target === null) throw new Error('段落不见了');

    const diagnosis = diagnoseElement(target, {
      scanOptions: () => ({ targetLang: 'zh-Hans', pageHasKana: false, inlineTokenEnabled: false }),
      stats: () => null,
      tokenFallback: () => 0,
      mainContent: () => ({ enabled: false, reason: 'body · text 0' }),
    });
    expect(formatClipboard(diagnosis)).toContain('inlineTokenEnabled=false');
  });

  it('开关开着时报 true，并带上回退段数（那个数是"要不要换协议"的判据）', () => {
    document.body.innerHTML = '<p id="p">Ready to deploy</p>';
    const target = document.getElementById('p');
    if (target === null) throw new Error('段落不见了');

    const diagnosis = diagnoseElement(target, {
      scanOptions: () => ({ targetLang: 'zh-Hans', pageHasKana: false, inlineTokenEnabled: true }),
      stats: () => null,
      tokenFallback: () => 3,
      mainContent: () => ({ enabled: false, reason: 'body · text 0' }),
    });
    const text = formatClipboard(diagnosis);
    expect(text).toContain('inlineTokenEnabled=true');
    expect(text).toContain('占位符回退 3 段');
  });
});
