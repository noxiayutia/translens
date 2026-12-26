import { describe, expect, it } from 'vitest';
import {
  isStreamStart,
  isTranslateTextsMessage,
  MSG,
  type StreamStart,
  type TranslateTextsMessage,
} from '../../src/shared/messages';

describe('StreamStart 的 pageTitle 校验', () => {
  it('缺失或字符串（含空串）都通过，旧消息照常合法', () => {
    expect(isStreamStart({ type: 'start', text: 'Hello' })).toBe(true);
    expect(isStreamStart({ type: 'start', text: 'Hello', pageTitle: 'API Docs' })).toBe(true);
    expect(isStreamStart({ type: 'start', text: 'Hello', pageTitle: '' })).toBe(true);
    const legacy: StreamStart = { type: 'start', text: 'Hello' };
    expect(legacy.pageTitle).toBeUndefined();
  });

  it('pageTitle 不是字符串（数字/null/对象/数组/布尔）时拒绝', () => {
    for (const pageTitle of [7, null, {}, ['Docs'], true]) {
      const message = { type: 'start', text: 'Hello', pageTitle };
      expect([pageTitle, isStreamStart(message)]).toEqual([pageTitle, false]);
    }
  });
});

describe('TranslateTextsMessage 的 pageTitle 校验', () => {
  const base = {
    type: MSG.TRANSLATE_TEXTS,
    payload: { items: [{ id: 'a', text: 'Hello' }] },
  };

  it('缺失或字符串时通过，旧消息照常合法', () => {
    expect(isTranslateTextsMessage(base)).toBe(true);
    expect(isTranslateTextsMessage({ ...base, payload: { ...base.payload, pageTitle: 'API Docs' } })).toBe(true);
    expect(isTranslateTextsMessage({ ...base, payload: { ...base.payload, pageTitle: '' } })).toBe(true);
    const legacy: TranslateTextsMessage = base;
    expect(legacy.payload.pageTitle).toBeUndefined();
  });

  it('pageTitle 不是字符串时拒绝', () => {
    for (const pageTitle of [7, null, {}, ['Docs'], true]) {
      const message = { ...base, payload: { ...base.payload, pageTitle } };
      expect([pageTitle, isTranslateTextsMessage(message)]).toEqual([pageTitle, false]);
    }
  });
});
