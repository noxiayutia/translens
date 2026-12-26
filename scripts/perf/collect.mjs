#!/usr/bin/env node
// T3a 性能量具（采集端）：**只采集、只断言、不判定门禁**。
//
// 门禁阈值（`docs/reviews/2026-10-24-translens-p0-issues-applied.md` §5.3）归 T3b / CI；
// 这里只把「读了什么、断言是否成立」如实写进 JSON，供 T2 真机验收与 T3b 基线消费。
//
// 用法：
//   node scripts/perf/collect.mjs [--pages=all|name[,name]] [--runs=<n>] [--idle=<s>]
//                                 [--probe=<longtask|stylesheets|hosts|ctl|script>]...
//                                 [--assert=<idle|mount|none>] [--offline] [--out=<json>]
//
// 参数语义：
//   --pages    `all` = 8 个本地开工档页；也可以写单页名或逗号分隔的多个名字。
//   --runs     每页重复次数；每次重开标签页、清翻译缓存、重置假引擎计数器。
//   --idle     >0 时**不翻译**，只量「未翻译页静置 N 秒」的开销（对应 T2 验收 1 的口径）。
//   --probe    附加探针，可重复；不传就只出 10 个基准字段。
//   --assert   `idle` = 静置窗口内无 >100ms 长任务且 ScriptDuration ≤10ms/60s；
//              `mount` = 翻译窗口内无 >100ms 长任务；`none` = 不断言。
//   --offline  CDP `Fetch` 拦截：非 127.0.0.1 的请求直接判失败并记录（并统计 `Network.requestWillBeSent`）。
//   --out      落盘路径（含不存在的目录会自动建）。不传则 JSON 打到 stdout，进度一律走 stderr。
//   --noise    给这轮读数打噪声档（默认 `unset`）——`high` 的读数按 T3a 验收 4 / T3b 验收 2 不参与门禁。
//
// 读数口径（写在这里，是因为同一串数字换个口径就不是同一件事）：
//   · loadMs / dclMs —— 导航时序 `loadEventEnd` / `domContentLoadedEventEnd`（相对 navigationStart）。
//   · lcpMs          —— LCP 条目的 `startTime`；页面没产生 LCP 时为 null。
//   · longTasks      —— PerformanceObserver `longtask`（>50ms）在**被测窗口内**的条数。
//   · tbtMs          —— 上述长任务的 Σ(max(0, duration−50))，非标准 TBT（不含 TTI 上界），只做同法对比。
//   · ttftMs         —— 页内 `performance.now()` 打点（触发翻译）→ 第一个 `jy-translation` 宿主出现。
//                       含一次 CDP 往返（≈5–20ms），绝对值不跨机器比较。
//   · convergeMs     —— 触发 → 内容脚本对 `translate-page` 的响应落点（`translatePage()` 全部收尾）。
//                       页面本就没有可译内容时（中文页）为 null，不编一个"1 秒"出来。
//   · scriptDurationMs —— `Performance.getMetrics` 的 ScriptDuration 在**被测窗口内**的增量。
//   · heapContentMB / heapSwMB —— 页面 / service worker 的 `Runtime.getHeapUsage.usedSize`。
//
// 为什么播种设置直写存储、不走设置页 UI：UI 是**被测对象**，拿它当量具的依赖，任何一次界面改版
// 都会让读数变成"跑不起来"。宿主权限也不在运行时申请——`chrome.permissions.request` 需要可交互的
// 用户手势，无人值守时会挂住；改用与 `.qa/make-hostperm-dist.mjs` 同源的预授权 manifest 副本
// （JS 一字节不改），代价是 `env.build.manifestPreset` 必须如实标 true。

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import {
  startMock,
  startChrome,
  loadUnpacked,
  prepareDist,
  cleanupDist,
  kill,
  loadDir,
  sleep,
  FIXTURE_BASE,
  PROFILE_DIR,
  PORT,
  REPO,
} from './harness.mjs';

const POLL_MS = 100;
const SETTLE_MS = 300;
const MAX_TRANSLATE_MS = 180_000;

/**
 * 页集：**唯一来源是 `scripts/perf/pages.json`**，不在这里另写一份清单
 * （两份清单必然有一次会漂，而漂的是"量具量了哪几页"这种事后看不出来的东西）。
 *
 * 开工档 9 个本地页（`.qa/fixture/`，`kind: "local"`）；完成档的快照页（源 URL、抓取日期、
 * 元素数）需授权（§F 第 1 条），未签前不在页集里。
 *
 * `desc` 进采集输出的 `kind` 字段（本文件出现之前那一版常量就是这个语义——
 * 它是"页型描述"，不是分类；分类落在 `source` 上，将来按 local / snapshot 分流要用）。
 */
const PAGES = loadPages();

function loadPages() {
  const file = join(REPO, 'scripts', 'perf', 'pages.json');
  const spec = JSON.parse(readFileSync(file, 'utf8'));
  return spec.pages.map((entry) => ({
    name: entry.name,
    kind: entry.desc,
    source: entry.kind,
    url: entry.kind === 'local' ? `${FIXTURE_BASE}/${entry.name}.html` : entry.url,
  }));
}

const ENGINE_ORIGIN = 'http://127.0.0.1:8787/*';
const ENGINE_BASE = 'http://127.0.0.1:8787/v1';
const SOURCE_DIST = loadDir();

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------

function die(msg) {
  console.error(`collect: ${msg}`);
  process.exit(2);
}

function parseArgs(argv) {
  const o = { pages: 'all', runs: 1, idle: 0, probes: [], assert: 'none', offline: false, out: null, noise: 'unset' };
  for (const a of argv) {
    if (a === '--offline') o.offline = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else {
      const m = /^--([a-z]+)=(.*)$/.exec(a);
      if (!m) die(`无法识别的参数：${a}（--help 看用法）`);
      const [, k, v] = m;
      if (k === 'pages') o.pages = v;
      else if (k === 'runs') o.runs = Number(v);
      else if (k === 'idle') o.idle = Number(v);
      else if (k === 'probe') o.probes.push(...v.split(',').map((s) => s.trim()).filter(Boolean));
      else if (k === 'assert') o.assert = v;
      else if (k === 'out') o.out = v;
      else if (k === 'noise') o.noise = v;
      else die(`未知选项 --${k}`);
    }
  }
  if (!Number.isFinite(o.runs) || o.runs < 1) die('--runs 必须是 ≥1 的整数');
  if (!Number.isFinite(o.idle) || o.idle < 0) die('--idle 必须是 ≥0 的秒数');
  if (!['idle', 'mount', 'none'].includes(o.assert)) die('--assert 只能是 idle / mount / none');
  const okProbes = ['longtask', 'stylesheets', 'hosts', 'ctl', 'script'];
  for (const p of o.probes) if (!okProbes.includes(p)) die(`未知探针 ${p}（可选 ${okProbes.join(' / ')}）`);
  if (o.assert === 'idle' && o.idle === 0) o.idle = 60; // 静置断言没给窗口 ⇒ 用门禁表的 60s
  if (o.idle > 0 && o.assert === 'mount') die('--idle（不翻译）与 --assert=mount（翻译窗口）互斥');
  return o;
}

function pickPages(spec) {
  if (spec === 'all') return PAGES;
  const names = spec.split(',').map((s) => s.trim()).filter(Boolean);
  const picked = [];
  for (const n of names) {
    const p = PAGES.find((x) => x.name === n);
    if (!p) die(`未知页面 ${n}（可选 ${PAGES.map((x) => x.name).join(' / ')}；完成档 4 页未建）`);
    picked.push(p);
  }
  return picked;
}

// ---------------------------------------------------------------------------
// 页内探针（在每个新文档的最早时机注入）
// ---------------------------------------------------------------------------

const PROBE_SRC = `(() => {
  const p = { triggerAt: 0, firstHostAt: 0, lcp: 0, fcp: 0, longTasks: [] };
  Object.defineProperty(window, '__tlPerf', { value: p, configurable: true });
  const observe = (type, fn, extra) => {
    try {
      const o = new PerformanceObserver((list) => { for (const e of list.getEntries()) fn(e); });
      o.observe(Object.assign({ type: type, buffered: true }, extra || {}));
    } catch (e) { /* 该类型不支持时静默：少一个读数好过整轮红 */ }
  };
  observe('largest-contentful-paint', (e) => { if (e.startTime > p.lcp) p.lcp = e.startTime; });
  observe('paint', (e) => { if (e.name === 'first-contentful-paint') p.fcp = e.startTime; });
  observe('longtask', (e) => { p.longTasks.push({ start: e.startTime, duration: e.duration, name: e.name }); });
  try {
    new MutationObserver(() => {
      if (!p.firstHostAt && document.querySelector('jy-translation')) p.firstHostAt = performance.now();
    }).observe(document, { childList: true, subtree: true });
  } catch (e) {}
})();`;

const READ_STATE = `(() => {
  const p = window.__tlPerf || {};
  const hosts = document.querySelectorAll('jy-translation');
  let pending = 0, errored = 0, shadowRoots = 0, shadowStyles = 0;
  for (const h of hosts) {
    const r = h.shadowRoot;
    if (!r) continue;
    shadowRoots += 1;
    if (r.querySelector('.jy-pending')) pending += 1;
    if (r.querySelector('.jy-error')) errored += 1;
    shadowStyles += r.querySelectorAll('style').length;
  }
  return {
    hosts: hosts.length, pending: pending, errored: errored,
    shadowRoots: shadowRoots, shadowStyles: shadowStyles,
    firstHostAt: p.firstHostAt || null, now: performance.now(),
  };
})()`;

const READ_STATIC = `(() => {
  const p = window.__tlPerf || { longTasks: [], lcp: 0 };
  const nav = performance.getEntriesByType('navigation')[0] || {};
  return {
    elements: document.querySelectorAll('*').length,
    styles: document.querySelectorAll('style').length,
    loadMs: nav.loadEventEnd || performance.now(),
    dclMs: nav.domContentLoadedEventEnd || null,
    lcpMs: p.lcp || null,
    fcpMs: p.fcp || null,
    longTasks: (p.longTasks || []).slice(),
    now: performance.now(),
  };
})()`;

// ---------------------------------------------------------------------------
// 读数小工具
// ---------------------------------------------------------------------------

const round = (v, d = 1) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(d)) : null);

function windowLongTasks(tasks, from, to) {
  return tasks.filter((t) => t.start >= from - 1 && t.start <= to + 1);
}

function tbtOf(tasks) {
  let tbt = 0;
  for (const t of tasks) tbt += Math.max(0, t.duration - 50);
  return tbt;
}

function maxOf(tasks) {
  let m = 0;
  for (const t of tasks) if (t.duration > m) m = t.duration;
  return m;
}

function hostOf(u) {
  try {
    const url = new URL(u);
    if (['data', 'blob', 'about', 'chrome-extension', 'chrome', 'devtools'].includes(url.protocol.replace(':', ''))) return null;
    return url.hostname;
  } catch {
    return null;
  }
}

function isLoopback(u) {
  const h = hostOf(u);
  if (h === null) return true; // 非网络协议：不构成"外网请求"
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
}

/** 外部 URL 的 host 清单（非网络协议与回环地址不算）。 */
function externalHosts(urls) {
  const out = [];
  for (const u of urls) {
    if (isLoopback(u)) continue;
    const h = hostOf(u);
    if (h && !out.includes(h)) out.push(h);
  }
  return out;
}

function withTimeout(promise, ms) {
  return Promise.race([promise, sleep(ms).then(() => null)]);
}

/** 端口上有没有人监听。0=空、1=占用。 */
function portBusy(port) {
  return new Promise((resolve) => {
    const sock = connect({ port, host: '127.0.0.1' });
    const done = (v) => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(400, () => done(true));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/**
 * 起跑前确认 8787/9333 是空的。
 *
 * 为什么值得单独写一段：这两个端口都**不带身份**。上一个进程没退干净的假引擎会让
 * `startMock` 连到别人的 `/__ctl`（计数器永远是 0），没退干净的 Chrome 会让 CDP 挂到
 * 上一个浏览器上（读了半截的页面）。两种都会产出"看起来正常"的读数，正是
 * `docs/qa/2026-09-24-measurement-traps.md` 那一类失效。
 */
async function assertPortsFree() {
  const busy = [];
  for (const p of [8787, 9333]) if (await portBusy(p)) busy.push(p);
  if (busy.length) {
    throw new Error(
      `端口 ${busy.join(' / ')} 已被占用（上次的 Chrome / 假引擎没退干净？）——` +
        `量具拒绝在别人的进程上读数，先执行：taskkill /F /IM chrome.exe /T（或等几秒重跑）`,
    );
  }
}

async function waitPortsFree(timeoutMs = 10_000) {
  const t = Date.now();
  while (Date.now() - t < timeoutMs) {
    if (!(await portBusy(8787)) && !(await portBusy(9333))) return true;
    await sleep(300);
  }
  return false;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const opt = parseArgs(process.argv.slice(2));

if (opt.help) {
  console.log(`用法：node scripts/perf/collect.mjs [选项]

  --pages=all|<name>[,<name>]   all = 8 个本地开工档页
  --runs=<n>                    每页重复次数（默认 1）
  --idle=<s>                    >0 时不翻译，量静置开销（--assert=idle 未给窗口时默认 60）
  --probe=<p>[,<p>]             longtask | stylesheets | hosts | ctl | script（可重复）
  --assert=idle|mount|none      默认 none
  --offline                     非 127.0.0.1 请求一律拦截并记录
  --out=<json>                  落盘路径
  --noise=<label>               给这轮读数打噪声档（默认 unset；high 不参与门禁）
`);
  process.exit(0);
}

const pages = pickPages(opt.pages);
const useIdle = opt.idle > 0;

function gitInfo() {
  const sha = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO, encoding: 'utf8' });
  const st = spawnSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' });
  return {
    sha: sha.status === 0 ? sha.stdout.trim() : 'unknown',
    dirty: st.status === 0 ? st.stdout.trim().length > 0 : null,
  };
}

async function chromeVersion() {
  try {
    const info = await (await fetch(`http://127.0.0.1:${PORT.cdp}/json/version`)).json();
    return info.Browser ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

const startedAt = new Date().toISOString();
try {
  await assertPortsFree();
} catch (e) {
  console.error(`collect: ${e.message}`);
  process.exit(2);
}
const mock = await startMock();
let browser = null;
let cdp = null;
let optSid = null;
let extId = null;
let swSid = null;

// 网络落账：页面会话与 SW 会话都要（外网请求可能由后台发出，只看页面会漏）。
const netBySession = new Map();
const blocked = [];

async function cleanup() {
  try {
    if (cdp) await cdp.send('Browser.close').catch(() => {});
  } catch {}
  await sleep(1200);
  await kill(browser);
  await kill(mock);
  // 退出前确认两个端口真的空了：下一轮（或 T3b 的连跑）能不能读到干净的环境，取决于这里。
  const freed = await waitPortsFree(8000);
  if (!freed) console.error('collect: 警告 —— 8787/9333 仍未释放，下一轮可能连到旧进程');
  if (process.env.JY_QA_KEEP !== '1') {
    try {
      rmSync(PROFILE_DIR, { recursive: true, force: true });
    } catch {}
    cleanupDist();
  }
}

try {
  // 预授权构建（manifest 里把假引擎 origin 挪进必选 host 权限；JS 一字节不改）。
  const perfDist = prepareDist();
  if (perfDist) process.env.JY_QA_DIST = perfDist;
  ({ child: browser, cdp } = await startChrome());
  extId = await loadUnpacked(cdp, loadDir());

  cdp.onEvent((msg) => {
    if (msg.method === 'Network.requestWillBeSent' && netBySession.has(msg.sessionId)) {
      netBySession.get(msg.sessionId).push(msg.params.request.url);
      return;
    }
    if (msg.method === 'Fetch.requestPaused') {
      const { requestId, request } = msg.params;
      const local = isLoopback(request.url);
      const p = local
        ? cdp.send('Fetch.continueRequest', { requestId }, msg.sessionId)
        : cdp.send('Fetch.failRequest', { requestId, errorReason: 'InternetDisconnected' }, msg.sessionId);
      p.catch(() => {});
      if (!local) blocked.push(request.url);
    }
  });

  const og = await cdp.openTab(`chrome-extension://${extId}/options/options.html`);
  optSid = og.sessionId;
  await sleep(900);

  // 播种：宿主权限来自预授权 manifest（必选权限，装即生效），这里只复核 + 直写设置。
  // 不走 `chrome.permissions.request`：它要可交互的用户手势，无人值守时会挂住（见 harness 的说明）。
  const seedExpr = `(async () => {
    const origin = ${JSON.stringify(ENGINE_ORIGIN)};
    const has = await chrome.permissions.contains({ origins: [origin] });
    const key = 'jinyi:settings';
    const cur = (await chrome.storage.local.get(key))[key] ?? {};
    const profile = {
      id: 'perf-mock', label: 'Perf Mock', kind: 'openai-compat',
      baseUrl: ${JSON.stringify(ENGINE_BASE)},
      models: ['mock-mini'], activeModel: 'mock-mini', apiKey: 'mock-key',
    };
    const next = Object.assign({}, cur, {
      version: cur.version ?? 6,
      engineId: 'perf-mock',
      profiles: [profile],
      targetLang: 'zh-Hans',
      sourceLang: 'auto',
      displayMode: 'translated-only',
    });
    await chrome.storage.local.set({ [key]: next });
    return JSON.stringify({ has: has, version: next.version });
  })()`;
  const seedRes = await withTimeout(
    cdp.send(
      'Runtime.evaluate',
      { expression: seedExpr, returnByValue: true, awaitPromise: true, userGesture: true },
      optSid,
    ),
    20000,
  );
  if (!seedRes) throw new Error('播种设置超时（20s）——设置页的 Runtime.evaluate 没回来');
  const seed = JSON.parse(seedRes.result?.value ?? '{}');
  if (seed.has !== true) throw new Error('预授权 manifest 没生效（host_permissions 里没有假引擎 origin）——所有请求都会伪装成 NETWORK 错');

  const env = {
    tool: 'scripts/perf/collect.mjs',
    chrome: await chromeVersion(),
    build: {
      dist: loadDir(),
      sourceDist: SOURCE_DIST,
      manifestPreset: Boolean(perfDist),
      ...gitInfo(),
    },
    network: 'loopback（无带宽/延迟模拟）',
    // 假引擎自 T3a 起关了 Nagle（见 scripts/qa/mock-engine.mjs 的注释）：负载页的
    // load/dcl 因此比旧台架低约 40ms，跨版本比读数时必须先看这一行。
    nagle: 'off',
    // 人为标注的噪声档：`--noise=high` 的读数按 T3a 验收 4 / T3b 验收 2 不参与门禁。
    noise: opt.noise,
    cpuMultiplier: 1,
    viewport: '1400x980（--window-size，非 CDP 覆盖）',
    offline: opt.offline,
    idleSec: useIdle ? opt.idle : 0,
    probes: opt.probes,
    assert: opt.assert,
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    startedAt,
  };

  // --- 每轮复用的扩展侧动作 ------------------------------------------------

  async function clearCache() {
    await cdp.eval(
      optSid,
      `(async () => {
        for (const area of [chrome.storage.local, chrome.storage.session]) {
          const all = await area.get(null);
          const keys = Object.keys(all).filter((k) => k.startsWith('jt:'));
          if (keys.length) await area.remove(keys);
        }
        return 'ok';
      })()`,
    );
  }

  async function engineCtl(body) {
    const res = await fetch('http://127.0.0.1:8787/__ctl', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  async function engineStats() {
    return (await fetch('http://127.0.0.1:8787/__ctl')).json();
  }

  async function scriptMetrics(sid) {
    try {
      const { metrics } = await withTimeout(cdp.send('Performance.getMetrics', {}, sid), 3000);
      const m = new Map(metrics.map((x) => [x.name, x.value]));
      return {
        script: (m.get('ScriptDuration') ?? 0) * 1000,
        task: (m.get('TaskDuration') ?? 0) * 1000,
        layout: (m.get('LayoutDuration') ?? 0) * 1000,
      };
    } catch {
      return { script: null, task: null, layout: null };
    }
  }

  async function heapMB(sid) {
    try {
      const r = await withTimeout(cdp.send('Runtime.getHeapUsage', {}, sid), 3000);
      return r ? round(r.usedSize / 1048576, 2) : null;
    } catch {
      return null;
    }
  }

  /**
   * MV3 的 worker 会休眠：启动时挂上的会话过几轮就读不到了，`Runtime.getHeapUsage` 会一直挂着。
   * 所以每轮按需重挂一次；挂不上就返回 null（"没读到"必须与"读数是 0"分开）。
   */
  async function attachSwLive() {
    try {
      const targets = await withTimeout(cdp.targets(), 3000);
      if (!targets) return null;
      const sw = targets.find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
      if (!sw) return null;
      // 挂一个正在停机的 worker 会让 `Target.attachToTarget` 一直不返回（实测挂满 120s 的 CDP 超时，
      // 整轮读数作废）。所以这三步都各自限时：拿不到就当"没读到"，不拖垮整页。
      const r = await withTimeout(cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true }), 3000);
      if (!r) return null;
      if (swSid) netBySession.delete(swSid);
      swSid = r.sessionId;
      netBySession.set(swSid, []);
      await withTimeout(cdp.send('Network.enable', {}, swSid), 3000).catch(() => null);
      return swSid;
    } catch {
      return null;
    }
  }

  async function swHeapMB() {
    if (swSid) {
      const probe = await withTimeout(cdp.send('Runtime.getHeapUsage', {}, swSid), 1500).catch(() => null);
      if (probe) return round(probe.usedSize / 1048576, 2);
      swSid = null;
    }
    if (!(await attachSwLive())) return null;
    return await heapMB(swSid);
  }

  async function waitReady(sid, timeoutMs = 30_000) {
    const t = Date.now();
    while (Date.now() - t < timeoutMs) {
      const rs = await cdp.eval(sid, 'document.readyState').catch(() => null);
      if (rs === 'complete') return true;
      await sleep(100);
    }
    return false;
  }

  // --- 单页单轮 ------------------------------------------------------------

  let seq = 0;

  /** 每轮一个干净标签页：堆、翻译缓存、DOM 都不跨轮带进来（缓存另由 `clearCache()` 清）。 */
  async function openPageTab() {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    // **先激活再导航**：新标签页不一定是前台页，后台页会被节流——实测同一页的
    // DOMContentLoaded 会因此劈成 17ms / 60ms 两簇（差 40ms，正好是一次解析的量）。
    await cdp.send('Target.activateTarget', { targetId });
    await sleep(50);
    const s = await cdp.attach(targetId);
    const net = [];
    netBySession.set(s.sessionId, net);
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE_SRC }, s.sessionId);
    await cdp.send('Network.enable', {}, s.sessionId);
    await cdp.send('Performance.enable', {}, s.sessionId);
    if (opt.offline) await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, s.sessionId);
    return { targetId, sessionId: s.sessionId, net };
  }

  async function closePageTab(tab) {
    netBySession.delete(tab.sessionId);
    await cdp.send('Target.closeTarget', { targetId: tab.targetId }).catch(() => {});
  }

  async function runOne(page, runIndex) {
    seq += 1;
    const token = `perf${Date.now()}${seq}`;
    await clearCache();
    await engineCtl({ mode: 'ok', reset: true, delayMs: 0, allowConcurrent: 0 });

    const blockedBefore = blocked.length;
    const tab = await openPageTab();
    const { targetId, sessionId, net } = tab;

    try {
      await cdp.send('Page.navigate', { url: `${page.url}?token=${token}` }, sessionId);
      if (!(await waitReady(sessionId))) throw new Error(`${page.name}: 页面 30s 内没到 complete`);
      await cdp.send('Target.activateTarget', { targetId });
      await sleep(SETTLE_MS);

      const stat0 = await cdp.eval(sessionId, READ_STATIC);

      let sample;
      let windowTasks;
      let settle;

      if (useIdle) {
        const m0 = await scriptMetrics(sessionId);
        const t0 = stat0.now;
        await sleep(opt.idle * 1000);
        const stat1 = await cdp.eval(sessionId, READ_STATIC);
        const m1 = await scriptMetrics(sessionId);
        windowTasks = windowLongTasks(stat1.longTasks, t0, stat1.now);
        settle = 'idle';
        sample = {
          loadMs: round(stat1.loadMs),
          dclMs: round(stat1.dclMs),
          lcpMs: round(stat1.lcpMs),
          tbtMs: round(tbtOf(windowTasks)),
          longTasks: windowTasks.length,
          ttftMs: null,
          convergeMs: null,
          heapContentMB: await heapMB(sessionId),
          heapSwMB: await swHeapMB(),
          scriptDurationMs: m0.script == null || m1.script == null ? null : round(m1.script - m0.script),
          taskDurationMs: m0.task == null || m1.task == null ? null : round(m1.task - m0.task),
        };
        sample.__extra = { scriptPer60s: sample.scriptDurationMs == null ? null : round((sample.scriptDurationMs / opt.idle) * 60, 2), taskMs: m0.task == null ? null : round(m1.task - m0.task), layoutMs: m0.layout == null ? null : round(m1.layout - m0.layout) };
        sample.__stat = stat1;
      } else {
        const m0 = await scriptMetrics(sessionId);
        const triggerAt = await cdp.eval(
          sessionId,
          `(() => { window.__tlPerf.triggerAt = performance.now(); return window.__tlPerf.triggerAt; })()`,
        );
        // converge 由**扩展自己那支消息的落点**定义：`translatePage()` 全部收尾后
        // 内容脚本才 `sendResponse(currentState())`（`src/content/index.ts:1074-1081`）。
        // 用轮询猜"稳了没有"会引入 100ms 粒度 + 稳定窗口的常数与抖动；用这条响应，
        // 读到的是产品自己的"这一页翻完了"。
        await withTimeout(
          cdp.eval(
            optSid,
            `(async () => {
            globalThis.__perfRun = false;
            const tabs = await chrome.tabs.query({});
            const t = tabs.find((x) => (x.url ?? '').includes(${JSON.stringify(`token=${token}`)}));
            if (!t) return 'no-tab';
            const t0 = performance.now();
            chrome.tabs
              .sendMessage(t.id, { type: 'jinyi:translate-page' })
              .then((r) => { globalThis.__perfRun = { ok: true, at: performance.now() - t0, res: r }; })
              .catch((e) => { globalThis.__perfRun = { ok: false, at: performance.now() - t0, err: String(e) }; });
            return 'sent';
          })()`,
          ),
          15000,
        );
        // worker 此刻一定醒着（刚被内容脚本的消息唤起）：这时候挂会话，读到的才是"干过活"的堆。
        await attachSwLive();

        let ttft = null;
        let converge = null;
        let last = null;
        let settled = 'timeout';
        let runRes = null;
        const started = Date.now();
        while (Date.now() - started < MAX_TRANSLATE_MS) {
          await sleep(POLL_MS);
          const st = await cdp.eval(sessionId, READ_STATE);
          last = st;
          if (ttft == null && st.hosts > 0) ttft = (st.firstHostAt ?? st.now) - triggerAt;
          const run = await withTimeout(cdp.eval(optSid, `globalThis.__perfRun ?? false`), 5000);
          if (run && run !== false) {
            runRes = run;
            settled = run.ok ? ((run.res?.total ?? 0) === 0 ? 'no-content' : 'converged') : 'error';
            converge = settled === 'no-content' ? null : run.at;
            // 落点之后再读一次页面状态：`pending/errored` 要取"翻完之后"的，不是翻之前的。
            last = await cdp.eval(sessionId, READ_STATE);
            break;
          }
        }

        // 落点后再等 200ms：最后一批的收尾脚本（挂载/样式）有时落在消息响应之后，
        // 不等就会在"算进去 / 没算进去"之间抛硬币——2ms 量级的指标经不起这一下。
        await sleep(200);
        const stat1 = await cdp.eval(sessionId, READ_STATIC);
        const m1 = await scriptMetrics(sessionId);
        const endAt = stat1.now;
        windowTasks = windowLongTasks(stat1.longTasks, triggerAt, endAt);
        settle = settled;
        sample = {
          loadMs: round(stat1.loadMs),
          dclMs: round(stat1.dclMs),
          lcpMs: round(stat1.lcpMs),
          tbtMs: round(tbtOf(windowTasks)),
          longTasks: windowTasks.length,
          ttftMs: ttft == null ? null : round(ttft),
          convergeMs: converge == null ? null : round(converge),
          heapContentMB: await heapMB(sessionId),
          heapSwMB: await swHeapMB(),
          scriptDurationMs: m0.script == null || m1.script == null ? null : round(m1.script - m0.script),
          taskDurationMs: m0.task == null || m1.task == null ? null : round(m1.task - m0.task),
        };
        sample.__extra = { hosts: last?.hosts ?? null, pending: last?.pending ?? null, errored: last?.errored ?? null, fcpMs: round(stat1.fcpMs), taskMs: m0.task == null ? null : round(m1.task - m0.task), layoutMs: m0.layout == null ? null : round(m1.layout - m0.layout), total: runRes?.res?.total ?? null, done: runRes?.res?.done ?? null, failed: runRes?.res?.failed ?? null };
        sample.__stat = stat1;
      }

      const ctl = await engineStats();
      const probes = {};
      if (opt.probes.includes('longtask')) probes.longTasks = windowTasks.map((t) => ({ start: round(t.start), duration: round(t.duration) }));
      if (opt.probes.includes('stylesheets')) {
        probes.stylesheets = {
          documentBefore: stat0.styles,
          documentAfter: sample.__stat.styles,
          documentDelta: sample.__stat.styles - stat0.styles,
          shadowStylesAfter: (await cdp.eval(sessionId, READ_STATE)).shadowStyles,
        };
      }
      if (opt.probes.includes('hosts')) {
        const st = await cdp.eval(sessionId, READ_STATE);
        probes.hosts = { hosts: st.hosts, shadowRoots: st.shadowRoots, pending: st.pending, errored: st.errored };
      }
      if (opt.probes.includes('ctl')) probes.ctl = { requests: ctl.requests, segments: ctl.segments, chars: ctl.chars, rejected429: ctl.rejected429 };
      if (opt.probes.includes('script')) {
        probes.script = {
          scriptDurationMs: sample.scriptDurationMs,
          scriptPer60s: sample.__extra?.scriptPer60s ?? null,
          // 交叉核对：ScriptDuration 只认"页内脚本执行"，TaskDuration 还含布局/样式重算。
          // 两者差得离谱时（脚本近 0、任务上千 ms），说明成本落在样式/DOM 侧，不是没开销。
          taskDurationMs: sample.__extra?.taskMs ?? null,
          layoutDurationMs: sample.__extra?.layoutMs ?? null,
        };
      }

      const offHost = externalHosts(net);
      const network = { requests: net.length, offHost, blocked: blocked.length - blockedBefore };

      const sampleOut = {
        loadMs: sample.loadMs,
        dclMs: sample.dclMs,
        lcpMs: sample.lcpMs,
        tbtMs: sample.tbtMs,
        longTasks: sample.longTasks,
        ttftMs: sample.ttftMs,
        convergeMs: sample.convergeMs,
        heapContentMB: sample.heapContentMB,
        heapSwMB: sample.heapSwMB,
        scriptDurationMs: sample.scriptDurationMs,
        taskDurationMs: sample.taskDurationMs,
      };

      const asserts = [];
      if (opt.assert === 'mount') {
        const worst = maxOf(windowTasks);
        asserts.push({
          id: 'mount',
          pass: worst <= 100,
          detail: { maxLongTaskMs: round(worst), thresholdMs: 100, window: 'translate' },
        });
      }
      if (opt.assert === 'idle') {
        const per60 = sample.__extra.scriptPer60s;
        const worst = maxOf(windowTasks);
        asserts.push({
          id: 'idle',
          pass: (per60 == null ? false : per60 <= 10) && worst <= 100,
          detail: { scriptPer60s: per60, thresholdScriptPer60s: 10, maxLongTaskMs: round(worst), thresholdMs: 100, windowSec: opt.idle },
        });
      }

      return {
        page: page.name,
        kind: page.kind,
        url: page.url,
        run: runIndex,
        // `elements` 记**翻译前**的页内元素数：它描述的是页面本身的大小（T3b 的"5000+ 元素长页"口径），
        // 把宿主算进去会让同一个页面在 T2 前后读出不同的"元素数"，跨版本不可比。
        elements: stat0.elements,
        elementsAfter: sample.__stat.elements,
        settle,
        samples: [sampleOut],
        network,
        probes,
        asserts,
      };
    } finally {
      await closePageTab(tab);
    }
  }

  // --- 跑 ----------------------------------------------------------------

  const results = [];
  for (const page of pages) {
    const runs = [];
    let elements = null;
    let elementsAfter = null;
    const network = { requests: 0, offHost: [], blocked: 0 };
    let probes = {};
    const asserts = [];
    let settle = null;
    for (let i = 0; i < opt.runs; i += 1) {
      const r = await runOne(page, i + 1);
      runs.push(...r.samples);
      elements = r.elements;
      elementsAfter = r.elementsAfter;
      settle = r.settle;
      network.requests += r.network.requests;
      network.blocked += r.network.blocked;
      for (const h of r.network.offHost) if (!network.offHost.includes(h)) network.offHost.push(h);
      probes = r.probes; // 探针是诊断信息，留最后一轮；跨轮的只有 network / asserts 需要聚合
      asserts.push(...r.asserts);
      const sm = r.samples[0];
      // 进度打 stderr：stdout 留给 JSON（`--out` 省略时可以直接 `> x.json`）。
      console.error(
        `[${page.name}#${i + 1}] load=${sm.loadMs} dcl=${sm.dclMs} lcp=${sm.lcpMs} tbt=${sm.tbtMs} lt=${sm.longTasks} ttft=${sm.ttftMs} conv=${sm.convergeMs} heap=${sm.heapContentMB}/${sm.heapSwMB} script=${sm.scriptDurationMs} elements=${r.elements} settle=${r.settle}`,
      );
    }
    results.push({ page: page.name, kind: page.kind, url: page.url, elements, elementsAfter, settle, runs: opt.runs, samples: runs, network, probes, asserts });
  }

  const report = { env, runs: opt.runs, pages: results };
  if (results.length === 1) {
    // 单页时同时把该页提到顶层：T3a 验收 1 要求的形状是 `{ env, page, runs, samples[] }`。
    Object.assign(report, {
      page: results[0].page,
      elements: results[0].elements,
      elementsAfter: results[0].elementsAfter,
      settle: results[0].settle,
      samples: results[0].samples,
      network: results[0].network,
      probes: results[0].probes,
      asserts: results[0].asserts,
    });
  }

  if (opt.out) {
    mkdirSync(dirname(opt.out), { recursive: true });
    writeFileSync(opt.out, `${JSON.stringify(report, null, 1)}\n`);
    console.error(`collect: 写入 ${opt.out}`);
  } else {
    console.log(JSON.stringify(report, null, 1));
  }

  const offHostTotal = results.reduce((n, r) => n + r.network.offHost.length, 0);
  console.error(
    `collect: pages=${results.length} runs=${opt.runs} offline=${opt.offline} 外网请求=${offHostTotal} 拦截=${blocked.length} 断言=${opt.assert}`,
  );
  if (offHostTotal > 0) {
    console.error(`collect: 出现非 127.0.0.1 请求 —— ${JSON.stringify(results.flatMap((r) => r.network.offHost))}`);
    process.exitCode = 1;
  }
  for (const r of results) {
    for (const a of r.asserts) {
      if (!a.pass) {
        console.error(`collect: 断言 ${a.id} 不成立 @ ${r.page} —— ${JSON.stringify(a.detail)}`);
        process.exitCode = 1;
      }
    }
  }
} catch (e) {
  console.error(`collect: 失败 —— ${e?.stack ?? e}`);
  process.exitCode = 1;
} finally {
  await cleanup();
}
