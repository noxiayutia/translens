// src/content/mount-scheduler.ts
//
// T2：**按文档序分批挂载宿主**。
//
// 问题（T2 原文）：`translatePage()` 在**第一批请求之前**同步挂全部宿主；500 段页面就是
// 500 次 `attachShadow` + 500 份 `<style>` + 一次隐藏原文的 DOM 搬移，全在用户按完 Alt+W
// 的同一个任务里 —— 这就是当前最明确的可观测卡顿源。
//
// 三条纪律：
// 1. **首屏同步，其余分片**。视口内 + 1 屏的段在阅读顺序的最前面，它们不挂载用户就会看到
//    "翻了一半"（仅译文模式下未挂载段仍显示原文）。这一批**同步**挂完，剩下的按
//    `requestAnimationFrame` 每帧 {@link MOUNT_CHUNK} 段推进 —— 帧之间浏览器能喘气，
//    长任务因此被切成一串短任务。
// 2. **严格按文档序**。不做"视口懒挂载"（`IntersectionObserver` 在滚动容器与无限滚动里
//    会漏），只做"文档序分片"：先来的先挂，用户向下滚动时它已经在那儿了。
// 3. **`cancel()` 是真的丢，不是延迟挂**。`restore()` 要的是"页面回到翻译前"，
//    把待挂载项留到下一个 rAF 会在还原之后又插一批宿主出来（验收 5 的那条"宿主 = 0"）。
import type { ExtractedSegment } from './extractor';

/** 每帧最多挂多少段。40 是"一帧预算内挂得完"的量，不是调出来的最优值。 */
export const MOUNT_CHUNK = 40;

/** 首屏的判定范围：**视口 + 1 屏**（`top <= 视口高 * 2`）。 */
export const FIRST_SCREEN_FACTOR = 2;

export interface MountSchedulerDeps {
  /** 真正挂载一段（由 `renderer` 提供）。 */
  mount(segment: ExtractedSegment): void;
  /** 排下一帧；默认 `requestAnimationFrame`（帧回调里拿到的是"下一帧"，不是宏任务）。 */
  schedule?(callback: () => void): number;
  cancelScheduled?(handle: number): void;
  /** 视口高度；默认读 `window.innerHeight`。返回 0 = 判定不了 ⇒ 一律不分片（全同步）。 */
  viewportHeight?(): number;
  /** 每帧段数；默认 {@link MOUNT_CHUNK}。 */
  chunkSize?: number;
}

export interface MountScheduler {
  /** 排入一段：首屏内**同步**挂载，其余进队列等下一帧。 */
  add(segment: ExtractedSegment): void;
  /** 把这一段从队列里摘掉（已经提前挂上了，或这一段作废了）。 */
  remove(segment: ExtractedSegment): void;
  /** **同步**挂载队列里剩下的一切，返回本次挂载的段数。 */
  flush(): number;
  /** 丢弃队列里剩下的一切，返回丢弃的段数（一个都不会被挂载）。 */
  cancel(): number;
  /** 队列里还没挂载的段数。 */
  pending(): number;
}

/**
 * 这一段在不在"首屏"（视口 + 1 屏）。
 *
 * 判定不了（没有窗口、读不到高度、元素不在文档里）时返回 **true** —— 判不了就当首屏，
 * 同步挂上：漏挂会让用户看到原文，多挂只是没省到。这个方向是**安全的一侧**。
 */
function inFirstScreen(segment: ExtractedSegment, viewportHeight: () => number): boolean {
  const height = viewportHeight();
  if (height <= 0) return true;
  const rect = segment.element.getBoundingClientRect();
  // 元素已经脱离文档（getBoundingClientRect 全 0 且不在文档里）：按"首屏"处理，立刻挂。
  if (!segment.element.isConnected) return true;
  return rect.top <= height * FIRST_SCREEN_FACTOR && rect.bottom >= -height;
}

export function createMountScheduler(deps: MountSchedulerDeps): MountScheduler {
  const chunk = deps.chunkSize ?? MOUNT_CHUNK;
  const schedule =
    deps.schedule ??
    ((callback: () => void): number =>
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => callback())
        : (setTimeout(callback, 16) as unknown as number));
  const cancelScheduled =
    deps.cancelScheduled ??
    ((handle: number): void => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle);
      else clearTimeout(handle);
    });
  const viewportHeight = deps.viewportHeight ?? ((): number => globalThis.innerHeight ?? 0);

  /** 待挂载队列，按**文档序**（`add` 的顺序）。 */
  const queue: ExtractedSegment[] = [];
  let frame: number | null = null;

  function pump(): void {
    frame = null;
    const batch = queue.splice(0, chunk);
    for (const segment of batch) deps.mount(segment);
    // 还有剩的 ⇒ 再排一帧。递归而不是一次跑完：每帧只做 `chunk` 段，把长任务切碎。
    if (queue.length > 0) frame = schedule(pump);
  }

  function ensureScheduled(): void {
    if (frame !== null) return;
    frame = schedule(pump);
  }

  return {
    add(segment) {
      if (inFirstScreen(segment, viewportHeight)) {
        deps.mount(segment);
        return;
      }
      queue.push(segment);
      ensureScheduled();
    },
    remove(segment) {
      const at = queue.indexOf(segment);
      if (at >= 0) queue.splice(at, 1);
      if (queue.length === 0 && frame !== null) {
        cancelScheduled(frame);
        frame = null;
      }
    },
    flush() {
      if (frame !== null) {
        cancelScheduled(frame);
        frame = null;
      }
      const rest = queue.splice(0, queue.length);
      for (const segment of rest) deps.mount(segment);
      return rest.length;
    },
    cancel() {
      if (frame !== null) {
        cancelScheduled(frame);
        frame = null;
      }
      const dropped = queue.length;
      queue.length = 0;
      return dropped;
    },
    pending() {
      return queue.length;
    },
  };
}
