import { describe, expect, it } from 'vitest';
import { detectFrameRole, type FrameWindow } from '../../src/content/frame';

/**
 * 帧判定是 iframe 支持的**唯一分岔点**：判错的方向决定代价落在哪一侧。
 * 判成主帧 ⇒ 子帧里多一份进度条/提示/手势监听；判成子帧 ⇒ 整页没有状态、没有提示。
 * 所以这里除了两条正常路径，还要钉住"判不出来时倒向主帧"。
 */
describe('detectFrameRole', () => {
  it('top 指向自己 ⇒ 主帧', () => {
    const win: FrameWindow = {};
    win.top = win;
    expect(detectFrameRole(win)).toBe('top');
  });

  it('top 指向别的对象 ⇒ 子帧', () => {
    const win: FrameWindow = { top: {} };
    expect(detectFrameRole(win)).toBe('subframe');
  });

  it('没有窗口对象（测试环境 / 非 DOM 上下文）⇒ 主帧', () => {
    expect(detectFrameRole(undefined)).toBe('top');
  });

  it('读不到 top（沙箱里抛 SecurityError）⇒ 主帧，而不是把异常漏出去', () => {
    const win = {
      get top(): unknown {
        throw new Error('SecurityError');
      },
    };
    expect(() => detectFrameRole(win)).not.toThrow();
    expect(detectFrameRole(win)).toBe('top');
  });

  it('top 是 undefined（非常规宿主）⇒ 主帧', () => {
    expect(detectFrameRole({})).toBe('top');
  });
});
