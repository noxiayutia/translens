import { describe, expect, it } from 'vitest';
import { decideAutoTranslate, type AutoTranslateInput } from '../../src/content/auto-translate';
import type { SiteRule } from '../../src/shared/settings';

/**
 * 判据的三个来源互相压制，顺序本身是语义的一部分。每一条优先级各钉一条：
 * 删掉 `auto-translate.ts` 里对应的那道闸，这里就会红。
 */
function input(overrides: Partial<AutoTranslateInput> = {}): AutoTranslateInput {
  return {
    hostname: 'example.com',
    rules: [],
    delaySeconds: 0,
    engineReady: true,
    ...overrides,
  };
}

const never: SiteRule = { pattern: 'example.com', action: 'never' };
const always: SiteRule = { pattern: 'example.com', action: 'translate' };

describe('decideAutoTranslate', () => {
  it('默认（没有规则、延时 0）不自动翻译', () => {
    expect(decideAutoTranslate(input())).toEqual({ run: false, reason: 'off' });
  });

  it('全局延时 > 0 且引擎可用 ⇒ 按秒换算成毫秒', () => {
    expect(decideAutoTranslate(input({ delaySeconds: 5 }))).toEqual({
      run: true,
      delayMs: 5000,
      reason: 'delay',
    });
  });

  it('站点规则「总是翻译」压过全局开关：延时 0 时是立刻', () => {
    expect(decideAutoTranslate(input({ rules: [always] }))).toEqual({
      run: true,
      delayMs: 0,
      reason: 'rule',
    });
  });

  it('站点规则「总是翻译」+ 全局延时 ⇒ 仍然等那几秒', () => {
    expect(decideAutoTranslate(input({ rules: [always], delaySeconds: 3 }))).toEqual({
      run: true,
      delayMs: 3000,
      reason: 'rule',
    });
  });

  it('「永不翻译」压过一切，包括全局延时与后面的规则', () => {
    expect(decideAutoTranslate(input({ rules: [never], delaySeconds: 5 }))).toEqual({
      run: false,
      reason: 'never',
    });
    // 首条命中定性：`[never, translate]` 仍然是 never。
    expect(decideAutoTranslate(input({ rules: [never, always], delaySeconds: 5 }))).toEqual({
      run: false,
      reason: 'never',
    });
  });

  it('「永不翻译」先于引擎检查：没配引擎也报 never，不报 no-engine', () => {
    expect(decideAutoTranslate(input({ rules: [never], delaySeconds: 5, engineReady: false }))).toEqual({
      run: false,
      reason: 'never',
    });
  });

  it('引擎没配好：延时与规则两条路都不动，而且原因说得清', () => {
    expect(decideAutoTranslate(input({ delaySeconds: 5, engineReady: false }))).toEqual({
      run: false,
      reason: 'no-engine',
    });
    expect(decideAutoTranslate(input({ rules: [always], engineReady: false }))).toEqual({
      run: false,
      reason: 'no-engine',
    });
  });

  it('其它作用域类规则（content-only / full-page）不触发自动翻译', () => {
    const scopeRule: SiteRule = { pattern: 'example.com', action: 'content-only' };
    expect(decideAutoTranslate(input({ rules: [scopeRule] }))).toEqual({ run: false, reason: 'off' });
  });

  it('延时的脏值落到"关"这一侧：NaN 与负数都不许开翻', () => {
    expect(decideAutoTranslate(input({ delaySeconds: Number.NaN }))).toEqual({ run: false, reason: 'off' });
    expect(decideAutoTranslate(input({ delaySeconds: -3 }))).toEqual({ run: false, reason: 'off' });
  });
});
