import { describe, expect, it } from 'vitest';
import { at } from './cache-helpers.js';
import { byAi, byCache, byHeal, deny, get, mount, must, page, testCase, type Extra } from './error-policy-helpers.js';
import { FakeLlm } from './helpers.js';

describe.concurrent('AI, 캐시, 자가복구의 같은 판정', () => {
  const cases: [string, string, Extra, string][] = [
    ['403은 기본으로 실패', get('/s/403/admin'), {}, 'failed'],
    ['403을 허용하면 통과', get('/s/403/admin'), { expectedErrors: [deny] }, 'passed'],
    ['4xx 기준을 끄면 통과', get('/s/403/admin'), { failOn4xx: false }, 'passed'],
    ['필수 403이 나면 통과', get('/s/403/admin'), { expectedErrors: [must] }, 'passed'],
    ['필수 403이 늦게 와도 통과', get('/s/403/admin?late=2600'), { expectedErrors: [must] }, 'passed'],
    ['필수 403 대신 200이면 실패', get('/s/200/admin'), { expectedErrors: [must] }, 'failed'],
    ['허용한 500은 통과', get('/s/500/admin'), { expectedErrors: [{ kind: 'http', status: '5xx' }] }, 'passed'],
    ['console.error는 기본으로 통과', "console.error('저장 실패')", {}, 'passed'],
    ['console 기준을 켜면 실패', "console.error('저장 실패')", { failOnConsoleError: true }, 'failed'],
    ['허용한 console.error는 통과', "console.error('저장 실패')", { failOnConsoleError: true, expectedErrors: [{ kind: 'console', pattern: '저장 실패' }] }, 'passed'],
  ];
  it.each(cases)('%s', async (_n, js, extra, want) => {
    const r = await Promise.all([byAi(page(js), extra), byCache(page(js), extra), byHeal(page(js, '보관하기'), extra)]);
    expect(r.map((x) => x.status)).toEqual([want, want, want]);
    expect(r.map((x) => x.executionMode)).toEqual(['ai', 'cached', want === 'passed' ? 'self-healed' : 'cached']);
    expect(r.map((x) => [!!x.cache, !!x.proposedCache, !!x.errorVerdict])).toEqual([[want === 'passed', false, want === 'failed'], [false, false, want === 'failed'], [false, want === 'passed', want === 'failed']]);
  });

  it('실패 사유에 상태 코드와 경로, 나지 않은 필수 규칙을 함께 남긴다', async () => {
    for (const r of await Promise.all([byAi(page(get('/s/404/x'))), byCache(page(get('/s/404/x')))])) {
      expect(r.summary).toMatch(/확정 에러 1건.*\[404 Not Found\] GET .*\/s\/404\/x/);
      expect(r.errorVerdict).toMatchObject({ unexpected: 1, missing: [] });
    }
    const both = await byCache(page(get('/s/404/x')), { expectedErrors: [must] });
    expect(both.summary).toMatch(/확정 에러 1건.*404.*필수 예상 오류 미발생: HTTP 403 \/s\/403\/admin/);
    expect(both.errorVerdict).toMatchObject({ unexpected: 1, missing: ['HTTP 403 /s/403/admin'] });
    expect((await byCache(page('1'), { expectedErrors: [must] })).summary).toContain('필수 예상 오류 미발생: HTTP 403 /s/403/admin');
  });

  it('허용해도 화면 검증은 그대로 한다', async () => {
    const r = await byCache(`<button onclick="${get('/s/403/admin')};r.textContent='저장 실패'">저장</button><p id="r"></p>`, { expectedErrors: [deny] });
    expect(r).toMatchObject({ status: 'failed', failedStep: 3 });
    expect(r.errorVerdict).toBeUndefined();
  });

  it('필수 미발생은 통과가 아닌 결과의 이유를 덮지 않는다', async () => {
    const verdict = (v: string) => new FakeLlm(() => ['finish', { verdict: v, summary: `AI가 ${v}` }]);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 1500);
    const slow = new FakeLlm(async () => { await new Promise((r) => { setTimeout(r, 20_000).unref(); }); return null; });
    const o = { expectedErrors: [must], testCase };
    const [failed, blocked, cancelled, timeout, broken, stale] = await Promise.all([
      at(verdict('fail'), { ...o, baseUrl: mount(page(get('/s/404/x'))) }), at(verdict('blocked'), { ...o, baseUrl: mount('') }), at(slow, { ...o, baseUrl: mount(''), signal: abort.signal }), at(slow, { ...o, baseUrl: mount(''), timeoutMs: 3000 }),
      byCache(page('1', '다른 버튼'), o), byCache(`${page('1')}<p>저장 완료</p>`, o),
    ]);
    expect([failed, blocked, cancelled, timeout, broken, stale].map((r) => r.status)).toEqual(['failed', 'blocked', 'cancelled', 'timeout', 'failed', 'blocked']);
    for (const r of [failed, blocked, cancelled, timeout, broken, stale]) { expect(r.errorVerdict).toBeUndefined(); expect(r.summary).not.toContain('미발생'); }
    expect([failed.summary, blocked.summary]).toEqual(['AI가 fail', 'AI가 blocked']);
  });
});
