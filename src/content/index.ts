// src/content/index.ts
import { pickMainRoot } from '../core/main-content';
import { runPool } from '../core/pool';
import { sanitizePageTitle } from '../core/prompt-presets';
import { planBatches, type TextSegment } from '../core/segmenter';
import { isNeverTranslate, resolveEffectiveMainContentOnly, resolveSiteScope } from '../core/site-rules';
import { RETRYABLE_CODES } from '../engines/types';
import {
  isCacheHitsMessage,
  isAttemptMessage,
  MSG,
  type PageState,
  type SetPageScopeMessage,
  type SetPageScopeResponse,
  type TranslateItemResult,
  type TranslateTextsMessage,
  type TranslateTextsResponse,
} from '../shared/messages';
import {
  AUTO_TRANSLATE_HINT_KEY,
  SETTINGS_KEY,
  DEFAULT_SETTINGS,
  loadUiSettings,
  parseAutoTranslateHint,
  type AutoTranslateHint,
  type DisplayMode,
  type UiSettings,
} from '../shared/settings';
import { collectSegments, pageHasKana, type ExtractedSegment, type ExtractorOptions } from './extractor';
import { decideAutoTranslate } from './auto-translate';
import { detectFrameRole } from './frame';
import { tokenSignature } from './inline-token';
import { installDiagnose, type MainContentFlag } from './diagnose';
import { createFreezeWatchdog } from './freeze-watchdog';
import { createHoverTranslator, type HoverController } from './hover';
import { createViewportQueue } from './viewport';
import { createThrottle, type Throttle } from './throttle';
import { clearProgress, createRoundProgress } from './progress';
import { streamInline } from './stream-client';
import type { InlineOptions, InlineTranslation } from './inline-types';
import { createIncrementalObserver } from './observer';
import { DomRenderer } from './renderer';
import { createSelectionTranslator, type SelectionController } from './selection';
import { hideTooltip } from './tooltip';
import { toast } from './toast';

/**
 * 每一轮翻译的世代号：`translatePage` 认领一次就自增，`restorePage` 也自增。
 *
 * 它给"一轮"一个身份，解决两件靠 `running` 一个布尔量表达不了的事：
 *
 * - **还原必须立刻放行下一次翻译**。还原把 renderer 置空了，但上一轮可能还在飞；
 *   如果 running 一直卡到那一轮跑完，用户"还原 → 再翻译"（Alt+W 连按两下就是这条路径）
 *   期间的所有请求都会被入口守卫悄悄吞掉——监听器照常回响应，页面什么都不做。
 * - **旧的一轮不能回来干扰新的一轮**。被接管的那一轮在 await 返回后要安静退出：
 *   不写状态（renderer / 页面级提示属于新的一轮）、也不能在 finally 里把新的一轮的
 *   running 守卫清掉（否则新的一轮在飞时又放进来第三个 renderer）。
 */
let generation = 0;
interface PageSession {
  id: string;
  controller: AbortController;
  href: string;
  rounds: number;
  viewport?: ReturnType<typeof createViewportQueue>;
  hits: Map<string, (hit: TranslateItemResult) => void>;
}
let session: PageSession | null = null;

function createPageSession(): PageSession {
  // HTTP 页没有 randomUUID，getRandomValues 仍可用。
  const id = crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
  const controller = new AbortController();
  // 隔离世界里覆写 history.pushState 捕捉不到站点自己的调用。
  const timer = setInterval(checkLocation, 250);
  controller.signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  return { id, controller, rounds: 0, hits: new Map(), href: location.href };
}

function cancelSession(): void {
  const old = session;
  session = null;
  if (!old) return;
  old.hits.clear();
  old.controller.abort();
  try {
    void chrome.runtime.sendMessage({ type: MSG.CANCEL_TRANSLATION, payload: { sessionId: old.id } })
      .catch(() => undefined);
  } catch {
    // pagehide 时扩展上下文可能已经失效。
  }
}

let renderer: DomRenderer | null = null;
let segments: ExtractedSegment[] = [];
let running = false;
let displayMode: DisplayMode = DEFAULT_SETTINGS.displayMode;
/**
 * 页面翻译那一刻的**设置快照**。增量翻译只复用这份快照，绝不重读设置：
 * 用户中途在弹窗里改了显示模式/目标语言，当前页面也不该一半旧模式一半新模式
 * （改动对新页面生效，本要重来请先还原）。还原时收回。
 */
let pageSnapshot: UiSettings | null = null;
/**
 * 本轮的页面级假名判定（与 `pageSnapshot` 同生同灭）。
 *
 * `shouldSkip` 在单段层面分不出"中文"与"只用汉字的日文"（见 `core/lang.ts`），
 * 这个盲区在整页翻译里表现为「東京都港区赤坂」这类纯汉字段落被当成"已是中文"静默跳过。
 * 采集前对整页 `textContent` 做一次廉价扫描补足上下文：页面出现过假名 → 本轮所有采集
 * （含增量轮）不因"看起来已是目标语言"而跳过。**每轮只扫这一次**，增量轮沿用缓存——
 * 每轮重读全文对大页面就是 O(整页) 的字符串拼接，而页面是不是日文页面不会中途翻转。
 */
let pageKanaSnapshot = false;
/**
 * 本轮的**正文根**（T4 的「仅正文」）：`null` = 整页（`document.body`）。
 *
 * 与 `pageSnapshot` 同生同灭，且**增量轮沿用同一份**——"只翻正文"说的是这一页的采集范围，
 * 翻译之后长出来的导航/评论不该因为走了增量那条路就被翻出来（那样开关就成了半个开关）。
 */
let pageRoot: Element | null = null;
/**
 * 本轮正文识别的读数（T4，只进诊断输出）：开关状态 + 选根的那一行理由。
 *
 * 页面没在翻译状态时它报的是**设置默认值**而不是 null：诊断要回答"这段为什么没翻"，
 * 而"下一轮会用哪一档"在那一刻是已知的（默认档）。理由那一行如实写"本轮未开始"。
 */
let pageMainContent: MainContentFlag = {
  enabled: DEFAULT_SETTINGS.mainContentOnly,
  reason: '本轮未开始（页面还没翻译过）',
};
/**
 * 当页的**临时**作用域覆盖（弹窗的「仅正文 / 整页」切换，T4）。
 *
 * 三条边界，都是为了"它不是设置"：
 * 1. **只存内存**：不写存储、不写站点规则——刷新即失效，换个标签页也不继承；
 * 2. **只影响下一次采集**：已经翻好的页面不会因为一切换就重采（回执里的 `translated`
 *    就是让弹窗说"重新翻译此页生效"）；
 * 3. **还原不清除**：用户切成「整页」往往正是为了还原后重翻一遍，清除它等于白切一次。
 */
let pageScopeOverride: boolean | null = null;
const finished = new Set<string>();
const failedIds = new Set<string>();

/**
 * 本内容脚本实例的身份章。同页出现**更新的一份**实例（扩展热更新；测试里的
 * resetModules + 重新 import 是同一形状）时，旧实例的 MutationObserver 仍挂在
 * **同一个** document.body 上、它自己的防抖定时器也还活着——不清理，旧实例就会
 * 往现在的页面里写自己的宿主、把请求塞进新实例的链路。增量观察者每次被唤醒
 * 都先对一下这份章：不是我就退役。
 */
const INSTANCE_TOKEN = Symbol('jinyi-content-instance');
(globalThis as { __jinyiContentInstance?: symbol }).__jinyiContentInstance = INSTANCE_TOKEN;

/**
 * 这一份实例跑在主帧还是子帧（`all_frames: true` 之后每个 iframe 都会加载这份脚本）。
 *
 * **页面级的东西只归主帧**：状态回执、进度条、提示气泡、诊断模式、悬停/划词的手势监听。
 * 子帧里再冒一份，用户看到的就是"小框里也有进度条"，而弹窗问状态时可能问到某个广告
 * iframe 的 `{translated: false, total: 0}`——那是比"没翻译"更难查的错。
 *
 * **翻译本身不归主帧**：子帧收到 `TRANSLATE_PAGE` / `RESTORE_PAGE` 照常翻自己那份文档。
 * 判定与"判不出来倒向主帧"的理由见 `frame.ts`。
 */
const IS_SUBFRAME = detectFrameRole(globalThis as { top?: unknown }) === 'subframe';

/**
 * 页面级提示的统一出口：子帧里什么都不弹。
 *
 * 为什么不是"在 toast 里判断"：`toast.ts` 是纯 UI 组件（它只认 document），把帧策略塞进去
 * 会让它同时承担布局与"该不该存在"两件事。这里换个出口，调用点一个字都不用改语义。
 */
const notify: typeof toast = IS_SUBFRAME ? () => undefined : toast;

function currentState(): PageState {
  return {
    translated: renderer !== null,
    mode: displayMode,
    total: segments.length,
    done: finished.size,
    failed: failedIds.size,
    // 只有当页**真的被切换过**才报：缺失的语义是"没有覆盖"（弹窗据此按设置显示），
    // 报成 `true`/`false` 任何一个都会冒充成一次用户并没有做过的切换。
    ...(pageScopeOverride === null ? {} : { scopeOverride: pageScopeOverride }),
  };
}

/**
 * 内容脚本 → 后台单次请求的超时**下限**。
 *
 * MV3 的 service worker 空闲约 30 秒就会被浏览器回收。翻译中途被回收时
 * `chrome.runtime.sendMessage` 的 promise **可能永不兑现**：端口既不关闭也不报错，
 * 于是这一批永远停在「翻译中…」——`runPool` 永不 settle、`running` 永不释放，
 * 页面卡死且连重试按钮都出不来（规格 §8：绝不静默失败）。
 *
 * 超时归这一层——调度器自身不设超时（见 `background/scheduler.ts` 的 `callEngine`）。
 */
const BACKGROUND_TIMEOUT_MS = 60_000;
/** 每多一个字符的预算：100ms/字符。见 {@link batchTimeoutMs} 为什么按批大小缩放。 */
const TIMEOUT_PER_CHAR_MS = 100;
/** 上限 300 秒：再慢的接口也不该把用户吊在"翻译中…"上无限等（超时本身就是假话的来源）。 */
const BACKGROUND_TIMEOUT_MAX_MS = 300_000;

/**
 * 这一批的超时预算 = 60 秒 + 批字符数 × 100ms，夹在 [60s, 300s]。
 *
 * 为什么不能是固定值：真机实测（MDN 一页，用户自配接口）平均每批 449 字符、
 * 单请求要 ≈100 秒 —— 固定 60 秒等于**每一批都必然超时**，用户拿到的是假的
 * 「后台没响应」（后台活着，是接口慢）。而设置里单批字符上限可以调到 8000，
 * 固定值在那个档位下更不够用。按字符数缩放让"慢"与"死"重新可分辨。
 *
 * 100ms/字符是保守读数：它把"接口确实还在生成"与"端口已经死了"分开的代价只是
 * 多等一会儿，而误判成超时的代价是让用户对着一次并不存在的失败点重试。
 */
function batchTimeoutMs(chars: number): number {
  return Math.min(
    BACKGROUND_TIMEOUT_MAX_MS,
    Math.max(BACKGROUND_TIMEOUT_MS, BACKGROUND_TIMEOUT_MS + chars * TIMEOUT_PER_CHAR_MS),
  );
}

/** 一条 `TRANSLATE_TEXTS` 消息里全部条目的字符数（非翻译类消息为 0，走下限）。 */
function messageChars(message: unknown): number {
  const items = (message as { payload?: { items?: Array<{ text?: string }> } })?.payload?.items;
  return Array.isArray(items) ? items.reduce((sum, item) => sum + (item.text?.length ?? 0), 0) : 0;
}

/**
 * 后台在超时预算内一次都没响应。文案自带完整语义，所以不再套「无法连接后台」的壳：
 * 用户看到的应该是「后台没响应」，而不是一句会被理解成"网络不通"的通用错误。
 *
 * 秒数取自**这一次实际用的**预算，不是常量——写死 60 秒的话，缩放后这句文案就成了新的假话
 * （用户等了 160 秒，页面告诉他"60 秒没有响应"）。
 */
class BackgroundTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(
      `后台 ${Math.round(timeoutMs / 1000)} 秒没有响应（翻译服务可能已被浏览器回收），请重试`,
    );
    this.name = 'BackgroundTimeoutError';
  }
}

/**
 * 冻结看门狗（整份模块共用一个，批次各自登记票据）。
 *
 * 它治的是超时治不了的那一半：标签页被 Chrome 冻结时，**页面定时器一次都不跑**，
 * `sendToBackground` 那条超时同样不会触发，于是宿主永久停在「翻译中…」、既不报错也不给
 * 重试按钮。真机读数见 `freeze-watchdog.ts` 的文件头。
 */
const freezeWatch = createFreezeWatchdog();

/** 这一条响应里有没有 429（整条失败与条目级失败两种形状都要看）。 */
function isRateLimited(response: TranslateTextsResponse): boolean {
  if (!response.ok) return response.code === 'RATE_LIMIT';
  return Array.isArray(response.results) && response.results.some((item) => item.code === 'RATE_LIMIT');
}


/**
 * 发一条消息给后台，**最多等 `batchTimeoutMs(该批字符数)`**。
 *
 * 超时与消息本身的成败都收敛成同一个 promise 的两种结局，调用方（批任务 / 单条重试）
 * 原有的 try/catch 照旧兜住——失败走已有的 `failBatch` 路径进失败态并可重试，
 * 不会让整个 `runPool` 挂起。
 *
 * 定时器在两种收尾里都会清掉：内容脚本活在页面进程里，一个永不清除的定时器会被页面
 * 一直持有（页面上有几百个批次时就是几百个悬挂的定时器）。
 */
function sendToBackground(message: TranslateTextsMessage, owner?: PageSession): Promise<TranslateTextsResponse> {
  const signal = owner?.controller.signal;
  if (owner) message.payload.sessionId = owner.id;
  return new Promise<TranslateTextsResponse>((resolve, reject) => {
    const timeoutMs = batchTimeoutMs(messageChars(message));
    const timer = setTimeout(() => settle(() => reject(new BackgroundTimeoutError(timeoutMs))), timeoutMs);
    const abort = (): void => settle(() => reject(new DOMException('请求已取消', 'AbortError')));
    const settle = (run: () => void): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      run();
    };
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      (chrome.runtime.sendMessage(message) as Promise<TranslateTextsResponse>).then(
        (response) => settle(() => resolve(response)),
        (error: unknown) => settle(() => reject(error)),
      );
    } catch (raw) {
      // `sendMessage` 自己抛（极端情况下扩展上下文已失效）：与异步失败同一条路。
      settle(() => reject(raw));
    }
  });
}

/** 传输层失败的条目文案：超时自带完整语义，其余套「无法连接后台」的壳。 */
function describeTransportError(raw: unknown): string {
  if (raw instanceof BackgroundTimeoutError) return raw.message;
  return `无法连接后台：${raw instanceof Error ? raw.message : String(raw)}`;
}

/**
 * 页面级失败的文案（`ok: false`：设置读不出来这类"连请求都没发出去"的错）。
 *
 * `RATE_LIMIT` 曾经有一句罐头文案（「免费接口限流，请稍后重试或改用自定义 API」）：它**只为
 * 免费引擎写**，而删掉引擎之后剩下的**唯一**来源是 `openai-compat`（它给的是「接口限流，请稍后重试」），
 * 所以那句话 100% 是假的；更糟的是它**顶掉**了引擎自己更有信息量的那句——`response.message`
 * 本来就是引擎给的话。现在原样透传。
 *
 * **如实记账**：这一支今天**没有任何测试钉住**（T2a 改这句话之前，全仓只有这里与 `README.md`
 * 出现过那句罐头文案；README 在 T3 里也已经改掉），改动不会有测试红。
 * **不许**为此补一条"读起来像是守住了"的恒真断言——正确的守卫是
 * "没有可用引擎 ⇒ 零请求"与空态那几条，它们测的是行为，不是这句话。
 *
 * ⚠ `noticePriority`（哪种错更该先弹）**一个字都不动**：那条判的是优先级，与文案里提不提
 * 免费接口无关。
 */
function describeError(response: { code: string; message: string }): string {
  if (response.code === 'AUTH') return response.message;
  if (response.code === 'RATE_LIMIT') return response.message;
  return `翻译失败：${response.message}`;
}

/**
 * 一条页面级提示候选：文案 + 它的错误码。
 * 错误码不是装饰——整轮弹哪一条由它决定（`pickNotice`），文案自己看不出来。
 */
interface PageNotice {
  code: TranslateItemResult['code'];
  message: string;
}

/**
 * 页面级提示的优先级：`AUTH` > `RATE_LIMIT` > 其它。
 *
 * 取舍理由与规格 §8 一致：AUTH 要用户**去设置页填 Key**，不处理整页永远翻不出来；
 * RATE_LIMIT 只要等一等；其余（网络抖动、后台超时、形状不符）大多是瞬时或局部问题，
 * 段级标注已经够看到。让"最需要用户采取行动"的那条赢，而不是让"最后写入"的那条赢。
 */
function noticePriority(code: TranslateItemResult['code']): number {
  if (code === 'AUTH') return 2;
  if (code === 'RATE_LIMIT') return 1;
  return 0;
}

/**
 * 择一：优先级更高的候选顶掉较低的；**打平时保留先到的**——同码的 N 条失败说的是
 * 同一件事，后到的一条不该把先到的换掉（更不该各弹一次）。整轮收尾只 toast 这一条。
 */
function pickNotice(current: PageNotice | null, next: PageNotice): PageNotice {
  if (current === null) return next;
  return noticePriority(next.code) > noticePriority(current.code) ? next : current;
}

/** 一轮翻译（或一个增量轮）攒下的页面级提示候选集。见 {@link createNoticeTracker}。 */
interface NoticeTracker {
  record(next: PageNotice): void;
  peek(): PageNotice | null;
}

/**
 * 建一份"本轮页面级提示"账本：批次任务并发往里 `record`，整轮跑完 `peek` 一条去弹。
 *
 * 状态收在闭包里而不是模块变量上，有两个好处：每一轮天然从零开始（旧实现靠
 * `lastError = null` 手动清，清漏一次上一轮的错误就会混进这一轮）；并且
 * 整页（`translatePage`）与增量（`translateIncremental`）共用**同一套**择一逻辑，
 * 不再两处各写一份覆盖规则。
 */
function createNoticeTracker(): NoticeTracker {
  let current: PageNotice | null = null;
  return {
    record(next: PageNotice): void {
      current = pickNotice(current, next);
    },
    peek(): PageNotice | null {
      return current;
    },
  };
}

/**
 * 条目级失败要不要挂重试按钮，判据是 `engines/types.ts` 的 `RETRYABLE_CODES` 那一份，
 * 本层不再自带一套集合——两处各写一份时「哪个码算可重试」会随改动漂移。
 *
 * - 可重试：`NETWORK`（抖动）、`RATE_LIMIT`（限流），重发还有机会成功。
 * - 不可重试：`AUTH` 重试多少次都是同一个结果（规格 §8：不重试，改为页面 toast）；
 *   `TOO_LONG` 该走切分降级、`BAD_RESPONSE` 重试同一个输入没有意义——给它们挂上按钮，
 *   用户只会对着注定失败的段落反复点（一个 200 段的页面就是 200 个没用的按钮）。
 * - `code === undefined` 仍算可重试：没有错误码的失败（响应形状不符、后台漏了这条）
 *   是「这次没拿到结果」，不是「这段翻不了」。
 */
function isRetryable(code: TranslateItemResult['code']): boolean {
  return code === undefined || RETRYABLE_CODES.has(code);
}

/**
 * 整批失败且**错误码相同**时的兜底提示。
 *
 * 后台的 `translateBatch` 是逐条上报失败的（见 `background/scheduler.ts`），所以缺 API Key /
 * Key 无效这类问题表现为 `{ ok: true, results: [{ text: null, code: 'AUTH', … }, …] }`，
 * 而不是 `{ ok: false }`——`describeError` 那条路收不到它。没有这一层，用户只会看到满屏
 * 一模一样的错误标签，完全不知道发生了什么（规格 §8 要求的是「不重试；页面 toast + 弹窗红点」）。
 *
 * 只对"这一批**每一条**都失败且错误码相同"生效：部分失败是正常的，逐个标注即可。
 *
 * `batchSize` 必须显式传本批的条目数，不能拿 `failures.length === results.length` 代替：
 * 调用方传进来的可能只有失败的那些条目（`applyResults` 就是这么调的），那样比较恒为真，
 * 一条失败混在成功里也会弹出"整批失败"的提示。
 *
 * 返回 `PageNotice`（不是裸文案）：错误码要跟着走完整轮，收尾时按优先级择一（`pickNotice`）。
 * 返回 null 表示不该弹提示。
 */
function sameCodeFailureMessage(results: TranslateItemResult[], batchSize: number): PageNotice | null {
  const failures = results.filter((result) => result.text === null);
  if (failures.length === 0 || failures.length !== batchSize) return null;

  const [first] = failures;
  if (first?.code === undefined) return null;
  if (failures.some((failure) => failure.code !== first.code)) return null;

  const message = first.message ?? describeError({ code: first.code, message: '翻译失败' });
  if (first.code === 'AUTH') {
    return { code: first.code, message: `${message}（在扩展设置里填好 API Key 后重新翻译此页）` };
  }
  if (first.code === 'NETWORK') {
    // 整批网络失败几乎从不是"抖了一下"，而是这个接口根本到不了（连超时都不返回）。
    // 只说"翻译失败"会让用户以为插件坏了。保留前半句的因果链，把"换一个接口"换成
    // "核对你自己填的地址"——今天用户配的**就是**他自己的接口，"默认的免费接口"这个主语
    // 已经不存在了。
    return {
      code: first.code,
      message: `${message}。如果反复出现，说明当前网络到不了这个翻译接口——请检查该档案的接口地址是否可达（在扩展设置里核对地址与网络）。`,
    };
  }
  return { code: first.code, message };
}

/**
 * 响应里的一个条目在**运行时**是不是 `TranslateItemResult`。
 *
 * 只校验身份字段 `id`：`text` 是不是 null 由后面按条目判断（null 是正常的条目级失败），
 * 但 id 缺失/不是字符串时这条结果根本对不上任何一段，只能当它不存在。
 */
function isResultItem(value: unknown): value is TranslateItemResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { id?: unknown }).id === 'string' &&
    (value as { id: string }).id.length > 0
  );
}

/** 形状不符的响应：整批收敛成失败态时给用户看的文案。 */
const MALFORMED_RESPONSE = '翻译响应格式不正确，请重试';

/**
 * 段 id → 后台算出的缓存键（`buildCacheKey` 的结果，由响应带回）。
 *
 * 只为了一件事：**F1 判定回退时把那一条坏译文从缓存里删掉**（发 `CACHE_DELETE`）。
 * 不删的后果是"这一段永久不翻"——后台那次调用在它自己看来是成功的，坏译文已经落盘，
 * 下次命中同 key ⇒ 又回退 ⇒ 每一轮都白跑一次请求。
 *
 * 内容脚本**算不出**这个键（键里有引擎与配置指纹，那些字段刻意不在 `UiSettings` 投影里），
 * 所以只能由后台把它当初算键的那一个值带回来，这里只当不透明字符串转发。
 */
const cacheKeys = new Map<string, string>();
/** 删缓存失败的累计次数（只进诊断读数，不影响任何路径）。 */
let cacheDeleteFailures = 0;

/**
 * 发一条**不需要回音**的消息（只用于 `CACHE_DELETE` 这类清理动作）。
 *
 * 与 `sendToBackground` 分开是刻意的：那条有超时预算、失败要进失败态（一次翻译请求
 * 没回音 = 用户拿不到译文）。删缓存反过来——失败的最坏结果只是那条坏译文再活一个 TTL，
 * 为一个清理动作挂超时、重试、失败态，是把"清理"升级成"又一次可能失败的翻译"。
 * 所以这里**不等待、不重试、不抛错**，只把失败累计进诊断读数。
 */
function postToBackground(message: unknown): void {
  try {
    void Promise.resolve(chrome.runtime.sendMessage(message)).catch(() => {
      cacheDeleteFailures += 1;
    });
  } catch {
    // `sendMessage` 自己抛（扩展上下文已失效）：与异步失败同一条口径，只记数。
    cacheDeleteFailures += 1;
  }
}

/** F1 判定回退 → 把这一段的缓存条目删掉（找不到 key 就什么都不做）。 */
function dropCacheForSegment(segmentId: string): void {
  const key = cacheKeys.get(segmentId);
  if (key === undefined) return;
  postToBackground({ type: MSG.CACHE_DELETE, payload: { key } });
}

/**
 * 落地一批条目级结果。
 *
 * 失败条目一律标注错误文案，重试按钮按 `isRetryable` 决定——只有 `RETRYABLE_CODES`
 * 里那两类（网络抖动、限流）才挂按钮，其余错误挂上去也只是让用户白点。
 * 整个响应**全部失败且错误码相同**时，逐条标注之外再加一句整批提示，由调用方选时机弹。
 * 返回该提示（带错误码，供收尾按优先级择一；不需要时返回 null）。
 *
 * `results` 来自消息边界，类型断言拦不住它：`TranslateTextsResponse` 只是编译期声明，
 * 后台版本不匹配、引擎适配器出错都可能回一个 `results: undefined` 或元素形状不对的响应
 * （`Array.isArray` 收窄之后这里的参数其实已经是 `unknown`）。**形状不符按本批全部失败处理**
 * （逐段失败态 + 重试），不抛异常：抛出去会逃出并发池、reject 掉整轮，把页面永久留在
 * "翻译中…"——宿主停在 pending、renderer 守卫又让后续翻译变成空操作，用户既看不到失败
 * 也重试不了（规格 §8：绝不静默失败）。
 *
 * 逐条对应而不是按下标对齐：坏的条目丢掉之后下标会错位，`id` 才是唯一的身份。
 */
function applyResults(batch: TextSegment[], results: unknown): PageNotice | null {
  if (!Array.isArray(results)) {
    failBatch(batch, MALFORMED_RESPONSE);
    return { code: undefined, message: MALFORMED_RESPONSE };
  }

  // 按 id 建立索引再逐条对应：坏形状的条目被丢掉之后下标会错位，`id` 才是唯一的身份。
  const byId = new Map<string, TranslateItemResult>();
  for (const result of results) {
    if (!isResultItem(result)) continue;
    byId.set(result.id, result);
    // 后台带回的缓存键：等这一段真被判回退时用来删掉那条坏译文（见 cacheKeys 的注释）。
    if (result.cacheKey !== undefined) cacheKeys.set(result.id, result.cacheKey);
  }

  const failures = new Map<string, TranslateItemResult>();
  // 有没有哪一段**根本没拿到结果**（形状不符被丢掉，或后台漏了这一条）。
  // 这与"部分条目翻译失败"是两回事：后者是正常的（`{ id, text: null, code }`），
  // 前者说明这个响应的形状跟本批对不上，要额外给整批提示。
  let missingResult = false;
  for (const item of batch) {
    const result = byId.get(item.id);
    if (result !== undefined && result.text !== null) {
      // 译出来了就不该再算失败：轮末补译那条路径重发的是**先标过失败**的段，
      // 不回删就会同一段既进 `finished` 又留在 `failedIds`，进度条上 `done + failed`
      // 会超过段落数（`retrySegment` 早就在删了，这里补上同一个动作）。
      failedIds.delete(item.id);
      finished.add(item.id);
      renderer?.update(item.id, result.text);
      continue;
    }
    if (result === undefined) missingResult = true;
    const marked = result ?? { id: item.id, text: null as null, message: MALFORMED_RESPONSE };
    failures.set(item.id, marked);
    // 单条渲染失败不拖垮这一批：`failSegment` 自己兜住异常（并且已经记进 failedIds），
    // 循环必须把**剩下的每一条**都标完，否则没轮到的那些会永远停在"翻译中…"。
    failSegment(item.id, marked.message ?? '翻译失败', isRetryable(marked.code));
  }

  // 整批同码提示只按**真的回来了的**那些条目算：没回来的条目没有 code 可比，
  // 它们的提示由 MALFORMED_RESPONSE 负责。
  if (missingResult) return { code: undefined, message: MALFORMED_RESPONSE };
  return sameCodeFailureMessage([...failures.values()], batch.length);
}

/**
 * 响应级失败（`ok: false`）：连引擎都没问到，标注**本批**条目。
 *
 * 只标本批：一个响应只代表它自己那一批的对错。标整页会把别的批次已经翻译好的片段
 * 一起算成失败——`applyResults` 从不回删被误标的 id，`done + failed` 会超过 `total`，
 * 状态面板上就出现"一段既译好了又算失败"。提示不在这里弹，攒进本轮的提示账本由调用方
 * 在整轮跑完后弹一次。
 */
function failBatch(batch: TextSegment[], message: string): void {
  for (const segment of batch) failSegment(segment.id, message);
}

/**
 * 把一段标成失败态（记进 `failedIds` + 渲染）。**这一步自己绝不抛异常**：
 * 它跑在并发池的任务里，`core/pool.ts` 的契约是"调用方负责在任务内部捕获"——
 * 一个异常逃出去就会 reject 掉整轮，剩下的条目会永远停在"翻译中…"，
 * 而收尾那句 `toast(页面级提示)` 也永远到不了（页面静默卡死）。
 *
 * 第一次渲染失败就退回一句纯文本：连错误标签都挂不上去的宿主，也别再让它
 * 以一个未捕获的异常收场。
 */
function failSegment(segmentId: string, message: string, canRetry = true): void {
  failedIds.add(segmentId);
  try {
    renderer?.fail(segmentId, message, canRetry);
  } catch {
    try {
      renderer?.fail(segmentId, '翻译失败');
    } catch {
      // 这一段的宿主已经彻底不可用：失败已经记进 failedIds（状态面板仍然对得上），
      // 不再往上抛——整轮的其余条目还得继续。
    }
  }
}

function cancelled(owner: PageSession, response?: TranslateTextsResponse, raw?: unknown): boolean {
  if (owner !== session) return true;
  if (owner.href !== location.href) {
    resetNavigation();
    return true;
  }
  const aborted = response?.ok
    ? Array.isArray(response.results) && response.results.some((item) => item?.code === 'ABORTED')
    : response?.code === 'ABORTED' || (raw as { name?: unknown } | null)?.name === 'AbortError';
  if (aborted) restorePage();
  return aborted;
}

async function translatePage(): Promise<void> {
  if (running) return;
  // 已经翻译过就不重复翻译；要重来请先还原（避免插入两份译文）。
  if (renderer) return;
  // 手动翻译会把排程中的自动翻译作废：用户已经在做了，几秒后再补一次是多余的
  // （而且那一轮的 `running` 守卫会把它挡掉，留着只是让定时器白跑一趟）。
  cancelAutoTranslate();
  // 惰性化（T2）：整页翻译本身也是一次真实手势（Alt+W / 右键菜单 / 弹窗按钮）。
  // `activateFeatures()` 幂等——已经武装过（比如弹窗先问过 `GET_PAGE_STATE`）就什么都不做。
  activateFeatures();

  // 认领这一轮的身份，并**同步**占住 running：下一个触发（同一轮宏任务里的连按）
  // 会在这里被拦住。generation 只被 restorePage 与下一轮推进，所以是"我这一轮"的凭据。
  const mine = ++generation;
  running = true;
  watchNavigation();
  const owner = createPageSession();
  session = owner;
  try {
    await startPage(owner, mine);
  } catch (raw) {
    if (cancelled(owner, undefined, raw)) return;
    restorePage();
    throw raw;
  } finally {
    if (owner === session) {
      running = false;
      if (renderer === null) cancelSession();
    }
  }
}

async function startPage(owner: PageSession, mine: number): Promise<void> {

  // **用投影**（`loadUiSettings`），不是完整设置。要把话说准：这是**类型级**的边界，
  // 不是内存级隔离——`loadUiSettings` 内部仍会把**整份设置（含 apiKey）**反序列化出来
  // 再丢掉字段，只要密钥和设置存在同一个键里，这一次瞬态出现就不可避免。投影买到的是：
  // 本层下游代码**拿不到** apiKey 字段、不可能把它写进消息或日志（规格 §7.3 的边界，
  // 由 `tests/content/privacy-guard.test.ts` 守着），而内容脚本跑在 isolated world 里，
  // 页面脚本本来就访问不到它的堆——残留风险接近 0。真正的结构性隔离要把 apiKey 拆成
  // 独立存储键（属后续工作，本版本未做，别按"密钥绝不进网页内存"来理解）。
  // 本文件用到的 targetLang / displayMode / concurrency / maxBatchChars /
  // maxSegmentsPerBatch / siteRules 全在投影里（siteRules 供下面那道「永不翻译」闸用）。
  const settings: UiSettings = await loadUiSettings();
  // 等待设置读取期间可能已经被还原/被接管：安静退出，不碰任何状态。
  if (cancelled(owner)) return;

  // 站点规则：命中「永不翻译」时不采集、不发任何请求（规格 2026-09-18 §5）。
  //
  // **只拦这一处就够**：三个整页翻译入口都汇到本函数——Alt+W 与弹窗主按钮发 `TOGGLE_PAGE`、
  // 右键菜单发 `TRANSLATE_PAGE`，前两者的未翻译分支与后者都落到 `runTranslate()` → 这里。
  // 反过来，把闸挂到消息层那个 `if (type === MSG.TRANSLATE_PAGE)` 分支上就只盖住三分之一
  // （另两个入口照样翻——而它们恰好占了三个入口里的两个）。这条落点之争有读数：
  // 测试里「TOGGLE_PAGE 同样被拦」那条。划词与悬停**故意不受约束**：那是用户主动发起的
  // 单段翻译，与"这站整页不该翻"是两件事。
  //
  // **位置两头都不能挪**：
  // - 再早没有意义——`siteRules` 只来自上面那次本来就必需的 `loadUiSettings()`；而且跨过
  //   `mine !== generation` 这道守卫去动 `running`，会让**被接管的那一轮**把新一轮的守卫清掉。
  // - 再晚也不行——采集有副作用（写 `data-jy-id` / `data-jy-translated`），拦晚了就把一个
  //   "不该翻"的页面**永久**标成已处理：这两类标记只由渲染器的 `restore()` 统一清除
  //   （见 `extractor.ts` 的副作用注释），而这一轮压根没建 renderer，没有东西可 restore。
  //   实测把闸挪到 `collectSegments` 之后：DOM 成了 `<p data-jy-id="jy-1-…" data-jy-translated="1">`，
  //   而且**连"解除规则再翻一次"都救不回来**——下一轮采到 0 段，页面被这个判断判了死刑，
  //   用户只剩一句提示和一堆隐形标记（"守卫已收回"那条用例在这里也是红的）。
  //
  if (isNeverTranslate(settings.siteRules, location.hostname)) {
    notify('此站已设为「永不翻译」，可在扩展弹窗里解除');
    return;
  }

  // 页面级假名判定：**采集之前**对整页文本扫这一次（见 pageKanaSnapshot 的注释），
  // 本轮整页与后续增量共用这份结果。
  //
  // **刻意不缩范围**：假名是"这一页是不是日文页面"的上下文，正文之外的导航里出现
  // 假名同样是证据。缩到正文根里扫，日文站点的正文里恰好没有假名时整页纯汉字段落
  // 又会被当成"已是中文"静默跳过——那正是这个判定存在的理由。
  const kanaOnPage = pageHasKana(document.body);
  /**
   * 「仅正文 / 整页」这一轮用哪一档：优先级为弹窗临时覆盖 > 站点规则
   * （`content-only` / `full-page`）> 全局默认设置，判据在 `resolveEffectiveMainContentOnly`。
   *
   * **子帧里恒为整页**：`pickMainRoot` 判的是"这个文档的正文在哪"，而 iframe 里根本没有
   * "正文"这个概念——一个 300×250 的挂件、一段嵌入的视频页、一个广告位，选根只会把
   * 本来就不多的内容再选掉一半。理由与 `IS_SUBFRAME` 同源。
   *
   * 判据**只在这里读一次**：本轮之后 pageSnapshot / pageRoot 才是唯一来源
   * （增量轮与诊断都读它们，谁也不许再读设置或覆盖）。
   */
  const siteScope = IS_SUBFRAME ? null : resolveSiteScope(settings.siteRules, location.hostname);
  const mainContentOnly = IS_SUBFRAME
    ? false
    : resolveEffectiveMainContentOnly(
        settings.siteRules,
        location.hostname,
        settings.mainContentOnly,
        pageScopeOverride,
      );
  let root: Element | null = null;
  let rootReason: string;
  if (mainContentOnly) {
    // 选根失败/判不出来时 `pickMainRoot` 自己退回 `body`（保守优先，见 core/main-content.ts）。
    // 关掉开关时**一次都不调用**——验收 8 钉的就是这条（整页模式必须与 T4 之前逐字相同）。
    const picked = pickMainRoot(document);
    root = picked.root;
    rootReason = picked.reason;
  } else {
    // 关掉开关时的理由只说根本身（"整页"三个字由诊断那行的 `mainContentOnly=false` 负责，
    // 两句都说就等于同一件事写两遍）。这一支**刻意不写在分支之外**：那样无论开关在哪一档
    // 都会读一次整页文本（`pickMainRoot` 之外的第二处全场扫描）。
    rootReason = `body · text ${String(document.body.textContent?.length ?? 0)}`;
  }
  // 范围来源说明：只有"由弹窗临时切换"或"由站点规则决定"时才追加，供诊断展示。
  if (!IS_SUBFRAME) {
    if (pageScopeOverride !== null) rootReason += ' · 本页临时切换';
    else if (siteScope !== null) rootReason += ` · 站点规则 ${siteScope ? 'content-only' : 'full-page'}`;
  }
  // 行内 token 开关：设置项 `inlineTokenEnabled`（默认 true）。关掉 = 逐字回到 v0.1.0 的
  // 送翻文本（句子里的 `<code>` 整块不进段）。本轮整页与后续增量共用这一份快照。
  //
  // `scope` 只换根、不改任何判据（见 ExtractorOptions.scope）：隐藏判定、噪声闸、假名判定、
  // token 分词、`data-jy-*` 副作用逐字相同，唯一变量是"从哪儿开始扫"。
  const collected = collectSegments(document.body, {
    targetLang: settings.targetLang,
    pageHasKana: kanaOnPage,
    inlineTokenEnabled: settings.inlineTokenEnabled,
    skipPageChrome: settings.skipPageChrome,
    scope: root ?? undefined,
  });
  if (collected.length === 0) {
    notify('没有找到需要翻译的内容');
    return;
  }

  displayMode = settings.displayMode;
  // 增量层的唯一设置来源：此后新内容一律沿用这份快照（见 translateIncremental）。
  pageSnapshot = settings;
  pageKanaSnapshot = kanaOnPage;
  // 正文根与它的读数：增量轮（`currentScanOptions`）与诊断读的是这一份，
  // 不是重新选一次——同一个页面两次选根必须给出同一个答案，否则"为什么只翻了半截"无从查起。
  pageRoot = root;
  pageMainContent = { enabled: mainContentOnly, reason: rootReason };
  finished.clear();
  failedIds.clear();
  segments = collected;
  renderer = new DomRenderer(
    document,
    settings.displayMode,
    (segmentId) => void retrySegment(segmentId),
    // 第 4 参：F1 判定回退时把这一段的缓存条目删掉（见 dropCacheForSegment）。
    dropCacheForSegment,
  );
  const throttle = createThrottle(settings.concurrency);
  const viewport = createViewportQueue(async items => {
    if (cancelled(owner)) return;
    owner.rounds++;
    try {
      await translateRound(owner, mine, settings, items, throttle);
    } catch (raw) {
      if (cancelled(owner, undefined, raw)) return;
      restorePage();
      notify(describeTransportError(raw));
    } finally {
      owner.rounds--;
    }
  }, owner.controller.signal);
  owner.viewport = viewport;
  incremental.enable(segments);
  await viewport.add(segments);
}

async function translateRound(
  owner: PageSession, mine: number, settings: UiSettings, items: ExtractedSegment[], throttle: Throttle,
): Promise<void> {
  const current = renderer!;
  const viewport = owner.viewport!;
  const pageTitle = currentPageTitle();
  const pageErrors = createNoticeTracker();
  for (const item of items) current.mountDeferred(item, 'queued');
  const textSegments: TextSegment[] = items.map((s) => ({
    id: s.id,
    text: s.text,
    order: s.order,
    tokenSignature: tokenSignature(s.tokens),
  }));
  // 每轮按文本和 token 指纹去重，缓存仍按完整配置跨轮复用。
  const membersByText = new Map<string, TextSegment[]>();
  for (const segment of textSegments) {
    const key = `${segment.text}\u0000${segment.tokenSignature ?? ''}`;
    const group = membersByText.get(key);
    if (group === undefined) membersByText.set(key, [segment]);
    else group.push(segment);
  }
  /** 代表段 id → 同文本的全部段（含代表段自己）。代表段取每组**首次出现**的那一段。 */
  const membersByRepId = new Map<string, TextSegment[]>();
  const representatives: TextSegment[] = [];
  for (const group of membersByText.values()) {
    const representative = group[0] as TextSegment;
    representatives.push(representative);
    membersByRepId.set(representative.id, group);
  }
  /** 本批的全部落地段：代表段摊回同文本组（失败标注、形状兜底都按这个全集算）。 */
  const expandBatch = (batch: TextSegment[]): TextSegment[] =>
    batch.flatMap((representative) => membersByRepId.get(representative.id) ?? [representative]);
  /**
   * 响应条目按代表段 id 回来，逐条复制给组内每一段（换掉 id、其余原样）。
   * 认不出 id 的条目（形状不符/不属于任何组）原样交给 `applyResults` 的既有防线。
   */
  const expandResults = (results: unknown): unknown => {
    if (!Array.isArray(results)) return results;
    const out: unknown[] = [];
    for (const result of results) {
      if (!isResultItem(result)) {
        out.push(result);
        continue;
      }
      const group = membersByRepId.get(result.id);
      if (group === undefined) {
        out.push(result);
        continue;
      }
      for (const member of group) out.push({ ...result, id: member.id });
    }
    return out;
  };

  const batches = planBatches(representatives, {
    maxBatchChars: settings.maxBatchChars,
    maxSegmentsPerBatch: settings.maxSegmentsPerBatch,
  });
  /**
   * 只有一批时不显示进度条：那一条落地整轮就结束了，浮层闪一下只是噪音。
   * 进度条是给"几百段、要跑几十秒"那种页面准备的。
   */
  const tracksProgress = batches.length > 1 && !IS_SUBFRAME;
  const progress = tracksProgress ? createRoundProgress(document, items.length) : null;

  /**
   * 轮末补译的名单（限流失败的代表段）与收集开关。
   *
   * 限流是**时间**问题不是内容问题：撞 429 的那几段过一会儿再发照样翻得出来。可第一遍
   * 跑完就没人再管它们了——它们在后台只拿到退避预算内的那几次尝试（读数是 500ms/1500ms
   * 那一版给的两次），预算烧完就永久停在红字上（真机读数：窄窗口下 96 段永久失败，而
   * 窗口通常在几秒内就空了出来）。
   * 所以一轮结束时把限流失败的那几段重排一遍、再走同一个池和同一个阀。
   *
   * **最多补一遍**（开关在补译之前关掉）：供应商持续限流时，"补完还是 429"就该停在失败态
   * 给用户「重试」按钮——否则轮末会无限补译，页面永远收不了尾。
   */
  const rateLimitedReps: TextSegment[] = [];
  let collectingRateLimited = true;
  const collectRateLimited = (batch: TextSegment[], response: TranslateTextsResponse): void => {
    if (!response.ok) {
      rateLimitedReps.push(...batch);
      return;
    }
    const limited = new Set<string>();
    if (Array.isArray(response.results)) {
      for (const result of response.results) {
        if (isResultItem(result) && result.code === 'RATE_LIMIT') limited.add(result.id);
      }
    }
    for (const representative of batch) if (limited.has(representative.id)) rateLimitedReps.push(representative);
  };

  /** 一批的翻译任务；第一遍与轮末补译那一遍共用同一份实现（含看门狗、超时、去重摊回）。 */
  const batchTask = (batch: TextSegment[]): (() => Promise<void>) => async () => {
    // 被接管的那一轮不再动页面：此时 renderer / finished / failedIds 都已经属于
    // 下一代，落笔只会把新的一轮搅乱（比如把新宿主标成失败）。
    if (cancelled(owner)) return;
    // 同文组每段只能领取一次（取消或已领取的段不再重复发送）；重新挑代表。
    if (collectingRateLimited) {
      const visible: TextSegment[] = [];
      for (const rep of batch) {
        const group = membersByRepId.get(rep.id)!;
        const live = group.filter(item => viewport.claim(item.id));
        progress?.skip(group.length - live.length);
        if (!live.length) continue;
        membersByRepId.set(live[0].id, live);
        visible.push(live[0]);
      }
      batch = visible;
      if (!batch.length) return;
    }
    const fullBatch = expandBatch(batch);
    const unresolved = () => fullBatch.filter(item => !finished.has(item.id));
    for (const rep of batch) {
      owner.hits.set(rep.id, hit => {
        const group = membersByRepId.get(rep.id)!;
        applyResults(group, expandResults([hit]));
        progress?.update(group, finished, failedIds);
      });
    }
    /**
     * 第几次尝试。标签页被冻结时看门狗会重发这一批，于是**两次尝试可能都会回来**；
     * 只有最后一次被承认，先前那次的响应直接丢弃（否则同一段会被渲染两次，
     * 而"已冻结重发"的标注也可能被一次迟到的旧响应盖掉）。
     */
    let attempt = 0;
    /**
     * 这一批"有结论了"的信号。任务体等的是它、不是某一次尝试：被冻结那一次的 promise
     * 是永远不会兑现的僵尸，等它就等于让整轮 `runPool` 被一批死请求拖住
     * （表现正是"译文都出来了，但弹窗的进度永远不到 100%"）。
     */
    let rejectBatch!: (error: unknown) => void;
    let settleBatch!: () => void;
    const batchSettled = new Promise<void>((resolve, reject) => {
      rejectBatch = reject;
      settleBatch = resolve;
    });

    const runOnce = async (): Promise<void> => {
      const mine2 = ++attempt;
      // 请求要出去了：这一段从"排队中"升级为"翻译中"。
      renderer?.startFetching(fullBatch.map((segment) => segment.id));
      let response: TranslateTextsResponse;
      try {
        response = await sendToBackground({
          type: MSG.TRANSLATE_TEXTS,
          payload: {
            items: batch.map((segment) => ({ id: segment.id, text: segment.text, tokenSignature: segment.tokenSignature ?? '' })),
            targetLang: settings.targetLang,
            ...(pageTitle === undefined ? {} : { pageTitle }),
          },
        }, owner);
      } catch (raw) {
        // SW 被回收、扩展刚更新过时 sendMessage 会抛（"Receiving end does not exist"）；
        // SW 中途被回收时更常见的是**永不兑现**，由 `sendToBackground` 的超时收敛。
        // 一个批次炸掉不该让后面的批次跟着停：收敛成条目级失败继续跑。
        // `fullBatch` 含同文本的全部段：一个代表段炸了，摊到的每一段都进失败态。
        // 这一轮已经被接管：没人再关心这一批的结论，但**必须**给个收尾，
        // 否则任务体永远等在 `batchSettled` 上，那一轮的 `runPool` 与
        // `finally` 里的守卫收回都会被一批死请求拖住。
        if (mine !== generation) {
          settleBatch();
          return;
        }
        // 已经有更新的尝试在飞：收尾交给它。这里抢着 settle 会把这一批提前摘掉。
        if (attempt !== mine2) return;
        if (!cancelled(owner, undefined, raw)) failBatch(unresolved(), describeTransportError(raw));
        settleBatch();
        return;
      }

      // 响应回来后这一轮可能已经被还原/被接管，也可能已经被看门狗重发过：都丢掉。
      if (mine !== generation) {
        settleBatch();
        return;
      }
      if (attempt !== mine2) return;
      if (cancelled(owner, response)) return settleBatch();
      /**
       * 限流信号有两个形状：整条失败（`ok:false` + code）与条目级失败
       * （`ok:true` + 某条 `code:'RATE_LIMIT'`），两个都要认，否则最常见的那一种
       * ——后台按条目上报——会漏掉，阀就永远不触发。
       */
      if (isRateLimited(response)) {
        throttle.penalize();
        if (collectingRateLimited) collectRateLimited(batch, response);
      } else {
        throttle.succeeded();
      }

      // 条目级失败（缺 API Key、限流、断网）走的是 ok: true + text: null 这条路，
      // 见 `sameCodeFailureMessage`：整批同码时只攒一句提示，且不挂重试按钮。
      if (!response.ok) {
        pageErrors.record({ code: response.code, message: describeError(response) });
        failBatch(unresolved(), response.message);
        return settleBatch();
      }
      // `applyResults` 自己校验响应形状：形状不符时整批进失败态，不抛异常。
      // 响应按代表段的 id 回来，先摊回全集再落地（逐段渲染/计数，见上方去重注释）。
      const notice = applyResults(unresolved(), expandResults(response.results));
      if (notice !== null) pageErrors.record(notice);
      settleBatch();
    };

    const ticket = freezeWatch.add(() => {
      if (cancelled(owner)) return;
      // 先如实标注（走的是既有的失败态，重发成功后会被正常译文覆盖），再重发。
      failBatch(unresolved(), '页面曾被浏览器挂起，本批已重发');
      // 与「重试」按钮同一条口径（见 `retrySegment` 里那句 `failedIds.delete`）：
      // 重发一开始就把刚记下的失败收回，否则成功后这一段会同时算进 done 与 failed，
      // 状态面板报出的结论数会比段落数还多。
      for (const segment of fullBatch) failedIds.delete(segment.id);
      void runOnce().catch(rejectBatch);
    }, owner.controller.signal);
    try {
      void runOnce().catch(rejectBatch);
      await batchSettled;
      if (mine === generation) progress?.update(fullBatch, finished, failedIds);
    } catch (raw) {
      // 兜底：整批进失败态（可重试）——绝不静默失败。逐条挂的是"本批没法处理"这句
      // 稳定文案（异常原文可能很长/含内部细节），原始原因只进页面级提示。
      const detail = raw instanceof Error ? raw.message : String(raw);
      if (mine !== generation) return;
      pageErrors.record({ code: undefined, message: `翻译失败：${detail}` });
      failBatch(unresolved(), MALFORMED_RESPONSE);
    } finally {
      for (const item of batch) owner.hits.delete(item.id);
      freezeWatch.remove(ticket);
    }
  };

  /** 一遍池：把这些批次交给 `runPool`，并发由本轮那个阀决定。 */
  const runThrough = async (list: TextSegment[][]): Promise<void> => {
    await runPool(
      list.map(batchTask),
      // 动态上限：撞 429 时 `throttle` 会把它压下来，之后阶梯回升（见 throttle.ts）。
      throttle,
      owner.controller.signal,
    );
  };

  await runThrough(batches);
  // —— 轮末补译：只此一遍。名单先清空再跑，开关也先关掉，所以这一遍里再撞 429
  //    只会把段留在失败态（带「重试」按钮），不会攒出第三遍。
  const pending = rateLimitedReps.splice(0);
  collectingRateLimited = false;
  if (pending.length > 0 && mine === generation) {
    await runThrough(
      planBatches(pending, { maxBatchChars: settings.maxBatchChars, maxSegmentsPerBatch: settings.maxSegmentsPerBatch }),
    );
  }

  // 一轮的收尾同样只能由当前世代做：还原已经把页面清干净了，就别再弹上一代的错误。
  if (mine !== generation) return;

  // 整轮跑完才弹，且只弹一条：每批各弹一次的话，提示会被后一批顶掉重弹
  // （`toast()` 是"删旧节点 + 建新节点"），一个多批页面等于把同一件事播 N 遍。
  // 弹账本里**优先级最高**的那条（`pickNotice`），不是最后写入的那条：AUTH 不该被
  // 后到的网络抖动顶掉——那是最需要用户去设置页处理的一条。
  const pageNotice = pageErrors.peek();
  if (pageNotice !== null) notify(pageNotice.message);
  // 一轮结束就撤掉进度条：它说的是"这一轮还剩多少"，轮结束了留着就是句过期的话。
  if (tracksProgress) clearProgress(document);
}

async function retrySegment(segmentId: string): Promise<void> {
  const owner = session;
  if (!owner || cancelled(owner)) return;
  const segment = segments.find((s) => s.id === segmentId);
  if (!segment) return;
  /**
   * 两个来源要分开满足，别一锅烩：
   * - **语言走页面快照**（`pageSnapshot.targetLang`，与整页/增量同一口径）：快照的语义是
   *   "中途改语言，本页面要还原重来才生效"。重试若现读设置，用户改过目标语言后点某个
   *   旧失败段的重试，那一段会变新语言、其余还是旧语言——一语双语墙。
   *   （`pageSnapshot === null` 只在"上一帧刚被还原、按钮点击恰好排队进来"的夹缝里可达，
   *    那时不带 targetLang、让后台按当前设置兜底，见 service-worker 的 `payload.targetLang ?? …`。）
   * - **Key 与接口配置走当前设置**：用户点重试往往正是刚去设置页填好 Key 回来，重试必须
   *   用上新凭据。这一半不需要内容脚本读任何东西——凭据归后台，`handleTranslateTexts`
   *   每条消息现读一次设置（`tests/background/service-worker.test.ts` 钉着这条分工）。
   */
  const targetLang = pageSnapshot?.targetLang;
  const pageTitle = currentPageTitle();

  failedIds.delete(segmentId);
  renderer?.mount(segment, 'pending');

  let response: TranslateTextsResponse;
  try {
    response = await sendToBackground({
      type: MSG.TRANSLATE_TEXTS,
      payload: {
        items: [{ id: segment.id, text: segment.text, tokenSignature: tokenSignature(segment.tokens) }],
        targetLang,
        ...(pageTitle === undefined ? {} : { pageTitle }),
      },
    }, owner);
  } catch (raw) {
    if (cancelled(owner, undefined, raw)) return;
    failedIds.add(segmentId);
    // 超时可能发生在用户点击重试之后：同样如实说明，而不是把页面吊在「翻译中…」。
    renderer?.fail(segment.id, describeTransportError(raw));
    return;
  }

  if (cancelled(owner, response)) return;
  if (!response.ok) {
    failedIds.add(segmentId);
    renderer?.fail(segment.id, response.message);
    notify(describeError(response));
    return;
  }

  // 同 `applyResults`：`results` 来自消息边界，形状是运行时才成立的假设。
  const [result] = Array.isArray(response.results) ? response.results.filter(isResultItem) : [];
  if (result && result.text !== null) {
    finished.add(segment.id);
    renderer?.update(segment.id, result.text);
    return;
  }
  failedIds.add(segmentId);
  // 单条重试不再弹整批提示：用户就是看着这条错误点进来的，再弹一次是噪音。
  if (result === undefined) {
    // 响应里没有这一条（形状不符/后台漏了它）：按可重试的失败态标注，别停在"翻译中…"。
    // 注意 `result === undefined` 而不是 `result.text === null`：后者是正常的条目级失败，
    // 走下面那行按原样标注。
    renderer?.fail(segment.id, MALFORMED_RESPONSE);
    return;
  }
  renderer?.fail(segment.id, result.message ?? '翻译失败', isRetryable(result.code));
}

// 增量只登记候选段，首轮与后续滚动共用队列、限流阀和取消信号。
async function translateIncremental(items: ExtractedSegment[]): Promise<void> {
  if (!session?.viewport || cancelled(session)) return;
  segments.push(...items);
  await session.viewport.add(items);
}

const incremental = createIncrementalObserver({
  scanOptions: currentScanOptions,
  isTranslated: () => renderer !== null,
  isStale: () => (globalThis as { __jinyiContentInstance?: symbol }).__jinyiContentInstance !== INSTANCE_TOKEN,
  translate: translateIncremental,
});

/**
 * 本轮采集选项：页面翻译那一刻的设置快照（未翻译时是 null，见 `pageSnapshot`）。
 * 整页采集、增量轮与**诊断模式**读的是同一份——诊断报出来的结论必须与采集端真正
 * 会做的事逐字一致，所以只留这一个出口，谁也不许另读设置。
 */
function currentScanOptions(): ExtractorOptions | null {
  if (pageSnapshot === null) return null;
  return {
    targetLang: pageSnapshot.targetLang,
    pageHasKana: pageKanaSnapshot,
    inlineTokenEnabled: pageSnapshot.inlineTokenEnabled,
    skipPageChrome: pageSnapshot.skipPageChrome,
    /**
     * 正文根（T4）：**增量轮与整页同一范围**。
     *
     * 不带它的后果是"只翻正文"只管第一轮：翻译之后长出来的评论区、导航、相关阅读
     * 会一条不落地被翻出来，开关在用户眼里就是坏的。带上之后增量轮扫的是同一个
     * 正文容器的子树——它自己新增的段落照常采（observer 喂进来的是新增节点，
     * `collectSegmentsWithin` 只在节点落在 root 之外时才被缩窄回去）。
     */
    ...(pageRoot === null ? {} : { scope: pageRoot }),
  };
}

/**
 * 诊断模式（Alt+Shift + 点击任意元素）：页面内弹一条"这段为什么没被翻译"。
 *
 * 与翻译开关无关地常驻——它**只在 Alt+Shift+点击时**工作，其余时候一个回调都不跑
 * （见 `diagnose.ts` 的 `installDiagnose`）。未翻译的页面上也照样能用：那正是要
 * 区分"压根没进采集"与"采了但没翻"的场景。
 *
 * **子帧里不装**：诊断是页面级工具（它读的是本页的采集读数），而一个 iframe 里的
 * 点击本来就该由主帧那套工具回答"为什么这块没翻"——子帧再弹一个气泡只会盖住内容。
 */
if (!IS_SUBFRAME) {
  installDiagnose({
    scanOptions: currentScanOptions,
    // T4：正文识别的读数（开关 + 选根理由）。读的是本轮那一份，不是现选一次——
    // 诊断必须复述"采集那一刻真用了哪个根"，现选会得到另一个答案。
    mainContent: () => pageMainContent,
    stats: () => incremental.stats(),
    // 占位符回退计数：页面没在翻译状态时（renderer 为 null）就是 0，不编一个数填进去。
    tokenFallback: () => renderer?.tokenFallback ?? 0,
    // 删缓存失败的累计次数（F1 回退时发的 `CACHE_DELETE` 没送达）。清理动作失败不算故障，
    // 但它要有地方看得见：全部失败 = 那些回退段的坏译文还活在缓存里。
    cacheDeleteFailed: () => cacheDeleteFailures,
  });
}

function currentPageTitle(): string | undefined {
  return sanitizePageTitle(document.title);
}

async function translateInline(text: string, options?: InlineOptions): Promise<InlineTranslation> {
  watchNavigation();
  const pageTitle = sanitizePageTitle(options?.pageTitle ?? document.title);
  const { pageTitle: _rawTitle, ...rest } = options ?? { signal: new AbortController().signal, onDelta: () => {} };
  return streamInline(
    text,
    pageTitle === undefined ? rest : { ...rest, pageTitle },
  );
}

// ------------------------------------------------------------------
// 悬停 / 划词（Plan 2）：两个模块各持一个控制器，监听器挂不挂由设置说了算。
// 整页翻译进行中它们照常可用——独立浮层，与 renderer 的宿主注入互不相干。
// ------------------------------------------------------------------

export interface FeatureSettings {
  hoverTranslate: boolean;
  selectionTranslate: boolean;
}

let hover: HoverController | null = null;
let selection: SelectionController | null = null;
/** 上一次实际应用的两项开关：APPLY_SETTINGS 允许只带一半字段，缺的按现状保持。 */
let appliedFeatures: { hoverTranslate: boolean; selectionTranslate: boolean } = {
  hoverTranslate: DEFAULT_SETTINGS.hoverTranslate,
  selectionTranslate: DEFAULT_SETTINGS.selectionTranslate,
};

function controllers(): { hover: HoverController; selection: SelectionController } {
  if (hover === null || selection === null) {
    hover = createHoverTranslator({ translate: translateInline });
    selection = createSelectionTranslator({ translate: translateInline });
  }
  return { hover, selection };
}

/**
 * 应用「悬停翻译 / 划词翻译」开关：重新挂/摘监听器。
 * 导出给测试钉行为；生产路径是弹窗的 `MSG.APPLY_SETTINGS`（开关即时生效）
 * 与启动时读的那一次设置。
 */
export function applyFeatureSettings(next: FeatureSettings): void {
  const pair = controllers();
  appliedFeatures = { hoverTranslate: next.hoverTranslate, selectionTranslate: next.selectionTranslate };
  if (next.hoverTranslate) pair.hover.enable();
  else pair.hover.disable();
  if (next.selectionTranslate) pair.selection.enable();
  else pair.selection.disable();
}

/**
 * 惰性化（T2）：**武装**，而不是启动。
 *
 * 旧行为是模块顶层 `initFeatureSettings()` —— 无条件读一次设置（那一次会把**整份设置**、
 * 含每个档案的 `apiKey` 反序列化出来），再 `hover.enable()` + `selection.enable()` 挂
 * **6 个** capture 监听。配合全站 `content_scripts`，**每个站点每个标签页都要付这一次**，
 * 哪怕用户从来不用悬停翻译、也从来不划词。
 *
 * 现在：模块加载只**挂两条**自摘的"第一次手势"监听，真正的读设置 + 建控制器推迟到
 * 用户做了第一个真实手势之后。没手势 = 没读设置、没监听、没控制器。
 *
 * **为什么是两条而不是一条**：只听 `keydown` 的话，用户打开页面直接划词（全程没按 Shift、
 * 也没点图标）时控制器还没建，"划词翻译"会静默失灵——那是把性能优化变成了功能回归。
 *
 * **为什么另一条是 `pointerdown` 而不是 `mouseup`**：划词的收尾动作确实是 mouseup，但
 * 在 mouseup 上武装会**吞掉第一次划词**——监听是在这一次 mouseup 派发完之后才挂上的，
 * 用户已经松手了，得再划一次才有气泡（实测：`mouseup` 版武装下 9 条接线用例全红，
 * 形状正是"第一次划词什么都没发生"）。武装点必须**早于**收尾动作：按下即激活，
 * 等松手时（几百毫秒之后）监听早已就位。`pointerdown` 顺带覆盖触屏与手写笔。
 *
 * 两条都是 `{ capture: true }` + 首次触发后**自摘**（连判定函数一起摘掉）。
 */
let activationArmed = false;

function onFirstGesture(event: Event): void {
  // 悬停翻译的前提是按住 Shift，所以只有 Shift 的 keydown 算"我要用悬停"；
  // 其余按键（用户在搜索框里打字）不该为此读一次设置。
  if (event.type === 'keydown' && (event as KeyboardEvent).key !== 'Shift') return;
  activateFeatures();
}

/** 武装用的两条监听：Shift（悬停的前提）与按下（划词的起点，早于松手）。 */
const ARMED_EVENTS = ['keydown', 'pointerdown'] as const;

/**
 * 读设置 + 建控制器，并摘掉武装监听（**幂等**：重复调用只有第一次生效）。
 *
 * 三个入口都走它：手势监听、弹窗/菜单消息（`ensureActivated`）、整页翻译。
 * 读设置失败按默认值挂——翻译路径会另行报告设置损坏，这里不静默什么都不做。
 */
export function activateFeatures(): void {
  if (activationArmed) return;
  activationArmed = true;
  for (const type of ARMED_EVENTS) window.removeEventListener(type, onFirstGesture, true);
  void loadUiSettings().then(
    (settings) => applyFeatureSettings(settings),
    () => applyFeatureSettings(DEFAULT_SETTINGS),
  );
}

/** 模块加载时只做这一件事：武装。真正的工作等手势。 */
export function armActivation(): void {
  for (const type of ARMED_EVENTS) window.addEventListener(type, onFirstGesture, true);
}

// 子帧里**不武装**：悬停/划词是页面级手势，同一页每个 iframe 各挂两条捕获监听既浪费，
// 也会让一次 Shift 在每个帧里各读一遍设置。子帧只负责"被要求时翻译自己那份文档"。
if (!IS_SUBFRAME) armActivation();

// 自动翻译：按设置排一次（判据见 `auto-translate.ts`）。与武装同理，只由主帧排程——
// 子帧等主帧到点后扇出的明确动作。
if (!IS_SUBFRAME) void scheduleAutoTranslate();

function restorePage(): void {
  generation += 1;
  running = false;
  cancelSession();
  // 还原是一个明确的"别翻"信号：排程中的自动翻译必须一起作废，否则几秒后页面又自己
  // 翻回来，用户会以为这个按钮坏了。
  cancelAutoTranslate();
  // 增量观察者先停：restore 是一场 childList 洪水（摘宿主、搬回原文），
  // 断开必须在写之前；在飞的增量批次由 renderer 身份守卫丢弃（见 translateIncremental）。
  incremental.disable();
  renderer?.restore();
  renderer = null;
  segments = [];
  pageSnapshot = null;
  pageKanaSnapshot = false;
  // 正文根与它的读数跟着本轮一起收回（下轮重新选）。
  // `pageScopeOverride` **故意不清**：用户刚切成「整页」，还原一次就被拨回去等于白切。
  pageRoot = null;
  pageMainContent = { enabled: DEFAULT_SETTINGS.mainContentOnly, reason: '本轮未开始（页面还没翻译过）' };
  finished.clear();
  failedIds.clear();
  // 缓存键是本轮的账本（段 id 每轮重新生成），还原之后留着就是一堆指向旧段的死键。
  cacheKeys.clear();
  // 还原是"都给我撤掉"，进度条也算其中之一：留着它会显示一个已经不存在的轮次。
  clearProgress(document);
  document.querySelector('#jy-toast[data-jy-root]')?.remove();
  // 还原是一个明确的"都给我撤掉"信号：浮层气泡关掉、悬停描边撤掉、
  // 在飞的悬停/划词结果作废（监听器保持原样——用户接下来还要用）。
  hideTooltip();
  hover?.reset();
  selection?.reset();
}

/** 已排程的自动翻译。同一时刻最多一个：提示只在页面打开时读一次。 */
let autoTranslateTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * 取消已排程的自动翻译。
 *
 * 两个调用点：用户手动翻译（他已经在做了，定时器再补一次是多余的）与还原
 * （还原是一个明确的"别翻"信号——几秒后又自己翻回来，用户会以为开关坏了）。
 */
function cancelAutoTranslate(): void {
  if (autoTranslateTimer === null) return;
  clearTimeout(autoTranslateTimer);
  autoTranslateTimer = null;
}

/**
 * 页面打开时按设置排一次自动翻译。**只由主帧排程**：子帧等主帧到点后扇出的
 * `TRANSLATE_PAGE`（见 `requestFrameFanout`），各自排程会变成"每个 iframe 各读一次设置、
 * 各按自己的 hostname 判规则"。
 *
 * 判据全在 `auto-translate.ts`（纯函数、有单测）；这里只做三件事：读设置、起定时器、
 * 到点走与 `TOGGLE_PAGE` 完全同一条路。
 */
async function scheduleAutoTranslate(): Promise<void> {
  const mine = generation;
  const href = location.href;
  if (IS_SUBFRAME) return;
  /**
   * 只读那个**小键**（`AUTO_TRANSLATE_HINT_KEY`），不读整份设置。
   *
   * T2 的惰性化承诺是"没用就等于没发生"：模块加载不反序列化整份设置（含每个档案的
   * apiKey）。自动翻译是唯一必须在加载时就知道答案的功能，所以设置页保存时顺手压了一份
   * 只含判定字段的提示——这里读它，一个几百字节的对象，没有任何凭据。
   */
  let hint: AutoTranslateHint | null;
  try {
    const stored = await chrome.storage.local.get(AUTO_TRANSLATE_HINT_KEY);
    hint = parseAutoTranslateHint(stored[AUTO_TRANSLATE_HINT_KEY]);
  } catch {
    // 存储读不出来：与"没开"同一条路（手动翻译那条会另行报错）。
    return;
  }
  if (hint === null || mine !== generation || href !== location.href) return;
  const decision = decideAutoTranslate({
    hostname: location.hostname,
    rules: hint.rules,
    delaySeconds: hint.delay,
    engineReady: hint.engineReady,
  });
  if (!decision.run) return;
  watchNavigation();
  autoTranslateTimer = setTimeout(() => {
    autoTranslateTimer = null;
    // 到点时页面可能已经翻过了（用户手比定时器快），或正在翻：什么都不做。
    if (renderer !== null || running || href !== location.href || generation !== mine) return;
    requestFrameFanout('translate');
    void translatePage().catch((raw: unknown) => {
      notify(`翻译失败：${raw instanceof Error ? raw.message : String(raw)}`);
    });
  }, decision.delayMs);
}

/**
 * 主帧切换之后，请后台把**同一个动作**扇出给同一页的其余帧。
 *
 * 为什么不是每个帧各自 toggle：帧的加载时间不同（页内链接、后加载的广告位），一次按键会
 * 变成"主帧还原、子帧翻译"。方向只由主帧按自己的状态定一次，其余帧收到的是明确动作。
 *
 * 子帧不发起（它压根不处理 `TOGGLE_PAGE`，见消息层的帧守卫）；发送失败静默——扇不出去
 * 只意味着子帧这一轮没跟上，主帧的译文不受影响。
 */
function requestFrameFanout(action: 'translate' | 'restore'): void {
  if (IS_SUBFRAME) return;
  void chrome.runtime
    .sendMessage({ type: MSG.FANOUT_ACTION, payload: { action } })
    .catch(() => undefined);
}

function resetNavigation(): void {
  if ((globalThis as { __jinyiContentInstance?: symbol }).__jinyiContentInstance !== INSTANCE_TOKEN) return;
  pageScopeOverride = null;
  restorePage();
}

function checkLocation(): void {
  if (session && session.href !== location.href) resetNavigation();
}

function translationConfig(value: unknown): string {
  const settings = value as Partial<UiSettings> | undefined;
  const active = Array.isArray(settings?.profiles)
    ? settings.profiles.find((profile) => profile?.id === settings.engineId)
    : undefined;
  const rules = Array.isArray(settings?.siteRules) ? settings.siteRules : DEFAULT_SETTINGS.siteRules;
  return JSON.stringify([
    settings?.sourceLang ?? DEFAULT_SETTINGS.sourceLang,
    settings?.targetLang ?? DEFAULT_SETTINGS.targetLang,
    settings?.promptPreset ?? DEFAULT_SETTINGS.promptPreset,
    resolveEffectiveMainContentOnly(
      rules,
      location.hostname,
      settings?.mainContentOnly ?? DEFAULT_SETTINGS.mainContentOnly,
      pageScopeOverride,
    ),
    settings?.skipPageChrome ?? DEFAULT_SETTINGS.skipPageChrome,
    settings?.engineId ?? DEFAULT_SETTINGS.engineId,
    active?.kind, active?.baseUrl, active?.activeModel,
  ]);
}

let watchingNavigation = false;
function watchNavigation(): void {
  if (watchingNavigation) return;
  watchingNavigation = true;
  for (const event of ['pagehide', 'popstate', 'hashchange']) window.addEventListener(event, resetNavigation);
  for (const event of ['turbo:before-visit', 'turbo:before-cache', 'pjax:beforeSend', 'pjax:start']) {
    document.addEventListener(event, resetNavigation, true);
  }
  (window as Window & { navigation?: EventTarget }).navigation?.addEventListener('currententrychange', checkLocation);
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    const change = changes[SETTINGS_KEY];
    if (change && translationConfig(change.oldValue) !== translationConfig(change.newValue)) {
      if (session) restorePage();
      else {
        hover?.reset();
        selection?.reset();
        hideTooltip();
      }
    }
  });
}

/**
 * 响应弹窗/快捷键/右键菜单的入口。
 *
 * `TRANSLATE_SELECTION`（右键菜单的"翻译选中文本"）走划词那套选区读取与气泡，但**跳过
 * 小气泡那一段**：内容脚本自己读选区取文本与定位，读不到就用菜单带来的 `payload.text`
 * 兜底、视口中央定位，然后当场发请求。菜单是用户逐次明确点击的动作，所以它既**不受
 * `selectionTranslate` 开关管辖**（那个开关只管自动的 mouseup 小气泡），也不该再被问第二次。
 *
 * 带响应的分支都要兜住异常：`translatePage` 失败（设置版本高于本代码、存储坏了）时如果
 * 不响应，弹窗就会一直等到消息端口超时——用户看到的是一个没反应的按钮而不是原因。
 */
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  checkLocation();
  const type = (message as { type?: string } | null)?.type;

  if (isCacheHitsMessage(message)) {
    const owner = session;
    if (owner && message.payload.sessionId === owner.id) {
      for (const hit of message.payload.results) {
        owner.hits.get(hit.id)?.(hit);
        owner.hits.delete(hit.id);
      }
    }
    return false;
  }
  if (isAttemptMessage(message)) {
    if (session && message.payload.sessionId === session.id) renderer?.markRetrying(message.payload.ids, message.payload.attempt);
    return false;
  }

  /**
   * 页面级消息只归主帧（见 `IS_SUBFRAME`）：状态回执、当页作用域、悬停/划词开关都是
   * "这一页"的属性，子帧回答了只会让弹窗拿到一个随机帧的读数（典型是一个 `total: 0` 的广告位）。
   *
   * **`TOGGLE_PAGE` 也在这一列**：它同时是"决定方向"的那条消息。子帧各自 toggle 会与主帧
   * 分道（帧的加载时间不同），所以方向只由主帧定一次，其余帧等 `FANOUT_ACTION` 扇出的
   * **明确动作**（`TRANSLATE_PAGE` / `RESTORE_PAGE`）。
   *
   * **不回应**（`return false`）而不是回一个空对象：发送方按"没有接收方"处理，与它今天对
   * 旧版内容脚本的处理走同一条路径（弹窗会退回自己的设置读数），不会把一个假状态渲染出去。
   * `TRANSLATE_SELECTION` **不在此列**：右键菜单按 `info.frameId` 定点投递，选区在哪个帧
   * 就该由哪个帧翻——包括子帧。
   */
  if (
    IS_SUBFRAME &&
    (type === MSG.GET_PAGE_STATE ||
      type === MSG.SET_PAGE_SCOPE ||
      type === MSG.APPLY_SETTINGS ||
      type === MSG.TOGGLE_PAGE)
  ) {
    return false;
  }

  // 惰性化（T2）：**点图标**也是一次真实手势（弹窗一打开就会问 `GET_PAGE_STATE`）。
  // 划词/悬停的控制器在这里建起来，用户从弹窗点"翻译此页"时它们已经在了。
  if (
    type === MSG.GET_PAGE_STATE ||
    type === MSG.APPLY_SETTINGS ||
    type === MSG.TRANSLATE_SELECTION
  ) {
    activateFeatures();
  }

  const runTranslate = (): void => {
    translatePage()
      .catch((raw: unknown) => {
        const detail = raw instanceof Error ? raw.message : String(raw);
        notify(`翻译失败：${detail}`);
      })
      .then(() => sendResponse(currentState()));
  };

  if (type === MSG.TRANSLATE_PAGE) {
    runTranslate();
    return true;
  }
  if (type === MSG.RESTORE_PAGE) {
    restorePage();
    sendResponse(currentState());
    return false;
  }
  if (type === MSG.TOGGLE_PAGE) {
    // 方向在这里定一次（状态只有本帧知道），然后请后台把同一个动作扇给其余帧。
    // 扇出**先于**翻译发起：子帧不必等主帧那几百段跑完才开始。
    const action = renderer === null && !running ? 'translate' : 'restore';
    requestFrameFanout(action);
    if (action === 'restore') {
      restorePage();
      sendResponse(currentState());
      return false;
    }
    runTranslate();
    return true;
  }
  if (type === MSG.GET_PAGE_STATE) {
    sendResponse(currentState());
    return false;
  }
  if (type === MSG.TRANSLATE_SELECTION) {
    // 菜单文本由后台带过来；定位靠内容脚本自己读的选区，读不到会退回视口中央。
    const payload = (message as { payload?: { text?: unknown } } | null)?.payload;
    controllers().selection.translateFromMenu(payload?.text);
    sendResponse({ ok: true });
    return false;
  }
  /**
   * 弹窗的「仅正文 / 整页」当页切换（T4）。
   *
   * 切换范围会取消还在进行的会话。已经翻好的页面此刻不会重采（采集在那一轮就做完了，
   * 改范围也变不出新的段落），所以回执带回 `translated` —— 弹窗据此说
   * "重新翻译此页生效"，而不是把一次静默无变化说成"已切换"。
   *
   * **不写存储、不写站点规则**（见 pageScopeOverride 的注释）：这是一次性的当页决定。
   * 想长期生效要去设置页改 `mainContentOnly` 或加一条站点规则（`content-only` / `full-page`）。
   */
  if (type === MSG.SET_PAGE_SCOPE) {
    const payload = (message as SetPageScopeMessage | null)?.payload;
    const next =
      typeof payload?.mainContentOnly === 'boolean'
        ? payload.mainContentOnly
        : (pageScopeOverride ?? pageMainContent.enabled);
    const unfinished = running || !!session?.rounds || finished.size + failedIds.size < segments.length;
    if (unfinished && typeof payload?.mainContentOnly === 'boolean' &&
        (pageSnapshot === null || next !== pageMainContent.enabled)) restorePage();
    watchNavigation();
    pageScopeOverride = next;
    // 页面没在翻译状态时没有"本轮"可改，但读数要跟上：诊断那一刻问的是"下一轮会是哪一档"。
    if (pageSnapshot === null) {
      pageMainContent = { enabled: next, reason: '本轮未开始（页面还没翻译过）' };
    }
    const reply: SetPageScopeResponse = { ok: true, mainContentOnly: next, translated: renderer !== null };
    sendResponse(reply);
    return false;
  }
  if (type === MSG.APPLY_SETTINGS) {
    const raw = (message as { payload?: Partial<FeatureSettings> } | null)?.payload ?? {};
    applyFeatureSettings({
      hoverTranslate: typeof raw.hoverTranslate === 'boolean' ? raw.hoverTranslate : appliedFeatures.hoverTranslate,
      selectionTranslate:
        typeof raw.selectionTranslate === 'boolean' ? raw.selectionTranslate : appliedFeatures.selectionTranslate,
    });
    sendResponse({ ok: true });
    return false;
  }
  return false;
});
