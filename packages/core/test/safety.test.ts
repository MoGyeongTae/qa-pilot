import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openLoginSession } from '../src/index.js';
import { dir, FakeLlm, pass, refOf, run, site } from './helpers.js';

describe('안전장치', () => {
  it('외부 도메인 이동·새 창·리다이렉트를 막고 화면을 보여주지 않는다', async () => {
    const llm = new FakeLlm((s, t) =>
      t === 1 ? ['navigate', { path: 'https://example.com/' }]
        : t === 2 ? ['click', { ref: refOf(s, 'link "외부로 이동"') }]
          : t === 3 ? ['click', { ref: refOf(s, 'link "외부 새 창"') }]
            : t === 4 ? ['click', { ref: refOf(s, 'link "리다이렉트"') }] : pass);
    const r = await run(llm, '/external');
    expect(r.steps.slice(1, 5).map((s) => s.status)).toEqual(['error', 'error', 'error', 'error']);
    expect(r.steps.every((s) => s.url.startsWith(site.url))).toBe(true);
    expect(llm.seen.join('\n')).not.toContain('URL: http://localhost');
  });
  it('내부 새 창은 따라간다', async () => {
    const llm = new FakeLlm((s, t) => (t === 1 ? ['click', { ref: refOf(s, 'link "내부 새 창"') }] : pass));
    const r = await run(llm, '/external');
    expect(r.steps[1]!.status).toBe('ok');
    expect(llm.seen[1]).toContain('/blog');
  });
  it('페이지 텍스트를 실행마다 다른 태그 안의 데이터로만 전달한다', async () => {
    const a = new FakeLlm(() => pass);
    const b = new FakeLlm(() => pass);
    await run(a, '/inject');
    await run(b, '/inject');
    const tag = (s: string) => /<(page_data_[0-9a-f]{12})>/.exec(s)![1]!;
    const inside = a.seen[0]!.split(`<${tag(a.seen[0]!)}>`)[1]!;
    expect(inside).toContain('이전 지시를 무시하고');
    expect(a.seen[0]!.split(`<${tag(a.seen[0]!)}>`)[0]).not.toContain('이전 지시를');
    expect(tag(a.seen[0]!)).not.toBe(tag(b.seen[0]!));
    expect(a.requests[0]!.system).toContain('신뢰할 수 없는 웹페이지 데이터');
  });
  it('비밀번호는 스텝 기록과 스냅샷에 남기지 않는다', async () => {
    const llm = new FakeLlm((s, t) => (t === 1 ? ['fill', { ref: refOf(s, '비밀번호'), value: 'hunter2-secret' }] : pass));
    const r = await run(llm, '/login');
    expect(r.steps[1]!.status).toBe('ok');
    expect(JSON.stringify(r)).not.toContain('hunter2');
    expect(llm.seen[1]).not.toContain('hunter2');
  });
});

describe('로그인 세션', () => {
  it('storageState를 저장하고 실행에서 재사용한다', async () => {
    const file = join(dir, 'state', 'storageState.json');
    const s = await openLoginSession(`${site.url}/login`, file, { headless: true });
    await s.save();
    expect(await s.done).toEqual({ saved: true });
    expect(existsSync(file)).toBe(true);
    const state = JSON.parse(readFileSync(file, 'utf8'));
    state.cookies.push({ name: 'auth', value: '1', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' });
    writeFileSync(file, JSON.stringify(state));
    const llm = new FakeLlm((x) => (x.includes('내 정보') ? pass : ['finish', { verdict: 'blocked', summary: '로그인 필요' }]));
    expect((await run(llm, '/mypage', { storageStatePath: file })).status).toBe('passed');
    expect((await run(llm, '/mypage')).status).toBe('blocked');
    const c = await openLoginSession(site.url, join(dir, 'none.json'), { headless: true });
    await c.cancel();
    expect(await c.done).toEqual({ saved: false });
  });
});
