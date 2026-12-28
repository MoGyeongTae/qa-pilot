// E2E 전용. 앱보다 먼저 읽혀 OS 다크모드 여부를 QA_E2E_OS로 고정한다. 실제 OS 설정은 바꾸지 않는다.
// Electron처럼 themeSource를 바꾼 뒤에는 OS 값 대신 themeSource를 따르므로, 읽는 순서가 틀리면 테스트가 실패한다.
const { app, nativeTheme, session } = require('electron');

const os = process.env.QA_E2E_OS;
if (os) Object.defineProperty(nativeTheme, 'shouldUseDarkColors', { get: () => (nativeTheme.themeSource === 'system' ? os : nativeTheme.themeSource) === 'dark' });

// renderer 스크립트를 막아, preload와 head의 CSS만으로 그린 첫 화면을 확인한다.
if (process.env.QA_E2E_BLOCK_JS) {
  void app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest({ urls: ['file://*/*.js'] }, (_d, cb) => cb({ cancel: true })));
}
