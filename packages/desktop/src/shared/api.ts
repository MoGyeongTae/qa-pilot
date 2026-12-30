import type { CachedStep, CaseStatus, CliPreset, CliStatus, Diagnostic, EnvKind, ErrorPolicy, ErrorVerdict, ExecutionMode, ExpectedErrorRule, HealRecord, OpenAiApiStyle, ProviderKind, ResultComparison, StatusChange, StepMatch, StepRecord, ViewportKind } from '@qa-pilot/core';
import type { ThemeId } from './themes';

export type { CachedStep, CaseStatus, CliPreset, CliStatus, Diagnostic, EnvKind, ErrorVerdict, ExecutionMode, ExpectedErrorRule, OpenAiApiStyle, ProviderKind, StatusChange, StepRecord, ViewportKind };
/** 가능한 값 전부. VIEWPORT_KINDS의 순서는 화면에 보이는 순서이기도 하다. */
export const PROVIDERS = ['anthropic', 'gemini', 'openai'] as const satisfies readonly ProviderKind[];
export const VIEWPORT_KINDS = ['pc', 'mobile'] as const satisfies readonly ViewportKind[];
export const ENV_KINDS = ['local', 'staging', 'prod'] as const satisfies readonly EnvKind[];
export const CONNECTIONS = ['api', 'cli'] as const satisfies readonly Settings['connection'][];
export const DRAFT_MODES = ['auto', 'single'] as const satisfies readonly Settings['draftMode'][];
export const OPENAI_APIS = ['auto', 'responses', 'chat'] as const satisfies readonly Settings['openaiApi'][];
export type ResultStatus = CaseStatus | 'running';

export const ENV_LABEL: Record<EnvKind, string> = { local: 'Local', staging: 'Staging', prod: 'Prod' };

/** none: 저장한 적 없음. damaged: 파일은 있지만 되돌릴 수 없음. unavailable: 파일이나 OS의 암호화 저장소를 지금 쓸 수 없음(세션은 정상일 수 있음) */
export type SessionStatus = 'none' | 'ready' | 'damaged' | 'unavailable';
/** 쿠키, 토큰, localStorage의 값은 절대 넘기지 않고 상태만 알린다. */
export interface EnvView {
  id: number;
  kind: EnvKind;
  url: string;
  /** 로그인한 시각(ms). ready일 때만 값이 있다. */
  sessionAt: number | null;
  sessionStatus: SessionStatus;
  /** 세션에 문제가 있거나 예전 평문 파일이 남아 있을 때의 안내 */
  sessionNote: string | null;
}
export interface SiteSummary {
  id: number;
  name: string;
  favicon: string | null;
  envs: EnvView[];
  caseCount: number;
  /** 케이스별 최근 결과 기준. executed는 완료한 결과가 있는 케이스 수이고 passed와 free의 분모다. */
  executed: number;
  /** 최근 결과가 화면 크기마다 모두 통과인 케이스 수 */
  passed: number;
  /** 최근 결과가 화면 크기마다 모두 AI를 부르지 않은 캐시 실행인 케이스 수 */
  free: number;
  lastRunAt: number | null;
  /** 케이스별 최근 결과의 상태 변화를 센 것. 워크스페이스의 건수와 같다. */
  changes: Partial<Record<StatusChange, number>>;
  /** 검토를 기다리는 복구 제안 수 */
  reviews: number;
  /** 최근 완료 실행. 오래된 것부터 최대 5개이고 마지막이 가장 최근이다. 취소되었거나 실행 중인 실행은 없다. */
  runs: RunPoint[];
  /** 리포트 바로가기로 열 결과. 가장 최근의 완료 실행, 없으면 완료한 결과가 있는 가장 최근 실행의 것이다. */
  reportId: number | null;
}
/** 완료한 실행 하나의 집계 */
export interface RunPoint {
  runId: number;
  /** 이 실행을 열 때 보여 줄 결과. 통과하지 못한 것, 자가복구한 것, 첫 번째 순으로 고른다. */
  resultId: number;
  envKind: EnvKind;
  startedAt: number;
  passed: number;
  total: number;
  /** healed: 모두 통과했지만 자가복구가 있었거나 검토를 기다리는 제안이 있음 */
  state: 'passed' | 'failed' | 'healed';
}
/** 모든 사이트의 케이스별 최근 결과를 합한 값. 단위는 케이스이고 SiteSummary의 executed, passed, free의 합과 같다. */
export interface Overview {
  total: number;
  passed: number;
  free: number;
  /** 최근 결과마다 직전 결과가 있는 케이스 total개 중 이번과 직전에 통과한 수. 그런 케이스가 없으면 null */
  trend: { total: number; now: number; before: number } | null;
}
export interface DashboardView {
  sites: SiteSummary[];
  /** 최근 결과가 통과가 아닌 케이스 전부 */
  failures: FailureView[];
  pendingHeals: PendingHealItem[];
  overview: Overview;
}
export interface LatestResult {
  id: number;
  status: ResultStatus;
  startedAt: number;
  /** 가장 최근 실행에서 직전 완료 결과와 달라진 것. 뷰포트가 여럿이면 가장 중요한 것 하나다. */
  change: { kind: StatusChange; resultId: number; viewport: ViewportKind; envKind: EnvKind; baselineAt: number | null } | null;
}
/** 자가복구 기록. 로케이터는 사람이 읽는 문구로만 넘긴다. */
export interface HealView extends Omit<HealRecord, 'beforeLocator' | 'afterLocator'> {
  /** 그 스텝이 끝난 뒤의 화면 */
  stepShot: string | null;
}
/** 수락을 기다리는 복구 제안 */
export interface PendingHealView {
  /** 이 제안을 만든 실행 결과 */
  resultId: number;
  runId: number;
  envKind: EnvKind;
  createdAt: number;
  items: HealView[];
}
export interface PendingHealItem {
  resultId: number;
  runId: number;
  siteId: number;
  siteName: string;
  caseCode: string;
  caseTitle: string;
  viewport: ViewportKind;
  envKind: EnvKind;
  changes: { before: string; after: string }[];
}
export interface CacheView {
  viewport: ViewportKind;
  /** 지금 케이스 내용으로 바로 쓸 수 있는 캐시가 있는지 */
  ready: boolean;
  stepCount: number;
  updatedAt: number | null;
  /** 캐시가 없는 이유. ready인데 값이 있으면 최근 AI 실행이 새 캐시를 만들지 못해 이전 것을 쓰고 있다는 뜻이다. */
  note: string | null;
  heal: PendingHealView | null;
}
export interface CachePreview {
  viewport: ViewportKind;
  /** 조작 없이 첫 화면만 확인하는 캐시인지 */
  firstScreenOnly: boolean;
  steps: { step: CachedStep; target: string | null }[];
}
export interface CaseView {
  id: number;
  suiteId: number;
  code: string;
  title: string;
  steps: string;
  expected: string;
  path: string;
  enabled: boolean;
  expectedErrors: ExpectedErrorRule[];
  /** 저장된 규칙을 읽을 수 없는지. 다시 등록할 때까지 이 케이스는 실행하지 않는다. */
  rulesDamaged: boolean;
  latest: LatestResult | null;
  caches: CacheView[];
}
export interface SuiteView {
  id: number;
  name: string;
  cases: CaseView[];
}
export interface SiteDetail extends SiteSummary {
  lastEnvId: number | null;
  scan: { at: number; pages: number; duplicatesSkipped: number; mapChars: number; failed: { path: string; reason: string }[] } | null;
  suites: SuiteView[];
}
export interface FailureView {
  resultId: number;
  siteId: number;
  siteName: string;
  caseCode: string;
  caseTitle: string;
  status: ResultStatus;
  summary: string;
  startedAt: number;
  envKind: EnvKind;
  /** 최근 실행에서 통과하지 못한 화면 크기. resultId는 그중 변화가 가장 중요한 것이다. */
  viewports: ViewportKind[];
  change: StatusChange | null;
  executionMode: ExecutionMode;
  llmCalls: number;
}
export interface RunView {
  id: number;
  siteId: number;
  siteName: string;
  envKind: EnvKind;
  baseUrl: string;
  headed: boolean;
  status: 'running' | 'done' | 'cancelled';
  model: string;
  startedAt: number;
  finishedAt: number | null;
  results: ResultRow[];
}
export interface ResultRow {
  id: number;
  caseCode: string;
  caseTitle: string;
  viewport: ViewportKind;
  status: ResultStatus;
  durationMs: number;
  executionMode: ExecutionMode;
  llmCalls: number;
  /** 이 실행이 만든 복구 제안이 아직 검토를 기다리는지 */
  healPending: boolean;
}
export interface ResultDetail extends ResultRow {
  /** 처음 보여 줄 스텝의 배열 위치 */
  initialStep: number;
  /** 등록 사이트로 보낸 fetch/xhr 수. 세지 않은 과거 결과는 null */
  apiCount: number | null;
  /** 저장된 스텝이나 진단을 읽을 수 없어 일부를 뺐는지 */
  damaged: boolean;
  /** 케이스가 삭제되었으면 null */
  caseId: number | null;
  heals: HealView[];
  runId: number;
  summary: string;
  aiVerdict: string | null;
  steps: StepRecord[];
  diagnostics: Diagnostic[];
  inputTokens: number;
  outputTokens: number;
  startedAt: number;
  /** AI 실행이 통과했지만 캐시하지 않은 이유 */
  cacheNote: string | null;
  /** 통과를 오류 기준으로 실패로 바꾼 이유. 다른 이유로 끝났거나 과거 결과면 null */
  errorVerdict: ErrorVerdict | null;
  /** 케이스의 지금 규칙에 맞는 오류의 diagnostics 배열 위치. 실행할 때 맞았는지는 diagnostics의 expected에 있다. */
  registered: number[];
}
/** 비교 기준으로 고를 수 있는 과거 실행 */
export interface BaselineRun {
  runId: number;
  startedAt: number;
  passed: number;
  total: number;
  /** 보고 있는 케이스와 뷰포트의 완료 결과가 있는지 */
  hasCase: boolean;
}
export interface BaselineStep {
  match: StepMatch;
  index: number;
  title: string;
  url: string;
  screenshot: string | null;
}
export interface ComparisonView {
  /** 직접 고른 실행. null이면 케이스·뷰포트별 직전 완료 결과와 비교한다. */
  selectedRunId: number | null;
  runs: BaselineRun[];
  /** 이 실행에 속한 결과들의 상태 변화. 표시할 것이 없는 결과는 빠진다. */
  changes: Record<number, StatusChange>;
  /** 보고 있는 결과의 비교 대상. 없으면 null */
  baseline: (ResultComparison & {
    resultId: number;
    runId: number;
    status: ResultStatus;
    startedAt: number;
    /** 기준 결과는 완료됐지만 그 실행은 도중에 취소됐는지. 자동 기준에서만 나오고, 직접 고르는 목록에는 없는 실행이다. */
    runCancelled: boolean;
    stepCount: number;
    executionMode: ExecutionMode;
    llmCalls: number;
    /** 현재 스텝과 같은 순서. 기준에 기록된 스텝이 없으면 null */
    steps: (BaselineStep | null)[];
  }) | null;
}
export interface CliSettings {
  preset: CliPreset;
  /** 비우면 자동으로 찾는다. */
  paths: Record<CliPreset, string>;
  /** 비우면 CLI의 기본 모델 */
  models: Record<CliPreset, string>;
  /** custom 전용. 한 항목이 인자 하나다. */
  customArgs: string[];
}
export interface Settings extends ErrorPolicy {
  /** api: 등록한 API Key로 호출. cli: 이 PC에 설치된 AI CLI로 호출 */
  connection: 'api' | 'cli';
  cli: CliSettings;
  provider: ProviderKind;
  models: Record<ProviderKind, { run: string; draft: string }>;
  /** auto: 초안은 경량 모델, 실행은 기본 모델. single: 모두 기본 모델 */
  draftMode: 'auto' | 'single';
  openaiBaseUrl: string;
  openaiApi: 'auto' | OpenAiApiStyle;
  maxSteps: number;
  timeoutSec: number;
  slowApiMs: number;
  /** 캐시 실행이 요소를 못 찾으면 AI로 다시 찾는다. 결과는 수락해야 캐시에 반영된다. */
  selfHealingEnabled: boolean;
  defaultViewport: ViewportKind;
  headed: boolean;
  crawlDepth: number;
  crawlPages: number;
}
/** 설정을 저장하면서 OpenAI 키를 지운 이유. host_changed: API 서버가 바뀜, damaged: 저장된 설정이 손상되었거나 주소를 읽을 수 없어 이전 서버를 모름 */
export type KeyClearReason = 'host_changed' | 'damaged';
export interface AppState extends DashboardView {
  version: string;
  latestResultId: number | null;
  settings: Settings;
  /** 고른 테마. 고른 적이 없으면 OS 설정에 따른 기본값 */
  theme: ThemeId;
  /** 키 자체는 절대 넘기지 않고 등록 여부만 알린다. */
  hasKey: Record<ProviderKind, boolean>;
  /** 현재 연결 방식의 표시 이름과 준비 여부. problem은 준비되지 않은 이유. */
  llm: { label: string; problem: string | null };
  suggestions: Record<ProviderKind, string[]>;
  dataDir: string;
  scanning: boolean;
  run: RunProgress | null;
  /** 열려 있는 로그인 창. replaces는 읽지 못해 빈 창으로 연 기존 세션의 상태이며, 이때는 완료를 눌러야만 저장해 기존 세션을 대신한다. */
  login: { envId: number; replaces: 'damaged' | 'unavailable' | null } | null;
}
export interface ScanProgress {
  stage: 'crawl' | 'draft' | 'done';
  percent: number;
  message: string;
  detail: string;
}
export interface RunProgress {
  runId: number;
  siteId: number;
  siteName: string;
  index: number;
  total: number;
  caseCode: string;
  caseTitle: string;
  viewport: ViewportKind;
  stepTitle: string;
  headed: boolean;
  executionMode: ExecutionMode;
  /** 이 케이스를 실행하다 자가복구로 AI를 불렀는지 */
  healing: boolean;
}
export interface CaseInput {
  title: string;
  steps: string;
  expected: string;
  path: string;
  /** 없으면 저장된 규칙을 그대로 둔다. */
  expectedErrors?: ExpectedErrorRule[];
}

/** 요청/응답 IPC. 채널 이름은 `qa:<키>`이고 인자는 객체 하나다. */
export interface Api {
  getState(): Promise<AppState>;
  getSite(a: { siteId: number }): Promise<SiteDetail>;
  scan(a: { url: string; include: string[]; exclude: string[] }): Promise<{ siteId: number; draftError: string | null }>;
  cancelScan(): Promise<void>;
  createSite(a: { name: string; envs: { kind: EnvKind; url: string }[] }): Promise<{ siteId: number }>;
  updateSite(a: { siteId: number; name: string; envs: { kind: EnvKind; url: string }[] }): Promise<void>;
  deleteSite(a: { siteId: number }): Promise<void>;
  generateDraft(a: { siteId: number }): Promise<{ added: number }>;
  addCase(a: { siteId: number; suiteId: number | null; title: string }): Promise<void>;
  updateCase(a: { caseId: number } & CaseInput): Promise<void>;
  /** 리포트의 오류를 그 케이스의 예상 오류로 등록한다. index는 ResultDetail.diagnostics의 위치다. */
  addExpectedError(a: { resultId: number; index: number }): Promise<{ code: string; rule: string }>;
  setCasesEnabled(a: { caseIds: number[]; enabled: boolean }): Promise<void>;
  deleteCase(a: { caseId: number }): Promise<void>;
  /** 지금 쓸 수 있는 캐시의 스텝. */
  getCache(a: { caseId: number }): Promise<CachePreview[]>;
  clearCache(a: { caseId: number }): Promise<void>;
  /** 복구 제안을 확정 캐시에 반영한다. resultId를 주면 그 실행이 만든 제안일 때만 처리한다. */
  acceptHeal(a: { caseId: number; viewport: ViewportKind; resultId?: number }): Promise<void>;
  /** 복구 제안을 버린다. 확정 캐시는 그대로다. */
  rejectHeal(a: { caseId: number; viewport: ViewportKind; resultId?: number }): Promise<void>;
  importSpec(a: { siteId: number }): Promise<{ added: number; updated: number } | null>;
  exportSpec(a: { siteId: number }): Promise<string | null>;
  startRun(a: { siteId: number; envId: number; caseIds: number[]; viewports: ViewportKind[]; headed: boolean; /** 캐시가 있어도 AI로 실행한다 */ forceAi?: boolean }): Promise<{ runId: number }>;
  startBatch(): Promise<{ runId: number }>;
  cancelRun(): Promise<void>;
  listRuns(): Promise<RunView[]>;
  getRun(a: { runId: number }): Promise<RunView>;
  getResult(a: { resultId: number }): Promise<ResultDetail>;
  /** baselineRunId가 null이면 자동 기준. 같은 사이트·환경의 과거 완료 실행이 아니면 거부한다. */
  getComparison(a: { resultId: number; baselineRunId: number | null }): Promise<ComparisonView>;
  startLogin(a: { envId: number }): Promise<void>;
  finishLogin(a: { save: boolean }): Promise<void>;
  clearSession(a: { envId: number }): Promise<void>;
  /** keyClearReason은 저장되어 있던 OpenAI 키를 실제로 지웠을 때만 값이 있다. */
  saveSettings(a: Settings): Promise<{ keyClearReason: KeyClearReason | null }>;
  /** 다른 설정과 따로 바로 저장한다. */
  setTheme(a: { theme: ThemeId }): Promise<void>;
  setApiKey(a: { provider: ProviderKind; key: string }): Promise<void>;
  testProvider(): Promise<{ message: string }>;
  /** 저장하지 않은 경로도 확인할 수 있다. AI는 호출하지 않는다. */
  detectCli(a: { preset: CliPreset; path: string }): Promise<CliStatus>;
  pickCliPath(): Promise<string | null>;
  openDataFolder(): Promise<void>;
}
export const API_METHODS = [
  'getState', 'getSite', 'scan', 'cancelScan', 'createSite', 'updateSite', 'deleteSite', 'generateDraft', 'addCase', 'updateCase', 'addExpectedError', 'setCasesEnabled',
  'deleteCase', 'getCache', 'clearCache', 'acceptHeal', 'rejectHeal', 'importSpec', 'exportSpec', 'startRun', 'startBatch', 'cancelRun', 'listRuns', 'getRun', 'getResult', 'getComparison', 'startLogin', 'finishLogin',
  'clearSession', 'saveSettings', 'setTheme', 'setApiKey', 'testProvider', 'detectCli', 'pickCliPath', 'openDataFolder',
] as const satisfies readonly (keyof Api)[];

export interface Events {
  scan: ScanProgress;
  run: RunProgress | { finished: true; runId: number; firstFailure: number | null; /** 새로 검토할 복구 제안 수 */ proposals: number; error: string | null };
  /** 저장된 데이터가 바뀌었으니 다시 읽으라는 신호 */
  changed: { login?: { saved: boolean; /** 저장하지 못한 이유 */ error?: string } };
}
export const EVENT_NAMES = ['scan', 'run', 'changed'] as const satisfies readonly (keyof Events)[];
export type Bridge = Api & { on<K extends keyof Events>(name: K, cb: (payload: Events[K]) => void): () => void };
/** 핸들러 오류를 "Error invoking remote method…" 접두어 없이 전달하기 위한 봉투. */
export type Envelope = { ok: true; value: unknown } | { ok: false; error: string };

export const shotUrl = (runId: number, resultId: number, file: string) => `qa-shot://shot/${runId}/${resultId}/${file}`;

/** AI를 한 번도 부르지 않은 캐시 실행인지. 캐시로 실행했어도 자가복구로 AI를 불렀으면 아니다. */
export const isFreeCacheResult = (r: Pick<ResultRow, 'executionMode' | 'llmCalls'>): boolean => r.executionMode === 'cached' && r.llmCalls === 0;

export type ResultFilter = 'all' | 'failed' | 'healed' | 'now_passing';
/** 리포트의 필터에 맞는 결과인지. 취소되었거나 실행 중인 결과는 실패로 세지 않는다. */
export function matchesFilter(filter: ResultFilter, r: Pick<ResultRow, 'status' | 'executionMode' | 'llmCalls' | 'healPending'>, change: StatusChange | undefined): boolean {
  if (filter === 'failed') return !['passed', 'running', 'cancelled'].includes(r.status);
  if (filter === 'healed') return r.executionMode === 'self-healed' || (r.executionMode === 'cached' && r.llmCalls > 0) || r.healPending;
  return filter === 'all' || change === filter;
}
