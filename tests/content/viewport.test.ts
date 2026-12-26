/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtractedSegment } from '../../src/content/extractor';
import { createViewportQueue, prioritizeByViewport } from '../../src/content/viewport';

function segment(id: string, element: HTMLElement = document.createElement('p')): ExtractedSegment {
  if (!element.isConnected) document.body.append(element);
  return { id, element, text: id, order: 0, anchor: { kind: 'auto' } };
}

function place(item: ExtractedSegment, top: number, left = 0, width = 100, height = 40): ExtractedSegment {
  vi.spyOn(item.element, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(left, top, width, height),
  );
  return item;
}

let controller: AbortController;

beforeEach(() => {
  vi.clearAllMocks();
  controller = new AbortController();
  vi.stubGlobal('innerHeight', 800);
  vi.stubGlobal('innerWidth', 1200);
});

afterEach(() => {
  controller.abort();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('全量视口队列', () => {
  it('存在 IntersectionObserver 时仍立即派发全部段落，包括远在屏外的段落', async () => {
    const io = vi.fn();
    vi.stubGlobal('IntersectionObserver', io);
    const run = vi.fn(async (_items: ExtractedSegment[]) => {});
    const queue = createViewportQueue(run, controller.signal);
    const first = place(segment('first'), 100);
    const farBelow = place(segment('far-below'), 3000);
    const above = place(segment('above'), -200);
    await queue.add([first, farBelow, above]);
    expect(io).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledExactlyOnceWith([first, farBelow, above]);
    expect(run.mock.calls[0][0]).toHaveLength(3);
  });

  it('prioritizeByViewport 将视口内段落排在最前，其余段落紧随其后且不丢弃', () => {
    const above = place(segment('above'), -120);
    const inView = place(segment('in-view'), 100);
    const below = place(segment('below'), 3000);
    const alsoInView = place(segment('also-in-view'), 400);
    const ordered = prioritizeByViewport([above, inView, below, alsoInView]);
    expect(ordered).toEqual([inView, alsoInView, above, below]);
    expect(ordered).toHaveLength(4);
  });

  it('createViewportQueue 按视口优先排序派发，屏外段落不丢失', async () => {
    const run = vi.fn(async (_items: ExtractedSegment[]) => {});
    const queue = createViewportQueue(run, controller.signal);
    const above = place(segment('above'), -120);
    const inView = place(segment('in-view'), 100);
    const below = place(segment('below'), 3000);
    await queue.add([above, inView, below]);
    expect(run).toHaveBeenCalledExactlyOnceWith([inView, above, below]);
  });

  it('无布局环境（全 0 DOMRect）保持原始输入顺序', async () => {
    const run = vi.fn(async (_items: ExtractedSegment[]) => {});
    const queue = createViewportQueue(run, controller.signal);
    const a = segment('a');
    const b = segment('b');
    const c = segment('c');
    expect(prioritizeByViewport([a, b, c])).toEqual([a, b, c]);
    await queue.add([a, b, c]);
    expect(run).toHaveBeenCalledExactlyOnceWith([a, b, c]);
  });

  it('innerHeight 无效时也保持原始输入顺序', () => {
    vi.stubGlobal('innerHeight', 0);
    const a = place(segment('a'), 100);
    const b = place(segment('b'), -500);
    expect(prioritizeByViewport([a, b])).toEqual([a, b]);
  });

  it('屏外段落同样可 claim，同一 id 只能成功领取一次', async () => {
    const run = vi.fn(async (_items: ExtractedSegment[]) => {});
    const queue = createViewportQueue(run, controller.signal);
    const offscreen = place(segment('offscreen'), 3000);
    await queue.add([offscreen]);
    expect(queue.claim(offscreen.id)).toBe(true);
    expect(queue.claim(offscreen.id)).toBe(false);
  });

  it('abort 后 claim 一律返回 false 且后续 add 不再调用 run', async () => {
    const run = vi.fn(async (_items: ExtractedSegment[]) => {});
    const queue = createViewportQueue(run, controller.signal);
    const item = place(segment('a'), 100);
    await queue.add([item]);
    controller.abort();
    expect(queue.claim(item.id)).toBe(false);
    await queue.add([place(segment('b'), 100)]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('同一批重复 add 的已见段落不会再次派发', async () => {
    const run = vi.fn(async (_items: ExtractedSegment[]) => {});
    const queue = createViewportQueue(run, controller.signal);
    const a = place(segment('a'), 100);
    const b = place(segment('b'), 3000);
    await queue.add([a]);
    await queue.add([a, b]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0]).toEqual([b]);
  });
});
