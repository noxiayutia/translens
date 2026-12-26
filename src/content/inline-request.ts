// src/content/inline-request.ts
import { setActionLabel, type TooltipButton, type TooltipContent } from './tooltip';

/**
 * 悬停/划词共用的完成态 UI 小工具。
 *
 * 复制、部分失败文案、意外拒绝文案都只有一份口径：两个入口的「复制」必须复制**完整**译文，
 * 且只有 done 才挂按钮；流式失败时不能把已经到达的部分译文抹掉，也不能伪装成 done。
 */

/**
 * 复制译文。分层守卫不管 src/content，这里用 `navigator` 是正当的：
 * 剪贴板是用户点「复制」这一动作的直接后果，没有别的通道可走。
 * 非安全上下文里 `navigator.clipboard` 根本不存在——如实降级成一条提示，不静默。
 *
 * 文案一律走 `setActionLabel`：按钮里还有图标，直接写 `button.textContent` 会把图标抹掉。
 */
export function copyTranslation(text: string, button: HTMLButtonElement): void {
  const clipboard = navigator.clipboard;
  if (clipboard === undefined) {
    setActionLabel(button, '复制不可用');
    return;
  }
  clipboard.writeText(text).then(
    () => {
      setActionLabel(button, '已复制');
    },
    () => {
      setActionLabel(button, '复制失败');
    },
  );
}

/** 完成态唯一的实心主按钮：复制完整译文。流式期间不挂它。 */
export function copyButton(text: string): TooltipButton {
  return {
    label: '复制',
    variant: 'primary',
    icon: 'copy',
    onClick: (button) => copyTranslation(text, button),
  };
}

/** 流式失败态内容：尚未出字时沿用原错误态；已有部分译文时保留主文本并把错误提示挂到下方。 */
export function inlineErrorContent(partial: string, message: string): TooltipContent {
  if (partial === '') return { text: message, state: 'error' };
  return { text: partial, notice: message, state: 'error' };
}

/** Promise 意外拒绝时的兜底文案（接线 bug 也不能变未处理拒绝）。 */
export function inlineThrowMessage(raw: unknown): string {
  return `翻译失败：${raw instanceof Error ? raw.message : String(raw)}`;
}
