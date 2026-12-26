// src/options/sections/cache.ts
//
// §3.7 缓存与请求：四个统计数字（条数 / 本地占用 / 上限 / 并发）、缓存上限、保留天数、
// 清除按钮，`<details>` 里放并发与批量三项。
//
// 两条纪律：
// 1. **清除要清两层**（持久层 + 会话层），报的数是两层合计——只清持久层的话，用户点完
//    "清除"立刻重译页面照样零请求命中（`TieredCache` 先查会话层），按钮看起来失灵。
// 2. **越界值要回填**：`mergeSettings` 的 clampInt 会把 999 夹成 8，输入框继续显示 999
//    就是界面撒谎。写回后一律把**生效值**读回来填进输入框。
import { TranslationCache } from '../../core/cache';
import { chromeArea } from '../../shared/chrome-area';
import { CACHE_TTL_DAYS_OPTIONS, type Settings } from '../../shared/settings';
import { describe, runSafely, setStatus } from '../dom';
import type { Section, SectionContext } from '../section';
// 这句话只有一个来源：`store.ts` 导出的 `NOT_LOADED`。
import { NOT_LOADED } from '../store';

const statCached = document.getElementById('stat-cached') as HTMLElement;
const statBytes = document.getElementById('stat-bytes') as HTMLElement;
const statMax = document.getElementById('stat-max') as HTMLElement;
const statConcurrency = document.getElementById('stat-concurrency') as HTMLElement;
const maxEntriesInput = document.getElementById('cache-max-entries') as HTMLInputElement;
const ttlSelect = document.getElementById('cache-ttl-days') as HTMLSelectElement;
const concurrencyInput = document.getElementById('concurrency') as HTMLInputElement;
const maxBatchCharsInput = document.getElementById('max-batch-chars') as HTMLInputElement;
const maxSegmentsInput = document.getElementById('max-segments-per-batch') as HTMLInputElement;
const clearCacheButton = document.getElementById('clear-cache') as HTMLButtonElement;
const cacheStatus = document.getElementById('cache-status') as HTMLElement;

type NumberField = 'cacheMaxEntries' | 'concurrency' | 'maxBatchChars' | 'maxSegmentsPerBatch';

/** 数字字段与它的控件、标题：遍历着绑定与回填，免得四处各写一遍。 */
const NUMBER_FIELDS: ReadonlyArray<{ input: HTMLInputElement; field: NumberField; label: string }> = [
  { input: maxEntriesInput, field: 'cacheMaxEntries', label: '缓存上限' },
  { input: concurrencyInput, field: 'concurrency', label: '并发请求数' },
  { input: maxBatchCharsInput, field: 'maxBatchChars', label: '单批字符上限' },
  { input: maxSegmentsInput, field: 'maxSegmentsPerBatch', label: '单批段数上限' },
];

/**
 * 显式逐个构造增量，而不是 `{ [field]: value }`：计算属性会退化成字符串索引签名
 * `{[x: string]: number}`，而 `Settings` 里还有字符串与数组字段——**那个类型在说谎**
 * （实测 `const patch = { [field]: value }` 之后 `patch.targetLang` 就是 `number`；
 * 把它当字符串用，`tsc` 当场报 TS2322）。
 *
 * ⚠ 退化类型**不是"编译不过"**（那句话曾经写在这里，是错的）：把它交给 `Partial<Settings>`，
 * 返回位置与 `ctx.save(…)` 的参数位置实测 `npx tsc --noEmit` 都不报错，`sections/shortcuts.ts:79`
 * 还有一个 `as Partial<Settings>` 的先例。逐个写出来，类型就是它字面的样子，也不必靠断言压住。
 */
function patchFor(field: NumberField, value: number): Partial<Settings> {
  if (field === 'cacheMaxEntries') return { cacheMaxEntries: value };
  if (field === 'concurrency') return { concurrency: value };
  if (field === 'maxBatchChars') return { maxBatchChars: value };
  return { maxSegmentsPerBatch: value };
}

/** 两层缓存的构造收在一处，免得两边的 maxEntries / ttlDays 参数漂移。 */
function caches(
  maxEntries: number | undefined,
  ttlDays: number | undefined,
): { persistent: TranslationCache; session: TranslationCache } {
  return {
    persistent: new TranslationCache(chromeArea(chrome.storage.local), maxEntries, () => Date.now(), ttlDays),
    session: new TranslationCache(chromeArea(chrome.storage.session), maxEntries, () => Date.now(), ttlDays),
  };
}

/** 已缓存段落数 = 两层各自真实条目数之和（与「清除」报的数是同一个口径）。 */
async function countCached(maxEntries: number | undefined): Promise<number> {
  const { persistent, session } = caches(maxEntries, 0);
  const [persistentCount, sessionCount] = await Promise.all([persistent.count(), session.count()]);
  return persistentCount + sessionCount;
}

/**
 * 「本地占用」：`chrome.storage.local.getBytesInUse(null)` 的全量读数（**含设置与档案**，
 * 不只是缓存条目——标成"含设置"是为了不让人拿它当缓存大小）。
 *
 * 5 秒内存缓存是硬要求不是优化：`getBytesInUse` 会把整个存储区读一遍算字节数，而
 * `refreshStats()` 在挂载、清除、改保留期后都会调一次；没有缓存时"打开设置页点两下"
 * 就会连着扫几遍几千条缓存。
 *
 * 拿不到 API（`chrome-stub` 与某些环境没有 `getBytesInUse`）或读失败时返回 `null`，
 * 界面显示 `—`——**绝不显示成 0**：0 是"本地什么都没有"，那是一句完全不同的话。
 */
const BYTES_CACHE_MS = 5000;
let bytesCache: { at: number; value: number | null } | null = null;

async function usedBytes(): Promise<number | null> {
  const area = chrome.storage.local as typeof chrome.storage.local & {
    getBytesInUse?: (keys: string[] | null) => Promise<number>;
  };
  if (typeof area.getBytesInUse !== 'function') return null;
  const now = Date.now();
  if (bytesCache !== null && now - bytesCache.at < BYTES_CACHE_MS) return bytesCache.value;
  try {
    const value = await area.getBytesInUse(null);
    bytesCache = { at: now, value };
    return value;
  } catch {
    bytesCache = { at: now, value: null };
    return null;
  }
}

/** 字节数的人读形状：1 位小数 + 单位；`null`（读不到）显示成 `—`。 */
function formatBytes(bytes: number | null): string {
  if (bytes === null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 保留天数的界面文案：存储里是数字，界面上要说人话。 */
function ttlLabel(days: number): string {
  return days === 0 ? '永久保留' : `${days} 天`;
}

/** 把四个统计数字与四个输入框刷成当前设置的样子。 */
async function refreshStats(ctx: SectionContext): Promise<void> {
  const current = ctx.settings();
  if (current === null) return;
  statMax.textContent = String(current.cacheMaxEntries);
  statConcurrency.textContent = String(current.concurrency);
  for (const entry of NUMBER_FIELDS) entry.input.value = String(current[entry.field]);
  // 保留天数：认不出来的值（理论上进不来，`mergeSettings` 只放四个合法值）落到默认档，
  // 不然选择框会显示成空白——那比显示错的更让人以为设置丢了。
  ttlSelect.value = String(
    (CACHE_TTL_DAYS_OPTIONS as readonly number[]).includes(current.cacheTtlDays)
      ? current.cacheTtlDays
      : 30,
  );
  try {
    statCached.textContent = String(await countCached(current.cacheMaxEntries));
  } catch (raw) {
    // 数不出来不是致命错误，但**绝不能显示成 0**：那是在说"缓存是空的"。
    statCached.textContent = '—';
    setStatus(cacheStatus, 'err', `读取缓存条数失败：${describe(raw)}`);
  }
  // 字节数失败不进状态行：它是个参考值，为了它把状态行占住会盖掉"已清除 N 条"这种
  // 用户这一下的直接反馈。读不到就显示 `—`。
  statBytes.textContent = formatBytes(await usedBytes());
}

/**
 * 清除翻译缓存：删掉**两层**（持久层 + 会话层）全部 `jt:` 前缀的键。
 *
 * 用 `TranslationCache` 而不是自己拼 `jt:` 前缀：缓存的键名、元数据键、形状坏掉的残留
 * 都归它管（`clear()` 就是为这件事写的）。设置页是扩展自身的受信页面（`chrome-extension://`
 * 同源），可以直接访问 `chrome.storage.session`，不需要绕道后台消息。
 */
async function handleClearCache(ctx: SectionContext): Promise<void> {
  // 清除不涉及时间淘汰，ttlDays 传 0（永久）即可——这里只用到 `clear()`。
  const { persistent, session } = caches(ctx.settings()?.cacheMaxEntries, 0);
  const [persistentBefore, sessionBefore] = await Promise.all([persistent.count(), session.count()]);
  await Promise.all([persistent.clear(), session.clear()]);
  const cleared = persistentBefore + sessionBefore;
  // 刚删过东西：字节数缓存必须失效，否则「本地占用」还会显示删除前的数字（最多 5 秒）。
  bytesCache = null;
  // 统计跟着走：清完还显示旧条数，用户会以为按钮没生效。
  // 顺序是"先刷数字、再写结果"：`refreshStats` 只在数不出来时写状态行，而按钮的结果是
  // 用户这一下的直接反馈，必须留在最上面（数不出来时统计本身就显示成 `—`，看得出来）。
  await refreshStats(ctx);
  setStatus(
    cacheStatus,
    'ok',
    cleared === 0 ? '缓存本来就是空的' : `已清除 ${cleared} 条翻译缓存（重新翻译会消耗额度）`,
  );
}

/**
 * 改保留天数：落盘 → **立刻按新保留期对账一次** → 刷统计。
 *
 * 为什么要在这里 prune 而不是只靠 service worker：SW 只在启动时对账。用户把 30 天改成 7 天，
 * 若不在这一下生效，界面上"已缓存段落"还挂在旧数字上，用户会以为设置没起作用——而它确实
 * 要等下一次 SW 启动才生效。这里 prune 的代价是一次全量扫描，发生在用户的一次显式操作里。
 */
function handleTtlChange(ctx: SectionContext): Promise<void> {
  return (async () => {
    const current = ctx.settings();
    if (current === null) {
      setStatus(cacheStatus, 'err', NOT_LOADED);
      return;
    }
    const parsed = Number(ttlSelect.value);
    const ok = await ctx.save(cacheStatus, '保存保留天数失败', { cacheTtlDays: parsed });
    const after = ctx.settings();
    if (after === null) return;
    if (!ok) {
      // 写失败：拨回真正生效的那一档，别让选择框停在一个没生效的值上。
      ttlSelect.value = String(current.cacheTtlDays);
      return;
    }
    ttlSelect.value = String(after.cacheTtlDays);
    const { persistent, session } = caches(after.cacheMaxEntries, after.cacheTtlDays);
    await Promise.all([persistent.prune(), session.prune()]);
    bytesCache = null;
    await refreshStats(ctx);
    setStatus(
      cacheStatus,
      'ok',
      after.cacheTtlDays === 0
        ? '已改为永久保留：只受缓存上限约束'
        : `已保存：超过 ${ttlLabel(after.cacheTtlDays)}未使用的译文会被清掉`,
    );
  })();
}

/** 数字控件的提交：非法拨回、合法写回、越界回填生效值。 */
function commitNumber(ctx: SectionContext, input: HTMLInputElement, field: NumberField, label: string): void {
  void (async () => {
    const current = ctx.settings();
    if (current === null) {
      setStatus(cacheStatus, 'err', NOT_LOADED);
      return;
    }
    const parsed = Number(input.value);
    // ⚠ 下面 `!Number.isFinite(parsed)` 这一半今天**不可达、也没有读数**，别再把它当成一条活路径：
    // `<input type="number">` 的取值净化只留下"语法上是有效浮点数、**且换算结果有限**"的字符串，
    // 其余一律清成 `''`。实测（jsdom 30.0.1，本仓库的测试环境）：`'abc'` / `'1e999'` / `'Infinity'`
    // / `'0x10'` / `' 5 '` / `'5x'` / `'NaN'` / 400 位整数，用 `value` setter、`setAttribute('value', …)`、
    // `defaultValue` 三条路写进去，读 **`.value`** 都是 `''`。注意 **`.defaultValue` 不净化**：它反射
    // 内容属性，后两条路写进去时读回来还是原文（`commitNumber` 只读 `.value`，因此不受影响）；
    // `valueAsNumber = Infinity` 则直接抛 TypeError。
    // 于是能走到这里的非空值必定是有限数——`Number.isFinite` 这一半今天永远不会为假。
    // 留着的唯一理由：控件哪天换成文本控件（`type="text"`）——那时 `Number('1e999')` = Infinity
    // 会被 clampInt 悄悄夹成上限，只有这一半拦得住。浏览器一侧本仓库没有读数，别写成既成事实。
    if (input.value.trim().length === 0 || !Number.isFinite(parsed)) {
      input.value = String(current[field]);
      setStatus(cacheStatus, 'err', `${label}要填一个数字`);
      return;
    }
    const ok = await ctx.save(cacheStatus, `保存${label}失败`, patchFor(field, parsed));
    const after = ctx.settings();
    if (after === null) return;
    if (!ok) {
      // 写失败：拨回存储里真正生效的值，别让输入框停在一个没生效的数字上。
      input.value = String(current[field]);
      return;
    }
    const effective = after[field];
    if (effective !== parsed) {
      setStatus(cacheStatus, 'ok', `已保存（实际生效 ${effective}，允许范围 ${input.min}–${input.max}）`);
    }
    input.value = String(effective);
    statMax.textContent = String(after.cacheMaxEntries);
    statConcurrency.textContent = String(after.concurrency);
  })();
}

export const cacheSection: Section = {
  id: 'cache',
  title: '缓存与请求',
  aliases: ['缓存', '清除缓存', '上限', '并发', '批量'],

  bind(ctx: SectionContext): void {
    clearCacheButton.addEventListener('click', () => runSafely(cacheStatus, '清除缓存失败', () => handleClearCache(ctx)));
    ttlSelect.addEventListener('change', () => runSafely(cacheStatus, '保存保留天数失败', () => handleTtlChange(ctx)));
    for (const entry of NUMBER_FIELDS) {
      entry.input.addEventListener('change', () => commitNumber(ctx, entry.input, entry.field, entry.label));
    }
  },

  mount(ctx: SectionContext): Promise<void> {
    return refreshStats(ctx);
  },
};
