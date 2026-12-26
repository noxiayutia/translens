// src/options/sections/advanced.ts
//
// 高级：两个**改变采集/送翻内容**的开关，加一个自动翻译的延时。
//
// 1. **只翻正文**（T4，默认开）：把采集根从 `document.body` 换成识别出来的正文容器。
//    判不出来时退回整页（保守优先，见 `core/main-content.ts`）。
// 1.5 **跳过导航与页脚**（P2，默认开）：整页模式下跳过导航 / 页脚 / 侧边栏 / 顶层横幅。
// 2. **行内代码占位符**（T1，默认开）：句子里的 `<code>` / `<kbd>` / `<samp>` 要不要以
//    占位符 `{{n}}` 进送翻文本。关掉**逐字回到 0.1.0 的行为**。
// 3. **自动翻译**（秒，0 = 关）：页面打开后等这么多秒自动翻。判据（站点规则、引擎是否
//    配好）在 `content/auto-translate.ts`，这里只管那一格数字。
//
// 与 `shortcuts.ts` 的两个开关不同的地方：那两个开关改的是"页面挂不挂监听器"，保存后必须
// 广播给已打开的标签；这三项改的是"下一次采集从哪里开始、送什么出去、什么时候自己开始"，
// **不广播**——已经翻好的页面不会因为存储变了而重采（广播了也没人重翻，反而让用户以为即时生效）。
import type { Settings } from '../../shared/settings';
import type { Section, SectionContext } from '../section';

const mainContentSwitch = document.getElementById('main-content-only') as HTMLInputElement;
const skipPageChromeSwitch = document.getElementById('skip-page-chrome') as HTMLInputElement;
const tokenSwitch = document.getElementById('inline-token-enabled') as HTMLInputElement;
const autoDelayInput = document.getElementById('auto-translate-delay') as HTMLInputElement;
const status = document.getElementById('advanced-status') as HTMLElement;

/**
 * 上一次**确认写入成功**的那一档。写失败时把开关拨回它——停在用户刚拨的那一档等于界面撒谎
 * （理由与取舍见 `sections/shortcuts.ts` 里同名那段注释，这里不重复一份）。
 *
 * 两个开关各留一份而不是共用一份：一次只改一个开关，回滚只该动那一个。
 */
let appliedMainContentOnly: boolean | null = null;
let appliedSkipPageChrome: boolean | null = null;
let appliedInlineToken: boolean | null = null;
let appliedAutoDelay: number | null = null;

export const advancedSection: Section = {
  id: 'advanced',
  title: '高级',
  // 别名必须只命中本区块（守卫见 `tests/options/search.test.ts`）：「高级」这个通用词
  // 会出现在缓存区块的折叠标题里，所以别名取"用户真正会搜的那几个说法"。
  // 「正文」是 T4 新增的：全仓设置页里它只出现在本区块的标签与说明上（`options.html`
  // 另一处「正文段落常见」在 `.hint` 里，而 `.hint` 按设计不进索引）。
  aliases: ['行内代码', '占位符', '标识符', 'token', '正文', '主内容', '页脚', '侧边栏', '导航'],

  bind(ctx: SectionContext): void {
    mainContentSwitch.addEventListener('change', () => {
      void (async () => {
        const next = mainContentSwitch.checked;
        const ok = await ctx.save(
          status,
          '保存「只翻正文」失败',
          { mainContentOnly: next } as Partial<Settings>,
          '已保存；下一次翻译生效',
        );
        if (!ok) {
          // `appliedMainContentOnly` 为 null（设置从没读出来过）时回落到 false：与行内 token
          // 那条同一条取舍——这一档**没有任何东西确认过**，"拨回 false"至少是"未确认"的样子，
          // 而回落成 true 会宣称"恢复到了开启"。
          mainContentSwitch.checked = appliedMainContentOnly ?? false;
          return;
        }
        appliedMainContentOnly = next;
      })();
    });

    skipPageChromeSwitch.addEventListener('change', () => {
      void (async () => {
        const next = skipPageChromeSwitch.checked;
        const ok = await ctx.save(
          status,
          '保存「跳过导航与页脚」失败',
          { skipPageChrome: next } as Partial<Settings>,
          '已保存；下一次翻译生效',
        );
        if (!ok) {
          skipPageChromeSwitch.checked = appliedSkipPageChrome ?? false;
          return;
        }
        appliedSkipPageChrome = next;
      })();
    });

    tokenSwitch.addEventListener('change', () => {
      void (async () => {
        const next = tokenSwitch.checked;
        const ok = await ctx.save(status, '保存行内代码开关失败', { inlineTokenEnabled: next } as Partial<Settings>, '已保存；下一次翻译生效');
        if (!ok) {
          // `applied` 为 null（设置从没读出来过）时回落到 false：与 `shortcuts.ts` 同一条
          // 取舍——`true` 会宣称"恢复到了开启"，而这条路径上没有任何东西确认过开启。
          tokenSwitch.checked = appliedInlineToken ?? false;
          return;
        }
        appliedInlineToken = next;
      })();
    });

    /**
     * 自动翻译的延时（秒）。0 = 关闭。
     *
     * 夹紧在 0–60（与 `mergeSettings` 的 `clampInt` 同一边界），并且**立刻把夹紧后的值写回
     * 输入框**：用户敲 999 时看到的是 60，而不是一个存进去变成 60、界面还显示 999 的假象。
     * 空串/非数字按 0 处理（关掉），这也是"清空即关闭"的直觉。
     */
    autoDelayInput.addEventListener('change', () => {
      void (async () => {
        const parsed = Number.parseInt(autoDelayInput.value, 10);
        const next = Number.isFinite(parsed) ? Math.min(60, Math.max(0, parsed)) : 0;
        autoDelayInput.value = String(next);
        const ok = await ctx.save(
          status,
          '保存自动翻译失败',
          { autoTranslateDelay: next } as Partial<Settings>,
          next === 0 ? '已关闭自动翻译' : `已保存；新打开的页面会在 ${String(next)} 秒后自动翻译`,
        );
        if (!ok) {
          autoDelayInput.value = String(appliedAutoDelay ?? 0);
          return;
        }
        appliedAutoDelay = next;
      })();
    });
  },

  mount(ctx: SectionContext): void {
    const current = ctx.settings();
    if (current === null) return;
    mainContentSwitch.checked = current.mainContentOnly;
    appliedMainContentOnly = current.mainContentOnly;
    skipPageChromeSwitch.checked = current.skipPageChrome;
    appliedSkipPageChrome = current.skipPageChrome;
    tokenSwitch.checked = current.inlineTokenEnabled;
    appliedInlineToken = current.inlineTokenEnabled;
    autoDelayInput.value = String(current.autoTranslateDelay);
    appliedAutoDelay = current.autoTranslateDelay;
  },
};
