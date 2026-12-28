import { checkBaseUrl } from '@qa-pilot/core';
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { API_METHODS, type Api, type Envelope, type EnvKind, type ProviderKind, type Settings, type ViewportKind } from '../shared/api';
import type { Service } from './service';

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
const PROVIDERS = ['anthropic', 'gemini', 'openai'] as const satisfies readonly ProviderKind[];
const VIEWPORTS = ['pc', 'mobile'] as const satisfies readonly ViewportKind[];
const KINDS = ['local', 'staging', 'prod'] as const satisfies readonly EnvKind[];
const envs = (v: unknown) => list(v, 3, (e) => { const o = obj(e); return { kind: oneOf(o.kind, KINDS), url: text(o.url, 2000, 'URL', true) }; });

function settings(v: unknown): Settings {
  const o = obj(v);
  const m = obj(o.models);
  const model = (p: ProviderKind) => { const x = obj(m[p]); return { run: text(x.run, 200, '모델 이름', true), draft: text(x.draft, 200, '초안 모델 이름', true) }; };
  const openaiBaseUrl = text(o.openaiBaseUrl, 500, 'API 주소');
  return {
    provider: oneOf(o.provider, PROVIDERS),
    models: { anthropic: model('anthropic'), gemini: model('gemini'), openai: model('openai') },
    draftMode: oneOf(o.draftMode, ['auto', 'single']),
    openaiBaseUrl: openaiBaseUrl ? checkBaseUrl(openaiBaseUrl) : '',
    openaiApi: oneOf(o.openaiApi, ['auto', 'responses', 'chat']),
    maxSteps: int(o.maxSteps, 1, 50, '최대 스텝'),
    timeoutSec: int(o.timeoutSec, 10, 1800, '타임아웃'),
    slowApiMs: int(o.slowApiMs, 100, 60_000, '지연 API 기준'),
    failOnHardErrors: bool(o.failOnHardErrors),
    defaultViewport: oneOf(o.defaultViewport, VIEWPORTS),
    headed: bool(o.headed),
    crawlDepth: int(o.crawlDepth, 0, 5, '스캔 깊이'),
    crawlPages: int(o.crawlPages, 1, 100, '스캔 페이지 수'),
  };
}

type Handlers = { [K in keyof Api]: (arg: unknown, win: BrowserWindow) => ReturnType<Api[K]> | Awaited<ReturnType<Api[K]>> };

export function registerIpc(service: Service, dataDir: string, isTrustedUrl: (url: string) => boolean) {
  const { store } = service;
  const changed = (win: BrowserWindow) => win.webContents.send('qa-event:changed', {});
  const siteId = (a: unknown) => id(obj(a).siteId);

  const handlers: Handlers = {
    getState: () => service.getState(),
    getSite: (a) => store.getSite(siteId(a)),
    scan: (a) => {
      const o = obj(a);
      const globs = (v: unknown) => list(v, 50, (x) => text(x, 200, '경로 필터')).filter(Boolean);
      return service.scan(text(o.url, 2000, 'URL', true), globs(o.include), globs(o.exclude));
    },
    cancelScan: () => service.cancelScan(),
    createSite: (a) => { const o = obj(a); return service.createSite(text(o.name, 100, '사이트 이름'), envs(o.envs)); },
    updateSite: (a) => { const o = obj(a); return service.updateSite(id(o.siteId), text(o.name, 100, '사이트 이름', true), envs(o.envs)); },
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
      store.updateCase(id(o.caseId), { title: text(o.title, 300, '케이스 내용', true).replace(/\s+/g, ' '), steps: text(o.steps, 2000, '절차'), expected: text(o.expected, 1000, '기대 결과'), path });
      changed(win);
    },
    setCasesEnabled: (a, win) => { const o = obj(a); store.setCasesEnabled(list(o.caseIds, 2000, id), bool(o.enabled)); changed(win); },
    deleteCase: (a, win) => { store.deleteCase(id(obj(a).caseId)); changed(win); },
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
    startRun: (a) => {
      const o = obj(a);
      const viewports = [...new Set(list(o.viewports, 2, (v) => oneOf(v, VIEWPORTS)))];
      if (!viewports.length) bad('뷰포트');
      return service.startRun(id(o.siteId), id(o.envId), list(o.caseIds, 2000, id), viewports, bool(o.headed));
    },
    startBatch: () => service.startBatch(),
    cancelRun: () => service.cancelRun(),
    listRuns: () => store.listRuns(),
    getRun: (a) => store.getRun(id(obj(a).runId)),
    getResult: (a) => store.getResult(id(obj(a).resultId)),
    startLogin: (a) => service.startLogin(id(obj(a).envId)),
    finishLogin: (a) => service.finishLogin(bool(obj(a).save)),
    clearSession: (a) => service.clearSession(id(obj(a).envId)),
    saveSettings: (a) => service.saveSettings(settings(a)),
    setApiKey: (a) => {
      const o = obj(a);
      const key = text(o.key, 500, 'API Key');
      if (/[^\x21-\x7e]/.test(key)) throw new Error('API Key에 사용할 수 없는 문자가 있습니다.');
      return service.setApiKey(oneOf(o.provider, PROVIDERS), key);
    },
    testProvider: () => service.testProvider(),
    openDataFolder: async () => { const err = await shell.openPath(dataDir); if (err) throw new Error(err); },
  };

  for (const method of API_METHODS) {
    ipcMain.handle(`qa:${method}`, async (event, arg: unknown): Promise<Envelope> => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win || event.senderFrame !== event.sender.mainFrame || !isTrustedUrl(event.senderFrame?.url ?? '')) return { ok: false, error: '허용되지 않은 호출입니다.' };
      try {
        return { ok: true, value: await handlers[method](arg, win) };
      } catch (e) {
        if (!app.isPackaged) console.error(`[ipc] ${method}: ${(e as Error).message}`);
        return { ok: false, error: (e as Error).message };
      }
    });
  }
}
