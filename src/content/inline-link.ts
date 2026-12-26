/** 允许包译文链接的协议——来自页面的 href 一律过白名单，绝不放行可执行协议。 */
const ALLOWED_HREF_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/** 相对协议前缀：`//` 与反斜杠族（`\` 对特殊协议等同 `/`，浏览器按 `//` 解析）。 */
const PROTOCOL_RELATIVE = /^[\\/][\\/]/;

/**
 * 校验来自页面的 href：解析成功后**只认协议白名单**，返回绝对化后的安全 href；
 * 一切不合规（`javascript:` / `data:` / `vbscript:` / 自定义协议 / 相对协议
 * `//host` 与其反斜杠变体 / 解析失败）返回 null，由调用方降级为纯文本译文——
 * 不抛错、不"清洗"后保留、也不留一个不带 href 的空壳 `<a>`。
 *
 * 相对协议先按原始字符串拦：`new URL('//x/y', base)` 会把它升级成页面协议。
 */
export function resolveSafeHref(raw: string | null, baseURI: string): string | null {
  if (raw === null) return null;
  const trimmed = raw.replace(/[\t\n\r]/g, '').trim();
  if (trimmed === '') return null;
  if (PROTOCOL_RELATIVE.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed, baseURI);
  } catch {
    return null;
  }
  return ALLOWED_HREF_PROTOCOLS.has(url.protocol) ? url.href : null;
}

/** 仅在本地保存目标和样式，翻译请求和缓存只看见编号与可见文字。 */
export function snapshotLink(element: Element) {
  if (element.nodeName !== 'A') return undefined;
  const href = resolveSafeHref(element.getAttribute('href'), element.baseURI);
  if (href === null) return undefined;
  const anchor = element as HTMLAnchorElement;
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  // 例如 README 里的 designway.md/logo。网址和邮箱本身不应被译成另一个地址。
  const label = anchor.childElementCount === 0 ? anchor.textContent.trim() : '';
  const address = href.replace(/^(?:https?:\/\/|mailto:)/i, '');
  const fixedLabel = label && (label === href || label === address || label + '/' === address) ? label : undefined;
  return {
    href,
    fixedLabel,
    target: anchor.target,
    rel: anchor.rel,
    download: anchor.getAttribute('download'),
    referrerPolicy: anchor.referrerPolicy,
    color: style?.color,
    decoration: style?.textDecorationLine,
  };
}

export type InlineLink = NonNullable<ReturnType<typeof snapshotLink>>;

// GitHub 等 Markdown 页面会给实际 id 加 user-content- 前缀，目录仍写短片段。
// Shadow DOM 外的委托事件可能看不到链接。保留浏览器的导航与历史记录，
// 仅在原地址确实生效且没有原生目标时，补上前缀目标的滚动。
function scrollToPrefixedFragment(event: MouseEvent): void {
  const anchor = event.currentTarget as HTMLAnchorElement;
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
      anchor.hasAttribute('download') || (anchor.target && anchor.target !== '_self')) return;
  const doc = anchor.ownerDocument;
  const fragment = anchor.hash.slice(1);
  if (!fragment) return;
  let id: string;
  try {
    id = decodeURIComponent(fragment);
  } catch {
    return;
  }
  if (doc.getElementById(id) || doc.getElementsByName(id).length > 0) return;
  const target = doc.getElementById('user-content-' + id);
  if (!target) return;
  // 首个动画帧可能仍是上一个 URL，等页面的异步路由先完成。
  doc.defaultView?.setTimeout(() => {
    // 单页应用可能 preventDefault 后自行更新地址，甚至仍滚向上一次的片段。
    // 以点击后的实际 URL 为准，未导航或已切到别处时不干预。
    if (!target.isConnected || doc.location.href !== anchor.href) return;
    const top = target.getBoundingClientRect().top;
    // 用视口中部避开页面固定的顶部导航。
    if (top < 0 || top >= doc.documentElement.clientHeight / 4) target.scrollIntoView({ block: 'center' });
  }, 100);
}

export function createInlineLink(doc: Document, plan: InlineLink): HTMLAnchorElement {
  const anchor = doc.createElement('a');
  anchor.href = plan.href;
  if (plan.target) anchor.target = plan.target;
  if (plan.rel) anchor.rel = plan.rel;
  if (plan.download !== null) anchor.download = plan.download;
  if (plan.referrerPolicy) anchor.referrerPolicy = plan.referrerPolicy;
  if (plan.color) anchor.style.color = plan.color;
  if (plan.decoration) anchor.style.textDecorationLine = plan.decoration;
  if (anchor.hash) anchor.addEventListener('click', scrollToPrefixedFragment);
  return anchor;
}
