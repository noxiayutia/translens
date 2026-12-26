/**
 * @vitest-environment jsdom
 *
 * T1：两份 `{{n}}` 正则的**一致性**。
 *
 * 为什么会有两份：`src/engines` 是纯函数层，不得反向 import `src/content`
 * （分层守卫 `tests/core/layering.test.ts`），于是 `openai-compat.ts` 自己写了一份
 * `PLACEHOLDER`，与 `inline-token.ts` 的 `PLACEHOLDER_RE` 隔层相望。**复制是代价，不是设计**——
 * 代价必须可检验，否则它迟早变成两份各自漂移的真实现。
 *
 * 这份文件就是那个检验：同一组输入同时喂两边，匹配集必须逐项相同、`test()` 判定必须同真同假。
 * 它不证明哪一份是对的（那由各自的用例守），它只证明**两边还认同一件事**。
 *
 * 顺带钉死"形状合法 ≠ 可还原"：编号越界（`{{99}}`）、编号重复、`{{ 1 }}` 这类畸形，
 * 正则两边都照样匹配（它们管形状不管编号），能不能还原由 `renderTokenized()` 裁决。
 */
import { describe, expect, it } from 'vitest';
import { PLACEHOLDER } from '../../src/engines/openai-compat';
import {
  PLACEHOLDER_RE,
  renderTokenized,
  tokenPlaceholder,
  type InlineToken,
} from '../../src/content/inline-token';

/** 用一份正则把文本里所有占位符捞出来（字面量数组，含重复）。 */
function matches(re: RegExp, text: string): string[] {
  const global = new RegExp(re.source, 'g');
  const found: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = global.exec(text)) !== null) {
    found.push(match[0]);
    // 零长匹配会让 exec 原地打转（`{{}}` 这类不会，但改正则的人可能写出会的形式）。
    if (match[0] === '') global.lastIndex += 1;
  }
  return found;
}

/**
 * 夹具：`[文本, 期望的匹配集]`。
 *
 * 期望值在这里是**故意写死的**：只比"两边相同"时，两份正则一起改歪也照样绿
 * （都认 `[1]` ⇒ 相同 ⇒ 通过，而采集端发的是 `{{n}}`）。写死才拦得住这种同心漂移。
 */
const FIXTURES: Array<[string, string[]]> = [
  // 正常形状：段内编号从 1 起算。
  ['Call {{1}} once per render.', ['{{1}}']],
  ['Press {{1}} then {{2}} to copy.', ['{{1}}', '{{2}}']],
  // 编号 0：形状合法（正则只认 `\d+`），能不能还原另说。
  ['Reset {{0}} first.', ['{{0}}']],
  // 越界编号：形状合法，登记表里没有 ⇒ 渲染端判不可还原。
  ['Call {{99}} now.', ['{{99}}']],
  // 重复编号：形状合法，数量对不上 ⇒ 渲染端判不可还原。
  ['{{1}} and {{1}} again', ['{{1}}', '{{1}}']],
  // 粘连（占位符之间没有空格，中文里很常见）。
  ['调用{{1}}后{{2}}生效', ['{{1}}', '{{2}}']],
  // 混排：只有形状对的那些算。
  ['{{1}} [2] {{ 3 }} {{4}}', ['{{1}}', '{{4}}']],
  // 三层花括号：内层那个是占位符，外层花括号是正文。
  ['a{{{1}}}b', ['{{1}}']],
  // 畸形：一律**不**匹配（不是"匹配但修不好"，是根本不是占位符）。
  ['{{ 1 }}', []],
  ['{{}}', []],
  ['{{a}}', []],
  ['{{-1}}', []],
  ['{1}', []],
  ['[1]', []],
  ['<<<1>>>', []],
  // 无占位符的普通文本。
  ['A plain paragraph without any token.', []],
  ['', []],
];

/** 造一个 token 登记表：`[1..n]` 各一个。 */
function tokens(...indices: number[]): InlineToken[] {
  return indices.map((index) => ({
    index,
    tag: 'CODE',
    text: `word${String(index)}`,
    style: {
      color: '',
      backgroundColor: '',
      fontFamily: '',
      fontSize: '',
      fontWeight: '',
      fontStyle: '',
      padding: '',
      borderRadius: '',
    },
  }));
}

/** 拿一段译文去还原，返回还原数（`null` = 不可还原）。 */
function restore(translation: string, table: InlineToken[]): number | null {
  const body = document.createElement('div');
  return renderTokenized(body, document, translation, table);
}

describe('占位符正则：引擎侧与内容侧必须认同一件事', () => {
  it('两边都是**非全局**式（全局式的 lastIndex 会跨调用漂移）', () => {
    expect(PLACEHOLDER.global).toBe(false);
    expect(PLACEHOLDER_RE.global).toBe(false);
    expect(PLACEHOLDER.source).toBe(PLACEHOLDER_RE.source.replace('(\\d+)', '\\d+'));
  });

  it.each(FIXTURES)('%s → 匹配集两边逐项相同', (text, expected) => {
    const engine = matches(PLACEHOLDER, text);
    const content = matches(PLACEHOLDER_RE, text);
    expect(engine).toEqual(expected);
    expect(content).toEqual(expected);
    expect(engine).toEqual(content);
  });

  it.each(FIXTURES)('%s → 有无占位符的判定两边同真同假', (text) => {
    // `buildMessages()` 的注入条件就是 `texts.some(PLACEHOLDER.test)`：
    // 两边判定一旦分歧，就会出现"送了占位符却没下保护指令"（或反之）的沉默错译。
    expect(PLACEHOLDER.test(text)).toBe(PLACEHOLDER_RE.test(text));
  });

  it('`tokenPlaceholder()` 造出来的每一个编号都被两边认下', () => {
    for (let index = 1; index <= 8; index += 1) {
      const literal = tokenPlaceholder(index);
      expect(matches(PLACEHOLDER, literal)).toEqual([literal]);
      expect(matches(PLACEHOLDER_RE, literal)).toEqual([literal]);
    }
  });

  it('反空转：这份断言真的会红（把 `[1]` 也算成占位符时，两边一起歪也必须被抓到）', () => {
    const bracketOnly = /\[\d+\]/;
    const broken = 'Use [1] here';
    // 正例：现两式都不认 `[1]`。
    expect(matches(PLACEHOLDER, broken)).toEqual([]);
    expect(matches(PLACEHOLDER_RE, broken)).toEqual([]);
    // 反例：一个"只认方括号"的式子会给出不同的匹配集 ⇒ 上面的断言不是恒真的。
    expect(matches(bracketOnly, broken)).toEqual(['[1]']);
    expect(matches(bracketOnly, broken)).not.toEqual(matches(PLACEHOLDER, broken));
  });
});

describe('形状合法 ≠ 可还原：越界 / 重复 / 畸形由渲染端裁决', () => {
  it('越界编号 `{{99}}`：正则认它，`renderTokenized()` 判不可还原（返回 null）', () => {
    expect(matches(PLACEHOLDER, 'Call {{99}} now.')).toEqual(['{{99}}']);
    expect(restore('Call {{99}} now.', tokens(1))).toBeNull();
  });

  it('重复编号：形状合法但数量对不上 ⇒ null（不是"还原两次同一个"）', () => {
    expect(restore('{{1}} and {{1}} again', tokens(1))).toBeNull();
  });

  it('`{{ 1 }}`（带空格）：正则不认它 ⇒ 一个都还原不出来 ⇒ null', () => {
    expect(matches(PLACEHOLDER, 'Call {{ 1 }} now')).toEqual([]);
    expect(restore('Call {{ 1 }} now', tokens(1))).toBeNull();
  });

  it('编号齐全且形状正确时才还原：数量与编号都要对得上', () => {
    expect(restore('调用 {{1}} 与 {{2}} 生效', tokens(1, 2))).toBe(2);
    expect(restore('调用 {{1}} 与 {{3}} 生效', tokens(1, 2))).toBeNull();
    expect(restore('调用 {{1}} 生效', tokens(1, 2))).toBeNull();
  });
});
