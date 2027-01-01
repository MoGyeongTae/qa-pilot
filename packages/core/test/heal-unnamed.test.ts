import { describe, expect, it } from 'vitest';
import { at, banned, passWith, text, web } from './cache-helpers.js';
import { FakeLlm, refOf } from './helpers.js';
import { cacheOf, click, Healer, healRun, mount, see, testCase } from './heal-helpers.js';

const cache = cacheOf(click('저장'), see('저장 완료'));
const svg = (inner = '', attrs = '') => `<svg ${attrs} width="24" height="24">${inner}<rect width="24" height="24"/></svg>`;
const img = (attrs: string) => `<img ${attrs} width="24" height="24" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E">`;
let seq = 0;
/** 누르면 서버에 흔적이 남고 완료 문구가 뜬다. 잘못 눌렀다면 통과해 버리는 화면이다. */
async function heal(body: string, choose: RegExp) {
  const hit = `/api/touched-u${++seq}`;
  const llm = new Healer((s) => ({ status: 'found', ref: /\[ref=((?:f\d+)?e\d+)\]/.exec(s.split('\n').find((l) => choose.test(l)) ?? '')?.[1] ?? 'e99999' }));
  const r = await healRun(`${body.replaceAll('TOUCH', `fetch('${hit}');r.textContent='저장 완료'`)}<p id="r"></p>`, llm, cache);
  return { r, touched: web.hits.includes(hit) };
}
const BUTTON = /- button/;
// 이름 없는 svg는 스냅샷에 나오지 않아 AI가 고를 수 없다. 안쪽 요소는 아래 두 모양일 때 ref가 붙는다.
const icon = `<span style="cursor:pointer">${svg()}</span>`;
const ICON = /- generic \[ref=\w+\] \[cursor=pointer\]/;
const namedSvg = svg('', 'role="img" aria-label="아이콘"');
const SVG = /- img "아이콘"/;

describe.concurrent('이름 없는 요소는 자가복구로 누르지 않는다', () => {
  it.each<[string, string, RegExp]>([
    ['svg만 있는 버튼', `<button onclick="TOUCH">${svg()}</button>`, BUTTON],
    ['안쪽 아이콘을 골라도', `<button onclick="TOUCH">${icon}</button>`, ICON],
    ['alt가 빈 이미지', `<button onclick="TOUCH">${img('alt=""')}</button>`, BUTTON],
    ['기호', '<button onclick="TOUCH">×</button>', BUTTON],
    ['+', '<button onclick="TOUCH">+</button>', BUTTON],
    ['이모지', '<button onclick="TOUCH">🗑️</button>', BUTTON],
    ['아이콘 글꼴 문자', '<button onclick="TOUCH" aria-label="&#xf1f8;"><i>&#xf1f8;</i></button>', BUTTON],
    ['글꼴의 ::before 문자', '<style>.t::before{content:"\\f1f8"}</style><button class="t" onclick="TOUCH"></button>', BUTTON],
    ['공백과 보이지 않는 글자', '<button onclick="TOUCH" aria-label=" &#x3164; "></button>', BUTTON],
    ['아이콘 옆 개수', `<button onclick="TOUCH">${svg()}<span>3</span></button>`, BUTTON],
    ['글자가 있는 카드 안의 이름 없는 버튼', `<div onclick="void 0"><p>메모를 저장하는 카드</p><button onclick="event.stopPropagation();TOUCH">${svg()}</button></div>`, BUTTON],
    ['글자가 있는 카드 안의 아이콘', `<div onclick="TOUCH"><p>메모를 저장하는 카드</p>${icon}</div>`, ICON],
    ['가운데에 이름 없는 버튼이 있는 넓은 영역', `<div tabindex="0" role="treeitem" style="width:300px;text-align:center">메모 저장<br><button onclick="TOUCH">${svg()}</button><br>끝</div>`, /- treeitem/],
  ])('%s', async (_n, body, choose) => {
    const { r, touched } = await heal(body, choose);
    expect(r).toMatchObject({ status: 'failed', failedStep: 2, executionMode: 'cached', usage: { llmCalls: 1 }, heals: [{ stepIndex: 2, error: expect.stringMatching(/이름 없는 .*누르지 않았습니다.*AI로 강제 재실행/) }] });
    expect(r.summary).toMatch(/이름 없는 .*누르지 않았습니다.*"AI로 강제 재실행"/);
    expect(r.heals![0]!.afterLocator).toBeUndefined();
    expect(r.proposedCache).toBeUndefined();
    expect(touched).toBe(false);
  });
});

describe.concurrent('이름을 알 수 있으면 복구한다', () => {
  it.each<[string, string, RegExp]>([
    ['aria-label', `<button aria-label="보관" onclick="TOUCH">${svg()}</button>`, BUTTON],
    ['title', `<button title="보관" onclick="TOUCH">${svg()}</button>`, BUTTON],
    ['alt', `<button onclick="TOUCH">${img('alt="보관"')}</button>`, BUTTON],
    ['aria-labelledby', `<b id="n">보관</b><button aria-labelledby="n" onclick="TOUCH">${svg()}</button>`, BUTTON],
    ['이름 있는 버튼의 안쪽 아이콘', `<button aria-label="보관" onclick="TOUCH">${icon}</button>`, ICON],
    ['이름 있는 버튼의 안쪽 svg', `<button aria-label="보관" onclick="TOUCH">${namedSvg}</button>`, SVG],
    ['짧은 글자 1', '<button onclick="TOUCH">1</button>', BUTTON],
    ['짧은 글자 A', '<button onclick="TOUCH">A</button>', BUTTON],
    ['연결된 label', '<label for="c">보관</label><input id="c" type="checkbox" onclick="TOUCH">', /- checkbox/],
  ])('%s', async (_n, body, choose) => {
    const { r, touched } = await heal(body, choose);
    expect(r).toMatchObject({ status: 'passed', executionMode: 'self-healed' });
    expect(r.proposedCache).toBeDefined();
    expect(touched).toBe(true);
  });
});

describe.concurrent('위험 단어는 감싸는 버튼의 이름으로 본다', () => {
  it.each<[string, string, RegExp]>([
    ['안쪽 svg, aria-label', `<button aria-label="삭제" onclick="TOUCH">${namedSvg}</button>`, SVG],
    ['안쪽 아이콘, 버튼 글자', `<button onclick="TOUCH">${icon} 바로 결제</button>`, ICON],
    ['안쪽 아이콘, aria-labelledby', `<b id="n">탈퇴</b><button aria-labelledby="n" onclick="TOUCH">${icon}</button>`, ICON],
  ])('%s', async (_n, body, choose) => {
    const { r, touched } = await heal(body, choose);
    expect(r).toMatchObject({ status: 'failed', heals: [{ error: expect.stringContaining('결제·삭제·탈퇴·발송') }] });
    expect(touched).toBe(false);
  });
});

it('입력란은 이름이 없어도 복구한다', async () => {
  const r = await healRun(`<input oninput="r.textContent='저장 완료'"><p id="r"></p>`, new Healer((s) => ({ status: 'found', ref: refOf(s, 'textbox') })),
    cacheOf({ action: 'fill', intent: '메모 입력', locator: { by: 'role', value: 'textbox', name: '메모' }, value: '글' }, see('저장 완료')));
  expect(r).toMatchObject({ status: 'passed', executionMode: 'self-healed' });
});

it('AI 실행은 이름 없는 아이콘 버튼도 누르고, 위치로 캐시해 AI 없이 재실행한다', async () => {
  const baseUrl = mount(`<button onclick="r.textContent='다른 버튼'">${svg()}</button><button onclick="r.textContent='저장 완료'">${svg()}</button><p id="r"></p>`);
  const noPath = { ...testCase, path: '' }; // '/'이면 AI 실행은 호스트 루트에서 시작한다
  const ai = await at(new FakeLlm((s, t) => (t === 1 ? ['click', { intent: '저장', ref: [...s.matchAll(/- button.*?\[ref=(e\d+)\]/g)][1]![1] }] : passWith(text('저장 완료')))), { baseUrl, testCase: noPath });
  expect(ai).toMatchObject({ status: 'passed', executionMode: 'ai' });
  expect(ai.cache!.steps[1]!.locator).toMatchObject({ nth: 1, count: 2 });
  const llm = banned();
  expect(await at(llm, { baseUrl, testCase: noPath, cache: ai.cache!, selfHealingEnabled: true })).toMatchObject({ status: 'passed', executionMode: 'cached', usage: { llmCalls: 0 } });
  expect(llm.calls).toBe(0);
});
