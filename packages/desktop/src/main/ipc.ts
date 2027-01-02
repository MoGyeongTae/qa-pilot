import { checkBaseUrl, checkCliModel, checkCustomArgs, checkExecutable, CLI_PRESETS, parseChaosConfig, parseExpectedErrors, redactText } from '@qa-pilot/core';
import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron';
import { API_METHODS, CONNECTIONS, DRAFT_MODES, GUEST, MAX_ENVS, OPENAI_APIS, PROVIDERS, SESSION_DAYS, VIEWPORT_KINDS, type Api, type EnvInput, type Envelope, type ProviderKind, type Settings } from '../shared/api';
import { THEME_IDS } from '../shared/themes';
import { isEnvKey, isProfileKey } from './keys';
import type { Service } from './service';
import { applyTheme } from './theme';

// ── 입력 검증: renderer가 보낸 값은 모두 unknown으로 취급한다 ──
type Raw = Record<string, unknown>;
const bad = (what: string): never => { throw new Error(`잘못된 요청입니다: ${what}`); };
const obj = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : bad('인자'));
const id = (v: unknown): number => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : bad('id'));
const int = (v: unknown, min: number, max: number, label: string): number => {
  if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw new Error(`${label}은(는) ${min}~${max} 사이의 정수여야 합니다.`);
  return v as number;
};
const text = (v: unknown, max: number, label: string, required = false): string => {
  if (typeof v !== 'string') return bad(label);
  const t = v.trim();
  if (required && !t) throw new Error(`${label}을(를) 입력해 주세요.`);
  if (t.length > max) throw new Error(`${label}이(가) 너무 깁니다. (최대 ${max}자)`);
  return t;
};
const bool = (v: unknown): boolean => (typeof v === 'boolean' ? v : bad('boolean'));
const oneOf = <T extends string>(v: unknown, values: readonly T[]): T => (values.includes(v as T) ? (v as T) : bad(String(v)));
const list = <T>(v: unknown, max: number, f: (x: unknown) => T): T[] => (Array.isArray(v) && v.length <= max ? v.map(f) : bad('목록'));
const cliPath = (v: unknown) => { const p = text(v, 1000, 'CLI 경로'); return p ? checkExecutable(p) : ''; };
const profileKey = (v: unknown): string => (isProfileKey(v) ? v : bad('세션'));
/** 이름과 메모는 store와 service가 글자 수와 내용을 확인한다. 여기서는 지나치게 긴 값만 막는다. */
const label = (v: unknown): string => (typeof v === 'string' && v.length <= 1000 ? v : bad('이름'));
/** 인증 헤더의 이름과 값은 core가 확인한다. 다듬으면 줄바꿈을 막지 못하므로 그대로 넘긴다. 이름 칸에 값을 넣었을 수 있어 오류에 내용을 담지 않는다. */
const secret = (v: unknown): string => (typeof v === 'string' && v.length <= 100_000 ? v : bad('인증 헤더'));
const envs = (v: unknown) => list(v, MAX_ENVS, (e): EnvInput => { const o = obj(e); return { ...(o.key === undefined ? {} : { key: isEnvKey(o.key) ? o.key : bad('환경') }), name: label(o.name), url: text(o.url, 2000, 'URL', true), production: bool(o.production) }; });

function settings(v: unknown): Settings {
  const o = obj(v);
  const m = obj(o.models);
  const model = (p: ProviderKind) => { const x = obj(m[p]); return { run: text(x.run, 200, '모델 이름', true), draft: text(x.draft, 200, '초안 모델 이름', true) }; };
  const openaiBaseUrl = text(o.openaiBaseUrl, 500, 'API 주소');
  const connection = oneOf(o.connection, CONNECTIONS);
  const c = obj(o.cli);
  const preset = oneOf(c.preset, CLI_PRESETS);
  const each = (v: unknown, f: (x: unknown, active: boolean) => string) => { const x = obj(v); return Object.fromEntries(CLI_PRESETS.map((p) => [p, f(x[p], connection === 'cli' && p === preset)])) as Settings['cli']['paths']; };
  const cli = {
    preset,
    // 쓰지 않는 CLI가 나중에 삭제되어도 다른 설정은 저장할 수 있어야 한다. 실행 직전에 core가 다시 검증한다.
    paths: each(c.paths, (v, active) => (active ? cliPath(v) : text(v, 1000, 'CLI 경로'))),
    models: each(c.models, (v) => checkCliModel(text(v, 200, 'CLI 모델 이름'))),
    customArgs: checkCustomArgs(list(c.customArgs, 30, (x) => text(x, 500, 'CLI 인자')).filter(Boolean)),
  };
  return {
    connection, cli,
    provider: oneOf(o.provider, PROVIDERS),
    models: { anthropic: model('anthropic'), gemini: model('gemini'), openai: model('openai') },
    draftMode: oneOf(o.draftMode, DRAFT_MODES),
    openaiBaseUrl: openaiBaseUrl ? checkBaseUrl(openaiBaseUrl) : '',
    openaiApi: oneOf(o.openaiApi, OPENAI_APIS),
    maxSteps: int(o.maxSteps, 1, 50, '최대 스텝'),
    timeoutSec: int(o.timeoutSec, 10, 1800, '타임아웃'),
    slowApiMs: int(o.slowApiMs, 100, 60_000, '지연 API 기준'),
    failOnHardErrors: bool(o.failOnHardErrors),
    failOn4xx: bool(o.failOn4xx),
    failOnConsoleError: bool(o.failOnConsoleError),
    selfHealingEnabled: bool(o.selfHealingEnabled),
    defaultViewport: oneOf(o.defaultViewport, VIEWPORT_KINDS),
    headed: bool(o.headed),
    crawlDepth: int(o.crawlDepth, 0, 5, '스캔 깊이'),
    crawlPages: int(o.crawlPages, 1, 100, '스캔 페이지 수'),
    sessionDays: oneOf(o.sessionDays, SESSION_DAYS),
  };
}

type Handlers = { [K in keyof Api]: (arg: unknown, win: BrowserWindow) => ReturnType<Api[K]> | Awaited<ReturnType<Api[K]>> };

export function registerIpc(service: Service, dataDir: string, isTrustedUrl: (url: string) => boolean) {
  const { store } = service;
  const changed = (win: BrowserWindow) => win.webContents.send('qa-event:changed', {});
  const heal = (a: unknown) => { const o = obj(a); return [id(o.caseId), oneOf(o.viewport, VIEWPORT_KINDS), o.resultId === undefined ? undefined : id(o.resultId)] as const; };
  const siteId = (a: unknown) => id(obj(a).siteId);

  const handlers: Handlers = {
    getState: async () => { await service.checkSessions(); return service.getState(); },
    getSite: async (a) => { const site = siteId(a); await service.checkSessions(site); return store.getSite(site); },
    scan: (a) => {
      const o = obj(a);
      const globs = (v: unknown) => list(v, 50, (x) => text(x, 200, '경로 필터')).filter(Boolean);
      return service.scan(text(o.url, 2000, 'URL', true), globs(o.include), globs(o.exclude), o.envId === undefined ? null : id(o.envId));
    },
    cancelScan: () => service.cancelScan(),
    createSite: (a) => { const o = obj(a); return service.createSite(text(o.name, 100, '사이트 이름'), envs(o.envs)); },
    updateSite: (a) => { const o = obj(a); return service.updateSite(id(o.siteId), text(o.name, 100, '사이트 이름', true), envs(o.envs), list(o.confirmed, 1000, (x) => text(x, 100, '세션'))); },
    deleteSite: (a) => service.deleteSite(siteId(a)),
    generateDraft: (a) => service.generateDraft(siteId(a)),
    addCase: (a, win) => {
      const o = obj(a);
      store.addCase(id(o.siteId), o.suiteId === null ? null : id(o.suiteId), text(o.title, 300, '케이스 내용', true).replace(/\s+/g, ' '));
      changed(win);
    },
    updateCase: (a, win) => {
      const o = obj(a);
      const path = text(o.path, 300, '시작 경로');
      if (path && !/^\/(?!\/)/.test(path)) throw new Error('시작 경로는 /로 시작해야 합니다.');
      store.updateCase(id(o.caseId), { title: text(o.title, 300, '케이스 내용', true).replace(/\s+/g, ' '), steps: text(o.steps, 2000, '절차'), expected: text(o.expected, 1000, '기대 결과'), path, ...(o.expectedErrors === undefined ? {} : { expectedErrors: parseExpectedErrors(o.expectedErrors) }),
        ...(o.sessionKey === undefined ? {} : { sessionKey: o.sessionKey === null || o.sessionKey === GUEST ? o.sessionKey : profileKey(o.sessionKey) }) });
      changed(win);
    },
    addExpectedError: (a) => { const o = obj(a); return service.addExpectedError(id(o.resultId), int(o.index, 0, 100_000, '오류 위치')); },
    setCasesEnabled: (a, win) => { const o = obj(a); store.setCasesEnabled(list(o.caseIds, 2000, id), bool(o.enabled)); changed(win); },
    deleteCase: (a, win) => { store.deleteCase(id(obj(a).caseId)); changed(win); },
    getCache: (a) => store.previewCache(id(obj(a).caseId)),
    clearCache: (a, win) => { store.clearCache(id(obj(a).caseId)); changed(win); },
    // 이미 바뀐 제안이라 거부한 경우에도 화면을 새로 읽게 한다.
    acceptHeal: (a, win) => { try { store.acceptHeal(...heal(a)); } finally { changed(win); } },
    rejectHeal: (a, win) => { try { store.rejectHeal(...heal(a)); } finally { changed(win); } },
    // 파일 경로는 renderer에서 받지 않고 OS 대화상자에서만 고른다.
    importSpec: async (a, win) => {
      const site = siteId(a);
      const r = await dialog.showOpenDialog(win, { title: 'qa-spec.md 가져오기', filters: [{ name: 'Markdown', extensions: ['md'] }], properties: ['openFile'] });
      return r.canceled || !r.filePaths[0] ? null : service.importSpec(site, r.filePaths[0]);
    },
    exportSpec: async (a, win) => {
      const site = siteId(a);
      const r = await dialog.showSaveDialog(win, { title: 'qa-spec.md 내보내기', defaultPath: 'qa-spec.md', filters: [{ name: 'Markdown', extensions: ['md'] }] });
      if (r.canceled || !r.filePath) return null;
      await service.exportSpec(site, r.filePath);
      return r.filePath;
    },
    previewPlaywright: (a) => { const o = obj(a); return service.playwright.preview({ siteId: id(o.siteId), envId: id(o.envId), ...(o.caseId === undefined ? {} : { caseId: id(o.caseId) }) }); },
    // 복사하고 저장할 코드는 renderer에서 받지 않고, 미리 본 것의 id로만 찾는다.
    copyPlaywright: async (a) => {
      const seen = await service.playwright.fresh(text(obj(a).id, 100, '미리보기', true));
      if (!seen) return false;
      await clipboard.writeText(seen.code);
      // 다른 프로그램이 클립보드를 잡고 있으면 오류 없이 실패한다.
      if ((await clipboard.readText()).replace(/\r\n/g, '\n') !== seen.code) throw new Error('클립보드에 복사하지 못했습니다. 다른 프로그램이 클립보드를 쓰고 있을 수 있습니다. 잠시 뒤 다시 눌러 주세요.');
      return true;
    },
    savePlaywright: async (a, win) => {
      const seenId = text(obj(a).id, 100, '미리보기', true);
      const seen = await service.playwright.fresh(seenId);
      if (!seen) return { status: 'changed' };
      const r = await dialog.showSaveDialog(win, { title: 'Playwright 테스트 저장', defaultPath: seen.fileName, filters: [{ name: 'Playwright 테스트', extensions: ['ts'] }] });
      if (r.canceled || !r.filePath) return { status: 'cancelled' };
      // 저장 창이 열려 있는 동안 바뀌었을 수 있다.
      const now = await service.playwright.fresh(seenId);
      if (!now) return { status: 'changed' };
      await service.playwright.write(r.filePath, now.code);
      return { status: 'saved', file: r.filePath };
    },
    startRun: (a) => {
      const o = obj(a);
      const viewports = [...new Set(list(o.viewports, 2, (v) => oneOf(v, VIEWPORT_KINDS)))];
      if (!viewports.length) bad('뷰포트');
      return service.startRun(id(o.siteId), id(o.envId), list(o.caseIds, 2000, id), viewports, bool(o.headed), o.forceAi === undefined ? false : bool(o.forceAi));
    },
    startChaos: (a) => {
      const o = obj(a);
      const viewports = [...new Set(list(o.viewports, 2, (v) => oneOf(v, VIEWPORT_KINDS)))];
      if (!viewports.length) bad('뷰포트');
      return service.startChaos(id(o.siteId), id(o.envId), list(o.caseIds, 2000, id), viewports, bool(o.headed), parseChaosConfig(o.chaos));
    },
    getBatch: () => service.getBatch(),
    startBatch: () => service.startBatch(),
    cancelRun: () => service.cancelRun(),
    listRuns: () => store.listRuns(),
    getRun: (a) => store.getRun(id(obj(a).runId)),
    getResult: (a) => store.getResult(id(obj(a).resultId)),
    getComparison: (a) => { const o = obj(a); return store.getComparison(id(o.resultId), o.baselineRunId === null ? null : id(o.baselineRunId)); },
    saveProfile: (a) => { const o = obj(a); return service.saveProfile(id(o.siteId), o.key === undefined ? null : profileKey(o.key), label(o.name), label(o.memo), o.useIn === undefined ? null : id(o.useIn)); },
    deleteProfile: (a) => { const o = obj(a); return service.deleteProfile(id(o.siteId), profileKey(o.key), int(o.caseCount, 0, 1_000_000, '케이스 수')); },
    selectSession: (a) => { const o = obj(a); return service.selectSession(id(o.envId), o.key === GUEST ? GUEST : profileKey(o.key)); },
    startLogin: (a) => { const o = obj(a); return service.startLogin(id(o.envId), profileKey(o.profileKey)); },
    finishLogin: (a) => service.finishLogin(bool(obj(a).save)),
    clearSession: (a) => { const o = obj(a); return service.clearSession(id(o.envId), profileKey(o.profileKey)); },
    saveHeader: (a) => { const o = obj(a); return service.saveHeader(id(o.envId), profileKey(o.profileKey), secret(o.name), secret(o.value), bool(o.replace)); },
    deleteHeader: (a) => { const o = obj(a); return service.deleteHeader(id(o.envId), profileKey(o.profileKey), secret(o.name)); },
    clearHeaders: (a) => { const o = obj(a); return service.clearHeaders(id(o.envId), profileKey(o.profileKey)); },
    countSessions: () => service.countSessions(),
    clearAllSessions: () => service.clearAllSessions(),
    saveSettings: (a) => service.saveSettings(settings(a)),
    setTheme: (a, win) => { const theme = oneOf(obj(a).theme, THEME_IDS); store.saveTheme(theme); applyTheme(win, theme); },
    setApiKey: (a) => {
      const o = obj(a);
      const key = text(o.key, 500, 'API Key');
      if (/[^\x21-\x7e]/.test(key)) throw new Error('API Key에 사용할 수 없는 문자가 있습니다.');
      return service.setApiKey(oneOf(o.provider, PROVIDERS), key);
    },
    testProvider: () => service.testProvider(),
    detectCli: (a) => { const o = obj(a); return service.detectCli(oneOf(o.preset, CLI_PRESETS), text(o.path, 1000, 'CLI 경로')); },
    pickCliPath: async (_a, win) => {
      const filters = process.platform === 'win32' ? [{ name: 'CLI 실행 파일', extensions: ['exe', 'cmd', 'bat', 'ps1'] }] : [];
      const r = await dialog.showOpenDialog(win, { title: 'CLI 실행 파일 선택', filters, properties: ['openFile'] });
      return r.canceled || !r.filePaths[0] ? null : checkExecutable(r.filePaths[0]);
    },
    openDataFolder: async () => { const err = await shell.openPath(dataDir); if (err) throw new Error(err); },
  };

  for (const method of API_METHODS) {
    ipcMain.handle(`qa:${method}`, async (event, arg: unknown): Promise<Envelope> => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win || event.senderFrame !== event.sender.mainFrame || !isTrustedUrl(event.senderFrame?.url ?? '')) return { ok: false, error: '허용되지 않은 호출입니다.' };
      try {
        return { ok: true, value: await handlers[method](arg, win) };
      } catch (e) {
        if (!app.isPackaged) console.error(redactText(`[ipc] ${method}: ${(e as Error).message}`));
        return { ok: false, error: (e as Error).message };
      }
    });
  }
}
