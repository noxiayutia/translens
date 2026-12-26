// tests/background/cache-delete.test.ts
/**
 * T1 验收 4（F1）的**缓存那一半**：回退段的坏译文不许留在缓存里。
 *
 * 背景：后台把"引擎返回 200 + 一段文本"当成成功，`settle()` 于是照写缓存。而"这段译文的
 * 占位符对不对得上"只有内容脚本知道。不删的后果不是"多一条没用的缓存"，而是**这一段永久
 * 不翻**——下次命中同 key ⇒ 又拿到同一段坏译文 ⇒ 又回退，每一轮还白跑一次请求。
 *
 * 这一条修的是：`CACHE_DELETE`（内容脚本 → 后台，幂等删一个 key）。后台在这一条里
 * **不做任何判断**（不解析占位符、不改成功判定），只按给定的 key 删一次；两层都要删。
 *
 * 与 `tests/background/service-worker.test.ts` 同一套替身：service worker 在 import 时
 * 注册监听器，所以替身必须先装好、再动态 import。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MSG } from '../../src/shared/messages';
import { CURRENT_VERSION, SETTINGS_KEY } from '../../src/shared/settings';
import { installChromeStub, type ChromeStub } from '../helpers/chrome-stub';

const stub: ChromeStub = installChromeStub();

beforeAll(async () => {
  const worker = await import('../../src/background/service-worker');
  expect(stub.runtime.onMessage.listeners()).toHaveLength(1);
  // 启动对账会写 `jt:meta`，跨用例漂着会污染"存储里有什么"这类断言：先等它跑完。
  await worker.cachesInitialized;
});

const ENGINE_BASE_URL = 'https://api.example.com/v1';
const ENGINE_ORIGIN_PATTERN = 'https://api.example.com/*';

/** 「能真的发出请求」的档案：baseUrl 固定、Key 非空、模型是当前项。 */
function usableProfile(): Record<string, unknown> {
  return {
    id: 'p-a',
    label: '我的接口',
    baseUrl: ENGINE_BASE_URL,
    models: ['m'],
    activeModel: 'm',
    apiKey: 'sk-a',
  };
}

/** 播种"有可用引擎"的设置，并把这个 origin 标成**已授权**（`openai-compat` 发请求前会查）。 */
async function useUsableEngine(): Promise<void> {
  stub.permissions.grantedOrigins.add(ENGINE_ORIGIN_PATTERN);
  await stub.storage.local.set({
    [SETTINGS_KEY]: { version: CURRENT_VERSION, engineId: 'p-a', profiles: [usableProfile()] },
  });
}

/**
 * 假引擎：**故意**把占位符吞掉（drop-token 的形态）。
 *
 * 这是本文件要治的那个场景——引擎给的是一段"看起来成功"的译文，而它在内容脚本那边
 * 会判成回退。用它而不是一句普通回显，才能证明"缓存里躺着的是坏译文"。
 */
function stubEngineFetch(): number[] {
  const calls: number[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    void new URL(String(input));
    const body = JSON.parse(String(init?.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    const user = body.messages.find((message) => message.role === 'user')?.content ?? '';
    const numbered = /<<<\d+>>>/.test(user);
    const texts = numbered
      ? [...user.matchAll(/<<<\d+>>>\n([^\n]*)/g)].map((match) => match[1] as string)
      : user.trim() === ''
        ? []
        : [user.trim()];
    // 吞掉 `{{n}}`：这就是"占位符对不上"的那一类译文。
    const content = numbered
      ? texts.map((text, index) => `<<<${index + 1}>>>\n【${text.replace(/\{\{\d+\}\}/g, '')}】`).join('\n')
      : `【${(texts[0] ?? '').replace(/\{\{\d+\}\}/g, '')}】`;
    calls.push(texts.length);
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return calls;
}

/** 存储区里全部缓存条目（`jt:meta` 是计数元数据，不是条目）。 */
function cacheEntries(area: 'local' | 'session'): Array<[string, unknown]> {
  return Object.entries(stub.storage[area].snapshot()).filter(
    ([key]) => key.startsWith('jt:') && key !== 'jt:meta',
  );
}

/** 一段**带 token** 的段：只有它们会走 F1 回退，也只有它们的响应里带 `cacheKey`。 */
const TOKEN_ITEM = { id: 'seg-1', text: 'Call {{1}} once', tokenSignature: 'useEffect' };

function translateTokenSegment(): ReturnType<ChromeStub['runtime']['dispatchMessage']> {
  return stub.runtime.dispatchMessage({
    type: MSG.TRANSLATE_TEXTS,
    payload: { items: [TOKEN_ITEM] },
  });
}

function cacheDelete(key: string): ReturnType<ChromeStub['runtime']['dispatchMessage']> {
  return stub.runtime.dispatchMessage({ type: MSG.CACHE_DELETE, payload: { key } });
}

beforeEach(async () => {
  await stub.reset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CACHE_DELETE：回退段的坏译文必须能被删掉', () => {
  it('（验收 4）回退段触发 CACHE_DELETE 之后，后台两层都查不到这个 key', async () => {
    const calls = stubEngineFetch();
    await useUsableEngine();

    const first = await translateTokenSegment().response(5000);
    const key = (first as { results: Array<{ cacheKey?: string }> }).results[0]?.cacheKey;
    expect(typeof key).toBe('string');
    // 前提：那条坏译文确实已经落盘了（这正是要修的事）。
    expect(cacheEntries('local')).toHaveLength(1);
    expect(stub.storage.local.snapshot()[`jt:${key ?? ''}`]).toBeDefined();
    expect(calls).toHaveLength(1);

    const dispatch = cacheDelete(key ?? '');
    await expect(dispatch.response(5000)).resolves.toEqual({ ok: true });

    // 两层都要删掉：只删一层的话，下次会话又从另一层把坏译文读回来。
    expect(stub.storage.local.snapshot()[`jt:${key ?? ''}`]).toBeUndefined();
    expect(stub.storage.session.snapshot()[`jt:${key ?? ''}`]).toBeUndefined();
    expect(cacheEntries('local')).toEqual([]);
    expect(cacheEntries('session')).toEqual([]);
  });

  it('（验收 4）删掉之后同一段第二次翻译**不命中**缓存：引擎调用次数 +1，而不是 0', async () => {
    const calls = stubEngineFetch();
    await useUsableEngine();

    // 第一轮：翻一次，坏译文进缓存。
    const first = await translateTokenSegment().response(5000);
    const key = (first as { results: Array<{ cacheKey?: string }> }).results[0]?.cacheKey ?? '';
    expect(calls).toHaveLength(1);

    // 反空转：不删的话第二轮确实命中缓存（引擎 0 次新调用）——否则下面那条
    // "删了之后是 2 次"有可能只是"压根没缓存过"。
    await translateTokenSegment().response(5000);
    expect(calls).toHaveLength(1);

    // 删掉 → 第三轮必须真的再问一次引擎。
    await cacheDelete(key).response(5000);
    await translateTokenSegment().response(5000);
    expect(calls).toHaveLength(2);
  });

  it('（幂等）不存在的 key 不抛错，删两次同样返回 ok:true', async () => {
    const dispatch = cacheDelete('2a-000000-000000');
    await expect(dispatch.response(5000)).resolves.toEqual({ ok: true });
    // 同一个 key 再删一次：内容脚本可能连发两次（同一段被两轮翻译各判一次回退）。
    await expect(cacheDelete('2a-000000-000000').response(5000)).resolves.toEqual({ ok: true });
    expect(cacheEntries('local')).toEqual([]);
    // 形状不对的消息不占用通道：空 key 指不到任何条目，与"不是本插件的消息"同一条口径。
    const empty = stub.runtime.dispatchMessage({ type: MSG.CACHE_DELETE, payload: { key: '' } });
    expect(empty.returns).toEqual([false]);
    expect(empty.responded).toBe(false);
  });
});
