// src/background/service-worker.ts
import { TieredCache, TranslationCache, type StorageArea } from '../core/cache';
import { normalizeText } from '../core/lang';
import { sanitizePageTitle } from '../core/prompt-presets';
import { getEngine, OPENAI_COMPAT_ENGINE_ID } from '../engines/registry';
import { EngineError, toEngineError, type EngineErrorCode } from '../engines/types';
import { chromeArea } from '../shared/chrome-area';
import {
  profileHealthKey,
  redactSecret,
  saveEngineHealth,
  type EngineHealth,
} from '../shared/engine-health';
import { originPattern } from '../shared/host-permission';
import {
  isStreamStart, STREAM_PORT, type StreamEvent,
  isCancelTranslationMessage,
  type TranslateTextsMessage,
  isCacheDeleteMessage,
  isFetchModelsMessage,
  isTestConnectionMessage,
  isTranslateTextsMessage,
  MSG,
  type AttemptMessage,
  type CacheHitsMessage,
  type CacheDeleteResponse,
  type FetchModelsResponse,
  type TestConnectionMessage,
  type TestConnectionResponse,
  type TranslateTextsResponse,
} from '../shared/messages';
import {
  DEFAULT_SETTINGS,
  NO_ENGINE_PROBLEM,
  NO_MODEL_PROBLEM,
  UNKNOWN_KIND_PROBLEM,
  isAllowedBaseUrl,
  loadSettings,
  resolveEngine,
  type Settings,
} from '../shared/settings';
import { fetchModels } from './models';
import { translateBatch, translateStream } from './scheduler';

const MENU_TRANSLATE_PAGE = 'jinyi-translate-page';
const MENU_TRANSLATE_SELECTION = 'jinyi-translate-selection';

const persistentArea: StorageArea = chromeArea(chrome.storage.local);
const sessionArea: StorageArea = chromeArea(chrome.storage.session);

// 模块级只建一次缓存：`maxEntries` 是实例属性，条目却挂在存储区上，同一存储区上并存两个
// 上限不同的实例会互相剪掉对方刚写进去的条目（见 `core/cache.ts` 的不变量 1）。
const persistentCache = new TranslationCache(persistentArea, DEFAULT_SETTINGS.cacheMaxEntries);
const sessionCache = new TranslationCache(sessionArea, DEFAULT_SETTINGS.cacheMaxEntries);

/**
 * 启动时的只读设置查询（**取缓存上限**）：设置页会显示缓存条目数，所以冷启动就必须按
 * 用户配置的上限来裁剪，而不是先按默认上限、等第一条翻译消息到达时才纠正。
 * 读不出来（存储坏了、版本高于本代码）就返回 undefined，调用方据此跳过整次对账，
 * 绝不因此让 SW 启动失败。
 */
const startupSettings = loadSettings(persistentArea).catch(() => undefined);

/**
 * 启动时全量对账一次：`putMany` 只累加一个近似计数，形状坏掉的条目也只有扫描才看得见，
 * 这里把两者一次收敛成真实值（并顺手按上限裁剪）。缓存没有索引键可对账，淘汰顺序现算。
 *
 * 两处刻意的安排：
 * - 先 await 设置再 prune：prune 会按 `maxEntries` 真删条目，拿默认上限当用户上限就会
 *   多删（用户配 500 却按 5000 裁）。**设置读不出来时直接跳过整次对账**——实例上是默认
 *   的 5000，而用户配的更小（最小 100），照默认值裁同样会多删，且这是真删用户数据。
 *   近似计数留到下次成功读取设置后再收敛，代价只是晚一轮，比删错安全得多。
 * - 放在 `queueMicrotask` 里、而不是模块体里直接调：监听器注册与 `onMessage` 的返回
 *   值必须是**同步**的，这个存储区上的串行队列（`core/cache.ts` 的 `queue`）不该在
 *   此之前就被一次全量扫描占住。延后一个微任务仍然早于任何 `chrome.*` 事件回调。
 *   （注册本身是同步的，所以两种写法行为等价；这里只是让启动路径不与注册抢队列。）
 *
 * 导出只是为了让测试能等到它跑完；生产代码里没有任何地方 await 它。
 */
export const cachesInitialized: Promise<void> = (async () => {
  const settings = await startupSettings;
  if (!settings) return;
  persistentCache.setMaxEntries(settings.cacheMaxEntries);
  sessionCache.setMaxEntries(settings.cacheMaxEntries);
  // 保留天数同一条纪律：实例属性，注入一次即可（0 = 永久，见 `Settings.cacheTtlDays`）。
  persistentCache.setTtlDays(settings.cacheTtlDays);
  sessionCache.setTtlDays(settings.cacheTtlDays);
  // 两次 prune 并行：两个存储区各有一条队列，互不相关，没有必要串起来等。
  await Promise.all([persistentCache.prune(), sessionCache.prune()]);
})();

queueMicrotask(() => void cachesInitialized);

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: MENU_TRANSLATE_PAGE, title: '翻译此页', contexts: ['page'] });
    chrome.contextMenus.create({ id: MENU_TRANSLATE_SELECTION, title: '翻译选中文本', contexts: ['selection'] });
  });
});

/**
 * 往某个标签页的**指定帧**发一条消息；没有接收方（受限页、帧还没加载）一律静默。
 * `frameId` 省略 = 广播给该标签页的每一帧（真机语义，见 `chrome.tabs.sendMessage`）。
 */
async function sendToFrame(tabId: number, message: unknown, frameId?: number): Promise<unknown> {
  try {
    // 广播时**不传第三参数**（而不是传 `{}`）：`{}` 在真机上等价于广播，但会让"这条是
    // 广播还是定点"在调用记录里失去区别——测试就没法断言路由本身。
    return await chrome.tabs.sendMessage(tabId, message, frameId === undefined ? undefined : { frameId });
  } catch {
    return undefined;
  }
}

/**
 * 翻译/还原的**唯一决策点在主帧**：`Alt+W` 只把 `TOGGLE_PAGE` 投给主帧，由它按自己的
 * 状态决定方向，再请求后台把同一个动作扇出给其余帧（见 `MSG.FANOUT_ACTION`）。
 *
 * 为什么不能广播 `TOGGLE_PAGE`：`all_frames: true` 之后每个帧都会按**自己的** `renderer`
 * 决定方向——帧的加载时间不同（用户点了页内链接、广告位后加载），一次按键就会变成
 * "主帧还原、子帧翻译"。
 */
async function toggleActiveTab(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  await sendToFrame(tab.id, { type: MSG.TOGGLE_PAGE }, 0);
}

chrome.commands.onCommand.addListener((command) => {
  if (command === 'toggle-translate') void toggleActiveTab();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === MENU_TRANSLATE_PAGE) {
    // 整页：广播给每一帧（子帧也翻自己那份文档）。翻译是幂等的（已翻译时早退），
    // 所以这里不需要"先问状态再决定"。
    void sendToFrame(tab.id, { type: MSG.TRANSLATE_PAGE });
    return;
  }
  if (info.menuItemId === MENU_TRANSLATE_SELECTION && info.selectionText) {
    // 划词：选区在哪个帧就投给哪个帧（`info.frameId` 由浏览器给出，顶层帧是 0）。
    // 广播会让每个帧都拿同一段文本各发一次请求，并且各弹一个气泡。
    void sendToFrame(
      tab.id,
      { type: MSG.TRANSLATE_SELECTION, payload: { text: info.selectionText } },
      info.frameId ?? 0,
    );
  }
});

interface Session {
  controller: AbortController;
  active: number;
}

const tabs = new Map<number, Map<string | undefined, Session>>();

interface ActiveStream {
  controller: AbortController;
  tabId: number | undefined;
}

/**
 * 正在进行的流式翻译端口。与批量会话分开记账：批量按 sessionId 共享取消，
 * 流式每个端口一次 start，但同样要响应标签页移除 / 重新加载。
 */
const activeStreams = new Set<ActiveStream>();

function cancelTab(tabId: number): void {
  const sessions = tabs.get(tabId);
  tabs.delete(tabId);
  sessions?.forEach(({ controller }) => controller.abort());
  for (const stream of activeStreams) {
    if (stream.tabId === tabId) {
      activeStreams.delete(stream);
      stream.controller.abort();
    }
  }
}

chrome.tabs.onRemoved.addListener(cancelTab);
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === 'loading') cancelTab(tabId);
});

async function handleTranslateTexts(
  payload: TranslateTextsMessage['payload'],
  /** 发起方所在标签页；有它才能把"第 n 次尝试"推回去（没有就只是不推，翻译照常）。 */
  tabId: number | undefined,
  /**
   * 发起方所在**帧**。`all_frames: true` 之后同一页的多个帧会各发各的批次，而段 id 是
   * 每帧各自从 1 起编的——不带上它，`ATTEMPT` 的广播会把主帧第 3 段的"重试中"标到
   * 子帧第 3 段身上。顶层帧的 `frameId` 是 0（不是 undefined），所以这里按数字收。
   */
  frameId: number | undefined,
): Promise<TranslateTextsResponse> {
  // Register before the first await. Concurrent batches share the signal until the last one settles.
  const { sessionId } = payload;
  const sessions = (tabId === undefined ? undefined : tabs.get(tabId)) ?? new Map<string | undefined, Session>();
  const session = sessions.get(sessionId) ?? { controller: new AbortController(), active: 0 };
  session.active++;
  sessions.set(sessionId, session);
  if (tabId !== undefined) tabs.set(tabId, sessions);
  const { signal } = session.controller;
  try {
    const settings = await loadSettings(persistentArea);
    signal.throwIfAborted();
    // 「用哪个引擎 + 用哪份配置」只有一处解析（shared/settings 的 resolveEngine）：
    // `engineId` 现在是**某个档案的 id**，或 `''`（= 没有可用引擎）。没有第二个解析点——
    // **不许**在这里再写一个 `if (settings.engineId === '')`。
    const { engine, config, problem } = resolveEngine(settings);
    /**
     * 两道收口在这一行合并——对用户是同一件事：带一句可行动的话整条返回，**一个请求都不发**。
     *
     * - `engine === null`：`engineId` 不指向任何现存档案（含残留的 `'google'`、`'openai-compat'`
     *   这类裸引擎 id）。这里也是**类型上必须**收住的地方：`translateBatch` 要一个真的 `Translator`。
     * - `problem !== undefined`：档案没有当前模型（`NO_MODEL_PROBLEM`）。
     *
     * 两句都由 `resolveEngine` 产出（唯一来源），这里只负责转达与选错误码。
     *
     * 为什么 `code` 用 `'AUTH'` 而不是新造一个码：内容脚本的 `describeError` 对 AUTH **原样透传**
     * message（不走罐头文案），`sameCodeFailureMessage` 对 AUTH 只追加一句"在扩展设置里…"
     * （方向正确），而 AUTH **不在** `RETRYABLE_CODES` 里——不会给用户挂一排点了必然失败的重试按钮。
     *
     * ⚠ **这道闸不是"零请求"的守卫**（本单元更正了旧注释的这半句）：没有可用引擎时零请求是
     * **按构造**成立的——`resolveEngine` 交出来的 `engine` 是 `null`，没有任何地方会去构造一个
     * 引擎对象，"忘了拦一处就发出去"这条路径**按构造**不存在。这道闸改变的是**失败粒度与文案**：
     * 没有它 → `translateBatch` 拿到 `null` 会抛成 `{ ok: false, code: 'UNKNOWN' }`（一句用户看不懂
     * 的话）；有它 → 整条 `{ ok: false, code: 'AUTH', message: problem }`。
     * 有读数的那条端到端守卫在 `tests/background/service-worker.test.ts`：
     * 「没有可用引擎：整条返回 AUTH + 那句话，一个请求都不发」。
     */
    if (engine === null || problem !== undefined) {
      return { ok: false, code: 'AUTH', message: problem ?? NO_ENGINE_PROBLEM };
    }
    const targetLang = payload.targetLang ?? settings.targetLang;
    const pageTitle = sanitizePageTitle(payload.pageTitle);

    // 上限随设置变化；上限是实例属性而条目挂在存储区上，所以每个存储区只能有这一个实例
    // （见 `core/cache.ts` 的不变量 1），这里改的正是那个唯一实例的上限。
    const cache = applyCacheSettings(settings);

    const results = await translateBatch(payload.items, {
      engine,
      engineConfig: config,
      sourceLang: settings.sourceLang,
      targetLang,
      // 不支持 system prompt 的引擎传了也没用，反而会污染缓存 key。
      //
      // **如实记账**：删掉免费接口之后唯一的适配器恒 `supportsGlossary === true`，这两行
      // 今天**没有判别力**（弹窗里同一条分录与 `if (!engine.supportsGlossary …)` 分支同样
      // 恒不成立）。留着它们是**适配器契约**（第三种适配器可能不支持术语表/提示词，见
      // engines/types.ts 的 Translator），不是死代码。**不为它编断言**。
      glossary: engine.supportsGlossary ? settings.glossary : undefined,
      systemPrompt: engine.supportsGlossary ? settings.systemPrompt : undefined,
      promptPreset: engine.supportsGlossary ? settings.promptPreset : undefined,
      ...(pageTitle === undefined ? {} : { pageTitle }),
      cache,
      signal,
      onCacheHits: tabId === undefined || sessionId === undefined
        ? undefined
        : (hits) => {
            void sendToFrame(tabId, {
              type: MSG.CACHE_HITS,
              payload: { sessionId, results: hits },
            } satisfies CacheHitsMessage, frameId ?? 0);
          },
      /**
       * 退避重试对页面本来是不可见的（它只看得到"这批还没回来"）。第一次尝试不必推——
       * 页面本来就显示「翻译中…」；从第二次起推一条 `ATTEMPT`，让那几段能改成
       * 「重试中(第 n 次)」，用户才分得清"在退避"与"就是慢"。
       * 推送失败（标签页已经关了）一律静默：进度消息丢了不影响这一批本身。
       */
      onAttempt:
        tabId === undefined
          ? undefined
          : (attempt) => {
              if (attempt < 2) return;
              void chrome.tabs
                .sendMessage(
                  tabId,
                  {
                    type: MSG.ATTEMPT,
                    payload: { sessionId, ids: payload.items.map((item) => item.id), attempt },
                  } satisfies AttemptMessage,
                  // 只回给发起这一批的那个帧（见 `frameId` 参数上的注释）。
                  { frameId: frameId ?? 0 },
                )
                .catch(() => undefined);
            },
    });

    signal.throwIfAborted();
    return { ok: true, results };
  } catch (raw) {
    const error = toEngineError(raw);
    return { ok: false, code: error.code, message: error.message };
  } finally {
    session.active--;
    if (!session.active && sessions.get(sessionId) === session) sessions.delete(sessionId);
    if (tabId !== undefined && !sessions.size && tabs.get(tabId) === sessions) tabs.delete(tabId);
  }
}

/** 把当前设置里的缓存上限/保留期应用到模块级唯一缓存实例，并返回组合视图。 */
function applyCacheSettings(settings: Settings): TieredCache {
  persistentCache.setMaxEntries(settings.cacheMaxEntries);
  sessionCache.setMaxEntries(settings.cacheMaxEntries);
  persistentCache.setTtlDays(settings.cacheTtlDays);
  sessionCache.setTtlDays(settings.cacheTtlDays);
  return new TieredCache(sessionCache, persistentCache);
}

const MAX_STREAM_CONTEXT_CHARS = 300;

/**
 * 后台对选区上下文统一做规范化 + 限长（与 `content/selection-context.ts` 的上限一致）。
 * 这一步之后得到的同一个字符串同时送给调度器算缓存键与送给引擎拼提示词，
 * 两处不会因为空白/长度差异而对不上。
 */
function normalizeStreamContext(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = normalizeText(raw);
  if (normalized === '') return undefined;
  if (normalized.length <= MAX_STREAM_CONTEXT_CHARS) return normalized;
  let cut = MAX_STREAM_CONTEXT_CHARS;
  if (/[\uD800-\uDBFF]/.test(normalized[cut - 1] ?? '')) cut -= 1;
  return normalized.slice(0, cut).trim();
}

/**
 * 处理端口上的一次 start：读设置 → 解析引擎 → 流式翻译（缓存命中也走 done）→ 推事件。
 * `emit` 已经由端口层处理了 disconnect 之后的静默；这里只负责把结果/错误转成协议事件。
 */
async function handleTranslateStream(
  text: string,
  signal: AbortSignal,
  emit: (event: StreamEvent) => void,
  rawContext?: string,
  rawPageTitle?: string,
): Promise<void> {
  try {
    signal.throwIfAborted();
    const context = normalizeStreamContext(rawContext);
    const pageTitle = sanitizePageTitle(rawPageTitle);
    const settings = await loadSettings(persistentArea);
    signal.throwIfAborted();
    const { engine, config, problem } = resolveEngine(settings);
    if (engine === null || problem !== undefined) {
      throw new EngineError('AUTH', problem ?? NO_ENGINE_PROBLEM);
    }
    const cache = applyCacheSettings(settings);
    const fullText = await translateStream(
      text,
      {
        engine,
        engineConfig: config,
        sourceLang: settings.sourceLang,
        targetLang: settings.targetLang,
        glossary: engine.supportsGlossary ? settings.glossary : undefined,
        systemPrompt: engine.supportsGlossary ? settings.systemPrompt : undefined,
        promptPreset: engine.supportsGlossary ? settings.promptPreset : undefined,
        ...(pageTitle === undefined ? {} : { pageTitle }),
        cache,
        signal,
      },
      (delta) => {
        if (!signal.aborted) emit({ type: 'chunk', delta });
      },
      context,
    );
    signal.throwIfAborted();
    emit({ type: 'done', text: fullText });
  } catch (raw) {
    const error = toEngineError(raw);
    if (!signal.aborted && error.code !== 'ABORTED') emit({ type: 'error', code: error.code, message: error.message });
  }
}

/**
 * 流式翻译端口：只认 `STREAM_PORT`，每个端口只接受一次合法 start（后续 start 忽略）。
 * disconnect / 标签页移除 / 标签页进入 loading 都会 abort 同一个 AbortController，
 * 引擎与调度器据此停止、且不把半成品写进缓存。
 */
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== STREAM_PORT) return;
  const controller = new AbortController();
  const stream: ActiveStream = {
    controller,
    tabId: port.sender?.tab?.id,
  };
  activeStreams.add(stream);
  let started = false;
  let closed = false;

  const emit = (event: StreamEvent): void => {
    if (closed) return;
    try {
      port.postMessage(event);
    } catch {
      closed = true;
      controller.abort();
      activeStreams.delete(stream);
    }
  };

  port.onDisconnect.addListener(() => {
    closed = true;
    controller.abort();
    activeStreams.delete(stream);
  });

  port.onMessage.addListener((message: unknown) => {
    if (started || closed || controller.signal.aborted) return;
    if (!isStreamStart(message)) {
      emit({ type: 'error', code: 'BAD_REQUEST', message: '无效的翻译请求' });
      activeStreams.delete(stream);
      started = true;
      return;
    }
    started = true;
    void handleTranslateStream(message.text, controller.signal, emit, message.context, message.pageTitle)
      .catch(() => undefined)
      .finally(() => {
        activeStreams.delete(stream);
      });
  });
});

/**
 * 设置页点「获取可用模型」→ 后台**自己**从存储读那份档案的 baseUrl / apiKey 再请求（§5.1）。
 * 失败一律收成 `{ ok: false, message }`：这个函数不抛，路由那一层只是兜底。
 */
async function handleFetchModels(payload: { profileId: string }): Promise<FetchModelsResponse> {
  let settings: Settings;
  try {
    settings = await loadSettings(persistentArea);
  } catch (raw) {
    return { ok: false, message: `设置读不出来：${toEngineError(raw).message}` };
  }
  const profile = settings.profiles.find((item) => item.id === payload.profileId);
  if (profile === undefined) return { ok: false, message: '这个档案已经不在了，请重新打开设置页再试。' };
  return fetchModels(profile);
}

/** 「测试连接」的独立超时（与设置页原来的 20 秒一致）。 */
const TEST_CONNECTION_TIMEOUT_MS = 20_000;
const TEST_CONNECTION_TEXT = 'hello';

async function saveTestHealth(key: string, record: EngineHealth): Promise<string | undefined> {
  try {
    await saveEngineHealth(key, record, sessionArea);
    return undefined;
  } catch (raw) {
    return raw instanceof Error ? raw.message : String(raw);
  }
}

/**
 * 设置页「测试连接」：后台用表单当前值发一次极短翻译请求。
 * **完全绕过 `TieredCache`**（不读不写两层翻译缓存），结果按档案写入会话健康记录。
 */
async function handleTestConnection(
  payload: TestConnectionMessage['payload'],
): Promise<TestConnectionResponse> {
  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  const profileId =
    typeof payload.profileId === 'string' && payload.profileId.length > 0 ? payload.profileId : undefined;

  // 设置只用于补齐缺省字段（Key / kind / targetLang）；读不出来时草稿自带全部字段仍可继续。
  let settings: Settings | undefined;
  let settingsError: unknown;
  try {
    settings = await loadSettings(persistentArea);
  } catch (raw) {
    settingsError = raw;
  }
  const storedProfile = settings?.profiles.find((item) => item.id === profileId);

  const providedKey = payload.apiKey ?? '';
  const hasProvidedKey = providedKey.trim().length > 0;
  if (!hasProvidedKey && profileId !== undefined && settings === undefined) {
    return {
      ok: false,
      code: 'UNKNOWN',
      message: `设置读不出来：${toEngineError(settingsError).message}`,
      latencyMs: elapsed(),
    };
  }
  const resolvedApiKey = hasProvidedKey ? providedKey : storedProfile?.apiKey ?? '';
  const resolvedKind =
    payload.kind !== undefined && payload.kind.length > 0
      ? payload.kind
      : storedProfile?.kind ?? OPENAI_COMPAT_ENGINE_ID;
  const targetLang = payload.targetLang ?? settings?.targetLang ?? DEFAULT_SETTINGS.targetLang;

  const baseUrl = payload.baseUrl.trim();
  if (originPattern(baseUrl) === undefined) {
    return {
      ok: false,
      code: 'AUTH',
      message: `接口地址不是合法的 URL：${payload.baseUrl}`,
      latencyMs: elapsed(),
    };
  }
  if (!isAllowedBaseUrl(baseUrl)) {
    return {
      ok: false,
      code: 'AUTH',
      message: '接口地址必须用 https://；只有本机回环地址（localhost / 127.0.0.1 / ::1）可以用 http://',
      latencyMs: elapsed(),
    };
  }

  const engine = getEngine(resolvedKind);
  if (engine === null) {
    return { ok: false, code: 'AUTH', message: UNKNOWN_KIND_PROBLEM, latencyMs: elapsed() };
  }
  if (engine.needsModel && payload.model.trim().length === 0) {
    return { ok: false, code: 'AUTH', message: NO_MODEL_PROBLEM, latencyMs: elapsed() };
  }

  const config = {
    apiKey: resolvedApiKey,
    baseUrl,
    model: engine.needsModel ? payload.model.trim() : undefined,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TEST_CONNECTION_TIMEOUT_MS);
  try {
    const [rawTranslation] = await engine.translate(
      {
        texts: [TEST_CONNECTION_TEXT],
        from: 'auto',
        to: targetLang,
        signal: controller.signal,
      },
      config,
    );
    const translation = redactSecret(rawTranslation ?? '', resolvedApiKey);
    const healthSaveError =
      profileId === undefined
        ? undefined
        : await saveTestHealth(profileHealthKey(profileId), { state: 'ok', detail: '' });
    return {
      ok: true,
      translation,
      latencyMs: elapsed(),
      ...(healthSaveError === undefined ? {} : { healthSaveError }),
    };
  } catch (raw) {
    const timedOut = controller.signal.aborted;
    const error = toEngineError(raw);
    const code: EngineErrorCode = timedOut ? 'NETWORK' : error.code;
    const rawMessage = timedOut
      ? '测试连接超时（20 秒没有响应），请检查接口地址与网络'
      : error.message;
    const message = redactSecret(rawMessage, resolvedApiKey);
    const healthSaveError =
      profileId === undefined
        ? undefined
        : await saveTestHealth(profileHealthKey(profileId), {
            state: 'bad',
            detail: `${code}：${message}`,
          });
    return {
      ok: false,
      code,
      message,
      latencyMs: elapsed(),
      ...(healthSaveError === undefined ? {} : { healthSaveError }),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 删一条缓存（T1 的 F1 回退）。
 *
 * 后台在这一条里**不判断任何事**：不解析占位符、不改"成功"的定义、不知道什么是回退——
 * 它只按内容脚本给的那个 key 删一次。`F1 整段零改动`的判定在内容脚本
 * （`renderer.fallbackIfTokensMismatch`），缓存的读写在后台，两边不互换角色。
 *
 * **幂等**：key 不存在与删成功对调用方是同一件事（`{ ok: true }`）——
 * 内容脚本可能连发两次（同一段被两轮翻译各判一次），也可能删一个早就被淘汰掉的 key。
 * 删的是**两层**（会话 + 持久）：只删一层的话，下一次会话又把那条坏译文从另一层读回来。
 */
async function handleCacheDelete(payload: { key: string }): Promise<CacheDeleteResponse> {
  const cache = new TieredCache(sessionCache, persistentCache);
  await cache.delete(payload.key);
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (isCancelTranslationMessage(message)) {
    const tabId = sender.tab?.id;
    const sessions = tabId === undefined ? undefined : tabs.get(tabId);
    const { sessionId } = message.payload;
    const session = sessions?.get(sessionId);
    sessions?.delete(sessionId);
    if (tabId !== undefined && sessions?.size === 0) tabs.delete(tabId);
    session?.controller.abort();
    sendResponse({ ok: tabId !== undefined });
    return false;
  }
  if (isCacheDeleteMessage(message)) {
    handleCacheDelete(message.payload)
      .then(sendResponse)
      // 删不掉（存储坏了）不算这一轮的失败：最坏的结果是那条坏译文再活一个 TTL，
      // 而把它抛回内容脚本，会让一次"删缓存"变成页面上一条看不懂的错误。
      .catch(() => sendResponse({ ok: true } satisfies CacheDeleteResponse))
      .catch(() => undefined);
    return true;
  }
  if (isFetchModelsMessage(message)) {
    handleFetchModels(message.payload)
      .then(sendResponse)
      .catch((raw: unknown) => {
        // 这个处理器自己不抛（失败都收成 `{ ok: false, message }`），这一层是纯兜底：
        // 抛出去会变成一次未处理的拒绝 + 一个永远等不到响应的调用方。
        sendResponse({ ok: false, message: `拉取模型清单失败：${toEngineError(raw).message}` } satisfies FetchModelsResponse);
      })
      // `sendResponse` 自己会抛（端口已关）：与翻译那条同一条口径，静默丢弃。
      .catch(() => undefined);
    return true;
  }
  if (isTestConnectionMessage(message)) {
    handleTestConnection(message.payload)
      .then(sendResponse)
      .catch((raw: unknown) => {
        sendResponse({
          ok: false,
          code: 'UNKNOWN',
          message: `测试连接失败：${redactSecret(toEngineError(raw).message, message.payload.apiKey)}`,
          latencyMs: 0,
        } satisfies TestConnectionResponse);
      })
      // `sendResponse` 自己会抛（端口已关）：静默丢弃。
      .catch(() => undefined);
    return true;
  }
  /**
   * 主帧切换完自己之后，把同一个动作扇出给其余帧（见 `MSG.FANOUT_ACTION`）。
   *
   * 只认两种动作：别的一律按形状不符回 `{ ok: false }`，不猜方向——猜错会让整页
   * 一半译文一半原文，而调用方（主帧）本来就知道自己在做什么。
   * 广播里包含主帧自己，动作是幂等的（已翻译时 `TRANSLATE_PAGE` 早退、没译文时
   * `RESTORE_PAGE` 是空操作）。
   */
  const fanout = message as { type?: unknown; payload?: { action?: unknown } } | null;
  if (fanout?.type === MSG.FANOUT_ACTION) {
    const action = fanout.payload?.action;
    const tabId = sender.tab?.id;
    if ((action === 'translate' || action === 'restore') && tabId !== undefined) {
      void sendToFrame(tabId, { type: action === 'translate' ? MSG.TRANSLATE_PAGE : MSG.RESTORE_PAGE });
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false });
    }
    return false;
  }
  if (!isTranslateTextsMessage(message)) return false;
  handleTranslateTexts(message.payload, sender.tab?.id, sender.frameId)
    .then(sendResponse)
    .catch((raw: unknown) => {
      const error: EngineError = toEngineError(raw);
      sendResponse({ ok: false, code: error.code, message: error.message } satisfies TranslateTextsResponse);
    })
    // `sendResponse` 自己会抛：内容脚本先关掉端口（自己的超时、页面跳走、SW 被回收）时
    // 第一个 `sendResponse` 就抛，上面的 catch 又调用它一次、那个异常背后再没有处理者，
    // 整条消息会变成一个未处理拒绝。消息已经没人收，静默丢弃即可。
    .catch(() => undefined);
  // 返回 true 保持消息通道打开，等待异步响应。
  return true;
});
