/**
 * 页面级的翻译进度（「已译 n/m 段」）。
 *
 * 为什么要有它：一轮整页翻译在几百段的页面上要跑几十秒到几分钟，而页面上只有
 * 一片「翻译中…」/「排队中…」的占位文本——**没有任何一个数字告诉用户总共多少段、
 * 现在到哪儿了**。真机读数还证明了更糟的一层：标签页被节流到每分钟醒一次时，
 * 进度数字是唯一能看出"它在推进"的东西（`docs/qa/2026-09-23-p0-throttle-readings.md`）。
 *
 * 刻意**不带 `aria-live`**：每批落地都刷一次，一个 40 批的页面就是 40 次播报，
 * 屏幕阅读器会被它淹掉——而这一轮结束后结果本来就在正文里。
 * 它是一条给人眼看的进度，不是给读屏的状态公告。
 *
 * 与 toast / tooltip / renderer 一样挂 Shadow DOM：宿主页面的全局 CSS 进不来，
 * 进度条自己的样式也不会漏出去。宿主仍带 `data-jy-root`，采集端与观察者一票否决。
 */
import { getProgressSharedSheet, PROGRESS_CSS } from './styles';

const PROGRESS_ID = 'jy-progress';
const BOX_CLASS = 'jy-progress-box';

function host(document: Document): HTMLElement {
  const existing = document.getElementById(PROGRESS_ID);
  if (existing !== null) return existing;
  const element = document.createElement('div');
  element.id = PROGRESS_ID;
  // `data-jy-root` 让采集端与观察者对这一整棵子树一票否决（插件自己的浮层不能自增）。
  element.setAttribute('data-jy-root', '');
  const shadow = element.attachShadow({ mode: 'open' });
  // 与 renderer 一致：优先共享构造式样式表（每个 document 只解析一次），
  // 环境不支持时退回每个宿主一份 `<style>`——共享是优化，不是正确性的前提。
  const sheet = 'adoptedStyleSheets' in shadow ? getProgressSharedSheet(document) : null;
  if (sheet !== null) {
    shadow.adoptedStyleSheets = [sheet];
  } else {
    const style = document.createElement('style');
    style.textContent = PROGRESS_CSS;
    shadow.append(style);
  }
  const box = document.createElement('span');
  box.className = BOX_CLASS;
  // 文本节点在宿主创建时就位，之后每次更新只改它的 data——重复刷新复用同一个节点。
  box.append(document.createTextNode(''));
  shadow.append(box);
  document.documentElement.append(element);
  return element;
}

/** 显示或更新进度。
 *
 * **分子只算成功的那几段**：标签写的是「已译」，把失败的段算进分子就是文案与事实差一点
 * ——5 段失败时页面会写「已译 105/215 段」，而那 5 段其实没译出来。失败另起一段露出来，
 * 一个数都不少算，但每个数都只说它说得出口的事。`failed` 为 0 时不显示后半句（噪声）。
 */
export function showProgress(document: Document, done: number, total: number, failed = 0): void {
  const element = host(document);
  const box = element.shadowRoot?.querySelector<HTMLElement>(`.${BOX_CLASS}`);
  if (box) {
    const message =
      `已译 ${String(done)}/${String(total)} 段` + (failed > 0 ? ` · 失败 ${String(failed)}` : '');
    // 只写纯文本（文本节点的 data），绝不拼 HTML：与 textContent 同一条 XSS 防线，
    // 同时保证重复更新复用同一个内部文本节点。
    const text = box.firstChild;
    if (text !== null && text.nodeType === Node.TEXT_NODE) text.nodeValue = message;
    else box.textContent = message;
  }
  element.hidden = false;
}

export function clearProgress(document: Document): void {
  document.getElementById(PROGRESS_ID)?.remove();
}

/** 进度条的 id，测试与还原路径都按它找。 */
export const PROGRESS_ELEMENT_ID = PROGRESS_ID;

// Each round counts only its own candidates. A retry can move an id from failed to done.
export function createRoundProgress(document: Document, total: number) {
  const done = new Set<string>();
  const failed = new Set<string>();
  const render = () => showProgress(document, done.size, total, failed.size);
  render();
  return {
    skip(count: number): void {
      if (!count) return;
      total -= count;
      if (total > 0) render();
      else clearProgress(document);
    },
    update(items: readonly { id: string }[], successes: ReadonlySet<string>, failures: ReadonlySet<string>): void {
      for (const { id } of items) {
        if (successes.has(id)) done.add(id);
        if (failures.has(id)) failed.add(id);
        else failed.delete(id);
      }
      render();
    },
  };
}
