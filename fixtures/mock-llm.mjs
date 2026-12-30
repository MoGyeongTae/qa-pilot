// OpenAI Chat Completions 형식을 흉내 내는 로컬 모의 LLM. 실제 AI가 아니라 정해진 규칙으로 답한다.
import { createServer } from 'node:http';
import { listen } from './listen.mjs';

export const DRAFT = { suites: [
  { name: '지출 · 수입 관리 (핵심 흐름)', cases: [
    { title: '지출 항목(12,000원) 추가 시 목록과 월 합계에 즉시 반영', path: '/', steps: '항목명과 금액을 입력하고 지출 추가를 누른다', expected: '목록에 항목이 보이고 합계가 늘어난다' },
    { title: '금액에 음수(-5000) 입력 후 저장 시 유효성 에러 노출 및 저장 차단', path: '/', steps: '금액에 -5000을 입력하고 저장한다', expected: '에러 안내가 보이고 저장되지 않는다' },
  ] },
  { name: '탐색', cases: [{ title: '상품 목록에서 상세로 이동', path: '/products', steps: '첫 상품을 누른다', expected: '상품 상세 화면이 열린다' }] },
] };

const ref = (snap, needle) => /\[ref=((?:f\d+)?e\d+)\]/.exec(snap.split('\n').find((l) => l.includes(needle) && l.includes('[ref=')) ?? '')?.[1] ?? 'e0';
const call = (name, args) => ({ name, args });
const add = (s, title, amount) => [
  call('fill', { intent: `항목명 '${title}' 입력`, ref: ref(s, '항목명'), value: title }),
  call('fill', { intent: `금액 '${amount}' 입력`, ref: ref(s, '금액'), value: String(amount) }),
  call('click', { intent: "'지출 추가' 버튼 클릭", ref: ref(s, 'button "지출 추가"') }),
];
// 통과할 때는 실제 모델에 요구하는 것과 같이 코드로 확인할 근거를 함께 낸다.
const finish = (verdict, summary, ...assertions) => [call('finish', { verdict, summary, ...(assertions.length ? { assertions } : {}) })];
const text = (value) => ({ type: 'text_visible', value });

export function decide(caseText, snap, turn) {
  if (caseText.includes('메인 화면')) return snap.includes('heading "상품"') ? [call('finish', { verdict: 'pass', summary: '메인 화면에 상품 제목이 보입니다.', assertions: [{ type: 'element_visible', value: ref(snap, 'heading "상품"') }], first_screen_only: true })] : finish('fail', '메인 화면에 상품 제목이 없습니다.');
  if (caseText.includes('무한')) return [call('scroll', { intent: '계속 스크롤', direction: 'down' })];
  if (caseText.includes('음수')) return turn === 1 ? add(snap, '테스트 지출', -5000) : finish('fail', '음수 금액을 저장했지만 유효성 안내가 표시되지 않았습니다. 화면은 저장 전과 같은 상태로 남아 있습니다.');
  if (caseText.includes('지출 항목')) return turn === 1 ? add(snap, '택시', 12000) : snap.includes('택시 · 12,000원') ? finish('pass', '택시 12,000원이 목록에 표시되고 월 합계가 갱신되었습니다.', text('택시 · 12,000원')) : finish('fail', '추가한 항목이 목록에 보이지 않습니다.');
  if (caseText.includes('상품')) return turn === 1 ? [call('click', { intent: '첫 상품 링크 클릭', ref: ref(snap, 'link "상품 1"') })] : snap.includes('상품 상세') ? finish('pass', '상품 상세 화면이 열렸습니다.', text('상품 상세'), { type: 'url', value: '/product/1' }) : finish('fail', '상세 화면이 열리지 않았습니다.');
  if (caseText.includes('내 정보')) return snap.includes('heading "내 정보"') ? finish('pass', '로그인 상태로 내 정보가 표시되었습니다.', text('내 정보')) : finish('blocked', '로그인이 필요합니다.');
  return finish('blocked', '모의 LLM이 모르는 케이스입니다.');
}

/** 자가복구 질문에 답한다. 기존 요소와 역할이 같은 요소가 화면에 하나뿐이면 그것을 고른다. */
export function heal(prompt) {
  const role = /기존 요소: (?:.* > )?(\w+)/.exec(prompt)?.[1];
  const rows = prompt.slice(prompt.indexOf('현재 화면')).split('\n').filter((l) => new RegExp(`- '?${role} "[^"]*".*\\[ref=`).test(l) && !l.includes('상품 2'));
  const id = rows.length === 1 ? /\[ref=((?:f\d+)?e\d+)\]/.exec(rows[0])[1] : '';
  return id ? { status: 'found', ref: id, reason: `이름만 바뀐 같은 ${role}입니다.` } : { status: 'not_found', ref: '', reason: '맞는 요소가 없습니다.' };
}

export async function startMockLlm({ delayMs = 150 } = {}) {
  const requests = [];
  /** hold에 Promise를 넣으면 그것이 끝날 때까지 응답하지 않는다. */
  const control = { hold: null };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    requests.push({ url: req.url, auth: req.headers.authorization, body });
    let message;
    if (body.response_format?.json_schema.name === 'heal_element') message = { role: 'assistant', content: JSON.stringify(heal(body.messages.at(-1).content)) };
    else if (body.response_format) message = { role: 'assistant', content: JSON.stringify(DRAFT) };
    else if (!body.tools) message = { role: 'assistant', content: '확인' };
    else {
      const user = body.messages.find((m) => m.role === 'user').content;
      const caseText = user.slice(0, user.indexOf('</test_case>'));
      const last = body.messages.findLast((m) => typeof m.content === 'string' && m.content.includes('<page_data_')).content;
      const turn = body.messages.filter((m) => m.role === 'assistant').length + 1;
      message = { role: 'assistant', content: null, tool_calls: decide(caseText, last, turn).map((c, i) => ({ id: `call_${turn}_${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) };
    }
    await (control.hold ?? new Promise((r) => setTimeout(r, delayMs)));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: Math.round(raw.length / 3), completion_tokens: 80 } }));
  });
  await listen(server);
  return { url: `http://127.0.0.1:${server.address().port}/v1`, requests, control, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
