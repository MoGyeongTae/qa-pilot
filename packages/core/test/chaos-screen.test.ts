import { describe, expect, it } from 'vitest';
import { html } from './auth-headers-helpers.js';
import { kinds, list, see, show, strike } from './chaos-helpers.js';

const err = { mode: 'api_error', statusCode: 500 } as const;
const spinner = `<style>@keyframes s { to { transform: rotate(1turn) } } .spinner { width: 20px; height: 20px; animation: s 1s linear infinite }</style>`;

describe('로딩과 빈 화면의 거짓 판정', () => {
  const load = "out.innerHTML = '<div aria-busy=true class=spinner></div>'";
  it('끝나지 않는 로딩은 실패, 몇 번 다시 시도한 뒤 안내하면 통과다', async () => {
    const [stuck, retry] = [spinner + list('', load), `${spinner}<h1>목록</h1><div id="out"><div class="spinner"></div></div><script>(async () => { for (const ms of [1000, 2000, 4000, 0]) { if ((await fetch('/api/items')).ok) break; await new Promise((r) => setTimeout(r, ms)); } out.textContent = '실패했습니다'; })();</script>`];
    show(stuck);
    expect(kinds(await strike(err, [see('상품 커피')]))).toEqual(['stuck_loading']);
    show(retry);
    expect(await strike(err, [see('목록')])).toMatchObject({ status: 'passed', chaos: { applied: 4, errorNoticeDetected: true } });
  }, 90_000);
  it.each([
    ['canvas', '<canvas width="200" height="100"></canvas>'],
    ['iframe', '<iframe src="/frame" width="200" height="100"></iframe>'],
    ['열린 Shadow DOM', "<x-a></x-a><script>document.querySelector('x-a').attachShadow({ mode: 'open' }).innerHTML = '<p>그림자 글</p>'</script>"],
    ['닫힌 Shadow DOM', "<x-b style=\"display:block\"></x-b><script>document.querySelector('x-b').attachShadow({ mode: 'closed' }).innerHTML = '<p>닫힌 글</p>'</script>"],
    ['이미지', '<img width="200" height="100" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">'],
    ['배경 이미지', '<div style="width:200px;height:100px;background:url(data:image/gif;base64,R0lGODlhAQABAAAAACw=)"></div>'],
    ['원래 빈 화면', ''],
    ['원래 있던 aria-busy', '<div aria-busy="true">글</div>'],
    ['이름만 스피너인 숨은 요소', '<p>글</p><div class="spinner" hidden>로딩 중</div><div class="loading-box">글</div>'],
    ['계속 폴링', "<p>글</p><script>setInterval(() => fetch('/api/poll'), 700)</script>"],
  ])('%s는 결함이 아니다', async (_name, body) => {
    show(`${body}<script>fetch('/api/items')</script>`, (req, res) => req.url === '/frame' && (html(res, '틀'), true));
    const r = await strike(err, [{ action: 'assert_url', intent: '주소', relativePath: '/' }]);
    expect(r, r.summary).toMatchObject({ status: 'passed', chaos: { findings: [] } });
  }, 60_000);
  it.each([
    ['Next', "const p = document.createElement('nextjs-portal'); document.body.append(p); p.attachShadow({ mode: 'open' }).innerHTML = '<div data-nextjs-dialog>Unhandled</div>'"],
    ['Next 배포판', "root.textContent = 'Application error: a client-side exception has occurred (see the browser console for more information).'"],
    ['Vite', "document.body.append(document.createElement('vite-error-overlay'))"],
  ])('%s의 오류 화면은 렌더링 중단이다', async (_name, fail) => {
    show(list(fail));
    expect(kinds(await strike(err, [see('상품 커피')]))).toEqual(['render_crash']);
  }, 60_000);
  it('오류가 없는 Next 개발 도구는 오류 화면이 아니다', async () => {
    show(list("const p = document.createElement('nextjs-portal'); document.body.append(p); p.attachShadow({ mode: 'open' }).innerHTML = '<div data-nextjs-toast>N</div>'"));
    expect((await strike(err, [see('상품 커피')])).status).toBe('passed');
  }, 60_000);
});
