import { describe, expect, it } from 'vitest';
import { keyClearNotice, keyToSave } from '../src/renderer/src/util';
import { isFreeCacheResult } from '../src/shared/api';

describe('OpenAI 키를 지웠다는 안내', () => {
  it('이유에 맞는 문구를 보이고, 지우지 않았으면 없다', () => {
    expect(keyClearNotice(null, null)).toBeNull();
    expect(keyClearNotice('host_changed', null)).toBe('API 주소가 바뀌어 기존 OpenAI 키를 삭제했습니다. 새 키를 등록해 주세요.');
    expect(keyClearNotice('damaged', null)).toMatch(/손상되었거나 이전 API 주소를 확인할 수 없어 기존 OpenAI 키를 안전하게 삭제했습니다/);
  });
  it('다른 제공자의 키를 함께 저장해도 알리고, 새 OpenAI 키를 함께 저장했으면 알리지 않는다', () => {
    for (const reason of ['damaged', 'host_changed'] as const) {
      expect(keyClearNotice(reason, 'anthropic')).toBe(keyClearNotice(reason, null));
      expect(keyClearNotice(reason, 'openai')).toBeNull();
    }
  });
});

it('AI를 부르지 않은 캐시 실행만 0토큰이다', () => {
  expect(isFreeCacheResult({ executionMode: 'cached', llmCalls: 0 })).toBe(true);
  expect(isFreeCacheResult({ executionMode: 'cached', llmCalls: 1 })).toBe(false);
  expect(isFreeCacheResult({ executionMode: 'self-healed', llmCalls: 1 })).toBe(false);
  expect(isFreeCacheResult({ executionMode: 'ai', llmCalls: 0 })).toBe(false);
});

it('API 방식에서 적은 키만 저장한다. 로컬 CLI로 바꾸어 숨은 입력값은 저장하지 않는다', () => {
  expect(keyToSave('api', ' sk-1 ')).toBe('sk-1');
  expect(keyToSave('api', '  ')).toBe('');
  expect(keyToSave('cli', 'sk-1')).toBe('');
});
