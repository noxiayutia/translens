/**
 * @vitest-environment jsdom
 *
 * 断言约定：断言"还是原来那个节点"必须用 `toBe` / `===`，不能用 `toEqual`。
 * vitest 的 `equals` 对 DOM 节点走 DOM3 `isEqualNode`（**结构比较**，见本仓库 vitest 5.0.0 的
 * `node_modules/vitest/dist/chunks/index.OVGXnVRj.js:1289`）。实测探针读数：
 *   `expect(段落.cloneNode(true)).toEqual(段落)`             → **PASS**
 *   `expect({kind:'before',node:克隆体}).toEqual({…原节点})`  → **PASS**
 * 落点"指错成了一个同构节点"因此是假通过；要钉身份只能显式比。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { collectSegments, collectSegmentsWithin, isBlockDisplay, pageHasKana } from '../../src/content/extractor';

function mount(html: string): HTMLElement {
  document.body.innerHTML = html;
  return document.body;
}

/**
 * 参照实现：与被测代码无关，只按 WU7 的拼接规格重写一遍——
 * 「片段内部折叠空白、不 trim；拼接时只有两侧都是词字符、且都不在 CJK 区间才补一个空格」。
 * 不变量用例靠它独立算出期望值，避免拿被测函数去验证被测函数。
 */
const REF_SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'CODE',
  'PRE',
  'KBD',
  'SAMP',
  'TEXTAREA',
  'INPUT',
  'SELECT',
  'OPTION',
  'SVG',
  'CANVAS',
  'IFRAME',
  'VIDEO',
  'AUDIO',
  'HEAD',
  'TITLE',
  'META',
  'LINK',
]);
// BUTTON 刻意**不在**名单里：按钮上承载的是界面文字，该翻（2026-09 修 digitalocean
// 导航 Products/Solutions 不翻的事故）；`<input>` / `<select>` / `<textarea>` /
// `<option>` 的值不是正文，仍然全数保留。
const REF_WORD = /[\p{L}\p{N}]/u;
const REF_CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u;

function refJoin(previous: string, next: string): string {
  if (previous === '' || next === '') return previous + next;
  const last = previous[previous.length - 1];
  const first = next[0];
  if (/\s/.test(last) || /\s/.test(first)) return previous + next;
  if (REF_CJK.test(last) || REF_CJK.test(first)) return previous + next;
  if (!REF_WORD.test(last) || !REF_WORD.test(first)) return previous + next;
  return `${previous} ${next}`;
}

/** 参照实现：把一个只含行内内容的元素的文本按规格拼出来。 */
function refTextOf(element: Element): string {
  let out = '';
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      out = refJoin(out, (node.nodeValue ?? '').replace(/\s+/g, ' '));
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const child = node as Element;
    if (REF_SKIP_TAGS.has(child.tagName)) return;
    for (const grandChild of Array.from(child.childNodes)) walk(grandChild);
  };
  for (const child of Array.from(element.childNodes)) walk(child);
  return out.replace(/\s+/g, ' ').trim();
}

/** 参照实现里「块级」按标签名判定：与被测代码的 computed display 判定互相独立。 */
const REF_BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DETAILS',
  'DIALOG',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HGROUP',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'SUMMARY',
  'TABLE',
  'TBODY',
  'TD',
  'TFOOT',
  'TH',
  'THEAD',
  'TR',
  'UL',
]);

/**
 * 参照实现：容器里的松散文本运行——以块级子元素为界切分，
 * 每个运行给出「拼好的文本」与「这段文本之后的下一个兄弟节点」（容器末尾是 null）。
 */
function refLooseRuns(container: Element): Array<{ text: string; before: Node | null }> {
  const nodes = Array.from(container.childNodes);
  const runs: Array<{ text: string; before: Node | null }> = [];
  let current: { text: string; before: Node | null } | null = null;

  nodes.forEach((node, index) => {
    if (node.nodeType === Node.ELEMENT_NODE && REF_BLOCK_TAGS.has((node as Element).tagName)) {
      current = null;
      return;
    }
    if (current === null) {
      current = { text: '', before: null };
      runs.push(current);
    }
    if (node.nodeType === Node.TEXT_NODE) {
      current.text = refJoin(current.text, (node.nodeValue ?? '').replace(/\s+/g, ' '));
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      current.text = refJoin(current.text, refTextOf(node as Element));
    }
    current.before = nodes[index + 1] ?? null;
  });

  return runs
    .map((run) => ({ text: run.text.replace(/\s+/g, ' ').trim(), before: run.before }))
    .filter((run) => run.text !== '');
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('isBlockDisplay', () => {
  it('识别块级 display', () => {
    expect(isBlockDisplay('block')).toBe(true);
    expect(isBlockDisplay('list-item')).toBe(true);
    expect(isBlockDisplay('table-cell')).toBe(true);
    expect(isBlockDisplay('flex')).toBe(true);
    expect(isBlockDisplay('grid')).toBe(true);
  });

  it('行内与空值不算块级', () => {
    expect(isBlockDisplay('inline')).toBe(false);
    expect(isBlockDisplay('inline-block')).toBe(false);
    expect(isBlockDisplay('')).toBe(false);
    expect(isBlockDisplay(undefined)).toBe(false);
  });
});

/**
 * 隐藏判定（display:none / visibility:hidden / hidden / aria-hidden）与行内文本拼装
 * 现在都只在 collectSegments 内部按元素缓存一次，所以这里不再单独断言那两个内部函数，
 * 改由下面 collectSegments 的用例端到端覆盖——那里才是它们真正影响结果的地方。
 */

describe('collectSegments', () => {
  it('把每个段落收成一段', () => {
    const root = mount('<p>Hello world</p><p>Goodbye world</p>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Hello world', 'Goodbye world']);
  });

  it('行内子元素不单独成段', () => {
    const root = mount('<p>Hello <b>bold</b> world</p>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments).toHaveLength(1);
    expect(segments[0].text).toBe('Hello bold world');
  });

  it('折叠空白', () => {
    const root = mount('<p>  Hello\n   world  </p>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Hello world']);
  });

  it('有空白或标点做边界时不重复补分隔符', () => {
    const root = mount('<p>Hello <b>bold</b>, and <i>italic</i>.</p>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Hello bold, and italic.']);
  });

  it('抽出文本与页面上写的文本逐字一致：标点与符号旁的空格不能被删掉', () => {
    const cases: Array<[string, string]> = [
      ['<p>The plan — announced today — failed.</p>', 'The plan — announced today — failed.'],
      ['<p>It costs 5 $ per unit today.</p>', 'It costs 5 $ per unit today.'],
      ['<p>Sales rose 50 % in May.</p>', 'Sales rose 50 % in May.'],
      ['<p>Compute a + b first.</p>', 'Compute a + b first.'],
      ['<p>Well ... that happened.</p>', 'Well ... that happened.'],
    ];
    for (const [html, expected] of cases) {
      expect(collectSegments(mount(html), { targetLang: 'zh-Hans' }).map((s) => s.text)).toEqual([expected]);
    }
  });

  it('中文之间不插空格，中英之间也不插', () => {
    const root = mount('<p>東京<b>タワー</b>へ行く</p>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['東京タワーへ行く']);
  });

  it('透明包裹里有块级后代时下钻进去成段（inline-block）', () => {
    const root = mount(
      '<div><span style="display:inline-block"><h3>Heading here</h3><p>Body text here</p></span></div>',
    );
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Heading here', 'Body text here']);
  });

  it('透明包裹里有块级后代时下钻进去成段（display:contents）', () => {
    const root = mount(
      '<div><section style="display:contents"><p>One two three</p><p>Four five six</p></section></div>',
    );
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['One two three', 'Four five six']);
  });

  it('inline-block 里没有块级后代时不算边界，仍并入父段', () => {
    const root = mount('<p>Hello <span style="display:inline-block">world</span></p>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Hello world']);
  });

  it('嵌套块级结构只取最内层文本块', () => {
    const root = mount('<div><p>One two</p><p>Three four</p></div>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['One two', 'Three four']);
  });

  it('跳过 script / style / code', () => {
    const root = mount(
      '<script>var a = 1;</script><style>p{color:red}</style><pre>const a = 1</pre><p>Real content here</p>',
    );
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Real content here']);
  });

  // ---- 按钮文字进采集（修 digitalocean 顶部导航 Products/Solutions 不翻的事故）----
  it('<button>Products</button> 的可见文字被采集', () => {
    const root = mount('<button>Products</button>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Products']);
  });

  it('digitalocean 导航形态：span 里的按钮文字成段，svg 与隐藏面板都不并入', () => {
    const root = mount(
      '<nav><ul><li>' +
        '<button type="button" aria-expanded="false"><span>Products</span>' +
        '<svg viewBox="0 0 12 12"><polyline points="2,4 6,8 10,4"/></svg></button>' +
        '<div class="dd" style="display:none"><a>Dropdown panel entry</a></div>' +
        '</li></ul></nav>',
    );
    const texts = collectSegments(root, { targetLang: 'zh-Hans' }).map((s) => s.text);
    expect(texts).toContain('Products');
    // svg 仍被跳过（符号也进不了文本）；隐藏面板照旧一个字都不采。
    expect(texts.join(' ')).not.toContain('Dropdown');
  });

  it('图标按钮不送采集：× / ☰ / ⌄ / 单个数字都被既有噪声闸挡住', () => {
    const root = mount(
      '<div><button type="button" aria-label="Close">×</button>' +
        '<button aria-label="Menu">☰</button><button>3</button>' +
        '<button aria-label="Fold">⌄</button><button>→</button></div>' +
        '<p>Real english sentence</p>',
    );
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Real english sentence']);
  });

  it('其余 SKIP 项一个不少：pre / input / select / textarea / svg 内 text 都不被采集（行内 code 改走占位符，见 T1）', () => {
    const root = mount(
      '<pre>const answer = compute;</pre>' +
        '<p>Inline <code>npm run build</code> command</p>' +
        '<input value="Submit form label"><textarea>Textarea draft content</textarea>' +
        '<select><option>Option label here</option></select>' +
        '<div><svg viewBox="0 0 9 9"><text>Label inside svg</text></svg></div>' +
        '<p>Genuine paragraph text</p>',
    );
    // T1 之前这里是 `Inline command`：行内 `<code>` 整块不进段文本，而节点又留在页面上可见，
    // 于是译文之后挂着那个标识符（顺序错乱）。现在它以占位符进段文本，由渲染端就地还原
    // ——**段文本的形状变了，这才是这次要改的事**（逐条比对见
    // `tests/content/extractor-inline-token.test.ts`，开关关闭的 parity 见 flag-parity 那份）。
    // 其余 SKIP 项一个字都不进文本，与 T1 之前逐字相同。
    expect(collectSegments(root, { targetLang: 'zh-Hans' }).map((s) => s.text)).toEqual([
      'Inline {{1}} command',
      'Genuine paragraph text',
    ]);
  });

  it('跳过隐藏元素', () => {
    const root = mount('<p style="display:none">Hidden text</p><p>Visible text</p>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Visible text']);
  });

  it('跳过纯数字与纯标点', () => {
    const root = mount('<p>12345</p><p>—— ……</p><p>Real content</p>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Real content']);
  });

  it('目标中文时跳过中文段落', () => {
    const root = mount('<p>这是中文段落</p><p>This is English</p>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['This is English']);
  });

  it('不重复采集已翻译过的节点', () => {
    const root = mount('<p data-jy-translated="1">Already done</p><p>Fresh content</p>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Fresh content']);
  });

  it('跳过插件自己注入的节点', () => {
    const root = mount('<p>Original text</p><jy-translation data-jy-root=""><span>译文</span></jy-translation>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Original text']);
  });

  it('给每段分配唯一 id 与递增 order', () => {
    const root = mount('<p>One two</p><p>Three four</p>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments[0].id).not.toBe(segments[1].id);
    expect(segments.map((s) => s.order)).toEqual([0, 1]);
    expect(segments[0].element.getAttribute('data-jy-id')).toBe(segments[0].id);
  });

  it('表格单元格各自成段', () => {
    const root = mount('<table><tbody><tr><td>First cell</td><td>Second cell</td></tr></tbody></table>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['First cell', 'Second cell']);
  });

  it('列表项各自成段且不重复', () => {
    const root = mount('<ul><li>First item</li><li>Second item</li></ul>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['First item', 'Second item']);
  });

  it('空页面返回空数组', () => {
    expect(collectSegments(mount(''), { targetLang: 'zh-Hans' })).toEqual([]);
  });

  it('支持自定义跳过谓词', () => {
    const root = mount('<p>Skip me</p><p>Keep me</p>');
    const segments = collectSegments(root, {
      targetLang: 'zh-Hans',
      shouldSkipText: (text) => text.startsWith('Skip'),
    });
    expect(segments.map((s) => s.text)).toEqual(['Keep me']);
  });

  // ---- 页面级假名上下文（修「纯汉字日文被静默跳过」的已知限制）----
  it('pageHasKana 探测：整页含假名/片假名时为 true，纯汉字页为 false', () => {
    expect(pageHasKana(mount('<p>本日はお日柄もよく</p><p>東京タワー</p>'))).toBe(true);
    expect(pageHasKana(mount('<p>東京都港区赤坂</p><p>漢字 123 abc</p>'))).toBe(false);
    expect(pageHasKana(mount('<p>这是一段纯中文内容</p>'))).toBe(false);
    expect(pageHasKana(mount(''))).toBe(false);
  });

  it('pageHasKana:true 时，纯汉字段落不因"疑似已是中文"被跳过', () => {
    const root = mount('<p>日本橋</p><p>日本語です</p>');
    // 默认（无页面上下文）：'日本橋' 无简繁特征、被判定为"已是 zh"→ 跳过。
    expect(collectSegments(root, { targetLang: 'zh-Hans' }).map((s) => s.text)).not.toContain('日本橋');
    // 页面级判定为"有假名"时放行：'日本橋' 很可能只是不用假名的日文。
    expect(collectSegments(root, { targetLang: 'zh-Hans', pageHasKana: true }).map((s) => s.text)).toContain(
      '日本橋',
    );
  });

  it('pageHasKana:false（无假名页）保留旧行为：纯中文段仍整体跳过', () => {
    const root = mount('<p>这是一段中文</p><p>另一段中文内容</p>');
    expect(collectSegments(root, { targetLang: 'zh-Hans', pageHasKana: false })).toEqual([]);
  });

  it('混合内容里容器自己的直接文本也成段，且保持文档顺序', () => {
    const root = mount(
      '<div>Article intro sentence here<p>Body paragraph one is here</p>Article outro sentence here</div>',
    );
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual([
      'Article intro sentence here',
      'Body paragraph one is here',
      'Article outro sentence here',
    ]);
  });

  it('混合内容的文本段锚在容器上，落点显式指向容器里的位置', () => {
    const root = mount('<div>Intro sentence here<p>Body paragraph text</p>Outro sentence here</div>');
    const div = document.querySelector('div') as HTMLElement;
    const paragraph = document.querySelector('p') as HTMLElement;
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });

    expect(segments[0].textRun).toBe(true);
    expect(segments[0].element).toBe(div);
    // 容器开头那段：译文插到紧随其后的块级子元素之前，仍留在容器内部。
    // 身份比较：`toEqual` 对 DOM 节点是结构比较（`isEqualNode`），落点换成同构的兄弟段落或
    // 克隆体会假通过（探针：克隆体 toEqual=PASS / toBe=FAIL），必须比身份。
    const anchor = segments[0].anchor;
    expect(anchor.kind).toBe('before');
    expect(anchor.kind === 'before' ? anchor.node : undefined).toBe(paragraph);
    expect(segments[1].textRun).toBeUndefined();
    expect(segments[1].element).toBe(paragraph);
    expect(segments[1].anchor).toEqual({ kind: 'auto' });
    expect(segments[2].textRun).toBe(true);
    expect(segments[2].element).toBe(div);
    // 段尾那段：后面再没有兄弟节点，追加到容器末尾。
    // （旧实现恒取「容器里第一个块级子元素之前」，它的译文会跑到正文段落上面去。）
    expect(segments[2].anchor).toEqual({ kind: 'before', node: null });
  });

  it('列表项里「标签文本 + 嵌套列表」两段都不丢', () => {
    const root = mount('<ul><li>Item label text<ul><li>Nested item text</li></ul></li></ul>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Item label text', 'Nested item text']);
  });

  it('相邻行内元素之间补分隔符，不在同一个非词里粘连', () => {
    const root = mount('<nav><a><span>Home</span></a><a><span>Pricing</span></a><a><span>Docs</span></a></nav>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Home Pricing Docs']);
  });

  it('<br> 是硬边界，各行分别成段', () => {
    const root = mount('<address>1 Main St<br>Springfield<br>IL 62704</address>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['1 Main St', 'Springfield', 'IL 62704']);
  });

  it('段落中段的直接文本落点在容器里、它后面那个块级子元素之前', () => {
    const root = mount('<div><p>Block one text</p>stray inline text<p>Block two text</p></div>');
    const div = document.querySelector('div') as HTMLElement;
    const second = document.querySelectorAll('p')[1];
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Block one text', 'stray inline text', 'Block two text']);
    expect(segments[1].textRun).toBe(true);
    // 落点是容器（不再借用后一个块级子元素当锚点），位置显式指向那个兄弟节点。
    expect(segments[1].element).toBe(div);
    // 身份比较：`toEqual` 在 DOM 节点上是结构比较（`isEqualNode`），同构的兄弟段落会假通过。
    const strayAnchor = segments[1].anchor;
    expect(strayAnchor.kind).toBe('before');
    expect(strayAnchor.kind === 'before' ? strayAnchor.node : undefined).toBe(second);
  });

  it('就地替换只留给「整块就是这一段文本」的元素', () => {
    const root = mount('<p>Hello <b>bold</b> world</p><p>Plain english text</p>');
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    // 带行内标记的段落不能被 textContent 盖掉，标记成 textRun 让渲染器改走双语注入。
    expect(segments[0].textRun).toBe(true);
    // 整元素段落一律走 auto 落点，由渲染器按布局规则决定插到哪。
    expect(segments[0].anchor).toEqual({ kind: 'auto' });
    expect(segments[1].textRun).toBeUndefined();
    expect(segments[1].anchor).toEqual({ kind: 'auto' });
  });

  it('跳过隐藏元素自身，也跳过整个隐藏子树', () => {
    const root = mount(
      '<div style="display:none"><p style="display:block">Hidden panel text</p></div>' +
        '<div aria-hidden="true"><p style="display:block">Aria hidden text</p></div>' +
        '<p hidden>Hidden attribute text</p>' +
        '<p style="visibility:hidden">Invisible text</p>' +
        '<p>Visible sentence here</p>',
    );
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Visible sentence here']);
  });

  it('display:none 的容器：自己的直接文本与整棵子树都不产出', () => {
    const root = mount('<div style="display:none">Hidden intro text<p>Hidden body text</p></div>');
    expect(collectSegments(root, { targetLang: 'zh-Hans' })).toEqual([]);
  });

  it('aria-hidden="true" 的容器同样一个字符都不产出', () => {
    const root = mount('<div aria-hidden="true">Hidden intro text<p>Hidden body text</p></div>');
    expect(collectSegments(root, { targetLang: 'zh-Hans' })).toEqual([]);
  });

  it('hidden 属性的容器同样一个字符都不产出', () => {
    const root = mount('<div hidden>Hidden intro text<p>Hidden body text</p></div>');
    expect(collectSegments(root, { targetLang: 'zh-Hans' })).toEqual([]);
  });

  /**
   * 屏幕阅读器专用（.sr-only）文本：它 `display` 是 block、`visibility` 是 visible，
   * 既有四条隐藏判据一条都不占，于是被当成"可见文本"送进接口并插出用户永远看不到的译文
   * （真机实测：MDN 与 arxiv 的「Skip to main content」都被翻译了）。
   * README 隐私一节写的是"只有在网页里**可见**的文本才会被送去翻译"——是实现不符，不是文档要改。
   */
  describe('视觉隐藏（sr-only 一族）不采集', () => {
    it('经典 sr-only：absolute + 1px 盒 + clip:rect(0,0,0,0)', () => {
      const root = mount(
        '<a class="skip" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0, 0, 0, 0)">Skip to main content</a>' +
          '<p>Ordinary visible sentence</p>',
      );
      expect(collectSegments(root, { targetLang: 'zh-Hans' }).map((s) => s.text)).toEqual(['Ordinary visible sentence']);
    });

    it('现代 sr-only：absolute + 1px 盒 + clip-path:inset(50%)', () => {
      const root = mount(
        '<span style="position:absolute;width:1px;height:1px;clip-path:inset(50%)">Screen reader only label</span>' +
          '<p>Ordinary visible sentence</p>',
      );
      expect(collectSegments(root, { targetLang: 'zh-Hans' }).map((s) => s.text)).toEqual(['Ordinary visible sentence']);
    });

    it('负文本缩进（老式图片替换）不采集', () => {
      const root = mount(
        '<p style="text-indent:-9999px">Legacy image replacement text</p>' + '<p>Ordinary visible sentence</p>',
      );
      expect(collectSegments(root, { targetLang: 'zh-Hans' }).map((s) => s.text)).toEqual(['Ordinary visible sentence']);
    });

    it('零字号不采集', () => {
      const root = mount('<p style="font-size:0">Zero font size hidden text</p>' + '<p>Ordinary visible sentence</p>');
      expect(collectSegments(root, { targetLang: 'zh-Hans' }).map((s) => s.text)).toEqual(['Ordinary visible sentence']);
    });

    // 以下两条是**反例**：判据必须窄到只认 sr-only 的签名，误杀正常内容比漏掉它更糟。
    it('1px 盒但不是绝对定位的元素仍按现状采集', () => {
      const root = mount('<p style="width:1px;height:1px;overflow:hidden">Tiny but laid out normally</p>');
      expect(collectSegments(root, { targetLang: 'zh-Hans' }).map((s) => s.text)).toEqual(['Tiny but laid out normally']);
    });

    it('装饰性 clip-path（盒不为零、非绝对定位）仍采集', () => {
      const root = mount('<p style="clip-path:inset(0 0 50% 0)">Half clipped decorative heading</p>');
      expect(collectSegments(root, { targetLang: 'zh-Hans' }).map((s) => s.text)).toEqual(['Half clipped decorative heading']);
    });
  });

  it('隐藏的行内子元素不并入父段', () => {
    const root = mount(
      '<p>Visible <span style="display:none">secret draft text</span> text here</p>' +
        '<p>Another <span aria-hidden="true">hidden fragment</span> sentence here</p>',
    );
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Visible text here', 'Another sentence here']);
  });

  /**
   * 用户**正在写、还没保存**的内容（邮件草稿、笔记、评论框）属于隐私：它确实在网页里可见，
   * 但它是用户的半成品，不是网页的内容。README 的隐私一节承诺过它不会被翻译。
   */
  it('contenteditable 容器里的草稿不产出段落', () => {
    const root = mount(
      '<div contenteditable="true">My private unfinished English draft</div>' +
        '<p>Published paragraph text</p>',
    );
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Published paragraph text']);
  });

  it('可编辑性会继承给后代：contenteditable 里的块级子元素同样不产出', () => {
    const root = mount(
      '<div contenteditable="true"><p>Draft inside a paragraph</p><p>Another draft line</p></div>' +
        '<p>Published paragraph text</p>',
    );
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Published paragraph text']);
  });

  it('行内的 contenteditable 草稿不并入父段', () => {
    const root = mount(
      '<p>Visible <span contenteditable="true">private draft</span> text here</p>',
    );
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Visible text here']);
  });

  it('contenteditable="false" 只是显式关掉可编辑：它的文本照常翻译', () => {
    // 所见即所得编辑器用 false 嵌只读片段，那不是"用户没写完的草稿"，不该被跳过。
    const root = mount(
      '<div contenteditable="false">Read only published text</div>' +
        '<div contenteditable="true"><span contenteditable="false">nested read only text</span></div>',
    );
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Read only published text']);
  });

  it('重扫时容器里新追加的内容会被采到，已处理的段落不重复产出', () => {
    const root = mount('<div id="feed"><p>First post text</p></div>');
    const feed = document.getElementById('feed') as HTMLElement;
    expect(collectSegments(root, { targetLang: 'zh-Hans' }).map((s) => s.text)).toEqual(['First post text']);

    const added = document.createElement('p');
    added.textContent = 'Second post text';
    feed.append(added);

    // 容器本身没被标记：整棵子树短路过一次，新内容就永远不翻了。
    expect(feed.hasAttribute('data-jy-translated')).toBe(false);
    expect(collectSegments(root, { targetLang: 'zh-Hans' }).map((s) => s.text)).toEqual(['Second post text']);
  });

  it('同一元素只解析一次样式：样式查询次数不超过元素总数', () => {
    const rows = Array.from(
      { length: 8 },
      (_, index) => `<div><h2>Heading number ${index}</h2><p>Body paragraph number ${index}.</p></div>`,
    ).join('');
    const root = mount(rows);

    let elementCount = 0;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    while (walker.nextNode() !== null) elementCount += 1;

    const view = document.defaultView as Window & typeof globalThis;
    const real = view.getComputedStyle.bind(view);
    let lookups = 0;
    const spy = vi.spyOn(view, 'getComputedStyle').mockImplementation((...args) => {
      lookups += 1;
      return real(...args);
    });

    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    spy.mockRestore();

    expect(segments).toHaveLength(16);
    // 采集前每个元素最多问一次；缓存失效会让这个数字掉到元素总数的两倍以上。
    expect(lookups).toBeLessThanOrEqual(elementCount);
    expect(lookups).toBeGreaterThan(0);
  });
});

describe('抽出文本的不变量', () => {
  /**
   * 混排结构的集合：破折号、货币、百分号、数学式、省略号、行内标记、标点边界、
   * 中日韩混排、实体、多余空白、符号紧贴字母。每一段都必须逐字等于参照实现的结果。
   */
  const MIXED_BLOCKS = [
    'The plan — announced today — failed.',
    'It costs 5 $ per unit today.',
    'Sales rose 50 % in May.',
    'Compute a + b first.',
    'Well ... that happened.',
    'Hello <b>bold</b>, and <i>italic</i>.',
    '東京<b>タワー</b>へ行く',
    'Home <a href="/pricing"><span>Pricing</span></a> page',
    'Click <button type="button">submit</button> to continue',
    'Mixed <em>mark</em>up &amp; entities  spaced   out',
    'Prefix<span>suffix</span>5 $<b>+</b>tax',
  ];

  it('每一段的 text 都等于把该段节点的内容按同一套规则独立重算的结果', () => {
    const root = mount(
      `<section class="page">${MIXED_BLOCKS.map((html) => `<p>${html}</p>`).join('\n')}</section>`,
    );
    const blocks = Array.from(document.querySelectorAll('section.page > p'));
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });

    // 每个文本块恰好一段、不多不少、顺序与文档一致，且整元素段落走 auto 落点。
    expect(segments).toHaveLength(blocks.length);
    segments.forEach((segment, index) => {
      expect(segment.element).toBe(blocks[index]);
      expect(segment.anchor.kind).toBe('auto');
      expect(segment.text.replace(/\{\{\d+\}\}/g, '')).toBe(refTextOf(blocks[index]));
    });
  });

  it('每一段松散文本的 text 与落点都等于独立重算的结果', () => {
    const root = mount(
      '<div id="box">' +
        '<p>Block one text</p>' +
        'stray text here<span> tail text</span>' +
        '<p>Block two text</p>' +
        'last words here' +
        '</div>',
    );
    const box = document.getElementById('box') as HTMLElement;
    const segments = collectSegments(root, { targetLang: 'zh-Hans' });
    const loose = segments.filter((segment) => segment.anchor.kind === 'before');
    const expected = refLooseRuns(box);

    expect(loose.map((segment) => segment.text)).toEqual(expected.map((run) => run.text));
    // 落点必须正好是「这一段文本之后的下一个兄弟节点」，null = 容器末尾。
    // 身份比较：`toEqual` 在 DOM 节点上是结构比较（`isEqualNode`），换一个同构的兄弟节点会
    // 假通过（探针：克隆体 toEqual=PASS / toBe=FAIL），所以逐项用 === 比，长度单独钉。
    expect(loose).toHaveLength(expected.length);
    loose.forEach((segment, index) => {
      expect(segment.anchor.kind).toBe('before');
      expect(segment.anchor.kind === 'before' ? segment.anchor.node : undefined).toBe(expected[index].before);
    });
  });
});

/**
 * 形状闸：整段就是一个结构记号时不采集（判据本体在 `core/lang.ts` 的 `isStructureToken`）。
 * 这一组是**采集端**的用例——单测判据本身证明不了"段落确实没进批次"，
 * 而 2026-09-23 那轮实测的噪声正是整段记号（w3schools 12 条标签名做成链接、MDN 侧栏一整列属性名）。
 */
describe('整段是结构记号时不采集', () => {
  const collect = (html: string) => collectSegments(mount(html), { targetLang: 'zh-Hans' }).map((s) => s.text);

  it('标签名、属性名、URL、邮箱各自成段时整段不采', () => {
    const got = collect(
      '<p>&lt;caption&gt;</p><p>overscroll-behavior</p><p>https://doi.org/10.48550/arXiv.2303.08774</p>' +
        '<p>someone@example.com</p>',
    );
    expect(got).toEqual([]);
  });

  it('w3schools 那种「链接文字就是标签名」的表格行也不采', () => {
    const got = collect(
      '<table><tbody><tr><td><a href="#">&lt;table&gt;</a></td>' +
        '<td><a href="#">&lt;tr&gt;</a></td><td><a href="#">&lt;td&gt;</a></td></tr></tbody></table>',
    );
    expect(got).toEqual([]);
  });

  it('同样的形状出现在句子里时必须照采（闸门只认整段）', () => {
    expect(
      collect(
        '<p>The &lt;caption&gt; element labels the columns.</p>' +
          '<p>Set overscroll-behavior to contain.</p>' +
          '<p>详细见 https://example.com 的说明</p>',
      ),
    ).toEqual([
      'The <caption> element labels the columns.',
      'Set overscroll-behavior to contain.',
      '详细见 https://example.com 的说明',
    ]);
  });

  it('带空白的短语与含大写的标题不受影响', () => {
    expect(collect('<p>Grid area naming</p><p>State-of-the-Art</p><p>NASA ADS</p>')).toEqual([
      'Grid area naming',
      'State-of-the-Art',
      'NASA ADS',
    ]);
  });

  it('已知的代价：单独成段的 CSS 属性名标题会被跳过（换整段记号不送接口）', () => {
    // 正文那段用英文：中文目标语言下的中文段落会被 `shouldSkip`（"看起来已是目标语言"）挡掉，
    // 那样这条用例就在测另一件事，证明不了"被挡的只有标题"。
    expect(collect('<h2>grid-area</h2><p>Names a grid area inside the template.</p>')).toEqual([
      'Names a grid area inside the template.',
    ]);
  });
});

/**
 * T4：`ExtractorOptions.scope` —— **只换根，不改任何判据**。
 *
 * 这组的判据形态是"逐条相同或为子集"：缩窄根之后，采到的**每一条**必须与全量里那一条
 * 逐字相同（判据一个都没变），而且不许冒出全量之外的任何东西（换了根不该多采出一段）。
 * 它守的正是验收 8 要的那句话：同一个页面，全量与缩窄 root 的输出逐条相同或为子集。
 */
/**
 * T4：`ExtractorOptions.scope` —— **只换根，不改任何判据**。
 *
 * 这组的判据形态是"逐条相同或为子集"：缩窄根之后，采到的**每一条**必须与全量里那一条
 * 逐字相同（判据一个都没变），而且不许冒出全量之外的任何东西（换了根不该多采出一段）。
 * 它守的正是验收 8 要的那句话：同一个页面，全量与缩窄 root 的输出逐条相同或为子集。
 *
 * ⚠ **每个用例里每次采集都要重新 mount 一次**：`collectSegments` 会给成段元素打
 * `data-jy-translated`（采集端的既有副作用），同一棵树上采第二次得到的是 0 段
 * ——想比较"全量"与"缩窄"，两边必须各自在一棵干净的树上采。
 */
describe('collectSegments 的 scope（T4：只换根，不改判据）', () => {
  const OPTIONS = { targetLang: 'zh-Hans', pageHasKana: false, inlineTokenEnabled: true };

  /** 重新挂一次页面再采：见上面的副作用说明（同一棵树上第二次采是 0 段）。 */
  function texts(page: string, options: Parameters<typeof collectSegments>[1] = OPTIONS, root?: ParentNode): string[] {
    mount(page);
    return collectSegments(root ?? document.body, options).map((segment) => segment.text);
  }

  /**
   * 挂页面 → 取 scope 节点 → 采：**顺序要紧**。
   *
   * 写成 `texts(page, { scope: el('#post') })` 时，`el()` 在 `mount()` 之前就求值了
   * （实参先于函数体），拿到的是**上一棵树**上的那个节点——`isConnected` 为 false，
   * `narrowRoot` 于是退回整页，用例就变成了在测"脱离文档 ⇒ 退回"那条边界（实测：
   * 把顺序写反，这条收到的是全量 5 段而不是 2 段）。
   */
  function scopedTexts(page: string, scopeSelector: string): string[] {
    mount(page);
    return collectSegments(document.body, { ...OPTIONS, scope: el(scopeSelector) }).map((segment) => segment.text);
  }

  function el(selector: string): HTMLElement {
    const found = document.querySelector(selector);
    if (!(found instanceof HTMLElement)) throw new Error(`夹具里没有 ${selector}`);
    return found;
  }

  /** 导航里两个链接是一段（nav 的行内子元素不分段），正文两条，页脚一条。 */
  const PAGE = [
    '<nav><a href="/a">Home page</a><a href="/b">Docs index</a></nav>',
    '<div id="post"><p>First paragraph of the article.</p><p>Second paragraph of the article.</p></div>',
    '<footer><p>Footer note goes here</p></footer>',
  ].join('');

  const ALL_TEXTS = [
    '{{1}}Home page{{2}} {{3}}Docs index{{4}}',
    'First paragraph of the article.',
    'Second paragraph of the article.',
    'Footer note goes here',
  ];

  it('传 undefined 与不传：输出逐字相同（T4 之前的行为一点没动）', () => {
    expect(texts(PAGE, { ...OPTIONS, scope: undefined })).toEqual(texts(PAGE));
  });

  it('缩窄到正文容器：输出是全量的子集，每条逐字相同', () => {
    const all = texts(PAGE);
    const scoped = scopedTexts(PAGE, '#post');

    expect(all).toEqual(ALL_TEXTS);
    expect(scoped).toEqual(['First paragraph of the article.', 'Second paragraph of the article.']);
    // 子集这条是"换了根不该多采"：缩窄后的每一条都必须在全量里找得到、且字面相同。
    for (const text of scoped) expect(all).toContain(text);
  });

  it('判据一个都没变：容器里的 code / 噪声段 / 隐藏段，缩窄后照样被跳过', () => {
    const page = [
      '<div id="post">',
      '  <p>Hello world</p>',
      '  <pre><code>const a = 1;</code></pre>',
      '  <p>x</p>',
      '  <p style="display:none">Hidden text here</p>',
      '</div>',
      '<p>Outside paragraph</p>',
    ].join('');

    const all = texts(page);
    const scoped = scopedTexts(page, '#post');

    // 全量 = 容器里那条合格段落 + 容器外那条；缩窄后只剩前者——
    // 跳过标签（pre/code）、噪声闸（"x"）、隐藏判定一个都没因为换根而松动。
    expect(all).toEqual(['Hello world', 'Outside paragraph']);
    expect(scoped).toEqual(['Hello world']);
  });

  it('scope 不在 root 里 ⇒ 退回 root（多翻一点是可接受的失败方向）', () => {
    mount(PAGE);
    const post = el('#post');

    // root 是 #post、scope 是 body（body 不在 #post 里）：按 root 退回，而不是采出 0 段。
    expect(collectSegments(post, { ...OPTIONS, scope: document.body }).map((segment) => segment.text)).toEqual([
      'First paragraph of the article.',
      'Second paragraph of the article.',
    ]);
  });

  it('scope 已脱离文档 ⇒ 退回 root（不在游离子树里建无处可挂的段落）', () => {
    const detached = document.createElement('div');
    detached.innerHTML = '<p>Ghost paragraph</p>';

    const segments = texts(PAGE, { ...OPTIONS, scope: detached });

    expect(segments).toEqual(ALL_TEXTS);
    expect(segments).not.toContain('Ghost paragraph');
  });

  it('scope 是叶子元素 ⇒ 0 段（语义是"扫 root 的孩子"，不是"连自身一起采"）', () => {
    mount('<p id="leaf">Only text inside</p><p>Sibling paragraph</p>');
    const leaf = el('#leaf');

    expect(collectSegments(document.body, { ...OPTIONS, scope: leaf }).map((segment) => segment.text)).toEqual([]);
    // 要"连自身一起采"走的是 collectSegmentsWithin——同一条判据，另一种根语义。
    expect(collectSegmentsWithin(leaf, OPTIONS).map((segment) => segment.text)).toEqual(['Only text inside']);
  });

  it('collectSegmentsWithin 的同一份判据：scope 不在这棵子树里就沿用 element', () => {
    mount(PAGE);

    const within = collectSegmentsWithin(el('#post'), { ...OPTIONS, scope: el('footer') }).map(
      (segment) => segment.text,
    );

    expect(within).toEqual(['First paragraph of the article.', 'Second paragraph of the article.']);
  });
});
