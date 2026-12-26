/** @vitest-environment jsdom */
import { describe, expect, it, vi } from 'vitest';
import { collectSegments, collectSegmentsWithin } from '../../src/content/extractor';
import { tokenSignature } from '../../src/content/inline-token';
import { DomRenderer } from '../../src/content/renderer';

const options = { targetLang: 'zh-Hans' };
const shadow = (el: Element) => el.querySelector('jy-translation')!.shadowRoot!;

describe('行内超链接', () => {
  it('短片段保留原网址，只有缺失原生目标时才滚到带前缀的锚点', () => {
    document.body.innerHTML = '<p>Read <a href="#install">Install</a></p><a id="user-content-install"></a>';
    const [seg] = collectSegments(document.body, options);
    new DomRenderer(document, 'translated-only').mount(seg, 'done', '阅读{{1}}安装{{2}}');
    const anchor = shadow(seg.element).querySelector('a')!;
    const target = document.getElementById('user-content-install')!;
    target.scrollIntoView = vi.fn();
    vi.useFakeTimers();
    const before = location.href;
    anchor.addEventListener('click', event => event.preventDefault());
    try {
      anchor.click();
      vi.advanceTimersByTime(150);
      expect(target.scrollIntoView).not.toHaveBeenCalled();
      anchor.click();
      // 页面接管导航，阻止默认事件后自行更新片段。
      history.replaceState(null, '', '#install');
      vi.advanceTimersByTime(150);
      expect(target.scrollIntoView).toHaveBeenCalledOnce();
      target.insertAdjacentHTML('afterend', '<h2 id="install">Install</h2>');
      anchor.click();
      vi.advanceTimersByTime(150);
      expect(target.scrollIntoView).toHaveBeenCalledOnce();
      expect(anchor.hash).toBe('#install');
    } finally {
      history.replaceState(null, '', before);
      vi.useRealTimers();
    }
  });

  it.each(['translated-only', 'bilingual'] as const)('GitHub 目录的七个目标逐个保留（%s）', (mode) => {
    const ids = ['how-it-works', 'install', 'examples', 'what-the-tests-catch', 'use', 'whats-inside', 'library-at-a-glance'];
    const labels = ['原理', '安装', '示例', '测试', '使用', '内容', '资料库'];
    document.body.innerHTML = '<p><strong>Contents:</strong> ' +
      ids.map((id) => '<a href="#' + id + '">' + id.replaceAll('-', ' ') + '</a>').join(' · ') + '</p>';
    const before = document.body.innerHTML;
    const original = [...document.querySelectorAll('a')];
    const [segment] = collectSegments(document.body, options);
    const renderer = new DomRenderer(document, mode);
    renderer.mount(segment, 'queued');
    let translated = segment.text.replace('Contents', '目录');
    for (const [i, a] of original.entries()) translated = translated.replace(a.textContent!, labels[i]);
    renderer.update(segment.id, translated);
    const root = shadow(segment.element);
    expect([...root.querySelectorAll('a')].map(a => [a.hash, a.textContent])).toEqual(
      ids.map((id, i) => ['#' + id, labels[i]]),
    );
    expect(root.querySelector('.jy-body')?.textContent).toBe('目录: ' + labels.join(' · '));
    renderer.restore();
    expect(document.body.innerHTML).toBe(before);
    original.forEach((a, i) => expect(document.querySelectorAll('a')[i]).toBe(a));
  });

  it('代码、嵌套链接、带参数的文件链接和独立图片分别保留', () => {
    document.body.innerHTML = '<p><a href="/image"><img alt=""></a>Download <code>logo.zip</code> from ' +
      '<strong><a href="/releases?q=1#latest" target="_blank" rel="noopener noreferrer" onclick="bad()">Releases</a></strong>' +
      ' or read <a href="/guide" download="guide.md"><code>guide.md</code></a>.</p>';
    const [seg] = collectSegments(document.body, options);
    expect(seg.text).toBe('Download {{1}} from {{2}}Releases{{3}} or read {{4}}{{5}}{{6}}.');
    expect(tokenSignature(seg.tokens)).not.toContain('/releases');
    const renderer = new DomRenderer(document, 'translated-only');
    renderer.mount(seg, 'done', '从{{2}}发布页{{1}}{{3}}下载或阅读{{4}}{{5}}{{6}}。');
    // 代码被移入另一条链接时不可猜测链接归属，保留原文。
    expect(renderer.tokenFallback).toBe(1);
    expect(seg.element.querySelector('[data-jy-originals]')).toBeNull();
    renderer.mount(seg, 'done', '从{{2}}发布页{{3}}下载{{1}}或阅读{{4}}{{5}}{{6}}。');
    const [release, guide] = shadow(seg.element).querySelectorAll('a');
    expect(release.href).toBe(new URL('/releases?q=1#latest', document.baseURI).href);
    expect([release.target, release.rel, release.textContent]).toEqual(['_blank', 'noopener noreferrer', '发布页']);
    expect(release.hasAttribute('onclick')).toBe(false);
    expect(guide.querySelector('code')?.textContent).toBe('guide.md');
    expect(guide.download).toBe('guide.md');
    expect(document.querySelector('img')?.closest('[data-jy-originals]')).toBeNull();
  });

  it.each(['{{1}}甲{{2}}乙', '{{1}}甲{{2}}{{1}}乙{{2}}', '{{1}}甲{{3}}乙{{2}}{{4}}', '{{1}} {{2}}{{3}}乙{{4}}'])(
    '边界异常保留原链接 %s', (translation) => {
      document.body.innerHTML = '<p><a href="/one">One</a> and <a href="/two">Two</a></p>';
      const before = document.body.innerHTML;
      const [seg] = collectSegments(document.body, options);
      const renderer = new DomRenderer(document, 'translated-only');
      renderer.mount(seg, 'pending');
      renderer.update(seg.id, translation);
      expect(renderer.tokenFallback).toBe(1);
      expect(document.querySelector('jy-translation, [data-jy-originals]')).toBeNull();
      expect([...document.querySelectorAll('a')].map(a => a.pathname)).toEqual(['/one', '/two']);
      renderer.restore();
      expect(document.body.innerHTML).toBe(before);
    },
  );

  it('增量加入的同文异址链接共享译文但各自保留地址', () => {
    document.body.innerHTML = '<article></article>';
    const renderer = new DomRenderer(document, 'translated-only');
    for (const path of ['/one', '/two']) {
      const p = document.createElement('p');
      p.innerHTML = 'Read <a href="' + path + '">more</a>';
      document.querySelector('article')!.append(p);
      const [seg] = collectSegmentsWithin(p, options);
      expect(seg.text).toBe('Read {{1}}more{{2}}');
      renderer.mount(seg, 'done', '阅读{{1}}更多{{2}}');
      expect(shadow(p).querySelector('a')?.pathname).toBe(path);
    }
  });

  it('README 中可见的网址也保持原样，译文无法替换地址或注入 HTML', () => {
    document.body.innerHTML = '<p><strong>Website: <a href="https://designway.md/logo">designway.md/logo</a></strong></p>';
    const [seg] = collectSegments(document.body, options);
    new DomRenderer(document, 'translated-only').mount(seg, 'done', '网站：{{1}}<a href="/fake">假网址</a>{{2}}');
    const root = shadow(seg.element);
    expect(root.querySelectorAll('a')).toHaveLength(1);
    expect(root.querySelector('a')?.href).toBe('https://designway.md/logo');
    expect(root.querySelector('a')?.textContent).toBe('designway.md/logo');
  });

  it('关闭占位符时保留可用的原文链接', () => {
    document.body.innerHTML = '<p>Read <a href="/more">more</a></p>';
    const [seg] = collectSegments(document.body, { ...options, inlineTokenEnabled: false });
    expect(seg.text).toBe('Read more');
    new DomRenderer(document, 'translated-only').mount(seg, 'done', '阅读更多');
    expect(document.querySelector('a')?.closest('[data-jy-originals]')).toBeNull();
    expect(shadow(seg.element).querySelector('.jy-body')?.textContent).toBe('阅读更多');
  });
});
