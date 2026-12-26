import type { ExtractedSegment } from './extractor';
import { carriesVisibleText, createStyleLookup, isBlockDisplay } from './extractor';
import { clearMathSlots, planTokenized, renderTokenized, type InlineToken } from './inline-token';
export { resolveSafeHref } from './inline-link';
import type { DisplayMode } from '../shared/settings';
import { getSharedSheet, TRANSLATION_CSS, TRANSLATION_INLINE_CSS } from './styles';
import { createMountScheduler, type MountScheduler } from './mount-scheduler';

export type { DisplayMode };

export type RenderState = 'queued' | 'pending' | 'done' | 'error';

const HOST_TAG = 'jy-translation';
const PENDING_TEXT = '翻译中…';
/** 排队中：宿主已经挂上，但这一段的请求还没进池。与「翻译中…」分开是为了让人眼能分辨"在推进"与"在排队"。 */
const QUEUED_TEXT = '排队中…';

/**
 * 仅译文模式下装原文的容器。
 *
 * `style="display:none"` 是**内联**样式：页面 CSS 里一条 `.jy-originals { display:block }`
 * 就能把「只显示译文」破掉，内联样式不依赖页面上有没有我们的样式表，也不给别人改写的机会。
 * `data-jy-root` 让采集端把整棵子树当成插件自己的节点跳过。
 */
const ORIGINALS_TAG = 'span';
const ORIGINALS_ATTR = 'data-jy-originals';

interface InsertionTarget {
  parent: HTMLElement;
  /** 插到 parent 内部（末尾，或 before 指定的子节点之前）；否则插到 parent 里 before 那个位置。 */
  inside: boolean;
  before: Node | null;
}

/**
 * 仅译文模式下被藏起来的一段原文：节点都还在，只是被移进了隐藏 span。
 *
 * 一段可能有**多个**隐藏容器：不承载文字的节点（svg / img / 纯空白文本）留在原位，
 * 会把搬走的节点断成若干连续段，每段各自一个容器（见 `hideOriginals`）。
 * 单容器跨着留底节点搬会把文本节点边界搬乱，`restore()` 就回不到逐字节原样了。
 */
interface HiddenOriginals {
  element: HTMLElement;
  spans: HTMLElement[];
  /**
   * 整元素段落（`anchor.kind === 'auto'`）：元素里装的就是这一段，承载文字的子节点都在 span 里。
   * 元素被框架整体换掉时可以把原文搬进新元素（松散文本段不行——它的父元素是容器，
   * 里面还有别的段落，整块替换会把兄弟段落删掉）。
   */
  wholeElement: boolean;
}

/** 容器里第一个块级后代（`display:contents` 这类不算块级，继续往里找）。 */
function firstBlockInside(element: Element, styleOf: (element: Element) => string): Element | undefined {
  for (const child of Array.from(element.children)) {
    if (isBlockDisplay(styleOf(child))) return child;
    const nested = firstBlockInside(child, styleOf);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

/**
 * 决定译文宿主插到哪里。只用于**双语模式** `anchor.kind === 'auto'` 的段落——
 * 松散文本段落带显式落点，由 ensureHost 直接按 `anchor.node` 插入，不走这里。
 *
 * 表格单元格、列表项、以及弹性/网格布局的子元素都必须插到内部——
 * 否则会在 <tr> 里插入非单元格节点破坏表格，或在 flex 行里被挤成一行。
 *
 * `textRun` 的段落必须留在锚点内部：它的锚点是「装着好几块内容的容器」，
 * 插到容器外面会让译文和它对应的那段原文被别的块级子元素隔开。
 * 例外是锚点本身就是紧随其后的那个块级子元素（`prepend`）；采集端在 Fix 4 之后
 * 不再产出 `prepend`（落点由 `anchor` 显式给出），这个分支只为兼容旧调用方保留。
 */
export function resolveInsertion(element: HTMLElement, segment?: ExtractedSegment): InsertionTarget {
  const parent = element.parentElement;
  if (segment?.textRun === true) {
    const isCell = element.tagName === 'TD' || element.tagName === 'TH' || element.tagName === 'LI';
    if (segment.prepend === true && parent !== null && !isCell) {
      return { parent, inside: false, before: element };
    }
    // 锚点是容器本身：留在容器内部，插到下一个块级子元素之前（没有就补在末尾），保证与原文同序。
    const view = element.ownerDocument.defaultView;
    const styleOf = (target: Element): string => view?.getComputedStyle(target).display ?? '';
    const anchor = firstBlockInside(element, styleOf);
    return { parent: element, inside: true, before: anchor?.parentElement === element ? anchor : null };
  }
  if (element.tagName === 'TD' || element.tagName === 'TH' || element.tagName === 'LI') {
    return { parent: element, inside: true, before: null };
  }
  if (parent === null) return { parent: element, inside: true, before: null };
  const view = element.ownerDocument.defaultView;
  const display = view?.getComputedStyle(parent).display;
  if (display === 'flex' || display === 'inline-flex' || display === 'grid' || display === 'inline-grid') {
    return { parent: element, inside: true, before: null };
  }
  return { parent, inside: false, before: element.nextSibling };
}

function escapeAttributeValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * 每挂载这么多段，剪一次「宿主已经脱离文档」的账（见 {@link DomRenderer.pruneDetached}）。
 *
 * 为什么按**挂载次数**触发而不是按时间：这两张表只在**新增段落**时增长——没有新段落就
 * 没有新的泄漏，用定时器只会让一个静止的页面也周期性付一次全表扫描。
 *
 * 64 是「扫描成本摊薄」与「泄漏不长期累积」之间的取中：一次扫描是 O(宿主数) 次
 * `isConnected`（读的是节点树标记，不触发布局），5000 条的量级在微秒级；每 64 段才付一次，
 * 相当于每段多摊 1/64 次扫描。取 1 会在挂载热路径上每段扫全表，取 512 则一个快速滚动的
 * 列表能在两次巡检之间堆出几百条死账。
 */
const PRUNE_EVERY_MOUNTS = 64;

export class DomRenderer {
  private readonly hosts = new Map<string, HTMLElement>();
  /**
   * 仅译文模式下被藏起来的原文 → 装载它们的隐藏 span（一串连续被搬走的节点一个，见 {@link HiddenOriginals}）。
   *
   * 用 `Map` 而不是 `WeakMap`：`restore()` 必须能**遍历**全部条目（双语模式不需要它——
   * 那边的原文一直可见，压根没有要还原的东西）。
   */
  private readonly hiddenOriginals = new Map<string, HiddenOriginals>();
  private readonly tokenPlans = new Map<string, InlineToken[]>();

  /**
   * 占位符对不上的**段**（T1 的回退计数，按段去重——同一段重渲染不重复计）。
   *
   * 这个数是"要不要换占位符协议"的唯一判据（回退率 > 5% 换协议，见应用版 T1 风险第 1 条），
   * 所以它必须能被读出来（诊断面板经 `tokenFallback` 拿它），而不是只在渲染时一闪而过。
   *
   * F1 之后它同时是**行为开关**：记进这里的段不再渲染（见 {@link fallbackIfTokensMismatch}）。
   */
  private readonly tokenFallbackIds = new Set<string>();

  /**
   * 待挂载的段（T2 的分批挂载）：`mountDeferred()` 排进来，`startFetching()` 或帧回调摘走。
   *
   * 为什么要留这一份映射而不只是交给 `mount-scheduler`：请求可能在宿主挂上**之前**就回来了
   * ——`update()` / `fail()` 都按 `hosts` 找落点，找不到就什么也不做，那一句译文会被**丢掉**
   * （页面永远停在「排队中…」）。所以"这一批要发请求了"必须能把它的段**立刻**挂上
   * （见 {@link startFetching}），而立刻挂载需要拿得到段本身。
   */
  private readonly deferredPending = new Map<
    string,
    { segment: ExtractedSegment; state: RenderState; text: string | undefined }
  >();
  private scheduler: MountScheduler | null = null;
  /** 距上次巡检已经挂了多少段（见 {@link PRUNE_EVERY_MOUNTS} 与 {@link pruneDetached}）。 */
  private mountsSincePrune = 0;

  constructor(
    private readonly document: Document,
    private readonly mode: DisplayMode,
    private readonly onRetry?: (segmentId: string) => void,
    /**
     * F1 判定回退时回调（每段一次）：接线层据此把这一段的缓存条目删掉。
     *
     * 渲染器**不自己去删**（它不碰缓存、也不发消息），只把"这一段判定为回退"这件事报出去——
     * 缓存键是后台当初算的、由响应带回来的，渲染器连它长什么样都不知道。
     */
    private readonly onTokenFallback?: (segmentId: string) => void,
  ) {}

  /** 占位符对不上的段数（T1 的回退计数，诊断面板读它）。 */
  get tokenFallback(): number {
    return this.tokenFallbackIds.size;
  }

  mount(segment: ExtractedSegment, state: RenderState, text?: string): void {
    // 页面自己会把宿主带走（SPA 换路由、列表重渲染、`innerHTML = ''`），而账本收不到任何
    // 通知。账本只在**新增段落**时增长，所以巡检就挂在增长这一侧：每 PRUNE_EVERY_MOUNTS 段
    // 剪一次（理由见 pruneDetached 与那个常量的注释）。
    if (this.mountsSincePrune >= PRUNE_EVERY_MOUNTS) {
      this.mountsSincePrune = 0;
      this.pruneDetached();
    }
    this.mountsSincePrune += 1;
    // token 方案在**任何**显示模式下都登记：双语模式同样要把 `{{n}}` 还原成行内节点
    // （否则用户会在译文里看到一个裸的 `{{1}}`），而"要不要还原"只看这段有没有 token。
    if (segment.tokens !== undefined) this.tokenPlans.set(segment.id, segment.tokens);
    // 回退判定**在建宿主之前**：F1 的"整段零改动"要求页面在判定失败后与翻译前逐字节相同，
    // 而一旦建了宿主就已经改了 DOM（藏原文、插节点、打标记），只能撤、不能"没改过"。
    if (this.fallbackIfTokensMismatch(segment.id, state, text)) return;
    if (this.mode === 'translated-only' && !segment.keepOriginalLinks) {
      this.mountTranslatedOnly(segment, state, text);
      return;
    }
    this.setContent(this.ensureHost(segment), state, text);
  }

  /**
   * 剪掉「宿主已经不在文档里」的账，返回剪掉的条数。
   *
   * 为什么需要它：`hosts` / `hiddenOriginals` 只在 `revertSegment()` 与 `restore()` 里删，
   * 但页面自己也会把宿主带走——SPA 换路由、列表重渲染、`innerHTML = ''`，那一整块
   * （我们插的宿主 + 藏在里面的原文）都会脱离文档。两张表仍然持有它们：宿主、shadow root、
   * 被搬走的原文节点全都活在这份引用里，直到用户按 `Alt+W` 还原。增长是**结构性**的
   * ——每段一条、没有任何回收路径，一个滚一天的列表页就是几千条（泄漏速率未测）。
   *
   * 为什么不能换成 `WeakMap`：`restore()` 必须能遍历（见 `hiddenOriginals` 的注释）。
   * 所以改成「定期把已经脱离文档的条目剪掉」：脱离文档的宿主里那份原文同样不可达，
   * 剪掉不影响还原——本来也没有可还原的位置了。
   *
   * **顺手摘掉原文元素上的 `data-jy-translated`**：宿主被带走、元素本身还在时（页面重渲染
   * 了内容但留下了容器），那个标记会让采集端把这一整棵子树当成"已翻译"永久跳过。
   * 标记是「这一段的译文正挂在页面上」的断言，宿主都不在了，断言就不成立。
   *
   * 与 `revertSegment` 的一处不同：那里的 `tokenPlans` 刻意保留（那一段还会
   * 被重试，删了会让重试把 `{{1}}` 按字面显示）；这里宿主已经脱离文档，任何迟到的译文都
   * 落不到页面上（`update()` 按 `hosts` 找落点），快照留着只是账。
   */
  pruneDetached(): number {
    let removed = 0;
    for (const [id, host] of this.hosts) {
      if (host.isConnected) continue;
      const record = this.hiddenOriginals.get(id);
      /**
       * 摘标记要按 `data-jy-id` 回到**文档里**找那个元素：双语模式压根没有
       * `hiddenOriginals` 记录（原文一直可见），而它同样在元素上写了 `data-jy-translated`
       * （见 `ensureHost`）。只认记录会让双语模式下被移走的段落永久停在"已翻译"。
       */
      const element =
        this.document.querySelector(`[data-jy-id="${escapeAttributeValue(id)}"]`) ?? record?.element;
      // 只摘标记，不搬节点：原文就在这个已脱离文档的宿主里，搬回去也没有可见的位置。
      element?.removeAttribute('data-jy-translated');
      this.hosts.delete(id);
      this.hiddenOriginals.delete(id);
      this.tokenPlans.delete(id);
      removed += 1;
    }
    return removed;
  }

  /**
   * F1（已拍板）：占位符数或编号对不上 ⇒ **整段零改动**。
   *
   * 零改动 = 不创建宿主、不 attachShadow、不搬动任何原文节点、不写 `data-jy-translated`、
   * 不抛错、不重试、不写缓存（缓存在后台，这里根本没有缓存可写）——**该段保持原文可见**。
   * 已经挂过宿主的段（先排队后落地那条真实链路）则由 {@link revertSegment} 撤回到翻译前，
   * 净结果同样是零改动。
   *
   * 为什么是"整段不动"而不是"把 token 抠掉照样翻"：模型既然没照抄占位符，它输出的那段
   * 译文里词序与语义都不再可信（`Call {{1}} once` 被翻成"调用一次渲染"，`useEffect` 没了，
   * 而它恰恰是这句里唯一不能丢的词）。显示它等于替模型背书——那是 v0.1.0 缺陷的另一种形态。
   *
   * @returns true = 判定为回退，调用方**必须立刻 return**（一个字都不许再动 DOM）。
   */
  private fallbackIfTokensMismatch(segmentId: string, state: RenderState, text?: string): boolean {
    // 只有"要落地译文"这一步才有占位符可对；排队 / 翻译中 / 失败态都没有译文。
    if (state !== 'done' || text === undefined) return false;
    const tokens = this.tokenPlans.get(segmentId);
    if (tokens === undefined) return false;
    if (planTokenized(text, tokens) !== null) return false;

    // 只在**首次**判定时回调：这个数是"回退了多少段"，缓存也只该删一次
    // （删两次无害——后台那条是幂等的——但重复的消息是白跑一趟）。
    const isFirst = !this.tokenFallbackIds.has(segmentId);
    this.tokenFallbackIds.add(segmentId);
    this.revertSegment(segmentId);
    if (isFirst) this.onTokenFallback?.(segmentId);
    return true;
  }

  /**
   * 把一段撤回到**翻译前**：摘掉宿主、把藏起来的原文搬回原位、清掉"已翻译"标记与方案快照。
   *
   * 搬回原位走的是 {@link unwrapOriginals}（与 `restore()` 同一条路径），所以回到的是
   * 同一批节点、同一个位置、同样的文本节点边界——不是"看起来像原文"的重建副本。
   */
  private revertSegment(segmentId: string): void {
    const record = this.hiddenOriginals.get(segmentId);
    if (record !== undefined) {
      for (const span of record.spans) this.unwrapOriginals(span);
      record.element.removeAttribute('data-jy-translated');
      this.hiddenOriginals.delete(segmentId);
    }
    const host = this.hosts.get(segmentId);
    if (host !== undefined) {
      host.remove();
      this.hosts.delete(segmentId);
    }
    // 隐藏容器为空（一个字都没搬走）时也要把标记摘掉：留着它，这一段在增量轮与
    // 重扫里都会被采集端当成"已翻译"跳过——那才是真正的"永久不翻"。
    const element = this.document.querySelector(`[data-jy-id="${escapeAttributeValue(segmentId)}"]`);
    element?.removeAttribute('data-jy-translated');
    // `tokenPlans` **刻意不删**：这一段可能还会被重试（用户点重试、增量重扫），
    // 那时译文也许就照抄了占位符，删掉快照会让那一轮把 `{{1}}` 按字面显示出来。
    // 快照本身不碰 DOM，留着没有代价；`restore()` 统一清。
  }

  /**
   * 把"正在退避重试"如实标到那几段上（「重试中(第 n 次)」）。
   *
   * 只动**已经在等结果**的宿主：还在排队的（`jy-queued`）没在重试，已经出译文或已失败的
   * 更不该被改回占位文本。重试本身发生在后台，内容脚本唯一知道它的途径就是
   * `MSG.ATTEMPT` 这条推送（见 `shared/messages.ts` 的注释）。
   */
  markRetrying(segmentIds: string[], attempt: number): void {
    for (const id of segmentIds) {
      const host = this.hosts.get(id);
      if (host === undefined) continue;
      const body = host.shadowRoot?.querySelector('.jy-body');
      if (body === null || body === undefined) continue;
      if (!body.classList.contains('jy-pending') || body.classList.contains('jy-queued')) continue;
      clearMathSlots(host);
      body.textContent = `重试中(第 ${String(attempt)} 次)`;
    }
  }

  /**
   * 排一段**稍后挂载**（T2 的分批挂载）：首屏内同步，其余按文档序每帧推进。
   *
   * 与 `mount()` 的差别只有"什么时候真的挂"：token 登记表在这里**照常**登记
   * （`mount()` 里那一行复制过来）——它记的是"这段有没有 token"，与挂不挂无关，
   * 而漏登记会让稍后的还原路径把 `{{n}}` 按字面显示出来。
   */
  mountDeferred(segment: ExtractedSegment, state: RenderState = 'queued', text?: string): void {
    if (segment.tokens !== undefined) this.tokenPlans.set(segment.id, segment.tokens);
    this.deferredPending.set(segment.id, { segment, state, text });
    this.ensureScheduler().add(segment);
  }

  /** 立刻挂载这一段（摘出队列 + 走一次正常的 `mount()`）。 */
  private mountPendingNow(id: string): void {
    const entry = this.deferredPending.get(id);
    if (entry === undefined) return;
    this.deferredPending.delete(id);
    this.scheduler?.remove(entry.segment);
    // 已经挂上了（重试 / 增量重扫都可能重复排同一段）：不再挂第二次。
    if (this.hosts.has(id)) return;
    this.mount(entry.segment, entry.state, entry.text);
  }

  /** 把队列里剩下的**全部同步挂完**，返回这次挂载的段数（没有调度器时是 0）。 */
  flushMount(): number {
    return this.scheduler?.flush() ?? 0;
  }

  /**
   * 丢弃队列里剩下的一切，返回丢弃的段数（一个都不会被挂载）。
   *
   * `restore()` 用的就是它：把待挂载项留到下一个 rAF，会在还原**之后**又插一批宿主出来——
   * 那正是"还原后页面上还有宿主"这个 bug 的形状。
   */
  cancelDeferredMount(): number {
    const dropped = this.scheduler?.cancel() ?? 0;
    this.deferredPending.clear();
    return dropped;
  }

  /** 还没挂载的段数（诊断与测试读它）。 */
  get pendingMounts(): number {
    return this.deferredPending.size;
  }

  private ensureScheduler(): MountScheduler {
    if (this.scheduler !== null) return this.scheduler;
    this.scheduler = createMountScheduler({
      mount: (segment) => this.mountPendingNow(segment.id),
      // 视口高度读不到（jsdom / 无窗口）时 `mount-scheduler` 一律按首屏处理 ⇒ 全同步挂载。
      viewportHeight: () => this.document.defaultView?.innerHeight ?? 0,
    });
    return this.scheduler;
  }

  /**
   * 把"排队中"的段升级成"翻译中"——请求真的进池了才升级。
   *
   * 只动当前处于排队态的宿主：已经出译文或已失败的段不能被一次迟到的"开始请求"
   * 倒回成占位文本（那会把用户正在读的内容抹掉，比不升级糟得多）。
   *
   * **发请求先把这一批的宿主挂上**（T2）：分批挂载意味着宿主可能还没挂，而请求回来了
   * `update()` 找不到落点就会把那句译文丢掉。一批最多十来段，同步挂它们不会造成长任务。
   */
  startFetching(segmentIds: string[]): void {
    for (const id of segmentIds) this.mountPendingNow(id);
    for (const id of segmentIds) {
      const host = this.hosts.get(id);
      if (host === undefined) continue;
      if (!host.shadowRoot?.querySelector('.jy-body')?.classList.contains('jy-queued')) continue;
      this.setContent(host, 'pending');
    }
  }

  update(segmentId: string, text: string): void {
    const host = this.hosts.get(segmentId);
    if (!host) return;
    // F1：真实链路是「先 mount('queued') 建宿主 → 后 update('done') 落地译文」，
    // 所以判定失败时宿主已经在了——这里撤回到翻译前，净结果与"从没改过"相同。
    if (this.fallbackIfTokensMismatch(segmentId, 'done', text)) return;
    // 重试成功：原文重新藏起来，让位给译文（失败时曾被放回来，见 fail）。
    this.setOriginalsHidden(segmentId, true);
    this.setContent(host, 'done', text);
  }

  /**
   * `canRetry === false` 用于**重试多少次都是同一个结果**的错误（缺 API Key、Key 无效）：
   * 只标注原因、不挂重试按钮。一个 200 段的页面否则会变成 200 个点了也没用的按钮，
   * 而用户真正该做的是去设置页填 Key（规格 §8：不重试，改为页面 toast + 弹窗红点）。
   *
   * 两种模式的失败都落在宿主上，所以**失败一定看得见**：仅译文模式下原文已经藏进
   * `display:none` 的 span，宿主就是这一页上唯一还能写字的地方（旧的就地替换实现在这里
   * 直接 `return`，用户既看不到原文、也看不到失败，还不能重试）。
   */
  fail(segmentId: string, message: string, canRetry = true): void {
    const host = this.hosts.get(segmentId);
    if (!host) return;
    // **失败时把原文放回来。** 仅译文模式下原文本来是藏着的，一旦整页失败（没填 Key、
    // 断网、限流），页面上就只剩一片红字——用户连想读的原文都看不见，得先按 Alt+W 才能读。
    // 那比"遮挡"更糟：遮挡只是多了一倍文字，这个是把内容整个拿走了。
    // 重试成功时 update() 会重新藏起来。
    this.setOriginalsHidden(segmentId, false);
    this.setContent(host, 'error', message, canRetry);
  }

  /** 仅译文模式下原文的显隐。双语模式没有这条记录，调用是空操作。 */
  private setOriginalsHidden(segmentId: string, hidden: boolean): void {
    const record = this.hiddenOriginals.get(segmentId);
    if (record === undefined) return;
    for (const span of record.spans) span.style.display = hidden ? 'none' : '';
  }

  /**
   * 仅译文模式：把原文**包起来藏掉**，而不是删掉它。
   *
   * 步骤（见 `hideOriginals`）：
   * 1. 把这一段的原文节点按「承载文字 / 不承载文字」分成两类：承载文字的**按原相对顺序**
   *    搬进隐藏 span（是搬移不是克隆：还原就是把它们搬回去），不承载文字的（svg / img /
   *    图标 / 纯空白）**留在原位、保持可见**；每一串连续被搬走的节点各用一个 span；
   * 2. span 站在它那一串节点原来的位置上，`<jy-translation>` 译文宿主**紧跟在第一个
   *    span 之后**——`[文字, svg]` 于是变成 `[隐藏容器, 宿主(译文), svg]`，图标仍在译文后面。
   *
   * 于是元素里**可见的只有译文和本来就没有文字的视觉节点**，被翻的原文节点一个都没销毁。
   * 为什么是包起来而不是替换掉：
   * - 行内标记（链接、图片、加粗）全留在 DOM 里，还原时不需要重建任何东西；
   * - 对任何元素都成立——表格单元格、列表项、弹性/网格布局的子元素都只需要往元素**内部**
   *   追加，不必像双语模式那样分情况判断该插到兄弟位置还是内部；
   * - 原文一个字符都没丢，所以失败态、还原、切回双语这三种回退都还有东西可用。
   */
  private mountTranslatedOnly(segment: ExtractedSegment, state: RenderState, text?: string): void {
    const existing = this.hosts.get(segment.id);
    if (existing !== undefined) {
      // 重新进入"进行中"（用户点了重试）时把原文重新藏起来。
      this.setOriginalsHidden(segment.id, true);
      this.setContent(existing, state, text);
      return;
    }

    const host = this.createHost(segment.id);
    this.hideOriginals(segment, host);

    // 标记原文已翻译：即使后续被重复采集，extractor 也会跳过它（与双语模式同一条规则）。
    // 松散文本段（`textRun`）的 element 是**容器**，绝不能标记：
    // 整棵子树被短路之后，容器里新追加的内容就再也不会被采集了（见 extractor 的 Fix 5 取舍）。
    if (segment.textRun !== true) segment.element.setAttribute('data-jy-translated', '1');
    this.hosts.set(segment.id, host);
    this.setContent(host, state, text);
  }

  /**
   * 把这一段的原文节点搬进隐藏 span，并把 span 与宿主放进元素里。
   *
   * 两种段落形态的节点集合取法不同，区别在于**这个元素是不是这一段的专属容器**：
   * - 整元素段落（`anchor.kind === 'auto'`）：元素里装的就是这一段，全部子节点都是候选；
   * - 松散文本段（`anchor.kind === 'before'`）：元素是**容器**，里面还有别的块级子元素各自成段
   *   （`<div>Intro<p>Body</p>Outro</div>`），整块搬走会把兄弟段落连同它们自己的译文一起藏掉。
   *   候选只取本段真正贡献了文字的那一串节点（见 `runNodes`）。
   *
   * 两类节点两种命运（判据复用 extractor 的 {@link carriesVisibleText}，不另写一份）：
   * - 承载文字的（非空白文本节点、`inlineText` 非空的元素）→ 搬进隐藏容器；
   * - 不承载任何文字的（`<svg>`、`<img>`、图标 `<i>`、纯空白文本节点、隐藏子树）
   *   → **留在原位、保持可见**。BUTTON 进采集后按钮是「文字 + 箭头 svg」的形态，
   *   连图标一起藏掉比不翻更难看。
   *
   * 每**一串连续**被搬走的节点用各自的一个 span，站在该串原来的位置上——留底节点把文字
   * 断成两串时（`An image <img> inside`），单容器跨着搬会打乱文本节点边界，逐字节还原
   * 就回不去原样了。宿主在整元素段落里紧跟**第一个** span；松散文本段仍按 `anchor`
   * 给出的落点插入——那正是"紧跟这段原文"的位置。
   */
  private hideOriginals(segment: ExtractedSegment, host: HTMLElement): void {
    const element = segment.element;
    const anchor = segment.anchor;
    const wholeElement = anchor.kind === 'auto';
    // 这一段有没有 token ⇒ 行内 `<code>` 算不算"承载文字"。算（分词）才会被搬进隐藏容器；
    // 不算就会留在原位可见——那正是 v0.1.0 把标识符甩到句末的形态。
    const tokenize = segment.tokens?.some((token) => token.kind !== 'link') ?? false;
    const nodes: Node[] = wholeElement
      ? Array.from(element.childNodes)
      : this.runNodes(element, anchor.node, tokenize);

    const styleOf = createStyleLookup();
    const groups: Node[][] = [];
    for (const node of nodes) {
      if (!carriesVisibleText(node, styleOf, tokenize)) continue;
      const current = groups[groups.length - 1];
      const last = current?.[current.length - 1];
      // 「连续」= 文档序上直接相邻；中间夹着留底节点就另起一个容器。
      if (current !== undefined && last !== undefined && node.previousSibling === last) current.push(node);
      else groups.push([node]);
    }

    const spans: HTMLElement[] = [];
    for (const group of groups) {
      const span = this.createOriginals();
      const first = group[0] as Node;
      // span 站在这一串第一个原文节点原来的位置上，还原时把子节点搬回"span 之前"就回到原位。
      if (first.parentNode === element) element.insertBefore(span, first);
      else element.append(span);
      span.append(...group);
      spans.push(span);
    }
    if (spans.length > 0) this.hiddenOriginals.set(segment.id, { element, spans, wholeElement });

    if (!wholeElement) {
      this.insertHostAtAnchor(segment, host);
      return;
    }
    // 宿主紧跟第一个隐藏容器：`[文字, svg]` → `[隐藏容器, 宿主(译文), svg]`，
    // 图标留在译文后面，阅读顺序自然。没有容器可跟（一段都没搬）才退回追加。
    const firstSpan = spans[0];
    if (firstSpan !== undefined && firstSpan.parentNode === element) element.insertBefore(host, firstSpan.nextSibling);
    else element.append(host);
  }

  /**
   * 松散文本段（`anchor.kind === 'before'`）自己那一串原文节点。
   *
   * 从锚点（本段之后的下一个节点）往前收，**只收采集端算进这一段的节点**：判据直接复用
   * 采集端的 `inlineText` —— 它对这个子元素返回空串就说明这个子元素没有为本段贡献任何文字
   * （被跳过的 `<code>` / 可编辑区域、隐藏元素、块级边界都是这样），到它就停。
   *
   * 这条判据同时挡住了最危险的一种错误：**把兄弟段落连它的译文一起藏掉**。凡是成段的元素
   * 都是块级边界（或内部含块级后代的透明包裹），`inlineText` 对它恒为空串。
   * 停早了只是这一小段仍显示原文（还能忍），停晚了就是整块内容凭空消失。
   */
  private runNodes(element: HTMLElement, anchorNode: Node | null, tokenize = false): Node[] {
    const nodes: Node[] = Array.from(element.childNodes);
    const end =
      anchorNode !== null && anchorNode.parentNode === element ? nodes.indexOf(anchorNode) : nodes.length;
    if (end <= 0) return [];

    const styleOf = createStyleLookup();
    let start = end;
    while (start > 0) {
      const node = nodes[start - 1];
      if (node === undefined) break;
      if (node.nodeType === Node.TEXT_NODE) {
        start -= 1;
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) break;
      const child = node as Element;
      // `<br>` 是硬换行也是段边界；插件自己的 span/宿主一律不碰。
      if (child.nodeName === 'BR' || child.hasAttribute('data-jy-root')) break;
      // 与 `hideOriginals` 复用同一份 `carriesVisibleText` 口径：行内代码、纯 SVG 公式、
      // 以及包裹行内公式的 `<em>`/`<span>` 都能在松散文本段里被一并收进隐藏容器。
      if (!carriesVisibleText(child, styleOf, tokenize)) break;
      start -= 1;
    }
    return nodes.slice(start, end);
  }

  /**
   * 松散文本段的宿主落点：容器内部、`anchor.node` 之前；node 为 null（或已不在容器里）
   * 就追加到末尾。与双语模式 `ensureHost` 里那一段同一条规则。
   */
  private insertHostAtAnchor(segment: ExtractedSegment, host: HTMLElement): void {
    const element = segment.element;
    const node = segment.anchor.kind === 'before' ? segment.anchor.node : null;
    if (node !== null && node.parentNode === element) element.insertBefore(host, node);
    else element.append(host);
  }

  /** 装原文的 span：内联 `display:none`，见 {@link ORIGINALS_ATTR} 的注释。 */
  private createOriginals(): HTMLElement {
    const span = this.document.createElement(ORIGINALS_TAG);
    span.setAttribute(ORIGINALS_ATTR, '');
    span.setAttribute('data-jy-root', '');
    span.style.display = 'none';
    return span;
  }

  private ensureHost(segment: ExtractedSegment): HTMLElement {
    const existing = this.hosts.get(segment.id);
    if (existing) return existing;

    const host = this.createHost(segment.id, 'bilingual');
    if (segment.anchor.kind === 'before') {
      // 松散文本段落：落点由采集端显式给出——容器内部、anchor.node 之前；node 为 null 就追加到末尾。
      // 容器里可能同时有好几段松散文本，只有显式落点才能保证译文与原文同序。
      const parent = segment.element;
      const before =
        segment.anchor.node !== null && segment.anchor.node.parentNode === parent ? segment.anchor.node : null;
      if (before !== null) parent.insertBefore(host, before);
      else parent.append(host);
    } else {
      // 整元素段落：按布局规则决定插到元素之后还是元素内部。
      const target = resolveInsertion(segment.element, segment);
      // 锚点必须真的还在算出来的父节点里，否则退回追加，别把节点插丢。
      const anchor = target.before !== null && target.before.parentNode === target.parent ? target.before : null;
      if (anchor !== null) target.parent.insertBefore(host, anchor);
      else target.parent.append(host);
    }

    // 标记原文已翻译：即使后续被重复采集，extractor 也会跳过它。
    // 松散文本段（`textRun`）的 element 是**容器**，绝不能标记：
    // 整棵子树被短路之后，容器里新追加的内容就再也不会被采集了（见 extractor 的 Fix 5 取舍）。
    if (segment.textRun !== true) segment.element.setAttribute('data-jy-translated', '1');
    this.hosts.set(segment.id, host);
    return host;
  }

  private createHost(segmentId: string, mode = this.mode): HTMLElement {
    const host = this.document.createElement(HOST_TAG);
    host.setAttribute('data-jy-root', '');
    host.setAttribute('data-jy-for', segmentId);

    const shadow = host.attachShadow({ mode: 'open' });
    // 双语模式要"看得出这是译文"，仅译文模式要"看不出这不是原文"——两套诉求相反，
    // 共用一份样式就会互相破坏（详见 styles.ts 里 TRANSLATION_INLINE_CSS 的注释）。
    const css = mode === 'translated-only' ? TRANSLATION_INLINE_CSS : TRANSLATION_CSS;
    // T2：优先用**共享**的构造式样式表（每个 document、每种模式只解析一次）。
    // 拿不到（jsdom / 老浏览器）就退回每个宿主一份 `<style>` —— 共享是优化，不是前提。
    const sheet = getSharedSheet(this.document, mode);
    if (sheet !== null && 'adoptedStyleSheets' in shadow) {
      // **同步**赋值：先挂宿主后补样式会出现一帧无样式译文，那正是 T2 要消掉的闪动。
      shadow.adoptedStyleSheets = [sheet];
    } else {
      const style = this.document.createElement('style');
      style.textContent = css;
      shadow.append(style);
    }
    const body = this.document.createElement('span');
    body.className = 'jy-body';
    shadow.append(body);
    return host;
  }

  /** 一律用 textContent 写入，杜绝引擎返回内容被当成 HTML 执行。 */
  private setContent(host: HTMLElement, state: RenderState, text?: string, canRetry = true): void {
    const body = host.shadowRoot?.querySelector('.jy-body');
    if (!body) return;

    // 错误态 / loading 态 / 重试态 / 重绘都会先清掉上一次 Light DOM 里的公式 slot 包装，
    // 否则会残留已不再显示的公式节点。
    clearMathSlots(host);
    body.textContent = '';
    body.className = 'jy-body';
    if (state === 'queued') {
      // 与 pending 同一套样式（只是占位文本不同），额外带一个类让人眼与测试都能分辨。
      body.classList.add('jy-pending', 'jy-queued');
      body.textContent = QUEUED_TEXT;
      return;
    }
    if (state === 'pending') {
      body.classList.add('jy-pending');
      body.textContent = PENDING_TEXT;
      return;
    }
    if (state === 'error') {
      body.classList.add('jy-error');
      body.textContent = text ?? '翻译失败';
      if (!canRetry) return;
      /**
       * 真正的空格文本节点，而不是只靠 CSS 的 `margin-left`：
       * 实测「接口限流，请稍后重试」+ 按钮「重试」在文本层面连成"重试重试"——
       * 复制走的就是这串文本、读屏逐字念出来、按钮被禁用样式压掉间距时直接在页面上
       * 贴成一团。两套译文样式（双语/仅译文）共用这条路径，所以补一次两边都好。
       * 不可重试的分支在上面就 return 了，不挂按钮也就不会多出这个空格。
       */
      body.append(this.document.createTextNode(' '));
      const button = this.document.createElement('button');
      button.className = 'jy-retry';
      button.type = 'button';
      button.textContent = '重试';
      button.addEventListener('click', () => {
        // 回调当场从宿主属性读 id，而不是捕获创建时的闭包变量：
        // 同一个宿主反复失败时，「重试的是哪一段」永远以当前 DOM 为准。
        const current = host.getAttribute('data-jy-for');
        if (current) this.onRetry?.(current);
      });
      body.append(button);
      return;
    }
    // 占位符还原（T1 成功路径）：译文里的 `{{n}}` 换回带样式的行内 token 节点。
    const segmentId = host.getAttribute('data-jy-for') ?? '';
    const tokens = this.tokenPlans.get(segmentId);
    if (tokens !== undefined) {
      const restored = renderTokenized(body, this.document, text ?? '', tokens, host);
      if (restored !== null) return;
      // F1 整段零改动（已拍板）：走到这里 = 译文里的占位符与送出去的对不上
      // （模型吞掉 / 改写 / 多给一个）。一个字都不写，直接返回——
      // 宿主本该已被 mount()/update() 撤掉，这里是第二道闸：绝不把占位符按字面显示给用户。
      this.tokenFallbackIds.add(segmentId);
      return;
    }
    body.textContent = text ?? '';
  }

  /**
   * 还原：**逐字节**回到翻译前的样子。
   *
   * 双语模式只要把宿主摘掉就算完；仅译文模式还要把藏起来的原文搬回原位——
   * 搬回去的是**同一批节点**（不是重建的副本），所以行内标记、属性、文本节点边界
   * 全都原样回来，`outerHTML` 与翻译前逐字节相同。
   */
  restore(): void {
    // 待挂载的一律先丢掉：留到下一个 rAF 会在还原之后又插一批宿主出来。
    this.cancelDeferredMount();
    for (const host of this.hosts.values()) host.remove();
    this.hosts.clear();
    this.tokenPlans.clear();
    this.tokenFallbackIds.clear();

    for (const { element, spans, wholeElement } of this.hiddenOriginals.values()) {
      // 页面在翻译之后重建过节点时，缓存的引用指向的是脱离文档的孤儿：
      // 往孤儿里写原文等于什么也没还原，活着的节点会一直显示译文。
      const live = this.resolveLive(element) ?? element;
      // 还挂在 live 里的容器（含"元素被整体移出文档"——那时它们的父节点仍然是它）
      // 直接逐个拆；元素被框架**换掉**时按下面两条兜底。
      let unwrapped = false;
      for (const span of spans) {
        if (span.parentNode === live) {
          this.unwrapOriginals(span);
          unwrapped = true;
        }
      }
      if (!unwrapped) {
        const stale = live.querySelector(`[${ORIGINALS_ATTR}]`);
        if (stale instanceof HTMLElement) {
          this.unwrapOriginals(stale);
        } else if (wholeElement && live !== element) {
          // 元素被框架整体换掉了：原文并没有丢——它就在容器里。整元素段落的容器装的就是
          // 这个元素承载文字的全部内容，所以可以整块搬进活着的那一个（与双语模式把快照写回
          // 活节点等价）。松散文本段不能这么干：它的父元素是容器，整块替换会把兄弟段落删掉。
          // 那种情况下只能清掉标记（原文留在已脱离文档的 span 里，不再可恢复）。
          const contents = spans.flatMap((span) => Array.from(span.childNodes));
          if (contents.length > 0) live.replaceChildren(...contents);
          for (const span of spans) span.remove();
        }
      }
      element.removeAttribute('data-jy-translated');
      if (live !== element) live.removeAttribute('data-jy-translated');
    }
    this.hiddenOriginals.clear();

    // 剩下的标记全部清掉：插件没留下的痕迹才算还原干净。
    // 这一步也负责把「框架重建过、带着旧标记的新节点」解锁，否则那些节点会被永久跳过。
    for (const element of Array.from(this.document.querySelectorAll('[data-jy-id], [data-jy-translated]'))) {
      element.removeAttribute('data-jy-id');
      element.removeAttribute('data-jy-translated');
    }
  }

  /** 把隐藏 span 的子节点按原顺序搬回它原来的位置（span 之前），然后删掉 span。 */
  private unwrapOriginals(span: HTMLElement): void {
    const parent = span.parentNode;
    if (parent === null) return;
    for (const node of Array.from(span.childNodes)) parent.insertBefore(node, span);
    span.remove();
  }

  /**
   * 页面在翻译之后重建过节点时，缓存的引用指向的是脱离文档的孤儿：
   * 往孤儿里写原文等于什么也没还原，活着的节点会一直显示译文。
   * 所以先确认节点还在文档里，不在就按 data-jy-id / data-jy-for 重新找。
   */
  private resolveLive(element: HTMLElement): HTMLElement | undefined {
    if (element.isConnected) return element;
    for (const attribute of ['data-jy-id', 'data-jy-for']) {
      const value = element.getAttribute(attribute);
      if (value === null) continue;
      const found = this.document.querySelector(`[${attribute}="${escapeAttributeValue(value)}"]`);
      if (found instanceof HTMLElement) return found;
    }
    return undefined;
  }
}
