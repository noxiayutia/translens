/**
 * @vitest-environment jsdom
 *
 * **v0.1.0 段落基线的溯源守卫**（`tests/golden/v0.1.0/segments.json 的来历）。
 *
 * 与 `record.test.ts` 拆开的原因：录制是**手动动作**（换基线时跑一次，会把文件重写），
 * 守卫是**每次都跑**的门禁。两件事放在同一个 describe 里时，"skip 掉录制"很容易顺手把
 * 守卫一起 skip 掉——那正是"基线来历无人看守"的形状，而它一旦失守，
 * `flag-parity-inline-token.test.ts` 里"开关关 == 基线"那条就退化成自己跟自己比。
 *
 * 这里断言的是：**当前实现在 `inlineTokenEnabled: false` 下的输出** 与
 * **v0.1.0 的采集器源码快照**（`extractor-v0.1.0.ts`，git ad9ded7）在同一批夹具页上
 * **逐条相等**。少了这一条，JSON 只是"某个版本的输出"，不是"v0.1.0 的输出"。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectSegments as collectV010 } from './extractor-v0.1.0';
import { collectSegments } from '../../../src/content/extractor';

const FIXTURE_DIR = join(import.meta.dirname, '..', '..', '..', '.qa', 'fixture');

/** 验收 9① 点名的三页：`verbatim`（记号/噪声）、`article`（混合内容）、`scale600`（规模）。 */
const PAGES = ['verbatim.html', 'article.html', 'scale600.html'] as const;

/**
 * 把夹具页整个写进文档：`document.write` 而不是 `body.innerHTML = …`——
 * 夹具的 `<head>` 里有 `<style>`，`sr-only`、隐藏判定那些结论**依赖**它；
 * 只把 body 塞进去的话，页面级样式全丢，录出来的基线不是真机上的那一批段落。
 */
function loadPage(name: string): void {
  const html = readFileSync(join(FIXTURE_DIR, name), 'utf8');
  document.open();
  document.write(html);
  document.close();
}

/** 两个采集器的返回类型不同（v0.1.0 的段落没有 `tokens` 字段），只比文本。 */
function textOf(segments: Array<{ text: string }>): string[] {
  return segments.map((segment) => segment.text);
}

describe('v0.1.0 段落基线：开关关闭 == v0.1.0 源码快照', () => {
  for (const page of PAGES) {
    it(`${page}：逐条相等`, () => {
      loadPage(page);
      const v010 = textOf(collectV010(document.body, { targetLang: 'zh-Hans' }));
      loadPage(page);
      const off = textOf(collectSegments(document.body, { targetLang: 'zh-Hans', inlineTokenEnabled: false }));
      // 带上页码：失败信息要能直接看出是哪一页、是条数变了还是某一条变了。
      expect([page, off]).toEqual([page, v010]);
      // 反空转：这条页上得真有段落（夹具被清空 / 采集整页返回空 都会让上面那条恒绿）。
      expect(off.length).toBeGreaterThan(0);
    });
  }

  it('三页的段落条数是 7 / 14 / 601（与 segments.json 一致）', () => {
    const counts = PAGES.map((page) => {
      loadPage(page);
      return textOf(collectV010(document.body, { targetLang: 'zh-Hans' })).length;
    });
    expect(counts).toEqual([7, 14, 601]);
  });

  /**
   * **读数（不是期望）**：这三页里没有一处"句子里的"行内代码。
   *
   * `article.html` 只有一个 `<pre><code>`（整块代码，按设计继续整块跳过）；
   * `noise-gate.html` 里的 `<code>` 只出现在**注释**里。也就是说这份基线里不含任何 `{{n}}`
   * ——含行内 token 的页是后来补的 `.qa/fixture/inline-code.html`（见 `.qa/run-token-probe.mjs`）。
   */
  it('这三页没有行内 token（基线因此不含占位符）', () => {
    for (const page of PAGES) {
      loadPage(page);
      const inline = Array.from(document.body.querySelectorAll('code, kbd, samp')).filter(
        (element) => element.closest('pre') === null,
      );
      expect([page, inline.length]).toEqual([page, 0]);
    }
  });

  /**
   * 反空转：上面三条"逐条相等"要是跑在一条根本没生效的链路上（开关没接进采集），
   * 两边都会按 v0.1.0 跑，用例照样恒绿。所以这里**造一个含行内 code 的段落**再比一次。
   */
  it('页上有行内 code 时，开关打开的输出与 v0.1.0 不同（反空转）', () => {
    const probe = document.createElement('p');
    probe.innerHTML = 'Call <code>useEffect</code> once per render.';

    loadPage('article.html');
    document.body.append(probe.cloneNode(true));
    const v010 = textOf(collectV010(document.body, { targetLang: 'zh-Hans' }));

    loadPage('article.html');
    document.body.append(probe.cloneNode(true));
    const on = textOf(collectSegments(document.body, { targetLang: 'zh-Hans', inlineTokenEnabled: true }));

    expect(on).not.toEqual(v010);
    expect(on.some((text) => text.includes('{{1}}'))).toBe(true);
    // 关掉开关时仍然逐字相同：差异必须**只**由开关引起，不能夹带别的改动。
    loadPage('article.html');
    document.body.append(probe.cloneNode(true));
    expect(textOf(collectSegments(document.body, { targetLang: 'zh-Hans', inlineTokenEnabled: false }))).toEqual(v010);
  });
});
