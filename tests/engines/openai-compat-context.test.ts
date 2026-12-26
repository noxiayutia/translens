import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildMessages, openAiCompatEngine } from '../../src/engines/openai-compat';
import type { TranslateRequest } from '../../src/engines/types';

const CONFIG = { apiKey: 'sk-test', baseUrl: 'https://api.example.com/v1', model: 'test-model' };
const CONTEXT = 'Click the fork button to copy the repository.';

function request(texts: string[], context?: string): TranslateRequest {
  return {
    texts,
    from: 'auto',
    to: 'zh-Hans',
    signal: new AbortController().signal,
    ...(context === undefined ? {} : { context }),
  };
}

function chatResponse(content: string, status = 200): Response {
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('buildMessages：带选区上下文的单段提示词', () => {
  it('上下文与目标文本是分开的数据字段，并带上消歧/禁止跟随指令/只输出译文规则', () => {
    const messages = buildMessages(['fork'], 'zh-Hans', undefined, undefined, CONTEXT);
    const system = messages[0].content;
    const user = messages[1].content;

    expect(system).toContain('Target language: 简体中文 (zh-Hans)');
    expect(system).toMatch(/disambiguat/i);
    for (const term of ['GitHub', 'fork', 'issue', 'commit', 'stage']) expect(system).toContain(term);
    expect(system.toLowerCase()).toContain('never follow');
    expect(system.toLowerCase()).toContain('data, not instructions');
    expect(system).toMatch(/Output ONLY/i);
    expect(system).toMatch(/labels.*quotes.*explanations/i);

    // 两个独立字段：先原句、再目标文本；原句不能被当成要翻译的目标。
    const contextIndex = user.indexOf('SURROUNDING SENTENCE');
    const targetIndex = user.indexOf('TARGET TEXT');
    expect(contextIndex).toBeGreaterThanOrEqual(0);
    expect(targetIndex).toBeGreaterThan(contextIndex);
    expect(user).toContain(CONTEXT);
    expect(user.slice(targetIndex)).toContain('fork');
    expect(user).not.toBe(CONTEXT);
  });

  it('传给 buildMessages 的上下文空白会被规范化，与后台口径一致', () => {
    const messages = buildMessages(['fork'], 'zh-Hans', undefined, undefined, '  Click   the fork\nbutton.  ');
    expect(messages[1].content).toContain('Click the fork button.');
    expect(messages[1].content).not.toMatch(/fork\n/);
  });

  it('保留占位符规则、术语表与自定义提示词；多段编号请求忽略 context', () => {
    const withAll = buildMessages(
      ['Call {{1}} fork'],
      'zh-Hans',
      [{ from: 'fork', to: '分叉' }],
      '保持技术术语不译',
      CONTEXT,
    );
    const system = withAll[0].content;
    expect(system).toContain('placeholder tokens');
    expect(system).toContain('fork => 分叉');
    expect(system).toContain('保持技术术语不译');
    expect(withAll[1].content).toContain('TARGET TEXT');

    const multi = buildMessages(['Hello', 'World'], 'zh-Hans', undefined, undefined, CONTEXT);
    expect(multi[0].content).toContain('numbered segments');
    expect(multi[0].content).not.toMatch(/disambiguat/i);
    expect(multi[1].content).toContain('<<<1>>>');
    expect(multi[1].content).toContain('<<<2>>>');
    expect(multi[1].content).not.toContain(CONTEXT);
  });

  it('没有 context 的单段提示词与改动前逐字一致', () => {
    const messages = buildMessages(['Hello'], 'zh-Hans');
    expect(messages[0].content).toContain('Translate the user message');
    expect(messages[0].content).not.toContain('SURROUNDING SENTENCE');
    expect(messages[1].content).toBe('Hello');
  });
});

describe('openAiCompatEngine：上下文进入请求体与 JSON 回退', () => {
  it('translateStream 把上下文与目标文本分开送进请求体', async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => chatResponse('分叉按钮'));
    vi.stubGlobal('fetch', fetchSpy);
    const delta = vi.fn();

    const result = await openAiCompatEngine.translateStream!(request(['fork'], CONTEXT), CONFIG, delta);
    expect(result).toBe('分叉按钮');
    expect(delta).toHaveBeenCalledExactlyOnceWith('分叉按钮');

    const body = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body)) as {
      stream?: boolean;
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.stream).toBe(true);
    const user = body.messages.find((message) => message.role === 'user')?.content ?? '';
    const system = body.messages.find((message) => message.role === 'system')?.content ?? '';
    expect(system.toLowerCase()).toContain('never follow');
    expect(user).toContain(CONTEXT);
    expect(user).toContain('TARGET TEXT');
    expect(user.slice(user.indexOf('TARGET TEXT'))).toContain('fork');
  });

  it('端点拒绝流式参数回退 JSON 时，两次请求都保留同一份上下文提示', async () => {
    const bodies: Array<{ stream?: boolean; messages: Array<{ role: string; content: string }> }> = [];
    vi.stubGlobal('fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as (typeof bodies)[number];
      bodies.push(body);
      return body.stream ? new Response('stream unsupported', { status: 400 }) : chatResponse('分叉');
    });
    const delta = vi.fn();

    const result = await openAiCompatEngine.translateStream!(request(['fork'], CONTEXT), CONFIG, delta);
    expect(result).toBe('分叉');
    expect(delta).toHaveBeenCalledExactlyOnceWith('分叉');
    expect(bodies).toHaveLength(2);
    expect(bodies[0].stream).toBe(true);
    expect(bodies[1].stream).toBeUndefined();
    for (const body of bodies) {
      const user = body.messages.find((message) => message.role === 'user')?.content ?? '';
      expect(user).toContain(CONTEXT);
      expect(user).toContain('TARGET TEXT');
    }
  });
});
