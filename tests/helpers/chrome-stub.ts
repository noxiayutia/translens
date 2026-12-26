// tests/helpers/chrome-stub.ts
/**
 * 最小可用的 `chrome` 命名空间替身。
 *
 * service worker 在 **import 时**就注册各种监听器（`onMessage` / `onInstalled` /
 * `onCommand` / `contextMenus.onClicked`），所以替身必须在 import 之前装好——见
 * `tests/background/service-worker.test.ts`：先 `installChromeStub()`，再动态 import。
 *
 * 只实现被测代码真正用到的部分：
 * - `storage.local` / `storage.session`：两块**互相独立**的内存存储（真机上 session 是
 *   另一块只在会话内保留的区域，service worker 属于受信上下文，可以直接用）；
 * - `runtime.onInstalled` / `runtime.onMessage`、`commands.onCommand`、
 *   `contextMenus.*`、`tabs.query` / `tabs.sendMessage`：可注册、可手动触发；
 * - `runtime.sendMessage`：**内容脚本侧**的发送端，把消息交给已注册的 `onMessage`
 *   监听器并把响应回给调用方（见 {@link StubRuntime.sendMessage}）；
 * - `tabs.sendMessage`：**弹窗侧**的发送端，接收方由用例通过 {@link StubTabs.responder}
 *   扮演（内容脚本不注册在 `tabs` 上，替身无从自动接上）；
 * - `runtime.openOptionsPage`：只记调用次数（弹窗右上角的齿轮）。
 *
 * 存储 API 只覆盖 `core/cache.ts` 与 `shared/settings.ts` 用到的取法
 * （`null` / 字符串 / 字符串数组）；真机还接受对象形式的默认值，这里**不支持**，
 * 传进来会直接抛错而不是静默返回错结果。
 *
 * 与 `tests/helpers/memory-storage.ts` 的分工（两者不是重复实现）：那边的
 * `MemoryStorage` 只做**配额**语义（单条/总量上限、写入字节数统计），且只实现
 * `StorageArea`；这里做的是**命名空间**语义——两块互不相通的存储区、`chrome.*` 的
 * 可注册事件、`tabs` / `contextMenus` 的调用记录，都是 `chrome` 这个门面才有的东西。
 */

/** 事件替身：按注册顺序触发，并把每个监听器的返回值原样交回调用方（`onMessage` 要看它）。 */
export interface StubEvent<L extends (...args: any[]) => any> {
  addListener(listener: L): void;
  removeListener(listener: L): void;
  hasListener(listener: L): boolean;
  /** 当前已注册的监听器，按注册顺序 */
  listeners(): L[];
  emit(...args: Parameters<L>): Array<ReturnType<L>>;
}

function createEvent<L extends (...args: any[]) => any>(): StubEvent<L> {
  const registered: L[] = [];
  return {
    addListener(listener) {
      registered.push(listener);
    },
    removeListener(listener) {
      const index = registered.indexOf(listener);
      if (index >= 0) registered.splice(index, 1);
    },
    hasListener: (listener) => registered.includes(listener),
    listeners: () => [...registered],
    emit: (...args) => registered.map((listener) => listener(...args)),
  };
}

/** 内存存储区：`chrome.storage.local` / `chrome.storage.session` 的可测试替身。 */
export interface StubStorageArea {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  clear(): Promise<void>;
  /**
   * 全部键名。真机的 `chrome.storage` 没有这个方法，是 `shared/chrome-area.ts` 用
   * `get(null)` 取键名实现的；这里两条路都留着，替身既能当 `chrome.storage.*` 用，
   * 也能直接当 `core/cache.ts` 的 `StorageArea` 用。
   */
  keys(): Promise<string[]>;
  /**
   * `chrome.storage.local.getBytesInUse(null)` 的替身（T5：设置页显示"本地占用"）。
   *
   * 口径与宿主一致：值的 `JSON.stringify` 后按 UTF-8 计长，键名不计。`keys` 支持
   * `null`（全量）/ 单个键 / 键数组——设置页用的正是 `null`。
   */
  getBytesInUse(keys?: string | string[] | null): Promise<number>;
  /** 测试直读：当前全部键值的深拷贝快照 */
  snapshot(): Record<string, unknown>;
  size(): number;
}

function createStorageArea(): StubStorageArea {
  const data = new Map<string, unknown>();

  function snapshot(): Record<string, unknown> {
    return Object.fromEntries([...data.entries()].map(([key, value]) => [key, structuredClone(value)]));
  }

  return {
    async get(keys) {
      if (keys === null || keys === undefined) return snapshot();
      if (typeof keys !== 'string' && !Array.isArray(keys)) {
        throw new Error('chrome-stub 的 get 只支持 null / 字符串 / 字符串数组');
      }
      const out: Record<string, unknown> = {};
      for (const key of typeof keys === 'string' ? [keys] : keys) {
        if (data.has(key)) out[key] = structuredClone(data.get(key));
      }
      return out;
    },
    async set(items) {
      for (const [key, value] of Object.entries(items)) data.set(key, structuredClone(value));
    },
    async remove(keys) {
      for (const key of typeof keys === 'string' ? [keys] : keys) data.delete(key);
    },
    async clear() {
      data.clear();
    },
    async keys() {
      return [...data.keys()];
    },
    async getBytesInUse(keys) {
      const picked = keys === null || keys === undefined ? [...data.keys()] : typeof keys === 'string' ? [keys] : keys;
      let total = 0;
      for (const key of picked) {
        if (!data.has(key)) continue;
        // 与 `memory-storage.ts` 的字节口径一致：值序列化后按 UTF-8 计长。
        total += new TextEncoder().encode(JSON.stringify(data.get(key)) ?? '').length;
      }
      return total;
    },
    snapshot,
    size: () => data.size,
  };
}

/** 标签页替身；`id` 省略时按"没有可发送的接收方"处理。 */
export interface StubTab {
  id?: number;
  active?: boolean;
  currentWindow?: boolean;
  url?: string;
}

export interface SentTabMessage {
  tabId: number;
  message: unknown;
  /**
   * 第三参数（`{ frameId }`）。`undefined` = 广播给该标签页的**每一帧**。
   *
   * `all_frames: true` 之后这个字段就是路由本身：页面级消息必须带 `{ frameId: 0 }`，
   * 动作类消息必须**不带**（要广播）。断言"发了几条"看不出这个区别，只有记下来才看得出。
   */
  options?: { frameId?: number };
}

export interface StubTabs {
  onRemoved: StubEvent<(id: number) => void>;
  onUpdated: StubEvent<(id: number, info: { status?: string }) => void>;
  /** 下一次 `query` 返回的标签页，默认是一个 `id: 7` 的活动标签 */
  activeTabs: StubTab[];
  /**
   * `query` 收到的查询条件，按调用顺序。
   * `query` 不按条件过滤，只把 `activeTabs` 原样返回——"活动标签页"这个前提由
   * `activeTabs` 本身表达，条件是否传对只能靠断言这里。
   */
  queries: unknown[];
  /** 每次 `sendMessage` 的尝试（含下面被拒的那些），按调用顺序 */
  sent: SentTabMessage[];
  /** 置为 true 时 `sendMessage` 拒绝，模拟 chrome:// 等没有接收方的受限页面 */
  rejectSendMessage: boolean;
  /**
   * 标签页那一侧的接收方（真机上就是内容脚本的 `onMessage` 监听器）。未设置时
   * `sendMessage` 兑现为 `undefined`——只看"消息有没有发出去"的用例不需要它；
   * 弹窗要**按响应**渲染（`PageState`），由 `tests/popup` 决定回什么。
   */
  responder: ((tabId: number, message: unknown) => unknown) | null;
  /**
   * 每次 `create` 的参数，按调用顺序。设置页的「去浏览器设置」用它打开
   * `chrome://extensions/shortcuts`——真机上 `tabs.create` 不需要任何权限，
   * 替身同样只记录、不真开页面。
   */
  created: Array<{ url?: string }>;
  query(queryInfo: unknown): Promise<StubTab[]>;
  sendMessage(tabId: number, message: unknown, options?: { frameId?: number }): Promise<unknown>;
  create(props: { url?: string }): Promise<StubTab>;
}

export interface StubMenuCreateProps {
  id?: string;
  title?: string;
  contexts?: string[];
}

export interface StubMenuClickInfo {
  menuItemId: string;
  selectionText?: string;
  /**
   * 选区所在的帧（真机由浏览器给出，顶层帧是 0）。划词菜单按它定点投递——
   * 不带这个字段的用例走的是"顶层帧"那条路径。
   */
  frameId?: number;
}

export interface StubContextMenus {
  onClicked: StubEvent<(info: StubMenuClickInfo, tab?: StubTab) => void>;
  /** 当前已创建的菜单项；`removeAll` 会清空它 */
  created: StubMenuCreateProps[];
  /** `removeAll` 被调用的次数 */
  removeAllCalls: number;
  removeAll(callback?: () => void): void;
  create(props: StubMenuCreateProps): string;
  /** 手动触发一次菜单点击 */
  click(info: StubMenuClickInfo, tab?: StubTab): void;
}

/**
 * `chrome.permissions` 替身：可选宿主权限（manifest 的 `optional_host_permissions`）。
 *
 * 默认**什么都没授权**，与真机一致：Chrome 不会因为 manifest 里声明了就自动授权。
 * 需要授权的用例自己调 `grantedOrigins.add(...)`（模拟"以前已经点过允许"），
 * 或把 `approveRequests` 置为 false（模拟"这次点了拒绝"）。
 *
 * 这里存的是**整串匹配模式**（`https://api.example.com/*`）而不是裸 origin：被授权的
 * 对象就是它。替身不做通配匹配，免得把「申请的模式写错了」这种真实缺陷一起糊过去。
 */
export interface StubPermissions {
  /** 已授权的 origin 匹配模式 */
  grantedOrigins: Set<string>;
  /** 下一次 `request` 会不会被同意（真机上由用户在授权框里点「允许 / 拒绝」） */
  approveRequests: boolean;
  /** 每次 `request` 传进来的 origins，按调用顺序 */
  requests: string[][];
  contains(permissions: { origins?: string[] }): Promise<boolean>;
  request(permissions: { origins?: string[] }): Promise<boolean>;
}

function createPermissions(): StubPermissions {
  const permissions: StubPermissions = {
    grantedOrigins: new Set<string>(),
    approveRequests: true,
    requests: [],
    // 与真机一致：请求的每一个 origin 都已授权才算 contains 为真。
    async contains(asked) {
      const origins = asked.origins ?? [];
      return origins.length > 0 && origins.every((origin) => permissions.grantedOrigins.has(origin));
    },
    async request(asked) {
      const origins = asked.origins ?? [];
      permissions.requests.push([...origins]);
      if (!permissions.approveRequests) return false;
      for (const origin of origins) permissions.grantedOrigins.add(origin);
      return true;
    },
  };
  return permissions;
}

/** `onMessage` 的监听器签名（与 `@types/chrome` 一致）。 */
export type StubMessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response?: unknown) => void,
) => boolean | undefined;

/** 双向端口的一个端点（同时兼容 service worker 侧与内容脚本侧的用法）。 */
export interface StubPort {
  readonly name: string;
  readonly sender: unknown;
  readonly onMessage: StubEvent<(message: unknown) => void>;
  readonly onDisconnect: StubEvent<() => void>;
  /** 对端发过来的消息（按到达顺序）。 */
  readonly received: unknown[];
  readonly disconnected: boolean;
  /** 发给对端；端口已断开时与真机一样抛错。 */
  postMessage(message: unknown): void;
  /** 断开连接并触发对端的 `onDisconnect`。 */
  disconnect(): void;
}

interface LinkedPorts {
  server: StubPort;
  client: StubPort;
}

function createLinkedPorts(name: string, sender: unknown): LinkedPorts {
  interface Endpoint {
    onMessage: StubEvent<(message: unknown) => void>;
    onDisconnect: StubEvent<() => void>;
    received: unknown[];
    disconnected: boolean;
  }
  const endpoints: [Endpoint, Endpoint] = [
    {
      onMessage: createEvent<(message: unknown) => void>(),
      onDisconnect: createEvent<() => void>(),
      received: [],
      disconnected: false,
    },
    {
      onMessage: createEvent<(message: unknown) => void>(),
      onDisconnect: createEvent<() => void>(),
      received: [],
      disconnected: false,
    },
  ];
  const make = (selfIndex: 0 | 1, otherIndex: 0 | 1): StubPort => {
    const self = endpoints[selfIndex];
    const other = endpoints[otherIndex];
    return {
      name,
      sender,
      onMessage: self.onMessage,
      onDisconnect: self.onDisconnect,
      received: self.received,
      get disconnected() {
        return self.disconnected;
      },
      postMessage(message) {
        if (self.disconnected) throw new Error('Attempting to use a disconnected port object.');
        other.received.push(message);
        other.onMessage.emit(message);
      },
      disconnect() {
        if (self.disconnected) return;
        self.disconnected = true;
        if (other.disconnected) return;
        other.disconnected = true;
        other.onDisconnect.emit();
      },
    };
  };
  return { server: make(0, 1), client: make(1, 0) };
}

export interface MessageDispatch {
  /** 各监听器的返回值，按注册顺序（本插件只有一个） */
  returns: unknown[];
  /** 是否有监听器返回 true：消息通道保持打开，响应稍后到达 */
  keepChannelOpen: boolean;
  /** `sendResponse` 是否已被调用 */
  responded: boolean;
  /** 已收到的响应值（未响应时为 undefined） */
  value: unknown;
  /** 等到 `sendResponse` 被调用；超时抛错，避免测试静默挂起 */
  response(timeoutMs?: number): Promise<unknown>;
}

export interface StubRuntime {
  onInstalled: StubEvent<() => void>;
  onMessage: StubEvent<StubMessageListener>;
  /** service worker 侧监听的连接事件（`chrome.runtime.onConnect`）。 */
  onConnect: StubEvent<(port: StubPort) => void>;
  /**
   * 内容脚本侧发起一个端口连接：触发 `onConnect`，返回客户端端点。
   * 支持真机的 `{ name }` 形状，也支持直接传端口名与（可选的）sender 供测试指定标签页。
   */
  connect(
    nameOrInfo: string | { name?: string; frameId?: number; tab?: { id?: number } },
    sender?: unknown,
  ): StubPort;
  /** 已创建的服务端端口（按连接顺序），供只读取证的测试使用。 */
  ports: StubPort[];
  /**
   * 置为 true 后 `sendResponse` 会抛错，模拟**消息端口已经关闭**：内容脚本自己的
   * 超时、页面跳走、service worker 被回收，真机上都是这个异常
   * （"The message port closed before a response was received."）。
   */
  failSendResponse: boolean;
  /**
   * 内容脚本侧的 `chrome.runtime.sendMessage`：把消息交给已注册的 `onMessage`
   * 监听器（真机上就是 service worker 注册的那个），并按真机规则收响应——
   *
   * - 第一个同步调用 `sendResponse` 的监听器给出结果；
   * - 返回 `true` 的监听器表示"响应稍后到"，替身等它调用 `sendResponse`，超时则拒绝
   *   （真机同场景抛 "message channel closed"，测试里不该静默挂起）；
   * - **没有监听器**时按真机拒绝（"Receiving end does not exist"），也就是
   *   service worker 被回收、扩展刚更新过的那种失败。
   *
   * 监听器是在**调用时**同步触发的（promise 已经开始执行），所以调用方一 `await`
   * 就能拿到同步响应的结果，不必额外让出微任务。
   */
  sendMessage(message: unknown): Promise<unknown>;
  /** 置为 true 后 `sendMessage` 拒绝，模拟没有接收方（SW 未注册监听器） */
  noReceiver: boolean;
  /** 每次 `sendMessage` 送出的消息，按调用顺序 */
  sentMessages: unknown[];
  /** `openOptionsPage` 被调用的次数（弹窗右上角的齿轮）；真机上它打开设置页，替身只记账 */
  openOptionsPageCalls: number;
  openOptionsPage(): void;
  /** 触发 `onInstalled`（模拟安装 / 更新） */
  install(): void;
  /** 派发一条消息给全部 `onMessage` 监听器 */
  dispatchMessage(message: unknown, sender?: unknown): MessageDispatch;
}

export interface ChromeStub {
  storage: { local: StubStorageArea; session: StubStorageArea };
  runtime: StubRuntime;
  /** 可选宿主权限；默认什么都没授权（与真机一致），见 {@link StubPermissions} */
  permissions: StubPermissions;
  commands: {
    onCommand: StubEvent<(command: string, tab?: StubTab) => void>;
    /** 触发一次快捷键 */
    run(command: string): void;
  };
  contextMenus: StubContextMenus;
  tabs: StubTabs;
  /**
   * 清空两块存储与全部调用记录，**保留监听器**（监听器只在 import service worker 时
   * 注册一次，重新注册会让同一个消息被处理两遍）。
   */
  reset(): Promise<void>;
}

export const DEFAULT_ACTIVE_TAB: StubTab = { id: 7, active: true, currentWindow: true };

function createRuntime(): StubRuntime {
  const onInstalled = createEvent<() => void>();
  const onMessage = createEvent<StubMessageListener>();
  const onConnect = createEvent<(port: StubPort) => void>();


  /** `onMessage` 监听器的收发状态机；`dispatchMessage` 与 `sendMessage` 共用一份口径。 */
  function deliver(message: unknown, sender: unknown, failSendResponse: boolean): MessageDispatch {
    let responded = false;
    let value: unknown;
    let settle: ((response: unknown) => void) | undefined;
    const respondedPromise = new Promise<unknown>((resolve) => {
      settle = resolve;
    });
    const sendResponse = (response?: unknown): void => {
      // 真机上第二个 sendResponse 是空操作，这里也忽略后到的那个。
      if (responded) return;
      // 抛在置位之前：端口已经关了，这次响应根本没有送达。
      if (failSendResponse) {
        throw new Error('The message port closed before a response was received.');
      }
      responded = true;
      value = response;
      settle?.(response);
    };

    const returns = onMessage.emit(message, sender, sendResponse);
    return {
      returns,
      keepChannelOpen: returns.some((result) => result === true),
      get responded() {
        return responded;
      },
      get value() {
        return value;
      },
      response(timeoutMs = 1000) {
        if (responded) return Promise.resolve(value);
        return new Promise<unknown>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`sendResponse 在 ${timeoutMs}ms 内没有被调用`)),
            timeoutMs,
          );
          void respondedPromise.then((response) => {
            clearTimeout(timer);
            resolve(response);
          });
        });
      },
    };
  }

  const runtime: StubRuntime = {
    onInstalled,
    onMessage,
    onConnect,
    ports: [],
    connect(nameOrInfo, sender) {
      const name = typeof nameOrInfo === 'string' ? nameOrInfo : (nameOrInfo?.name ?? '');
      const info = typeof nameOrInfo === 'string' ? undefined : nameOrInfo;
      const actualSender =
        sender ?? (info?.tab ? { tab: info.tab } : { id: 'jinyi-test', tab: { id: DEFAULT_ACTIVE_TAB.id } });
      const link = createLinkedPorts(name, actualSender);

      runtime.ports.push(link.server);
      onConnect.emit(link.server);
      return link.client;
    },
    failSendResponse: false,
    noReceiver: false,
    sentMessages: [],
    openOptionsPageCalls: 0,
    openOptionsPage() {
      runtime.openOptionsPageCalls += 1;
    },
    install: () => void onInstalled.emit(),
    dispatchMessage: (message, sender = {}) => deliver(message, sender, runtime.failSendResponse),
    sendMessage(message) {
      runtime.sentMessages.push(message);
      // 消息**同步**送达监听器（真机上也是同步进 service worker 的事件循环），
      // 所以下面构造 promise 时就已经把监听器跑过一遍了。
      const dispatch = runtime.noReceiver
        ? undefined
        : deliver(message, { id: 'jinyi-test' }, runtime.failSendResponse);

      return new Promise<unknown>((resolve, reject) => {
        if (dispatch === undefined) {
          // 真机在没有接收方时的拒绝文案。
          reject(new Error('Could not establish connection. Receiving end does not exist.'));
          return;
        }
        if (dispatch.responded) {
          resolve(dispatch.value);
          return;
        }
        if (!dispatch.keepChannelOpen) {
          reject(new Error('The message port closed before a response was received.'));
          return;
        }
        void dispatch.response().then(resolve, reject);
      });
    },
  };
  return runtime;
}

function createContextMenus(): StubContextMenus {
  const onClicked = createEvent<(info: StubMenuClickInfo, tab?: StubTab) => void>();
  const menus: StubContextMenus = {
    onClicked,
    created: [],
    removeAllCalls: 0,
    removeAll(callback) {
      menus.removeAllCalls += 1;
      menus.created = [];
      callback?.();
    },
    create(props) {
      menus.created.push(props);
      return props.id ?? '';
    },
    click(info, tab) {
      void onClicked.emit(info, tab);
    },
  };
  return menus;
}

function createTabs(): StubTabs {
  const tabs: StubTabs = {
    onRemoved: createEvent(),
    onUpdated: createEvent(),
    activeTabs: [{ ...DEFAULT_ACTIVE_TAB }],
    queries: [],
    sent: [],
    rejectSendMessage: false,
    responder: null,
    created: [],
    async query(queryInfo) {
      tabs.queries.push(queryInfo);
      return tabs.activeTabs.map((tab) => ({ ...tab }));
    },
    async create(props) {
      tabs.created.push({ ...props });
      return { id: 99 };
    },
    async sendMessage(tabId, message, options) {
      tabs.sent.push({ tabId, message, ...(options === undefined ? {} : { options }) });
      if (tabs.rejectSendMessage) {
        // 真机在没有接收方（chrome://、未注入内容脚本的页面）时就是这个拒绝。
        throw new Error(`Could not establish connection. Receiving end does not exist.（tab ${tabId}）`);
      }
      // `responder` 返回 promise 时由 async 函数自动等它——弹窗在飞期间的禁用态要靠这个。
      return tabs.responder?.(tabId, message);
    },
  };
  return tabs;
}

export function createChromeStub(): ChromeStub {
  const local = createStorageArea();
  const session = createStorageArea();
  const tabs = createTabs();
  const contextMenus = createContextMenus();

  const stub: ChromeStub = {
    storage: { local, session },
    runtime: createRuntime(),
    permissions: createPermissions(),
    commands: {
      onCommand: createEvent<(command: string, tab?: StubTab) => void>(),
      run(command) {
        void stub.commands.onCommand.emit(command);
      },
    },
    contextMenus,
    tabs,
    async reset() {
      for (const port of stub.runtime.ports.splice(0)) port.disconnect();
      await Promise.all([local.clear(), session.clear()]);
      contextMenus.created = [];
      contextMenus.removeAllCalls = 0;
      tabs.activeTabs = [{ ...DEFAULT_ACTIVE_TAB }];
      tabs.queries = [];
      tabs.sent = [];
      tabs.created = [];
      tabs.rejectSendMessage = false;
      tabs.responder = null;
      stub.runtime.failSendResponse = false;
      stub.runtime.noReceiver = false;
      stub.runtime.sentMessages = [];
      stub.runtime.openOptionsPageCalls = 0;
      stub.permissions.grantedOrigins.clear();
      stub.permissions.approveRequests = true;
      stub.permissions.requests = [];
    },
  };
  return stub;
}

/** 装好替身并返回它；必须在 import 任何用到 `chrome` 的模块**之前**调用。 */
export function installChromeStub(): ChromeStub {
  const stub = createChromeStub();
  (globalThis as unknown as { chrome: ChromeStub }).chrome = stub;
  return stub;
}
