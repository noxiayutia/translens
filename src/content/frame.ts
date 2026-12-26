// src/content/frame.ts

/**
 * 这一份内容脚本跑在主帧还是子帧里。
 *
 * 为什么要分：`all_frames: true` 之后每个 iframe 都会加载这份脚本，但**页面级的东西只能有
 * 一份**——状态回执、进度条、提示气泡、诊断模式、悬停/划词的手势监听。子帧里再冒一份，
 * 用户看到的就是"一个 300×250 的小框里也有一条进度条"，而弹窗问状态时还可能问到某个广告
 * iframe 的 `{translated: false, total: 0}`。
 *
 * 判定只比较 `top` 的**引用**，不读它的任何属性：跨域 iframe 里读 `top.location` 会抛
 * `SecurityError`，读 `top` 本身不会。判不出来（没有 `top`、访问抛错）一律按**主帧**处理
 * ——那个方向错只会多一份 UI（用户看得见、能反馈），反过来会让整页没有状态、没有提示。
 */

export type FrameRole = 'top' | 'subframe';

/** 只取判定需要的那一个字段：真窗口与测试替身都能满足，不必伪造整个 Window。 */
export interface FrameWindow {
  top?: unknown;
}

export function detectFrameRole(win: FrameWindow | undefined): FrameRole {
  if (win === undefined) return 'top';
  let top: unknown;
  try {
    top = win.top;
  } catch {
    // 某些沙箱里连读 `top` 都会抛；判不了就当主帧（见文件头）。
    return 'top';
  }
  if (top === undefined) return 'top';
  return top === win ? 'top' : 'subframe';
}
