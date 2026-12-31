import { compare, go, on, role, click, act, see, url, save, button, POPUP, TEXT, ALREADY, LEFT, list } from './parity-helpers.js';

compare([
  // ── 조작 ──
  { name: '라벨로 고르기', html: '<select aria-label="종류" onchange="r.textContent=\'값 \'+this.value"><option>-</option><option value="1">2</option><option value="2">3</option></select><p id="r"></p>', steps: [go(), on('select', role('combobox', '종류'), '2'), see('값 1')] },
  { name: '값으로 고르기', html: '<select aria-label="종류" onchange="r.textContent=\'값 \'+this.value"><option>-</option><option value="food">식비</option></select><p id="r"></p>', steps: [go(), on('select', role('combobox', '종류'), 'food'), see('값 food')] },
  { name: '고를 것이 없음', html: '<select aria-label="종류"><option>-</option></select>', steps: [go(), on('select', role('combobox', '종류'), 'food'), see('값')], fails: [/selectOption|Timeout/, /selectOption[\s\S]*Timeout/] },
  { name: '요소에 키 누르기', html: '<input aria-label="a" autofocus onkeydown="r.textContent=\'a \'+event.key"><input aria-label="b" onkeydown="r.textContent=\'b \'+event.key"><p id="r"></p>', steps: [go(), on('press', role('textbox', 'b'), 'Enter'), see('b Enter')] },
  { name: '포커스에 키 누르기', html: '<input aria-label="a" onkeydown="r.textContent=\'a \'+event.key"><p id="r"></p>', steps: [go(), on('click', role('textbox', 'a')), act('press', 'Escape'), see('a Escape')] },
  { name: '새로고침', html: '<p id="r"></p><script>r.textContent=(sessionStorage.n=Number(sessionStorage.n||0)+1)+"번째 방문"</script>', steps: [go(), act('reload'), see('2번째 방문')] },
  { name: '뒤로 가기', html: '<a href="sub/next">다음</a>', steps: [go(), on('click', role('link', '다음')), url('/sub/next'), act('go_back'), url('/')] },
  { name: '아래로 스크롤', html: '<div style="height:5000px"></div><p id="r" style="position:fixed;top:0"></p><script>onscroll=()=>r.textContent=scrollY>innerHeight*.7&&scrollY<innerHeight*.9?"내려감":"다른 위치"</script>', steps: [go(), act('scroll', 'down'), see('내려감')] },
  { name: '위로 스크롤', html: '<div style="height:5000px"></div><p id="r" style="position:fixed;top:0"></p><script>onscroll=()=>r.textContent=scrollY?"중간":"맨 위"</script>', steps: [go(), act('scroll', 'down'), see('중간'), act('scroll', 'up'), see('맨 위')] },
  { name: '기다리기', html: '<p id="r">0</p><script>const t=Date.now();setInterval(()=>{r.textContent=Date.now()-t>900?"지남":"아직"},50)</script>', steps: [go(), act('wait', '1'), see('지남')] },
  { name: '대화상자는 기본이 취소', html: '<button onclick="r.textContent=confirm(\'삭제?\')?\'지움\':\'취소함\'">삭제</button><p id="r"></p>', steps: [go(), click('삭제'), see('취소함')] },
  { name: '확인으로 바꾸기 전의 대화상자', html: '<button onclick="r.textContent=confirm(\'삭제?\')?\'지움\':\'취소함\'">삭제</button><p id="r"></p>', steps: [go(), click('삭제'), act('set_dialog', 'accept'), see('지움')], fails: TEXT },
  { name: '확인으로 바꾼 뒤의 대화상자', html: '<button onclick="r.textContent=confirm(\'삭제?\')?\'지움\':\'취소함\'">삭제</button><p id="r"></p>', steps: [go(), act('set_dialog', 'accept'), click('삭제'), see('지움')] },
  { name: '입력하는 대화상자', html: '<button onclick="r.textContent=prompt(\'이름?\')+\' 님\'">이름</button><p id="r"></p>', steps: [go(), act('set_dialog', 'accept', { promptText: '영희' }), click('이름'), see('영희 님')] },
  // ── 주소 ──
  { name: '쿼리와 해시가 더 있는 주소', html: '<a href="sub/next/?a=1#x">다음</a>', steps: [go(), on('click', role('link', '다음')), url('/sub/next')] },
  { name: '기대한 쿼리와 다른 주소', html: '<a href="sub/next?a=1">다음</a>', steps: [go(), on('click', role('link', '다음')), url('/sub/next?a=2')], fails: [/주소가 다릅니다/, /주소: http/] },
  { name: '기대한 해시와 다른 주소', html: '<a href="sub/next#b">다음</a>', steps: [go(), on('click', role('link', '다음')), url('/sub/next#a')], fails: [/주소가 다릅니다/, /주소: http/] },
  { name: '하위 경로 밖의 주소', html: '<p>안</p>', steps: [go('/s/200/other?q=1', true), url('/s/200/other', true), see('화면 200')] },
  { name: '파일 이름이 있는 Base URL', html: '<a href="sub/next">다음</a>', base: (home) => `${home}index.html`, steps: [go(), on('click', role('link', '다음')), url('/sub/next')] },
  { name: 'www로 넘어간 주소', html: `<p id="r"></p><script>location.host.startsWith('www.')?r.textContent='도착':location.replace(location.href.replace('//','//www.'))</script>`, base: (home, port) => `http://localhost:${port}${new URL(home).pathname}`, steps: [go(), see('도착'), url('/')] },
  // ── 새 창과 사이트 밖 ──
  { name: '새 탭을 따라감', html: `<button onclick="${POPUP}">열기</button>`, steps: [go(), click('열기'), see('화면 tab'), click('안쪽'), see('안쪽 눌림')] },
  { name: '새 탭이 스스로 닫히면 돌아옴', html: `<button onclick="${POPUP}">열기</button><button onclick="r.textContent='돌아옴'">원래</button><p id="r"></p>`, steps: [go(), click('열기'), click('닫기'), click('원래'), see('돌아옴')] },
  { name: '외부 새 창', html: `<button onclick="window.open('OUT/x');r.textContent='저장 완료'">저장</button><p id="r"></p>`, steps: save, fails: LEFT },
  { name: '외부로 이동', html: '<a href="OUT/x">저장</a><p>저장 완료</p>', steps: [go(), on('click', role('link', '저장')), see('저장 완료')], fails: [/이미 모두|사이트 밖/, /이미|모두 참|사이트 밖/] },
  { name: '외부로 이동을 막아도 실패', html: `<button onclick="r.textContent='저장 완료';location.href='OUT/x'">저장</button><p id="r"></p>`, steps: save, fails: LEFT },
  { name: '리다이렉트로 외부에 도착', html: '<a href="/away">가기</a>', steps: [go(), on('click', role('link', '가기')), see('바깥')], fails: LEFT },
  // ── 이미 참인 결과 ──
  { name: '조작 전부터 참', html: '<button>저장</button><p>저장 완료</p>', steps: save, fails: ALREADY },
  { name: '조작 전에 참이 아닌 것이 하나라도 있음', html: `<p>제목</p>${button('')}`, steps: [...save, see('제목')] },
  { name: '느린 목록에 이미 있음', html: `<button>저장</button><p id="r"></p><script>fetch('/s/200/list?late=2600').then(()=>{r.textContent='저장 완료'})</script>`, steps: save, fails: ALREADY },
  { name: '조작이 없는 케이스', html: '<h1>제목</h1>', steps: [go(), see('제목')] },
]);
