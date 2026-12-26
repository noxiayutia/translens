// tests/shared/settings-migrate-v8.test.ts
/**
 * **T4 验收 7（硬门禁）：v7 → v8 的 schema 扩容不丢数据。**
 *
 * v8 做了两件事：`SiteRule.action` 从两值扩到四值，新增 `mainContentOnly`（默认 true）。
 * 两处都是**"读入口兜底"**（`migrate` 里没有 v8 的代码，理由见 `CURRENT_VERSION` 的注释），
 * 所以它们的可观测性**全部**落在读取路径上——这里测的就是那一条路径。
 *
 * 三条各有各的牙，缺一条就有一条回归是绿的：
 *
 * 1. **v6 形状的规则原样读回**（条数 / 顺序 / action 字面值）：守卫"扩容没碰老数据"。
 * 2. **v7 形状里含 `content-only` 的规则原样读回**：守卫 `pickSiteRules` 的白名单**真的扩容了**。
 *    这条是硬门禁里的硬门禁——`pickSiteRules` 是**"整条丢弃"**语义（不是丢 `action` 字段），
 *    白名单漏一个新值 = 用户那条规则**整条消失**，而且不报错。
 * 3. **连读两次幂等 + 读迁移不回写磁盘**：守卫"没有隐藏的盖章步骤"。
 *
 * 与 `settings.test.ts` 里的 v5→v6 那组分开的原因：那组的用例名与判据是为"没有迁移步骤"这
 * 一裁决写的；v8 的判据是**白名单**与**默认字段**，混进去会让红的那条归因不到是哪个 schema 改动。
 */
import { describe, expect, it } from 'vitest';
import { CURRENT_VERSION, SETTINGS_KEY, loadSettings, type SiteRule } from '../../src/shared/settings';
import { MemoryStorage } from '../helpers/memory-storage';

/** 一份 v6 形状的数据：站点规则只有 v6 认识的那两个动作值。 */
const V6_RULES = [
  { pattern: 'example.com', action: 'never' },
  { pattern: 'docs.example.com', action: 'translate' },
];

async function seed(version: number, extra: Record<string, unknown> = {}): Promise<MemoryStorage> {
  const area = new MemoryStorage();
  await area.set({
    [SETTINGS_KEY]: {
      version,
      engineId: 'p1',
      profiles: [
        {
          id: 'p1',
          kind: 'openai-compat',
          label: '我的 DeepSeek',
          baseUrl: 'https://api.deepseek.com/v1',
          models: ['deepseek-chat'],
          activeModel: 'deepseek-chat',
          apiKey: 'sk-ds',
        },
      ],
      ...extra,
    },
  });
  return area;
}

describe('验收 7① v6 形状的站点规则：条数 / 顺序 / action 字面值一个都不变', () => {
  it('读 v6 数据：两条规则按原顺序回来，action 是原样的字面值', async () => {
    const area = await seed(6, { siteRules: V6_RULES });

    const settings = await loadSettings(area);

    expect(settings.version).toBe(CURRENT_VERSION);
    expect(settings.siteRules).toEqual([
      { pattern: 'example.com', action: 'never' },
      { pattern: 'docs.example.com', action: 'translate' },
    ]);
  });

  it('（不变式）规则对象只有 pattern + action 两个键，读入口不塞第三个字段进去', async () => {
    const area = await seed(6, { siteRules: V6_RULES });

    const settings = await loadSettings(area);

    for (const rule of settings.siteRules) expect(Object.keys(rule).sort()).toEqual(['action', 'pattern']);
  });
});

describe('验收 7② v7 形状里含新动作值的规则：整条读回，不是被丢掉', () => {
  it("含 content-only 与 full-page 的规则都原样回来（pickSiteRules 白名单真的扩容了）", async () => {
    const area = await seed(7, {
      siteRules: [
        { pattern: 'a.example', action: 'never' },
        { pattern: 'b.example', action: 'content-only' },
        { pattern: 'c.example', action: 'full-page' },
        { pattern: 'd.example', action: 'translate' },
      ],
    });

    const settings = await loadSettings(area);

    expect(settings.siteRules).toEqual([
      { pattern: 'a.example', action: 'never' },
      { pattern: 'b.example', action: 'content-only' },
      { pattern: 'c.example', action: 'full-page' },
      { pattern: 'd.example', action: 'translate' },
    ]);
    // 反空转：得真有一条新动作值在里头，否则"原样回来"只是"什么都没读到也没丢"的巧合。
    expect(settings.siteRules.filter((rule: SiteRule) => rule.action === 'content-only')).toHaveLength(1);
  });

  it('认不出的动作值仍然整条丢弃（白名单不是"照单全收"）', async () => {
    const area = await seed(7, {
      siteRules: [
        { pattern: 'keep.example', action: 'never' },
        { pattern: 'drop.example', action: 'future-value' },
      ],
    });

    const settings = await loadSettings(area);

    expect(settings.siteRules).toEqual([{ pattern: 'keep.example', action: 'never' }]);
  });
});

describe('验收 7③ mainContentOnly：缺字段补默认 true，读过的值原样回来', () => {
  it('v7 数据里没有这个字段 ⇒ 读出来是 true（默认只翻正文）', async () => {
    const area = await seed(7);

    const settings = await loadSettings(area);

    expect(settings.mainContentOnly).toBe(true);
  });

  it('存进去 false 再读回来还是 false（mergeSettings 白名单没漏这一项）', async () => {
    const area = await seed(8, { mainContentOnly: false });

    const settings = await loadSettings(area);

    expect(settings.mainContentOnly).toBe(false);
  });
});

describe('验收 7④ 幂等与不回写', () => {
  it('连读两次结果相同（迁移发生在读的那一刻，没有隐藏的盖章）', async () => {
    const area = await seed(7, {
      siteRules: [{ pattern: 'b.example', action: 'content-only' }],
      mainContentOnly: false,
    });

    const first = await loadSettings(area);
    const second = await loadSettings(area);

    expect(second).toEqual(first);
  });

  it('读迁移不回写：磁盘上那份还是 v7 原样（含新动作值的规则、没有 mainContentOnly）', async () => {
    const area = await seed(7, { siteRules: [{ pattern: 'b.example', action: 'content-only' }] });
    const stored = (await area.get([SETTINGS_KEY]))[SETTINGS_KEY];

    await loadSettings(area);

    expect((await area.get([SETTINGS_KEY]))[SETTINGS_KEY]).toEqual(stored);
  });
});
