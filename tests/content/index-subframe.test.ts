/**
 * @vitest-environment jsdom
 *
 * 子帧里的内容脚本**只做一件事**：被要求时翻译自己那份文档。
 *
 * `all_frames: true` 之后每个 iframe 都会加载这份脚本，而页面级的东西（状态回执、当页
 * 作用域、悬停/划词开关、`TOGGLE_PAGE` 的方向决策）只能有一份——它们都由主帧回答，
 * 子帧多答一次就会让弹窗拿到一个随机帧的读数，或者与主帧的方向分道。
 *
 * 这里钉的就是那几条"不接管"：删掉 `index.ts` 里那道帧守卫，下面每一条都会红。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installChromeStub, type ChromeStub } from '../helpers/chrome-stub';
import { MSG } from '../../src/shared/messages';

type MessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response?: unknown) => void,
) => boolean | undefined;

let stub: ChromeStub;
let originalTop: PropertyDescriptor | undefined;

beforeEach(() => {
  document.body.innerHTML = '';
  vi.resetModules();
  stub = installChromeStub();
  originalTop = Object.getOwnPropertyDescriptor(window, 'top');
});

afterEach(() => {
  // 还原 jsdom 原生的 `top`（它可能是原型上的 getter，也可能本来就是自有属性）。
  if (originalTop === undefined) delete (window as unknown as { top?: unknown }).top;
  else Object.defineProperty(window, 'top', originalTop);
});

/** 把这一份模块当成"跑在 iframe 里"加载：`top` 指向另一个对象，模块加载时读它一次。 */
async function loadAsSubframe(): Promise<MessageListener> {
  Object.defineProperty(window, 'top', { value: {}, configurable: true, writable: true });
  await import('../../src/content/index');
  const listener = stub.runtime.onMessage.listeners()[0];
  if (listener === undefined) throw new Error('内容脚本没有注册 onMessage 监听器');
  return listener;
}

describe('内容脚本在子帧里：页面级消息一律不接管', () => {
  it.each([MSG.GET_PAGE_STATE, MSG.SET_PAGE_SCOPE, MSG.APPLY_SETTINGS, MSG.TOGGLE_PAGE])(
    '%s 既不应答也不占用通道',
    async (type) => {
      const listener = await loadAsSubframe();
      let responded = false;

      const returned = listener({ type, payload: { mainContentOnly: true } }, {}, () => {
        responded = true;
      });

      // `false` = 没人处理，与"没有内容脚本"同一条路径：弹窗会退回自己的设置读数。
      expect(returned).toBe(false);
      expect(responded).toBe(false);
    },
  );

  it('子帧不武装悬停/划词的手势监听', async () => {
    const addListener = vi.spyOn(window, 'addEventListener');
    await loadAsSubframe();

    const armed = addListener.mock.calls.filter(([type]) => type === 'pointerdown' || type === 'keydown');
    expect(armed).toHaveLength(0);
    addListener.mockRestore();
  });

  it('TRANSLATE_PAGE 照常接管：子帧翻的是自己那份文档', async () => {
    const listener = await loadAsSubframe();
    const returned = listener({ type: MSG.TRANSLATE_PAGE }, {}, () => undefined);
    expect(returned).toBe(true);
  });
});
