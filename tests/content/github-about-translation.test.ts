/**
 * @vitest-environment jsdom
 *
 * GitHub 仓库页 About 区域端到端采集：`pickMainRoot(document)` +
 * `collectSegments(document.body, { scope: picked.root, skipPageChrome: true })`。
 *
 * 两个叠加根因（`src/core/main-content.ts`）：
 * 1. 打分把 `<script type="application/json">` 等非正文子树算进文本；
 * 2. 长 README 的 `<article class="markdown-body">` 得分高于 `<main>`，把根缩窄到 `<article>`，
 *    位于 `<article>` 之外的 About 面板因此整体漏采。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { normalizeText } from '../../src/core/lang';
import { pickMainRoot } from '../../src/core/main-content';
import { collectSegments } from '../../src/content/extractor';

const ABOUT_DESCRIPTION =
  'ONLYOFFICE Document Server is an online office suite that allows you to edit and collaborate on documents.';
const README_PARAGRAPH =
  'The Docker DocumentServer image packages the community edition with a bundled PostgreSQL and Redis instance.';
const README_EXTRA =
  'Run the container with a persistent volume for data and logs so that documents and configuration survive upgrades.';

function githubPage(): string {
  const readme = [README_PARAGRAPH, README_EXTRA]
    .map((paragraph) => `<p>${paragraph}</p>`)
    .join('')
    .repeat(12);
  return [
    '<div id="app">',
    '<header role="banner"><a href="/">GitHub</a><a href="/login">Sign in</a></header>',
    '<main id="js-repo-pjax-container">',
    '<nav aria-label="Repository"><a href="#code">Code</a><a href="#issues">Issues</a><a href="#pulls">Pull requests</a></nav>',
    '<div data-component="SplitPageLayout.Content">',
    `<article class="markdown-body"><h1>Docker DocumentServer</h1>${readme}</article>`,
    '</div>',
    '<div data-component="SplitPageLayout.Pane" class="Layout-sidebar">',
    '<div class="sidebarSection">',
    '<h2>About</h2>',
    `<p>${ABOUT_DESCRIPTION}</p>`,
    '</div>',
    '</div>',
    '</main>',
    '<footer role="contentinfo"><a href="/terms">Terms</a><a href="/privacy">Privacy</a><a href="/security">Security</a></footer>',
    '</div>',
  ].join('');
}

beforeEach(() => {
  document.body.innerHTML = githubPage();
});

describe('GitHub 仓库页 About 区域翻译采集', () => {
  it('pickMainRoot 选中 <main>（不被长 README 的 <article> 缩窄）', () => {
    const picked = pickMainRoot(document);

    expect(picked.root.tagName).toBe('MAIN');
    expect(picked.root.id).toBe('js-repo-pjax-container');
    expect(picked.reason).toContain('sibling-content');
  });

  it('About 标题、About 描述段落与 README 正文均被采集；顶栏/仓库导航/页脚仍被跳过', () => {
    const picked = pickMainRoot(document);
    const segments = collectSegments(document.body, {
      targetLang: 'zh-Hans',
      skipPageChrome: true,
      scope: picked.root,
    });
    const texts = segments.map((segment) => normalizeText(segment.text));

    expect(texts).toContain('About');
    expect(texts).toContain(ABOUT_DESCRIPTION);
    expect(texts).toContain(README_PARAGRAPH);
    expect(texts).toContain(README_EXTRA);

    expect(texts.some((text) => text.includes('Sign in'))).toBe(false);
    expect(texts.some((text) => text.includes('Pull requests'))).toBe(false);
    expect(texts.some((text) => text.includes('Privacy'))).toBe(false);
  });
});
