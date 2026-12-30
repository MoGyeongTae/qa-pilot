import { compare, go, on, role, click, see, gone, shown, save, button, srcdoc, TEXT, MISS, MANY, list, rows } from './parity-helpers.js';

compare([
  // ── 요소 찾기 ──
  { name: '역할과 이름', html: button(''), steps: save },
  { name: '문구가 나오지 않음', html: '<button>저장</button>', steps: save, fails: TEXT },
  { name: '요소가 없음', html: '<p>빈 화면</p>', steps: save, fails: MISS },
  { name: '이름은 정확히 일치해야 함', html: button('', '저장하기'), steps: save, fails: MISS },
  { name: '숨은 요소는 세지 않음', html: `<button hidden>저장</button><button style="visibility:hidden">저장</button>${button('')}`, steps: save },
  { name: '같은 요소가 둘', html: `${button('')}<button>저장</button>`, steps: save, fails: MANY },
  { name: '늦게 나타나는 요소', html: `<div id="d"></div><p id="r"></p><script>setTimeout(()=>{d.innerHTML="<button onclick=\\"r.textContent='저장 완료'\\">저장</button>"},1500)</script>`, steps: save },
  { name: '순번', html: list(3), steps: [go(), click('삭제', { nth: 1, count: 3 }), see('1번 삭제됨')] },
  { name: '순번인데 개수가 늘어남', html: list(4), steps: [go(), click('삭제', { nth: 1, count: 3 }), see('1번 삭제됨')], fails: MANY },
  { name: '순번인데 하나만 남음', html: list(1), steps: [go(), click('삭제', { nth: 0, count: 3 }), see('0번 삭제됨')], fails: MANY },
  { name: '바깥 영역', html: rows, steps: [go(), click('삭제', { within: { selector: 'li', hasText: '배' } }), see('배 지움')] },
  { name: '글자 없는 바깥 영역', html: `<form onsubmit="return false">${button('')}</form><button>저장</button>`, steps: [go(), click('저장', { within: { selector: 'form' } }), see('저장 완료')] },
  { name: '라벨은 정확히 일치', html: '<label>이름 전체 <input></label><label>이름 <input oninput="r.textContent=this.value+\' 님\'"></label><p id="r"></p>', steps: [go(), on('fill', { by: 'label', value: '이름' }, '홍길동'), see('홍길동 님')] },
  { name: '라벨이 비슷하기만 함', html: '<label>이름 전체 <input></label>', steps: [go(), on('fill', { by: 'label', value: '이름' }, '홍길동'), see('홍길동')], fails: MISS },
  { name: '자리 표시 글자', html: '<input placeholder="검색어"><input placeholder="검색" oninput="r.textContent=this.value"><p id="r"></p>', steps: [go(), on('fill', { by: 'placeholder', value: '검색' }, '커피'), see('커피')] },
  { name: '글자로 찾기', html: '<span onclick="r.textContent=\'열림\'">열기</span><span>열기 전</span><p id="r"></p>', steps: [go(), on('click', { by: 'text', value: '열기' }), see('열림')] },
  { name: 'data-testid는 설정과 상관없음', html: '<b data-qa="go">x</b><button data-testid="go" onclick="r.textContent=\'갔음\'">이동</button><p id="r"></p>', steps: [go(), on('click', { by: 'testId', value: 'go' }), see('갔음')] },
  { name: 'CSS와 글자', html: '<button class="b">취소</button><button class="b" onclick="r.textContent=\'확인됨\'">확인</button><p id="r"></p>', steps: [go(), on('click', { by: 'css', value: 'button.b', hasText: '확인' }), see('확인됨')] },
  { name: '이름 없는 역할', html: '<input type="checkbox" onchange="r.textContent=\'켜짐\'"><p id="r"></p>', steps: [go(), on('click', role('checkbox')), see('켜짐')] },
  { name: '겹친 iframe', html: srcdoc(srcdoc(button(''), 'id="in"'), 'id="out"'), steps: [go(), click('저장', { frame: ['#out', '#in'] }), see('저장 완료')] },
  { name: '요소 표시 검증', html: button("document.body.append(Object.assign(document.createElement('h2'),{textContent:'결과'}))"), steps: [go(), click('저장'), shown(role('heading', '결과'))] },
  { name: '요소가 표시되지 않음', html: button(''), steps: [go(), click('저장'), shown(role('heading', '결과'))], fails: [/요소를 찾지 못했습니다/, /보여야 할 요소/] },
  // ── 문구 ──
  { name: '같은 문구가 여럿', html: `${button('q.textContent=\'저장 완료\'')}<p id="q"></p>`, steps: save },
  { name: '숨은 문구는 없는 것', html: `<button onclick="r.hidden=true;r.textContent='저장 완료'">저장</button><p id="r"></p>`, steps: save, fails: TEXT },
  { name: 'iframe 안의 문구', html: `<button onclick="f.srcdoc='저장 완료'">저장</button><iframe id="f"></iframe>`, steps: save },
  { name: '사라진 문구', html: '<p id="m">처리 중</p><button onclick="setTimeout(()=>m.remove(),300)">저장</button>', steps: [go(), see('처리 중'), click('저장'), gone('처리 중')] },
  { name: 'iframe 안에 남은 문구는 사라진 것이 아님', html: `<p id="m">처리 중</p><button onclick="m.remove()">저장</button>${srcdoc('처리 중')}`, steps: [go(), see('처리 중'), click('저장'), gone('처리 중')], fails: [/아직 보입니다/, /사라져야 할 문구/] },
]);
