// 6종 테마에서 실제로 쓰는 글자·배경 조합의 WCAG 명암비를 계산해 4.5:1 미만을 표로 출력한다. (--all: 전체)
// 반투명 배경은 그 아래 바탕과 합성한다. 비활성 상태는 WCAG 예외라 제외한다.
import { THEMES } from '../packages/desktop/src/shared/themes.ts';

const parse = (c) => (c.startsWith('#') ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)).concat(1) : c.match(/[\d.]+/g).map(Number));
const over = (top, base) => { const [t, b] = [parse(top), parse(base)]; return `rgba(${[0, 1, 2].map((i) => t[i] * t[3] + b[i] * (1 - t[3])).join()},1)`; };
const lum = (c) => { const [r, g, b] = parse(c).map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

const CACHE = '캐시 표시';
const HEAL = '자가복구 표시';
const COMPARE = '회귀 비교 표시';
const BOARD = '배지·대시보드·리포트';
function pairs(c) {
  const out = [];
  const add = (group, name, fg, bg) => out.push({ group, name, ratio: ratio(fg, bg) });
  for (const b of ['bg', 'surface', 'sidebar', 'titlebar', 'hover']) add('본문', `text / ${b}`, c.text, c[b]);
  for (const b of ['bg', 'surface', 'sidebar', 'titlebar', 'hover']) add('보조 글자', `muted / ${b}`, c.muted, c[b]);
  for (const b of ['bg', 'surface']) add('보조 글자', `muted / info-bg (${b} 위, 선택한 행)`, c.muted, over(c['info-bg'], c[b]));
  add('주 버튼', 'primary-fg / primary', c['primary-fg'], c.primary);
  add('주 버튼', 'primary-fg / primary 호버 (검정 12%)', c['primary-fg'], over('rgba(0,0,0,0.12)', c.primary));
  // 배지가 놓이는 바탕: 화면(bg), 카드(surface), 타이틀바, 사이드바와 그 선택 항목(hover)
  const on = { ok: ['bg', 'surface', 'titlebar', 'sidebar', 'hover'], err: ['bg', 'surface', 'sidebar', 'hover'], warn: ['bg', 'surface', 'titlebar'], info: ['bg', 'surface', 'titlebar', 'sidebar', 'hover'] };
  for (const [s, bases] of Object.entries(on)) for (const b of bases) add('상태 배지', `${s} / ${s}-bg (${b} 위)`, c[s], over(c[`${s}-bg`], c[b]));
  // 리포트의 실행 기록에서 선택한 행은 info-bg로 칠해지고 그 위에 통과 수 배지가 놓인다.
  for (const s of ['ok', 'err']) add('상태 배지', `${s} / ${s}-bg (선택한 실행 기록 위)`, c[s], over(c[`${s}-bg`], over(c['info-bg'], c.bg)));
  for (const [s, b] of [['ok', 'surface'], ['ok', 'titlebar'], ['err', 'surface'], ['err', 'titlebar'], ['warn', 'surface'], ['info', 'surface'], ['info', 'bg']]) add('상태 글자', `${s} / ${b}`, c[s], c[b]);
  // 캐시 배지, 캐시 미리보기 패널(surface), 실행 방식 배지. 새로 만든 표시라 모두 4.5:1을 넘어야 한다.
  add(CACHE, '캐시 0토큰: info / info-bg (케이스 행)', c.info, over(c['info-bg'], c.bg));
  add(CACHE, '캐시 없음: text / bg (케이스 행)', c.text, c.bg);
  add(CACHE, '캐시 0토큰: info / info-bg (실행 배너)', c.info, over(c['info-bg'], c.surface));
  add(CACHE, '캐시 + AI 복구 시도: warn / surface (태그)', c.warn, c.surface);
  add(CACHE, 'AI 실행·캐시 없음: text / surface (태그)', c.text, c.surface);
  add(CACHE, '캐시 패널: text / surface', c.text, c.surface);
  add(CACHE, '실행 스텝 오류: err / bg', c.err, c.bg);
  // 검토 필요·자가복구 태그와 변경 전·후. 제안 카드와 대시보드 영역의 바탕은 surface다.
  for (const b of ['bg', 'surface']) {
    add(HEAL, `복구 검토 필요: heal / heal-bg (${b} 위)`, c.heal, over(c['heal-bg'], c[b]));
    add(HEAL, `자가복구, 추이의 마름모: heal / ${b}`, c.heal, c[b]);
  }
  add(HEAL, '변경 전: err / err-bg (surface 위)', c.err, over(c['err-bg'], c.surface));
  add(HEAL, '변경 후: ok / ok-bg (surface 위)', c.ok, over(c['ok-bg'], c.surface));
  add(HEAL, '대시보드 확인 필요 숫자: heal / surface', c.heal, c.surface);
  add(HEAL, '설명과 이유: text / surface', c.text, c.surface);
  // 상태 변화 배지는 리포트 제목 줄(bg), 비교 바와 워크스페이스 요약(surface), 케이스 행(bg)에 놓인다. 배지를 채운 색은 바탕과 무관하다.
  add(COMPARE, '신규 실패·새 오류: bg / err', c.bg, c.err);
  for (const b of ['bg', 'surface']) {
    add(COMPARE, `통과 전환: ok / ok-bg (${b} 위)`, c.ok, over(c['ok-bg'], c[b]));
    add(COMPARE, `지속 실패: warn / warn-bg (${b} 위)`, c.warn, over(c['warn-bg'], c[b]));
    add(COMPARE, `신규: info / info-bg (${b} 위)`, c.info, over(c['info-bg'], c[b]));
    add(COMPARE, `설명: text / ${b}`, c.text, c[b]);
  }
  add(COMPARE, 'API 급증, 마지막 스텝으로 대신함: warn / warn-bg (surface 위)', c.warn, over(c['warn-bg'], c.surface));
  for (const s of ['err', 'warn']) add(COMPARE, `기존 오류 배지: text / ${s}-bg (로그 줄)`, c.text, over(c[`${s}-bg`], c.bg));
  add(COMPARE, '이전·현재 화면 제목과 주소: text / titlebar', c.text, c.titlebar);
  for (const s of ['ok', 'err']) add(COMPARE, `화면의 스텝 상태, 탭의 새 오류 수: ${s} / titlebar`, c[s], c.titlebar);
  add(COMPARE, '통과 유지·비교 대상 없음·0건·기존 오류: text / hover', c.text, c.hover);
  add(COMPARE, '고른 비교 방법: info / info-bg (surface 위)', c.info, over(c['info-bg'], c.surface));
  // 리포트의 고른 케이스(bg)와 나머지 케이스(surface) 위의 배지. 신규 실패(bg / err)와 태그(바탕이 늘 surface)는 놓인 곳과 무관하다.
  for (const [s, name] of [['ok', '통과·통과 전환'], ['err', '실패·오류'], ['warn', '검증 불가·지속 실패'], ['info', '실행 중·신규'], ['heal', '검토 필요']]) for (const b of ['bg', 'surface']) add(BOARD, `${name}: ${s} / ${s}-bg (${b} 위)`, c[s], over(c[`${s}-bg`], c[b]));
  add(BOARD, '고른 케이스의 코드와 제목, 취소됨·미실행: text / bg', c.text, c.bg);
  add(BOARD, '캐시 0토큰·캐시 N%: info / surface (태그)', c.info, c.surface);
  add(BOARD, '필터 칩: text / surface', c.text, c.surface);
  add(BOARD, '필터 칩 호버: text / hover', c.text, c.hover);
  add(BOARD, '고른 필터 칩: info / info-bg (surface 위)', c.info, over(c['info-bg'], c.surface));
  add(BOARD, 'KPI 이름과 설명, 카드·패널 제목, 툴팁, 두 줄 헤더: text / surface', c.text, c.surface);
  for (const s of ['ok', 'warn', 'err', 'info', 'heal']) add(BOARD, `KPI 숫자, 추이 도트: ${s} / surface`, c[s], c.surface);
  add(BOARD, '패널의 줄: text / bg', c.text, c.bg);
  // 예전에 opacity를 걸었던 곳. 지금은 토큰 색 그대로다.
  for (const s of ['err', 'warn']) add('투명도 제거', `${s} / ${s}-bg (로그 "Step N")`, c[s], over(c[`${s}-bg`], c.bg));
  add('투명도 제거', 'text / sidebar (사이트 없을 때 메뉴)', c.text, c.sidebar);
  add('투명도 제거', 'muted / sidebar (사이트 없을 때 제목)', c.muted, c.sidebar);
  return out;
}

const table = THEMES.map((t) => pairs(t.colors));
const floor = (n) => (Math.floor(n * 100) / 100).toFixed(2); // 4.499를 4.50으로 올려 적지 않는다
console.log(`| 구분 | 글자 / 배경 | ${THEMES.map((t) => t.name).join(' | ')} |\n| --- | --- |${' ---: |'.repeat(THEMES.length)}`);
table[0].forEach((p, i) => {
  const row = table.map((t) => t[i].ratio);
  if (process.argv.includes('--all') || row.some((r) => r < 4.5)) console.log(`| ${p.group} | ${p.name} | ${row.map((r) => (r < 4.5 ? `**${floor(r)}**` : floor(r))).join(' | ')} |`);
});
console.log(`\n조합 ${table[0].length}개 × ${THEMES.length}종 중 4.5:1 미만 ${table.flat().filter((p) => p.ratio < 4.5).length}개 (굵게 표시). ${THEMES.map((t, i) => `${t.name} ${table[i].filter((p) => p.ratio < 4.5).length}`).join(', ')}`);
if (table.flat().some((p) => [CACHE, HEAL, COMPARE, BOARD].includes(p.group) && p.ratio < 4.5)) { console.error('캐시, 자가복구, 회귀 비교, 배지·대시보드·리포트 표시에 4.5:1 미만인 조합이 있습니다.'); process.exitCode = 1; }
