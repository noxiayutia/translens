import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_TRANSLATE_HINT_KEY,
  CURRENT_VERSION,
  DEFAULT_SETTINGS,
  LEGACY_PROFILE_ID,
  SELECT_ENGINE_PROBLEM,
  NO_ENGINE_PROBLEM,
  NO_MODEL_PROBLEM,
  PROVIDER_PRESETS,
  SETTINGS_KEY,
  UNKNOWN_KIND_PROBLEM,
  buildAutoTranslateHint,
  createProfileId,
  firstUsableProfileId,
  isEngineReady,
  parseAutoTranslateHint,
  isAllowedBaseUrl,
  loadSettings,
  loadUiSettings,
  mergeSettings,
  resolveEngine,
  saveSettings,
  type EngineProfile,
} from '../../src/shared/settings';
import { TranslationCache } from '../../src/core/cache';
import { MemoryStorage } from '../helpers/memory-storage';
import { openAiCompatEngine } from '../../src/engines/openai-compat';

/** 构造一份形状完整合法的档案；`over` 覆盖单个字段，用例只写自己在意的那部分。 */
function profile(over: Partial<EngineProfile> = {}): EngineProfile {
  return {
    id: 'p1',
    label: '我的 DeepSeek',
    kind: 'openai-compat',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat'],
    activeModel: 'deepseek-chat',
    apiKey: 'sk-keep',
    ...over,
  };
}

describe('mergeSettings', () => {
  it('空对象得到完整默认值', () => {
    expect(mergeSettings({})).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS.engineId).toBe('');
    expect(DEFAULT_SETTINGS.profiles).toEqual([]);
    // `CURRENT_VERSION` 曾经在这里钉成字面值（理由是"改它必须是有意识的动作"）。T5 起改成
    // **下限**断言：抬版点是硬约束（T5 写 7、T4 在其上写 8），钉死字面值会让每一次合法抬版都变红，
    // 而"两个分支各自写 7"恰恰是这一批最容易出的错。这里保住的牙是**不许回退**：谁把版本号改小
    // 或者删成 0，当场红。字面值本身由迁移用例（读 v5 数据 → 版本抬到当前版本）间接钉着。
    expect(CURRENT_VERSION).toBeGreaterThanOrEqual(7);
  });

  /**
   * P3：默认并发 3 → 6。三条真机依据（台账 `docs/qa/2026-09-24-concurrency-report.md`）：
   * - 宽窗口（服务商同时允许 8 路）时并发 6 是并发 3 的 **1.65 倍**（601 段页面 12.9 秒 → 7.8 秒）；
   * - 窄窗口（只允许 1 路）时并发 6 只比并发 3 慢约 5%（17.3 秒 vs 16.5 秒），**两边失败段都是 0**
   *   ——提并发不再以丢段落地为代价（那是 P2 那版的行为）；
   * - 这个值是**上限**而不是恒定的宽度：阀从 2 路起步（slow start）、撞 429 自动降一档、
   *   轮末还会补译一遍。既然它自己会往下收，默认就该取高的那一头。
   */
  it('默认并发是 6（它是上限，阀会自己降下来）', () => {
    expect(DEFAULT_SETTINGS.concurrency).toBe(6);
    expect(mergeSettings({}).concurrency).toBe(6);
  });

  it('保留用户已设置的值', () => {
    const merged = mergeSettings({ targetLang: 'ja', engineId: 'openai-compat' });
    expect(merged.targetLang).toBe('ja');
    expect(merged.engineId).toBe('openai-compat');
  });

  it('补齐缺失字段', () => {
    const merged = mergeSettings({ targetLang: 'ja' });
    expect(merged.displayMode).toBe(DEFAULT_SETTINGS.displayMode);
    expect(merged.profiles).toEqual([]);
  });

  it('忽略类型不符的值', () => {
    const merged = mergeSettings({ concurrency: '很多' as unknown as number, siteRules: 'not-an-array' as unknown as [] });
    expect(merged.concurrency).toBe(DEFAULT_SETTINGS.concurrency);
    expect(merged.siteRules).toEqual([]);
  });

  it('过滤掉结构不完整的站点规则与术语', () => {
    const merged = mergeSettings({
      siteRules: [{ pattern: '*.a.com', action: 'never' }, { pattern: 'x' }, null],
      glossary: [{ from: 'DSH', to: 'DeepSeek Harness' }, { from: 'only' }],
    });
    expect(merged.siteRules).toEqual([{ pattern: '*.a.com', action: 'never' }]);
    expect(merged.glossary).toEqual([{ from: 'DSH', to: 'DeepSeek Harness' }]);
  });

  it('数字超出合理范围时夹紧', () => {
    expect(mergeSettings({ concurrency: 999 }).concurrency).toBe(8);
    expect(mergeSettings({ concurrency: 0 }).concurrency).toBe(1);
  });

  it('对任意非对象输入都不抛错', () => {
    for (const raw of [null, undefined, 42, 'x', true, [], [1, 2], () => 1, Symbol('s')]) {
      expect(() => mergeSettings(raw)).not.toThrow();
      expect(mergeSettings(raw)).toEqual(DEFAULT_SETTINGS);
    }
  });

  describe('profiles 的反序列化边界（逐条归一化，脏条目丢掉而不是崩）', () => {
    it('非数组一律当没有档案', () => {
      for (const raw of [null, undefined, 'x', 42, {}]) {
        expect(mergeSettings({ profiles: raw as unknown as EngineProfile[] }).profiles).toEqual([]);
      }
    });

    it('缺 id / id 非字符串的条目被跳过：engineId 靠 id 引用，没有 id 的档案无法被指向', () => {
      const merged = mergeSettings({
        profiles: [
          { label: '没有 id', baseUrl: 'https://a.example/v1' },
          { id: 42, label: 'id 不是字符串' },
          { id: '   ' },
          profile({ id: 'good' }),
        ] as unknown as EngineProfile[],
      });
      expect(merged.profiles.map((item) => item.id)).toEqual(['good']);
    });

    it('重复 id 只留第一个：engineId 只能有一个指代对象', () => {
      const merged = mergeSettings({
        profiles: [profile({ id: 'dup', label: '第一个' }), profile({ id: 'dup', label: '第二个' })],
      });
      expect(merged.profiles).toHaveLength(1);
      expect(merged.profiles[0].label).toBe('第一个');
    });

    it('合法条目字段一字不差地保留；label 空白按「我的接口」处理', () => {
      const merged = mergeSettings({ profiles: [profile()] });
      expect(merged.profiles).toEqual([profile()]);
      expect(mergeSettings({ profiles: [profile({ label: '   ' })] }).profiles[0].label).toBe('我的接口');
      expect(mergeSettings({ profiles: [profile({ label: 42 as unknown as string })] }).profiles[0].label).toBe('我的接口');
    });

    it('apiKey 缺失或脏值补空串；旧 model 字段不再读，v4 的 models / activeModel 都补空', () => {
      const merged = mergeSettings({
        profiles: [{ id: 'p', apiKey: null, model: 7 }] as unknown as EngineProfile[],
      });
      expect(merged.profiles[0]).toEqual({ id: 'p', label: '我的接口', kind: 'openai-compat', baseUrl: '', models: [], activeModel: '', apiKey: '' });
    });
  });

  it('只有一份真相：engineConfig / providerPreset 不再是设置字段，脏输入里出现也不会带出来', () => {
    const merged = mergeSettings({
      engineConfig: { apiKey: 'sk-x', baseUrl: 'https://a.example/v1', model: 'm' },
      providerPreset: 'deepseek',
    } as unknown as Record<string, unknown>);
    expect('engineConfig' in merged).toBe(false);
    expect('providerPreset' in merged).toBe(false);
  });

  it('v4 起 model 不再是档案字段：脏输入里出现也不会被带出来', () => {
    const merged = mergeSettings({
      profiles: [{ id: 'p', model: 'ghost', models: ['real'], activeModel: 'real' }],
    });
    expect(merged.profiles[0]).toEqual({
      id: 'p',
      label: '我的接口',
      kind: 'openai-compat',
      baseUrl: '',
      models: ['real'],
      activeModel: 'real',
      apiKey: '',
    });
  });

  it('版本号必须能原样读回（迁移要靠它判断来源版本）', () => {
    expect(mergeSettings({ version: 99 }).version).toBe(99);
    expect(mergeSettings({ version: 'v2' }).version).toBe(CURRENT_VERSION);
    expect(mergeSettings({ version: 0 }).version).toBe(CURRENT_VERSION);
    expect(mergeSettings({ version: 1.5 }).version).toBe(CURRENT_VERSION);
    expect(mergeSettings({}).version).toBe(CURRENT_VERSION);
    expect(mergeSettings({ version: 2 }, 3).version).toBe(3);
  });

  it('不共享默认值里的可变对象', () => {
    expect(mergeSettings({}).siteRules).not.toBe(DEFAULT_SETTINGS.siteRules);
    expect(mergeSettings({}).glossary).not.toBe(DEFAULT_SETTINGS.glossary);
    expect(mergeSettings({}).profiles).not.toBe(DEFAULT_SETTINGS.profiles);
  });
});

describe('显示模式（默认值、迁移）', () => {
  it('默认是「仅译文」', () => {
    expect(DEFAULT_SETTINGS.displayMode).toBe('translated-only');
    expect(mergeSettings({}).displayMode).toBe('translated-only');
    expect(mergeSettings({ targetLang: 'ja' }).displayMode).toBe('translated-only');
  });

  it('保留用户明确选过的双语', () => {
    expect(mergeSettings({ displayMode: 'bilingual' }).displayMode).toBe('bilingual');
    expect(mergeSettings({ displayMode: 'translated-only' }).displayMode).toBe('translated-only');
  });

  it("把老数据里的 'replace' 迁移成 'translated-only'，而不是回落", () => {
    // 老用户的存储里就是 'replace'（v1 时代的"整页替换"）。当成未知值处理会退回**默认值**，
    // 于是默认值哪天再变一次，他们就会莫名其妙地被切回双语——那正是他们当年特意改掉的默认行为。
    // 所以映射写死成 'translated-only'，与当前的默认值是不是它无关（这条断言不引用
    // DEFAULT_SETTINGS，正是为了在默认值改变时仍然有意义）。
    expect(mergeSettings({ displayMode: 'replace' }).displayMode).toBe('translated-only');
    expect(mergeSettings({ displayMode: 'replace', version: 1 }).displayMode).toBe('translated-only');
  });

  it('不认识的显示模式退回默认值', () => {
    for (const raw of ['nope', '', null, 42, {}, []]) {
      expect(mergeSettings({ displayMode: raw }).displayMode).toBe(DEFAULT_SETTINGS.displayMode);
    }
  });

  it('loadSettings 读到老数据时就完成迁移（不需要用户再改一次设置）', async () => {
    const area = new MemoryStorage();
    await area.set({ [SETTINGS_KEY]: { version: 1, displayMode: 'replace' } });
    expect((await loadSettings(area)).displayMode).toBe('translated-only');
  });

  describe('v1 → v2：冻结的 displayMode 要迁到新默认', () => {
    /**
     * 这一条是实测踩出来的：用户配完 DeepSeek（点过保存）之后升级到「仅译文」，
     * 页面上却还是双语。原因是 `saveSettings` 是**整份覆盖**——那次保存把当时的默认值
     * `bilingual` 一起冻结进了存储，而它是个合法值，程序没有理由覆盖它。
     *
     * v1 时代设置页与弹窗都没有改显示模式的界面，所以存储里的 `bilingual` 一定是冻结的
     * 默认值，不是用户的选择。因此按版本号迁移是安全的，也是唯一能让老用户拿到新默认的办法。
     */
    it('v1 存储里的 bilingual 迁成 translated-only', async () => {
      const area = new MemoryStorage();
      await area.set({ [SETTINGS_KEY]: { version: 1, displayMode: 'bilingual' } });
      expect((await loadSettings(area)).displayMode).toBe('translated-only');
    });

    it('v2 存储里的 bilingual 是用户真的选过的，不能动', async () => {
      const area = new MemoryStorage();
      await area.set({ [SETTINGS_KEY]: { version: 2, displayMode: 'bilingual' } });
      expect((await loadSettings(area)).displayMode).toBe('bilingual');
    });

    it('迁移只看版本号，v1 里已经是 translated-only 的保持不动', async () => {
      const area = new MemoryStorage();
      await area.set({ [SETTINGS_KEY]: { version: 1, displayMode: 'translated-only' } });
      expect((await loadSettings(area)).displayMode).toBe('translated-only');
    });

    it('读完之后版本号被标成当前版本，不会每次加载都再迁一遍', async () => {
      const area = new MemoryStorage();
      await area.set({ [SETTINGS_KEY]: { version: 1, displayMode: 'bilingual' } });
      const settings = await loadSettings(area);
      expect(settings.version).toBe(CURRENT_VERSION);
    });
  });
});

describe('BaseURL 校验（它决定 API Key 发往哪里，逐档案生效）', () => {
  const baseUrlOf = (value: unknown): string =>
    mergeSettings({ profiles: [{ id: 'p', baseUrl: value } as unknown as EngineProfile] }).profiles[0].baseUrl;

  it('接受 https 地址并去掉首尾空白', () => {
    expect(baseUrlOf('https://api.deepseek.com/v1')).toBe('https://api.deepseek.com/v1');
    expect(baseUrlOf('  https://api.deepseek.com/v1  ')).toBe('https://api.deepseek.com/v1');
  });

  it('拒绝非 https 的远端地址：归一化成空串，绝不悄悄换成另一个真实端点', () => {
    // 档案的 apiKey 就存进同一条目里——非法地址若"退回默认值"，等于把用户的 Key
    // 发给另一个服务商。空串让引擎在翻译时明确报「尚未填写接口地址」，不发任何请求。
    for (const raw of ['http://evil.example', '//evil.example', 'file:///etc/passwd', 'javascript:alert(1)']) {
      expect(baseUrlOf(raw)).toBe('');
    }
    expect(baseUrlOf('http://evil.example')).not.toContain('openai');
  });

  it('放行本机回环地址的 http（本地推理服务）', () => {
    expect(baseUrlOf('http://localhost:11434/v1')).toBe('http://localhost:11434/v1');
    expect(baseUrlOf('http://127.0.0.1:11434/v1')).toBe('http://127.0.0.1:11434/v1');
  });

  it('拒绝连不上主机的地址与非字符串', () => {
    for (const raw of ['not a url', '', 'https://', 42, null]) {
      expect(baseUrlOf(raw)).toBe('');
    }
  });
});

describe('档案解析：resolveEngine 是唯一一处「engineId → 引擎 + 配置」', () => {
  it('engineId 命中某个档案 → OpenAI 兼容引擎 + 那份档案的配置（逐字段）', () => {
    const { engine, config } = resolveEngine({ engineId: 'p1', profiles: [profile()] });
    expect(engine?.id).toBe('openai-compat');
    expect(config).toEqual({
      apiKey: 'sk-keep',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
    });
  });

  it('多档案时各解析各的：命中的那份胜出，不混字段', () => {
    const { engine, config } = resolveEngine({
      engineId: 'p2',
      profiles: [profile(), profile({ id: 'p2', apiKey: 'sk-b', baseUrl: 'https://b.example/v1', models: ['m2'], activeModel: 'm2' })],
    });
    expect(engine?.id).toBe('openai-compat');
    expect(config).toEqual({ apiKey: 'sk-b', baseUrl: 'https://b.example/v1', model: 'm2' });
  });

  /**
   * 「没有可用引擎」的**四种形状走同一条路**（这是本单元最核心的一条语义变更）：
   * `''`（首装）、残留的 `'google'`、`'openai-compat'` 这类**裸引擎 id**、被别处删掉的档案 id。
   * 一个特例都不许有——写「若 engineId === 'google' 则…」的补丁就是第二个解析点。
   */
  it('engineId 不指向任何现存档案 → 没有可用引擎 + 那句可行动的话，不抛错', () => {
    for (const engineId of ['', 'google', 'openai-compat', '已删掉的']) {
      const resolved = resolveEngine({ engineId, profiles: [profile()] });
      expect(resolved.engine).toBeNull();
      expect(resolved.config).toEqual({});
      expect(resolved.problem).toBe(SELECT_ENGINE_PROBLEM);
    }
  });

  /**
   * 上面那条断言的是"等于常量"，这条断言的是**常量自己的字面**。
   *
   * 为什么两条都要：所有界面断言都走常量（规格 §7.3 第 18 条的唯一来源纪律），那条纪律的另一面
   * 就是"常量被改坏了没人管"——把 `NO_ENGINE_PROBLEM` 改一个字符，界面那几条一起绿（两边同源）。
   * 这条与下面那条**字面整句**断言一起，是那个缺口的守卫（字面那条更硬）。
   * 它同时也是验收 §8.13（那句话必须**说清是什么事**、**说清去哪儿**）。
   *
   * ⚠ **实测更正（S8 全量跑出来的第一处真实红，不是推演）**：原计划写的
   * `toContain('没有可用引擎')` 对规格 §6.1 钉住的字面 `还没有可用的翻译引擎，…` **不成立**
   * ——它是 `还没有可用` + `的翻译引擎`，「没有可用引擎」六个字并不连续。规格 §8.13 / §7.3 第 18 条
   * 写的是**概念名**，§6.1 钉的是**字面**（三处逐字相同），两者在这一点上互相矛盾。
   * 文案以 §6.1 为准（唯一来源、且 T3 的 README 逐字引用它），所以这里断言这句话里**真正存在**
   * 的那几个词：`没有可用` + `翻译引擎` = 「是什么事」，`设置页` + `服务商档案` = 「去哪儿」。
   * **四条词各自都被单字符变异杀过**（分四次独立运行，读数见实施报告）：
   * 可→能 / 擎→挚 / 页→项 / 档→挡。
   */
  it('那句话本身：说清是什么事、说清去哪儿（改一个字就红）', () => {
    expect(NO_ENGINE_PROBLEM).toContain('没有可用');
    expect(NO_ENGINE_PROBLEM).toContain('翻译引擎');
    expect(NO_ENGINE_PROBLEM).toContain('设置页');
    expect(NO_ENGINE_PROBLEM).toContain('服务商档案');
  });

  /**
   * 常量**字面**的最强形态：整句钉死。与上面那条词级断言是**两条独立的 `it`**，这一点是刻意的
   * ——vitest 在一条用例里遇到首个失败就抛出，合成一条的话 `toBe` 会永远挡在四条词级断言前面，
   * 那四条词从此拿不到自己的读数（也就无法证明它们不是装饰）。
   *
   * 牙：改**任意一个字符**都红。上面那四条词级断言各自只对一处改动敏感，本条对全部改动敏感。
   */
  it('那句话的字面被整句钉死（改一个字符就红）', () => {
    expect(NO_ENGINE_PROBLEM).toBe('还没有可用的翻译引擎，去设置页添加一个服务商档案');
  });

  it('config.model 取的是 activeModel，不是清单里的其它项', () => {
    const { config } = resolveEngine({
      engineId: 'p1',
      profiles: [profile({ models: ['a', 'b', 'c'], activeModel: 'b' })],
    });
    expect(config.model).toBe('b');
  });

  /**
   * §3.3 那句话的**唯一来源**。
   *
   * 为什么这条用例非存在不可：引擎自己只会说「尚未填写模型名，请在设置中配置」——那是通用
   * OpenAI 兼容适配器的说法，它不知道"档案""模型清单"这些词，用户照它去"设置"里找不到该点
   * 哪儿。规格要的是**可行动**的一句（点「添加模型」），它只能由 `resolveEngine` 给出。
   */
  it('档案没有当前模型：给出规格 §3.3 那句可读原因', () => {
    const empty = resolveEngine({ engineId: 'p1', profiles: [profile({ models: [], activeModel: '' })] });
    // 送给引擎的仍然是空串（`config.model` 的语义没变），可读的那句话另走 `problem`。
    expect(empty.config.model).toBe('');
    expect(empty.problem).toBe(NO_MODEL_PROBLEM);
    expect(empty.problem).toContain('还没有模型');
    // 光有"还没有模型"还不够：它得说清去哪儿动手。规格 §3.3 的两个指路词一个都不能少。
    expect(empty.problem).toContain('添加模型');
    expect(empty.problem).toContain('拉取可用模型');
  });

  /**
   * 上面那半的**成对反例**，独立成一条用例而不是挤在同一条里：同一条里先失败的那条断言会把
   * 后面的读数藏起来（本仓教训），而这条要在"`problem` 恒真"的变异下单独亮红。
   *
   * 它杀的是恒真式：若 `problem` 无脑恒有值，弹窗会在**能用**的配置上也报"还没有模型"，
   * 用户按那句提示去添加一个已经有的模型。
   */
  it('能用的配置不背那句"没有可用引擎"：命中档案且模型齐全时一个 problem 都没有', () => {
    expect(resolveEngine({ engineId: 'p1', profiles: [profile()] }).problem).toBeUndefined();
    // 反例半边：同一个档案、只是没有当前模型——给的是**另一句**（NO_MODEL_PROBLEM），
    // 不是"没有可用引擎"（两句话的处置完全不同：一个去加模型，一个去加档案）。
    const noModel = resolveEngine({ engineId: 'p1', profiles: [profile({ models: [], activeModel: '' })] });
    expect(noModel.engine).not.toBeNull();
    expect(noModel.problem).toBe(NO_MODEL_PROBLEM);
    expect(noModel.problem).not.toBe(NO_ENGINE_PROBLEM);
  });
});

/**
 * 「零请求」这半是**构造性**的，不是新增的闸：`openai-compat` 的空 `model` 闸在 `fetch`
 * 之前就抛 AUTH（`src/engines/openai-compat.ts:64-67`）。
 *
 * 为什么还要有用例：`resolveEngine` 与引擎分处两层，谁改动都不该悄悄把"带空 model 打接口"
 * 放出去——上一个 `deepseek` 事故的形状就是"带着空配置发请求换回一句服务商 400"。这条用例把
 * **两层之间的接缝**钉住：`resolveEngine` 交出来的空 model 配置，送到真引擎手里也是一个请求
 * 都不发。成对的那半（填上 `activeModel` → 恰好一次请求、请求体带这个名字）防的是"整条路
 * 根本不发请求"的实现把前半蒙过去。
 */
describe('零请求的构造性保证：空 model 的配置连一次 fetch 都到不了', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('档案没有当前模型：引擎在 fetch 之前抛 AUTH（成对：填上 activeModel 就恰好发一次）', async () => {
    const calls: Array<{ model: string }> = [];
    vi.stubGlobal('fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
      // 只留 `model` 一个字段：断言要比的是"用了哪个模型发出去的"，不是整份请求体的形状。
      calls.push({ model: (JSON.parse(String(init?.body)) as { model: string }).model });
      return new Response(JSON.stringify({ choices: [{ message: { content: '<<<1>>> 你好' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const signal = new AbortController().signal;
    const request = { texts: ['Hello'], from: 'auto', to: 'zh-Hans', signal };
    /**
     * 先收下错误、再断言，而且**先读 `calls` 再读错误码**——顺序是有意的。
     *
     * `await expect(...).rejects.toMatchObject({code:'AUTH'})` 在"根本没抛"或"抛了别的码"时会
     * 先失败，把后面那句 `calls` 的读数整个藏起来（本仓教训：同一条用例里先失败的断言会遮住
     * 后面的）。本单元的主断言是**零请求**，所以它必须第一个读到。
     */
    const translateQuietly = async (config: Parameters<typeof openAiCompatEngine.translate>[1]) => {
      const error: { current?: unknown } = {};
      try {
        await openAiCompatEngine.translate(request, config);
      } catch (raw) {
        error.current = raw;
      }
      return error.current;
    };

    const empty = resolveEngine({ engineId: 'p1', profiles: [profile({ models: ['m-1'], activeModel: '' })] });
    expect(empty.config.model).toBe('');
    const emptyError = await translateQuietly(empty.config);
    expect(calls).toEqual([]);
    expect(emptyError).toMatchObject({ name: 'EngineError', code: 'AUTH' });

    // 成对的另一半：只把 activeModel 填上，同一个引擎就真的发一次、且请求体带着那个名字。
    const filled = resolveEngine({ engineId: 'p1', profiles: [profile({ models: ['m-1'], activeModel: 'm-1' })] });
    expect(filled.config.model).toBe('m-1');
    // 两半都不放松：既断言"这一次真的成功了"（`resolves` 与上面对称），也断言请求体的 model。
    await expect(openAiCompatEngine.translate(request, filled.config)).resolves.toEqual(['你好']);
    expect(calls).toEqual([{ model: 'm-1' }]);
  });

  /**
   * 「没有可用引擎 ⇒ 零请求」的**单元层**成对用例。
   *
   * 反面：`engineId: 'openai-compat'`（一个**裸引擎 id**，不是任何档案的 id）今天能命中
   * `getEngine` 并返回那个引擎——本单元之后它和 `''`、`'google'`、失效档案 id 走同一条路。
   * 正面：同一个 `resolveEngine`，`engineId` 换成有 `activeModel` 的档案 id，请求能真的发出去
   * （否则"整条链路根本不发请求"的实现也能让反面通过）。
   */
  it('没有可用引擎时不构造任何引擎、零请求（成对：换成真档案就恰好发一次）', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: '<<<1>>> 你好' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    const signal = new AbortController().signal;

    const none = resolveEngine({ engineId: 'openai-compat', profiles: [] });
    expect(none.engine).toBeNull();
    expect(none.problem).toBe(NO_ENGINE_PROBLEM);

    const usable = resolveEngine({ engineId: 'p1', profiles: [profile()] });
    expect(usable.engine).not.toBeNull();
    await usable.engine?.translate({ texts: ['Hello'], from: 'auto', to: 'zh-Hans', signal }, usable.config);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

/**
 * `activeModel` 是**空白串**（不是空串）时的那一格。
 *
 * `mergeSettings` 会把空白 trim 成空串，所以这一格只能由脏输入或"手写了一份 profile 对象"的
 * 调用方造出来——正因如此它容易被漏掉，而判据一旦写成 `activeModel.length === 0` 就会漏过它：
 * 档案被判成"能用"（没有 `problem`，弹窗不提示），可引擎那边 `(config.model ?? '').trim()` 之后
 * 是空的，用户拿到的是一句他自己照着找不到去哪儿的「尚未填写模型名」。
 *
 * 两半分别在两层上钉：`resolveEngine` 认它（`problem` 给出来），引擎也认它（抛 AUTH、零请求）。
 * 后一半是构造性的（引擎本来就 trim），但它同时证明了"空白串根本发不出请求"，所以这一格不需要
 * 任何新闸。
 */
describe('档案的当前模型是空白串：与"没有模型"同一条判据（两层都不许漏）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('只填了空格的模型名：resolveEngine 与引擎都按"没有模型"处理，且零请求', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async () => {
      calls.push('fetch');
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const blank = resolveEngine({ engineId: 'p1', profiles: [profile({ models: ['  '], activeModel: '  ' })] });
    expect(blank.problem).toBe(NO_MODEL_PROBLEM);
    expect(blank.config.model).toBe('  ');

    // 同样是"先收下错误、先读 `calls` 再读错误码"，理由见上一条用例。
    let blankError: unknown;
    try {
      await openAiCompatEngine.translate(
        { texts: ['Hello'], from: 'auto', to: 'zh-Hans', signal: new AbortController().signal },
        blank.config,
      );
    } catch (raw) {
      blankError = raw;
    }
    expect(calls).toEqual([]);
    expect(blankError).toMatchObject({ name: 'EngineError', code: 'AUTH' });
  });
});

describe('createProfileId：新建档案的稳定唯一 id', () => {
  it('非空、互不相同，且不拿 label 当 id', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 50; i += 1) ids.add(createProfileId());
    for (const id of ids) expect(id.trim().length).toBeGreaterThan(0);
    expect(ids.size).toBe(50);
    expect(ids.has('我的 DeepSeek')).toBe(false);
  });
});

describe('迁移 v2 → v3：单份 engineConfig 折成一个档案', () => {
  const v2Config = {
    engineId: 'openai-compat',
    engineConfig: { apiKey: 'sk-ds', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  };

  it('openai-compat + DeepSeek 预设 → 一个档案，字段一字不差，engineId 变成档案 id', async () => {
    const area = new MemoryStorage();
    await area.set({ [SETTINGS_KEY]: { version: 2, ...v2Config, providerPreset: 'deepseek' } });
    const settings = await loadSettings(area);
    expect(settings.profiles).toEqual([
      {
        id: LEGACY_PROFILE_ID,
        label: 'DeepSeek',
        kind: 'openai-compat',
        baseUrl: 'https://api.deepseek.com/v1',
        models: ['deepseek-chat'],
        activeModel: 'deepseek-chat',
        apiKey: 'sk-ds',
      },
    ]);
    expect(settings.engineId).toBe(LEGACY_PROFILE_ID);
    expect(settings.version).toBe(CURRENT_VERSION);
  });

  it('label 取迁移当时 providerPreset 对应的服务商名；custom / 缺失 / 脏值用「我的接口」', async () => {
    const cases: Array<[unknown, string]> = [
      ['openai', 'OpenAI'],
      ['deepseek', 'DeepSeek'],
      ['ollama', 'Ollama（本机）'],
      ['custom', '我的接口'],
      [undefined, '我的接口'],
      ['claude', '我的接口'],
    ];
    for (const [preset, label] of cases) {
      const area = new MemoryStorage();
      await area.set({ [SETTINGS_KEY]: { version: 2, ...v2Config, providerPreset: preset } });
      const settings = await loadSettings(area);
      expect(settings.profiles.map((item) => item.label)).toEqual([label]);
    }
  });

  it('engineId 是 google 时不产生档案；v5 那一步再把它抹成空串（那份 engineConfig 多半是没选过的残留）', async () => {
    const area = new MemoryStorage();
    await area.set({
      [SETTINGS_KEY]: {
        version: 2,
        engineId: 'google',
        providerPreset: 'deepseek',
        engineConfig: { apiKey: 'sk-ds', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
      },
    });
    const settings = await loadSettings(area);
    expect(settings.profiles).toEqual([]);
    // v5 迁移把 `'google'` 抹掉了：没有档案可挑，于是落到 `''`（= 没有可用引擎）。
    expect(settings.engineId).toBe('');
  });

  it('engineConfig 坏掉也得到一个空档案而不是崩：字段全按默认补齐', async () => {
    const area = new MemoryStorage();
    await area.set({ [SETTINGS_KEY]: { version: 2, engineId: 'openai-compat', engineConfig: null } });
    const settings = await loadSettings(area);
    expect(settings.profiles).toEqual([
      { id: LEGACY_PROFILE_ID, label: '我的接口', kind: 'openai-compat', baseUrl: '', models: [], activeModel: '', apiKey: '' },
    ]);
    expect(settings.engineId).toBe(LEGACY_PROFILE_ID);
  });

  it('v1 数据按序走两步：displayMode 冻结值迁移 + 档案折叠', async () => {
    const area = new MemoryStorage();
    await area.set({
      [SETTINGS_KEY]: {
        version: 1,
        displayMode: 'bilingual',
        engineId: 'openai-compat',
        providerPreset: 'openai',
        engineConfig: { apiKey: 'sk-oai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
      },
    });
    const settings = await loadSettings(area);
    expect(settings.displayMode).toBe('translated-only');
    expect(settings.profiles).toEqual([
      {
        id: LEGACY_PROFILE_ID,
        label: 'OpenAI',
        kind: 'openai-compat',
        baseUrl: 'https://api.openai.com/v1',
        models: ['gpt-4o-mini'],
        activeModel: 'gpt-4o-mini',
        apiKey: 'sk-oai',
      },
    ]);
    expect(settings.engineId).toBe(LEGACY_PROFILE_ID);
  });

  it('迁移过一次再存回存储（v3）：重复加载不会折出第二个档案，也不动 engineId', async () => {
    const area = new MemoryStorage();
    await area.set({ [SETTINGS_KEY]: { version: 2, ...v2Config, providerPreset: 'deepseek' } });
    const first = await loadSettings(area);
    await saveSettings(first, area);
    // 存储里落定的是 v3 形状：engineConfig / providerPreset 不再存在。
    const raw = (await area.get([SETTINGS_KEY]))[SETTINGS_KEY] as Record<string, unknown>;
    expect(raw.version).toBe(CURRENT_VERSION);
    expect('engineConfig' in raw).toBe(false);
    expect('providerPreset' in raw).toBe(false);
    const second = await loadSettings(area);
    expect(second).toEqual(first);
    expect(second.profiles).toHaveLength(1);
  });

  it('已有 profiles 的 v3 数据即使残留 engineConfig 也不再迁移（幂等）', async () => {
    const area = new MemoryStorage();
    await area.set({
      [SETTINGS_KEY]: {
        version: 3,
        engineId: 'p-a',
        // ⚠ 这里**必须**是 v3 字面量（单 `model`），不能用顶部那个 v4 形状的 `profile()` 夹具。
        // `profile()` 产出的是带 `models` / `activeModel`、**没有** `model` 的档案；拿它种一份
        // `version: 3` 的数据等于伪造一份"v3 里不可能存在"的形状——`liftProfileModels` 会照实
        // 读成"这个档案没有模型"，于是这条用例仍会绿，但它想钉住的"残留 engineConfig 不再折叠"
        // 已经被 v3 → v4 的抬起改写成另一件事了（旧写法实测读数：`activeModel: ''` / `models: []`）。
        profiles: [
          { id: 'p-a', label: '手工档案', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'sk-a' },
        ],
        engineConfig: { apiKey: 'sk-ghost', baseUrl: 'https://ghost.example/v1', model: 'ghost' },
        providerPreset: 'ollama',
      },
    });
    const settings = await loadSettings(area);
    // v3 的档案读出来就是 v4 形状：单 model 抬成清单 + 当前模型，Key / 地址 / 名字一字不差。
    // 幽灵 engineConfig 若被折叠，这里会变成一份 label 为「Ollama（本机）」、Key 为 `sk-ghost`
    // 的 legacy 档案——那才是这条用例真正守着的东西。
    expect(settings.profiles).toEqual([
      {
        id: 'p-a',
        label: '手工档案',
        kind: 'openai-compat',
        baseUrl: 'https://api.deepseek.com/v1',
        models: ['deepseek-chat'],
        activeModel: 'deepseek-chat',
        apiKey: 'sk-a',
      },
    ]);
    expect(settings.engineId).toBe('p-a');
  });

  it('v2 的其它字段原样保留（迁移只动 engineConfig / providerPreset / engineId 三处）', async () => {
    const area = new MemoryStorage();
    await area.set({
      [SETTINGS_KEY]: {
        version: 2,
        ...v2Config,
        targetLang: 'ja',
        displayMode: 'bilingual',
        concurrency: 5,
        glossary: [{ from: 'DSH', to: 'DeepSeek Harness' }],
      },
    });
    const settings = await loadSettings(area);
    expect(settings.targetLang).toBe('ja');
    // v2 存储里的 bilingual 是用户选过的，v3 迁移不许顺手改掉。
    expect(settings.displayMode).toBe('bilingual');
    expect(settings.concurrency).toBe(5);
    expect(settings.glossary).toEqual([{ from: 'DSH', to: 'DeepSeek Harness' }]);
  });
});

describe('迁移 v3 → v4：单 model 抬起成 models + activeModel', () => {
  /**
   * 种一份 v3 形状的设置再按当前代码读出来。
   * 注意 `MemoryStorage` 的构造参数是**配额选项**，不是初始数据——种数据一律走 `area.set`。
   *
   * ⚠ **这里不能给 `model` 写默认参数**（计划原文是 `model: unknown = 'deepseek-chat'`，逐字跑
   * 实测红）：默认参数会把 `loadV3(undefined)` 悄悄换回 `'deepseek-chat'`，于是"整个缺失"那
   * 一半永远种不进去——它测的还是"有 model"，只是看起来像在测缺失。缺省值由调用方显式传。
   *
   * `undefined` = **不写 `model` 键**（标题里的"整个缺失"），不是"写一个 undefined 进去"。
   */
  async function loadV3(model: unknown) {
    const stored: Record<string, unknown> = {
      id: 'p1',
      label: '我的 DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-keep',
    };
    if (model !== undefined) stored.model = model;
    const area = new MemoryStorage();
    await area.set({
      [SETTINGS_KEY]: {
        version: 3,
        engineId: 'p1',
        profiles: [stored],
      },
    });
    return { area, loaded: await loadSettings(area) };
  }

  it('model 有值 → models:[model] + activeModel:model，且 Key / 地址 / 名字一字不差', async () => {
    const { loaded } = await loadV3('deepseek-chat');

    expect(loaded.profiles[0]).toEqual({
      id: 'p1',
      label: '我的 DeepSeek',
      kind: 'openai-compat',
      baseUrl: 'https://api.deepseek.com/v1',
      models: ['deepseek-chat'],
      activeModel: 'deepseek-chat',
      apiKey: 'sk-keep',
    });
    // 读完被标成当前版本（迁移标记），但存储里那份**没被动过**：迁移只发生在读的那一刻。
    expect(loaded.version).toBe(CURRENT_VERSION);
  });

  it('model 是空串或整个缺失 → models:[] + activeModel:""（不是"没有这两个字段"）', async () => {
    for (const model of ['', undefined]) {
      const { loaded } = await loadV3(model);
      expect([model, loaded.profiles[0].models, loaded.profiles[0].activeModel]).toEqual([model, [], '']);
    }
  });

  it('model 首尾空白被 trim 掉再进清单（与 pickModels 同一判据）', async () => {
    const { loaded } = await loadV3('  deepseek-chat  ');
    expect(loaded.profiles[0].models).toEqual(['deepseek-chat']);
    expect(loaded.profiles[0].activeModel).toBe('deepseek-chat');
  });

  it('v1 数据一次走三步：displayMode 冻结值迁移 + 折叠 + 抬起（三条路径收敛到同一形状）', async () => {
    const area = new MemoryStorage();
    await area.set({
      [SETTINGS_KEY]: {
        version: 1,
        displayMode: 'bilingual',
        engineId: 'openai-compat',
        providerPreset: 'deepseek',
        engineConfig: { apiKey: 'sk-ds', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
      },
    });
    const loaded = await loadSettings(area);

    expect(loaded.displayMode).toBe('translated-only');
    expect(loaded.engineId).toBe(LEGACY_PROFILE_ID);
    expect(loaded.profiles).toEqual([
      {
        id: LEGACY_PROFILE_ID,
        label: 'DeepSeek',
        kind: 'openai-compat',
        baseUrl: 'https://api.deepseek.com/v1',
        models: ['deepseek-chat'],
        activeModel: 'deepseek-chat',
        apiKey: 'sk-ds',
      },
    ]);
  });

  it('幂等：v4 数据读回不再变，而且写回存储后**没有 model 字段**（旧字段不残留）', async () => {
    const area = new MemoryStorage();
    await area.set({
      [SETTINGS_KEY]: {
        version: CURRENT_VERSION,
        engineId: 'p1',
        // 脏输入里塞一个旧字段：`pickProfile` 不读它，`saveSettings` 也不该把它带回存储。
        profiles: [{ ...profile(), model: 'ghost' }],
      },
    });
    const loaded = await loadSettings(area);
    expect(loaded.profiles[0]).toEqual(profile());

    await saveSettings(loaded, area);
    const raw = (await area.get([SETTINGS_KEY]))[SETTINGS_KEY] as { profiles: Array<Record<string, unknown>> };
    // 键集合里**没有 `model`** 才是这条用例的牙（旧字段不许残留）；`kind` 是 v6 起档案的正式字段。
    expect(Object.keys(raw.profiles[0]).sort()).toEqual(['activeModel', 'apiKey', 'baseUrl', 'id', 'kind', 'label', 'models']);
  });
});

/**
 * v4 → v5：删掉免费接口之后，存储里 `engineId: 'google'` 的老数据必须改指向一个真的存在的东西。
 *
 * 三条口径（与 `dropFreeEngineSelection` 的注释逐条对应）：
 * 1. **只认 `'google'` 这个字面值**，其余脏值不替用户猜（它们走"没有可用引擎"）；
 * 2. 挑的是**第一个有 `activeModel`** 的档案——夹具里**故意让第一个档案没有当前模型**，
 *    否则"取第一个"与"取第一个可用的"分不开（这是那个判据唯一的杀手）；
 * 3. 迁移**只在读的时候**发生，存储里那份原文一个字节都不动。
 */
describe('迁移 v4 → v5：免费引擎的选择要迁到第一个有当前模型的档案', () => {
  const usable = { id: 'p-usable', label: '配好的', baseUrl: 'https://b.example/v1', models: ['m'], activeModel: 'm', apiKey: 'sk-b' };
  const empty = { id: 'p-empty', label: '没选模型的', baseUrl: 'https://a.example/v1', models: [], activeModel: '', apiKey: 'sk-a' };

  it('engineId 是 google → 数组里第一个 activeModel 非空的档案（不是"第一个档案"）', async () => {
    const area = new MemoryStorage();
    await area.set({ [SETTINGS_KEY]: { version: 4, engineId: 'google', profiles: [empty, usable] } });

    const settings = await loadSettings(area);
    // 牙：判据退化成"取第一个档案"（`profiles[0].id`）时，这里读到的是 `p-empty` → 红。
    expect(settings.engineId).toBe('p-usable');
    expect(settings.version).toBe(CURRENT_VERSION);
  });

  it('engineId 是 google 但一个能用的档案都没有 → 空串（三种形状都走这条路）', async () => {
    const cases: Array<Record<string, unknown>> = [
      // ① 有档案，但全都没有当前模型。
      { version: 4, engineId: 'google', profiles: [empty] },
      // ② 没有任何档案。
      { version: 4, engineId: 'google', profiles: [] },
      // ③ **连 `profiles` 键都没有**（v1/v2 里 `engineId: 'google'` 的老数据就长这样）。
      //    迁移层拿到的是**生数据**：把它直接交给 `firstUsableProfileId` 会在 `.find` 上抛 TypeError，
      //    整个 `loadSettings` 跟着挂——`dropFreeEngineSelection` 里的形状投影就是为这一格存在的。
      { version: 4, engineId: 'google' },
    ];

    for (const record of cases) {
      const area = new MemoryStorage();
      await area.set({ [SETTINGS_KEY]: record });
      expect((await loadSettings(area)).engineId).toBe('');
    }
  });

  it('幂等：连读两次结果相同，且存储里那份原文没被改写（迁移发生在读的那一刻）', async () => {
    const area = new MemoryStorage();
    await area.set({ [SETTINGS_KEY]: { version: 4, engineId: 'google', profiles: [usable] } });

    const first = await loadSettings(area);
    const second = await loadSettings(area);
    expect(first.engineId).toBe('p-usable');
    expect(second.engineId).toBe(first.engineId);
    // 落盘要等用户下一次改动触发 `saveSettings` 的整份覆盖写；读不写存储
    // （与既有的「打开页面不写存储：迁移发生在读的那一刻」同一条口径）。
    const stored = (await area.get([SETTINGS_KEY]))[SETTINGS_KEY] as Record<string, unknown>;
    expect(stored.version).toBe(4);
    expect(stored.engineId).toBe('google');
  });

  it('只有 v4 那一次会挑：迁移产物再读一次不会被改回去（版本号已是 5）', async () => {
    const area = new MemoryStorage();
    await area.set({ [SETTINGS_KEY]: { version: 4, engineId: 'google', profiles: [empty, usable] } });
    const migrated = await loadSettings(area);
    // 用户接着把那个档案的当前模型清空（合法操作：删掉最后一个模型会置空）。
    const cleared = {
      ...migrated,
      profiles: migrated.profiles.map((item) => ({ ...item, models: [], activeModel: '' })),
    };
    await saveSettings(cleared, area);

    // 再读：engineId 仍是迁移当时挑的那个（**没有**因为"它现在没有模型了"被重挑或置空）。
    expect((await loadSettings(area)).engineId).toBe('p-usable');
  });
});

describe('models / activeModel 的反序列化边界', () => {
  /** 种一份 v4 形状（`version` 就是当前版本，所以不触发任何迁移）。 */
  async function loadWith(value: Record<string, unknown>) {
    const area = new MemoryStorage();
    await area.set({
      [SETTINGS_KEY]: {
        version: CURRENT_VERSION,
        engineId: 'p1',
        profiles: [{ id: 'p1', label: 'x', baseUrl: 'https://a.example/v1', apiKey: 'sk', ...value }],
      },
    });
    return loadSettings(area);
  }

  it('models 非数组当空；条目里的非字符串 / 空串 / 重复项一律丢掉，首尾空白 trim', async () => {
    const loaded = await loadWith({ models: ['  a  ', 'a', '', 7, null, 'b', 'b', {}], activeModel: 'a' });
    expect(loaded.profiles[0].models).toEqual(['a', 'b']);
    // 非数组当空（同一判据的另一半）。
    expect((await loadWith({ models: 'a,b' })).profiles[0].models).toEqual([]);
  });

  it('activeModel 不是成员（含空串 / 缺失 / 非字符串）→ 置空，**不替用户挑一个**', async () => {
    for (const activeModel of ['c', '', undefined, 7]) {
      const loaded = await loadWith({ models: ['a', 'b'], activeModel });
      // 关键的一半：不许退化成 `models` 的最后一项——那是"用户没选、插件替他选了"。
      expect([activeModel, loaded.profiles[0].activeModel]).toEqual([activeModel, '']);
    }
  });

  it('activeModel 是成员时原样保留（正面半边）', async () => {
    const loaded = await loadWith({ models: ['a', 'b'], activeModel: 'b' });
    expect(loaded.profiles[0].activeModel).toBe('b');
  });
});

describe('loadSettings / saveSettings', () => {
  it('未存储过时返回默认值', async () => {
    expect(await loadSettings(new MemoryStorage())).toEqual(DEFAULT_SETTINGS);
  });

  it('档案列表保存后能原样读回（含 apiKey：完整读取是给受信页面用的）', async () => {
    const area = new MemoryStorage();
    await saveSettings({ ...DEFAULT_SETTINGS, profiles: [profile()], engineId: 'p1' }, area);
    const settings = await loadSettings(area);
    expect(settings.profiles).toEqual([profile()]);
    expect(settings.engineId).toBe('p1');
  });

  it('缺失版本号的老数据按当前版本读出', async () => {
    const area = new MemoryStorage();
    await area.set({ [SETTINGS_KEY]: { targetLang: 'ja' } });
    const settings = await loadSettings(area);
    expect(settings.targetLang).toBe('ja');
    expect(settings.version).toBe(CURRENT_VERSION);
  });

  it('读取比本代码更新的设置时明确报错而不是静默降级', async () => {
    const area = new MemoryStorage();
    await area.set({ [SETTINGS_KEY]: { version: 99, targetLang: 'ja' } });
    await expect(loadSettings(area)).rejects.toThrow(/99/);
  });

  it('不会用旧 schema 覆盖更新版本的设置', async () => {
    const area = new MemoryStorage();
    await area.set({ [SETTINGS_KEY]: { version: 99, targetLang: 'ja' } });
    await expect(saveSettings({ ...DEFAULT_SETTINGS, targetLang: 'ko' }, area)).rejects.toThrow();
    expect((await area.get([SETTINGS_KEY]))[SETTINGS_KEY]).toEqual({ version: 99, targetLang: 'ja' });
  });

  it('写入时归一化，脏数据进不了存储', async () => {
    const area = new MemoryStorage();
    await saveSettings(
      { ...DEFAULT_SETTINGS, concurrency: 999, version: 0, profiles: '脏' as unknown as EngineProfile[] },
      area,
    );
    const stored = (await area.get([SETTINGS_KEY]))[SETTINGS_KEY];
    expect(stored).toEqual({ ...DEFAULT_SETTINGS, concurrency: 8 });
  });
});

describe('loadUiSettings（内容脚本的投影）', () => {
  it('剥掉**每个**档案的 apiKey；列表渲染比单字段更容易带出值，逐项钉死', async () => {
    const area = new MemoryStorage();
    await saveSettings(
      {
        ...DEFAULT_SETTINGS,
        engineId: 'p2',
        profiles: [
          profile({ id: 'p1', apiKey: 'sk-alpha' }),
          profile({ id: 'p2', apiKey: 'sk-beta' }),
          profile({ id: 'p3', apiKey: 'sk-gamma' }),
        ],
      },
      area,
    );

    const ui = await loadUiSettings(area);
    expect(ui.profiles).toHaveLength(3);
    for (const item of ui.profiles) {
      expect(item).not.toHaveProperty('apiKey');
    }
    // 其余字段照常带出（弹窗/内容脚本要看 label、id、地址、模型）。
    expect(ui.profiles[1]).toEqual({ id: 'p2', label: '我的 DeepSeek', kind: 'openai-compat', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], activeModel: 'deepseek-chat' });
    expect(ui.engineId).toBe('p2');
    expect(ui.targetLang).toBe(DEFAULT_SETTINGS.targetLang);
    const json = JSON.stringify(ui);
    for (const secret of ['sk-alpha', 'sk-beta', 'sk-gamma']) expect(json).not.toContain(secret);
  });

  it('完整读取仍然拿得到每个 Key（service worker 与设置页需要）', async () => {
    const area = new MemoryStorage();
    await saveSettings(
      {
        ...DEFAULT_SETTINGS,
        profiles: [
          profile({ id: 'p1', apiKey: 'sk-alpha' }),
          profile({ id: 'p2', apiKey: 'sk-beta' }),
        ],
      },
      area,
    );
    const settings = await loadSettings(area);
    expect(settings.profiles.map((item) => item.apiKey)).toEqual(['sk-alpha', 'sk-beta']);
  });
});

describe('无扩展环境下的默认存储', () => {
  it('没有显式传入存储区时给出可读的错误', async () => {
    await expect(loadSettings()).rejects.toThrow(/StorageArea/);
    await expect(saveSettings(DEFAULT_SETTINGS)).rejects.toThrow(/StorageArea/);
  });
});

/**
 * 服务商预设（用户实测把模型名填成 `deepseek`（正确值 `deepseek-chat`）拿到
 * 一个界面上看不出原因的 HTTP 400 —— 这类错误用一个下拉就能防住）。
 * v3 起它**只是档案编辑表单的填写捷径**，不再是一个持久化字段；
 * 唯一还读它的地方是 v2 → v3 迁移（用它推导老档案的中文 label）。
 */
describe('服务商预设（PROVIDER_PRESETS，只作为档案模板）', () => {
  it('预填值逐字钉住：OpenAI / DeepSeek / Ollama 的地址与模型名（不确定的服务商不放）', () => {
    const byId = new Map(PROVIDER_PRESETS.map((preset) => [preset.id, preset]));
    expect([...byId.keys()]).toEqual(['custom', 'openai', 'deepseek', 'ollama']);
    expect(byId.get('openai')).toMatchObject({ label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' });
    expect(byId.get('deepseek')).toMatchObject({ label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' });
    expect(byId.get('ollama')).toMatchObject({ label: 'Ollama（本机）', baseUrl: 'http://localhost:11434/v1', model: 'llama3' });
    // 自定义：不预填，保持现状。
    expect(byId.get('custom')?.baseUrl).toBeUndefined();
    expect(byId.get('custom')?.model).toBeUndefined();
  });

  it('每个预填地址都能通过存储层的 BaseURL 校验（填进档案不会反被归一化吞掉）', () => {
    for (const preset of PROVIDER_PRESETS) {
      if (preset.baseUrl !== undefined) expect(isAllowedBaseUrl(preset.baseUrl)).toBe(true);
    }
  });
});

/**
 * 单元 F 第 2 步：档案类型 `kind` 的读取口径、按类型解析、类型感知的第一可用档案判据，
 * 以及 v5 → v6 迁移。
 *
 * ⚠ 两条**本步不写**的成对用例（`azure-translator` 不需要模型所以不报 NO_MODEL_PROBLEM、
 * 同一条数据把 kind 换成 azure 就能发出去）等第 4 步那个适配器真注册进来才有牙——
 * 现在写只能靠硬编码或 `?? true` 蒙对。已记在规格 §12 的欠账清单里。
 */
describe('单元 F 第 2 步：kind 的读取口径（§3.2）', () => {
  /** 牙：把 `pickProfile` 里那行改成"任何情况都填 openai-compat"，第二条红。 */
  it('缺失 / 非字符串 → openai-compat：v5 及更早只存在一个适配器，这是来源唯一，不是替用户猜', () => {
    const { apiKey, baseUrl, id, label, models, activeModel } = profile();
    const bare = { apiKey, baseUrl, id, label, models, activeModel };
    expect(mergeSettings({ profiles: [bare] }).profiles[0].kind).toBe('openai-compat');
    expect(mergeSettings({ profiles: [{ ...bare, kind: 7 }] }).profiles[0].kind).toBe('openai-compat');
  });

  /**
   * 反向那一半：注册表里没有的字符串**原样保留**。
   *
   * 强判成 openai-compat 的后果是拿一份 Azure 的密钥按 OpenAI 协议发一次请求——猜错的
   * 方向恰好是"把用户的密钥发给另一家"。正确下场是 `UNKNOWN_KIND_PROBLEM` + 零请求。
   */
  it('认不出的字符串原样保留，交给解析层判成"用不了 + 一句可行动的话 + 零请求"', () => {
    expect(mergeSettings({ profiles: [profile({ kind: 'azure-translator' })] }).profiles[0].kind).toBe(
      'azure-translator',
    );
    expect(mergeSettings({ profiles: [profile({ kind: '未来版本的类型' })] }).profiles[0].kind).toBe(
      '未来版本的类型',
    );
  });
});

describe('单元 F 第 2 步：resolveEngine 按类型解析（§4.2、§4.3）', () => {
  it('认不出的 kind → engine null + UNKNOWN_KIND_PROBLEM', () => {
    const resolved = resolveEngine({ engineId: 'p1', profiles: [profile({ kind: '未来版本的类型' })] });
    expect(resolved.engine).toBeNull();
    expect(resolved.problem).toBe(UNKNOWN_KIND_PROBLEM);
  });

  /** 成对正例：同一条数据换个本版本认识的 kind 就能用——证明上一条不是"档案本身不可用"。 */
  it('成对：把 kind 换成 openai-compat，同一份档案立刻可用', () => {
    const resolved = resolveEngine({ engineId: 'p1', profiles: [profile({ kind: 'openai-compat' })] });
    expect(resolved.engine?.id).toBe('openai-compat');
    expect(resolved.problem).toBeUndefined();
  });

  /**
   * 三句话必须互不相同。牙在第一条：如果实现图省事让 `UNKNOWN_KIND_PROBLEM = NO_ENGINE_PROBLEM`，
   * 上面那条 `toBe(UNKNOWN_KIND_PROBLEM)` 照样绿（同一个字符串），只有这里会红。
   * 而文案差别是有消费者的：一句"去添加一个服务商档案"会让一个明明配过档案的用户再配一遍。
   */
  it('三句问题文案是三句不同的话（不许复用同一个常量顶替）', () => {
    expect(UNKNOWN_KIND_PROBLEM).not.toBe(NO_ENGINE_PROBLEM);
    expect(UNKNOWN_KIND_PROBLEM).not.toBe(NO_MODEL_PROBLEM);
    expect(NO_ENGINE_PROBLEM).not.toBe(NO_MODEL_PROBLEM);
  });

  it('没有当前模型的 openai-compat 档案仍然报 NO_MODEL_PROBLEM（needsModel 为真那一支一字未改）', () => {
    const resolved = resolveEngine({
      engineId: 'p1',
      profiles: [profile({ kind: 'openai-compat', activeModel: '', models: [] })],
    });
    expect(resolved.engine?.id).toBe('openai-compat');
    expect(resolved.problem).toBe(NO_MODEL_PROBLEM);
  });
});

describe('单元 F 第 2 步：firstUsableProfileId 类型感知（§4.4）', () => {
  /**
   * 保守兜底的**承重处**：认不出的类型按"要模型"处理，所以它没有当前模型时不会被选中。
   *
   * 牙：把 `kindNeedsModel` 的兜底改成 `?? false`，第一条立刻红（那条档案会被当成可用）。
   * 第二条是它的成对：同一个未知 kind 只要有模型就被选中——证明"不可用"是"不认识 **且**
   * 没有模型"两件事合起来的结论，不是"未知一律排除"。
   */
  it('认不出的类型：没有模型不算可用，有模型照样算可用', () => {
    expect(firstUsableProfileId([{ id: 'p1', kind: '未来版本的类型', activeModel: '' }])).toBe('');
    expect(firstUsableProfileId([{ id: 'p1', kind: '未来版本的类型', activeModel: 'm' }])).toBe('p1');
  });

  it('认识的类型维持 v5 语义：openai-compat 无模型不算可用', () => {
    expect(firstUsableProfileId([{ id: 'p1', kind: 'openai-compat', activeModel: '   ' }])).toBe('');
    expect(firstUsableProfileId([{ id: 'p1', kind: 'openai-compat', activeModel: 'm' }])).toBe('p1');
  });
});

/**
 * v5 → v6 **没有迁移步骤**（Batch 1.5 裁决，理由见规格 §8 的更正标注）：`kind` 由读入口
 * `pickKind` 补齐，而 `migrate` 的产物只经过 `mergeSettings`、从不回写磁盘。
 *
 * 下面五条各自钉住一个仍然存在的判据，**没有一条是在为"盖章步骤"补位**——那一步已经连同
 * 它对应用例的旧名字一起删掉了（用例名如果留着会谎称它在测迁移）。
 */
describe('单元 F 第 2 步：v5 → v6 只抬版本号，kind 由读入口补齐（§8 更正后）', () => {
  /**
   * 牙：`CURRENT_VERSION` 改回 5 → 第一条红；把 `pickKind` 的"缺失 → openai-compat"删掉
   * → 第二条红（读出来会是 `undefined`，而 `resolveEngine` 会把它判成"类型不认识"，
   * 全体 v5 老用户一夜之间翻不动页）。
   */
  it('读一份 v5 数据：版本号抬到当前版本，缺失的 kind 由读入口补成 openai-compat', async () => {
    const area = new MemoryStorage();
    await area.set({
      [SETTINGS_KEY]: {
        version: 5,
        engineId: 'p1',
        profiles: [{ id: 'p1', label: '我的 DeepSeek', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], activeModel: 'deepseek-chat', apiKey: 'sk-ds' }],
      },
    });
    const settings = await loadSettings(area);
    expect(settings.version).toBe(CURRENT_VERSION);
    expect(settings.profiles[0].kind).toBe('openai-compat');
    expect(settings.engineId).toBe('p1');
  });

  /**
   * 与上面 `mergeSettings` 层那条「认不出的字符串原样保留」是**同一个判据**，差别只在入口：
   * 这条走的是 `loadSettings`（版本闸门 + migrate + merge 全链），证明"原样保留"不会因为
   * 经过迁移路径而被抹掉。留着的理由就这一条，不假装它在测迁移。
   */
  it('已经写着别的类型的 v5 档案，走存储路径读回来仍是那个类型（读入口不覆盖）', async () => {
    const area = new MemoryStorage();
    await area.set({
      [SETTINGS_KEY]: {
        version: 5,
        engineId: 'p1',
        profiles: [{ id: 'p1', kind: 'azure-translator', label: 'Azure', baseUrl: 'https://api.cognitive.microsofttranslator.com', models: [], activeModel: '', apiKey: 'az' }],
      },
    });
    const settings = await loadSettings(area);
    expect(settings.profiles[0].kind).toBe('azure-translator');
  });

  /**
   * 这条是"为什么盖章步骤不可观测"的**正面证据**：读一次**不改磁盘**。
   * 牙：任何"迁移顺手回写存储"的改动（把盖章结果 `saveSettings` 回去、或在 load 里补写
   * 归一化后的形状）都会让这里红——存储里既没有 kind，版本也还是 5。
   */
  it('读迁移不回写：磁盘上那份还是原样（没有 kind、版本仍是 5）', async () => {
    const area = new MemoryStorage();
    const stored = {
      version: 5,
      engineId: 'p1',
      profiles: [{ id: 'p1', label: 'a', baseUrl: 'https://api.deepseek.com/v1', models: ['m'], activeModel: 'm', apiKey: 'k' }],
    };
    await area.set({ [SETTINGS_KEY]: stored });
    await loadSettings(area);
    expect((await area.get([SETTINGS_KEY]))[SETTINGS_KEY]).toEqual(stored);
  });

  it('幂等：读出来整份写回再读一次，形状一字不差', async () => {
    const area = new MemoryStorage();
    await area.set({
      [SETTINGS_KEY]: {
        version: 5,
        engineId: 'p1',
        profiles: [{ id: 'p1', label: 'a', baseUrl: 'https://api.deepseek.com/v1', models: ['m'], activeModel: 'm', apiKey: 'k' }],
      },
    });
    const first = await loadSettings(area);
    await saveSettings(first, area);
    const second = await loadSettings(area);
    expect(second).toEqual(first);
  });

  /**
   * 脏形状的容忍现在只住在读入口（`pickProfiles` / `pickKind`）。
   * 牙：`pickKind` 改成对非字符串抛错，或 `pickProfiles` 不再挡非数组，这里红。
   */
  it('profiles 缺失 / 非数组 / 装着非对象时读入口不抛，版本仍抬到当前版本', async () => {
    for (const raw of [undefined, 'nope', [null, 3, 'x'], [{ id: 'p1' }]]) {
      const area = new MemoryStorage();
      await area.set({
        [SETTINGS_KEY]: raw === undefined ? { version: 5, engineId: 'p1' } : { version: 5, engineId: 'p1', profiles: raw },
      });
      await expect(loadSettings(area)).resolves.toMatchObject({ version: CURRENT_VERSION });
    }
  });
});



// ---------------------------------------------------------------------------
// v6 → v7：`cacheTtlDays`（T5 验收 8①②③）
//
// v7 唯一的新字段是缓存保留天数。**没有迁移代码**（与 v6 的 `kind` 同一种处置）：缺字段由
// `mergeSettings` 兜底成 30，语义写死在 `Settings.cacheTtlDays` 的注释里——"缺字段 = 30 天，
// 不是永久"。这一组用例守的正是这句话，以及"迁移不吞既有字段"。
//
// 版本号**不钉字面值**：T5 期间是 7、T4 合入后是 8。钉死必然在 T4 合入时变红，而那时红的
// 是一条与 T4 无关的用例——最容易被顺手改成 `8` 的地方，也是最容易连带把别的断言一起放松的地方。
// ---------------------------------------------------------------------------
describe('迁移 v6 → v7：缓存保留天数', () => {
  it('（验收 8①）v6 存储没有 cacheTtlDays ⇒ 读回 30（缺字段不是"永久"）', async () => {
    const area = new MemoryStorage();
    await area.set({
      [SETTINGS_KEY]: { version: 6, engineId: '', profiles: [], cacheMaxEntries: 800 },
    });

    const settings = await loadSettings(area);

    expect(settings.cacheTtlDays).toBe(30);
    // 同一批的其它字段不许被重置：升级不该把用户的上限拨回默认。
    expect(settings.cacheMaxEntries).toBe(800);
  });

  it('（验收 8②）cacheTtlDays: 0 ⇒ 读回 0，且按它构造的缓存不按时间淘汰', async () => {
    const area = new MemoryStorage();
    await area.set({ [SETTINGS_KEY]: { version: 6, cacheTtlDays: 0 } });
    const settings = await loadSettings(area);
    expect(settings.cacheTtlDays).toBe(0);

    // 端到端接线：设置里的 0 传到 `TranslationCache` 之后，31 天前的条目一条都不许删。
    // 单看任何一边都证明不了这条——cache.test.ts 证明"0 不淘汰"，这里证明"0 真的传下去了"。
    const now = 1_700_000_000_000;
    const day = 86_400_000;
    await area.set({
      'jt:old-a': { v: '旧译文一', t: now - 31 * day },
      'jt:old-b': { v: '旧译文二', t: now - 400 * day },
    });
    const cache = new TranslationCache(area, settings.cacheMaxEntries, () => now, settings.cacheTtlDays);
    await cache.prune();
    expect(await cache.count()).toBe(2);
    expect((await cache.getMany(['old-a'])).get('old-a')).toBe('旧译文一');
  });

  it('（验收 8③）v6 形状含 siteRules ⇒ action 字面值与条数一字不变（迁移不吞规则）', async () => {
    const rules = [
      { pattern: 'example.com', action: 'never' },
      { pattern: 'docs.example.org', action: 'translate' },
    ];
    const area = new MemoryStorage();
    await area.set({
      [SETTINGS_KEY]: {
        version: 6,
        displayMode: 'bilingual',
        engineId: 'p1',
        profiles: [{ id: 'p1', label: 'a', kind: 'openai-compat', baseUrl: 'https://api.deepseek.com/v1', models: ['m'], activeModel: 'm', apiKey: 'k' }],
        siteRules: rules,
      },
    });

    const settings = await loadSettings(area);

    expect(settings.siteRules).toHaveLength(2);
    // 字面值逐个比：`'never'` 被写成 `'off'` 之类的漂移只有这样才能发现。
    expect(settings.siteRules.map((rule) => [rule.pattern, rule.action])).toEqual([
      ['example.com', 'never'],
      ['docs.example.org', 'translate'],
    ]);
    // 顺带钉住"迁移没动其它字段"：显示模式是用户选过的，不该被 v1 那条迁移误伤。
    expect(settings.displayMode).toBe('bilingual');
    expect(settings.profiles).toHaveLength(1);
  });

  it('非法保留天数（45 / 字符串 / null）一律落回 30，不写进设置', () => {
    for (const raw of [45, '30', null, true, Number.NaN]) {
      expect(mergeSettings({ cacheTtlDays: raw }).cacheTtlDays).toBe(30);
    }
    // 四个合法值原样保留（0 是"永久"，不是"缺字段"）。
    for (const ok of [7, 30, 90, 0]) {
      expect(mergeSettings({ cacheTtlDays: ok }).cacheTtlDays).toBe(ok);
    }
  });
});

/**
 * 自动翻译的**小键**：内容脚本在页面加载时只读它（T2 的惰性化不允许读整份设置）。
 * 三个判据：写的时候与设置同一次落盘、压出来的字段刚好够判定、读回来形状不对就当没开。
 */
describe('自动翻译的提示键（AUTO_TRANSLATE_HINT_KEY）', () => {
  function profile(over: Partial<EngineProfile> = {}): EngineProfile {
    return {
      id: 'p1',
      label: '主',
      kind: 'openai-compat',
      baseUrl: 'https://api.example.com/v1',
      models: ['m'],
      activeModel: 'm',
      apiKey: 'sk-test',
      ...over,
    };
  }

  it('saveSettings 与设置**同一次**写：小键里只有判定字段，没有任何凭据', async () => {
    const area = new MemoryStorage();
    await saveSettings(
      mergeSettings({
        engineId: 'p1',
        profiles: [profile()],
        autoTranslateDelay: 7,
        siteRules: [
          { pattern: 'example.com', action: 'translate' },
          { pattern: 'news.example.com', action: 'never' },
          { pattern: 'blog.example.com', action: 'content-only' },
        ],
      }),
      area,
    );

    const stored = await area.get([AUTO_TRANSLATE_HINT_KEY]);
    expect(stored[AUTO_TRANSLATE_HINT_KEY]).toEqual({
      delay: 7,
      // 作用域类动作不进小键：它们与"要不要自动翻"无关。
      rules: [
        { pattern: 'example.com', action: 'translate' },
        { pattern: 'news.example.com', action: 'never' },
      ],
      engineReady: true,
    });
    // 序列化出来不许带 Key：小键是内容脚本会读的东西。
    expect(JSON.stringify(stored[AUTO_TRANSLATE_HINT_KEY])).not.toContain('sk-test');
  });

  it('isEngineReady：没选档案 / 档案不在 / 模型为空 都不算配好', () => {
    const settings = mergeSettings({ engineId: 'p1', profiles: [profile()] });
    expect(isEngineReady(settings)).toBe(true);
    expect(isEngineReady(mergeSettings({ engineId: '', profiles: [profile()] }))).toBe(false);
    expect(isEngineReady(mergeSettings({ engineId: 'nope', profiles: [profile()] }))).toBe(false);
    expect(isEngineReady(mergeSettings({ engineId: 'p1', profiles: [profile({ activeModel: '  ' })] }))).toBe(false);
  });

  it('buildAutoTranslateHint 直接吃设置，形状与小键一致', () => {
    const settings = mergeSettings({ autoTranslateDelay: 3, siteRules: [{ pattern: 'a.com', action: 'never' }] });
    expect(buildAutoTranslateHint(settings)).toEqual({
      delay: 3,
      rules: [{ pattern: 'a.com', action: 'never' }],
      engineReady: false,
    });
  });

  it('parseAutoTranslateHint：坏形状一律当"没开"，不猜默认值', () => {
    expect(parseAutoTranslateHint(undefined)).toBeNull();
    expect(parseAutoTranslateHint(null)).toBeNull();
    expect(parseAutoTranslateHint({})).toBeNull();
    expect(parseAutoTranslateHint({ delay: 3 })).toBeNull();
    expect(parseAutoTranslateHint({ delay: Number.NaN, rules: [], engineReady: true })).toBeNull();
    expect(parseAutoTranslateHint({ delay: 3, rules: 'nope', engineReady: true })).toBeNull();
    expect(parseAutoTranslateHint({ delay: 3, rules: [{ pattern: 'a.com', action: 'explode' }], engineReady: true })).toBeNull();
    expect(parseAutoTranslateHint({ delay: 3, rules: [{ pattern: 'a.com', action: 'translate' }], engineReady: true })).toEqual({
      delay: 3,
      rules: [{ pattern: 'a.com', action: 'translate' }],
      engineReady: true,
    });
  });
});
