/**
 * @vitest-environment jsdom
 *
 * T1 验收 1：行内 token 的**采集端**形状。
 *
 * 断言的是"送出去的文本长什么样"，不是"页面上藏了什么"——后者归
 * `tests/content/renderer-token.test.ts`。两件事分开是因为它们各自会红在不同的改动上：
 * 采集改了但渲染没跟上（或反过来）时，只有分开的两份才能在正确的那一份上报出来。
 *
 * 归一化空白后比较（`normalizeText`）：`inlineText()` 刻意不 trim（首尾空白留给拼接处的
 * 分隔符判定），裸 `===` 会随分隔符的实现细节变红，而那种红不指向任何真缺陷。
 */
import { describe, expect, it } from 'vitest';
import { collectSegments } from '../../src/content/extractor';
import {
  MAX_TOKENS_PER_SEGMENT,
  MAX_TOKEN_TEXT,
  tokenSignature,
} from '../../src/content/inline-token';
import { normalizeText } from '../../src/core/lang';

/** 采集一段 HTML，返回段文本与 token 登记表。 */
function collect(html: string, inlineTokenEnabled?: boolean): ReturnType<typeof collectSegments> {
  document.body.innerHTML = html;
  return collectSegments(document.body, { targetLang: 'zh-Hans', inlineTokenEnabled });
}

const texts = (html: string, inlineTokenEnabled?: boolean): string[] =>
  collect(html, inlineTokenEnabled).map((segment) => normalizeText(segment.text));

describe('行内 token：段文本的形状', () => {
  it('（验收 1）Call <code>useEffect</code> once per render. → Call {{1}} once per render.', () => {
    const segments = collect('<p>Call <code>useEffect</code> once per render.</p>');
    expect(segments).toHaveLength(1);
    expect(normalizeText(segments[0].text)).toBe('Call {{1}} once per render.');
    expect(segments[0].tokens?.[0]).toMatchObject({ index: 1, tag: 'CODE', text: 'useEffect' });
  });

  it('kbd / samp 与 code 同一条路径（标签名如实带出）', () => {
    const segments = collect('<p>Press <kbd>Ctrl</kbd> or run <samp>npm test</samp> now</p>');
    expect(normalizeText(segments[0].text)).toBe('Press {{1}} or run {{2}} now');
    expect(segments[0].tokens?.map((token) => [token.index, token.tag, token.text])).toEqual([
      [1, 'KBD', 'Ctrl'],
      [2, 'SAMP', 'npm test'],
    ]);
  });

  it('嵌套在行内元素里的 token 也进段（<b><code>x</code></b>）', () => {
    expect(texts('<p>Call <b><code>useEffect</code></b> once</p>')).toEqual(['Call {{1}} once']);
  });

  it('整块 <pre><code> 继续整块跳过，不产出占位符', () => {
    const segments = collect('<pre><code>const a = compute();</code></pre><p>Real paragraph</p>');
    // 整块代码一个字都不进文本：这句是 T1 的边界（"只处理句子里的 token"），
    // 它一旦变成 `{{1}}`，技术文档里的代码块就会被整段送翻。
    expect(segments.map((segment) => normalizeText(segment.text))).toEqual(['Real paragraph']);
  });

  it('块级 display 的 <code> 不是 token（它是代码块，不是句子里的词）', () => {
    const segments = collect('<p>Intro <code style="display:block">npm run build</code> tail</p>');
    expect(segments.map((segment) => normalizeText(segment.text))).toEqual(['Intro tail']);
  });

  it('可编辑区域里的行内代码不产出占位符（草稿是隐私，与"整块跳过"同一条闸）', () => {
    const segments = collect('<p contenteditable="true">Run <code>npm run build</code> now</p>');
    expect(segments).toHaveLength(0);
  });

  it('隐藏的行内代码不产出占位符（隐藏子树一个字符都不送出去）', () => {
    expect(texts('<p>Call <code style="display:none">useEffect</code> once</p>')).toEqual(['Call once']);
  });
});

describe('行内 token：预算闸（验收 6）', () => {
  /** 造 n 个 token 的段落。 */
  const withTokens = (count: number, word = 'x'.repeat(3)): string =>
    `<p>${Array.from({ length: count }, (_unused, i) => `w${String(i)} <code>${word}${String(i)}</code>`).join(' ')} tail</p>`;

  it(`单段 token 数 > ${String(MAX_TOKENS_PER_SEGMENT)} 个时不分词（整段按现行为送翻）`, () => {
    const over = texts(withTokens(MAX_TOKENS_PER_SEGMENT + 1));
    expect(over).toHaveLength(1);
    expect(over[0]).not.toContain('{{');
    // 退回的必须是 v0.1.0 的口径：token 一个字都不进文本，而不是"占位符留在文本里"。
    expect(over[0]).not.toContain('x'.repeat(3));
    expect(collect(withTokens(MAX_TOKENS_PER_SEGMENT + 1))[0]?.tokens).toBeUndefined();
  });

  it(`恰好 ${String(MAX_TOKENS_PER_SEGMENT)} 个仍然分词（边界在"超过"，不是"达到"）`, () => {
    const at = collect(withTokens(MAX_TOKENS_PER_SEGMENT));
    expect(at[0]?.tokens).toHaveLength(MAX_TOKENS_PER_SEGMENT);
    expect(normalizeText(at[0]?.text ?? '')).toContain(`{{${String(MAX_TOKENS_PER_SEGMENT)}}}`);
  });

  it(`单 token 文本 > ${String(MAX_TOKEN_TEXT)} 字符时整段不分词`, () => {
    const long = 'y'.repeat(MAX_TOKEN_TEXT + 1);
    const segments = collect(`<p>Call <code>${long}</code> now</p>`);
    expect(segments[0]?.tokens).toBeUndefined();
    expect(normalizeText(segments[0]?.text ?? '')).toBe('Call now');
  });
});

describe('行内 token：页内去重键必须带 token 指纹', () => {
  /**
   * `Call {{1}} once` 在 `useEffect` 与 `useLayoutEffect` 两种页面上**逐字相同**。
   *
   * 两处会按"文本相同"把它们当成同一段：**调度器的缓存键**（已由 `tokenSignature` 分开，
   * 见 `tests/background/scheduler.test.ts`）与**内容脚本的页内去重**
   * （`index.ts` 的 `membersByText`，键是 `text + '\u0000' + tokenSignature`）。
   * 后者漏了指纹就是同一页上一句译文被复用给另一个标识符，而且**没有任何报错**。
   *
   * 采集端这一侧要成立的前提（本文件守的）：两段**各自成段**，文本逐字相同，指纹不同。
   * 归并那一侧的断言在 `tests/content/index.test.ts`（"同文本不同 token 不并成一次请求"）。
   */
  it('同文本不同 token：各自成段，文本逐字相同而指纹不同', () => {
    const segments = collect(
      '<p>Call <code>useEffect</code> once</p><p>Call <code>useLayoutEffect</code> once</p>',
    );
    expect(segments).toHaveLength(2);
    expect(normalizeText(segments[0].text)).toBe('Call {{1}} once');
    expect(normalizeText(segments[1].text)).toBe(normalizeText(segments[0].text));
    expect(tokenSignature(segments[0].tokens)).not.toBe(tokenSignature(segments[1].tokens));
    expect(tokenSignature(segments[0].tokens)).toContain('useEffect');
    expect(tokenSignature(segments[1].tokens)).toContain('useLayoutEffect');
  });

  it('指纹里带编号与标签，不只是文本（换位置 / 换标签都要换指纹）', () => {
    const one = collect('<p>Call <code>useEffect</code> once</p>')[0]?.tokens;
    const sameTextOtherTag = collect('<p>Call <kbd>useEffect</kbd> once</p>')[0]?.tokens;
    expect(tokenSignature(one)).not.toBe(tokenSignature(sameTextOtherTag));
    // 没有 token 的段指纹是空串：与"有指纹"不互相命中（见 scheduler 的那条用例）。
    expect(tokenSignature(undefined)).toBe('');
    expect(tokenSignature([])).toBe('');
  });
});

describe('行内 token：降级开关（验收 9① 的采集侧）', () => {
  it('inlineTokenEnabled: false → 逐字回到 v0.1.0 的段文本（无占位符、无 tokens）', () => {
    const segments = collect('<p>Call <code>useEffect</code> once per render.</p>', false);
    expect(normalizeText(segments[0].text)).toBe('Call once per render.');
    expect(segments[0].tokens).toBeUndefined();
  });

  it('省略该选项 = 开启（默认 true，与 DEFAULT_SETTINGS.inlineTokenEnabled 同值）', () => {
    expect(texts('<p>Call <code>useEffect</code> once</p>')).toEqual([
      texts('<p>Call <code>useEffect</code> once</p>', true)[0],
    ]);
  });

  /**
   * 关掉开关时"分隔符"也必须回到 v0.1.0 的口径：`Call<code>x</code>now` 不分词时拼的是
   * `Call` + `now` ⇒ `Call now`，而带占位符是 `Call{{1}}now`（`{` 不是词字符 ⇒ 不补空格）。
   * 这条盯着 `TextRun.plain` 那份独立累加器——用"把占位符删掉"倒推会在这里露馅。
   */
  it('关掉开关时的分隔符与 v0.1.0 逐字相同（不是"占位符被删掉"）', () => {
    expect(texts('<p>Call<code>useEffect</code>now</p>', false)).toEqual(['Call now']);
    expect(texts('<p>Call<code>useEffect</code>now</p>', true)).toEqual(['Call{{1}}now']);
  });
});
