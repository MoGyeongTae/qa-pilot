import { rmSync, statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  crawlSite, createProvider, DEFAULT_MODELS, detectCli, disposeLocalCli, generateChecklist, hostKey, inferEnvKind, launchBrowser, LocalCliProvider, openLoginSession, parseQaSpec, parseSiteUrl, raceTimeout, resolveCli, runCase, serializeQaSpec,
  type CaseCache, type CaseRunResult, type CliPreset, type EnvKind, type ExecutionMode, type LlmProvider, type LoginSession, type StorageState,
} from '@qa-pilot/core';
import { ENV_KINDS, ENV_LABEL, PROVIDERS, type AppState, type Events, type KeyClearReason, type ProviderKind, type RunProgress, type Settings, type ViewportKind } from '../shared/api';
import type { ThemeId } from '../shared/themes';
import { Store, type EnvRow, type RunCaseRow } from './db';
import { readRules } from './db/client';
import { SecretStore } from './secrets';
import { SessionStore, type SessionKey } from './sessions';

type Emit = <K extends keyof Events>(name: K, payload: Events[K]) => void;
const API_LABEL: Record<ProviderKind, string> = { anthropic: 'Claude', gemini: 'Gemini', openai: 'OpenAI 호환' };
/** session은 시작할 때 읽은 로그인 상태다. 실행이 끝날 때까지 이것만 쓴다. */
interface Job { env: EnvRow; cases: RunCaseRow[]; viewports: ViewportKind[]; headed: boolean; forceAi: boolean; session?: StorageState | null }
/** 필요할 때 한 번만 만든다. 만들지 못하면 이유를 담는다. */
type Ai = () => Promise<{ provider: LlmProvider } | { problem: string }>;
const SETTINGS_DAMAGED = '저장된 설정이 손상되어 AI를 호출하지 않았습니다. 설정에서 AI 연결을 확인하고 다시 저장해 주세요.';
const RULES_DAMAGED = '저장된 예상 오류 규칙이 손상되어 실행하지 않았습니다. 필수 오류를 확인하지 못한 채 통과할 수 있기 때문입니다. 케이스 편집에서 규칙을 다시 등록해 주세요.';
const CACHE_ONLY = '캐시 (AI 호출 없음)';
const sessionKey = (env: EnvRow): SessionKey => ({ siteId: env.site_id, kind: env.kind });

interface LoginEntry { envId: number; session: LoginSession | null; /** 읽지 못해 빈 창으로 연 기존 세션의 상태 */ replaces: 'damaged' | 'unavailable' | null; cancelled: boolean }
const LOGIN_NOT_SAVED = '로그인 창이 닫혀 저장하지 않았습니다. 기존 세션 파일은 그대로입니다. 바꾸려면 다시 로그인한 뒤 앱에서 [로그인 완료 · 저장]을 눌러 주세요.';

export class Service {
  readonly store: Store;
  private secrets: SecretStore;
  private sessions: SessionStore;
  private scanAbort: AbortController | null = null;
  private runAbort: AbortController | null = null;
  private testAbort: AbortController | null = null;
  private runDone: Promise<void> = Promise.resolve();
  private progress: RunProgress | null = null;
  private login: LoginEntry | null = null;

  constructor(private dataDir: string, private version: string, private emit: Emit, private fallbackTheme: ThemeId) {
    this.store = new Store(join(dataDir, 'qa-pilot.sqlite'), (key) => this.sessions.view(key));
    this.sessions = new SessionStore(dataDir, () => this.emit('changed', {}));
    this.secrets = new SecretStore(join(dataDir, 'secrets.json'));
  }

  resultDir(runId: number, resultId: number) { return join(this.dataDir, 'runs', String(runId), String(resultId)); }

  getState(): AppState {
    const map = <T>(f: (k: ProviderKind) => T) => Object.fromEntries(PROVIDERS.map((k) => [k, f(k)])) as Record<ProviderKind, T>;
    return {
      version: this.version, ...this.store.dashboard(), latestResultId: this.store.latestResultId(), settings: this.store.getSettings(), theme: this.theme(),
      hasKey: map((k) => this.secrets.has(k)), llm: this.llmStatus(), suggestions: map((k) => DEFAULT_MODELS[k].suggestions), dataDir: this.dataDir,
      scanning: !!this.scanAbort, run: this.progress, login: this.login ? { envId: this.login.envId, replaces: this.login.replaces } : null,
    };
  }

  private llmStatus(): AppState['llm'] {
    const { settings: s, damaged } = this.store.readSettings();
    if (damaged) return { label: 'AI 연결', problem: '설정 확인 필요' };
    if (s.connection === 'api') {
      const ready = this.secrets.has(s.provider) || (s.provider === 'openai' && !!s.openaiBaseUrl);
      return { label: `API (${API_LABEL[s.provider]})`, problem: ready ? null : 'API Key 필요' };
    }
    let problem: string | null = null;
    try {
      resolveCli(s.cli.preset, s.cli.paths[s.cli.preset]);
    } catch {
      problem = 'CLI 없음';
    }
    return { label: `로컬 CLI (${s.cli.preset === 'custom' ? '사용자 지정' : s.cli.preset})`, problem };
  }

  /** AI를 부르는 모든 기능이 여기서 연결을 얻는다. */
  private async provider(purpose: 'run' | 'draft'): Promise<LlmProvider> {
    const { settings: s, damaged } = this.store.readSettings();
    // 기본값으로 바뀐 연결을 쓰면 키가 다른 서버로 가거나 고르지 않은 유료 API를 부를 수 있다. 키를 읽기 전에 멈춘다.
    if (damaged) throw new Error(SETTINGS_DAMAGED);
    if (s.connection === 'cli') {
      const { preset, paths, models: cliModels, customArgs } = s.cli;
      return new LocalCliProvider({ preset, path: paths[preset], model: cliModels[preset], customArgs });
    }
    const models = s.models[s.provider];
    return createProvider({
      provider: s.provider,
      model: purpose === 'draft' && s.draftMode === 'auto' ? models.draft : models.run,
      apiKey: await this.secrets.get(s.provider),
      ...(s.provider === 'openai' && s.openaiBaseUrl ? { baseUrl: s.openaiBaseUrl } : {}),
      ...(s.openaiApi !== 'auto' ? { openaiApi: s.openaiApi } : {}),
    });
  }

  // ── 스캔 ──
  async scan(input: string, include: string[], exclude: string[]): Promise<{ siteId: number; draftError: string | null }> {
    if (this.scanAbort) throw new Error('이미 스캔이 진행 중입니다.');
    const url = parseSiteUrl(input);
    const abort = (this.scanAbort = new AbortController());
    try {
      const s = this.store.getSettings();
      const known = this.store.findEnvByHost(hostKey(url));
      const session = known && (await this.loadSessions([known]))[0];
      const result = await crawlSite({
        url: url.toString(), maxDepth: s.crawlDepth, maxPages: s.crawlPages, include, exclude, signal: abort.signal,
        ...(session ? { storageState: session } : {}),
        onProgress: (p) => this.emit('scan', {
          stage: 'crawl', percent: Math.min(60, 8 + Math.round((p.visited / Math.max(1, Math.min(p.maxPages, p.visited + p.queued + 1))) * 52)),
          message: 'Playwright 크롤러로 페이지 구조 수집 중... (토큰 0원)', detail: `${p.path} · ${p.visited}개 수집, ${p.queued}개 대기`,
        }),
      });
      // 해시·쿼리를 뺀 진입 주소를 환경의 기준 URL로 삼는다.
      const base = new URL(result.finalUrl);
      base.search = '';
      const siteId = this.store.upsertScan(result, base.toString(), inferEnvKind(base));
      this.emit('changed', {});
      let draftError: string | null = null;
      if (this.store.nextNumber(siteId) === 1) {
        this.emit('scan', { stage: 'draft', percent: 68, message: '인터랙션 요약본으로 LLM 1회 초안 생성 중...', detail: `${result.stats.pages}개 페이지 → ${result.stats.mapChars.toLocaleString()}자로 압축` });
        try {
          await this.draft(siteId, abort.signal);
        } catch (e) {
          if (abort.signal.aborted) throw e;
          draftError = (e as Error).message;
        }
      }
      this.emit('scan', { stage: 'done', percent: 100, message: '사이트 카테고리 자동 생성 완료! 워크스페이스로 이동합니다.', detail: '' });
      this.emit('changed', {});
      return { siteId, draftError };
    } finally {
      this.scanAbort = null;
    }
  }
  cancelScan() { this.scanAbort?.abort(); }

  async generateDraft(siteId: number): Promise<{ added: number }> {
    if (this.scanAbort) throw new Error('스캔이 끝난 뒤 다시 시도해 주세요.');
    const abort = (this.scanAbort = new AbortController());
    try {
      return { added: await this.draft(siteId, abort.signal) };
    } finally {
      this.scanAbort = null;
      this.emit('changed', {});
    }
  }
  private async draft(siteId: number, signal: AbortSignal): Promise<number> {
    const map = this.store.getScanMap(siteId);
    if (!map) throw new Error('먼저 URL 스캔을 실행해 주세요.');
    const env = this.store.defaultEnv(siteId);
    const { suites } = await generateChecklist(await this.provider('draft'), map, { signal, ...(env ? { env: env.kind } : {}) });
    return this.store.addSuites(siteId, suites);
  }

  // ── 사이트 ──
  private normalizeEnvs(envs: { kind: EnvKind; url: string }[]) {
    const out = envs.map((e) => { const u = parseSiteUrl(e.url); u.hash = ''; u.search = ''; return { kind: e.kind, url: u.toString() }; });
    if (!out.length) throw new Error('환경 URL을 하나 이상 입력해 주세요.');
    if (new Set(out.map((e) => e.kind)).size !== out.length) throw new Error('같은 환경을 두 번 등록할 수 없습니다.');
    return out;
  }
  createSite(name: string, envs: { kind: EnvKind; url: string }[]) {
    const list = this.normalizeEnvs(envs);
    const siteId = this.store.createSite(name || new URL(list[0]!.url).host, list);
    this.emit('changed', {});
    return { siteId };
  }
  /** 세션을 지우는 일은 모두 여기를 거친다. 세션의 다른 작업이 끝나기를 기다리는 동안 실행이나 로그인이 시작됐으면 거절한다. */
  private async changeSessions<T>(siteId: number, work: (remove: (kind: EnvKind) => void) => T): Promise<T> {
    this.assertIdle();
    try {
      return await this.sessions.change(ENV_KINDS.map((kind) => ({ siteId, kind })), (remove) => { this.assertIdle(); return work((kind) => remove({ siteId, kind })); });
    } finally {
      this.emit('changed', {});
    }
  }
  updateSite(siteId: number, name: string, envs: { kind: EnvKind; url: string }[]): Promise<void> {
    const list = this.normalizeEnvs(envs);
    return this.changeSessions(siteId, (remove) => this.store.updateSite(siteId, name, list, remove));
  }
  /** 세션을 먼저 지운다. 지우지 못하면 사이트도 남겨 다시 삭제할 수 있게 한다. */
  deleteSite(siteId: number): Promise<void> {
    return this.changeSessions(siteId, (remove) => {
      ENV_KINDS.forEach(remove);
      rmSync(join(this.dataDir, 'sessions', String(siteId)), { recursive: true, force: true });
      for (const runId of this.store.deleteSite(siteId)) rmSync(join(this.dataDir, 'runs', String(runId)), { recursive: true, force: true });
    });
  }
  private assertIdle() {
    if (this.runAbort) throw new Error('실행 중에는 변경할 수 없습니다. 실행을 중지한 뒤 다시 시도해 주세요.');
    if (this.login) throw new Error('로그인 창을 먼저 닫아 주세요.');
  }

  // ── qa-spec.md ──
  async importSpec(siteId: number, file: string) {
    if (statSync(file).size > 1_000_000) throw new Error('파일이 너무 큽니다. (최대 1MB)');
    const spec = parseQaSpec(await readFile(file, 'utf8'));
    if (spec.problems) throw new Error(`예상 오류를 읽지 못해 가져오지 않았습니다. ${spec.problems.slice(0, 3).join(' ')}${spec.problems.length > 3 ? ` 외 ${spec.problems.length - 3}건` : ''}`);
    if (!spec.suites.length) throw new Error('파일에서 체크리스트를 찾지 못했습니다.');
    const result = this.store.importSpec(siteId, spec);
    this.emit('changed', {});
    return result;
  }
  exportSpec(siteId: number, file: string) { return writeFile(file, serializeQaSpec(this.store.exportSpec(siteId)), 'utf8'); }

  /** 실행이 끝난 리포트에서만 등록한다. 실행 중인 케이스는 시작할 때의 규칙을 쓰므로 바꿔도 적용되지 않는다. */
  addExpectedError(resultId: number, index: number) {
    if (this.runAbort) throw new Error('실행 중에는 예상 오류를 추가할 수 없습니다. 실행이 끝난 뒤 다시 시도해 주세요.');
    const added = this.store.addExpectedError(resultId, index);
    this.emit('changed', {});
    return added;
  }

  // ── 로그인 세션 ──
  /** 이전 버전의 평문 세션을 암호화 파일로 옮긴다. 앱을 켤 때 부르고, 화면은 기다리지 않는다. */
  async migrateSessions() {
    await this.sessions.migrateAll();
    this.emit('changed', {});
  }
  /** 화면에 보일 세션 상태를 새로 확인한다. getState와 getSite보다 먼저 부른다. */
  checkSessions(siteId?: number) { return this.sessions.check(this.store.listEnvs(siteId).map(sessionKey)); }
  /** 실행에 쓸 로그인 상태를 모두 읽는다. 하나라도 쓸 수 없으면 어느 환경인지 알리고 아무것도 시작하지 않는다. */
  private async loadSessions(envs: EnvRow[]): Promise<(StorageState | null)[]> {
    const loaded = await Promise.allSettled(envs.map((env) => this.sessions.load(sessionKey(env))));
    const problems = loaded.flatMap((r, i) => (r.status === 'rejected' ? [`${this.store.getSiteBasic(envs[i]!.site_id)?.name} · ${ENV_LABEL[envs[i]!.kind]}: ${(r.reason as Error).message}`] : []));
    if (problems.length) {
      this.emit('changed', {});
      throw new Error(problems.join('\n'));
    }
    return loaded.map((r) => (r as PromiseFulfilledResult<StorageState | null>).value);
  }
  async startLogin(envId: number) {
    this.assertIdle();
    const env = this.store.getEnv(envId);
    const entry: LoginEntry = { envId, session: null, replaces: null, cancelled: false };
    this.login = entry;
    this.emit('changed', {});
    try {
      // 로그인을 다 마친 뒤에 저장이 거부되지 않도록 창을 열기 전에 확인한다.
      await this.sessions.assertWritable();
      const key = sessionKey(env);
      // 읽지 못한 세션은 빈 창에서 다시 로그인한다. 로그인하지 않고 창만 닫았을 때 기존 파일을 덮어쓰지 않도록 완료를 눌러야만 저장한다.
      const state = await this.sessions.load(key).catch(() => {
        entry.replaces = this.sessions.view(key).status === 'damaged' ? 'damaged' : 'unavailable';
        this.emit('changed', {});
        return null;
      });
      entry.session = await openLoginSession(env.base_url, { ...(state ? { state } : {}), saveOnClose: !entry.replaces, save: (next) => this.sessions.save(key, next) });
    } catch (e) {
      this.login = null;
      this.emit('changed', {});
      throw e;
    }
    void entry.session.done.then((login) => {
      this.login = null;
      const closed = entry.replaces && !entry.cancelled && !login.saved && login.error === undefined;
      this.emit('changed', { login: closed ? { ...login, error: LOGIN_NOT_SAVED } : login });
    });
  }
  async finishLogin(save: boolean) {
    if (!this.login?.session) throw new Error('열려 있는 로그인 창이 없습니다.');
    if (!save) this.login.cancelled = true;
    await (save ? this.login.session.save() : this.login.session.cancel());
  }
  clearSession(envId: number): Promise<void> {
    const env = this.store.getEnv(envId);
    return this.changeSessions(env.site_id, (remove) => remove(env.kind));
  }

  // ── 실행 ──
  async startRun(siteId: number, envId: number, caseIds: number[], viewports: ViewportKind[], headed: boolean, forceAi: boolean) {
    const env = this.store.getEnv(envId);
    if (env.site_id !== siteId) throw new Error('환경이 이 사이트에 속하지 않습니다.');
    const cases = this.store.casesForRun(siteId, caseIds);
    if (!cases.length) throw new Error('실행할 케이스를 선택해 주세요.');
    return this.launch([{ env, cases, viewports, headed, forceAi }]);
  }
  async startBatch() {
    const { defaultViewport } = this.store.getSettings();
    const jobs = this.store.listSiteIds().flatMap((id): Job[] => {
      const env = this.store.defaultEnv(id);
      const cases = this.store.casesForRun(id, null);
      return env && cases.length ? [{ env, cases, viewports: [defaultViewport], headed: false, forceAi: false }] : [];
    });
    if (!jobs.length) throw new Error('실행할 체크리스트가 있는 사이트가 없습니다.');
    return this.launch(jobs);
  }

  private async launch(jobs: Job[]): Promise<{ runId: number }> {
    this.assertIdle();
    const abort = (this.runAbort = new AbortController());
    let made: ReturnType<Ai> | undefined;
    const ai: Ai = () => (made ??= this.provider('run').then((provider) => ({ provider }), (e: Error) => ({ problem: e.message })));
    let firstId: number;
    try {
      const sessions = await this.loadSessions(jobs.map((j) => j.env));
      jobs.forEach((j, i) => { j.session = sessions[i]!; });
      // 실행할 케이스가 모두 AI를 써야 하는데 연결할 수 없으면 실행 기록을 만들기 전에 알린다.
      if (!jobs.some((j) => this.cachedCount(j))) {
        const r = await ai();
        if ('problem' in r) throw new Error(r.problem);
      }
      firstId = this.store.createRun(jobs[0]!.env, jobs[0]!.headed, await this.modelLabel(jobs[0]!, ai));
    } catch (e) {
      this.runAbort = null;
      throw e;
    }
    this.runDone = this.execute(jobs, ai, firstId, abort.signal);
    return { runId: firstId };
  }
  private cache(job: Job, c: RunCaseRow, viewport: ViewportKind): CaseCache | null { return job.forceAi ? null : this.store.getCache(c, viewport); }
  /** AI 없이 끝나는 실행의 수. 규칙이 손상된 케이스는 실행하지 않는다. */
  private cachedCount(job: Job): number { return job.cases.flatMap((c) => job.viewports.filter((v) => readRules(c.expected_errors_json).damaged || this.cache(job, c, v))).length; }
  private async modelLabel(job: Job, ai: Ai): Promise<string> {
    if (this.cachedCount(job) === job.cases.length * job.viewports.length) return CACHE_ONLY;
    const r = await ai();
    return 'provider' in r ? r.provider.model : CACHE_ONLY;
  }

  private async execute(jobs: Job[], ai: Ai, firstId: number, signal: AbortSignal) {
    const s = this.store.getSettings();
    const secrets = await this.secrets.values();
    const total = jobs.reduce((n, j) => n + j.cases.length * j.viewports.length, 0);
    let index = 0;
    let runId = firstId;
    let firstFailure: number | null = null;
    let proposals = 0;
    let error: string | null = null;
    try {
      for (const [i, job] of jobs.entries()) {
        if (signal.aborted) break;
        if (i > 0) runId = this.store.createRun(job.env, job.headed, await this.modelLabel(job, ai));
        const site = this.store.getSiteBasic(job.env.site_id)!;
        const browser = await launchBrowser({ headless: !job.headed, ...(job.headed ? { slowMo: 150 } : {}) });
        try {
          for (const testCase of job.cases) {
            const { rules: expectedErrors, damaged: rulesDamaged } = readRules(testCase.expected_errors_json);
            for (const viewport of job.viewports) {
              if (signal.aborted) break;
              const cache = this.cache(job, testCase, viewport);
              const executionMode = cache ? 'cached' : 'ai';
              const resultId = this.store.startResult(runId, testCase, viewport, executionMode);
              const base: RunProgress = {
                runId, siteId: site.id, siteName: site.name, index: ++index, total, caseCode: testCase.code, caseTitle: testCase.title, viewport, stepTitle: '브라우저 준비 중', headed: job.headed, executionMode, healing: false,
              };
              const report = (stepTitle: string) => this.emit('run', (this.progress = { ...base, stepTitle }));
              report(base.stepTitle);
              // 자가복구를 껐으면 AI 연결을 만들지도 않는다. 켰어도 여기서는 준비만 하고 부르지 않으며, 연결할 수 없으면 복구 없이 실행한다.
              const link: { provider?: LlmProvider; problem?: string } = rulesDamaged || (cache && !s.selfHealingEnabled) ? {} : await ai();
              const result = rulesDamaged ? notRun(RULES_DAMAGED, executionMode) : link.problem !== undefined && !cache ? notRun(`캐시가 없어 AI로 실행해야 하지만 연결할 수 없습니다: ${link.problem}`, 'ai') : await runCase({
                ...(link.provider ? { provider: link.provider } : {}), cache, secrets, testCase, browser, viewport, signal, baseUrl: job.env.base_url, env: job.env.kind, artifactsDir: this.resultDir(runId, resultId),
                ...(job.session ? { storageState: job.session } : {}), maxSteps: s.maxSteps, timeoutMs: s.timeoutSec * 1000, slowApiMs: s.slowApiMs,
                failOnHardErrors: s.failOnHardErrors, failOn4xx: s.failOn4xx, failOnConsoleError: s.failOnConsoleError, expectedErrors, selfHealingEnabled: s.selfHealingEnabled,
                onHeal: (i) => { base.healing = true; report(`${i}번 스텝의 요소를 AI가 다시 찾는 중`); }, onStep: (step) => report(`${step.index}. ${step.title}`),
              });
              const { proposed } = this.store.recordResult({
                runId, resultId, caseId: testCase.id, viewport, base: cache, result, model: cache && link.provider && result.usage.llmCalls ? link.provider.model : null,
              });
              if (proposed) proposals++;
              if (!['passed', 'cancelled'].includes(result.status)) firstFailure ??= resultId;
              this.emit('changed', {});
            }
          }
        } finally {
          await browser.close().catch(() => {});
          job.session = null;
        }
        this.store.finishRun(runId, signal.aborted ? 'cancelled' : 'done');
      }
    } catch (e) {
      error = (e as Error).message;
      this.store.finishRun(runId, 'cancelled');
    } finally {
      for (const job of jobs) job.session = null;
      this.runAbort = null;
      this.progress = null;
      this.emit('run', { finished: true, runId, firstFailure, proposals, error });
      this.emit('changed', {});
    }
  }
  async cancelRun() {
    this.runAbort?.abort();
    await this.runDone;
  }

  // ── 설정 ──
  theme(): ThemeId { return this.store.getTheme() ?? this.fallbackTheme; }
  async saveSettings(next: Settings): Promise<{ keyClearReason: KeyClearReason | null }> {
    const { settings: prev, damaged } = this.store.readSettings();
    const host = (u: string) => (u ? new URL(u).host : 'api.openai.com');
    // 설정이 손상되었거나 주소로 읽을 수 없으면 이전 서버를 알 수 없다.
    const prevHost = damaged || (prev.openaiBaseUrl && !URL.canParse(prev.openaiBaseUrl)) ? null : host(prev.openaiBaseUrl);
    // 저장된 키가 새 서버로 전송되지 않도록, API 서버가 바뀌었거나 이전 서버를 모르면 키를 지우고 다시 입력받는다.
    const keyClearReason = prevHost === host(next.openaiBaseUrl) || !this.secrets.has('openai') ? null : prevHost === null ? 'damaged' : 'host_changed';
    if (keyClearReason) await this.secrets.set('openai', '');
    this.store.saveSettings(next);
    this.emit('changed', {});
    return { keyClearReason };
  }
  async setApiKey(provider: ProviderKind, key: string) {
    await this.secrets.set(provider, key);
    this.emit('changed', {});
  }
  async testProvider() {
    if (this.testAbort) throw new Error('이미 연결을 확인하고 있습니다.');
    const abort = (this.testAbort = new AbortController());
    const timer = setTimeout(() => abort.abort(new Error('timeout')), 90_000);
    let timedOut = false;
    abort.signal.addEventListener('abort', () => { timedOut = (abort.signal.reason as Error).message === 'timeout'; }, { once: true });
    try {
      const p = await this.provider('run');
      await p.complete({ system: '연결 확인이다.', messages: [{ role: 'user', text: '"확인"이라고만 답하라.' }], maxTokens: 2000, signal: abort.signal });
      return { message: `${p.model} 연결에 성공했습니다.` };
    } catch (e) {
      throw timedOut ? new Error('90초 안에 응답이 없어 연결 테스트를 중단했습니다.') : e;
    } finally {
      clearTimeout(timer);
      this.testAbort = null;
    }
  }
  detectCli(preset: CliPreset, path: string) { return detectCli(preset, path); }

  async dispose() {
    this.scanAbort?.abort();
    this.runAbort?.abort();
    this.testAbort?.abort();
    this.sessions.dispose();
    const login = this.login?.session;
    // 창을 닫아 저장하던 중이면 끝나기를 기다린다.
    await raceTimeout(Promise.allSettled([this.runDone, login?.cancel().then(() => login.done), disposeLocalCli()]), 5000, undefined);
    this.store.close();
  }
}

/** 브라우저를 열지 않고 끝낸 케이스의 결과. 같은 실행의 다른 케이스는 계속한다. */
function notRun(summary: string, executionMode: ExecutionMode): CaseRunResult {
  return { status: 'error', summary, steps: [], diagnostics: [], durationMs: 0, usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 }, executionMode };
}
