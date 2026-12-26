// tests/background/service-worker-startup-ttl.test.ts
/**
 * 启动对账的**保留期**那一半（T5）：`service-worker.ts` 里的
 * `persistentCache.setTtlDays(settings.cacheTtlDays)` 有没有真的把设置传下去。
 *
 * 为什么必须单独占一个文件：模块级副作用（`cachesInitialized`）每个模块注册表只跑一次，
 * 而"上限裁剪"与"保留期淘汰"需要两组不同的夹具。上一个文件把 `cacheTtlDays` 显式设成 0
 * 来隔离上限裁剪；这里反过来——上限高到永远不会触发，只留一条过期条目。
 *
 * **牙在哪**：把 `setTtlDays(settings.cacheTtlDays)` 这两行删掉，实例退回构造参数的默认
 * `0`（永久），那条 31 天前的条目会留在存储里 → 下面两条断言当场红。这一条是
 * "设置 → 启动对账"这条接线上唯一有读数的守卫（`core/cache.ts` 的 TTL 单测不经过设置，
 * `settings.test.ts` 的 8② 验的是 0 不淘汰，都不覆盖"30 天真的传下去了"）。
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { CURRENT_VERSION, SETTINGS_KEY } from '../../src/shared/settings';
import { installChromeStub, type ChromeStub } from '../helpers/chrome-stub';

const stub: ChromeStub = installChromeStub();

const DAY_MS = 86_400_000;
const NOW = Date.now();

/** 上限设得比条目数高得多：这条文件里唯一的删除来源只能是保留期。 */
const MAX_ENTRIES = 1000;
const TTL_DAYS = 30;

/** 三条"刚用过"的条目（1 分钟前 / 30 天差一点），必须全部留下。 */
const FRESH: Record<string, unknown> = {
  'jt:fresh-a': { v: '刚用过 A', t: NOW - 60_000 },
  'jt:fresh-b': { v: '刚用过 B', t: NOW - 2 * DAY_MS },
  // 边界之内（29 天）：TTL 不该动它，这条用来钉"不是把所有旧东西都删了"。
  'jt:fresh-c': { v: '29 天前', t: NOW - 29 * DAY_MS },
};

/** 两条超过保留期的（31 天 / 400 天），必须被删。 */
const STALE: Record<string, unknown> = {
  'jt:stale-a': { v: '31 天前', t: NOW - 31 * DAY_MS },
  'jt:stale-b': { v: '一年多以前', t: NOW - 400 * DAY_MS },
};

/** 让已经排队的微任务走完（启动对账在 `queueMicrotask` 之后链出去）。 */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

beforeAll(async () => {
  await stub.storage.local.set({
    [SETTINGS_KEY]: {
      version: CURRENT_VERSION,
      cacheMaxEntries: MAX_ENTRIES,
      cacheTtlDays: TTL_DAYS,
    },
    ...FRESH,
    ...STALE,
  });
  // 会话层给一组更旧的：两层各自对账，任何一层漏了都会在下面的断言里露出来。
  await stub.storage.session.set({ ...FRESH, ...STALE });

  const worker = await import('../../src/background/service-worker');
  await worker.cachesInitialized;
  await flush();
});

/** 存储区里的缓存条目键（`jt:meta` 不是条目）。 */
function entryKeys(area: 'local' | 'session'): string[] {
  return Object.keys(stub.storage[area].snapshot()).filter((key) => key.startsWith('jt:') && key !== 'jt:meta');
}

describe('启动对账：按设置里的保留期淘汰', () => {
  it('持久层：过期条目被删，保留期内的原样留着', () => {
    const keys = entryKeys('local');
    expect(keys.sort()).toEqual(['jt:fresh-a', 'jt:fresh-b', 'jt:fresh-c']);
    expect(keys).not.toContain('jt:stale-a');
    expect(keys).not.toContain('jt:stale-b');
  });

  it('会话层同样按保留期淘汰（只对持久层生效等于没做）', () => {
    expect(entryKeys('session').sort()).toEqual(['jt:fresh-a', 'jt:fresh-b', 'jt:fresh-c']);
  });

  it('计数收敛到删完之后剩下的条数', () => {
    const meta = stub.storage.local.snapshot()['jt:meta'] as { n?: number } | undefined;
    expect(meta?.n).toBe(3);
  });
});
