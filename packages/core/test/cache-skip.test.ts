import { describe, expect, it } from 'vitest';
import { at, passWith, text, web } from './cache-helpers.js';
import { FakeLlm, refOf, run, type Move } from './helpers.js';

describe('캐시하지 않는 경우', () => {
  const click = (label: string, ...a: Parameters<typeof passWith>) => new FakeLlm((s, t) => (t === 1 ? ['click', { ref: refOf(s, `button "${label}"`) }] : passWith(...a)));
  it('검증이 없거나, 거짓이거나, 처음부터 참이면 이유를 남긴다', async () => {
    web.html = () => '<h1>제목</h1><button onclick="r.textContent=\'열림\'">열기</button><p id="r"></p>';
    const none = await at(click('열기'));
    expect(none).toMatchObject({ status: 'passed', cacheSkipReason: '코드로 확인한 검증이 없습니다.' });
    expect(none.cache).toBeUndefined();
    const wrong = await at(click('열기', text('없는 문구'), { type: 'url', value: '/nope' }));
    expect(wrong).toMatchObject({ status: 'passed', cacheSkipReason: '코드로 확인한 검증이 없습니다.' });
    const always = '첫 화면부터 이미 참인 검증뿐입니다.';
    expect((await at(click('열기', text('제목'), { type: 'url', value: '/' }))).cacheSkipReason).toBe(always);
    expect((await at(new FakeLlm((s, t) => (t === 1 ? ['click', { ref: refOf(s, 'button "열기"') }] : passWith({ type: 'element_visible', value: refOf(s, 'heading "제목"') }))))).cacheSkipReason).toBe(always);
    // 없던 문구가 없다는 검증은 근거로 치지 않는다.
    expect((await at(click('열기', { type: 'text_hidden', value: '없던 문구' }))).cacheSkipReason).toBe('코드로 확인한 검증이 없습니다.');
    // 참인 것과 거짓인 것이 섞이면 참인 것만 남는다.
    expect((await at(click('열기', text('없는 문구'), text('열림')))).cache!.steps.map((s) => s.value ?? s.action)).toEqual(['goto', 'click', '열림']);
  });
  it('비밀번호와 등록된 비밀 값은 어디에도 남기지 않는다', async () => {
    web.html = () => '<label>아이디 <input name="id"></label><label>비밀번호 <input type="password"></label><button onclick="r.textContent=\'환영합니다\'">로그인</button><p id="r"></p>';
    const login = (secrets: string[], fields: (s: string) => Move[]) => {
      const seen: string[] = [];
      const llm = new FakeLlm((s, t) => (t === 1 ? [...fields(s), ['click', { ref: refOf(s, 'button "로그인"') }]] : ['finish', { verdict: 'pass', summary: 'hunter2-secret 로 로그인함', assertions: [text('환영합니다')] }]));
      return at(llm, { secrets, onStep: (s) => seen.push(JSON.stringify(s)) }).then((r) => ({ r, all: JSON.stringify(r) + seen.join('') }));
    };
    const pw = await login([], (s) => [['fill', { intent: 'hunter2-secret 입력', ref: refOf(s, '비밀번호'), value: 'hunter2-secret' }]]);
    expect(pw.r).toMatchObject({ status: 'passed', cacheSkipReason: expect.stringContaining('민감한 입력값') });
    expect(pw.all).not.toContain('hunter2');
    const key = await login(['stored-key-123', 'hunter2-secret'], (s) => [['fill', { ref: refOf(s, '아이디'), value: 'stored-key-123' }]]);
    expect(key.r.cacheSkipReason).toContain('저장하면 안 되는 값');
    expect(key.all).not.toMatch(/stored-key-123|hunter2/);
  });
  it('등록 도메인 밖으로 나가려 한 실행은 캐시하지 않는다', async () => {
    const r = await run(new FakeLlm((s, t) => (t === 1 ? ['click', { ref: refOf(s, 'link "외부로 이동"') }] : t === 2 ? ['navigate', { path: '/blog' }] : passWith(text('hello 글')))), '/external');
    expect(r).toMatchObject({ status: 'passed', cacheSkipReason: expect.stringContaining('사이트 밖') });
  });
});
