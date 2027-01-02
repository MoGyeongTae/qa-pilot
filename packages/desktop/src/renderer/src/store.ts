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
  /** target은 서버가 세션을 확인하기 전에는 없다. */
  scan: (Omit<ScanProgress, 'target'> & { target?: ScanProgress['target'] }) | null;
  run: RunProgress | null;
  toast: Toast | null;
  /** 저장된 데이터를 다시 읽는다. 진행 중에 또 부르면 끝난 뒤 한 번 더 읽는다. 실패는 알림으로 보이고 던지지 않는다. */
  refresh(): Promise<void>;
  go(screen: Screen): void;
  openSite(siteId: number): Promise<void>;
  /**
   * 리포트를 연다. by가 open이면 이 결과가 지금 필터에 가려질 때 필터를 푼다.
   * case: 리포트 안에서 사용자가 고른 케이스. filter: 보던 케이스가 목록에서 빠져 앱이 대신 여는 케이스.
   */
  openResult(resultId: number, by?: 'open' | 'case' | 'filter'): Promise<void>;
  /** 비교 기준 실행을 바꾼다. null이면 자동 */
  setBaseline(runId: number | null): Promise<void>;
  /** 보고 있는 리포트의 오류를 그 케이스의 예상 오류로 등록한다. index는 result.diagnostics의 위치다. */
  expectError(index: number): Promise<void>;
  setEnv(envId: number): void;
  setTheme(theme: ThemeId): Promise<void>;
  notify(kind: Toast['kind'], text: string): void;
  /** 실패를 토스트로 보여 주는 공통 래퍼. 실패하면 undefined. */
  attempt<T>(fn: () => Promise<T>): Promise<T | undefined>;
}

/** 사용자가 고른 이동(화면, 사이트, 결과, 비교 기준)의 순번. 응답이 어떤 순서로 와도 마지막 것만 반영한다. */
let moveSeq = 0;
/** 앱이 대신 여는 케이스의 순번. 사용자의 이동을 취소하지 않으며, 이동이 먼저 반영되면 버린다. */
let autoSeq = 0;
/** refresh를 부른 횟수. 이동하려고 읽는 동안 늘었으면 읽은 값이 이미 낡았을 수 있다. */
let refreshCalls = 0;
let refreshing: Promise<void> | null = null;
let refreshAgain = false;
/** 진행률 이벤트를 받은 횟수. 그보다 먼저 읽기 시작한 상태가 진행률을 되돌리지 않게 한다. */
let runEvents = 0;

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

/** 아직 필요한 응답만 돌려준다. 늦게 온 것은 성공이든 실패든 버린다. */
async function latest<T>(needed: () => boolean, read: () => Promise<T>): Promise<T | undefined> {
  try {
    const value = await read();
    return needed() ? value : undefined;
  } catch (e) {
    if (needed()) useStore.getState().notify('err', (e as Error).message);
    return undefined;
  }
}

/** 새로 고치지 못한 것을 알린다. 사용자가 직접 한 동작의 오류가 떠 있으면 덮어쓰지 않는다. */
function reportRefresh(e: unknown) {
  const { toast, notify } = useStore.getState();
  console.error('refresh', e);
  if (toast?.kind !== 'err') notify('err', `화면을 새로 고치지 못했습니다: ${(e as Error).message}`);
}

/** 앱 상태와, 보고 있는 사이트와 리포트를 다시 읽는다. 읽지 못한 부분은 마지막 화면을 그대로 둔다. */
async function reload() {
  const { getState: get, setState: set } = useStore;
  // 읽는 동안 이 객체가 다른 것으로 바뀌었으면 사용자가 옮기며 더 늦게 읽은 것이므로 덮어쓰지 않는다.
  const { site, result, resultRun, comparison } = get();
  const events = runEvents;
  let app = await api.getState();
  const exists = (siteId: number) => app.sites.some((s) => s.id === siteId);
  /** 읽지 못했으면 undefined. 사이트가 삭제되어 읽지 못한 것과 이미 떠난 화면의 실패는 알리지 않는다. */
  const read = async <T>(siteId: number, showing: () => boolean, f: () => Promise<T>): Promise<T | undefined> => {
    if (!exists(siteId)) return undefined;
    try {
      return await f();
    } catch (e) {
      app = await api.getState().catch(() => app);
      if (exists(siteId) && showing()) reportRefresh(e);
      return undefined;
    }
  };

  const nextSite = site ? await read(site.id, () => get().screen === 'workspace' && get().site === site, () => api.getSite({ siteId: site.id })) : undefined;
  // 실행 중에 연 리포트는 나머지 결과와 건수가 계속 바뀐다. 복구 제안은 워크스페이스에서도 처리할 수 있으므로 같은 실행의 다른 케이스에 남아 있어도 다시 읽는다.
  const live = resultRun?.status === 'running';
  const watching = live || result?.healPending || resultRun?.results.some((r) => r.healPending);
  const onReport = () => get().screen === 'report' && get().result === result;
  const readReport = <T>(f: () => Promise<T>) => read(resultRun!.siteId, onReport, f);
  const nextResult = result && resultRun && watching ? await readReport(() => api.getResult({ resultId: result.id })) : undefined;
  const [nextRun, nextComparison] = nextResult
    ? await Promise.all([
      readReport(() => api.getRun({ runId: nextResult.runId })),
      live ? readReport(() => api.getComparison({ resultId: nextResult.id, baselineRunId: comparison?.selectedRunId ?? null })) : undefined,
    ])
    : [];

  if (!get().app) paint(app.theme);
  set((s) => {
    const home: Screen = app.sites.length ? 'dashboard' : 'zero';
    const next: Partial<UiState> = { app };
    if (!s.app) Object.assign(next, { theme: app.theme, screen: home });
    if (events === runEvents) next.run = app.run;
    if (site && s.site === site) {
      if (!exists(site.id)) {
        next.site = null;
        if (s.screen === 'workspace') next.screen = home;
      } else if (nextSite) {
        next.site = nextSite;
        if (!nextSite.envs.some((e) => e.id === s.envId)) next.envId = nextSite.lastEnvId;
      }
    }
    if (nextResult && s.result === result) {
      next.result = nextResult;
      if (nextRun && s.resultRun === resultRun) next.resultRun = nextRun;
      if (nextComparison && s.comparison === comparison) next.comparison = nextComparison;
    }
    return next;
  });
}

export const useStore = create<UiState>((set, get) => ({
  app: null, theme: null, screen: 'zero', site: null, envId: null, result: null, resultRun: null, comparison: null, filter: 'all', shotMode: 'side', shotSide: 'now', scan: null, run: null, toast: null,

  refresh() {
    refreshCalls++;
    if (refreshing) { refreshAgain = true; return refreshing; }
    refreshing = (async () => {
      try {
        do { refreshAgain = false; await reload().catch(reportRefresh); } while (refreshAgain);
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  },
  go(screen) {
    moveSeq++;
    autoSeq++;
    set({ screen });
    // 앱을 켜 둔 채 세션 파일이 바뀌었을 수 있다. 사이트를 열 때는 openSite가 새로 읽는다.
    if (screen === 'dashboard') void get().refresh();
  },
  async openSite(siteId) {
    const seq = ++moveSeq;
    const calls = refreshCalls;
    const site = await latest(() => seq === moveSeq, () => api.getSite({ siteId }));
    if (!site) return;
    autoSeq++;
    set((s) => ({ site, screen: 'workspace', envId: s.site?.id === siteId && site.envs.some((e) => e.id === s.envId) ? s.envId : site.lastEnvId }));
    if (calls !== refreshCalls) void get().refresh();
  },
  async openResult(resultId, by = 'open') {
    const auto = by === 'filter';
    const seq = auto ? ++autoSeq : ++moveSeq;
    const needed = () => seq === (auto ? autoSeq : moveSeq);
    const calls = refreshCalls;
    const read = await latest(needed, async () => {
      const result = await api.getResult({ resultId });
      if (!needed()) return undefined;
      // 고른 기준은 같은 실행의 다른 케이스를 볼 때만 유지한다.
      const sameRun = get().resultRun?.id === result.runId;
      const baselineRunId = sameRun ? (get().comparison?.selectedRunId ?? null) : null;
      const [resultRun, compared] = await Promise.all([api.getRun({ runId: result.runId }), api.getComparison({ resultId, baselineRunId }).catch((e: Error) => e)]);
      return { result, resultRun, compared, sameRun };
    });
    if (!read) return;
    if (!auto) autoSeq++;
    const { result, resultRun, compared, sameRun } = read;
    // 비교를 읽지 못해도 리포트는 보여 준다.
    const comparison = compared instanceof Error ? null : compared;
    if (compared instanceof Error) get().notify('err', compared.message);
    const row = resultRun.results.find((r) => r.id === resultId);
    const hidden = by === 'open' && !(sameRun && row && matchesFilter(get().filter, row, comparison?.changes[resultId]));
    set({ result, resultRun, comparison, screen: 'report', ...(hidden ? { filter: 'all' } : {}) });
    if (calls !== refreshCalls) void get().refresh();
  },
  async setBaseline(baselineRunId) {
    const resultId = get().result?.id;
    if (resultId === undefined) return;
    const seq = ++moveSeq;
    const calls = refreshCalls;
    const comparison = await latest(() => seq === moveSeq && get().result?.id === resultId, () => api.getComparison({ resultId, baselineRunId }));
    if (!comparison) return;
    autoSeq++;
    set({ comparison });
    if (calls !== refreshCalls) void get().refresh();
  },
  async expectError(index) {
    const resultId = get().result?.id;
    if (resultId === undefined) return;
    await get().attempt(async () => {
      const { code, rule } = await api.addExpectedError({ resultId, index });
      get().notify('ok', `${code}에 예상 오류 ${rule}을(를) 추가했습니다. 다시 실행하면 적용됩니다.`);
      // 지난 판정은 그대로이고, 등록했다는 표시만 새로 읽는다.
      const next = await api.getResult({ resultId });
      set((s) => (s.result?.id === resultId ? { result: next } : {}));
    });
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

/** 스캔한다. 진행 상태는 요청하자마자 두고, 실패하거나 취소해도 지운다. 남으면 스캔 중에 막는 버튼이 계속 잠긴다. */
export async function scanSite(input: Parameters<typeof api.scan>[0]): ReturnType<typeof api.scan> {
  // 이미 스캔하고 있으면 거부되므로 그 스캔의 진행 상태를 건드리지 않는다.
  const first = useStore.getState().scan === null;
  if (first) useStore.setState({ scan: { stage: 'crawl', percent: 4, message: '브라우저 준비 중...', detail: input.url } });
  try {
    return await api.scan(input);
  } finally {
    if (first) useStore.setState({ scan: null });
  }
}

export async function init() {
  const { getState: get, setState: set } = useStore;
  // 진행 이벤트는 스캔 응답보다 늦게 도착할 수 있다. 이미 끝난 스캔은 되살리지 않는다.
  api.on('scan', (scan) => set((s) => (s.scan ? { scan } : {})));
  api.on('run', (p) => {
    runEvents++;
    if (!('finished' in p)) return set({ run: p });
    const attacked = !!get().run?.chaos;
    set({ run: null });
    if (p.error) get().notify('err', `실행이 중단되었습니다: ${p.error}`);
    else if (p.firstFailure) void get().openResult(p.firstFailure);
    else if (attacked) void get().attempt(async () => {
      // 공격은 통과해도 무엇을 했는지 진단을 봐야 하고, 케이스 목록의 최근 결과에는 나오지 않는다.
      const first = (await api.getRun({ runId: p.runId })).results[0];
      if (first) await get().openResult(first.id);
    });
    else get().notify('ok', `실행이 끝났습니다.${p.proposals ? ` 검토할 복구 제안이 ${p.proposals}건 있습니다.` : ''}`);
  });
  api.on('changed', ({ login }) => {
    void get().refresh();
    if (login) get().notify(login.saved ? 'ok' : 'err', login.saved ? '로그인 세션을 저장했습니다.' : (login.error ?? '로그인 세션을 저장하지 않았습니다.'));
  });
  await get().refresh();
}

/** 실행 기록 목록을 다시 읽어야 하는 때를 나타내는 값. 실행이 시작되거나 끝나고 복구 제안이 처리되면 바뀌고, 같은 실행의 케이스를 옮겨 다니면 그대로다. */
export const runListKey = (s: Pick<UiState, 'app' | 'run'>): string =>
  [s.app?.latestResultId, s.run?.runId, s.app?.pendingHeals.map((h) => h.resultId)].join('|');
