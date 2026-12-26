// .qa/run-token-probe.mjs —— T1 验收 3 + 验收 4/8 的探针：**占位符还原率 / F1 整段零改动**。
//
// 用法：node .qa/run-token-probe.mjs [--pages=all|name[,name]] [--mode=token-echo|drop-token|mangle-token] [--out=xxx.json]
//
// 两种判定，随 --mode 切：
// - `token-echo`（验收 3）：逐段断言**送翻占位符数 = 译文占位符数 = 渲染出的 token 节点数**。
//   三者不等就打印那一段的原文与译文（含模型改写过的形状），一眼看出是"吞了""改写了"
//   还是"多给了一个"。
// - `drop-token` / `mangle-token`（验收 4 / 8，F1 已拍板）：这两个模式**故意**打掉或改写
//   占位符，于是"三数相等"必然不成立（那是它们的用途）。此时断言的是 **F1 语义**：
//   ① `rendered` 全 0（一个 token 节点都没还原出来）；② 该段**无宿主**
//   （`jy-translation` 数 = 0、`[data-jy-root]` 数 = 0）；③ 段元素 `outerHTML` 与落地前
//   逐字节相同——**整段零改动**；④ `tokenFallback` 按段 +1。
//
// ⚠ **它证明的是链路，不是模型**：`token-echo` 是 mock **照抄**占位符，恒等属于预期；
// 真实模型会不会照抄必须另取真机读数（沿 `docs/qa/2026-09-24-prompt-verbatim-baseline.md`
// 的探针法）。把这里的 100% 当成"模型行为达标"是假绿——应用版 T1 验收 3 的口径加注。
//
// 三处刻意的选择：
// 1. **走真的生产模块**（extractor / openai-compat 的 buildMessages+parseResponse /
//    inline-token 的 renderTokenized / renderer 的 DomRenderer），不在本文件里重写任何一条
//    判据——重写就等于在探针里再养一份口径，验证的是探针自己。生产代码是 TS，所以用
//    rolldown 现打一个临时 bundle 再 import（产物落在系统临时目录，跑完删）。
// 2. **DOM 用 jsdom 而不是起浏览器**：本探针量的是"文本形状"，不是性能或布局；
//    起 Chrome 会把"能不能开浏览器"混进这条断言的失败原因里。
// 3. **请求打真的 mock 引擎**（`scripts/qa/mock-engine.mjs`），模式由 --mode 切。
//
// 页集读 `scripts/perf/pages.json`（与 collect.mjs 同一份，不另写清单）。
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
/** 这两个模式的用途就是**制造**占位符对不上 ⇒ 走 F1 的那套断言，而不是"三数相等"。 */
const FALLBACK_MODES = new Set(['drop-token', 'mangle-token']);
/** 与生产一致的批量上限（`DEFAULT_SETTINGS.maxSegmentsPerBatch`）。 */
const MAX_SEGMENTS_PER_BATCH = 12;
/** 生产默认目标语言（`DEFAULT_SETTINGS.targetLang`）。 */
const TARGET_LANG = 'zh-Hans';

function die(msg) {
  console.error(`run-token-probe: ${msg}`);
  process.exit(2);
}

function parseArgs(argv) {
  const o = { pages: 'all', mode: 'token-echo', out: null };
  for (const a of argv) {
    const m = /^--([a-z]+)=(.*)$/.exec(a);
    if (!m) die(`无法识别的参数：${a}`);
    const [, k, v] = m;
    if (k === 'pages') o.pages = v;
    else if (k === 'mode') o.mode = v;
    else if (k === 'out') o.out = v;
    else die(`未知选项 --${k}`);
  }
  if (!['token-echo', 'drop-token', 'mangle-token'].includes(o.mode)) {
    die(`--mode 只能是 token-echo / drop-token / mangle-token（收到 ${o.mode}）`);
  }
  return o;
}

/** 页集：与 collect.mjs 同一份 pages.json。 */
function loadPages(spec) {
  const all = JSON.parse(readFileSync(join(REPO, 'scripts', 'perf', 'pages.json'), 'utf8')).pages.filter(
    (p) => p.kind === 'local',
  );
  if (spec === 'all') return all;
  const names = spec.split(',').map((s) => s.trim()).filter(Boolean);
  const picked = [];
  for (const n of names) {
    const found = all.find((p) => p.name === n);
    if (!found) die(`未知页面 ${n}（可选 ${all.map((p) => p.name).join(' / ')}）`);
    picked.push(found);
  }
  return picked;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startMock(mode) {
  const child = spawn(process.execPath, [join(REPO, 'scripts', 'qa', 'mock-engine.mjs'), String(PORT)], {
    stdio: 'ignore',
  });
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`${BASE}/v1/models`);
      if (res.ok) break;
    } catch {
      await sleep(100);
    }
  }
  const set = await fetch(`${BASE}/__ctl`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode, reset: true }),
  });
  if (!set.ok) die(`mock 切模式失败：HTTP ${set.status}`);
  return child;
}

async function askMock(messages) {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer probe' },
    body: JSON.stringify({ model: 'probe-model', temperature: 0, messages }),
  });
  if (!res.ok) die(`mock 返回 HTTP ${res.status}`);
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') die('mock 返回内容为空');
  return content;
}

/**
 * 把生产模块打成临时 bundle 再 import。
 *
 * 为什么不直接 import `.ts`：Node 的 ESM 解析器要**完整说明符**（我们源码里全是
 * `./extractor` 这种无扩展名写法，vite/rolldown 的解析规则与 Node 不同），而本仓库也没有
 * esbuild（vite 8 用 rolldown）。打一次 bundle 是这里最省事、也最不容易漂的路。
 */
async function loadModules() {
  const dir = mkdtempSync(join(tmpdir(), 'translens-token-probe-'));
  const entry = join(REPO, '.qa', '.token-probe-entry.ts');
  const out = join(dir, 'bundle.mjs');
  writeFileSync(
    entry,
    [
      "export { collectSegments } from '../src/content/extractor';",
      "export { renderTokenized, PLACEHOLDER_RE, tokenSignature } from '../src/content/inline-token';",
      "export { DomRenderer } from '../src/content/renderer';",
      "export { TranslationCache, TieredCache } from '../src/core/cache';",
      "export { translateBatch } from '../src/background/scheduler';",
      "export { buildMessages, parseResponse } from '../src/engines/openai-compat';",
      '',
    ].join('\n'),
    'utf8',
  );
  try {
    const { build } = await import('rolldown');
    await build({ input: entry, output: { file: out, format: 'esm' }, platform: 'node', logLevel: 'silent' });
  } catch (raw) {
    die(`打包生产模块失败：${raw instanceof Error ? raw.message : String(raw)}`);
  } finally {
    rmSync(entry, { force: true });
  }
  const mod = await import(`file:///${out.replace(/\\/g, '/')}`);
  return { ...mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 让生产模块在 jsdom 的 window 上跑起来（它们读的是全局 document / Node）。 */
function useDom(dom) {
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Node = dom.window.Node;
  globalThis.Element = dom.window.Element;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
}

function countPlaceholders(text, re) {
  return [...String(text).matchAll(new RegExp(re.source, 'g'))].length;
}

/**
 * 插件自己的两个标记（`data-jy-id` / `data-jy-translated`）。
 *
 * 它们是**采集的账本，不是页面内容**：`collectSegments()` 本身就会写下这两个属性
 * （`extractor.ts` 的副作用注释明写），所以"与翻译前逐字节相同"只能在**剥掉这两个标记**
 * 之后比较——否则比较的是"采集有没有副作用"，那不是 F1 要断言的事。
 * 剥掉它们之后仍然逐字节相同，才真的说明节点、属性、文本、顺序一个都没动。
 */
const PLUGIN_MARKS = / data-jy-id="[^"]*"| data-jy-translated="1"/g;
const stripMarks = (html) => html.replace(PLUGIN_MARKS, '');

/** 内存版 `StorageArea`：探针要在**真后台模块**上验证缓存，但不该碰浏览器的存储。 */
function memoryArea() {
  const map = new Map();
  return {
    get: async (keys) => Object.fromEntries(keys.filter((k) => map.has(k)).map((k) => [k, map.get(k)])),
    set: async (items) => {
      for (const [k, v] of Object.entries(items)) map.set(k, v);
    },
    remove: async (keys) => {
      for (const k of keys) map.delete(k);
    },
    keys: async () => [...map.keys()],
  };
}

/**
 * F1 的**缓存那一半**：坏译文必须能被删掉，否则这一段永久不翻。
 *
 * 在真的后台模块上跑一遍：**`translateBatch` 写缓存 → 响应带回 `cacheKey` → `TieredCache.delete`
 * 删两层 → 两层都查不到**。三步全走真实现，探针里不重写任何一条判据。
 *
 * 为什么必须在探针里跑（而不是只在单测里）：单测用的是自己造的 key，这里用的是
 * **后台当初算键的那一个值**——它证明"内容脚本拿到的 key"与"缓存里躺着的那条"是同一个，
 * 而这条链一旦错位（比如有人改了 `buildCacheKey` 的输入），删除就变成删一个不存在的 key，
 * 页面上表现为"又回退了"，没有任何报错。
 */
async function checkCacheDelete({ segment, translation, translateBatch, TranslationCache, TieredCache, tokenSignature }) {
  const session = new TranslationCache(memoryArea());
  const persistent = new TranslationCache(memoryArea());
  const cache = new TieredCache(session, persistent);
  const engine = {
    id: 'probe',
    name: 'Probe',
    needsKey: false,
    supportsGlossary: false,
    needsModel: true,
    // 回显 mock 给的那段译文（坏译文）：正是要被删掉的那一条。
    async translate() {
      return [translation];
    },
  };
  const results = await translateBatch(
    [{ id: 'probe-1', text: segment.text, tokenSignature: tokenSignature(segment.tokens) }],
    { engine, engineConfig: {}, sourceLang: 'auto', targetLang: TARGET_LANG, cache },
  );
  const key = results[0]?.cacheKey;
  if (typeof key !== 'string' || key === '') {
    return { ok: false, problems: ['后台没把 cacheKey 带回来 ⇒ 内容脚本无从删这条缓存'] };
  }
  const before = await cache.getMany([key]);
  await cache.delete(key);
  const afterSession = await session.getMany([key]);
  const afterPersistent = await persistent.getMany([key]);

  const problems = [];
  // 前提：这条译文确实进了缓存（后台认为这次调用是成功的）。不成立说明下面删了个寂寞。
  if (!before.has(key)) problems.push('这条译文没进缓存（用例前提不成立）');
  // 两层都要删干净：只删一层，下次会话又从另一层读回来。
  if (afterSession.has(key)) problems.push('会话层仍查得到（没删掉）');
  if (afterPersistent.has(key)) problems.push('持久层仍查得到（没删掉）');
  return { ok: problems.length === 0, problems, key };
}

/**
 * F1 零改动检查（验收 4 / 8）：把真实链路（`mount('queued')` → `update('done', 译文)`）
 * 在**一份全新的 DOM** 上跑一遍，断言这段与翻译前逐字节相同。
 *
 * 为什么另起一份 DOM：真实链路会**改 DOM**（建宿主、藏原文、打标记），在同一份 DOM 上
 * 逐段跑会互相污染，而"零改动"本来就要求每次都从干净状态开始。
 * 段下标是采集的确定性产物，重采一次取同一个下标即可对上。
 */
function checkF1({ html, segIndex, translation, collectSegments, DomRenderer }) {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1/' });
  useDom(dom);
  const doc = dom.window.document;
  const segments = collectSegments(doc.body, { targetLang: TARGET_LANG, inlineTokenEnabled: true });
  const segment = segments[segIndex];
  if (segment === undefined) {
    dom.window.close();
    return { ok: false, reason: `第 ${segIndex} 段在新 DOM 里没采到` };
  }
  const before = segment.element.outerHTML;
  const renderer = new DomRenderer(doc, 'translated-only');
  // 真实链路是"先排队建宿主、后落地译文"：回退判定必须在**落地**时把已经建好的宿主撤掉。
  renderer.mount(segment, 'queued');
  const queuedHosts = doc.querySelectorAll('jy-translation').length;
  renderer.update(segment.id, translation);

  const hosts = doc.querySelectorAll('jy-translation').length;
  const roots = segment.element.querySelectorAll('[data-jy-root]').length;
  const after = segment.element.outerHTML;
  dom.window.close();

  const problems = [];
  if (queuedHosts !== 1) problems.push(`排队态没建宿主（${queuedHosts}）——用例前提不成立`);
  if (hosts !== 0) problems.push(`宿主没撤掉（${hosts}）`);
  if (roots !== 0) problems.push(`段内仍有插件节点 [data-jy-root]（${roots}）`);
  if (stripMarks(after) !== stripMarks(before)) problems.push('段元素的 HTML 变了（不是零改动）');
  // 回退之后这一段必须**重新可采集**：留着这个标记，它在增量轮与重扫里会被永久跳过。
  if (segment.element.hasAttribute('data-jy-translated')) problems.push('回退后仍带着 data-jy-translated');
  if (renderer.tokenFallback !== 1) problems.push(`tokenFallback=${renderer.tokenFallback}（应为 1）`);
  // 失败时带上前后两份 HTML：零改动差一个字符也得说清差在哪。
  return { ok: problems.length === 0, problems, hosts, roots, before, after };
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  const pages = loadPages(opt.pages);
  const mock = await startMock(opt.mode);
  const {
    collectSegments,
    renderTokenized,
    PLACEHOLDER_RE,
    tokenSignature,
    buildMessages,
    parseResponse,
    DomRenderer,
    TranslationCache,
    TieredCache,
    translateBatch,
    cleanup,
  } = await loadModules();

  const rows = [];
  const mismatches = [];
  /** F1 语义失败的段（只在 drop-token / mangle-token 下收集）。 */
  const f1Failures = [];
  /** F1 检查过的段数（含占位符的那些）。 */
  let f1Checked = 0;
  /** 缓存删除检查过的段数与失败的段。 */
  let cacheChecked = 0;
  const cacheFailures = [];
  try {
    for (const page of pages) {
      const html = readFileSync(join(REPO, '.qa', 'fixture', `${page.name}.html`), 'utf8');
      const dom = new JSDOM(html, { url: 'http://127.0.0.1/' });
      useDom(dom);
      const doc = dom.window.document;
      const segments = collectSegments(doc.body, { targetLang: TARGET_LANG, inlineTokenEnabled: true });

      for (let start = 0; start < segments.length; start += MAX_SEGMENTS_PER_BATCH) {
        const batch = segments.slice(start, start + MAX_SEGMENTS_PER_BATCH);
        const texts = batch.map((segment) => segment.text);
        const content = await askMock(buildMessages(texts, TARGET_LANG));
        let translations;
        try {
          translations = parseResponse(content, texts.length);
        } catch (raw) {
          die(`${page.name}：解析失败（${raw instanceof Error ? raw.message : String(raw)}）\n${content}`);
        }
        for (let i = 0; i < batch.length; i += 1) {
          const segment = batch[i];
          const translation = translations[i] ?? '';
          const sent = countPlaceholders(segment.text, PLACEHOLDER_RE);
          const returned = countPlaceholders(translation, PLACEHOLDER_RE);
          const body = doc.createElement('div');
          // renderTokenized 返回**实际还原出的 token 节点数**；对不上时返回 null（一个节点都没写）。
          const restored = renderTokenized(body, doc, translation, segment.tokens ?? []);
          const rendered = restored ?? 0;
          const row = { page: page.name, segIndex: start + i, sent, returned, rendered };
          rows.push(row);
          if (!(sent === returned && returned === rendered)) {
            mismatches.push({ ...row, text: segment.text, translation });
          }
          // F1 语义：只对**送出去时带占位符**的段有意义（没有 token 的段本来就不走还原）。
          if (FALLBACK_MODES.has(opt.mode) && sent > 0) {
            const result = checkF1({ html, segIndex: start + i, translation, collectSegments, DomRenderer });
            f1Checked += 1;
            const cache = await checkCacheDelete({
              segment,
              translation,
              translateBatch,
              TranslationCache,
              TieredCache,
              tokenSignature,
            });
            cacheChecked += 1;
            if (!cache.ok) {
              cacheFailures.push({
                ...row,
                problems: cache.problems,
                cacheKey: cache.key,
                text: segment.text,
                translation,
              });
            }
            if (!result.ok) {
              f1Failures.push({
                ...row,
                problems: result.problems,
                text: segment.text,
                translation,
                before: result.before,
                after: result.after,
              });
            }
          }
        }
      }
      dom.window.close();
    }
  } finally {
    cleanup();
    mock.kill();
  }

  const withTokens = rows.filter((row) => row.sent > 0).length;
  const perPage = new Map();
  for (const row of rows) perPage.set(row.page, (perPage.get(row.page) ?? 0) + (row.sent > 0 ? 1 : 0));

  console.log(`mode=${opt.mode} pages=${pages.length} 段=${rows.length} 含占位符的段=${withTokens}`);
  for (const [page, n] of perPage) console.log(`  ${page}: 含占位符 ${n} 段`);

  if (FALLBACK_MODES.has(opt.mode)) {
    // F1 语义：rendered 必须全 0（一个 token 节点都没还原出来）。
    const nonzeroRendered = rows.filter((row) => row.rendered !== 0);
    console.log(`F1 检查：含占位符的段 ${f1Checked} 段，rendered≠0 的段 ${nonzeroRendered.length} 段`);
    if (mismatches.length > 0) {
      // 这两个模式的**目的**就是制造不等（验收 4/8 拿它们触发回退），所以这里只报数、不算失败。
      console.log(`  三数不等 ${mismatches.length} 段（预期——本模式就是要打掉 / 改写占位符）：`);
      for (const m of mismatches.slice(0, 20)) {
        console.log(`    ${m.page}#${m.segIndex} sent=${m.sent} returned=${m.returned} rendered=${m.rendered}`);
        console.log(`      原文：${JSON.stringify(m.text)}`);
        console.log(`      译文：${JSON.stringify(m.translation)}`);
      }
    }
    for (const f of f1Failures.slice(0, 20)) {
      console.log(`  ✗ ${f.page}#${f.segIndex} 未做到整段零改动：${f.problems.join('；')}`);
      if (f.before !== f.after) {
        console.log(`      前：${JSON.stringify(stripMarks(f.before))}`);
        console.log(`      后：${JSON.stringify(stripMarks(f.after))}`);
      }
    }
    for (const row of nonzeroRendered.slice(0, 20)) {
      console.log(`  ✗ ${row.page}#${row.segIndex} rendered=${row.rendered}（应为 0）`);
    }
    for (const f of cacheFailures.slice(0, 20)) {
      console.log(`  ✗ ${f.page}#${f.segIndex} 坏译文没删掉：${f.problems.join('；')}`);
    }
    console.log(`缓存删除检查：${cacheChecked} 段，删完仍存在的 ${cacheFailures.length} 段`);
    const ok =
      f1Failures.length === 0 && nonzeroRendered.length === 0 && cacheFailures.length === 0;
    if (ok) {
      console.log(
        'F1 成立：rendered 全 0、无宿主、段元素与翻译前逐字节相同、tokenFallback 按段 +1，且坏译文已从两层缓存里删掉。',
      );
    }
    if (opt.out !== null) {
      writeFileSync(
        resolve(REPO, opt.out),
        `${JSON.stringify({ mode: opt.mode, pages: pages.map((p) => p.name), totals: { segments: rows.length, withTokens, mismatches: mismatches.length, f1Checked, f1Failures: f1Failures.length, cacheChecked, cacheFailures: cacheFailures.length }, rows, mismatches, f1Failures, cacheFailures }, null, 2)}\n`,
        'utf8',
      );
      console.log(`已写出 ${opt.out}`);
    }
    process.exit(ok ? 0 : 2);
  }

  if (mismatches.length > 0) {
    console.log(`三数不等 ${mismatches.length} 段：`);
    for (const m of mismatches.slice(0, 20)) {
      console.log(`  ${m.page}#${m.segIndex} sent=${m.sent} returned=${m.returned} rendered=${m.rendered}`);
      console.log(`    原文：${JSON.stringify(m.text)}`);
      console.log(`    译文：${JSON.stringify(m.translation)}`);
    }
  } else {
    console.log('三数全等：占位符 送翻 = 译文 = 渲染出的 token 节点数。');
  }

  if (opt.out !== null) {
    writeFileSync(
      resolve(REPO, opt.out),
      `${JSON.stringify({ mode: opt.mode, pages: pages.map((p) => p.name), totals: { segments: rows.length, withTokens, mismatches: mismatches.length }, rows, mismatches }, null, 2)}\n`,
      'utf8',
    );
    console.log(`已写出 ${opt.out}`);
  }
  process.exit(mismatches.length === 0 ? 0 : 2);
}

await main();
