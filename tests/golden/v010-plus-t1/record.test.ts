/**
 * @vitest-environment jsdom
 *
 * **「v0.1.0 + T1」段落基线的录制器**（只做一件事：重写 `tests/golden/v010-plus-t1/segments.json`）。
 *
 * 为什么要有**第二份**基线（第一份是 `../v0.1.0/segments.json`）：那一份钉的是
 * "开关关 == v0.1.0"（`inlineTokenEnabled: false`），这一份钉的是
 * **"只翻正文关掉 == 整页"**（`mainContentOnly: false`，T4）——两个开关各自的 parity，
 * 各自要一份"改这个开关之前那一版"的输出。混用一份时，红的那条归因不到是哪个开关。
 *
 * 录的是**当前采集器在 T1 打开**下的整页输出（不传 `scope`）：v0.1.0 之后到 T4 之前
 * 落地的 T2（分批挂载/共享样式/惰性化）与 T5（缓存 TTL、权限口径）都不改采集判据，
 * 所以这份文件就是 T4 之前真机上会送出去的那批段落。
 *
 * **默认 skip**：换基线必须是一次看得见的手动动作。
 * 录制命令：`RECORD_GOLDEN=1 npx vitest run tests/golden/v010-plus-t1/record.test.ts`
 *
 * 只录段文本、不录 id：id 里带 `Math.random()` 的 6 位后缀，跨进程不可能相等。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectSegments } from '../../../src/content/extractor';

const FIXTURE_DIR = join(import.meta.dirname, '..', '..', '..', '.qa', 'fixture');
const OUT_FILE = join(import.meta.dirname, 'segments.json');

/** 与 v0.1.0 基线同一批三页：`verbatim`（记号/噪声）、`article`（混合内容）、`scale600`（规模）。 */
const PAGES = ['verbatim.html', 'article.html', 'scale600.html'] as const;

/** 整页采集（不传 `scope`）+ T1 打开。与 `../../content/flag-parity-main-content.test.ts` 逐字相同。 */
const OPTIONS = { targetLang: 'zh-Hans', pageHasKana: false, inlineTokenEnabled: true };

/** 夹具的 `<head>` 里有 `<style>`，隐藏判定依赖它，所以整页 `document.write`，不塞 body。 */
function loadPage(name: string): void {
  const html = readFileSync(join(FIXTURE_DIR, name), 'utf8');
  document.open();
  document.write(html);
  document.close();
}

describe('v0.1.0 + T1 段落基线：录制', () => {
  it.skipIf(process.env.RECORD_GOLDEN !== '1')('录制（RECORD_GOLDEN=1 时才写文件）', () => {
    const pages: Record<string, string[]> = {};
    for (const page of PAGES) {
      loadPage(page);
      pages[page] = collectSegments(document.body, OPTIONS).map((segment) => segment.text);
    }
    writeFileSync(
      OUT_FILE,
      `${JSON.stringify(
        {
          source:
            '当前采集器（src/content/extractor.ts，git HEAD ad9ded7 + 未提交的 T1/T2/T5）在 T1 打开、整页采集（不传 scope）下的段文本序列',
          recordCommand: 'RECORD_GOLDEN=1 npx vitest run tests/golden/v010-plus-t1/record.test.ts',
          guard: '「只翻正文关掉 == 整页」的证明在 tests/content/flag-parity-main-content.test.ts（每次都跑）',
          fields: ['text'],
          options: OPTIONS,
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
