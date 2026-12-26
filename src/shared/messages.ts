// src/shared/messages.ts
import type { EngineErrorCode } from '../engines/types';
import type { DisplayMode } from './settings';

// 一个 Port 只承载一次划词或悬停，连接本身标识请求。done 同时用于缓存命中。
export const STREAM_PORT = 'translate-stream';
export interface StreamStart {
  type: 'start';
  text: string;
  /**
   * 可选的选区上下文（选区所在原句）。后台会 `normalizeText` 并限长到 300 字符；
   * 规范化后为空时按「没有上下文」处理（旧缓存键保持不变）。
   */
  context?: string;
  /** 当前页面标题（可选）；后台会清洗并限长后只用于提示词语境消歧。 */
  pageTitle?: string;
}
export type StreamEvent =
  | { type: 'chunk'; delta: string }
  | { type: 'done'; text: string }
  | { type: 'error'; code: EngineErrorCode; message: string };

export function isStreamStart(value: unknown): value is StreamStart {
  const start = value as Partial<StreamStart> | null;
  return (
    start?.type === 'start' &&
    typeof start.text === 'string' &&
    start.text.trim().length > 0 &&
    (start.context === undefined || typeof start.context === 'string') &&
    (start.pageTitle === undefined || typeof start.pageTitle === 'string')
  );
}

export const MSG = {
  CANCEL_TRANSLATION: 'jinyi:cancel-translation',
  /** 内容脚本 → SW：请求翻译一批文本 */
  TRANSLATE_TEXTS: 'jinyi:translate-texts',
  /** 弹窗/快捷键 → 内容脚本：翻译或还原（由内容脚本按当前状态决定） */
  TOGGLE_PAGE: 'jinyi:toggle-page',
  /** 弹窗 → 内容脚本：明确要求翻译 */
  TRANSLATE_PAGE: 'jinyi:translate-page',
  /** 弹窗 → 内容脚本：明确要求还原 */
  RESTORE_PAGE: 'jinyi:restore-page',
  /** 弹窗 → 内容脚本：查询当前页面翻译状态 */
  GET_PAGE_STATE: 'jinyi:get-page-state',
  /**
   * 内容脚本（**主帧**）→ service worker：把刚刚做的那个动作扇出给同一页的其余帧。
   *
   * 为什么需要它：`TOGGLE_PAGE` 只发给主帧（由它决定"翻还是还原"），可子帧也得跟着动。
   * 让每个帧各自 toggle 不行——帧的加载时间不同（页内链接、后加载的广告位），一次按键
   * 会变成"主帧还原、子帧翻译"。所以方向由主帧定一次，其余帧只接收**明确的**动作。
   *
   * 为什么由内容脚本发起而不是后台自己判断：状态（`renderer` 在不在）只有内容脚本知道，
   * 后台要判断就得先问一轮，多一次往返且多一处可能过期的读数。
   */
  FANOUT_ACTION: 'jinyi:fanout-action',
  /** 右键菜单 → 内容脚本：翻译选中文本 */
  TRANSLATE_SELECTION: 'jinyi:translate-selection',
  /**
   * 弹窗 → 内容脚本：「悬停翻译 / 划词翻译」开关改了。
   *
   * 这两个开关控制的是**监听器挂没挂**，只写进设置不会让当前页面已经挂上/缺席的监听
   * 自己出现或消失——弹窗必须把改动推给内容脚本，让它当场重新挂/摘，
   * 否则用户拨了开关、页面却纹丝不动（规格 §7.1 要求"改动即时生效"）。
   */
  APPLY_SETTINGS: 'jinyi:apply-settings',
  /**
   * 设置页 → service worker：拉取某个档案可用模型清单（`{接口地址}/models`）。
   *
   * 设置页**只传 `profileId`**（§5.1）：它持有全量设置（含 Key），把 Key 塞进消息等于把密钥
   * 又搬过一条通道，与现有「Key 不进内容脚本、不渲染进设置页 DOM」的隔离口径相矛盾。
   * 后台按这个 id 自己从存储读 `baseUrl` 与 `apiKey`。
   */
  FETCH_MODELS: 'jinyi:fetch-models',
  /**
   * 设置页 → service worker：用正在编辑的表单值测一次翻译连接。
   *
   * 为什么搬到后台：设置页不再直接调用 `engine.translate()` 发网络请求；消息只携带测试所需
   * 的字段（Key 仅在表单输入框非空时带上，留空由后台从存储里该档案取）。
   */
  TEST_CONNECTION: 'jinyi:test-connection',
  /**
   * 内容脚本 → service worker：**删掉一条缓存**（T1 的 F1 回退用）。
   *
   * 为什么需要它：F1 判定回退（占位符对不上 ⇒ 整段零改动）时，后台那一次引擎调用在它自己
   * 看来是**成功的**（HTTP 200 + 一段文本），于是 `settle()` 已经把这条坏译文写进了缓存。
   * 没有这条消息，下一次翻同一页会命中那个 key ⇒ 又拿到同一段坏译文 ⇒ 又回退 ⇒ **这一段
   * 永久不翻**，而且每一轮都白跑一次请求。
   *
   * 后台在这一条里**不做任何判断**：不解析占位符、不改"成功"的定义、不知道什么是回退，
   * 只按给定的 key 删一次（幂等）。判定归内容脚本，缓存归后台，两边不互换角色。
   */
  CACHE_DELETE: 'jinyi:cache-delete',
  /** 混合批次先推送命中项，最终响应仍包含全部条目。 */
  CACHE_HITS: 'jinyi:cache-hits',
  /**
   * service worker → 内容脚本：这一批正在做**第 n 次**尝试（退避重试）。
   *
   * 为什么需要一条独立的消息：重试发生在后台（`background/scheduler.ts` 的
   * `callEngineWithRetry`），内容脚本只看得到"这一批还没回来"。于是「接口在退避」与
   * 「接口就是慢」在页面上长得一模一样——都是一片「翻译中…」。真机读数
   * （`docs/qa/2026-09-23-p0-throttle-readings.md`）还叠了一层：标签页被节流到每分钟醒一次时，连"有没有在推进"
   * 都看不出来。这条消息让页面能写出「重试中(第 n 次)」，把两件事分开。
   *
   * 带着 `ids` 是因为只有被点名的那几段真的在重试：同一页上还有排队中的段。
   */
  ATTEMPT: 'jinyi:attempt',
  /**
   * 弹窗 → 内容脚本：**当页**临时切换「仅正文 / 整页」（T4）。
   *
   * 为什么不走设置写入：这是一次**当页**的动作（"这页我要全翻"），不是一条要长期生效的
   * 站点规则。写进 `siteRules` 会留下一个用户明天就忘掉的持久规则，而弹窗里没有任何地方
   * 能看见"这页被永久设过"。所以只发消息、只存在内容脚本的内存里，刷新即失效。
   *
   * 与 `APPLY_SETTINGS` 分开的理由：那条改的是"悬停/划词挂不挂监听"，改完当场生效；
   * 这条改的是"下一次整页翻译从哪个根开始采"，**已经翻好的页面不会重采**——回执里必须
   * 带上 `translated`，让弹窗能如实说"重新翻译此页生效"。
   */
  SET_PAGE_SCOPE: 'jinyi:set-page-scope',
} as const;

export type MessageType = (typeof MSG)[keyof typeof MSG];

export interface TranslateItem {
  id: string;
  text: string;
  /**
   * 行内 token 指纹（T1）：段文本里的 `{{n}}` 分别对应哪个词。
   * 它进缓存键（见 `core/hash.ts`）——同文本不同 token 必须落进不同的缓存条目。
   * 悬停/划词这类单段请求没有 token，省略即可。
   */
  tokenSignature?: string;
}

export interface TranslateItemResult {
  id: string;
  text: string | null;
  /**
   * 这一条的**缓存键**（`buildCacheKey` 的结果），由后台顺手带回。
   *
   * 内容脚本自己算不出它：键里有 `engineId` / `configHash`（哪个地址上的哪个模型）、
   * 术语表与提示词指纹，而这些都在 `UiSettings` 投影之外（密钥与档案**刻意**不进内容脚本）。
   * 让内容脚本另推一份推导，等于再养一份会漂的实现——由后台把它当初算键的那一个值带回来，
   * 内容脚本只当不透明字符串，转发给 `CACHE_DELETE` 即可。
   *
   * 缓存命中时也照样给：命中说明这个 key 上现在就有一条（可能是坏的）译文，
   * 回退时同样要靠它删掉。
   */
  cacheKey?: string;
  code?: EngineErrorCode;
  message?: string;
}

export interface CancelTranslationMessage {
  type: typeof MSG.CANCEL_TRANSLATION;
  payload: { sessionId: string };
}

function validSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function isCancelTranslationMessage(value: unknown): value is CancelTranslationMessage {
  const message = value as Partial<CancelTranslationMessage> | null;
  return message?.type === MSG.CANCEL_TRANSLATION && validSessionId(message.payload?.sessionId);
}

export interface TranslateTextsMessage {
  type: typeof MSG.TRANSLATE_TEXTS;
  payload: {
    sessionId?: string;
    items: TranslateItem[];
    targetLang?: string;
    /** 当前页面标题（可选）；后台清洗后只用于整页翻译的提示词语境消歧。 */
    pageTitle?: string;
  };
}

export type TranslateTextsResponse =
  | { ok: true; results: TranslateItemResult[] }
  | { ok: false; code: EngineErrorCode; message: string };

export interface CacheHitsMessage {
  type: typeof MSG.CACHE_HITS;
  payload: { sessionId: string; results: TranslateItemResult[] };
}

export function isCacheHitsMessage(value: unknown): value is CacheHitsMessage {
  const message = value as Partial<CacheHitsMessage> | null;
  if (message?.type !== MSG.CACHE_HITS || !validSessionId(message.payload?.sessionId)) return false;
  const { results } = message.payload;
  return Array.isArray(results) && results.length > 0 && results.every((item) =>
    typeof item?.id === 'string' && item.id.length > 0 &&
    typeof item.text === 'string' && item.code === undefined &&
    (item.cacheKey === undefined || typeof item.cacheKey === 'string'),
  );
}

export interface AttemptMessage {
  type: typeof MSG.ATTEMPT;
  payload: {
    sessionId?: string;
    /** 正在重试的那几段。 */
    ids: string[];
    /** 第几次尝试，从 1 起算（收到 1 时页面什么都不必改，所以实际推的都是 ≥2）。 */
    attempt: number;
  };
}

export interface PageState {
  translated: boolean;
  /** 这一轮翻译用的是哪种显示方式（弹窗按它告诉用户当前页面处于什么状态）。 */
  mode: DisplayMode;
  total: number;
  done: number;
  failed: number;
  /**
   * 当页的**临时**作用域覆盖（T4 弹窗的「仅正文 / 整页」切换）。
   *
   * `undefined` = 这一页**没被临时切换过**，按设置里的 `mainContentOnly` 走；
   * 有值时它是"这一页下一次采集会用哪一档"，优先于设置。
   *
   * 做成可选而不是必填：旧内容脚本（T4 之前的版本）与"页面还没读过设置"这两种情况都
   * 答不出它，弹窗那时退回自己的设置读数——**缺这一项是"没有覆盖"，不是"整页"**。
   */
  scopeOverride?: boolean;
}

export interface FetchModelsMessage {
  type: typeof MSG.FETCH_MODELS;
  payload: { profileId: string };
}

/**
 * `ok: true` 但 `models: []` = 「这个地址没有给出可用的模型清单」——**不是失败**
 * （§5.2：引导手填，而不是报错完事）。失败一律走 `ok: false` + 一句能读懂的话。
 */
export type FetchModelsResponse = { ok: true; models: string[] } | { ok: false; message: string };

/** 与 `isTranslateTextsMessage` 同一条纪律：只校验**形状**，空 profileId 是形状问题（它无法指代任何档案）。 */
export function isFetchModelsMessage(value: unknown): value is FetchModelsMessage {
  if (!value || typeof value !== 'object') return false;
  const message = value as Partial<FetchModelsMessage>;
  if (message.type !== MSG.FETCH_MODELS) return false;
  if (!message.payload || typeof message.payload !== 'object') return false;
  const payload = message.payload as { profileId?: unknown };
  return typeof payload.profileId === 'string' && payload.profileId.length > 0;
}

/** 设置页 → service worker：用表单当前值测一次连接（见 {@link MSG.TEST_CONNECTION}）。 */
export interface TestConnectionMessage {
  type: typeof MSG.TEST_CONNECTION;
  payload: {
    /** 已有档案 id；新建草稿未保存时省略（SW 不写健康记录）。 */
    profileId?: string;
    /** 适配器类型，缺省走存储里该档案的 kind 或 'openai-compat'。 */
    kind?: string;
    baseUrl: string;
    model: string;
    /** 表单里正在编辑的 API Key；留空或省略时若传了 profileId，SW 从存储读取该档案已存的 apiKey。 */
    apiKey?: string;
    /** 目标语言，缺省取存储里当前的 settings.targetLang。 */
    targetLang?: string;
  };
}

export type TestConnectionResponse =
  | { ok: true; translation: string; latencyMs: number; healthSaveError?: string }
  | { ok: false; code: EngineErrorCode; message: string; latencyMs: number; healthSaveError?: string };

/**
 * 跨进程边界的消息必须在运行时校验，不能只信 TypeScript 类型。
 * 只校验**形状**：`baseUrl` / `model` 必须是字符串（空值由后台按配置错误返回），
 * 各可选字段若非 `undefined` 则必须是字符串。
 */
export function isTestConnectionMessage(value: unknown): value is TestConnectionMessage {
  if (!value || typeof value !== 'object') return false;
  const message = value as Partial<TestConnectionMessage>;
  if (message.type !== MSG.TEST_CONNECTION) return false;
  if (!message.payload || typeof message.payload !== 'object' || Array.isArray(message.payload)) return false;
  const payload = message.payload as Record<string, unknown>;
  if (typeof payload.baseUrl !== 'string' || typeof payload.model !== 'string') return false;
  for (const field of ['profileId', 'kind', 'apiKey', 'targetLang'] as const) {
    if (payload[field] !== undefined && typeof payload[field] !== 'string') return false;
  }
  return true;
}

/**
 * 跨进程边界的消息必须在运行时校验，不能只信 TypeScript 类型。
 *
 * 只校验**形状**：空批次是发送方自己的约定（下游对 `items: []` 返回空结果即可），
 * 不是安全属性。把空批次判为非法，只会让一个良性请求收不到任何响应、变成悬空的 RPC。
 */
export function isTranslateTextsMessage(value: unknown): value is TranslateTextsMessage {
  if (!value || typeof value !== 'object') return false;
  const message = value as Partial<TranslateTextsMessage>;
  if (message.type !== MSG.TRANSLATE_TEXTS) return false;
  if (!message.payload || typeof message.payload !== 'object') return false;
  if (message.payload.sessionId !== undefined && !validSessionId(message.payload.sessionId)) return false;
  const payload = message.payload as { items?: unknown; targetLang?: unknown; pageTitle?: unknown };
  if (!Array.isArray(payload.items)) return false;
  if (payload.targetLang !== undefined && typeof payload.targetLang !== 'string') return false;
  if (payload.pageTitle !== undefined && typeof payload.pageTitle !== 'string') return false;
  return payload.items.every(
    (item) =>
      !!item &&
      typeof item === 'object' &&
      typeof (item as TranslateItem).id === 'string' &&
      typeof (item as TranslateItem).text === 'string',
  );
}

export interface CacheDeleteMessage {
  type: typeof MSG.CACHE_DELETE;
  payload: { key: string };
}

/** 幂等，所以只有一种成功形状：删掉了、或本来就没有，对调用方是同一件事。 */
export type CacheDeleteResponse = { ok: true };

/** 运行时校验：key 是**形状**要求（空串指不到任何条目，等于一个打不着的删除）。 */
export function isCacheDeleteMessage(value: unknown): value is CacheDeleteMessage {
  if (!value || typeof value !== 'object') return false;
  const message = value as Partial<CacheDeleteMessage>;
  if (message.type !== MSG.CACHE_DELETE) return false;
  if (!message.payload || typeof message.payload !== 'object') return false;
  const payload = message.payload as { key?: unknown };
  return typeof payload.key === 'string' && payload.key.length > 0;
}

/** `ATTEMPT` 的运行时校验：内容脚本据此决定要不要动页面。 */
export function isAttemptMessage(value: unknown): value is AttemptMessage {
  if (!value || typeof value !== 'object') return false;
  const message = value as Partial<AttemptMessage>;
  if (message.type !== MSG.ATTEMPT) return false;
  if (!message.payload || typeof message.payload !== 'object') return false;
  if (message.payload.sessionId !== undefined && !validSessionId(message.payload.sessionId)) return false;
  const payload = message.payload as { ids?: unknown; attempt?: unknown };
  return (
    Array.isArray(payload.ids) &&
    payload.ids.every((id) => typeof id === 'string') &&
    typeof payload.attempt === 'number' &&
    Number.isInteger(payload.attempt) &&
    payload.attempt >= 1
  );
}

/** 当页作用域切换的请求（见 {@link MSG.SET_PAGE_SCOPE}）。 */
export interface SetPageScopeMessage {
  type: typeof MSG.SET_PAGE_SCOPE;
  payload: { mainContentOnly: boolean };
}

/** 回执：`translated` 为 true 时弹窗要说"重新翻译此页生效"（已经翻好的页面不会重采）。 */
export interface SetPageScopeResponse {
  ok: true;
  mainContentOnly: boolean;
  translated: boolean;
}
