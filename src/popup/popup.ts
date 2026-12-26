// src/popup/popup.ts
import { LANGUAGES } from '../core/lang';
import { matchSiteRule, resolveEffectiveMainContentOnly } from '../core/site-rules';
import { hasHostPermission, originPattern } from '../shared/host-permission';
import { MSG, type PageState, type SetPageScopeResponse } from '../shared/messages';
import {
  DISPLAY_MODES,
  NO_ENGINE_PROBLEM,
  PROMPT_PRESETS,
  loadSettings,
  resolveEngine,
  saveSettings,
  type DisplayMode,
  type Settings,
} from '../shared/settings';

/**
 * 按钮的三种态：不知道页面状态（`pageState === null`，初始与失败后）、
 * 知道状态但在飞（`inFlight`）、已知状态且空闲。分成两个变量而不是共用一个
 * `disabled`，因为它们的**收尾方式完全不同**：页面不可用要一直置灰到重开弹窗，
 * 在飞只是这一小段时间防连点，拿到响应就该放开。`inFlight` 开局为 true——
 * 设置还没读出来之前，按钮不该是可点的。
 */
const toggleButton = document.getElementById('toggle') as HTMLButtonElement;
const statusText = document.getElementById('status') as HTMLParagraphElement;
const siteRuleHint = document.getElementById('site-rule-hint') as HTMLParagraphElement;
const siteRuleUnblock = document.getElementById('site-rule-unblock') as HTMLButtonElement;
const displayModeSelect = document.getElementById('display-mode') as HTMLSelectElement;
/**
 * 「本页范围」下拉（T4）：**只对当前这一页**的一次性切换（仅正文 / 整页）。
 *
 * 它与上面那些控件不是一回事：显示模式、目标语言改的是**设置**（落盘、对所有页面生效），
 * 这个下拉改的是"这一页下一次采集从哪里开始"——不落盘、不写站点规则、刷新即回到设置那一档。
 * 所以它的显示值 = 当页覆盖（有则用）否则设置那一档，见 {@link renderPageScope}。
 */
const pageScopeSelect = document.getElementById('page-scope') as HTMLSelectElement;
const hoverCheckbox = document.getElementById('hover-translate') as HTMLInputElement;
const selectionCheckbox = document.getElementById('selection-translate') as HTMLInputElement;
const targetLangSelect = document.getElementById('target-lang') as HTMLSelectElement;
const promptPresetSelect = document.getElementById('prompt-preset') as HTMLSelectElement;
const engineSelect = document.getElementById('engine') as HTMLSelectElement;

/**
 * 「翻译引擎」那一整行的容器（0 个档案时整行隐藏）。
 *
 * ⚠ **这一行没有自己的 id**，按结构取：`#engine` 的唯一 `.field` 祖先。
 * 为什么不为它加一个 `id="engine-field"`：`popup.html` 是**另一个在途会话**正在改的文件
 * （品牌改名，未提交），本单元刻意不在那里加东西；而且加一个 id 会连带改
 * `tests/popup/popup.test.ts` 里"`popup.html` 里 id 的数量"那条守卫（今天恰好 13），
 * 那条守卫管的是 HTML 的表面，与本单元无关。复用既有的 `.field[hidden] { display: none }`，
 * 与 `#model-field` 同一套机制，**不新增 CSS**。
 */
const engineField = engineSelect.closest('.field') as HTMLLabelElement;

const modelField = document.getElementById('model-field') as HTMLLabelElement;
const modelSelect = document.getElementById('model') as HTMLSelectElement;
const engineHint = document.getElementById('engine-hint') as HTMLParagraphElement;
const optionsButton = document.getElementById('open-options') as HTMLButtonElement;

/** 发消息的兜底超时：内容脚本**可能永远不回**（见 `requestPageState` 的注释）。 */
const TOGGLE_TIMEOUT_MS = 30_000;

let settings: Settings;
let pageState: PageState | null = null;
let inFlight = true;
/**
 * 当页的临时作用域覆盖：`null` = 这一页**没被切换过**（下拉显示设置里那一档），
 * `true` = 仅正文，`false` = 整页。
 *
 * **只在拿到页面回执后更新**：猜一个值写进去，下拉就会显示一个页面并不处于的档位，
 * 而"弹窗说仅正文、页面其实翻的是整页"正是这个控件最容易出的假话。
 */
let pageScope: boolean | null = null;
/**
 * 当前活动标签页的主机名（站点规则与范围解析的唯一输入）。
 *
 * 由 `refreshSiteRuleHint()` 里唯一一次 `activeHostname()` 查询写入；拿不到或查询失败时
 * 置回 `null`。`renderPageScope()` / `renderSiteRuleHint()` 都只读它，不再各自查一次
 * 标签页（初始化时 `chrome.tabs.query` 的次数由测试钉死为 2 次）。
 */
let currentHost: string | null = null;

function errorText(prefix: string, raw: unknown): string {
  return `${prefix}：${raw instanceof Error ? raw.message : String(raw)}`;
}

function fillSelect(
  select: HTMLSelectElement,
  entries: ReadonlyArray<{ value: string; label: string }>,
  value: string,
): void {
  select.textContent = '';
  for (const entry of entries) {
    const option = document.createElement('option');
    option.value = entry.value;
    option.textContent = entry.label;
    option.selected = entry.value === value;
    select.append(option);
  }
}

/**
 * 「翻译引擎」下拉的选项：**每个档案按自己的名字**（引擎不再有内置项）。
 *
 * 不是每个档案都显示"OpenAI 兼容 API"——那样配了 DeepSeek / 硅基流动 / Ollama 之后
 * 下拉里是三条一模一样的字，根本分不出来。选择器的 value 是档案 id（`engineId` 存的
 * 就是它），由 `resolveEngine` 在用到时解析成引擎 + 配置。
 */
function engineOptions(next: Settings): Array<{ value: string; label: string }> {
  return next.profiles.map((profile) => ({ value: profile.id, label: profile.label }));
}

/** 用存储里的设置填三个下拉与两个快捷开关，并把 hint 算对；保存失败回滚时也走这里。 */
function applySettings(next: Settings): void {
  settings = next;
  fillSelect(displayModeSelect, DISPLAY_MODES, settings.displayMode);
  // 「本页范围」不是设置项，但它的**兜底**来自设置（没被切换过时显示这一档），
  // 所以设置一变（含保存失败回滚）它就得跟着重算一次。
  renderPageScope();
  hoverCheckbox.checked = settings.hoverTranslate;
  selectionCheckbox.checked = settings.selectionTranslate;
  fillSelect(
    targetLangSelect,
    LANGUAGES.map((lang) => ({ value: lang.code, label: lang.label })),
    settings.targetLang,
  );
  fillSelect(
    promptPresetSelect,
    PROMPT_PRESETS.map((preset) => ({ value: preset.value, label: preset.label })),
    settings.promptPreset,
  );
  const engines = engineOptions(settings);
  const selected = engines.some(option => option.value === settings.engineId);
  if (engines.length && !selected) engines.unshift({ value: '', label: '请选择翻译引擎' });
  fillSelect(engineSelect, engines, selected ? settings.engineId : '');
  if (engines.length && !selected) engineSelect.options[0].disabled = true;
  // 一个档案都没有时整行隐藏：一个空下拉是"点了没得选"的死控件，那件事该由提示区说
  // （`renderEngineHint` 的 `engine === null` 那一支）。≥1 个档案时显示。
  engineField.hidden = settings.profiles.length === 0;
  renderModelSelect();
  renderEngineHint();
}

/**
 * 「本页范围」下拉的显示值 = 最终生效档位，优先级为
 * 当页临时覆盖（`pageScope`）> 站点规则（`content-only` / `full-page`）> 全局默认设置。
 *
 * 也用于**回滚**：切换没被页面确认时，下拉必须拨回"真正会生效的那一档"
 * （停在用户刚拨的那一格等于宣称切换成功了，而那一次消息其实没有送达）。
 */
function renderPageScope(): void {
  const effective = resolveEffectiveMainContentOnly(
    settings.siteRules,
    currentHost ?? '',
    settings.mainContentOnly,
    pageScope,
  );
  pageScopeSelect.value = effective ? 'content' : 'full';
}

async function activeTabId(): Promise<number | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id ?? null;
}

/**
 * 当前标签页的主机名。受限页面（chrome://、扩展商店、部分 about/）拿不到 `tab.url`，
 * 返回 null —— 此时**不显示**提示行，而不是猜一个"没被拦"：猜错的两个方向都难看
 * （凭空说"这站永不翻译"、或给出一个点了会写坏存储的解除按钮）。
 */
async function activeHostname(): Promise<string | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (typeof tab?.url !== 'string') return null;
  try {
    return new URL(tab.url).hostname;
  } catch {
    return null; // 畸形 url：与"拿不到"同等处理
  }
}

/**
 * 站点规则那条链上的失败，一律变成状态行里的一句话——`runSafely` 那条纪律的同款要求
 * （"**任何**没被就地处理的拒绝都要变成用户看得见的一句话"）。
 *
 * **只写状态行**，不碰主按钮：这里失败的是"读当前标签页 / 解除规则"，与"这个页面能不能
 * 翻译"是两件事。走 `renderToggle` 那套兜底会把主按钮重绘成"重新试一次"，那是错的形状。
 */
function reportSiteRuleFailure(raw: unknown): void {
  statusText.textContent = errorText('拿不到当前标签页的地址', raw);
}

/**
 * 按当前主机名命中的站点规则渲染提示行（`never` / `content-only` / `full-page`）。
 *
 * 判据是 `matchSiteRule` 的首条命中（规则顺序即优先级）：命中 `translate` 或未命中时整行
 * `hidden = true`，不用空文案占位。范围规则被本页临时切换反向覆盖时，文案里注明这一点。
 * 文案写进 `.site-rule-text`，不碰「解除」按钮。
 */
function renderSiteRuleHint(): void {
  const rule = currentHost === null ? null : matchSiteRule(settings.siteRules, currentHost);
  const text = siteRuleHint.querySelector<HTMLElement>('.site-rule-text');
  if (rule === null || rule.action === 'translate') {
    siteRuleHint.hidden = true;
    return;
  }
  let message: string;
  if (rule.action === 'never') {
    message = '此站已设为「永不翻译」。';
  } else if (rule.action === 'content-only') {
    message = pageScope === false
      ? '此站规则「仅翻正文」（本页已临时切为整页）。'
      : '此站规则「仅翻正文」。';
  } else {
    message = pageScope === true
      ? '此站规则「翻译整页」（本页已临时切为仅正文）。'
      : '此站规则「翻译整页」。';
  }
  if (text !== null) text.textContent = message;
  siteRuleHint.hidden = false;
}

/**
 * 解析当前主机名，并同步刷新范围下拉与站点规则提示行。
 *
 * 只查一次活动标签页（`activeHostname()`）；结果存进 `currentHost` 供纯渲染函数复用。
 * 任何变了都得重算——调用点：`start()`（初始化）与解除按钮（改完规则）。将来若有第三处会改
 * `siteRules`，记得同样跟一次（"切标签页"不是调用点：真机上换标签页弹窗就已经关了，
 * 下次打开是重新初始化）。
 *
 * **拒绝就地处理**（`reportSiteRuleFailure` 那条纪律）：本函数由 `start()` 直接 await，
 * 不在 `runSafely` 的保护里，漏掉这一层就是一次未处理的拒绝——界面上什么都不会发生。
 * 拿不到主机名时按"不显示"处理（与受限页面同一档），并把原因说出来。
 */
async function refreshSiteRuleHint(): Promise<void> {
  let host: string | null;
  try {
    host = await activeHostname();
  } catch (raw) {
    currentHost = null;
    siteRuleHint.hidden = true;
    reportSiteRuleFailure(raw);
    return;
  }
  currentHost = host;
  renderPageScope();
  renderSiteRuleHint();
}

/**
 * 取当前页面的翻译状态；**拿不到就返回 null**，`undefined` 永远不往渲染层传——
 * 内容脚本对不认识的 `TOGGLE_PAGE` 是不响应的（返回 false，端口随即关闭），
 * 而 `translating` 期间它又可能一直不回应。两种情况都不是"页面不可用"。
 *
 * `frameId: 0` 是必须的：`all_frames: true` 之后广播会同时到达每个帧，第一个回话的
 * 可能是某个 `total: 0` 的广告位——弹窗就会把"这页没翻"显示在一个已经翻好的页面上。
 * 页面级状态只认主帧。
 */
async function requestPageState(tabId: number, message: { type: string }): Promise<PageState | null> {
  const state = (await chrome.tabs.sendMessage(tabId, message, { frameId: 0 })) as PageState | undefined;
  return state ?? null;
}

/**
 * 点主按钮：只发 `TOGGLE_PAGE`（**只投给主帧**），不自己判断方向——状态的唯一真相在
 * 内容脚本里，弹窗里的 dataset 只用于渲染，不能作为决策依据。
 *
 * `frameId: 0` 是这次改动的全部：`all_frames: true` 之后广播会同时到达每个帧，各帧按
 * 自己的状态决定方向，一次按键就会变成"主帧还原、子帧翻译"。主帧决定完会请后台把同一个
 * 动作扇出给其余帧（见 `MSG.FANOUT_ACTION`），所以这里只问主帧。
 */

/**
 * 整块界面的唯一渲染出口。`fallback` 描述「不知道页面状态」时该怎么办，三种语义要分清：
 *
 * - `unavailable`：页面确实不能翻译（浏览器内置页、扩展商店页）。一直置灰。
 * - `busy`：这一条消息没回来，但页面**正在翻译**。必须置灰——弹窗主按钮是幂等开关，
 *   内容脚本看到 `renderer` 非空就执行还原，放开按钮等于给用户一个"点一下就把在跑的
 *   翻译静默撤掉"的陷阱。几百段的页面本来就会超过兜底时限，这条路径在真机上很常见。
 * - `retryable`：只是这一条消息没走通，页面状态未知。按钮保持可点，文案说"重新试一次"，
 *   而不是冒充"此页面不可用"。
 *
 * 三种都清掉 `dataset.active`：否则上一次渲染留下的"已翻译"深灰配色会挂在一句错误
 * 文案上，两个信号自相矛盾。
 */
type ToggleFallback = 'unavailable' | 'busy' | 'retryable';

const FALLBACK_TEXT: Record<ToggleFallback, { button: string; status: string; disabled: boolean }> = {
  unavailable: {
    button: '此页面不可用',
    status: '当前页面不支持翻译（浏览器内置页面或扩展商店页面）。',
    disabled: true,
  },
  busy: {
    button: '翻译进行中',
    status: '页面还在翻译，重新打开弹窗即可看到最新进度。',
    disabled: true,
  },
  retryable: {
    button: '重新试一次',
    status: '没能拿到页面状态，重新打开弹窗或再试一次。',
    disabled: false,
  },
};

function renderToggle(state: PageState | null, reason?: string, fallback?: ToggleFallback): void {
  if (state === null) {
    const preset = FALLBACK_TEXT[fallback ?? 'unavailable'];
    toggleButton.disabled = preset.disabled;
    delete toggleButton.dataset.active;
    toggleButton.textContent = preset.button;
    statusText.textContent = reason ?? preset.status;
    return;
  }
  // 在飞期间保持置灰：连点会开出两份译文宿主。
  toggleButton.disabled = inFlight;
  toggleButton.dataset.active = String(state.translated);
  toggleButton.textContent = state.translated ? '显示原文' : '翻译此页';
  statusText.textContent = state.translated
    ? `已翻译 ${state.done} / ${state.total} 段`
    : '按 Alt+W 也可以快速开关。';
}

/**
 * 在飞标记。`inFlight` 只影响**在飞期间**的渲染，所以置回 false 时故意不重新渲染：
 * 收尾那次渲染必须由拿到结果的那一段显式做，否则它会用一个过期的 `pageState`
 * 把超时/失败文案盖掉。
 */
function setInFlight(value: boolean): void {
  inFlight = value;
  if (value) renderToggle(pageState);
}

/**
 * 模型下拉：**只在该档案的模型数 > 1 时渲染**（§7）。
 * 0 项也不显示——那件事该由提示区说（`resolveEngine` 的 `problem`），不是一个空下拉：
 * 一个只有一项的下拉是噪声，一个空的下拉是"点了没得选"的死控件。
 */
function renderModelSelect(): void {
  const profile = settings.profiles.find((item) => item.id === settings.engineId);
  const models = profile?.models ?? [];
  modelField.hidden = models.length <= 1;
  if (modelField.hidden) {
    modelSelect.textContent = '';
    return;
  }
  fillSelect(modelSelect, models.map((name) => ({ value: name, label: name })), profile?.activeModel ?? '');
}

/**
 * 换模型：**只写设置，当场不重翻**（§7）。缓存 key 含 model，所以重翻不会命中旧模型的译文。
 *
 * 不用 `saveSettingsOrReport`：那个辅助的契约是"回滚三个下拉之一"（`field` 只收
 * `targetLang` / `engineId` / `displayMode`），而这里回滚的是**下拉里那一项**（`activeModel`）。
 * 与 `siteRuleUnblock` 当初拒绝硬套那个辅助是同一条理由（见 init 里那段注释）。
 */
function onModelChange(): void {
  const previous = settings;
  const chosen = modelSelect.value;
  const next: Settings = {
    ...settings,
    profiles: settings.profiles.map((profile) =>
      profile.id === previous.engineId ? { ...profile, activeModel: chosen } : profile,
    ),
  };
  void (async () => {
    try {
      await saveSettings(next);
    } catch (raw) {
      // 保存被拒（存储版本高于本代码）：把下拉拨回这个档案**真正生效**的那个模型。
      const active = previous.profiles.find((profile) => profile.id === previous.engineId)?.activeModel ?? '';
      modelSelect.value = active;
      statusText.textContent = errorText('设置未能保存', raw);
      return;
    }
    settings = next;
    renderEngineHint();
    // §7 明确要求换完就给这句话——**不管当前页面翻没翻译**。与目标语言/显示模式那两处的
    // "页面已翻译时才说"不同：那两处改的是已经译好的页面怎么显示（没译文时没什么可说），
    // 这里改的是"下一次请求用哪个模型"，页面没翻译时这句话同样是用户要知道的。
    statusText.textContent = `当前模型已切换为「${chosen}」。换模型后需重新翻译（Alt+W）才会用新模型。`;
  })();
}

/**
 * 提示区。判据全部走 `resolveEngine` 解析出来的那一份配置——档案列表时代 "Key 填没填"
 * 不再是单字段问题，看的是**当前选中的那个档案**的 Key。
 *
 * 未授权检查是异步的（`chrome.permissions.contains`），用一个自增的 revision 防止过期
 * 回调盖掉新一次渲染：先按"已配置"渲染，回来若发现该档案的地址还没授权，再升级为警告。
 * 这是弹窗，只影响一句提示文案，不值得为它加同步阻塞——但也绝不能静默：切到一个
 * 还没授权过的档案，用户必须看到"去设置页保存一次授权"这句可行动的话。
 */
let hintRevision = 0;

function renderEngineHint(): void {
  const revision = (hintRevision += 1);
  const { engine, config, problem } = resolveEngine(settings);
  // 「没有可用引擎」是**一等状态**：`resolveEngine` 产出那句话（唯一来源），这里只负责显示。
  // 弹窗里没有「新增档案」按钮，只有右上角的齿轮，所以这句比设置页那句多一个"去哪做"
  // ——两处的**核心句逐字相同**（都由 `NO_ENGINE_PROBLEM` 拼出来）。
  if (engine === null) {
    engineHint.classList.add('warn');
    engineHint.textContent = settings.profiles.length && !settings.profiles.some(p => p.id === settings.engineId)
      ? '请在上方「翻译引擎」中选择已保存的档案。'
      : `${problem ?? NO_ENGINE_PROBLEM}。点右上角齿轮打开设置页。`;
    return;
  }
  // 判空口径与引擎实现一致：只有空白字符也算**没填**（见 openai-compat 的构造）。
  const missingKey = engine.needsKey && (config.apiKey ?? '').trim().length === 0;
  if (missingKey) {
    engineHint.classList.add('warn');
    engineHint.textContent = '该引擎需要 API Key，请先在设置中填写。';
    return;
  }
  // 排在"缺 Key"之后：没有 Key 时"去加个模型"不是用户当下该做的事（先得有凭据才能翻译）。
  // 这句话本身来自 `resolveEngine`（唯一来源），这里只负责显示。
  if (problem !== undefined) {
    engineHint.classList.add('warn');
    engineHint.textContent = problem;
    return;
  }
  // **如实记账**：删掉免费接口之后唯一的适配器恒为 `true`，这一支**今天没有判别力**
  // （弹窗里同一条分录与 `if (!engine.supportsGlossary …)` 分支同样恒不成立）。它们留着是
  // **适配器契约**（第三种适配器可能不支持术语表/提示词，见 engines/types.ts 的 Translator），
  // 不是死代码。**不为它编断言**（本仓既有纪律：不为读不到的东西编断言）。
  if (!engine.supportsGlossary && settings.glossary.length > 0) {
    engineHint.classList.remove('warn');
    engineHint.textContent = '当前引擎不支持术语表，术语表对其不生效。';
    return;
  }
  // 唯一适配器恒 `needsKey === true`，所以这里只有这一句。旧实现的另一支
  // 「零配置可用，无需 API Key。」是**免费接口的说法**：它随免费接口一起删掉，
  // **不为读不到的 `needsKey === false` 分支另编一句新文案**（那会是一条没有守卫的假承诺；
  // 将来真接入不需要 Key 的适配器时，这一支要说的话必须重新裁决）。
  engineHint.classList.remove('warn');
  engineHint.textContent = '已配置你自己的 API Key。';

  const baseUrl = (config.baseUrl ?? '').trim();
  const pattern = baseUrl.length > 0 ? originPattern(baseUrl) : undefined;
  if (!engine.needsKey || pattern === undefined) return;
  void hasHostPermission(pattern)
    .then((granted) => {
      if (granted || revision !== hintRevision) return;
      engineHint.classList.add('warn');
      engineHint.textContent = `该档案的接口地址（${pattern}）尚未授权，请到设置页保存一次该档案以授权。`;
    })
    // 权限查询本身失败（真机上偶发）：保持"已配置"的乐观文案。翻译时引擎会带着
    // 可行动的 AUTH 错误兜底，这里不借一次查询故障去吓用户。
    .catch(() => undefined);
}

/**
 * 初始化与点击共用的兜底：**任何**没被就地处理的拒绝都要变成用户看得见的一句话。
 * 没有它，`void init()` 与 `void onClick()` 会各自留下一次未处理的拒绝，界面停在
 * 半初始化状态上——按钮看着能点、点下去没反应，比直接报错更难排查。
 */
function runSafely(prefix: string, run: () => Promise<void>): void {
  void run().catch((raw: unknown) => {
    pageState = null;
    setInFlight(false);
    // retryable：按钮别锁死。设置读不出来时页面本身没坏，用户按一下会得到一次
    // 如实的通信失败提示，而不是"看着能点、点了没反应"。
    renderToggle(null, errorText(prefix, raw), 'retryable');
  });
}

/** 拉一次页面状态并渲染。发送失败时返回 null，而不是把异常当"页面不可用"处理。 */
async function refreshPageState(): Promise<void> {
  const tabId = await activeTabId();
  if (tabId === null) {
    pageState = null;
    renderToggle(null, '当前窗口没有可翻译的标签页。');
    return;
  }
  try {
    pageState = await requestPageState(tabId, { type: MSG.GET_PAGE_STATE });
  } catch {
    // chrome:// 等受限页面上没有内容脚本，属于正常情况。
    pageState = null;
  }
  // 页面报的覆盖优先于设置：`scopeOverride` 缺失 = 这一页没被切换过（按设置那一档）。
  pageScope = pageState?.scopeOverride ?? null;
  renderPageScope();
  renderToggle(pageState);
}

/**
 * 点主按钮：只发 TOGGLE_PAGE，不自己判断方向——状态的唯一真相在内容脚本里，
 * 弹窗里的 dataset 只用于渲染，不能作为决策依据。
 */
async function handleToggleClick(): Promise<void> {
  const tabId = await activeTabId();
  if (tabId === null) {
    pageState = null;
    renderToggle(null, '当前窗口没有可翻译的标签页。');
    return;
  }

  setInFlight(true);
  // 超时自己收尾：内容脚本要等**整页翻译跑完**才响应 TOGGLE_PAGE，几百段的页面必然
  // 超过这个时限，而那时翻译其实正在正常进行。等端口自己关闭可能要几分钟，用户看到的
  // 是一个没有理由的置灰按钮。
  // 同一个定时器既渲染又拒绝：两个独立定时器会各渲染一次，后跑的那个把先跑的
  // 文案盖掉。
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      pageState = null;
      renderToggle(
        null,
        `页面已翻译超过 ${Math.round(TOGGLE_TIMEOUT_MS / 1000)} 秒仍在进行，这里先不打扰它——重新打开弹窗即可看到最新进度。`,
        'busy',
      );
      reject(new Error('等待页面响应超时'));
    }, TOGGLE_TIMEOUT_MS);
  });

  try {
    // Promise.race 而不是只等 sendMessage：超时那一支必须自己渲染，而 sendMessage
    // 的 promise 可能永远不兑现，界面就会一直停在置灰的按钮上。
    const state = await Promise.race([requestPageState(tabId, { type: MSG.TOGGLE_PAGE }), timeout]);
    pageState = state;
    // 与初始化同一条口径：切换的回执里也带着当页覆盖（`TOGGLE_PAGE` 回的是同一个 PageState）。
    pageScope = state?.scopeOverride ?? null;
    renderPageScope();
    renderSiteRuleHint();
    inFlight = false;
    // 消息回来了但没带状态（内容脚本先卸载、端口半关）与"页面不能翻译"是两回事：
    // 前者该让用户再试一次，不能冒充"此页面不可用"。
    renderToggle(pageState, undefined, state === null ? 'retryable' : undefined);
  } catch (raw) {
    pageState = null;
    // 发送失败≠页面不可翻译：端口提前关闭、内容脚本内部报错、等待超时都长这样。
    // 如实说明而不是把可翻译的页面说成"此页面不可用"。
    // 也不要建议"重新加载页面"——在翻译正在进行时，那是唯一会把已完成部分全丢掉的
    // 操作；用户真正该做的是重开弹窗看最新进度。
    // 超时那句已经在上面渲染好了，这里不要再盖一次。
    // 在飞标记要在渲染**之前**落定：渲染之后没人再碰它，就不会出现
    // "按钮已放开、文案和 disabled 却还是上一次渲染留下的"这种自相矛盾的状态。
    inFlight = false;
    /**
     * 文案要指向**真正有效的那个动作**。
     *
     * 这条路径上最常见的失败不是"弹窗坏了"，而是页面上没有活着的接收方：扩展刚重载过
     * （已打开的标签页里那份内容脚本被孤立了），或页面在扩展装载之前就打开了。
     * 这两种情况重开弹窗都没用，刷新标签页才有用——所以先说刷新。
     */
    if (!timedOut) {
      renderToggle(null, `${errorText('无法与页面通信', raw)}。请刷新当前页面后重试（扩展更新过、或页面在扩展加载前就已打开时，需要刷新）。`, 'retryable');
    }
  } finally {
    clearTimeout(timeoutId);
  }
}

/** 初始化要用的那串 await；注册监听器**不能**放在它之后（见 `init`）。 */
async function start(): Promise<void> {
  applySettings(await loadSettings());
  await refreshPageState();
  // 按钮开局的置灰是"设置还没读出来"的在飞态，这里才是它真正的收尾。
  // 不能放进 `applySettings`：那会让每次应用设置都动在飞标记，而它只属于初始化
  // （`saveSettingsOrReport` 的回滚也不该碰它——那条路今天自己直接改 `settings`
  // 并重算引擎提示，并不经过 `applySettings`）。
  inFlight = false;
  renderToggle(pageState);
  // 站点规则提示行**最后**算，而且要 await：它失败时写进 `#status` 的那句话必须是最后
  // 一句——上面那次 `renderToggle` 写的是同一个节点，fire-and-forget 的失败句会被它盖掉
  // （实测：catch 里写的那句之后紧接着被"当前页面不支持翻译…"替换，用户什么也看不到）。
  // 这也是本文件唯一一处在 `runSafely` 之外直接 await 的链，所以 `refreshSiteRuleHint`
  // 必须自己就地处理拒绝（见它的注释）。
  await refreshSiteRuleHint();
}

/**
 * @param next 存储里的设置
 * @param previous 失败时用来回滚的**上一份**完整设置
 * @param field 这次改的是哪个字段（回滚只动这一个）
 */
async function saveSettingsOrReport(
  next: Settings,
  previous: Settings,
  control: HTMLSelectElement,
  field: 'targetLang' | 'engineId' | 'displayMode' | 'promptPreset',
): Promise<void> {
  try {
    await saveSettings(next);
    settings = next;
  } catch (raw) {
    // `saveSettings` 在存储版本高于本代码时明确拒绝。不报告就等于"改了没生效"，
    // 用户看到的是设置自己弹回去；这里如实说，并把下拉回滚到真正生效的那一项。
    settings = previous;
    control.value = previous[field];
    if (control === engineSelect && control.selectedIndex < 0) control.value = '';
    renderEngineHint();
    statusText.textContent = errorText('设置未能保存', raw);
  }
}

function onTargetLangChange(): void {
  const previous = settings;
  const next: Settings = { ...settings, targetLang: targetLangSelect.value };
  void saveSettingsOrReport(next, previous, targetLangSelect, 'targetLang').then(() => {
    // 语言改动只落盘，不会重译当前页面（规范 §7.1）。页面已经译完时不说一声，
    // 用户会以为下拉没生效。保存失败时上面已经写了错误文案，不覆盖它。
    if (settings !== next) return;
    if (pageState?.translated) {
      statusText.textContent = '目标语言已更新，重新翻译此页生效。';
    }
  });
}

function onPromptPresetChange(): void {
  const previous = settings;
  const next: Settings = {
    ...settings,
    promptPreset: promptPresetSelect.value as Settings['promptPreset'],
  };
  void saveSettingsOrReport(next, previous, promptPresetSelect, 'promptPreset').then(() => {
    if (settings !== next) return;
    if (pageState?.translated) {
      statusText.textContent = '翻译风格已更新，重新翻译此页生效。';
    }
  });
}

/**
 * 切换显示模式：**只写设置，当场不重译**。
 *
 * 显示模式是渲染时读的（内容脚本 `translatePage` 从设置里取一次），改完不会回头重画
 * 已经译好的页面。这里如实告诉用户"要重新翻译才生效"，而不是假装立即生效——
 * 页面纹丝不动而弹窗说"已生效"，用户只会以为功能坏了。
 */
function onDisplayModeChange(): void {
  const previous = settings;
  const next: Settings = { ...settings, displayMode: displayModeSelect.value as DisplayMode };
  void saveSettingsOrReport(next, previous, displayModeSelect, 'displayMode').then(() => {
    if (settings !== next) return;
    if (pageState?.translated) {
      statusText.textContent = '显示模式已更新，重新翻译此页生效。';
    }
  });
}

/**
 * 悬停/划词快捷开关：保存 + **推送给当前页面**。
 *
 * 这两个开关控制的是"内容脚本挂不挂监听器"——只写设置不够：当前页面已经挂上的监听
 * 不会因为存储变了而消失，没挂上的也不会自己出现。所以保存成功后必须发一条
 * `APPLY_SETTINGS` 让内容脚本当场重新挂/摘；拿不到确认回执（没有内容脚本的页面、
 * 不认识这条消息的旧内容脚本）就**如实说要重新加载页面**，不静默骗人。
 */
function onFeatureToggleChange(
  checkbox: HTMLInputElement,
  field: 'hoverTranslate' | 'selectionTranslate',
  label: string,
): void {
  const previous = settings;
  const next: Settings =
    field === 'hoverTranslate'
      ? { ...settings, hoverTranslate: checkbox.checked }
      : { ...settings, selectionTranslate: checkbox.checked };
  void (async () => {
    try {
      await saveSettings(next);
      settings = next;
    } catch (raw) {
      // 与下拉同一个口径：保存被拒就把开关拨回真正生效的那一档，并说出原因。
      checkbox.checked = previous[field];
      statusText.textContent = errorText('设置未能保存', raw);
      return;
    }
    let applied = false;
    try {
      const tabId = await activeTabId();
      if (tabId !== null) {
        const reply = (await chrome.tabs.sendMessage(
          tabId,
          {
            type: MSG.APPLY_SETTINGS,
            payload: {
              hoverTranslate: next.hoverTranslate,
              selectionTranslate: next.selectionTranslate,
            },
          },
          // 悬停/划词的手势监听只在主帧挂（见内容脚本的 `IS_SUBFRAME`），这里也只问主帧。
          { frameId: 0 },
        )) as { ok?: unknown } | undefined;
        applied = reply?.ok === true;
      }
    } catch {
      applied = false;
    }
    statusText.textContent = applied
      ? `${label}已更新，当前页面即时生效。`
      : `${label}已保存；当前页面没能即时确认，重新加载页面后生效。`;
  })();
}

/**
 * 切「本页范围」：**只通知当前这一页**，不写设置、不写站点规则。
 *
 * 与 `onFeatureToggleChange`（悬停/划词开关）形状相同——都是"改当前页面、要确认回执"——
 * 但这一条**没有落盘那一半**：我们要的正是"刷新就回到设置那一档"的一次性切换。
 *
 * 两句话的分工（回执里的 `translated` 决定说哪一句）：
 * - 页面**已经翻好了**：采集在那一轮就做完了，改范围变不出新的段落，所以必须说
 *   "重新翻译此页生效"——否则用户切完看页面纹丝不动，只会以为这个功能坏了；
 * - 页面**还没翻**：下一次翻译就用新范围。
 */
async function onPageScopeChange(): Promise<void> {
  const next = pageScopeSelect.value === 'content';
  try {
    const tabId = await activeTabId();
    if (tabId === null) {
      renderPageScope();
      statusText.textContent = '当前窗口没有可翻译的标签页。';
      return;
    }
    let reply: SetPageScopeResponse | undefined;
    try {
      reply = (await chrome.tabs.sendMessage(
        tabId,
        {
          type: MSG.SET_PAGE_SCOPE,
          payload: { mainContentOnly: next },
        },
        // 当页范围是主帧的概念：子帧恒按整页采集（见内容脚本 `IS_SUBFRAME` 那一段）。
        { frameId: 0 },
      )) as SetPageScopeResponse | undefined;
    } catch {
      // 没有内容脚本的页面、或不认识这条消息的旧内容脚本（热更新中间态）：与"没确认"同档。
      reply = undefined;
    }
    if (reply?.ok !== true) {
      renderPageScope();
      statusText.textContent = '当前页面没能确认这次切换（重新加载页面后再试）。';
      return;
    }
    pageScope = reply.mainContentOnly;
    renderPageScope();
    renderSiteRuleHint();
    const label = next ? '仅正文' : '整页';
    statusText.textContent = reply.translated
      ? `本页已切换为「${label}」，重新翻译此页生效。`
      : `本页已切换为「${label}」，下一次翻译生效。`;
  } catch (raw) {
    // 读标签页失败（不是"切换没被确认"）：同样把下拉拨回真正会生效的那一档，并说出原因。
    renderPageScope();
    statusText.textContent = errorText('切换失败', raw);
  }
}

function onEngineChange(): void {
  const previous = settings;
  const next: Settings = { ...settings, engineId: engineSelect.value };
  void saveSettingsOrReport(next, previous, engineSelect, 'engineId').then(() => {
    // 存储里没变就说明刚才拒绝过，提示区别再按没生效的引擎重算一遍。
    if (settings !== next) return;
    renderModelSelect();
    renderEngineHint();
  });
}

function init(): void {
  // 设置读出来之前按钮先置灰：这会儿 `pageState` 还是 null、监听器也刚挂上，让它可点
  // 只会是"点了没反应"的那个窗口期。HTML 里没有 `disabled` 属性，所以这句是必须的
  // 同步渲染——`start()` 要等一整个存储往返才轮到它渲染。
  toggleButton.disabled = true;

  // 监听器在第一个 await **之前**挂好：`loadSettings` 有明确的拒绝路径（存储里是
  // 更高版本、存储读写失败）。若等读完再挂，这些拒绝会让界面变成一个"看着能点、
  // 其实没有任何监听器"的死弹窗，连齿轮都打不开。
  toggleButton.addEventListener('click', () => {
    runSafely('操作失败', handleToggleClick);
  });
  targetLangSelect.addEventListener('change', onTargetLangChange);
  promptPresetSelect.addEventListener('change', onPromptPresetChange);
  displayModeSelect.addEventListener('change', onDisplayModeChange);
  pageScopeSelect.addEventListener('change', () => {
    void onPageScopeChange();
  });
  hoverCheckbox.addEventListener('change', () =>
    onFeatureToggleChange(hoverCheckbox, 'hoverTranslate', '悬停翻译'),
  );
  selectionCheckbox.addEventListener('change', () =>
    onFeatureToggleChange(selectionCheckbox, 'selectionTranslate', '划词翻译'),
  );
  engineSelect.addEventListener('change', onEngineChange);
  modelSelect.addEventListener('change', onModelChange);
  optionsButton.addEventListener('click', () => chrome.runtime.openOptionsPage());

  // 站点规则的「解除」：**必须**在这第一个 await 之前挂好（同上）。解除按钮只在命中
  // 站点规则（永不翻译 / 仅翻正文 / 翻译整页）时才可见，而可见性本身是初始化那次异步判定给的
  // ——即使如此也不把监听器挪进那个异步链里：监听器一旦变成"有条件注册"，就多出一条
  // "界面看着正常、点了没反应"的失败路径，而这里多挂一个监听器的成本是零。
  siteRuleUnblock.addEventListener('click', () => {
    void (async () => {
      let host: string | null;
      try {
        host = await activeHostname();
      } catch (raw) {
        // 与初始化同一条口径（`reportSiteRuleFailure`）：读不到标签页就说原因，不静默。
        reportSiteRuleFailure(raw);
        return;
      }
      if (host === null) return;
      const rule = matchSiteRule(settings.siteRules, host);
      if (rule === null) return;
      // 按对象身份删，不按 pattern 删：同一个 pattern 可能被写了多条规则，
      // 用户点一次解除只该撤掉生效的那一条（首条命中的那条）。
      const next: Settings = { ...settings, siteRules: settings.siteRules.filter((item) => item !== rule) };
      try {
        await saveSettings(next);
      } catch (raw) {
        // 写盘失败不能静默：不报告就变成"点了没反应"，用户会反复点。原因照本文件既有的
        // `errorText` 口径带出来（见 `saveSettingsOrReport`）。
        // 这里不用 `saveSettingsOrReport`：那个辅助的契约是"回滚一个下拉控件"，
        // 它的 `control` 只收 `HTMLSelectElement`、`field` 只收三个下拉字段名，
        // 而解除按钮不是下拉、改的也不是那三个字段——硬套要么改它的签名（牵动三个既有
        // 调用点），要么传一个假控件进去。失败文案也本来就不同（这里没有"回滚"可做：
        // 规则还在存储里，提示行照旧显示，再点一次即可）。
        statusText.textContent = `${errorText('解除失败', raw)}，再试一次`;
        return;
      }
      settings = next;
      // 这行失败时内部已经就地报过（写状态行 + 隐藏提示行），不会再往外抛。**但别读成
      // "用户看得见那句话"**：它写进的就是下面这句要用的同一个 `#status`，紧接着的成功
      // 文案会在**同一个 tick** 里把它盖掉——用户看不到它。这是有意的：走到这里操作确实
      // 成功了（规则已经从存储里消失），"已解除"才是那一刻的**事实**，提示行也不该再亮着。
      // 顺序仍然是"先 await 再写"：中途一旦有别的渲染插进来，失败句也不能被"已解除"顶掉。
      await refreshSiteRuleHint();
      statusText.textContent = rule.action === 'never'
        ? '已解除，点「翻译此页」开始'
        : `已解除站点范围规则，${pageState?.translated ? '重新翻译此页生效' : '下一次翻译按默认范围生效'}。`;
    })();
  });

  runSafely('设置读取失败', start);
}

init();
