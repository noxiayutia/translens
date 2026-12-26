#!/usr/bin/env node
// T5 验收 2 / T5.1 验收 5：**文案与 manifest 的一致性检查**（可脚本化，无第三方依赖）。
//
// 为什么要有它：权限叙事是这一次唯一"改了也不会红"的东西。把 `optional_host_permissions`
// 从 manifest 里删掉、却在 README 里继续写"不请求任何站点访问权"，全套测试照样全绿——
// 因为测试读的是 manifest 与代码，没有一个字读用户看到的那句话。
//
// 四类检查：
//   1. **禁词**：`README.md` 与 `docs/**/*.md` 里不许出现与 manifest 矛盾的权限断言
//      （静态全站 `content_scripts` 存在时，"不请求任何站点访问权"就是错的）。
//   2. **必备表述**：`docs/manual.md`、`store-listing.md`、`store-data-usage-form.md`
//      必须写明"读取所有网站"——D2=(b) 的全部意思就是把这句实话写出来。
//   3. **权限双向对齐**：`store-listing.md` §2 的权限理由表 ↔ `src/manifest.json`。
//      manifest 里每一项都要在文档里有理由；文档里每一行都要在 manifest 里存在
//      （文档列了已删除的字段 = 反向漂移，同样是矛盾）。
//   4. **口径唯一**：`store-listing.md` 的表格行数必须等于"需要理由的权限项数"，
//      多一行少一行都说明有人在某一侧悄悄加/删了东西。
//
// 白名单（两类，都写明理由）：
//   - `docs/superpowers/`：历史计划与规格存档。它们记录的是**当时**的决策与当时的代码注释，
//     改它们等于篡改记录；对外文案不看这里。
//   - "变更记录 / 更新记录 / 修订记录 / CHANGELOG"标题下的段落：变更记录的本职就是引用
//     旧说法（"原来是这么写的，现在改成……"），要求它不许出现旧说法等于禁止记录变更。
//
// 用法：`node scripts/check-claims.mjs`（退出码 0 = 0 处矛盾，1 = 有矛盾）。
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = join(ROOT, 'src', 'manifest.json');
const LISTING = join(ROOT, 'docs', 'compliance', 'store-listing.md');

/** 禁词：三句都宣称"不需要站点访问"，而静态 `content_scripts` 在 http/https 全站注入。 */
const FORBIDDEN = [/不请求任何站点访问权/, /零站点权限/, /不请求站点访问/];

/** 必备表述：D2=(b) 之后必须写出来的实话。 */
const REQUIRED_PHRASE = '读取所有网站';
const REQUIRED_FILES = [
  'docs/manual.md',
  'docs/compliance/store-listing.md',
  'docs/compliance/store-data-usage-form.md',
];

/** 历史存档：记录当时的决策，不是对外承诺（见文件头）。 */
const PATH_WHITELIST = ['docs/superpowers/'];

/** 变更记录标题：这里允许引用旧说法。 */
const SECTION_WHITELIST = /变更记录|更新记录|修订记录|CHANGELOG/i;

const violations = [];
const checks = [];

function fail(where, message) {
  violations.push({ where, message });
}

function readText(abs) {
  return readFileSync(abs, 'utf8');
}

// ---------------------------------------------------------------------------
// 1. 禁词扫描
// ---------------------------------------------------------------------------

/** 收集扫描目标：仓库根的 README.md，加上 docs 目录下全部 .md（递归）。 */
function collectTargets() {
  const out = [join(ROOT, 'README.md')];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else if (name.endsWith('.md')) out.push(abs);
    }
  };
  walk(join(ROOT, 'docs'));
  return out;
}

/**
 * 逐行扫禁词，跳过白名单（见文件头）。
 *
 * 按标题层级维护"当前是否在变更记录段落里"：遇到 `#` 标题时比较层级，同级或更高级
 * 就退出白名单段。
 */
function scanForbidden(abs) {
  const rel = relative(ROOT, abs).split('\\').join('/');
  if (PATH_WHITELIST.some((prefix) => rel.startsWith(prefix))) return 0;
  let whitelistedDepth = Number.POSITIVE_INFINITY;
  let hits = 0;
  readText(abs)
    .split('\n')
    .forEach((line, index) => {
      const heading = /^(#{1,6})\s+(.*)$/.exec(line);
      if (heading !== null) {
        const depth = heading[1].length;
        if (depth <= whitelistedDepth) whitelistedDepth = Number.POSITIVE_INFINITY;
        if (SECTION_WHITELIST.test(heading[2])) whitelistedDepth = depth;
        return;
      }
      if (whitelistedDepth !== Number.POSITIVE_INFINITY) return;
      for (const pattern of FORBIDDEN) {
        if (!pattern.test(line)) continue;
        fail(`${rel}:${index + 1}`, `出现与 manifest 矛盾的权限断言「${line.trim()}」`);
        hits += 1;
        break;
      }
    });
  return hits;
}

// ---------------------------------------------------------------------------
// 2. 必备表述
// ---------------------------------------------------------------------------

function checkRequiredPhrases() {
  for (const rel of REQUIRED_FILES) {
    const abs = join(ROOT, rel);
    let text;
    try {
      text = readText(abs);
    } catch {
      fail(rel, '文件不存在（D2=(b) 的口径必须落在文件里，不是只在对话里）');
      continue;
    }
    if (!text.includes(REQUIRED_PHRASE)) {
      fail(rel, `缺少必备表述「${REQUIRED_PHRASE}」（静态全站注入必须如实写明）`);
    }
  }
}

// ---------------------------------------------------------------------------
// 3 / 4. 权限双向对齐
// ---------------------------------------------------------------------------

/** §2 权限理由表的行；表外的段落（例如"已删除"的说明）不算权限项。 */
function permissionRows(text) {
  const start = text.indexOf('## 2.');
  const end = text.indexOf('## 3.');
  if (start < 0 || end < start) return [];
  const rows = [];
  for (const line of text.slice(start, end).split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    // `| # | 权限项 | ... |` 分割后首尾是空串：cells[2] 是「权限项」。
    const item = cells[2] ?? '';
    if (item.length === 0 || item === '权限项' || /^-+$/.test(item)) continue;
    rows.push({ line: line.trim(), item });
  }
  return rows;
}

/** 一行理由里点到的权限标识（反引号里的裸标识符）。 */
function identifiersIn(item) {
  return [...item.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)].map((match) => match[1]);
}

function checkPermissionAlignment(manifest, listingText) {
  const rows = permissionRows(listingText);
  const rowsText = rows.map((row) => row.line).join('\n');
  const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  const optional = manifest.optional_host_permissions;
  const hostPermissions = Array.isArray(manifest.host_permissions) ? manifest.host_permissions : [];
  const contentScripts = Array.isArray(manifest.content_scripts) ? manifest.content_scripts : [];

  // --- manifest → 文档：每一项都得有理由 ---
  for (const name of permissions) {
    const listed = rows.some((row) => identifiersIn(row.item).includes(name));
    if (!listed) fail('docs/compliance/store-listing.md §2', `manifest 声明了 \`${name}\`，文档里没有对应理由行`);
  }
  if (contentScripts.length > 0) {
    const listed = rows.some((row) => row.item.includes('content_scripts'));
    if (!listed) {
      fail('docs/compliance/store-listing.md §2', 'manifest 有静态 `content_scripts`（全站注入），文档里没有对应理由行');
    }
  }
  if (optional !== undefined) {
    const listed = rows.some((row) => row.item.includes('optional_host_permissions'));
    if (!listed) {
      fail('docs/compliance/store-listing.md §2', 'manifest 仍有 `optional_host_permissions`，文档里没有对应理由行');
    }
  }
  for (const origin of hostPermissions) {
    if (!rowsText.includes(origin)) {
      fail('docs/compliance/store-listing.md §2', `manifest 的 host_permissions 里有 \`${origin}\`，文档没提`);
    }
  }

  // --- 文档 → manifest：每一行都得真的存在 ---
  for (const row of rows) {
    for (const name of identifiersIn(row.item)) {
      if (permissions.includes(name)) continue;
      if (name === 'optional_host_permissions') {
        if (optional === undefined) {
          fail(
            'docs/compliance/store-listing.md §2',
            `文档仍把 \`optional_host_permissions\` 当权限项列出，但 manifest 里已删除（D2=(b)）`,
          );
        }
        continue;
      }
      if (name === 'content_scripts') {
        if (contentScripts.length === 0) {
          fail('docs/compliance/store-listing.md §2', '文档列了静态 `content_scripts`，但 manifest 里没有');
        }
        continue;
      }
      fail('docs/compliance/store-listing.md §2', `文档列了 \`${name}\`，但 manifest 里没有这项权限`);
    }
    if (row.item.includes('content_scripts') && contentScripts.length === 0) {
      fail('docs/compliance/store-listing.md §2', '文档列了静态 `content_scripts`，但 manifest 里没有');
    }
  }

  // --- 行数：需要理由的项 = permissions[] + content_scripts（若有）+ optional（若有）---
  const expected = permissions.length + (contentScripts.length > 0 ? 1 : 0) + (optional !== undefined ? 1 : 0);
  if (rows.length !== expected) {
    fail(
      'docs/compliance/store-listing.md §2',
      `理由表有 ${rows.length} 行，manifest 里需要理由的权限项有 ${expected} 项（多一行或少一行都是漂移）`,
    );
  }
  return { rows: rows.length, expected, permissions: permissions.length };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const targets = collectTargets();
let forbiddenHits = 0;
for (const abs of targets) forbiddenHits += scanForbidden(abs);
checks.push(`禁词扫描：${targets.length} 个文件（README.md + docs/**/*.md），命中 ${forbiddenHits} 处`);

checkRequiredPhrases();
checks.push(`必备表述「${REQUIRED_PHRASE}」：${REQUIRED_FILES.length} 个文件`);

let manifest;
let listingText;
try {
  manifest = JSON.parse(readText(MANIFEST));
} catch (raw) {
  fail('src/manifest.json', `读不出来：${raw instanceof Error ? raw.message : raw}`);
}
try {
  listingText = readText(LISTING);
} catch {
  fail('docs/compliance/store-listing.md', '文件不存在');
}
if (manifest !== undefined && listingText !== undefined) {
  const stats = checkPermissionAlignment(manifest, listingText);
  checks.push(
    `权限对齐：manifest 里 permissions=${stats.permissions} 项，需要理由的项 ${stats.expected}，文档表格 ${stats.rows} 行`,
  );
}

if (violations.length === 0) {
  for (const line of checks) console.log(`  ✓ ${line}`);
  console.log('check-claims: 0 处矛盾');
  process.exit(0);
}

for (const line of checks) console.log(`  · ${line}`);
console.error(`check-claims: ${violations.length} 处矛盾`);
for (const { where, message } of violations) console.error(`  ✗ ${where} —— ${message}`);
process.exit(1);
