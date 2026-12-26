import type { ExtractedSegment } from './extractor';

interface ViewportQueue {
  add(items: ExtractedSegment[]): Promise<void>;
  /** 在并发池真正取到槽位时调用，每个段落只能成功领取一次。 */
  claim(id: string): boolean;
}

function inViewport(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  if (typeof innerHeight !== 'number' || innerHeight <= 0) return false;
  if (typeof innerWidth !== 'number' || innerWidth <= 0) return false;
  const rect = element.getBoundingClientRect();
  // 无布局环境的全 0 空矩形不算进入视口。
  if (rect.top === 0 && rect.bottom === 0 && rect.left === 0 && rect.right === 0) return false;
  return rect.bottom >= 0 && rect.top <= innerHeight && rect.right >= 0 && rect.left <= innerWidth;
}

/**
 * 稳定划分：当前视口内的段落排在最前（保持组内文档顺序），其余段落紧随其后
 * （保持组内文档顺序），绝不丢弃任何段落。无布局环境下自然保持原始输入顺序。
 */
export function prioritizeByViewport(items: ExtractedSegment[]): ExtractedSegment[] {
  const inside: ExtractedSegment[] = [];
  const outside: ExtractedSegment[] = [];
  for (const segment of items) {
    if (inViewport(segment.element)) inside.push(segment);
    else outside.push(segment);
  }
  return [...inside, ...outside];
}

/**
 * 全量立即翻译队列：每段最多被 `run` 派发一次，`claim` 在并发池取槽位时确认领取。
 * 视口只决定排序优先级，不阻塞、不丢弃、不等待滚动。
 */
export function createViewportQueue(
  run: (items: ExtractedSegment[]) => Promise<void>,
  signal: AbortSignal,
): ViewportQueue {
  const seen = new Set<string>();
  const pending = new Set<string>();
  signal.addEventListener('abort', () => pending.clear(), { once: true });

  return {
    async add(items) {
      if (signal.aborted) return;
      const fresh: ExtractedSegment[] = [];
      for (const segment of items) {
        if (seen.has(segment.id)) continue;
        seen.add(segment.id);
        pending.add(segment.id);
        fresh.push(segment);
      }
      if (fresh.length === 0) return;
      await run(prioritizeByViewport(fresh));
    },
    claim(id) {
      if (signal.aborted) return false;
      if (!pending.has(id)) return false;
      pending.delete(id);
      return true;
    },
  };
}
