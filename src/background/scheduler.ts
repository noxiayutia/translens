import { buildCacheKey, hashString } from '../core/hash';
import type { PromptPreset } from '../core/prompt-presets';
import { joinPieces, splitBySentence } from '../core/segmenter';
import {
  checkCancelled,
  EngineError,
  RETRYABLE_CODES,
  toEngineError,
  type EngineConfig,
  type Term,
  type Translator,
  type TranslateRequest,
} from '../engines/types';
import type { TranslateItem, TranslateItemResult } from '../shared/messages';

/**
 * 批次用到的缓存子集。实现允许抛错也允许不抛错：`translateBatch` 两种都兜得住
 * （读失败当未命中、写失败当没缓存上），不把缓存异常抛给调用方。
 * 生产实现 `core/cache.ts` 不抛错，见那里的不变量 3。
 */
export interface CacheLike {
  getMany(keys: string[]): Promise<Map<string, string>>;
  putMany(items: Map<string, string>): Promise<void>;
}

export interface BatchDeps {
  engine: Translator;
  engineConfig: EngineConfig;
  sourceLang: string;
  targetLang: string;
  glossary?: Term[];
  systemPrompt?: string;
  /** 翻译风格预设（可选；缺省按 `default` 处理）。 */
  promptPreset?: PromptPreset;
  /**
   * 当前页面标题（仅用于提示词语境消歧）。
   * **刻意不进缓存键**：页面标题变化不应让同一页面的旧译文失效。
   */
  pageTitle?: string;
  cache: CacheLike;
  /**
   * 外部取消信号。调度器自己不设超时（超时归 content script，见 `callEngine`），
   * 但必须留一个能把取消注入引擎的入口：一旦它 abort，引擎收到的 signal 也跟着 abort。
   */
  signal?: AbortSignal;
  /** 测试可注入假定时器；默认真实等待 */
  sleep?: (ms: number) => Promise<void>;
  /**
   * 每次引擎调用**之前**上报这是第几次尝试（1 起算）。
   *
   * 只有这里知道重试发生过：内容脚本看到的只是"这一批还没回来"。后台把它推回页面，
   * 用户才分得清"接口在退避"与"接口就是慢"（见 `shared/messages.ts` 的 `MSG.ATTEMPT`）。
   * 可选——不传时行为与之前逐字相同。
   */
  onAttempt?: (attempt: number) => void;
  onCacheHits?: (hits: TranslateItemResult[]) => void;
}

/** 组装缓存 key 所需的全部上下文；批量与流式共用同一套，避免两条路径算出不同的 key。 */
export interface CacheKeyDeps {
  engine: Pick<Translator, 'id'>;
  engineConfig: EngineConfig;
  sourceLang: string;
  targetLang: string;
  glossary?: Term[];
  systemPrompt?: string;
  promptPreset?: PromptPreset;
}

/**
 * 缓存 key 工厂：`translateBatch` 与 `translateStream` 都从这里取 key。
 * 返回的闭包固定引擎/语言/术语表/提示词指纹，只差文本与 token 指纹。
 */
export function createCacheKeyFactory(
  deps: CacheKeyDeps,
): (text: string, tokenSignature?: string, context?: string) => string {
  const glossaryHash = hashString(JSON.stringify(deps.glossary ?? []));
  const promptHash = hashString(deps.systemPrompt ?? '');
  const configHash = hashString(
    JSON.stringify({ baseUrl: deps.engineConfig.baseUrl ?? '', model: deps.engineConfig.model ?? '' }),
  );
  return (text, tokenSignature = '', context?: string) =>
    buildCacheKey({
      engineId: deps.engine.id,
      configHash,
      sourceLang: deps.sourceLang,
      targetLang: deps.targetLang,
      glossaryHash,
      promptHash,
      tokenSignature,
      ...(context === undefined || context === '' ? {} : { context }),
      promptPreset: deps.promptPreset,
      text,
    });
}

/** 退避预算（规格 §8）：网络错误 / 超时退避 500ms → 1500ms 两次。 */
const BACKOFF_DEFAULT_MS = [500, 1500];
/**
 * 429 单独一套，且更长：1s → 2s → 4s，共 4 次尝试。
 * 429 的语义是"窗口此刻是满的"，通常几秒内释放；两下就放弃会把整批永久打成红字
 * （真机扫描实测：默认档的 2 秒预算撑不到窗口空出来）。
 */
const BACKOFF_RATE_LIMIT_MS = [1_000, 2_000, 4_000];

/**
 * 两套退避表，导出给对账用：内容脚本那一侧的**页面超时下限**必须大于这里最长的
 * 一套总时长，否则"延长退避"就变成"必定超时"（断言在 `tests/content/index.test.ts`）。
 */
export const BACKOFF_TABLES = {
  default: BACKOFF_DEFAULT_MS,
  rateLimit: BACKOFF_RATE_LIMIT_MS,
} as const;

/** 二次切分的阈值下限：切点只允许落在句子边界，见 `splitBySentence`。 */
const SPLIT_MIN_LEN = 200;

async function backoffSleep(ms: number, { signal, sleep }: BatchDeps): Promise<void> {
  checkCancelled(signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: () => void;
  try {
    await new Promise<void>((resolve, reject) => {
      cancel = () => reject(new EngineError('ABORTED', '请求已取消'));
      signal?.addEventListener('abort', cancel, { once: true });
      if (sleep) void sleep(ms).then(resolve, reject);
      else timer = setTimeout(resolve, ms);
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener('abort', cancel!);
  }
}

async function callEngine(texts: string[], deps: BatchDeps, context?: string): Promise<string[]> {
  checkCancelled(deps.signal);
  const signal = deps.signal ?? new AbortController().signal;
  const translations = await deps.engine.translate(
    {
      texts,
      from: deps.sourceLang,
      to: deps.targetLang,
      glossary: deps.glossary,
      systemPrompt: deps.systemPrompt,
      signal,
      // 上下文只属于单段消歧请求；多段编号协议与整页批次一律不带。
      ...(context === undefined || texts.length !== 1 ? {} : { context }),
      ...(deps.promptPreset === undefined ? {} : { promptPreset: deps.promptPreset }),
      ...(deps.pageTitle === undefined ? {} : { pageTitle: deps.pageTitle }),
    },
    deps.engineConfig,
  );
  checkCancelled(deps.signal);
  if (!Array.isArray(translations) || translations.length !== texts.length) {
    throw new EngineError('BAD_RESPONSE', '引擎返回的条目数与请求不一致');
  }
  return translations;
}

/**
 * 一次引擎调用加它应得的退避重试（规格 §8：网络错误 / 超时退避 500ms → 1500ms 两次）。
 *
 * 边界：批量重试是最后手段，条目级的抖动由引擎内部吸收（**一次性发出多条文本的适配器
 * 要自己按条目重试**）。调度器只看得到「整批成功 / 整批失败」，一次调用摊成的
 * N 个请求里任意一个抖动都会让整批失败，所以引擎必须先按条目重试；否则 12 条批次里
 * 第 11 条抖一次就会实打实发出 24 条文本，服务商的 429 还会把「抖动 → 整批重发 →
 * 限流 → 再整批重发」接成正反馈。
 *
 * 残留风险：某一条连续失败（超出引擎的条目重试预算）时，这里仍会把整批重发一次；
 * 已经成功的那几条也白翻一遍。彻底消除要等引擎能把「逐条成败」上报给调度器。
 *
 * 降级路径（切分、逐条）也必须走这里。它们把一次请求摊成 N 次，撞上瞬时抖动的概率
 * 本就比整批请求高；少了这层重试，第 11 次调用的一次抖动会让整批 12 条一起报错。
 *
 * 只重试瞬时错误（见 `RETRYABLE_CODES`）：`BAD_RESPONSE` 重试同一个输入没有意义，
 * 它是调用方决定降级还是上报的依据；`TOO_LONG` 该降到切分路径，重问一次必然还是过长。
 * 判据只有 `RETRYABLE_CODES` 一份（`engines/types`），调度器不再自带一套集合——
 * 两处各写一份时「`TOO_LONG` 算不算可重试」会随改动漂移。
 */
async function withRetry<T>(deps: BatchDeps, run: () => Promise<T>, canRetry = () => true): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      checkCancelled(deps.signal);
      deps.onAttempt?.(attempt + 1);
      return await run();
    } catch (raw) {
      const error = toEngineError(raw);
      checkCancelled(deps.signal, error);
      if (!canRetry() || !RETRYABLE_CODES.has(error.code)) throw error;
      const backoff = error.code === 'RATE_LIMIT' ? BACKOFF_RATE_LIMIT_MS : BACKOFF_DEFAULT_MS;
      if (attempt >= backoff.length) throw error;
      await backoffSleep(backoff[attempt], deps);
    }
  }
}

function callEngineWithRetry(texts: string[], deps: BatchDeps, context?: string): Promise<string[]> {
  return withRetry(deps, () => callEngine(texts, deps, context));
}

/**
 * 引擎报文本过长时，把每条按句子切开分别翻译，再拼回一段。
 *
 * 与 `translateOneByOne` 同形：逐条 try/catch，某条（或它切出的某一片）失败只把该条的
 * `EngineError` 放进对应位置。整批抛出会让 `translateBatch` 把所有 missing 条目标成
 * 同一个错误码——a 明明已经切分翻好了，却因为 b 的 AUTH 被连坐，连缓存都进不去。
 */
async function translateSplit(
  texts: string[],
  deps: BatchDeps,
): Promise<Array<string | EngineError>> {
  const out: Array<string | EngineError> = [];
  for (const text of texts) {
    try {
      const pieces = splitBySentence(text, Math.max(SPLIT_MIN_LEN, Math.ceil(text.length / 2)));
      const translated = await callEngineWithRetry(pieces, deps);
      out.push(joinPieces(translated, deps.targetLang));
    } catch (raw) {
      checkCancelled(deps.signal, raw);
      out.push(toEngineError(raw));
    }
  }
  return out;
}

/**
 * 模型没按编号返回时，退回逐条翻译，牺牲速度换正确性。
 *
 * 返回与 texts 等长的结果数组，而不是只成功时返回：某一条失败不该把前面已经翻好的
 * 条目一起丢掉。调用方拿到成功项照常上报与写缓存，只把失败的下标标成错误。
 */
async function translateOneByOne(
  texts: string[],
  deps: BatchDeps,
): Promise<Array<string | EngineError>> {
  const out: Array<string | EngineError> = [];
  for (const text of texts) {
    try {
      const single = await callEngineWithRetry([text], deps);
      out.push(single[0]);
    } catch (raw) {
      checkCancelled(deps.signal, raw);
      out.push(toEngineError(raw));
    }
  }
  return out;
}

/** 正常结果与逐条降级的半成品都从这里出来，后者见 `translateOneByOne`。 */
async function translateWithFallback(
  texts: string[],
  deps: BatchDeps,
  context?: string,
): Promise<Array<string | EngineError>> {
  try {
    return await callEngineWithRetry(texts, deps, context);
  } catch (raw) {
    const error = toEngineError(raw);

    if (error.code === 'TOO_LONG') return translateSplit(texts, deps);
    // 只有一条时没有可退的地方：再拿同一个 [text] 问一次 BAD_RESPONSE，只会无限打转。
    if (error.code === 'BAD_RESPONSE' && texts.length > 1) return translateOneByOne(texts, deps);

    throw error;
  }
}

async function streamWithRetry(
  text: string,
  deps: BatchDeps,
  streaming: NonNullable<Translator['translateStream']>,
  onDelta: (delta: string) => void,
  context?: string,
): Promise<string> {
  const signal = deps.signal ?? new AbortController().signal;
  const request: TranslateRequest = {
    texts: [text], from: deps.sourceLang, to: deps.targetLang,
    glossary: deps.glossary, systemPrompt: deps.systemPrompt, signal,
    ...(context === undefined || context === '' ? {} : { context }),
    ...(deps.promptPreset === undefined ? {} : { promptPreset: deps.promptPreset }),
    ...(deps.pageTitle === undefined ? {} : { pageTitle: deps.pageTitle }),
  };
  let hasOutput = false;
  return withRetry(deps, async () => {
    checkCancelled(signal);
    let live = true;
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(new EngineError('ABORTED', '请求已取消'));
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      const result = streaming.call(deps.engine, request, deps.engineConfig, delta => {
        if (!live || signal.aborted || !delta) return;
        hasOutput = true;
        onDelta(delta);
      });
      return await Promise.race([result, cancelled]);
    } finally {
      live = false;
      signal.removeEventListener('abort', abort);
    }
  }, () => !hasOutput);
}

/**
 * 单段流式翻译：与批量共用缓存 key 工厂；命中直接返回完整译文（不触发引擎/增量）。
 * 失败/取消时**不写缓存**（绝不落半成品）；只有拿到完整结果并确认未取消后才写入一次。
 * 引擎没有 `translateStream` 能力时退回普通 `translate`（同样走既有重试/切分降级）。
 */
export async function translateStream(
  text: string,
  deps: BatchDeps,
  onDelta: (delta: string) => void = () => {},
  context?: string,
): Promise<string> {
  checkCancelled(deps.signal);
  if (text.trim() === '') return text;

  const key = createCacheKeyFactory(deps)(text, '', context);
  let cached: Map<string, string>;
  try {
    cached = await deps.cache.getMany([key]);
  } catch {
    cached = new Map();
  }
  checkCancelled(deps.signal);
  const hit = cached.get(key);
  if (hit !== undefined) return hit;

  const streaming = deps.engine.translateStream;
  let final: string;
  if (typeof streaming === 'function') {
    final = await streamWithRetry(text, deps, streaming, onDelta, context);
  } else {
    const translations = await translateWithFallback([text], deps, context);
    const translation = translations[0];
    if (translation instanceof EngineError) throw translation;
    final = translation;
  }

  checkCancelled(deps.signal);
  if (!final?.trim()) throw new EngineError('BAD_RESPONSE', '未收到完整译文');
  try {
    await deps.cache.putMany(new Map([[key, final]]));
  } catch {
    // 写缓存失败只意味着这次没缓存上，结果本身仍有效（与 translateBatch 同口径）。
  }
  return final;
}

/**
 * 处理一个批次：缓存命中直接返回，未命中的合并成一次引擎请求——其中**字面相同的文本
 * 只翻一次**（见下方 `uniqueTexts`），结果再按条目摊回。
 * 任何失败都转成携带错误码的结果项，绝不抛错——内容脚本据此渲染"重试"按钮。
 * 缓存读写失败不在此列：那不是"这次翻译失败"，降级即可（读当未命中、写当没缓存上）。
 */
export async function translateBatch(items: TranslateItem[], deps: BatchDeps): Promise<TranslateItemResult[]> {
  const results: TranslateItemResult[] = items.map((item) => ({ id: item.id, text: null }));
  if (items.length === 0) return results;

  const keyOf = createCacheKeyFactory(deps);
  // 源语言、术语表、提示词与 token 指纹都在工厂里进入 key（见 core/hash.ts）；批量与流式共用。
  const keys = items.map((item) => keyOf(item.text, item.tokenSignature ?? ''));

  // CacheLike 是鸭子类型接口，读失败由实现自行决定抛不抛；这里自己兜住，
  // 最坏只是把命中的条目也当成未命中重翻一遍，好过把异常抛出 translateBatch。
  let cached: Map<string, string>;
  try {
    cached = await deps.cache.getMany(keys);
  } catch {
    cached = new Map();
  }
  /**
   * 缓存键**照抄当初算的那一个**（`keys[index]`），命中与未命中都一样，
   * 但**只给带 token 的段**：只有它们会走 F1 回退（`renderer` 的占位符判定），
   * 也只有它们用得上一个"把这条译文删掉"的把手。其余段带上它只是让每条响应多一个
   * 从没人读的字段——而响应是要过消息边界的。
   *
   * 为什么要带：后台认为自己这次是**成功的**（HTTP 200 + 一段文本），于是坏译文已经
   * 进了缓存；而"这段译文的占位符对不对得上"只有内容脚本知道（它持有 token 登记表）。
   * 不带 key，内容脚本算不出来——键里有 `engineId` / `configHash` / 术语表与提示词指纹，
   * 这些字段**刻意**不在内容脚本能拿到的 `UiSettings` 投影里。
   *
   * 命中时同样要带：命中就意味着这个 key 上正躺着一条（可能是坏的）译文。
   */
  const cacheKeyOf = (index: number): string | undefined =>
    (items[index].tokenSignature ?? '') === '' ? undefined : keys[index];

  const missing: number[] = [];
  const hits: TranslateItemResult[] = [];
  items.forEach((item, index) => {
    // 空文本不进引擎也不进缓存：'' 写进缓存与"翻成了空"无法区分，发给引擎也只是
    // 白发一次请求。但空白条目要原样返回：把 '  \n ' 改写成 '' 会让内容脚本清空一个
    // 只含空白的节点，双语模式下的行内排版会跟着变，而这里本来"没什么可翻"。
    if (item.text.trim() === '') {
      results[index] = { id: item.id, text: item.text };
      return;
    }
    const hit = cached.get(keys[index]);
    if (hit === undefined) missing.push(index);
    // 命中也要把 key 带回去：见 `settle` 里那句注释——命中意味着这个 key 上正躺着一条译文，
    // 它坏掉时同样得靠这个 key 删掉。
    else {
      results[index] = { id: item.id, text: hit, cacheKey: cacheKeyOf(index) };
      if (deps.onCacheHits) hits.push(results[index]);
    }
  });
  if (missing.length === 0) return results;
  if (hits.length && !deps.signal?.aborted) deps.onCacheHits?.(hits);

  /**
   * 同一批里**字面完全相同**的文本只翻一次。
   *
   * 真实网页里重复文本很常见：导航、「Read more」、表头、免责声明能占 20-40% 的段落数。
   * 把它们折叠成一次请求，省的是服务商的额度与 token（同一个文本重复出现时，逐条发出去
   * 只会让账单变长，正文反而更容易撞上 429）。缓存 key 是按文本算的，所以重复文本只会
   * 一起命中或一起未命中，折叠不会改变任何一条的结果。
   */
  const uniqueTexts: string[] = [];
  const indexesByText = new Map<string, number[]>();
  for (const index of missing) {
    const group = indexesByText.get(items[index].text);
    if (group === undefined) {
      indexesByText.set(items[index].text, [index]);
      uniqueTexts.push(items[index].text);
    } else {
      group.push(index);
    }
  }

  // 待写缓存的条目：声明在 try 之外，因为写入发生在 try/catch 之后（见下方注释）。
  const toCache = new Map<string, string>();
  /**
   * 落一条结果，返回它是否算失败。
   *
   * 类型守卫写在这里，是因为 `translateOneByOne` 的半成品用 `string | EngineError`
   * 表达逐条成败；这个判断同时承担 TS 的类型收窄和"成功才进缓存"的语义。
   */
  const settle = (index: number, translation: string | EngineError): boolean => {
    if (translation instanceof EngineError) {
      results[index] = {
        id: items[index].id,
        text: null,
        cacheKey: cacheKeyOf(index),
        code: translation.code,
        message: translation.message,
      };
      return true;
    }
    results[index] = { id: items[index].id, text: translation, cacheKey: cacheKeyOf(index) };
    toCache.set(keys[index], translation);
    return false;
  };

  try {
    const translations = await translateWithFallback(uniqueTexts, deps);
    // 逐条降级的半成品：逐条上报，别把已经翻好的条目一起丢掉，也别给它们安上
    // 邻居的错误码。成功的那几条照常进缓存，用户点重试时只需再翻失败的那几条。
    // 去重后的结果按**下标组**摊回每一条：同一文本的 N 个条目拿到同一份译文，
    // 各自的缓存 key 也各自写上（key 由文本派生，这里其实是同一个 key）。
    uniqueTexts.forEach((text, offset) => {
      const translation = translations[offset];
      for (const index of indexesByText.get(text) ?? []) settle(index, translation);
    });
  } catch (raw) {
    const error = toEngineError(raw);
    for (const index of missing) settle(index, error);
  }

  // 写缓存放在引擎 try 之外：缓存写失败只意味着这次没缓存上，
  // 放进同一个 try 会把"翻译成功但没缓存上"上报成整批失败，给用户一个错误的重试按钮。
  // 因此这里单独兜住异常——CacheLike 是鸭子类型接口，不能假定实现不抛错，
  // 而 translateBatch 的对外契约是绝不抛错。
  if (deps.signal?.aborted || results.some(item => item.code === 'ABORTED')) return results;
  try {
    await deps.cache.putMany(toCache);
  } catch {
    // 没写进缓存，下次再翻一遍即可；本轮的译文结果依然有效。
  }

  return results;
}
