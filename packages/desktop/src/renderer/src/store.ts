import { create } from 'zustand';
import { matchesFilter, type AppState, type Bridge, type ComparisonView, type ResultDetail, type ResultFilter, type RunProgress, type RunView, type ScanProgress, type SiteDetail } from '../../shared/api';
import type { ThemeId } from '../../shared/themes';

declare global {
  interface Window { qa: Bridge }
}
export const api = window.qa;

export type Screen = 'zero' | 'dashboard' | 'workspace' | 'report' | 'settings';
interface Toast { kind: 'ok' | 'err'; text: string }

interface UiState {
  app: AppState | null;
  /** 늦게 도착한 getState가 방금 고른 테마를 되돌리지 않도록 app과 따로 둔다. */
  theme: ThemeId | null;
  screen: Screen;
  site: SiteDetail | null;
  envId: number | null;
  result: ResultDetail | null;
  resultRun: RunView | null;
  /** 보고 있는 결과의 회귀 비교. 읽지 못했으면 null이고, 리포트는 비교 없이 보여 준다. */
  comparison: ComparisonView | null;
  /** 리포트의 케이스 목록에서 고른 필터 */
  filter: ResultFilter;
  /** 스크린샷 비교 방법. 다른 스텝이나 결과로 옮겨도 유지한다. */
  shotMode: 'side' | 'toggle';
  shotSide: 'before' | 'now';
  scan: ScanProgress | null;
  run: RunProgress | null;
  toast: Toast | null;
  refresh(): Promise<void>;
  go(screen: Screen): void;
  openSite(siteId: number): Promise<void>;
  /** 리포트를 연다. keepFilter는 리포트 안에서 옮길 때 쓰고, 그 밖에는 이 결과가 지금 필터에 가려지면 필터를 푼다. */
  openResult(resultId: number, keepFilter?: boolean): Promise<void>;
  /** 비교 기준 실행을 바꾼다. null이면 자동 */
  setBaseline(runId: number | null): Promise<void>;
  setEnv(envId: number): void;
  setTheme(theme: ThemeId): Promise<void>;
  notify(kind: Toast['kind'], text: string): void;
  /** 실패를 토스트로 보여 주는 공통 래퍼. 실패하면 undefined. */
  attempt<T>(fn: () => Promise<T>): Promise<T | undefined>;
}

/** 리포트를 읽는 요청의 순번. 늦게 도착한 이전 요청이 나중에 고른 것을 덮어쓰지 않게 한다. */
let reportSeq = 0;

let toastTimer: ReturnType<typeof setTimeout> | undefined;

/** 버튼마다 색 전환 애니메이션이 따로 돌아 번쩍이지 않도록, 바꾸는 순간에는 끈다. */
function paint(theme: ThemeId) {
  const root = document.documentElement;
  if (root.dataset.theme === theme) return;
  root.classList.add('theme-switching');
  root.dataset.theme = theme;
  void getComputedStyle(root).color;
  requestAnimationFrame(() => root.classList.remove('theme-switching'));
}

export const useStore = create<UiState>((set, get) => ({
  app: null, theme: null, screen: 'zero', site: null, envId: null, result: null, resultRun: null, comparison: null, filter: 'all', shotMode: 'side', shotSide: 'now', scan: null, run: null, toast: null,

  async refresh() {
    const app = await api.getState();
    const current = get().site;
    const alive = current && app.sites.some((s) => s.id === current.id);
    const site = alive ? await api.getSite({ siteId: current.id }) : null;
    // 보고 있는 리포트의 복구 제안이 다른 곳에서 처리되었을 수 있다. 지워진 결과면 그대로 둔다.
    const shown = get().result;
    const live = get().resultRun?.status === 'running';
    // 복구 제안은 워크스페이스에서도 처리할 수 있으므로 같은 실행의 다른 케이스에 남아 있어도 다시 읽는다.
    const reviewing = shown?.healPending || get().resultRun?.results.some((r) => r.healPending);
    const seq = reportSeq;
    const result = shown && (reviewing || live) ? await api.getResult({ resultId: shown.id }).catch(() => null) : null;
    // 실행 중에 연 리포트는 나머지 결과와 건수가 계속 바뀐다.
    const [resultRun, comparison] = result
      ? await Promise.all([api.getRun({ runId: result.runId }).catch(() => null), live ? api.getComparison({ resultId: result.id, baselineRunId: get().comparison?.selectedRunId ?? null }).catch(() => null) : null])
      : [null, null];
    // 읽는 동안 사용자가 다른 사이트로 옮겼다면 덮어쓰지 않는다.
    set((s) => ({
      app, run: app.run,
      ...(result && s.result?.id === result.id ? { result, ...(seq === reportSeq ? { ...(resultRun ? { resultRun } : {}), ...(comparison ? { comparison } : {}) } : {}) } : {}),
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
  async openResult(resultId, keepFilter = false) {
    await get().attempt(async () => {
      const seq = ++reportSeq;
      const result = await api.getResult({ resultId });
      const resultRun = await api.getRun({ runId: result.runId });
      // 고른 기준은 같은 실행의 다른 케이스를 볼 때만 유지한다.
      const sameRun = get().resultRun?.id === resultRun.id;
      const baselineRunId = sameRun ? (get().comparison?.selectedRunId ?? null) : null;
      const comparison = await get().attempt(() => api.getComparison({ resultId, baselineRunId })) ?? null;
      if (seq !== reportSeq) return;
      const row = resultRun.results.find((r) => r.id === resultId);
      const hidden = !keepFilter && !(sameRun && row && matchesFilter(get().filter, row, comparison?.changes[resultId]));
      set({ result, resultRun, comparison, screen: 'report', ...(hidden ? { filter: 'all' } : {}) });
    });
  },
  async setBaseline(baselineRunId) {
    const resultId = get().result?.id;
    if (resultId === undefined) return;
    const seq = ++reportSeq;
    const comparison = await get().attempt(() => api.getComparison({ resultId, baselineRunId }));
    if (comparison && seq === reportSeq) set({ comparison });
  },
  setEnv: (envId) => set({ envId }),
  async setTheme(theme) {
    paint(theme);
    set({ theme });
    await get().attempt(async () => {
      try {
        await api.setTheme({ theme });
      } catch (e) {
        const saved = (await api.getState()).theme;
        paint(saved);
        set({ theme: saved });
        throw e;
      }
    });
  },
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
    else get().notify('ok', `실행이 끝났습니다.${p.proposals ? ` 검토할 복구 제안이 ${p.proposals}건 있습니다.` : ''}`);
  });
  api.on('changed', ({ login }) => {
    void get().refresh();
    if (login) get().notify(login.saved ? 'ok' : 'err', login.saved ? '로그인 세션을 저장했습니다.' : '로그인 세션을 저장하지 않았습니다.');
  });
  await get().refresh();
  const theme = get().app?.theme;
  if (theme) { paint(theme); set({ theme }); }
  set({ screen: get().app?.sites.length ? 'dashboard' : 'zero' });
}
