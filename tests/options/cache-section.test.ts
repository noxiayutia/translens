// tests/options/cache-section.test.ts
/**
 * @vitest-environment jsdom
 *
 * §3.7 缓存与请求：三个统计数字、缓存上限、高级折叠里的并发与批量。
 * 「清除」按钮本身的既有用例在 `options.test.ts`（文案与两层语义一字不改），这里补的是新增部分。
 *
 * 数字控件的保存时机是**提交（失焦 / 回车）**，不是每次敲键：`change` 原生只在提交时触发。
 * 计划里把这条写成"天然满足、不需要额外规则"，所以它没有对应的用例；下面单独补了一条
 * 「打字过程中存储一个字节都不变」，把这条纪律变成有读数的断言（原来只有人肉约定）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CURRENT_VERSION, mergeSettings } from '../../src/shared/settings';
import {
  bubble,
  chromeStub,
  loadOptions,
  mountOptionsHtml,
  pick,
  resetOptionsPage,
  seedSettings,
  settle,
  storedSettings,
  waitFor,
} from './harness';

interface NumberFieldCase {
  id: string;
  field: 'cacheMaxEntries' | 'concurrency' | 'maxBatchChars' | 'maxSegmentsPerBatch';
  min: number;
  max: number;
}

const NUMBER_FIELDS: NumberFieldCase[] = [
  { id: 'cache-max-entries', field: 'cacheMaxEntries', min: 100, max: 50000 },
  { id: 'concurrency', field: 'concurrency', min: 1, max: 8 },
  { id: 'max-batch-chars', field: 'maxBatchChars', min: 200, max: 8000 },
  { id: 'max-segments-per-batch', field: 'maxSegmentsPerBatch', min: 1, max: 50 },
];

/** 四个数字控件都是 `<input type="number">`，统一按数字输入框取。 */
function inputOf(id: string): HTMLInputElement {
  return pick<HTMLInputElement>(id);
}

/** 「清除」按钮：同一页里还有别的 `<button>`，按 id 取更稳。 */
function buttonOf(id: string): HTMLButtonElement {
  return pick<HTMLButtonElement>(id);
}

function status(): HTMLElement {
  return pick<HTMLElement>('cache-status');
}

/** 填一个数字并"失焦"：值改掉 → 派发冒泡的 change。 */
function commitNumber(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(bubble('change'));
}

beforeEach(() => {
  resetOptionsPage();
});

describe('设置页：缓存与请求', () => {
  it('三个统计数字：已缓存是两层合计，上限与并发跟着设置走', async () => {
    await seedSettings({ cacheMaxEntries: 5000, concurrency: 3 });
    await chromeStub.storage.local.set({
      'jt:a': { v: '一', t: 1 },
      'jt:b': { v: '二', t: 2 },
    });
    await chromeStub.storage.session.set({ 'jt:s': { v: '会话层', t: 3 } });
    await loadOptions();

    await waitFor(() => pick<HTMLElement>('stat-cached').textContent === '3');
    expect(pick<HTMLElement>('stat-max').textContent).toBe('5000');
    expect(pick<HTMLElement>('stat-concurrency').textContent).toBe('3');
  });

  it('清除之后统计归零（按钮的既有文案一字不改）', async () => {
    await seedSettings();
    await chromeStub.storage.local.set({ 'jt:a': { v: '一', t: 1 } });
    await loadOptions();
    await waitFor(() => pick<HTMLElement>('stat-cached').textContent === '1');

    buttonOf('clear-cache').click();

    await waitFor(() => (status().textContent ?? '').includes('已清除 1 条翻译缓存'));
    await waitFor(() => pick<HTMLElement>('stat-cached').textContent === '0');
  });

  it('缓存上限改动即落盘，统计里的「上限」跟着变', async () => {
    await seedSettings({ cacheMaxEntries: 5000 });
    await loadOptions();

    commitNumber(inputOf('cache-max-entries'), '9000');

    await waitFor(async () => (await storedSettings()).cacheMaxEntries === 9000);
    // `waitFor` 是"存储已经写进去了"，而界面回填发生在**那次 await 之后**的同一个续跑里；
    // 这里再让排队的微任务跑完，读的才是界面稳态（不是"等它，等不到就绿"）。
    await settle();
    expect(pick<HTMLElement>('stat-max').textContent).toBe('9000');
    expect(inputOf('cache-max-entries').value).toBe('9000');
  });

  it('打字过程中存储一个字节都不变；只有提交（change）才落盘', async () => {
    await seedSettings({ concurrency: 3 });
    await loadOptions();
    const before = await storedSettings();

    // 逐字敲入的过程：只派发 `input`，不派发 `change`（真实打字就是这样）。
    const input = inputOf('concurrency');
    for (const typed of ['5', '50', '500']) {
      input.value = typed;
      input.dispatchEvent(bubble('input'));
      // 让排队的微任务跑完：若监听挂在 `input` 上，这里已经足够它写进存储。
      await settle();
      expect((await storedSettings()).concurrency).toBe(3);
    }
    // 逐字段比整份存储：任何一次写入都会同时动 version 或 value，两个维度都盖上。
    expect(await storedSettings()).toEqual(before);

    // 提交那一下才写，并且写的是提交时输入框里的值。
    commitNumber(input, '5');
    await waitFor(async () => (await storedSettings()).concurrency === 5);
  });

  it('越界的数字被夹到允许范围：存储里是生效值，输入框回填生效值，并说清实际生效多少', async () => {
    await seedSettings({ concurrency: 3 });
    await loadOptions();

    commitNumber(inputOf('concurrency'), '999');

    await waitFor(async () => (await storedSettings()).concurrency === 8);
    await settle();
    // 界面不许继续显示 999：那是个没生效的数字。
    expect(inputOf('concurrency').value).toBe('8');
    expect(status().textContent).toContain('实际生效 8');
    expect(pick<HTMLElement>('stat-concurrency').textContent).toBe('8');
  });

  it('清空：拨回存储里真正生效的值并报错，不写存储', async () => {
    // 这里原来还有半条「乱填 `'abc'`」，是**空转**：`<input type="number">` 的取值净化先把
    // `'abc'` 变成 `''`（jsdom 30.0.1 实测），于是第二次提交走的是与「清空」**逐字相同**
    // 的那一支，那两行断言在调用之前就已经成立——实测把 `sections/cache.ts` 里
    // `!Number.isFinite(parsed)` 那一半去掉，这份文件里**没有一条**会红。删的是这条恒真的
    // 断言，不是放松：「清空」这一支仍有牙，把非法输入的回拨那一支删掉，这条当场红
    // （输入框变成夹取后的 200、状态行说"已保存"）。
    // 「非空但不是数字」这条路今天进不来，原因与读数见 `sections/cache.ts` 里 `commitNumber`。
    await seedSettings({ maxBatchChars: 1000 });
    await loadOptions();

    commitNumber(inputOf('max-batch-chars'), '');

    await waitFor(() => status().dataset.kind === 'err');
    await settle();
    expect(inputOf('max-batch-chars').value).toBe('1000');
    expect((await storedSettings()).maxBatchChars).toBe(1000);
  });

  it('四个数字的 min/max 与存储层的夹取范围同源（两处各写了一份，这是防漂移的那条断言）', async () => {
    // 夹具的顺序是"装 DOM → import → 等初始化"：这条断言查的是**静态属性**，不依赖
    // 设置读没读出来，但元素本身得先在 DOM 里（这一步不写存储、只挂 DOM 与监听器）。
    await loadOptions();

    for (const entry of NUMBER_FIELDS) {
      const input = inputOf(entry.id);
      expect(`${entry.id} min=${input.min}`).toBe(`${entry.id} min=${entry.min}`);
      expect(`${entry.id} max=${input.max}`).toBe(`${entry.id} max=${entry.max}`);
      // 夹取边界必须与 mergeSettings 的实际行为一致：低一档被抬到 min，高一档被压到 max。
      const low = mergeSettings({ [entry.field]: entry.min - 1 }, CURRENT_VERSION)[entry.field];
      const high = mergeSettings({ [entry.field]: entry.max + 1 }, CURRENT_VERSION)[entry.field];
      expect(`${entry.field} low=${low}`).toBe(`${entry.field} low=${entry.min}`);
      expect(`${entry.field} high=${high}`).toBe(`${entry.field} high=${entry.max}`);
    }
  });

  it('高级项默认收在 details 里，三项都在；改动即落盘', async () => {
    await seedSettings();
    await loadOptions();

    expect(pick<HTMLDetailsElement>('cache-advanced').open).toBe(false);
    // 字面值是**故意**钉的：这三行读的是"新装扩展的设置页显示什么默认值"，跟着常量走就永远绿，
    // 默认值变更（P3 把并发 3 → 6）必须是有人显式改过这一行。
    expect(inputOf('concurrency').value).toBe('6');
    expect(inputOf('max-batch-chars').value).toBe('1000');
    expect(inputOf('max-segments-per-batch').value).toBe('12');

    commitNumber(inputOf('max-segments-per-batch'), '20');
    await waitFor(async () => (await storedSettings()).maxSegmentsPerBatch === 20);
  });

  /**
   * 并发那一行的提示是对**运行时行为**的承诺（P3 放行默认值 3→6 时附的条件）：这个框填的是
   * 上限，不是"设了就一直这么宽"——阀从 2 路起步、撞限流自动降档、轮末还会补译一次。
   * 三件事任何一件被改掉，这句话就成了假话，所以钉在界面上而不是只写在 README 里。
   */
  it('并发提示说清"这是上限，阀会自己调节"（三件事缺一不可）', async () => {
    mountOptionsHtml();
    const hint = document.querySelector('label[for="concurrency"] small')?.textContent ?? '';
    expect(hint).toContain('上限');
    expect(hint).toContain('2 路起步');
    expect(hint).toContain('降档');
    expect(hint).toContain('补译');
    // 旧那句"接口限流严就调低"必须消失：它把上限说成了恒定宽度，也把责任推给了用户。
    expect(hint).not.toContain('限流严就调低');
  });

  it('数不出缓存条数时显示占位符并报错，绝不显示成 0（「读不出来」不是「缓存是空的」）', async () => {
    await seedSettings();
    await chromeStub.storage.local.set({ 'jt:a': { v: '一', t: 1 } });
    // DOM 先在位：区块模块在 import 时就按 id 取元素（与页面同一条路径）。
    mountOptionsHtml();
    const { cacheSection } = await import('../../src/options/sections/cache');
    const { currentSettings, loadSnapshot } = await import('../../src/options/store');
    await loadSnapshot();

    // 只让**接下来第一次**按 key 取值失败：数条数先枚举键、再按 key 取值，枚举照旧可用，
    // 所以这一支只需要挂在取值上；再往后恢复，免得下面的直读断言自己也撞在同一处。
    const realGet = chromeStub.storage.local.get.bind(chromeStub.storage.local);
    let failed = false;
    chromeStub.storage.local.get = async (keys) => {
      if (Array.isArray(keys) && !failed) {
        failed = true;
        throw new Error('存储读取失败');
      }
      return realGet(keys);
    };

    // 跑这一区块的挂载：`refreshStats` 是挂载与清除共用的那一个，这就是分支的入口。
    await cacheSection.mount({ settings: currentSettings } as never);
    await settle();

    expect(pick<HTMLElement>('stat-cached').textContent).toBe('—');
    // 0 是"缓存是空的"，`—` 才是"没数出来"：两者的区别正是这条用例守的东西。
    // 原因本身也要留在状态行里：只说"失败"等于把存储给出的那条线索丢掉，
    // 用户和排查的人都拿不到"为什么没数出来"（`describe` 把 Error 摊成 message）。
    expect(status().textContent).toContain('读取缓存条数失败：存储读取失败');
    // 数不出来没有副作用：条目还在（不能被顺手删掉）。
    expect((await chromeStub.storage.local.keys()).filter((key) => key.startsWith('jt:'))).toEqual(['jt:a']);
  });

  it('设置还没读出来就提交数字控件：如实说一句，不写存储', async () => {
    // `bind` 在第一个 `await` 之前就把监听器挂好了（`section.ts` 那条纪律），所以设置读失败时
    // 这些控件照样能提交——`commitNumber` 里 `current === null` 这一支此前没有任何读数：
    // 把它换成哨兵，存量用例里**没有一条**会因此变红（实测）。形态与上一条同款：装 DOM、
    // import 区块模块，**不调** `loadSnapshot()`，快照因此一直是 null。
    await seedSettings();
    const before = await storedSettings();
    mountOptionsHtml();
    const { cacheSection } = await import('../../src/options/sections/cache');
    const { NOT_LOADED } = await import('../../src/options/store');
    cacheSection.bind({ settings: () => null } as never);

    // 5 是个真会落盘的值（会被夹到 min 200）——但**别把这条用例的牙读成"存储会不会变"**：
    // 删掉这一支，`store.patchSettings` 自己那条 null 守卫（`store.ts:105`）照样会把写拒掉，
    // 存储一个字节都不动（实测）。这一支真正决定的是**状态行说哪句话**——下面 `toBe(NOT_LOADED)`
    // 要的是那一句原文（少了它就会变成「保存单批字符上限失败：设置还没读出来…」），那才是读数；
    // `toEqual(before)` 只是防御。
    commitNumber(inputOf('max-batch-chars'), '5');
    await settle();

    // 文案取自 `store.ts` 导出的常量本身，不在这里抄第二份字面量。
    expect(status().textContent).toBe(NOT_LOADED);
    // 「还没读出来」的唯一正确副作用是**什么都不写**：一个字节都不许动。
    expect(await storedSettings()).toEqual(before);
  });

  it('写入被拒时把输入框拨回真正生效的值并报错', async () => {
    await seedSettings({ concurrency: 3 });
    await loadOptions();
    chromeStub.storage.local.set = async () => {
      throw new Error('存储写入失败');
    };

    commitNumber(inputOf('concurrency'), '5');

    await waitFor(() => status().dataset.kind === 'err');
    await settle();
    expect(status().textContent).toContain('保存并发请求数失败');
    expect(inputOf('concurrency').value).toBe('3');
  });
});

// ---------------------------------------------------------------------------
// T5：保留天数（下拉）与「本地占用」（字节数）
//
// 这两项都是"读数可见"的一半：设置页不显示，用户就不知道缓存会留多久、占了多少。
// 保留天数那一半还有行为——改短之后必须**当场**按新保留期清一次，否则界面上的条数要等到
// service worker 下次启动才更新，用户会以为设置没生效。
// ---------------------------------------------------------------------------
describe('设置页：保留天数与本地占用', () => {
  const DAY = 86_400_000;

  it('保留天数：回填存储值；改成更短的档位立刻按新保留期清一次并刷条数', async () => {
    await seedSettings({ cacheTtlDays: 30 });
    await chromeStub.storage.local.set({
      'jt:stale': { v: '31 天前', t: Date.now() - 31 * DAY },
      'jt:fresh': { v: '刚用过', t: Date.now() - 60_000 },
    });
    await loadOptions();

    // 先在界面上看到两条（挂载只数不清：打开设置页不该删用户数据）。
    await waitFor(() => pick<HTMLElement>('stat-cached').textContent === '2');
    const select = pick<HTMLSelectElement>('cache-ttl-days');
    expect(select.value).toBe('30');

    select.value = '7';
    select.dispatchEvent(bubble('change'));

    await waitFor(async () => (await storedSettings()).cacheTtlDays === 7);
    // 31 天前那条超过 7 天 ⇒ 被清掉；刚用过的那条留着。
    await waitFor(() => pick<HTMLElement>('stat-cached').textContent === '1');
    expect(status().textContent).toContain('超过 7 天');
    expect(await chromeStub.storage.local.keys()).not.toContain('jt:stale');
  });

  it('本地占用：走 getBytesInUse(null)，5 秒内重复挂载不再扫一遍存储', async () => {
    await seedSettings();
    await chromeStub.storage.local.set({ 'jt:a': { v: '一', t: 1 } });
    // spy 必须装在挂载之前：`usedBytes()` 是在 mount 里调的。
    const spy = vi.spyOn(chromeStub.storage.local, 'getBytesInUse');

    await loadOptions();
    await waitFor(() => pick<HTMLElement>('stat-bytes').textContent !== '—');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(pick<HTMLElement>('stat-bytes').textContent).toMatch(/\d+ (B|KB|MB)/);

    // 再挂一次（用户切走再切回来）：5 秒缓存内不该再扫存储——`getBytesInUse` 是全量统计。
    const { cacheSection } = await import('../../src/options/sections/cache');
    const { currentSettings } = await import('../../src/options/store');
    await cacheSection.mount({ settings: currentSettings } as never);
    await settle();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
