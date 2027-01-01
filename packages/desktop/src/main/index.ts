import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, Menu, nativeTheme, protocol, session } from 'electron';
import iconIco from '../../build/icon.ico?asset';
import iconPng from '../../build/icon.png?asset';
import { registerIpc } from './ipc';
import { defaultTheme, THEME_ARG, type ThemeId } from '../shared/themes';
import { Service } from './service';
import { applyTheme, windowColors } from './theme';
import { trustedUrlCheck } from './trustedUrl';

// 테스트가 실제 사용자 데이터를 건드리지 않도록 데이터 폴더를 바꿀 수 있다.
const dataDir = process.env.QA_PILOT_DATA_DIR || join(app.getPath('appData'), 'qa-pilot');
mkdirSync(dataDir, { recursive: true });
app.setPath('userData', dataDir);

// 설치형이 만드는 바로 가기와 같은 ID(electron-builder.yml의 appId). 다르면 작업 표시줄에 고정한 아이콘과 창이 따로 보인다.
if (app.isPackaged) app.setAppUserModelId('com.mogyeongtae.qapilot');

protocol.registerSchemesAsPrivileged([{ scheme: 'qa-shot', privileges: { standard: true, secure: true } }]);

const devUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL;
const indexFile = join(import.meta.dirname, '../renderer/index.html');
const isTrustedUrl = trustedUrlCheck(devUrl, pathToFileURL(indexFile).href);

let win: BrowserWindow | null = null;
let service: Service | null = null;

function createWindow(theme: ThemeId) {
  const { backgroundColor, titleBarOverlay } = windowColors(theme);
  win = new BrowserWindow({
    width: 1280, height: 840, minWidth: 940, minHeight: 640, show: false, title: 'QA Pilot', icon: process.platform === 'win32' ? iconIco : iconPng, backgroundColor,
    titleBarStyle: 'hidden', titleBarOverlay,
    webPreferences: { preload: join(import.meta.dirname, '../preload/index.cjs'), additionalArguments: [THEME_ARG + theme], contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
  });
  applyTheme(win, theme);
  win.once('ready-to-show', () => win?.show());
  win.on('closed', () => (win = null));
  win.webContents.on('will-navigate', (e) => { if (!isTrustedUrl(e.url)) e.preventDefault(); });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  if (devUrl) void win.loadURL(devUrl);
  else void win.loadFile(indexFile);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win?.isMinimized()) win.restore(); win?.focus(); });
  void app.whenReady().then(() => {
    Menu.setApplicationMenu(devUrl ? Menu.getApplicationMenu() : null);
    session.defaultSession.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
    // applyTheme이 themeSource를 바꾸면 이 값은 더 이상 OS 설정이 아니므로 먼저 읽는다.
    const fallbackTheme = defaultTheme(nativeTheme.shouldUseDarkColors);
    try {
      service = new Service(dataDir, app.getVersion(), (name, payload) => { if (win && !win.isDestroyed()) win.webContents.send(`qa-event:${name}`, payload); }, fallbackTheme);
    } catch (e) {
      dialog.showErrorBox('QA Pilot을 시작할 수 없습니다', (e as Error).message);
      return app.exit(1);
    }
    const current = service;
    void current.migrateSessions();
    // 실행 스크린샷만 읽을 수 있는 전용 프로토콜. 정수 id와 고정된 파일명 형식만 받는다.
    protocol.handle('qa-shot', async (req) => {
      const m = /^qa-shot:\/\/shot\/(\d{1,15})\/(\d{1,15})\/((?:step|heal)-\d{2,3}\.jpg)$/.exec(req.url);
      if (!m) return new Response(null, { status: 400 });
      try {
        const data = await readFile(join(current.resultDir(Number(m[1]), Number(m[2])), m[3]!));
        return new Response(new Uint8Array(data), { headers: { 'content-type': 'image/jpeg' } });
      } catch {
        return new Response(null, { status: 404 });
      }
    });
    registerIpc(current, dataDir, isTrustedUrl);
    createWindow(current.theme());
    app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(current.theme()); });
  });
  app.on('window-all-closed', () => app.quit());
  // 진행 중인 실행과 브라우저를 정리한 뒤 종료한다.
  app.on('before-quit', (e) => {
    if (!service) return;
    e.preventDefault();
    const closing = service;
    service = null;
    void closing.dispose().finally(() => app.quit());
  });
}
