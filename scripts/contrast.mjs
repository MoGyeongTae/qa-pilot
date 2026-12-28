// 6종 테마에서 실제로 쓰는 글자·배경 조합의 WCAG 명암비를 계산해 4.5:1 미만을 표로 출력한다. (--all: 전체)
// 반투명 배경은 그 아래 바탕과 합성한다. 비활성 상태는 WCAG 예외라 제외한다.
import { THEMES } from '../packages/desktop/src/shared/themes.ts';

const parse = (c) => (c.startsWith('#') ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)).concat(1) : c.match(/[\d.]+/g).map(Number));
const over = (top, base) => { const [t, b] = [parse(top), parse(base)]; return `rgba(${[0, 1, 2].map((i) => t[i] * t[3] + b[i] * (1 - t[3])).join()},1)`; };
const lum = (c) => { const [r, g, b] = parse(c).map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const fade = (color, base, alpha) => over(color.startsWith('#') ? `rgba(${parse(color).slice(0, 3)},${alpha})` : color, base);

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
  for (const [s, b] of [['ok', 'surface'], ['ok', 'titlebar'], ['err', 'surface'], ['err', 'titlebar'], ['warn', 'surface'], ['info', 'surface'], ['info', 'bg']]) add('상태 글자', `${s} / ${b}`, c[s], c[b]);
  for (const s of ['err', 'warn']) { const bg = over(c[`${s}-bg`], c.bg); add('투명도 적용', `${s} 70% / ${s}-bg (로그 "Step N")`, fade(c[s], bg, 0.7), bg); }
  // 사이트가 없을 때 사이드바 전체가 55%로 흐려진다. 메뉴는 그때도 누를 수 있다.
  add('투명도 적용', 'text 55% / sidebar (사이트 없을 때 메뉴)', fade(c.text, over(fade(c.sidebar, c.bg, 0.55), c.bg), 0.55), over(fade(c.sidebar, c.bg, 0.55), c.bg));
  add('투명도 적용', 'muted 55% / sidebar (사이트 없을 때 제목)', fade(c.muted, over(fade(c.sidebar, c.bg, 0.55), c.bg), 0.55), over(fade(c.sidebar, c.bg, 0.55), c.bg));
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
