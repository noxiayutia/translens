import { describe, expect, it } from 'vitest';
import { isStreamStart, type StreamStart } from '../../src/shared/messages';

describe('isStreamStart 对可选 context 的校验', () => {
  it('没有 context 的旧消息照常通过', () => {
    expect(isStreamStart({ type: 'start', text: 'Hello' })).toBe(true);
    const legacy: StreamStart = { type: 'start', text: 'Hello' };
    expect(legacy.context).toBeUndefined();
  });

  it('context 是字符串（含空串）时通过，由后台负责规范化与限长', () => {
    expect(isStreamStart({ type: 'start', text: 'fork', context: 'Click the fork button.' })).toBe(true);
    expect(isStreamStart({ type: 'start', text: 'fork', context: '' })).toBe(true);
    expect(isStreamStart({ type: 'start', text: 'fork', context: '   ' })).toBe(true);
  });

  it('context 不是字符串（数字/null/对象/数组）时拒绝', () => {
    const cases: unknown[] = [
      { type: 'start', text: 'fork', context: 7 },
      { type: 'start', text: 'fork', context: null },
      { type: 'start', text: 'fork', context: {} },
      { type: 'start', text: 'fork', context: ['Click the fork button.'] },
      { type: 'start', text: 'fork', context: true },
    ];
    for (const message of cases) expect([message, isStreamStart(message)]).toEqual([message, false]);
  });
});
