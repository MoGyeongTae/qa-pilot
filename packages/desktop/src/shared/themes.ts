/**
 * 테마 색의 유일한 정의. main은 창 배경과 타이틀바에, renderer는 빌드 때 만들어지는 CSS 변수(themeCss)로 쓴다.
 * 값은 확정 팔레트이므로 임의로 바꾸지 않는다. 상태 글자색은 `npm run contrast`의 모든 상태 조합에서 4.5:1을 넘도록 명도만 보정한 값이고,
 * 상태 배경(*-bg)은 보정 전 색으로 만든 rgba라 글자색과 숫자가 다르다.
 */
export interface ThemeColors {
  bg: string; surface: string; sidebar: string; titlebar: string;
  text: string; muted: string; border: string; hover: string;
  primary: string; 'primary-fg': string;
  ok: string; 'ok-bg': string; err: string; 'err-bg': string; warn: string; 'warn-bg': string; info: string; 'info-bg': string; heal: string; 'heal-bg': string;
}
interface ThemeDef { id: string; name: string; mode: 'light' | 'dark'; colors: ThemeColors }

export const THEMES = [
  {
    id: 'github-light', name: 'GitHub Light', mode: 'light',
    colors: {
      bg: '#FFFFFF', surface: '#FFFFFF', sidebar: '#F6F8FA', titlebar: '#F6F8FA',
      text: '#1F2328', muted: '#656D76', border: '#D0D7DE', hover: '#EAECEF',
      primary: '#1F883D', 'primary-fg': '#FFFFFF',
      ok: '#1A7F37', 'ok-bg': '#DAFBE1', err: '#CF222E', 'err-bg': '#FFEBE9', warn: '#9A6700', 'warn-bg': '#FFF8C5', info: '#0969DA', 'info-bg': '#DDF4FF', heal: '#6E40C9', 'heal-bg': '#F3EBFF',
    },
  },
  {
    id: 'catppuccin-latte', name: 'Catppuccin Latte', mode: 'light',
    colors: {
      bg: '#EFF1F5', surface: '#FFFFFF', sidebar: '#E6E9EF', titlebar: '#DCE0E8',
      text: '#4C4F69', muted: '#6C6F85', border: '#CCD0DA', hover: '#DCE0E8',
      primary: '#8839EF', 'primary-fg': '#FFFFFF',
      ok: '#2A681C', 'ok-bg': 'rgba(64,160,43,0.14)', err: '#AE0C2F', 'err-bg': 'rgba(210,15,57,0.12)', warn: '#815211', 'warn-bg': 'rgba(223,142,29,0.16)', info: '#094DD5', 'info-bg': 'rgba(30,102,245,0.12)', heal: '#722ED1', 'heal-bg': 'rgba(136,57,239,0.13)',
    },
  },
  {
    id: 'warm-sand', name: 'Warm Sand', mode: 'light',
    colors: {
      bg: '#F7F4EE', surface: '#FFFDF9', sidebar: '#EFEAE0', titlebar: '#E8E1D4',
      text: '#292524', muted: '#78716C', border: '#E2D9C8', hover: '#E7E0D2',
      primary: '#B45309', 'primary-fg': '#FFFBEB',
      ok: '#116731', 'ok-bg': 'rgba(21,128,61,0.13)', err: '#AE1A1A', 'err-bg': 'rgba(185,28,28,0.11)', warn: '#814E06', 'warn-bg': 'rgba(161,98,7,0.14)', info: '#9A3412', 'info-bg': 'rgba(154,52,18,0.11)', heal: '#6D28D9', 'heal-bg': 'rgba(109,40,217,0.11)',
    },
  },
  {
    id: 'github-dark', name: 'GitHub Dark', mode: 'dark',
    colors: {
      bg: '#0D1117', surface: '#161B22', sidebar: '#010409', titlebar: '#161B22',
      text: '#E6EDF3', muted: '#8B949E', border: '#30363D', hover: '#21262D',
      primary: '#238636', 'primary-fg': '#FFFFFF',
      ok: '#3FB950', 'ok-bg': 'rgba(63,185,80,0.15)', err: '#F96F68', 'err-bg': 'rgba(248,81,73,0.16)', warn: '#D29922', 'warn-bg': 'rgba(210,153,34,0.16)', info: '#58A6FF', 'info-bg': 'rgba(88,166,255,0.15)', heal: '#BC8CFF', 'heal-bg': 'rgba(188,140,255,0.16)',
    },
  },
  {
    id: 'monokai', name: 'Monokai', mode: 'dark',
    colors: {
      bg: '#272822', surface: '#2D2E27', sidebar: '#1E1F1C', titlebar: '#1E1F1C',
      text: '#F8F8F2', muted: '#90908A', border: '#414339', hover: '#383A30',
      primary: '#A6E22E', 'primary-fg': '#1E1F1C',
      ok: '#A6E22E', 'ok-bg': 'rgba(166,226,46,0.15)', err: '#FC8EB5', 'err-bg': 'rgba(249,38,114,0.17)', warn: '#E6DB74', 'warn-bg': 'rgba(230,219,116,0.16)', info: '#66D9EF', 'info-bg': 'rgba(102,217,239,0.15)', heal: '#BE9AFF', 'heal-bg': 'rgba(174,129,255,0.18)',
    },
  },
  {
    id: 'crimson-graphite', name: 'Crimson Graphite', mode: 'dark',
    colors: {
      bg: '#0E0E10', surface: '#161619', sidebar: '#111114', titlebar: '#1A1A1E',
      text: '#F4F4F5', muted: '#9898A2', border: '#27272D', hover: '#222228',
      primary: '#F43F5E', 'primary-fg': '#FFFFFF',
      ok: '#4ADE80', 'ok-bg': 'rgba(74,222,128,0.14)', err: '#FB7B8D', 'err-bg': 'rgba(251,113,133,0.17)', warn: '#FBBF24', 'warn-bg': 'rgba(251,191,36,0.15)', info: '#FDA4AF', 'info-bg': 'rgba(253,164,175,0.14)', heal: '#C4B5FD', 'heal-bg': 'rgba(196,181,253,0.16)',
    },
  },
] as const satisfies readonly ThemeDef[];

export type ThemeId = (typeof THEMES)[number]['id'];
export const THEME_IDS: readonly ThemeId[] = THEMES.map((t) => t.id);
export const isThemeId = (v: unknown): v is ThemeId => THEME_IDS.includes(v as ThemeId);
export const themeOf = (id: ThemeId) => THEMES.find((t) => t.id === id)!;
export const defaultTheme = (osDark: boolean): ThemeId => (osDark ? 'github-dark' : 'github-light');

/** main이 새 창의 preload에 테마를 넘기는 인자 이름 */
export const THEME_ARG = '--qa-theme=';

export const themeCss = () => THEMES.map((t) => `[data-theme="${t.id}"]{color-scheme:${t.mode};${Object.entries(t.colors).map(([k, v]) => `--${k}:${v}`).join(';')}}`).join('\n');
