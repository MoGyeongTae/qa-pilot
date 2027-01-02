// 6종 테마에서 실제로 쓰는 글자·배경 조합의 WCAG 명암비를 계산해 4.5:1 미만을 표로 출력한다. (--all: 전체)
// 아래 KNOWN에 없는 미달이 하나라도 있으면 실패한다. 반투명 배경은 그 아래 바탕과 합성한다. 비활성 상태는 WCAG 예외라 제외한다.
import { THEMES } from '../packages/desktop/src/shared/themes.ts';

const parse = (c) => (c.startsWith('#') ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)).concat(1) : c.match(/[\d.]+/g).map(Number));
const over = (top, base) => { const [t, b] = [parse(top), parse(base)]; return `rgba(${[0, 1, 2].map((i) => t[i] * t[3] + b[i] * (1 - t[3])).join()},1)`; };
const lum = (c) => { const [r, g, b] = parse(c).map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

/**
 * 화면에서 쓰는 조합. 같은 조합은 한 번만 적고, 쓰는 곳이 여럿이면 함께 적는다. 새 조합을 쓰면 여기에 추가한다.
 * [글자, 배경, 쓰는 곳]. 배경이 'a > b'이면 b 위에 반투명한 a를 칠한 것이다.
 */
const PAIRS = {
  본문: [
    ['text', 'bg', '화면 제목, 입력창, 케이스 행, 고른 케이스, 패널의 줄, 취소됨·미실행 배지, Playwright 코드 미리보기'],
    ['text', 'surface', '카드, 모달, 알림, 툴팁, 버튼, 필터 칩, AI 실행·캐시 없음·예상 오류 태그, 실패 사유의 설명, 캐시 패널, 복구 이유, 세션 상태 배지와 안내, 환경·세션·메모 태그, 세션 선택 창, Playwright 내보내기의 요약과 제외한 이유'],
    ['text', 'sidebar', '왼쪽 메뉴'],
    ['text', 'titlebar', '앱 이름, 그룹 머리, 이전·현재 화면의 제목과 주소'],
    ['text', 'hover', '고른 메뉴, 버튼·칩 호버, 통과 유지·비교 대상 없음·0건·기존 오류, 예상 오류로 맞은 로그 줄'],
    ['text', 'info-bg > bg', '고른 스텝, 고른 실행 기록'],
  ],
  '보조 글자': [
    ['muted', 'bg', '화면 설명, 입력 안내, 실행 기록의 시각'],
    ['muted', 'surface', '카드의 설명, 입력 이름'],
    ['muted', 'sidebar', '메뉴의 구분 제목, 새 URL 추가'],
    ['muted', 'titlebar', '위쪽 경로, 고르지 않은 탭'],
    ['muted', 'hover', '고른 새 URL 추가 메뉴, 스텝·실행 기록 호버'],
    ['muted', 'info-bg > bg', '고른 스텝, 고른 실행 기록'],
  ],
  '주 버튼': [
    ['primary-fg', 'primary', '주 버튼'],
    ['primary-fg', 'primary-hover', '주 버튼 호버'],
  ],
  '채운 배지': [
    ['ok', 'ok-bg > bg', '통과·통과 전환, 수집된 오류 없음'],
    ['ok', 'ok-bg > surface', '통과·통과 전환, 모두 통과, 설치됨, 변경 후'],
    ['ok', 'ok-bg > titlebar', 'AI 연결됨'],
    ['ok', 'ok-bg > sidebar', '메뉴의 통과 수'],
    ['ok', 'ok-bg > hover', '고른 메뉴의 통과 수, 실행 기록 호버'],
    ['ok', 'ok-bg > info-bg > bg', '고른 실행 기록의 통과 수'],
    ['err', 'err-bg > bg', '실패·오류, 로그 줄'],
    ['err', 'err-bg > surface', '실패·오류, 변경 전, 위험 버튼 호버'],
    ['err', 'err-bg > sidebar', '메뉴의 통과 수'],
    ['err', 'err-bg > hover', '고른 메뉴의 통과 수, 실행 기록 호버'],
    ['err', 'err-bg > info-bg > bg', '고른 실행 기록의 통과 수'],
    ['warn', 'warn-bg > bg', '검증 불가·지속 실패, 로그 줄'],
    ['warn', 'warn-bg > surface', '검증 불가·지속 실패, API 급증, 마지막 스텝으로 대신함, 사용자 지정 CLI 주의, 세션 손상·만료·확인 불가, 운영 환경'],
    ['warn', 'warn-bg > titlebar', 'AI 연결 문제'],
    ['info', 'info-bg > bg', '실행 중·신규, 사이트 아이콘'],
    ['info', 'info-bg > surface', '실행 중·신규, 고른 필터 칩과 비교 방법, 사이트 아이콘'],
    ['info', 'info-bg > titlebar', '앱 버전'],
    ['info', 'info-bg > sidebar', '메뉴의 사이트 아이콘'],
    ['info', 'info-bg > hover', '고른 메뉴의 사이트 아이콘'],
    ['heal', 'heal-bg > bg', '복구 검토 필요'],
    ['heal', 'heal-bg > surface', '복구 검토 필요'],
    ['bg', 'err', '신규 실패·새 오류'],
  ],
  '채우지 않은 상태 글자': [
    ['ok', 'surface', 'KPI 숫자, 추이의 네모, 필수 충족 태그'],
    ['ok', 'titlebar', '스크린샷의 스텝 상태'],
    ['err', 'bg', '실행 스텝 오류, 고른 탭의 새 오류 수'],
    ['err', 'surface', 'KPI 숫자, 추이의 X, 위험 버튼, 스텝 오류, 실패 사유의 제목, 공격 진단의 결함'],
    ['err', 'titlebar', '스크린샷의 스텝 상태, 탭의 새 오류 수'],
    ['warn', 'surface', 'KPI 숫자, 캐시 + AI 복구 시도·예상 오류 손상·삭제된 세션·엣지케이스 공격 태그, 모달의 주의, 세션 선택 창의 상태, 자동으로 켠 운영 환경'],
    ['info', 'bg', '시작 화면의 링크'],
    ['info', 'surface', 'KPI 숫자, 캐시 0토큰·캐시 N% 태그, 카드의 링크'],
    ['heal', 'surface', 'KPI 숫자, 추이의 마름모, 자가복구 태그'],
  ],
};
/** 확정 팔레트에 원래 있던 미달. 색을 바꾸지 않기로 했으므로 표에만 보이고 실패로 치지 않는다. 새 미달을 여기에 넣어 숨기지 않는다. */
const KNOWN = {
  'muted / bg': ['catppuccin-latte', 'warm-sand'],
  'muted / surface': ['monokai'],
  'muted / sidebar': ['catppuccin-latte', 'warm-sand'],
  'muted / titlebar': ['catppuccin-latte', 'warm-sand'],
  'muted / hover': ['github-light', 'catppuccin-latte', 'warm-sand', 'monokai'],
  'muted / info-bg > bg': ['catppuccin-latte', 'warm-sand', 'monokai'],
  'primary-fg / primary': ['crimson-graphite'],
};

const rows = Object.entries(PAIRS).flatMap(([group, list]) => list.map(([fg, bg, where]) => ({ group, name: `${fg} / ${bg}`, fg, layers: bg.split(' > '), where })));
if (new Set(rows.map((r) => r.name)).size !== rows.length) throw new Error('같은 조합을 두 번 적었습니다.');
const color = (c, name) => { const value = name === 'primary-hover' ? over('rgba(0,0,0,0.12)', c.primary) : c[name]; if (!value) throw new Error(`모르는 색: ${name}`); return value; };
const measure = ({ colors: c }, { fg, layers }) => ratio(color(c, fg), layers.map((l) => color(c, l)).reduceRight((base, top) => over(top, base)));

const floor = (n) => (Math.floor(n * 100) / 100).toFixed(2); // 4.499를 4.50으로 올려 적지 않는다
const low = [];
console.log(`| 구분 | 글자 / 배경 | ${THEMES.map((t) => t.name).join(' | ')} | 쓰는 곳 |\n| --- | --- |${' ---: |'.repeat(THEMES.length)} --- |`);
for (const r of rows) {
  const values = THEMES.map((t) => measure(t, r));
  values.forEach((v, i) => { if (v < 4.5) low.push({ name: r.name, theme: THEMES[i] }); });
  if (process.argv.includes('--all') || values.some((v) => v < 4.5)) console.log(`| ${r.group} | ${r.name} | ${values.map((v) => (v < 4.5 ? `**${floor(v)}**` : floor(v))).join(' | ')} | ${r.where} |`);
}
const fresh = low.filter((l) => !KNOWN[l.name]?.includes(l.theme.id));
console.log(`\n조합 ${rows.length}개 × ${THEMES.length}종 중 4.5:1 미만 ${low.length}개 (굵게 표시). ${THEMES.map((t) => `${t.name} ${low.filter((l) => l.theme === t).length}`).join(', ')}`);
if (fresh.length) { console.error(`새로 4.5:1에 못 미치는 조합이 있습니다: ${fresh.map((l) => `${l.theme.name} ${l.name}`).join(', ')}`); process.exitCode = 1; }
else console.log('모두 전부터 있던 미달입니다(보조 글자, Crimson Graphite의 주 버튼). 새 미달은 없습니다.');
