/**
 * @vitest-environment jsdom
 *
 * **v0.1.0 段落基线的录制器**（只做一件事：重写 `tests/golden/v0.1.0/segments.json`）。
 *
 * **默认 skip**：换基线必须是一次看得见的手动动作，跑一次测试不该悄悄改掉基线。
 * 录制命令：`RECORD_GOLDEN=1 npx vitest run tests/golden/v0.1.0/record.test.ts`
 * （跑完把 diff 贴进提交信息）。
 *
 * 守卫（"开关关 == v0.1.0"）**不在这里**，在 `baseline.test.ts`——两边分开的理由写在那个
 * 文件头：录制是手动动作、守卫是每次都跑的门禁，放一起时"skip 掉录制"很容易顺手把守卫
 * 一起 skip 掉，而守卫一失守，"开关关 == 基线"就退化成自己跟自己比。
 *
 * 为什么基线里只有段文本、没有段落 id：id 里带 `Math.random()` 的 6 位后缀
 * （`extractor.ts` 的 `jy-${n}-${random}`），跨进程不可能相等，钉它等于钉一个必然红的断言。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectSegments as collectV010 } from './extractor-v0.1.0';

const FIXTURE_DIR = join(import.meta.dirname, '..', '..', '..', '.qa', 'fixture');
const OUT_FILE = join(import.meta.dirname, 'segments.json');

/** 验收 9① 点名的三页：`verbatim`（记号/噪声）、`article`（混合内容）、`scale600`（规模）。 */
const PAGES = ['verbatim.html', 'article.html', 'scale600.html'] as const;

/**
 * 把夹具页整个写进文档：`document.write` 而不是 `body.innerHTML = …`——
 * 夹具的 `<head>` 里有 `<style>`，`sr-only`、隐藏判定那些结论**依赖**它。
 */
function loadPage(name: string): void {
  const html = readFileSync(join(FIXTURE_DIR, name), 'utf8');
  document.open();
  document.write(html);
  document.close();
}

describe('v0.1.0 段落基线：录制', () => {
  // `skipIf` 而不是无条件 `skip`：无条件 skip 等于把"重录基线"这条路彻底堵死，
  // 而将来换基线（v0.2.0、夹具改版）必然要用它。不设环境变量时它计入 1 个 skipped。
  it.skipIf(process.env.RECORD_GOLDEN !== '1')('录制（RECORD_GOLDEN=1 时才写文件）', () => {
    const pages: Record<string, string[]> = {};
    for (const page of PAGES) {
      loadPage(page);
      pages[page] = collectV010(document.body, { targetLang: 'zh-Hans' }).map((segment) => segment.text);
    }
    writeFileSync(
      OUT_FILE,
      `${JSON.stringify(
        {
          // 来历写进文件本身：半年后有人翻这个 JSON，不该靠猜它是怎么来的。
          source: 'v0.1.0 的 src/content/extractor.ts（git 提交 ad9ded7）在 .qa/fixture 三页上的段文本序列',
          recordCommand: 'RECORD_GOLDEN=1 npx vitest run tests/golden/v0.1.0/record.test.ts',
          guard: '「开关关闭 == v0.1.0」的证明在 baseline.test.ts（每次都跑）',
          // 段落 id 带随机后缀，不可复现，因此**只录文本**（理由见文件头）。
          fields: ['text'],
          pages,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    expect(Object.keys(pages)).toEqual([...PAGES]);
  });
});
