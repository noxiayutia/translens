/**
 * @vitest-environment jsdom
 *
 * T4：**正文识别**（`src/core/main-content.ts` 的打分与选根）。
 *
 * 五个判据（文本密度 / 链接密度 / 标点密度 / 语义标签 / class-id 词表）里，
 * 这里用**手写 DOM** 逐个钉住"它真的在起作用"，而不是拿真实站点快照——真实站点的
 * 那部分判据等 12 页金标准的授权（页集未授权，本轮不碰）。
 *
 * 每条用例都带一个**反空转**：只断言"选到了 article"是不够的（候选为空时 root 也是
 * body，而"没选出任何东西"和"选对了"在某些夹具上长得一样）。所以每条都同时钉住
 * "落选者的分数确实低一档"或"换根确实发生过"。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { MIN_SCORE_GAIN, MIN_TEXT_COVERAGE, pickMainRoot, scoreCandidate } from '../../src/core/main-content';

/** 造一段带英文句末标点的长文本（标点密度 ≈ 2%，打分函数里那一项会取到 1）。 */
function prose(sentences: number): string {
  const one =
    'The renderer mounts a host element next to the original paragraph and hides the source text inside a span. ';
  return one.repeat(sentences);
}

function mount(html: string): void {
  document.body.innerHTML = html;
}

function element(selector: string): Element {
  const found = document.querySelector(selector);
  if (found === null) throw new Error(`夹具里没有 ${selector}`);
  return found;
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('scoreCandidate：五个判据各自的读数', () => {
  it('链接密度：全是链接的导航与零链接的正文，读数差得出来', () => {
    mount(`<div id="nav"><a href="/a">Home</a><a href="/b">Docs</a></div><div id="body">${prose(6)}</div>`);

    const nav = scoreCandidate(element('#nav'));
    const body = scoreCandidate(element('#body'));

    expect(nav.linkDensity).toBe(1);
    expect(body.linkDensity).toBe(0);
    // 分差必须真的来自链接那一项：导航的分数明显低于同长度零链接的正文。
    expect(nav.score).toBeLessThan(body.score);
  });

  it('文本密度：同样多的字，包在很多层里的一栏密度更低', () => {
    mount('<div id="flat"></div><div id="wrapped"></div>');
    const flat = element('#flat');
    const wrapped = element('#wrapped');
    flat.textContent = prose(4);
    for (let i = 0; i < 60; i += 1) {
      const layer = document.createElement('span');
      layer.append(wrapped.firstChild ?? document.createTextNode(''));
    }
    wrapped.textContent = prose(4);
    // 直接往 wrapped 里塞 60 层空包裹，只抬元素数、不抬文本长度。
    for (let i = 0; i < 60; i += 1) wrapped.append(document.createElement('span'));

    expect(scoreCandidate(wrapped).textDensity).toBeLessThan(scoreCandidate(flat).textDensity);
    expect(scoreCandidate(flat).textLength).toBe(scoreCandidate(wrapped).textLength);
  });

  it('标点密度：连词成句的文本标点多，标签云没有', () => {
    mount('<div id="prose"></div><div id="tags">alpha beta gamma delta epsilon</div>');
    element('#prose').textContent = prose(3);

    expect(scoreCandidate(element('#prose')).punctuationDensity).toBeGreaterThan(0);
    expect(scoreCandidate(element('#tags')).punctuationDensity).toBe(0);
  });

  it('语义标签与词表都进 kind，负向词表进 negative', () => {
    mount(
      [
        '<article id="a"></article>',
        '<main id="m"></main>',
        '<div id="r" role="main"></div>',
        '<div id="v" class="post-content"></div>',
        '<div id="n" class="comment-content"></div>',
        '<div id="plain"></div>',
      ].join(''),
    );

    expect(scoreCandidate(element('#a')).kind).toBe('article');
    expect(scoreCandidate(element('#m')).kind).toBe('main');
    expect(scoreCandidate(element('#r')).kind).toBe('role=main');
    expect(scoreCandidate(element('#v')).kind).toBe('vocabulary');
    // 负向词表命中只影响 negative，不改 kind（`comment-content` 同时含 content，
    // 若负向判定先于词表判定把 kind 冲掉，"评论区为什么被扣分"就没处看了）。
    expect(scoreCandidate(element('#n')).kind).toBe('vocabulary');
    expect(scoreCandidate(element('#n')).negative).toBe(true);
    expect(scoreCandidate(element('#v')).negative).toBe(false);
    expect(scoreCandidate(element('#plain')).kind).toBe('body');
  });
});

describe('scoreCandidate：排除非正文标签子树', () => {
  it('script / style / svg 的文本不计入长度、标点与链接密度', () => {
    mount(
      [
        `<div id="plain">${prose(3)}</div>`,
        `<div id="noisy">${prose(3)}<script type="application/json">${'{"payload":"value"}'.repeat(2000)}</script><style>.x{color:red}</style><svg><text>Icon label text</text></svg></div>`,
      ].join(''),
    );

    const plain = scoreCandidate(element('#plain'));
    const noisy = scoreCandidate(element('#noisy'));

    expect(noisy.textLength).toBe(plain.textLength);
    expect(noisy.punctuationDensity).toBeCloseTo(plain.punctuationDensity);
    expect(noisy.linkDensity).toBe(plain.linkDensity);
    expect(noisy.score).toBeCloseTo(plain.score);
  });

  it('main 内的超大 JSON 数据块不抬高正文读数（GitHub SSR 场景）', () => {
    const payload = '{"data":"' + 'x'.repeat(95000) + '"}';
    mount(`<main id="m"><p>${prose(2)}</p><script type="application/json" data-target="react-app.embeddedData">${payload}</script></main>`);

    const scored = scoreCandidate(element('#m'));

    expect(scored.textLength).toBe(prose(2).length);
    expect(scored.textLength).toBeLessThan(1000);
    expect(scored.punctuationDensity).toBeGreaterThan(0);
  });
});

describe('pickMainRoot：GitHub 仓库页形态（祖先 <main> 提升）', () => {
  const about =
    'ONLYOFFICE Document Server is an online office suite that allows you to edit and collaborate on documents.';
  const links = (items: string[]): string =>
    items.map((item, index) => `<a href="/${String(index)}">${item}</a>`).join('');

  it('SplitPageLayout：长 README 让 <article> 得分最高，但 <main> 里的 About 段落触发 sibling-content 提升', () => {
    mount(
      [
        `<header role="banner">${links(['GitHub', 'Sign in'])}</header>`,
        '<main id="repo-main">',
        `<nav>${links(['Code', 'Issues', 'Pull requests'])}</nav>`,
        '<div data-component="SplitPageLayout.Content">',
        `<article class="markdown-body"><h1>Docker DocumentServer</h1><p>${prose(40)}</p><p>${prose(40)}</p></article>`,
        '</div>',
        '<div data-component="SplitPageLayout.Pane" class="Layout-sidebar">',
        '<h2>About</h2>',
        `<p>${about}</p>`,
        '</div>',
        '</main>',
        `<footer role="contentinfo">${links(['Terms', 'Privacy'])}</footer>`,
      ].join(''),
    );

    const picked = pickMainRoot(document);

    expect(picked.root).toBe(element('#repo-main'));
    expect(picked.reason).toContain('sibling-content');
    expect(picked.reason).toContain('main');
  });

  it('经典 Layout-main + Layout-sidebar + BorderGrid：仍选中 <main>', () => {
    mount(
      [
        `<header role="banner">${links(['GitHub', 'Sign in'])}</header>`,
        '<main id="js-repo-pjax-container">',
        '<div class="Layout-main">',
        `<nav>${links(['Code', 'Issues', 'Pull requests', 'Actions', 'Projects', 'Security', 'Insights'])}</nav>`,
        `<div class="Box">${links(['docs', 'Dockerfile', 'README.md', 'LICENSE', 'package.json', 'config', 'scripts'])}</div>`,
        `<article class="markdown-body"><p>${prose(40)}</p><p>${prose(40)}</p></article>`,
        '</div>',
        '<div class="Layout-sidebar">',
        '<div class="BorderGrid">',
        '<h2>About</h2>',
        `<p>${about}</p>`,
        '</div>',
        '</div>',
        '</main>',
        `<footer role="contentinfo">${links(['Terms', 'Privacy'])}</footer>`,
      ].join(''),
    );

    const picked = pickMainRoot(document);

    expect(picked.root).toBe(element('#js-repo-pjax-container'));
    expect(picked.reason).toContain('sibling-content');
  });

  it('反回归：普通文章页的侧栏与评论区不算实质兄弟内容，仍选中 <article>', () => {
    mount(
      [
        '<main id="page-main">',
        `<article id="post"><p>${prose(8)}</p></article>`,
        '<aside><p>Related promo links and suggestions</p></aside>',
        '<div class="comments"><ul class="comment-list"><li class="comment-item"><div class="comment-header"><span class="avatar"></span><a href="/u/reader">reader</a><span class="time">2 hours ago</span></div><div class="comment-body"><p>Long reader comment: this is a perfectly normal sentence with plenty of punctuation, and it should still be ignored as a comment.</p></div></li></ul></div>',
        '</main>',
      ].join(''),
    );

    const picked = pickMainRoot(document);

    expect(picked.root).toBe(element('#post'));
    expect(picked.reason).not.toContain('sibling-content');
  });

  it('反回归：缩进换行空白与带大量前导空白的短 <p> 不构成实质兄弟内容，仍选中 <article>', () => {
    mount(
      [
        '<main id="page-main">',
        `<article id="post"><p>${prose(8)}</p></article>`,
        `<div class="indent-wrapper">${' \n\t'.repeat(120)}${'<div></div>'.repeat(16)}</div>`,
        `<div class="short-lead"><p>${' '.repeat(320)}Tiny.</p></div>`,
        '</main>',
      ].join(''),
    );

    // 反空转：夹具里的空白确实超过 300 字符，若按原始长度累加就会误触发提升。
    expect((element('.indent-wrapper').textContent ?? '').length).toBeGreaterThan(300);
    expect((element('.short-lead p').textContent ?? '').length).toBeGreaterThan(300);

    const picked = pickMainRoot(document);

    expect(picked.root).toBe(element('#post'));
    expect(picked.reason).not.toContain('sibling-content');
  });
});

describe('pickMainRoot：换根的四条落点', () => {
  it('典型文章页：导航 + 正文 + 页脚 ⇒ 根选到 <article>', () => {
    mount(
      [
        '<nav class="site-nav"><a href="/a">Home</a><a href="/b">Docs</a><a href="/c">Blog</a><a href="/d">About</a></nav>',
        `<article id="post"><h1>How the renderer works</h1><p>${prose(6)}</p><p>${prose(6)}</p></article>`,
        '<footer class="site-footer"><a href="/x">Privacy</a><a href="/y">Terms</a></footer>',
      ].join(''),
    );

    const picked = pickMainRoot(document);

    expect(picked.root).toBe(element('#post'));
    // 反空转：这个根确实比 body 好出阈值（否则"选到 article"可能只是"它是唯一候选"）。
    expect(picked.confidence - scoreCandidate(document.body).score).toBeGreaterThanOrEqual(MIN_SCORE_GAIN);
    expect(picked.reason).toContain('article');
    expect(picked.reason).toContain('score');
  });

  it('没有语义标签时，class 词表（post-content）也能把根挑出来', () => {
    mount(
      [
        '<div class="site-header"><a href="/">Home</a><a href="/b">Blog</a></div>',
        `<div class="post-content" id="post"><p>${prose(6)}</p><p>${prose(6)}</p></div>`,
        '<div class="site-footer"><a href="/x">Privacy</a></div>',
      ].join(''),
    );

    const picked = pickMainRoot(document);

    expect(picked.root).toBe(element('#post'));
    expect(picked.reason).toContain('vocabulary');
  });

  it('负向词表：同样长的评论区输给正文区（评论不是正文）', () => {
    mount(
      [
        `<div class="comment-content" id="comments"><p>${prose(6)}</p><p>${prose(6)}</p></div>`,
        `<div class="entry-content" id="entry"><p>${prose(6)}</p><p>${prose(6)}</p></div>`,
      ].join(''),
    );

    const picked = pickMainRoot(document);

    expect(picked.root).toBe(element('#entry'));
    // 反空转：两栏长度逐字相同，差异只能来自词表（负向那栏确实被扣了分）。
    expect(scoreCandidate(element('#comments')).negative).toBe(true);
    expect(scoreCandidate(element('#comments')).score).toBeLessThan(scoreCandidate(element('#entry')).score);
  });

  it('候选太短（一句话）时不换根：判错成"半个正文"比不换更糟', () => {
    mount(
      [
        '<article id="short"><p>A tiny lead paragraph.</p></article>',
        `<div id="long"><p>${prose(10)}</p><p>${prose(10)}</p></div>`,
      ].join(''),
    );

    const picked = pickMainRoot(document);

    // 语义标签给了 article 加分，但它的文本长度不足 140 ⇒ 按长度线性折算，翻不过长正文。
    expect(picked.root).not.toBe(element('#short'));
    expect(scoreCandidate(element('#short')).score).toBeLessThan(scoreCandidate(document.body).score);
  });

  it('没有任何候选（纯导航页）⇒ 根就是 body，confidence 报的是 body 的分', () => {
    mount('<nav id="nav"><a href="/a">Home</a><a href="/b">Docs</a></nav><div>Menu one</div>');

    const picked = pickMainRoot(document);

    expect(picked.root).toBe(document.body);
    // confidence 夹在 0..1（`round2` 先 clamp）：这个纯导航页的 body 分其实是负的
    // （链接密度扣满），报出来是 0，不是 −0.03。
    expect(picked.confidence).toBe(Math.max(0, Math.round(scoreCandidate(document.body).score * 100) / 100));
    expect(picked.reason).toContain('body');
  });
});

describe('pickMainRoot：边界', () => {
  it('没有 body 的文档 ⇒ 退回 documentElement，confidence 0，理由写明 fallback', () => {
    // XML 文档没有 body（`Document.body` 只对 HTML 文档有值）：这就是"文档还没解析完"那一档。
    const xml = document.implementation.createDocument(null, 'root');
    const picked = pickMainRoot(xml);

    expect(picked.root).toBe(xml.documentElement);
    expect(picked.confidence).toBe(0);
    expect(picked.reason).toContain('fallback:no-body');
  });

  it('纯读：选根不写任何属性、不改树（诊断层对同一页调它必须得到同一个答案）', () => {
    mount(
      [
        '<nav><a href="/a">Home</a></nav>',
        `<article id="post"><p>${prose(6)}</p><p>${prose(6)}</p></article>`,
      ].join(''),
    );
    const before = document.body.innerHTML;

    const first = pickMainRoot(document);
    const second = pickMainRoot(document);

    expect(document.body.innerHTML).toBe(before);
    expect(second.root).toBe(first.root);
    expect(second.reason).toBe(first.reason);
  });

  it('不可见的候选不参与（`display:none` 的文章模板）', () => {
    mount(
      [
        `<div id="hidden" style="display:none"><p>${prose(6)}</p><p>${prose(6)}</p></div>`,
        `<div id="shown"><p>${prose(6)}</p><p>${prose(6)}</p></div>`,
      ].join(''),
    );
    // 两个容器都是词表外的纯 div，只有 #hidden 被排除后 #shown 才有机会胜出。
    element('#shown').setAttribute('class', 'entry-content');
    element('#hidden').setAttribute('class', 'entry-content');

    const picked = pickMainRoot(document);

    expect(picked.root).toBe(element('#shown'));
  });
});

/**
 * 覆盖率闸（`MIN_TEXT_COVERAGE`）。
 *
 * 真机读数（apple.com）：只翻正文只采到 **2 段**，整页 **133 段**。原因是打分函数里
 * `textScore` 是对数——300 字的容器能拿到 10k 字的 62% 分；而链接密集的首页上 `body`
 * 被 `linkPenalty` 扣掉一大截。两条一叠加，一个"页脚里的小段落"就以超过 0.08 的分差
 * 赢过整页。用户看到的是"按了 Alt+T 没反应"。
 *
 * 这两条用例分别钉住两个方向：**该退的时候退**、**不该退的时候别退**。
 */
describe('pickMainRoot：覆盖率闸', () => {
  it('候选分更高但只装了整页一小部分文本 ⇒ 退回 body（apple.com 的形状）', () => {
    // 导航 + 页脚全是链接（body 的链接密度因此很高），中间那段"正文"只有一句话。
    const links = (n: number): string =>
      Array.from({ length: n }, (_, i) => `<a href="/l${String(i)}">Section number ${String(i)}</a>`).join('');
    mount(`
      <nav>${links(30)}</nav>
      <div class="page-content"><p>Love it. Lease it. Upgrade it.</p><a class="button" href="/buy">Learn more</a></div>
      <footer>${links(20)}</footer>
    `);

    const bodyText = document.body.textContent ?? '';
    const candidate = element('.page-content');
    // 先确认夹具真的复现了那个失衡：候选分更高、文本却只是零头。
    expect(scoreCandidate(candidate).score).toBeGreaterThan(scoreCandidate(document.body).score);
    expect(scoreCandidate(candidate).textLength / bodyText.length).toBeLessThan(MIN_TEXT_COVERAGE);

    const result = pickMainRoot(document);
    expect(result.root).toBe(document.body);
    expect(result.reason).toContain('fallback:coverage');
  });

  it('候选装下了大半文本时照常换根（闸不能把正常的正文识别一起关掉）', () => {
    mount(`<nav><a href="/a">Home</a><a href="/b">Docs</a></nav><article>${prose(8)}</article><footer><a href="/c">©</a></footer>`);

    const result = pickMainRoot(document);
    expect(result.root.tagName).toBe('ARTICLE');
    expect(result.reason).toContain('article');
    expect(result.reason).not.toContain('fallback:coverage');
  });
});
