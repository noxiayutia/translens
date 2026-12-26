/**
 * @vitest-environment jsdom
 *
 * P2 任务二：数学公式识别与保护。
 *
 * 覆盖：公式判据 / 安全克隆 / 采集端块级整块跳过与行内占位式保护 / 80 字符预算豁免 /
 * Shadow DOM Named `<slot>` 投影还原 / 仅译文与双语两种模式 / 还原逐字节 / 诊断结论。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { normalizeText } from '../../src/core/lang';
import { diagnoseElement, formatClipboard } from '../../src/content/diagnose';
import {
  carriesVisibleText,
  collectSegments,
  createStyleLookup,
  findLeafTextAncestor,
} from '../../src/content/extractor';
import {
  MAX_TOKEN_TEXT,
  extractToken,
  isTokenElement,
  renderTokenized,
  tokenPlaceholder,
  tokenSignature,
} from '../../src/content/inline-token';
import {
  cloneMathElement,
  isBlockMathElement,
  isInlineMathElement,
  isMathElement,
  locateMathElement,
} from '../../src/content/math';
import { DomRenderer } from '../../src/content/renderer';
import { buildMessages } from '../../src/engines/openai-compat';
import type { ExtractedSegment } from '../../src/content/extractor';

const styleOf = () => createStyleLookup();

function collect(html: string): ExtractedSegment[] {
  document.body.innerHTML = html;
  return collectSegments(document.body, { targetLang: 'zh-Hans' });
}

const texts = (html: string): string[] => collect(html).map((segment) => normalizeText(segment.text));

function firstSegment(html: string): ExtractedSegment {
  const segments = collect(html);
  const segment = segments[0];
  if (segment === undefined) throw new Error('没有采到段落');
  return segment;
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('公式识别判据（math.ts）', () => {
  it('isMathElement 覆盖 GitHub / MathML / MathJax / KaTeX 全部常见形态', () => {
    document.body.innerHTML =
      '<math-renderer id="a"></math-renderer>' +
      '<math id="b"></math>' +
      '<mjx-container id="c"></mjx-container>' +
      '<div class="MathJax" id="d"></div>' +
      '<div class="MathJax_Display" id="e"></div>' +
      '<div class="MathJax_SVG" id="f"></div>' +
      '<div class="MathJax_SVG_Display" id="g"></div>' +
      '<span class="katex" id="h"></span>' +
      '<div class="katex-display" id="i"></div>' +
      '<span id="plain">plain</span>';
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']) {
      expect([id, isMathElement(document.getElementById(id) as Element)]).toEqual([id, true]);
    }
    expect(isMathElement(document.getElementById('plain') as Element)).toBe(false);
  });

  it('isBlockMathElement：class / display 属性 / js-display-math / 计算样式块级', () => {
    document.body.innerHTML =
      '<div class="katex-display" id="katex-display"><span class="katex"></span></div>' +
      '<div class="MathJax_Display" id="mj-display"></div>' +
      '<div class="MathJax_SVG_Display" id="mj-svg-display"></div>' +
      '<mjx-container display="true" id="mjx-true"></mjx-container>' +
      '<mjx-container display id="mjx-bare"></mjx-container>' +
      '<mjx-container display="false" id="mjx-false"></mjx-container>' +
      '<mjx-container id="mjx-inline"></mjx-container>' +
      '<math display="block" id="math-block"></math>' +
      '<math id="math-inline"></math>' +
      '<math-renderer display="block" id="renderer-block"></math-renderer>' +
      '<math-renderer class="js-display-math" id="renderer-class"></math-renderer>' +
      '<math-renderer id="renderer-inline"></math-renderer>' +
      '<span class="katex" style="display:block" id="katex-styled-block"></span>';
    const block = (id: string): boolean => isBlockMathElement(document.getElementById(id) as Element, styleOf());
    for (const id of ['katex-display', 'mj-display', 'mj-svg-display', 'mjx-true', 'mjx-bare', 'math-block', 'renderer-block', 'renderer-class', 'katex-styled-block']) {
      expect([id, block(id)]).toEqual([id, true]);
    }
    for (const id of ['mjx-false', 'mjx-inline', 'math-inline', 'renderer-inline']) {
      expect([id, block(id)]).toEqual([id, false]);
    }
  });

  it('isInlineMathElement：行内公式为真，块级 / 可编辑 / 插件宿主内为假', () => {
    document.body.innerHTML =
      '<p><span class="katex" id="inline">x^2</span></p>' +
      '<div class="katex-display" id="block"><span class="katex">x^2</span></div>' +
      '<p contenteditable="true"><span class="katex" id="editable">x</span></p>' +
      '<div data-jy-root=""><span class="katex" id="own">x</span></div>';
    expect(isInlineMathElement(document.getElementById('inline') as Element, styleOf())).toBe(true);
    expect(isInlineMathElement(document.getElementById('block') as Element, styleOf())).toBe(false);
    expect(isInlineMathElement(document.getElementById('editable') as Element, styleOf())).toBe(false);
    expect(isInlineMathElement(document.getElementById('own') as Element, styleOf())).toBe(false);
  });

  it('locateMathElement 返回最外层命中的公式（点进 .katex-display 内部返回 .katex-display）', () => {
    document.body.innerHTML =
      '<div id="outer" class="katex-display"><span class="katex"><span class="katex-mathml">' +
      '<math><mi id="inner">x</mi></math></span></span></div>';
    const inner = document.getElementById('inner') as Element;
    expect(locateMathElement(inner)).toBe(document.getElementById('outer'));
    expect(locateMathElement(document.body)).toBeUndefined();
  });

  it('cloneMathElement：保留排版子树与内部 SVG id，剥离脚本/事件/javascript 链接/data-jy-* 与根 id', () => {
    document.body.innerHTML =
      '<span class="katex" id="root" data-jy-secret="1" onclick="evil()">' +
      '<script>evil()</script><iframe></iframe><object></object><embed>' +
      '<span class="katex-html">' +
      '<svg><defs><path id="local-path" d="M0 0"></path></defs>' +
      '<use id="bad-use" href="javascript:alert(1)" xlink:href="javascript:alert(1)"></use>' +
      '<use id="good-use" href="#local-path"></use></svg>' +
      '<a id="link" href="javascript:alert(1)" onclick="x()">evil</a>' +
      '</span></span>';
    const source = document.querySelector('.katex') as Element;
    const clone = cloneMathElement(source);

    expect(clone).not.toBe(source);
    expect(clone.id).toBe('');
    expect(clone.hasAttribute('data-jy-root')).toBe(true);
    expect(clone.hasAttribute('data-jy-secret')).toBe(false);
    expect(clone.querySelector('.katex-html')).not.toBeNull();
    expect(clone.querySelector('script, iframe, object, embed')).toBeNull();
    expect(clone.querySelector('[onclick]')).toBeNull();
    expect(clone.querySelector('a')?.hasAttribute('href')).toBe(false);
    expect(clone.querySelector('#bad-use')?.hasAttribute('href')).toBe(false);
    expect(clone.querySelector('#bad-use')?.hasAttribute('xlink:href')).toBe(false);
    expect(clone.querySelector('#local-path')?.id).toBe('local-path');
    expect(clone.querySelector('#good-use')?.getAttribute('href')).toBe('#local-path');
    // 源节点一个字节都不动。
    expect(source.id).toBe('root');
    expect(source.querySelector('script')).not.toBeNull();
  });
});

describe('采集端：块级公式整块跳过', () => {
  const cases: Array<[string, string]> = [
    ['KaTeX .katex-display', '<div class="katex-display"><span class="katex">x^2</span></div>'],
    ['MathJax mjx-container[display=true]', '<mjx-container display="true">x^2</mjx-container>'],
    ['MathML <math display="block">', '<math display="block"><mi>x</mi><mo>+</mo><mi>y</mi></math>'],
    ['GitHub math-renderer display=block', '<math-renderer display="block">x^2 + y^2 = z^2</math-renderer>'],
    ['GitHub math-renderer.js-display-math', '<math-renderer class="js-display-math">x^2</math-renderer>'],
  ];

  for (const [label, formula] of cases) {
    it(`${label}：不产出段落，也不把内部文字读出来`, () => {
      expect(texts(`<p>Before paragraph</p>${formula}<p>After paragraph</p>`)).toEqual([
        'Before paragraph',
        'After paragraph',
      ]);
    });
  }

  it('仅含公式节点的段落（.katex / math-renderer / 公式+标点）整块跳过', () => {
    expect(texts('<p><span class="katex"><span class="katex-html">x^2</span></span></p>')).toEqual([]);
    expect(texts('<p><math-renderer>x^2 + y^2 = z^2</math-renderer></p>')).toEqual([]);
    expect(texts('<p><span class="katex">x^2</span>.</p>')).toEqual([]);
    expect(texts('<p><math display="inline"><mi>x</mi></math></p>')).toEqual([]);
  });
});

describe('采集端：行内公式按 {{N}} 占位', () => {
  const cases: Array<[string, string, string]> = [
    [
      'GitHub math-renderer',
      '<p>Formula <math-renderer>x^2</math-renderer> here.</p>',
      'MATH-RENDERER',
    ],
    ['MathML <math>', '<p>Formula <math><mi>x</mi></math> here.</p>', 'MATH'],
    [
      'MathJax mjx-container',
      '<p>Formula <mjx-container><mi>x</mi></mjx-container> here.</p>',
      'MJX-CONTAINER',
    ],
    ['MathJax .MathJax', '<p>Formula <span class="MathJax">x^2</span> here.</p>', 'SPAN'],
    ['KaTeX .katex', '<p>Formula <span class="katex"><span class="katex-html">x^2</span></span> here.</p>', 'SPAN'],
  ];

  for (const [label, html, expectedTag] of cases) {
    it(`${label}：生成占位符并携带 kind=math 的完整 DOM 模板`, () => {
      const segment = firstSegment(html);
      expect(normalizeText(segment.text)).toBe(`Formula ${tokenPlaceholder(1)} here.`);
      expect(segment.tokens).toHaveLength(1);
      const token = segment.tokens?.[0];
      expect(token).toMatchObject({ index: 1, kind: 'math', tag: expectedTag });
      expect(token?.mathNode).toBeDefined();
      expect(token?.mathNode?.hasAttribute('data-jy-root')).toBe(true);
    });
  }

  it('嵌套在外层公式里的公式不再作为嵌套 token；<code> 在公式内同样不算 token', () => {
    document.body.innerHTML =
      '<p>Formula <span class="katex" id="outer"><math id="inner"><mi>x</mi></math>' +
      '<code id="code-in-math">x</code></span> here.</p>';
    expect(isTokenElement(document.getElementById('outer') as Element, styleOf())).toBe(true);
    expect(isTokenElement(document.getElementById('inner') as Element, styleOf())).toBe(false);
    expect(isTokenElement(document.getElementById('code-in-math') as Element, styleOf())).toBe(false);
    const segment = firstSegment(
      '<p>Formula <span class="katex"><math><mi>x</mi></math></span> here.</p>',
    );
    expect(segment.tokens).toHaveLength(1);
    expect(segment.tokens?.[0]?.tag).toBe('SPAN');
  });

  it('行内公式文本超过 80 字符仍正常占位（预算豁免）；同段内超长 <code> 仍触发降级', () => {
    const longFormula = 'x'.repeat(MAX_TOKEN_TEXT + 50);
    const mathSegment = firstSegment(`<p>Here <span class="katex">${longFormula}</span> end.</p>`);
    expect(mathSegment.tokens).toHaveLength(1);
    expect(mathSegment.tokens?.[0]?.kind).toBe('math');
    expect(normalizeText(mathSegment.text)).toBe(`Here ${tokenPlaceholder(1)} end.`);

    const mathmlSegment = firstSegment(`<p>Here <math><mi>${longFormula}</mi></math> end.</p>`);
    expect(mathmlSegment.tokens?.[0]?.kind).toBe('math');
    expect(normalizeText(mathmlSegment.text)).toBe(`Here ${tokenPlaceholder(1)} end.`);

    const codeSegment = firstSegment(`<p>Call <code>${longFormula}</code> now.</p>`);
    expect(codeSegment.tokens).toBeUndefined();
    expect(normalizeText(codeSegment.text)).toBe('Call now.');
  });

  it('纯 SVG 公式（无文本）也能提取为 token；空公式不算 token', () => {
    document.body.innerHTML =
      '<p>See <span class="katex" id="svg-formula"><svg viewBox="0 0 10 10"><path d="M0 0"></path></svg></span> now.</p>';
    const formula = document.getElementById('svg-formula') as Element;
    const token = extractToken(formula, styleOf(), 1);
    expect(token?.kind).toBe('math');
    expect(token?.text.length).toBeGreaterThan(0);
    expect(token?.mathNode?.querySelector('svg')).not.toBeNull();
    // 只含 SVG 子节点、没有文本：仅译文模式下仍要判为承载文字（否则原文会留下重复公式）。
    expect(carriesVisibleText(formula, styleOf(), true)).toBe(true);

    document.body.innerHTML = '<span class="katex" id="empty"></span>';
    expect(extractToken(document.getElementById('empty') as Element, styleOf(), 1)).toBeNull();
    expect(carriesVisibleText(document.getElementById('empty') as Element, styleOf(), true)).toBe(false);
  });

  it('tokenSignature：历史 code 键逐字不变；math 携带结构指纹', () => {
    const codeSegment = firstSegment('<p>Call <code>useEffect</code> once per render.</p>');
    expect(tokenSignature(codeSegment.tokens)).toBe('1\u0002CODE\u0002useEffect');

    const a = firstSegment('<p>Formula <span class="katex"><span class="katex-html">x^2</span></span> here.</p>');
    const b = firstSegment(
      '<p>Formula <span class="katex"><span class="katex-html"><span>x</span><span>^2</span></span></span> here.</p>',
    );
    expect(normalizeText(a.text)).toBe(normalizeText(b.text));
    const sigA = tokenSignature(a.tokens);
    const sigB = tokenSignature(b.tokens);
    expect(sigA).toContain('\u0002MATH\u0002');
    expect(sigA).not.toBe(sigB);

    // 有 TeX annotation 时结构指纹优先取它的文本。
    const withTex = firstSegment(
      '<p>Formula <math><semantics><mi>x</mi><annotation encoding="application/x-tex">x^{2}</annotation></semantics></math> here.</p>',
    );
    expect(tokenSignature(withTex.tokens)).toContain('x^{2}');
  });
});

describe('渲染端：Shadow DOM Named <slot> 投影与还原', () => {
  it('未传 host 的纯函数调用：直接把新鲜克隆的公式节点写进 body（不退化成纯文本）', () => {
    document.body.innerHTML =
      '<p>Formula <span class="katex"><span class="katex-html">x^2</span></span> here.</p>';
    const source = document.querySelector('.katex') as Element;
    const token = extractToken(source, styleOf(), 1);
    if (token === null) throw new Error('没提取到公式 token');
    const body = document.createElement('span');
    expect(renderTokenized(body, document, `公式 ${tokenPlaceholder(1)} 在这里。`, [token])).toBe(1);
    expect(body.querySelector('.katex-html')?.textContent).toBe('x^2');
    expect(body.querySelector('slot')).toBeNull();
    expect(body.textContent).toContain('公式');
    // 每次调用都是一份新鲜克隆（模板不丢）。
    const first = body.querySelector('.katex');
    body.textContent = '';
    expect(renderTokenized(body, document, `公式 ${tokenPlaceholder(1)}。`, [token])).toBe(1);
    expect(body.querySelector('.katex')).not.toBe(first);
  });

  it('仅译文模式：.jy-body 里是 <slot name="jy-math-1">，Light DOM 里 [slot="jy-math-1"] 保留完整公式子树', () => {
    const segment = firstSegment(
      '<p id="p">Formula <span class="katex"><span class="katex-mathml"><math><mi>x</mi></math></span>' +
        '<span class="katex-html"><span class="mord">x</span></span></span> here.</p>',
    );
    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(segment, 'done', `公式 ${tokenPlaceholder(1)} 在这里。`);

    const host = document.querySelector('jy-translation');
    if (host === null) throw new Error('没有译文宿主');
    const body = host.shadowRoot?.querySelector('.jy-body');
    const slot = body?.querySelector('slot[name="jy-math-1"]');
    expect(slot).not.toBeNull();
    expect(slot?.className).toBe('jy-math-slot');

    const wrapper = host.querySelector('[slot="jy-math-1"]');
    expect(wrapper).not.toBeNull();
    expect(wrapper?.hasAttribute('data-jy-math-slot')).toBe(true);
    expect(wrapper?.hasAttribute('data-jy-root')).toBe(true);
    expect(wrapper?.querySelector('.katex-html')?.textContent).toBe('x');
    expect(wrapper?.querySelector('math')?.textContent).toBe('x');

    // 原文公式被搬进隐藏容器（页面只剩译文里的一份公式）。
    const p = document.getElementById('p') as HTMLElement;
    expect(p.querySelector('[data-jy-originals] .katex')).not.toBeNull();
  });

  it('仅译文模式：重绘不叠加 slot 包装；错误态清掉 Light DOM 里的旧公式包装', () => {
    const segment = firstSegment(
      '<p>Formula <span class="katex"><span class="katex-html">x^2</span></span> here.</p>',
    );
    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(segment, 'pending');
    expect(document.querySelectorAll('[data-jy-math-slot]')).toHaveLength(0);

    renderer.update(segment.id, `公式 ${tokenPlaceholder(1)} 一。`);
    expect(document.querySelectorAll('[data-jy-math-slot]')).toHaveLength(1);

    renderer.update(segment.id, `公式 ${tokenPlaceholder(1)} 二。`);
    expect(document.querySelectorAll('[data-jy-math-slot]')).toHaveLength(1);

    renderer.fail(segment.id, '翻译失败');
    expect(document.querySelectorAll('[data-jy-math-slot]')).toHaveLength(0);
  });

  it('仅译文模式：restore() 后 outerHTML 与翻译前逐字节相同（原文公式完整搬回）', () => {
    const html =
      '<p id="p">Formula <span class="katex"><span class="katex-mathml"><math><mi>x</mi></math></span>' +
      '<span class="katex-html"><span class="mord">x</span></span></span> here.</p>';
    const segment = firstSegment(html);
    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(segment, 'done', `公式 ${tokenPlaceholder(1)} 在这里。`);
    expect(document.querySelector('jy-translation')).not.toBeNull();

    renderer.restore();
    expect(document.body.innerHTML).toBe(html);
    expect(document.querySelector('[data-jy-math-slot]')).toBeNull();
  });

  it('松散文本段里的纯 SVG 行内公式同样被搬进隐藏容器（不出现两份公式）', () => {
    const html =
      '<div id="box">Formula <span class="katex"><svg viewBox="0 0 10 10"><path d="M0 0"></path></svg></span> end' +
      '<p id="p">Body text</p></div>';
    const segments = collect(html);
    expect(segments).toHaveLength(2);
    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(segments[0] as ExtractedSegment, 'done', `公式 ${tokenPlaceholder(1)} 结束`);
    const box = document.getElementById('box') as HTMLElement;
    expect(box.querySelector('[data-jy-originals] .katex')).not.toBeNull();
    expect(box.querySelector('jy-translation')?.nextElementSibling).toBe(document.getElementById('p'));
    expect(box.querySelector('[slot="jy-math-1"] .katex')).not.toBeNull();

    renderer.restore();
    expect(document.body.innerHTML).toBe(html);
  });

  it('双语对照：原文公式与译文宿主里的公式各自完整、互不干扰', () => {
    const html =
      '<p id="p">Formula <span class="katex"><span class="katex-html">x^2</span></span> here.</p>';
    const segment = firstSegment(html);
    const renderer = new DomRenderer(document, 'bilingual');
    renderer.mount(segment, 'done', `公式 ${tokenPlaceholder(1)} 在这里。`);

    const p = document.getElementById('p') as HTMLElement;
    expect(p.querySelector('.katex .katex-html')?.textContent).toBe('x^2');
    expect(p.querySelector('[data-jy-originals]')).toBeNull();
    const host = document.querySelector('jy-translation');
    if (host === null) throw new Error('没有译文宿主');
    expect(host.querySelector('[slot="jy-math-1"] .katex-html')?.textContent).toBe('x^2');
    expect(host.shadowRoot?.querySelector('slot[name="jy-math-1"]')).not.toBeNull();

    renderer.restore();
    expect(document.body.innerHTML).toBe(html);
  });

  it('占位符对不上时 F1 整段零改动：不创建宿主，原文公式照旧可见', () => {
    const html = '<p>Formula <span class="katex"><span class="katex-html">x^2</span></span> here.</p>';
    const segment = firstSegment(html);
    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(segment, 'done', '公式在这里（吞掉了占位符）。');
    expect(document.querySelector('jy-translation')).toBeNull();
    expect(document.querySelector('[data-jy-math-slot]')).toBeNull();
    expect(renderer.tokenFallback).toBe(1);
  });
});

describe('悬停：findLeafTextAncestor 的公式边界', () => {
  it('块级公式内部返回 null；行内公式内部跳过公式继续向上找段落', () => {
    document.body.innerHTML =
      '<div class="katex-display"><span class="katex"><span id="block-inner">x^2</span></span></div>' +
      '<p id="p">Formula <span class="katex"><span class="katex-html" id="inline-inner">x^2</span></span> here.</p>';
    expect(findLeafTextAncestor(document.getElementById('block-inner'))).toBeNull();
    expect(findLeafTextAncestor(document.getElementById('inline-inner'))).toBe(document.getElementById('p'));
  });
});

describe('Prompt：占位符规则包含数学公式说明', () => {
  it('带 {{N}} 的请求在 system 里说明 token 代表行内代码或数学公式', () => {
    const [system] = buildMessages(['See {{1}} here'], 'zh-Hans');
    expect(system?.content).toContain('inline code identifier or math formula');
  });
});

describe('诊断模式：数学公式原因文案', () => {
  function diagnose(target: Element, skipPageChrome = true): ReturnType<typeof diagnoseElement> {
    return diagnoseElement(target, {
      scanOptions: () => ({ targetLang: 'zh-Hans', pageHasKana: false, skipPageChrome }),
      stats: () => null,
      mainContent: () => ({ enabled: false, reason: 'body · text 0' }),
    });
  }

  it('块级公式内部返回 math-formula 且文案含「数学公式跳过」', () => {
    document.body.innerHTML =
      '<div class="katex-display" id="outer"><span class="katex"><span class="katex-mathml">' +
      '<math><mi id="inner">x</mi></math></span></span></div>';
    const diagnosis = diagnose(document.getElementById('inner') as Element);
    expect(diagnosis.finding.reason).toBe('math-formula');
    expect(diagnosis.finding.text).toContain('数学公式跳过');
    expect(diagnosis.finding.detail).toBe('块级公式整块跳过');
    expect(diagnosis.finding.reportedElement).toBe(document.getElementById('outer'));
    expect(formatClipboard(diagnosis)).toContain('未采集：数学公式跳过');
  });

  it('行内公式内部返回 math-formula 且 detail 说明按占位符保护', () => {
    document.body.innerHTML =
      '<p>Formula <span class="katex" id="inline"><span class="katex-html" id="inner">x^2</span></span> here.</p>';
    const diagnosis = diagnose(document.getElementById('inner') as Element);
    expect(diagnosis.finding.reason).toBe('math-formula');
    expect(diagnosis.finding.text).toContain('数学公式跳过');
    expect(diagnosis.finding.detail).toBe('行内公式按占位符保护');
    expect(diagnosis.finding.reportedElement).toBe(document.getElementById('inline'));
  });
});

describe('回归边界：包裹行内公式与混合容器块级公式', () => {
  it('被行内标签包裹的公式在仅译文模式下随原文一并隐藏，不出现重复公式且可逐字节还原', () => {
    document.body.innerHTML =
      '<p id="p">Let <em><span class="katex"><span class="katex-html">x</span></span></em> be positive.</p>';
    const p = document.getElementById('p') as HTMLElement;
    const before = p.outerHTML;
    const [segment] = collectSegments(document.body, { targetLang: 'zh-Hans' });
    expect(segment?.text).toBe('Let {{1}} be positive.');

    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(segment!, 'done', '令 {{1}} 为正数。');

    // 原始 <em><span class="katex"> 必须进入隐藏容器，不留在可见流里与 slot 公式重复。
    const hidden = p.querySelector('[data-jy-originals]');
    expect(hidden?.querySelector('em .katex')).not.toBeNull();
    const visibleDirectEm = Array.from(p.children).filter((child) => child.tagName === 'EM');
    expect(visibleDirectEm).toHaveLength(0);

    renderer.restore();
    expect(p.outerHTML).toBe(before);
  });

  it('混合容器内嵌块级公式时，前后松散文本拆成两段并分别落在公式前后', () => {
    document.body.innerHTML =
      '<div id="box">Before block math<div class="katex-display"><span class="katex">E=mc^2</span></div>After block math</div>';
    const box = document.getElementById('box') as HTMLElement;
    const blockMath = box.querySelector('.katex-display') as HTMLElement;
    const segments = collectSegments(document.body, { targetLang: 'zh-Hans' });
    expect(segments.map((s) => s.text)).toEqual(['Before block math', 'After block math']);
    expect(segments[0]?.anchor).toEqual({ kind: 'before', node: blockMath });
    expect(segments[1]?.anchor).toEqual({ kind: 'before', node: null });

    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(segments[0]!, 'done', '公式前文本');
    renderer.mount(segments[1]!, 'done', '公式后文本');

    // 第一个译文宿主落在块级公式之前，第二个落在块级公式之后。
    const children = Array.from(box.children);
    const firstHostIndex = children.findIndex((el) => el.getAttribute('data-jy-for') === segments[0]!.id);
    const mathIndex = children.indexOf(blockMath);
    const secondHostIndex = children.findIndex((el) => el.getAttribute('data-jy-for') === segments[1]!.id);
    expect(firstHostIndex).toBeGreaterThanOrEqual(0);
    expect(mathIndex).toBeGreaterThan(firstHostIndex);
    expect(secondHostIndex).toBeGreaterThan(mathIndex);
  });
});
