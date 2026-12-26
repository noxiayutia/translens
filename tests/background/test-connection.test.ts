// tests/background/test-connection.test.ts
/**
 * P3 任务二：「测试连接」迁入 service worker。
 *
 * 覆盖：消息形状校验、绕过 TieredCache、成功/失败响应与 latencyMs、session 健康记录、
 * HTTP 错误码映射、20 秒超时、脱敏、草稿不落健康记录、表单值覆盖存储、留空 Key 由 SW 补齐。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCacheKeyFactory } from '../../src/background/scheduler';
import { TranslationCache } from '../../src/core/cache';
import { chromeArea } from '../../src/shared/chrome-area';
import { ENGINE_HEALTH_KEY, profileHealthKey } from '../../src/shared/engine-health';
import { isTestConnectionMessage, MSG } from '../../src/shared/messages';
import {
  CURRENT_VERSION,
  NO_MODEL_PROBLEM,
  SETTINGS_KEY,
  UNKNOWN_KIND_PROBLEM,
} from '../../src/shared/settings';
import { installChromeStub, type ChromeStub } from '../helpers/chrome-stub';

const stub: ChromeStub = installChromeStub();

beforeAll(async () => {
  const worker = await import('../../src/background/service-worker');
  expect(stub.runtime.onMessage.listeners()).toHaveLength(1);
  await worker.cachesInitialized;
});

const BASE_URL = 'https://api.example.com/v1';
const ORIGIN_PATTERN = 'https://api.example.com/*';
const TEST_CONNECTION_TIMEOUT_MS = 20_000;

async function useSettings(raw: Record<string, unknown>): Promise<void> {
  await stub.storage.local.set({ [SETTINGS_KEY]: { version: CURRENT_VERSION, ...raw } });
}

function profile(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'p-a',
    label: '我的接口',
    baseUrl: BASE_URL,
    models: ['m'],
    activeModel: 'm',
    apiKey: 'sk-a',
    ...over,
  };
}

function testConnection(payload: Record<string, unknown>): ReturnType<ChromeStub['runtime']['dispatchMessage']> {
  return stub.runtime.dispatchMessage({ type: MSG.TEST_CONNECTION, payload });
}

function healthRecords(): Record<string, unknown> {
  const raw = stub.storage.session.snapshot()[ENGINE_HEALTH_KEY];
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function chatResponse(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function textResponse(body: string, status: number): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json' } });
}

interface FetchCall {
  url: string;
  body: { model: string; messages: Array<{ role: string; content: string }> };
  auth: string | null;
}

function stubFetch(content = '你好'): { mock: ReturnType<typeof vi.fn>; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as FetchCall['body'],
      auth: new Headers(init?.headers).get('authorization'),
    });
    return chatResponse(content);
  });
  vi.stubGlobal('fetch', mock);
  return { mock, calls };
}

beforeEach(async () => {
  await stub.reset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('TEST_CONNECTION 消息形状校验', () => {
  it('合法形状（最小字段与全部可选字段）通过校验', () => {
    expect(
      isTestConnectionMessage({
        type: MSG.TEST_CONNECTION,
        payload: { baseUrl: BASE_URL, model: 'm' },
      }),
    ).toBe(true);
    expect(
      isTestConnectionMessage({
        type: MSG.TEST_CONNECTION,
        payload: {
          profileId: 'p-a',
          kind: 'openai-compat',
          baseUrl: BASE_URL,
          model: 'm',
          apiKey: 'sk-a',
          targetLang: 'ja',
        },
      }),
    ).toBe(true);
  });

  it('类型 / payload / 必填字段 / 可选字段形状不对一律拒绝', () => {
    const bad: unknown[] = [
      null,
      'nonsense',
      {},
      { type: 'other:message', payload: { baseUrl: BASE_URL, model: 'm' } },
      { type: MSG.TEST_CONNECTION },
      { type: MSG.TEST_CONNECTION, payload: null },
      { type: MSG.TEST_CONNECTION, payload: [] },
      { type: MSG.TEST_CONNECTION, payload: { baseUrl: 1, model: 'm' } },
      { type: MSG.TEST_CONNECTION, payload: { baseUrl: BASE_URL, model: 1 } },
      { type: MSG.TEST_CONNECTION, payload: { baseUrl: BASE_URL, model: 'm', profileId: 1 } },
      { type: MSG.TEST_CONNECTION, payload: { baseUrl: BASE_URL, model: 'm', kind: 1 } },
      { type: MSG.TEST_CONNECTION, payload: { baseUrl: BASE_URL, model: 'm', apiKey: 1 } },
      { type: MSG.TEST_CONNECTION, payload: { baseUrl: BASE_URL, model: 'm', targetLang: 1 } },
    ];
    for (const value of bad) expect(isTestConnectionMessage(value)).toBe(false);
  });

  it('形状不对的 TEST_CONNECTION 返回 false，不占用消息通道', () => {
    const dispatch = stub.runtime.dispatchMessage({
      type: MSG.TEST_CONNECTION,
      payload: { baseUrl: BASE_URL },
    });
    expect(dispatch.returns).toEqual([false]);
    expect(dispatch.keepChannelOpen).toBe(false);
    expect(dispatch.responded).toBe(false);
  });
});

describe('TEST_CONNECTION 成功路径与健康记录', () => {
  it('成功：返回译文与 latencyMs，并按档案写入 session 健康记录', async () => {
    const { calls } = stubFetch('你好');
    stub.permissions.grantedOrigins.add(ORIGIN_PATTERN);
    await useSettings({ engineId: 'p-a', targetLang: 'zh-Hans', profiles: [profile()] });

    const dispatch = testConnection({
      profileId: 'p-a',
      kind: 'openai-compat',
      baseUrl: BASE_URL,
      model: 'm',
    });
    expect(dispatch.returns).toEqual([true]);
    expect(dispatch.keepChannelOpen).toBe(true);

    const response = (await dispatch.response()) as Record<string, unknown>;
    expect(response).toMatchObject({ ok: true, translation: '你好' });
    expect(typeof response.latencyMs).toBe('number');
    expect(response.latencyMs as number).toBeGreaterThanOrEqual(0);
    expect(response.healthSaveError).toBeUndefined();

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE_URL}/chat/completions`);
    expect(calls[0].auth).toBe('Bearer sk-a');
    expect(calls[0].body.model).toBe('m');
    expect(calls[0].body.messages[1].content).toBe('hello');
    expect(calls[0].body.messages[0].content).toContain('zh-Hans');
    expect(healthRecords()).toEqual({
      [profileHealthKey('p-a')]: { state: 'ok', detail: '' },
    });
  });

  it('未保存表单值覆盖存储配置；留空 Key 时由 SW 从存储补齐', async () => {
    const { calls } = stubFetch('你好');
    stub.permissions.grantedOrigins.add(ORIGIN_PATTERN);
    stub.permissions.grantedOrigins.add('https://other.example/*');
    await useSettings({
      engineId: 'p-a',
      targetLang: 'ja',
      profiles: [profile({ baseUrl: BASE_URL, activeModel: 'stored-model', apiKey: 'sk-stored-key' })],
    });

    // 表单自带 apiKey / 改过的 baseUrl / model / targetLang 全部覆盖存储。
    let response = (await testConnection({
      profileId: 'p-a',
      kind: 'openai-compat',
      baseUrl: 'https://other.example/v1',
      model: 'form-model',
      apiKey: 'sk-form-key',
      targetLang: 'en',
    }).response()) as Record<string, unknown>;
    expect(response).toMatchObject({ ok: true });
    expect(calls[0].url).toBe('https://other.example/v1/chat/completions');
    expect(calls[0].auth).toBe('Bearer sk-form-key');
    expect(calls[0].body.model).toBe('form-model');
    expect(calls[0].body.messages[0].content).toContain('en');

    // 留空 Key（省略 apiKey）→ 从存储读取该档案原 Key；缺省 targetLang 取 settings.targetLang。
    response = (await testConnection({
      profileId: 'p-a',
      kind: 'openai-compat',
      baseUrl: BASE_URL,
      model: 'form-model',
    }).response()) as Record<string, unknown>;
    expect(response).toMatchObject({ ok: true });
    expect(calls[1].auth).toBe('Bearer sk-stored-key');
    expect(calls[1].body.model).toBe('form-model');
    expect(calls[1].body.messages[0].content).toContain('ja');
  });

  it('完全绕过 TieredCache：已有缓存不命中，测完不写入 local/session 翻译缓存', async () => {
    const { calls } = stubFetch('新鲜译文');
    stub.permissions.grantedOrigins.add(ORIGIN_PATTERN);
    await useSettings({
      engineId: 'p-a',
      targetLang: 'zh-Hans',
      profiles: [profile({ baseUrl: BASE_URL, activeModel: 'm' })],
    });

    const key = createCacheKeyFactory({
      engine: { id: 'openai-compat' },
      engineConfig: { baseUrl: BASE_URL, model: 'm' },
      sourceLang: 'auto',
      targetLang: 'zh-Hans',
      glossary: undefined,
      systemPrompt: '',
      promptPreset: 'default',
    })('hello');
    const localCache = new TranslationCache(chromeArea(chrome.storage.local));
    const sessionCache = new TranslationCache(chromeArea(chrome.storage.session));
    await localCache.putMany(new Map([[key, '缓存里的旧译文']]));
    await sessionCache.putMany(new Map([[key, '缓存里的旧译文']]));
    const beforeLocal = stub.storage.local.snapshot();
    const beforeSession = stub.storage.session.snapshot();

    const response = (await testConnection({
      profileId: 'p-a',
      kind: 'openai-compat',
      baseUrl: BASE_URL,
      model: 'm',
    }).response()) as Record<string, unknown>;
    expect(response).toMatchObject({ ok: true, translation: '新鲜译文' });
    expect(calls).toHaveLength(1);

    // local 翻译缓存完全没动。
    expect(stub.storage.local.snapshot()).toEqual(beforeLocal);
    // session 只多了一条健康记录，翻译缓存原样未动（命中也不会刷新 t）。
    const afterSession = stub.storage.session.snapshot();
    expect(afterSession[ENGINE_HEALTH_KEY]).toEqual({
      [profileHealthKey('p-a')]: { state: 'ok', detail: '' },
    });
    delete afterSession[ENGINE_HEALTH_KEY];
    expect(afterSession).toEqual(beforeSession);
  });

  it('草稿（无 profileId）不落健康记录，但照常返回结果', async () => {
    stubFetch('你好');
    stub.permissions.grantedOrigins.add(ORIGIN_PATTERN);
    await useSettings({ profiles: [] });

    const response = (await testConnection({
      baseUrl: BASE_URL,
      model: 'm',
      apiKey: 'sk-draft-key',
      targetLang: 'zh-Hans',
    }).response()) as Record<string, unknown>;
    expect(response).toMatchObject({ ok: true, translation: '你好' });
    expect(healthRecords()).toEqual({});
  });

  it('设置读不出来时：自带全部字段的草稿仍可测试；已有档案缺 Key 则优雅返回 UNKNOWN', async () => {
    const { mock } = stubFetch('你好');
    stub.permissions.grantedOrigins.add(ORIGIN_PATTERN);
    // 版本高于当前代码 → loadSettings 抛错。
    await stub.storage.local.set({ [SETTINGS_KEY]: { version: 9999 } });

    const draft = (await testConnection({
      baseUrl: BASE_URL,
      model: 'm',
      apiKey: 'sk-draft-key',
      targetLang: 'zh-Hans',
    }).response()) as Record<string, unknown>;
    expect(draft).toMatchObject({ ok: true, translation: '你好' });

    const before = mock.mock.calls.length;
    const existing = (await testConnection({
      profileId: 'p-a',
      kind: 'openai-compat',
      baseUrl: BASE_URL,
      model: 'm',
      targetLang: 'zh-Hans',
    }).response()) as Record<string, unknown>;
    expect(existing).toMatchObject({ ok: false, code: 'UNKNOWN' });
    expect(existing.message as string).toContain('设置读不出来');
    expect(mock.mock.calls.length).toBe(before);
    expect(healthRecords()).toEqual({});
  });

  it('会话存储写入失败：测试结果仍成功返回，原因放进 healthSaveError', async () => {
    stubFetch('你好');
    stub.permissions.grantedOrigins.add(ORIGIN_PATTERN);
    await useSettings({ engineId: 'p-a', profiles: [profile()] });
    const originalSet = stub.storage.session.set;
    stub.storage.session.set = async () => {
      throw new Error('会话存储满了');
    };
    try {
      const response = (await testConnection({
        profileId: 'p-a',
        kind: 'openai-compat',
        baseUrl: BASE_URL,
        model: 'm',
      }).response()) as Record<string, unknown>;
      expect(response).toMatchObject({
        ok: true,
        translation: '你好',
        healthSaveError: '会话存储满了',
      });
    } finally {
      stub.storage.session.set = originalSet;
    }
  });
});

describe('TEST_CONNECTION 预检与错误映射', () => {
  it('未知类型 / 缺模型：本地返回 AUTH + 常量文案，零请求且不写健康记录', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await useSettings({ engineId: 'p-a', profiles: [profile()] });

    const unknown = (await testConnection({
      profileId: 'p-a',
      kind: 'mystery',
      baseUrl: BASE_URL,
      model: 'm',
    }).response()) as Record<string, unknown>;
    expect(unknown).toMatchObject({ ok: false, code: 'AUTH', message: UNKNOWN_KIND_PROBLEM });

    const noModel = (await testConnection({
      profileId: 'p-a',
      kind: 'openai-compat',
      baseUrl: BASE_URL,
      model: '   ',
    }).response()) as Record<string, unknown>;
    expect(noModel).toMatchObject({ ok: false, code: 'AUTH', message: NO_MODEL_PROBLEM });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(healthRecords()).toEqual({});
  });

  it('非法 baseUrl / 非 https 非本机地址：AUTH，零请求', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await useSettings({ engineId: 'p-a', profiles: [profile()] });

    const invalid = (await testConnection({
      profileId: 'p-a',
      kind: 'openai-compat',
      baseUrl: 'not a url',
      model: 'm',
    }).response()) as Record<string, unknown>;
    expect(invalid).toMatchObject({ ok: false, code: 'AUTH' });
    expect(invalid.message as string).toContain('不是合法的 URL');

    const insecure = (await testConnection({
      profileId: 'p-a',
      kind: 'openai-compat',
      baseUrl: 'http://api.example.com/v1',
      model: 'm',
    }).response()) as Record<string, unknown>;
    expect(insecure).toMatchObject({ ok: false, code: 'AUTH' });
    expect(insecure.message as string).toContain('https://');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    { status: 401, body: '{"error":"bad key"}', code: 'AUTH', messagePart: 'API Key 无效或权限不足' },
    { status: 400, body: '{"error":{"message":"Model Not Exist"}}', code: 'BAD_REQUEST', messagePart: 'Model Not Exist' },
    { status: 429, body: 'rate limited', code: 'RATE_LIMIT', messagePart: '接口限流' },
    { status: 500, body: 'server down', code: 'NETWORK', messagePart: 'server down' },
  ])('HTTP $status → $code，并写入失败健康记录', async ({ status, body, code, messagePart }) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(textResponse(body, status)));
    stub.permissions.grantedOrigins.add(ORIGIN_PATTERN);
    await useSettings({ engineId: 'p-a', profiles: [profile()] });

    const response = (await testConnection({
      profileId: 'p-a',
      kind: 'openai-compat',
      baseUrl: BASE_URL,
      model: 'm',
    }).response()) as Record<string, unknown>;
    expect(response).toMatchObject({ ok: false, code });
    expect(response.message as string).toContain(messagePart);
    expect(typeof response.latencyMs).toBe('number');

    const record = healthRecords()[profileHealthKey('p-a')] as { state?: string; detail?: string };
    expect(record.state).toBe('bad');
    expect(record.detail).toContain(`${code}：`);
    expect(record.detail).toContain(messagePart);
  });

  it('网络异常：映射为 NETWORK，并写入失败健康记录', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom')));
    stub.permissions.grantedOrigins.add(ORIGIN_PATTERN);
    await useSettings({ engineId: 'p-a', profiles: [profile()] });

    const response = (await testConnection({
      profileId: 'p-a',
      kind: 'openai-compat',
      baseUrl: BASE_URL,
      model: 'm',
    }).response()) as Record<string, unknown>;
    expect(response).toMatchObject({ ok: false, code: 'NETWORK' });
    expect(response.message as string).toContain('boom');
    const record = healthRecords()[profileHealthKey('p-a')] as { state?: string; detail?: string };
    expect(record.state).toBe('bad');
    expect(record.detail).toContain('NETWORK：');
  });

  it('20 秒超时：中止请求并映射为 NETWORK 文案', async () => {
    vi.useFakeTimers();
    let signalSeen: AbortSignal | undefined;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      signalSeen = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const error = new Error('The operation was aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    stub.permissions.grantedOrigins.add(ORIGIN_PATTERN);
    await useSettings({ engineId: 'p-a', profiles: [profile()] });

    const dispatch = testConnection({
      profileId: 'p-a',
      kind: 'openai-compat',
      baseUrl: BASE_URL,
      model: 'm',
    });
    const pending = dispatch.response(60_000);
    // 先让设置读取、权限查询这些微任务跑完，让 fetch 真正挂起（20 秒定时器已登记）。
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signalSeen?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(TEST_CONNECTION_TIMEOUT_MS);
    await expect(pending).resolves.toMatchObject({
      ok: false,
      code: 'NETWORK',
      message: '测试连接超时（20 秒没有响应），请检查接口地址与网络',
    });
    expect(signalSeen?.aborted).toBe(true);
    const record = healthRecords()[profileHealthKey('p-a')] as { state?: string; detail?: string };
    expect(record.state).toBe('bad');
    expect(record.detail).toBe('NETWORK：测试连接超时（20 秒没有响应），请检查接口地址与网络');
  });
});

describe('TEST_CONNECTION 脱敏', () => {
  it('成功正文脱敏：响应译文与会话存储都不含原 Key', async () => {
    const secret = 'sk-PROBE-SECRET-123';
    stubFetch(secret);
    stub.permissions.grantedOrigins.add(ORIGIN_PATTERN);
    await useSettings({
      engineId: 'p-a',
      profiles: [profile({ apiKey: secret })],
    });

    const response = (await testConnection({
      profileId: 'p-a',
      kind: 'openai-compat',
      baseUrl: BASE_URL,
      model: 'm',
    }).response()) as Record<string, unknown>;
    expect(response).toMatchObject({ ok: true });
    expect(response.translation as string).toContain('***');
    expect(response.translation as string).not.toContain(secret);
    expect(JSON.stringify(stub.storage.session.snapshot())).not.toContain(secret);
  });

  it('失败正文脱敏：响应消息与健康记录都不含原 Key，会话存储整体不含原 Key', async () => {
    const secret = 'sk-PROBE-SECRET-123';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        textResponse(`{"error":{"message":"invalid key ${secret}"}}`, 400),
      ),
    );
    stub.permissions.grantedOrigins.add(ORIGIN_PATTERN);
    await useSettings({
      engineId: 'p-a',
      profiles: [profile({ apiKey: secret })],
    });

    const response = (await testConnection({
      profileId: 'p-a',
      kind: 'openai-compat',
      baseUrl: BASE_URL,
      model: 'm',
    }).response()) as Record<string, unknown>;
    expect(response).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(response.message as string).toContain('invalid key');
    expect(response.message as string).toContain('***');
    expect(response.message as string).not.toContain(secret);

    const record = healthRecords()[profileHealthKey('p-a')] as { state?: string; detail?: string };
    expect(record.state).toBe('bad');
    expect(record.detail).not.toContain(secret);
    expect(record.detail).toContain('***');
    expect(JSON.stringify(stub.storage.session.snapshot())).not.toContain(secret);
  });

  it('短 Key（<8 字符）不做脱敏：成功译文与失败正文都原样保留', async () => {
    const shortKey = 'hello';
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(chatResponse(`你好，${shortKey} world`))
      .mockResolvedValueOnce(textResponse(`{"error":{"message":"bad ${shortKey} request"}}`, 400));
    vi.stubGlobal('fetch', fetchMock);
    stub.permissions.grantedOrigins.add(ORIGIN_PATTERN);
    await useSettings({
      engineId: 'p-a',
      profiles: [profile({ apiKey: shortKey })],
    });

    const ok = (await testConnection({
      profileId: 'p-a',
      kind: 'openai-compat',
      baseUrl: BASE_URL,
      model: 'm',
    }).response()) as Record<string, unknown>;
    expect(ok).toMatchObject({ ok: true });
    expect(ok.translation as string).toBe(`你好，${shortKey} world`);
    expect(ok.translation as string).not.toContain('***');

    const failed = (await testConnection({
      profileId: 'p-a',
      kind: 'openai-compat',
      baseUrl: BASE_URL,
      model: 'm',
    }).response()) as Record<string, unknown>;
    expect(failed).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(failed.message as string).toContain(`bad ${shortKey} request`);
    expect(failed.message as string).not.toContain('***');
    const record = healthRecords()[profileHealthKey('p-a')] as { detail?: string };
    expect(record.detail).toContain(`bad ${shortKey} request`);
    expect(record.detail).not.toContain('***');
  });
});
