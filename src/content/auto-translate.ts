// src/content/auto-translate.ts
import { matchSiteRule } from '../core/site-rules';
import type { SiteRule } from '../shared/settings';

/**
 * 「这一页要不要自动开翻」——纯函数，输入全部由调用方给。
 *
 * 为什么值得单独一个模块：判据有三个来源（站点规则、全局延时、引擎是否配好），
 * 而它们**互相压制的顺序**是有语义的（`never` 最硬、规则压过延时、没引擎谁都不许动）。
 * 这层顺序如果写在内容脚本的启动路径里，只能靠"打开页面看有没有翻"来验证；
 * 抽成纯函数之后，每一条优先级都能被一条断言钉住。
 *
 * 两个刻意的取舍：
 *
 * 1. **`never` 先于引擎检查**：一个"永不翻译"的站点，用户根本不关心引擎配没配好——
 *    返回 `no-engine` 会让诊断说错话。
 * 2. **没引擎时 `run: false`，而不是"照常跑、失败了再说"**：自动翻译会在**每个**页面
 *    打开时触发一次，没配引擎就等于每页弹一条错误。宁可什么都不做——用户手动按键时
 *    那条路会如实报错，那时他正在等一个结果。
 */

export type AutoTranslateReason = 'rule' | 'delay' | 'never' | 'off' | 'no-engine';

export type AutoTranslateDecision =
  | { run: true; delayMs: number; reason: 'rule' | 'delay' }
  | { run: false; reason: Exclude<AutoTranslateReason, 'rule' | 'delay'> };

export interface AutoTranslateInput {
  /** 当前文档的主机名（主帧自己的地址）。 */
  hostname: string;
  /** 站点规则，顺序即优先级（首条命中定性，见 `core/site-rules.ts`）。 */
  rules: readonly SiteRule[];
  /** `Settings.autoTranslateDelay`：0 = 关闭，>0 = 延迟秒数。 */
  delaySeconds: number;
  /** 调用方按投影版设置判出来的"看起来配好了"。真正的判据仍在后台。 */
  engineReady: boolean;
}

export function decideAutoTranslate(input: AutoTranslateInput): AutoTranslateDecision {
  const rule = matchSiteRule(input.rules, input.hostname);
  // 首条命中定性：`never` 压过一切，包括"总是翻译"的下一条规则。
  if (rule?.action === 'never') return { run: false, reason: 'never' };

  const forced = rule?.action === 'translate';
  // 规则要求"总是翻译"时，全局延时开关不再是否决项——它只决定**等多久**。
  // 用 `!(x > 0)` 而不是 `x === 0`：NaN 与负数都该落到"关"这一侧。
  if (!forced && !(input.delaySeconds > 0)) return { run: false, reason: 'off' };

  if (!input.engineReady) return { run: false, reason: 'no-engine' };

  // 规则命中的站，延时取 0 时是"立刻"；全局开关那一支必然 >0（上面那道闸）。
  const seconds = Number.isFinite(input.delaySeconds) ? Math.max(0, input.delaySeconds) : 0;
  return { run: true, delayMs: Math.round(seconds * 1000), reason: forced ? 'rule' : 'delay' };
}
