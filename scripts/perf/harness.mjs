// 性能量具台架（T3a）：拉起本地假引擎 + 一个**独立临时 profile** 的 Chrome（不碰用户日常配置），
// 用 CDP 驱动它。所有产物都在系统临时目录，跑完即弃。
//
// 与 `.qa/harness.mjs` 的关系：本文件自它抽出（同一套「独立 profile + mock 引擎 + CDP」），
// **既有行为一字未改**——端口相同、参数相同、env 变量相同、loadUnpacked 相同的 CDP 路径。
// 差别只有三处路径与一个 profile 目录名，理由写在各自旁边：
//   1. `REPO` 由 `scripts/perf/` 上溯两级（`.qa/` 只需一级）；
//   2. `startMock()` 指向**唯一实现** `scripts/qa/mock-engine.mjs`，不再走 `.qa/` 的 shim；
//   3. `PROFILE_DIR` 用独立名字 `translens-perf-profile`——`.qa` 与 perf 两套台架可以同时在跑，
//      共用同一个目录会互删 profile（`startChrome` 默认先 `rm -rf`）。历史读数因此仍可比：
//      端口、窗口尺寸、启动参数都没动，profile 只是个空壳。
//
// 为什么 perf 不直接 import `.qa/harness.mjs`：那会把量具钉在 `.qa` 的目录深度与 shim 上，
// 而 T3b/CI 需要的是「不依赖 .qa 当前摆放位置」的一条入口。

import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Cdp, sleep } from '../../.qa/cdp.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const PORT = { engine: 8787, cdp: 9333 };
export const PROFILE_DIR = join(tmpdir(), 'translens-perf-profile');
export const PERF_DIST = join(tmpdir(), 'translens-perf-dist');
export const FIXTURE_BASE = `http://127.0.0.1:${PORT.engine}/fixture`;
export const ENGINE_ORIGIN = `http://127.0.0.1:${PORT.engine}/*`;

const CHROME =
  process.env.JY_QA_BROWSER ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

/**
 * 加载目录：在**调用时**读环境变量，这样脚本可以先设值再启动。
 * JY_QA_DIST=<路径> 指定要加载的目录；JY_QA_DIST=none 表示什么都不加载（纯浏览器对照）。
 */
export function loadDir() {
  const v = process.env.JY_QA_DIST;
  if (v === 'none') return null;
  return v ?? join(REPO, 'dist');
}

function run(cmd, args) {
  return spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false });
}

/**
 * 逐层复制目录。
 *
 * 为什么不用 `fs.cpSync`：本机（Node 22.22.2 / win32）对**非 ASCII 源路径**
 * （例如含中文的仓库路径）调 `cpSync(..., {recursive:true})` 会让进程**静默死亡**，
 * 退出码 127、没有任何输出——量具看上去"什么都没做"，实际是被这类路径问题干掉了。
 * `readdirSync` / `copyFileSync` 在同一条路径上正常，所以自己走一层递归。
 */
function copyTree(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, e.name);
    const d = join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d);
    else if (e.isFile()) copyFileSync(s, d);
  }
}

/**
 * 产出「预授权」构建到系统临时目录，供无人值守台架加载。
 *
 * 为什么不靠 `chrome.permissions.request`：它要求**可交互**的用户手势。CDP 的
 * `Runtime.evaluate{userGesture:true}` 偶尔能过，但同一台机器上第二次起就会挂起等真的点击
 * （实测挂满 20s 以上），量具因此变成"看运气"。
 *
 * 做法与 `.qa/make-hostperm-dist.mjs` 逐字同源：把假引擎 origin 从 `optional_host_permissions`
 * 挪进 `host_permissions`，**扩展的 JS 一字节不改**，运行时路径与真产物完全一致
 * （`assertHostAccess()` 之后的分支一模一样），差别只有 manifest 里的权限声明位置。
 * 这条差别写进 `env.build.manifestPreset`，不藏着。
 */
export function prepareDist() {
  const src = loadDir();
  if (!src) return null;
  rmSync(PERF_DIST, { recursive: true, force: true });
  copyTree(src, PERF_DIST);
  const manifestPath = join(PERF_DIST, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.host_permissions = [...new Set([...(manifest.host_permissions ?? []), ENGINE_ORIGIN])];
  manifest.optional_host_permissions = (manifest.optional_host_permissions ?? []).filter(
    (p) => p !== ENGINE_ORIGIN,
  );
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return PERF_DIST;
}

export function cleanupDist() {
  rmSync(PERF_DIST, { recursive: true, force: true });
}

export async function startMock() {
  const child = run(process.execPath, [join(REPO, 'scripts', 'qa', 'mock-engine.mjs'), String(PORT.engine)]);
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(`[mock] ${d}`));
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT.engine}/__ctl`);
      if (res.ok) return child;
    } catch {}
    await sleep(120);
  }
  throw new Error('假引擎起不来');
}

export async function startChrome(extraLoadDirs = []) {
  // JY_QA_KEEP=1 时保留临时 profile：里面存着一次性人工点出来的宿主授权与已配好的档案，
  // 保住它 = 之后每轮全自动。
  if (process.env.JY_QA_KEEP !== '1') await rm(PROFILE_DIR, { recursive: true, force: true }).catch(() => {});
  const loadArg = [loadDir(), ...extraLoadDirs].filter(Boolean).join(',');
  if (!loadArg) throw new Error('没有指定要加载的扩展目录');
  console.error('[harness] --load-extension =', loadArg);
  const child = run(CHROME, [
    `--user-data-dir=${PROFILE_DIR}`,
    `--load-extension=${loadArg}`,
    `--remote-debugging-port=${PORT.cdp}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-crash-restore-bubble',
    '--disable-features=Translate,MediaRouter',
    '--window-size=1400,980',
    '--window-position=40,40',
    'about:blank',
  ]);
  // stdout/stderr 都接住：stdout 不接会被管道写满而卡住 Chrome，接住了也**不能进 stdout**
  // （collect 在没有 --out 时把 JSON 写 stdout，混进一行日志就不是 JSON 了）。
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(`[chrome] ${d}`));
  const cdp = await Cdp.connect(PORT.cdp);
  return { child, cdp };
}

/**
 * Chrome 137 起品牌版（stable / Edge）忽略 `--load-extension`，只能用 CDP 的
 * `Extensions.loadUnpacked` 在运行时挂载。返回扩展 id。
 * 只对**本进程用 --remote-debugging-port 起的这个 Chrome** 生效，profile 删掉即无痕。
 */
export async function loadUnpacked(cdp, dir) {
  const { id } = await cdp.send('Extensions.loadUnpacked', { path: dir });
  return id;
}

/** MV3 的 service worker 目标 URL 形如 chrome-extension://<id>/service_worker.js */
export async function extensionId(cdp) {
  for (let i = 0; i < 60; i += 1) {
    const targets = await cdp.targets();
    const sw = targets.find((t) => t.type === 'service_worker' && /chrome-extension:\/\//.test(t.url));
    if (sw) return new URL(sw.url).host;
    await sleep(250);
  }
  return null;
}

export async function kill(child) {
  if (!child || child.killed) return;
  await new Promise((resolve) => {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    killer.on('exit', resolve);
    setTimeout(() => {
      child.kill();
      resolve();
    }, 4000);
  });
}

export { Cdp, sleep, REPO };
