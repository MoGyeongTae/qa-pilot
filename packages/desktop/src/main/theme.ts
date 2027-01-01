import { nativeTheme, type BrowserWindow } from 'electron';
import { themeOf, type ThemeId } from '../shared/themes';

export function windowColors(id: ThemeId) {
  const { bg, titlebar, text } = themeOf(id).colors;
  return { backgroundColor: bg, titleBarOverlay: { color: titlebar, symbolColor: text, height: 40 } };
}

/** 창 프레임을 테마에 맞춘다. themeSource는 이 앱에만 적용되며 QA용 브라우저(별도 프로세스)에는 닿지 않는다. */
export function applyTheme(win: BrowserWindow, id: ThemeId) {
  const { backgroundColor, titleBarOverlay } = windowColors(id);
  nativeTheme.themeSource = themeOf(id).mode;
  win.setBackgroundColor(backgroundColor);
  if (process.platform !== 'darwin') win.setTitleBarOverlay(titleBarOverlay);
}
