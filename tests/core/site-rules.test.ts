import { describe, expect, it } from 'vitest';
import {
  isNeverTranslate,
  matchSiteRule,
  resolveEffectiveMainContentOnly,
  resolveSiteScope,
} from '../../src/core/site-rules';

/** 只关心 pattern/action 两个字段，用最小形状构造，避免与设置层耦合。 */
function rule(pattern: string, action: 'translate' | 'never' | 'content-only' | 'full-page') {
  return { pattern, action };
}

/**
 * 匹配内核 `hostMatchesPattern` 是模块私有的：它的一切行为只能经 `matchSiteRule` 观察。
 * 下面各组保留原计划给它的**全部**输入与判定（逐条对应，布尔断言换成 `not.toBeNull()` /
 * `toBeNull()`，一条不减、不放宽）。
 *
 * 走公开入口的结构性红利：凡是"模式与主机名长得不一样"的用例（通配、子域、尾点……），
 * 内部实参一旦对调，host 与 pattern 会立刻互相解释错误、当场变红——
 * 若直测私有函数，精确匹配那组里两实参恒等，对调变异根本打不到。
 */
describe('matchSiteRule：主机名匹配语义', () => {
  it('精确匹配只认裸域本身，不带上子域', () => {
    expect(matchSiteRule([rule('example.com', 'never')], 'example.com')).not.toBeNull();
    expect(matchSiteRule([rule('example.com', 'never')], 'www.example.com')).toBeNull();
  });

  it('*. 前缀通配同时匹配裸域与任意层子域', () => {
    expect(matchSiteRule([rule('*.example.com', 'never')], 'example.com')).not.toBeNull();
    expect(matchSiteRule([rule('*.example.com', 'never')], 'www.example.com')).not.toBeNull();
    expect(matchSiteRule([rule('*.example.com', 'never')], 'a.b.example.com')).not.toBeNull();
  });

  it('后缀相似不算命中（这是最容易写错的一类）', () => {
    expect(matchSiteRule([rule('*.example.com', 'never')], 'notexample.com')).toBeNull();
    expect(matchSiteRule([rule('*.example.com', 'never')], 'example.com.evil.io')).toBeNull();
    expect(matchSiteRule([rule('example.com', 'never')], 'example.com.evil.io')).toBeNull();
  });

  it('大小写与首尾空白不参与判定（主机名侧大写 + 模式侧空白）', () => {
    expect(matchSiteRule([rule(' *.example.com ', 'never')], 'WWW.Example.COM')).not.toBeNull();
  });

  it('另一半同样要防：模式侧大写 + 主机名侧空白（pickSiteRules 对 pattern 原样入库）', () => {
    expect(matchSiteRule([rule('*.EXAMPLE.COM', 'never')], 'www.example.com')).not.toBeNull();
    expect(matchSiteRule([rule('*.example.com', 'never')], ' www.example.com ')).not.toBeNull();
  });

  it('空主机名 / 空白模式 / 光杆 *. 一律不匹配', () => {
    // 主机名为空是**真实可达**的：about:blank、data: 页的 location.hostname 就是 ''。
    expect(matchSiteRule([rule('example.com', 'never')], '')).toBeNull();
    // 模式侧的输入形态要对着现实写：`pattern.length === 0` 进不来这里（`pickSiteRules`
    // 在 src/shared/settings.ts 里就把空串条目丢掉了），能活下来的脏数据是**空白 pattern**。
    expect(matchSiteRule([rule('   ', 'never')], 'example.com')).toBeNull();
    expect(matchSiteRule([rule('*.', 'never')], 'example.com')).toBeNull();
    // 两者都归一化成空的那一组才是 `host === '' || p === ''` 那句判空的见证：
    // 删掉它，trim 之后的 `'' === ''` 会命中——于是一条空白规则就能盖住 about:blank / data: 页。
    expect(matchSiteRule([rule('   ', 'never')], '')).toBeNull();
  });

  it('光杆 *. 的杀伤面是尾点 FQDN——「example.com.」也不许命中（删守卫的见证用例）', () => {
    // **顺序是这条用例的一部分**：断言失败会中止整个 `it`，把见证那条放在最前面时，
    // 删守卫的变异体只会留下 red=1，下面两个对照读数根本不执行——而"对照仍然绿"恰恰是
    // 复核「杀伤面不是全站」这件事需要的证据。所以对照在前、见证在后。
    // 对照组：去掉守卫后 `*.` 能命中的也只有尾点那一种输入，**不是**旧注释误称的"全站"；
    // 子域在有无守卫时都不命中（host.endsWith('.') 为假），这里钉住现状。
    expect(matchSiteRule([rule('*.', 'never')], 'www.example.com')).toBeNull();
    expect(matchSiteRule([rule('*.', 'never')], 'example.com')).toBeNull();
    // 上一条里 `rule('*.') × 'example.com'` 无论有没有 `suffix === ''` 守卫都返回不命中，
    // 它钉得住"光杆写法不匹配常规主机名"这个语义，但**杀不死删守卫的变异体**。
    // 真正能见证守卫存在的输入只有以点结尾的主机名（`new URL` 会保留尾点，是真实形态）。
    expect(matchSiteRule([rule('*.', 'never')], 'example.com.')).toBeNull();
  });

  it('自上而下首条命中即生效，顺序就是优先级', () => {
    const rules = [rule('example.com', 'never'), rule('example.com', 'translate')];
    expect(matchSiteRule(rules, 'example.com')).toBe(rules[0]);
  });

  it('命中的是第二条就返回第二条：通配 × 非首位 × 主机名≠模式（Task 3 按对象身份解除的前提）', () => {
    const rules = [rule('other.com', 'never'), rule('*.example.com', 'translate')];
    expect(matchSiteRule(rules, 'www.example.com')).toBe(rules[1]);
  });

  it('没有任何规则命中时返回 null', () => {
    expect(matchSiteRule([rule('other.com', 'never')], 'example.com')).toBeNull();
    expect(matchSiteRule([], 'example.com')).toBeNull();
  });
});

describe('isNeverTranslate', () => {
  it('只有命中且动作是 never 才为真', () => {
    expect(isNeverTranslate([rule('example.com', 'never')], 'example.com')).toBe(true);
    expect(isNeverTranslate([rule('example.com', 'translate')], 'example.com')).toBe(false);
    expect(isNeverTranslate([], 'example.com')).toBe(false);
  });

  it('同域多条规则按首条命中定性，不是 any-never', () => {
    // pickSiteRules 不去重、不排序，`[translate, never]` 同 pattern 今天就能出现在脏存储里。
    // 整条换成 `rules.some(...)` 必须在第一条变红——两种语义在这里结果相反。
    expect(
      isNeverTranslate([rule('example.com', 'translate'), rule('example.com', 'never')], 'example.com'),
    ).toBe(false);
    expect(
      isNeverTranslate([rule('*.example.com', 'translate'), rule('www.example.com', 'never')], 'www.example.com'),
    ).toBe(false);
    expect(
      isNeverTranslate([rule('*.example.com', 'never'), rule('other.com', 'translate')], 'www.example.com'),
    ).toBe(true);
  });
});

describe('resolveSiteScope', () => {
  it('首条命中 content-only → true，full-page → false', () => {
    expect(resolveSiteScope([rule('example.com', 'content-only')], 'example.com')).toBe(true);
    expect(resolveSiteScope([rule('example.com', 'full-page')], 'example.com')).toBe(false);
  });

  it('未命中或首条命中是 never / translate → null（不覆盖范围，交给全局默认）', () => {
    expect(resolveSiteScope([], 'example.com')).toBeNull();
    expect(resolveSiteScope([rule('other.com', 'content-only')], 'example.com')).toBeNull();
    expect(resolveSiteScope([rule('example.com', 'never')], 'example.com')).toBeNull();
    expect(resolveSiteScope([rule('example.com', 'translate')], 'example.com')).toBeNull();
  });

  it('通配符与首条命中优先级：自上而下首条定性', () => {
    expect(resolveSiteScope([rule('*.example.com', 'content-only')], 'www.example.com')).toBe(true);
    expect(resolveSiteScope([rule('*.example.com', 'full-page')], 'a.b.example.com')).toBe(false);
    expect(
      resolveSiteScope(
        [rule('example.com', 'full-page'), rule('example.com', 'content-only')],
        'example.com',
      ),
    ).toBe(false);
    expect(
      resolveSiteScope(
        [rule('example.com', 'translate'), rule('example.com', 'content-only')],
        'example.com',
      ),
    ).toBeNull();
    expect(
      resolveSiteScope(
        [rule('*.example.com', 'never'), rule('www.example.com', 'content-only')],
        'www.example.com',
      ),
    ).toBeNull();
  });
});

describe('resolveEffectiveMainContentOnly：弹窗临时切换 > 站点规则 > 全局默认', () => {
  it('无临时切换、无站点范围规则时取全局默认（true / false 两侧都要）', () => {
    expect(resolveEffectiveMainContentOnly([], 'example.com', true, null)).toBe(true);
    expect(resolveEffectiveMainContentOnly([], 'example.com', false, null)).toBe(false);
    expect(resolveEffectiveMainContentOnly([rule('example.com', 'never')], 'example.com', false, null)).toBe(false);
    expect(resolveEffectiveMainContentOnly([rule('example.com', 'translate')], 'example.com', true, null)).toBe(true);
  });

  it('站点规则 content-only / full-page 覆盖全局默认', () => {
    expect(
      resolveEffectiveMainContentOnly([rule('example.com', 'content-only')], 'example.com', false, null),
    ).toBe(true);
    expect(
      resolveEffectiveMainContentOnly([rule('example.com', 'full-page')], 'example.com', true, null),
    ).toBe(false);
  });

  it('弹窗临时切换压过站点规则与全局默认（两侧都要）', () => {
    expect(
      resolveEffectiveMainContentOnly([rule('example.com', 'content-only')], 'example.com', true, false),
    ).toBe(false);
    expect(
      resolveEffectiveMainContentOnly([rule('example.com', 'full-page')], 'example.com', false, true),
    ).toBe(true);
  });

  it('完整优先级矩阵：override > 规则 > 默认', () => {
    const rules = [rule('*.example.com', 'content-only')];
    // 规则命中（content-only）覆盖默认 false
    expect(resolveEffectiveMainContentOnly(rules, 'www.example.com', false, null)).toBe(true);
    // 临时覆盖 false 压过 content-only 规则
    expect(resolveEffectiveMainContentOnly(rules, 'www.example.com', true, false)).toBe(false);
    // 临时覆盖 true 压过 full-page 规则
    const full = [rule('*.example.com', 'full-page')];
    expect(resolveEffectiveMainContentOnly(full, 'www.example.com', true, null)).toBe(false);
    expect(resolveEffectiveMainContentOnly(full, 'www.example.com', false, true)).toBe(true);
    // 无关主机名不吃规则，回落默认
    expect(resolveEffectiveMainContentOnly(rules, 'other.org', true, null)).toBe(true);
    expect(resolveEffectiveMainContentOnly(rules, 'other.org', false, null)).toBe(false);
  });
});
