// src/shared/host-permission.ts

/**
 * 宿主权限的查询与申请（`permissions.contains` / `permissions.request`）。
 *
 * **今天的来源不是可选权限**：`optional_host_permissions` 已在 D2=(b) 整条删除，
 * `http://*` / `https://*` 这两个范围由静态 `content_scripts.matches` 提供——实测
 * `permissions.getAll().origins` 与 `contains()` 都按它作答（读数见
 * `docs/compliance/permission-snapshot.md` 的 ⑥）。于是今天：
 *
 * - {@link hasHostPermission} 恒为 `true`；
 * - {@link requestHostPermission} **走不到**（设置页只在 `contains()` 为假时才申请），
 *   真走到也不会弹框——那个范围已经授过了。
 *
 * 两个调用方共用这一个入口：**设置页**在保存的用户手势里申请（今天走不到，见上），
 * **引擎**在发请求前查询（今天恒放行，留着是为了收窄注入时不用改适配器）。
 *
 * 对扩展 API 的访问一律先看 `typeof chrome`：`src/engines` 必须能在**纯 Node** 里被直接
 * import 并单测（见 `tests/core/layering.test.ts` 的分层守卫），拿不到权限 API 时
 * 「无从判断」按已授权处理——能把引擎拖进扩展环境模拟里的写法才是真的越界。
 */

/** 权限 API 是否可用（设置页据此决定能不能申请，而不是把「没有 API」当成「被拒绝」）。 */
export function canQueryHostPermission(): boolean {
  return typeof chrome !== 'undefined' && chrome.permissions !== undefined;
}

/**
 * 把 Base URL 变成 Chrome 需要的 origin 匹配模式（`https://api.example.com/*`）。
 *
 * 解析失败返回 `undefined`：调用方必须**明确报错**，不能静默当成"已授权"或"不用管"——
 * 一个填错的地址最该得到的就是一句"这个地址不对"。
 */
export function originPattern(baseUrl: string): string | undefined {
  try {
    return `${new URL(baseUrl.trim()).origin}/*`;
  } catch {
    return undefined;
  }
}

/** 该 origin 是否已授权。没有权限 API 的环境（纯 Node 单测）返回 true，见文件头注释。 */
export async function hasHostPermission(pattern: string): Promise<boolean> {
  if (!canQueryHostPermission()) return true;
  return chrome.permissions.contains({ origins: [pattern] });
}

/**
 * 在**用户手势**里申请该 origin 的访问权限，返回用户是否同意。
 * 不是手势里调用时 Chrome 会直接抛错，由调用方兜住并如实告诉用户。
 */
export async function requestHostPermission(pattern: string): Promise<boolean> {
  if (!canQueryHostPermission()) return false;
  return chrome.permissions.request({ origins: [pattern] });
}
