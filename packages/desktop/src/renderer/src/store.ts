import { create } from 'zustand';
import type { AppState, Bridge, ResultDetail, RunProgress, RunView, ScanProgress, SiteDetail } from '../../shared/api';

declare global {
  interface Window { qa: Bridge }
}
export const api = window.qa;

export type Screen = 'zero' | 'dashboard' | 'workspace' | 'report' | 'settings';
interface Toast { kind: 'ok' | 'err'; text: string }

interface UiState {
  app: AppState | null;
  screen: Screen;
  site: SiteDetail | null;
  envId: number | null;
  result: ResultDetail | null;
  resultRun: RunView | null;
  scan: ScanProgress | null;
  run: RunProgress | null;
  toast: Toast | null;
  refresh(): Promise<void>;
  go(screen: Screen): void;
  openSite(siteId: number): Promise<void>;
  openResult(resultId: number): Promise<void>;
  setEnv(envId: number): void;
  notify(kind: Toast['kind'], text: string): void;
  /** 실패를 토스트로 보여 주는 공통 래퍼. 실패하면 undefined. */
  attempt<T>(fn: () => Promise<T>): Promise<T | undefined>;
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;

export const useStore = create<UiState>((set, get) => ({
  app: null, screen: 'zero', site: null, envId: null, result: null, resultRun: null, scan: null, run: null, toast: null,

  async refresh() {
    const app = await api.getState();
    const current = get().site;
    const alive = current && app.sites.some((s) => s.id === current.id);
    const site = alive ? await api.getSite({ siteId: current.id }) : null;
    // 읽는 동안 사용자가 다른 사이트로 옮겼다면 덮어쓰지 않는다.
    set((s) => ({
      app, run: app.run,
      ...(s.site?.id === current?.id ? { site, ...(site && !site.envs.some((e) => e.id === s.envId) ? { envId: site.lastEnvId } : {}) } : {}),
      ...(s.screen === 'workspace' && !site && s.site?.id === current?.id ? { screen: app.sites.length ? 'dashboard' as const : 'zero' as const } : {}),
    }));
  },
  go: (screen) => set({ screen }),
  async openSite(siteId) {
    await get().attempt(async () => {
      const site = await api.getSite({ siteId });
      set((s) => ({ site, screen: 'workspace', envId: s.site?.id === siteId && site.envs.some((e) => e.id === s.envId) ? s.envId : site.lastEnvId }));
    });
  },
  async openResult(resultId) {
    await get().attempt(async () => {
      const result = await api.getResult({ resultId });
      const resultRun = await api.getRun({ runId: result.runId });
      set({ result, resultRun, screen: 'report' });
    });
  },
  setEnv: (envId) => set({ envId }),
  notify(kind, text) {
    clearTimeout(toastTimer);
    set({ toast: { kind, text } });
    toastTimer = setTimeout(() => set({ toast: null }), kind === 'err' ? 8000 : 3500);
  },
  async attempt(fn) {
    try {
      return await fn();
    } catch (e) {
      get().notify('err', (e as Error).message);
      return undefined;
    }
  },
}));

export async function init() {
  const { getState: get, setState: set } = useStore;
  api.on('scan', (scan) => set({ scan }));
  api.on('run', (p) => {
    if (!('finished' in p)) return set({ run: p });
    set({ run: null });
    if (p.error) get().notify('err', `실행이 중단되었습니다: ${p.error}`);
    else if (p.firstFailure) void get().openResult(p.firstFailure);
    else get().notify('ok', '실행이 끝났습니다.');
  });
  api.on('changed', ({ login }) => {
    void get().refresh();
    if (login) get().notify(login.saved ? 'ok' : 'err', login.saved ? '로그인 세션을 저장했습니다.' : '로그인 세션을 저장하지 않았습니다.');
  });
  await get().refresh();
  set({ screen: get().app?.sites.length ? 'dashboard' : 'zero' });
}
