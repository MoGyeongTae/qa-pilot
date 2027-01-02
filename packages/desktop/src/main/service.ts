import { statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CHAOS_PRODUCTION, crawlSite, createProvider, isTooShortToMask, DEFAULT_MODELS, detectCli, disposeLocalCli, generateChecklist, hostKey, inferEnvKind, launchBrowser, LocalCliProvider, openLoginSession, originKey, parseQaSpec, parseSiteUrl, raceTimeout, resolveCli, runCase, serializeQaSpec,
  type CaseCache, type CaseRunResult, type ResolvedChaos, type CliPreset, type EnvKind, type ExtraHeaders, type ExecutionMode, type LlmProvider, type LoginSession, type StorageState,
} from '@qa-pilot/core';
import {
  dropKeys, GUEST, GUEST_NAME, MAX_ENVS, NAME_MAX, PROVIDERS,
  type AppState, type BatchItem, type EnvInput, type Events, type KeyClearReason, type ProviderKind, type RunProgress, type ScanProgress, type SessionDrop, type SessionStatus, type SessionTag, type Settings, type ViewportKind,
} from '../shared/api';
import type { ThemeId } from '../shared/themes';
import { Store, type EnvRow, type RunCaseRow } from './db';
import { readRules } from './db/client';
import { canAttack, isProduction } from './db/schema';
import { maxNumber, remove as removePath } from './files';
import { isLegacyEnv, MISSING } from './keys';
import { checkLabel, labelKey } from './labels';
import { PlaywrightExporter } from './playwrightExport';
import { SecretStore } from './secrets';
import { SessionStore, type Retention, type SessionKey, type SessionRemover } from './sessions';

type Emit = <K extends keyof Events>(name: K, payload: Events[K]) => void;
const API_LABEL: Record<ProviderKind, string> = { anthropic: 'Claude', gemini: 'Gemini', openai: 'OpenAI 호환' };
/** 실행할 환경과 케이스 */
interface Plan { env: EnvRow; cases: RunCaseRow[]; viewports: ViewportKind[]; headed: boolean; forceAi: boolean; /** 엣지케이스 공격. 없으면 일반 실행 */ chaos?: ResolvedChaos }
/** 시작할 때 확인한 세션의 이름, 로그인 상태, 인증 헤더. 그 뒤에 이름을 바꾸거나 다시 로그인해도 실행이 끝날 때까지 이것만 쓴다. */
interface Fixed { tag: SessionTag; state: StorageState | null; /** 없으면 null */ headers: Record<string, string> | null }
interface Job extends Plan { sessions: Map<number, Fixed> }
const GUEST_TAG: SessionTag = { key: GUEST, name: GUEST_NAME, memo: '' };
/** 필요할 때 한 번만 만든다. 만들지 못하면 이유를 담는다. */
type Ai = () => Promise<{ provider: LlmProvider } | { problem: string }>;
const SETTINGS_DAMAGED = '저장된 설정이 손상되어 AI를 호출하지 않았습니다. 설정에서 AI 연결을 확인하고 다시 저장해 주세요.';
const RULES_DAMAGED = '저장된 예상 오류 규칙이 손상되어 실행하지 않았습니다. 필수 오류를 확인하지 못한 채 통과할 수 있기 때문입니다. 케이스 편집에서 규칙을 다시 등록해 주세요.';
const CACHE_ONLY = '캐시 (AI 호출 없음)';
const keyOf = (env: EnvRow, profileKey: string): SessionKey => ({ siteId: env.site_id, envKey: env.env_key, profileKey });
/**
 * AI에게 알릴 환경의 종류. 사용자가 지은 이름은 보내지 않는다. 운영 환경이면 기존 데이터를 수정하거나 삭제하지 말라는 지시가 들어간다.
 * 이전부터 있던 Local과 Staging은 주소와 상관없이 그대로 알린다.
 */
export function aiEnv(env: EnvRow): EnvKind {
  if (isProduction(env)) return 'prod';
  if (isLegacyEnv(env.env_key) && env.env_key !== 'prod') return env.env_key as EnvKind;
  return inferEnvKind(new URL(env.base_url)) === 'local' ? 'local' : 'staging';
}
const namesOf = (f: Fixed): string[] => Object.keys(f.headers ?? {});
/** 이 환경의 주소에만 보낼 인증 헤더. 없으면 undefined */
const headersFor = (env: EnvRow, f: Fixed): ExtraHeaders | undefined => (f.headers ? { origin: env.base_url, headers: f.headers } : undefined);
/** 'Prod 환경의 "관리자" 세션' */
const describe = (env: EnvRow, name: string) => `${env.name} 환경의 '${name}' 세션`;

type Replaced = Extract<SessionStatus, 'damaged' | 'unavailable' | 'expired'>;
interface LoginEntry { view: Omit<NonNullable<AppState['login']>, 'replaces'>; session: LoginSession | null; /** 쓸 수 없어 빈 창으로 연 기존 세션의 상태 */ replaces: Replaced | null; cancelled: boolean }
const LOGIN_NOT_SAVED = '로그인 창이 닫혀 저장하지 않았습니다. 기존 세션 파일은 그대로입니다. 바꾸려면 다시 로그인한 뒤 앱에서 [로그인 완료 · 저장]을 눌러 주세요.';

export class Service {
  readonly store: Store;
  readonly playwright: PlaywrightExporter;
  private secrets: SecretStore;
  private sessions: SessionStore;
  private scanAbort: AbortController | null = null;
  private runAbort: AbortController | null = null;
  private testAbort: AbortController | null = null;
  private runDone: Promise<void> = Promise.resolve();
  private progress: RunProgress | null = null;
  private login: LoginEntry | null = null;
  private retention: Retention = { days: null, since: 0 };

  constructor(private dataDir: string, private version: string, private emit: Emit, private fallbackTheme: ThemeId) {
    this.sessions = new SessionStore(dataDir, () => this.emit('changed', {}), () => this.retention);
    this.store = new Store(join(dataDir, 'qa-pilot.sqlite'), (key) => this.sessions.state(key), {
      hasSession: (siteId, envKey) => this.sessions.existed(siteId, envKey), maxFolder: (name) => maxNumber(join(dataDir, name)),
    });
    this.readRetention();
    this.secrets = new SecretStore(join(dataDir, 'secrets.json'));
    this.playwright = new PlaywrightExporter(this.store, this.sessions, this.secrets, (siteId) => this.checkSessions(siteId));
  }

  /** 설정이 손상됐으면 기본값인 7일이다. */
  private readRetention() {
    const { sessionDays } = this.store.getSettings();
    this.retention = { days: sessionDays === 'never' ? null : Number(sessionDays), since: this.store.sessionsSince() };
  }

  resultDir(runId: number, resultId: number) { return join(this.dataDir, 'runs', String(runId), String(resultId)); }

  getState(): AppState {
    const map = <T>(f: (k: ProviderKind) => T) => Object.fromEntries(PROVIDERS.map((k) => [k, f(k)])) as Record<ProviderKind, T>;
    return {
      version: this.version, ...this.store.dashboard(), latestResultId: this.store.latestResultId(), settings: this.store.getSettings(), theme: this.theme(),
      hasKey: map((k) => this.secrets.has(k)), weakKey: map((k) => this.secrets.weak(k)), llm: this.llmStatus(), suggestions: map((k) => DEFAULT_MODELS[k].suggestions), dataDir: this.dataDir,
      scanning: !!this.scanAbort, run: this.progress, login: this.login && { ...this.login.view, replaces: this.login.replaces },
    };
  }

  private llmStatus(): AppState['llm'] {
    const { settings: s, damaged } = this.store.readSettings();
    if (damaged) return { label: 'AI 연결', problem: '설정 확인 필요' };
    if (s.connection === 'api') {
      const ready = this.secrets.has(s.provider) || (s.provider === 'openai' && !!s.openaiBaseUrl);
      return { label: `API (${API_LABEL[s.provider]})`, problem: ready ? null : this.secrets.weak(s.provider) ? 'API Key 보호되지 않음' : 'API Key 필요' };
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
  /** envId를 주면 그 환경에서 고른 세션을 쓴다. 등록하지 않은 주소는 비로그인으로 스캔한다. */
  async scan(input: string, include: string[], exclude: string[], envId: number | null = null): Promise<{ siteId: number; draftError: string | null }> {
    if (this.scanAbort) throw new Error('이미 스캔이 진행 중입니다.');
    const url = parseSiteUrl(input);
    const abort = (this.scanAbort = new AbortController());
    try {
      const s = this.store.getSettings();
      const known = envId === null ? this.envForScan(url) : this.store.getEnv(envId);
      if (envId !== null && originKey(known!.base_url) !== originKey(url)) throw new Error('스캔할 주소가 고른 환경의 주소와 다릅니다.');
      const session = known ? (await this.fixSessions([{ env: known, uses: [{ key: known.session_key, code: null }] }]))[0]!.get(known.session_key)! : { tag: GUEST_TAG, state: null, headers: null };
      const target: ScanProgress['target'] = { envName: known?.name ?? null, session: session.tag, headerNames: namesOf(session) };
      const extraHeaders = known && headersFor(known, session);
      const result = await crawlSite({
        url: url.toString(), maxDepth: s.crawlDepth, maxPages: s.crawlPages, include, exclude, signal: abort.signal,
        ...(session.state ? { storageState: session.state } : {}), ...(extraHeaders ? { extraHeaders } : {}),
        onProgress: (p) => this.emit('scan', {
          target, stage: 'crawl', percent: Math.min(60, 8 + Math.round((p.visited / Math.max(1, Math.min(p.maxPages, p.visited + p.queued + 1))) * 52)),
          message: 'Playwright 크롤러로 페이지 구조 수집 중... (토큰 0원)', detail: `${p.path} · ${p.visited}개 수집, ${p.queued}개 대기`,
        }),
      });
      // 해시·쿼리를 뺀 진입 주소를 환경의 기준 URL로 삼는다.
      const base = new URL(result.finalUrl);
      base.search = '';
      const siteId = this.store.upsertScan(result, base.toString(), known?.id ?? null);
      // 스킴만 달라 맞는 환경이 없어도 같은 호스트의 운영 환경은 실제 서비스다. 어느 환경에 이어졌든 보호한다.
      const guarded = !known && this.store.listEnvs(siteId).some((e) => e.host === hostKey(base) && isProduction(e));
      this.emit('changed', {});
      let draftError: string | null = null;
      if (this.store.nextNumber(siteId) === 1) {
        this.emit('scan', { target, stage: 'draft', percent: 68, message: '인터랙션 요약본으로 LLM 1회 초안 생성 중...', detail: `${result.stats.pages}개 페이지 → ${result.stats.mapChars.toLocaleString()}자로 압축` });
        try {
          await this.draft(siteId, abort.signal, guarded);
        } catch (e) {
          if (abort.signal.aborted) throw e;
          draftError = (e as Error).message;
        }
      }
      this.emit('scan', { target, stage: 'done', percent: 100, message: '사이트 카테고리 자동 생성 완료! 워크스페이스로 이동합니다.', detail: '' });
      return { siteId, draftError };
    } finally {
      this.scanAbort = null;
      this.emit('changed', {});
    }
  }
  cancelScan() { this.scanAbort?.abort(); }
  /** 로그인 세션이 다른 스킴으로 새지 않도록 스킴까지 같은 환경만 찾는다. 여럿이면 마지막에 쓴 환경을 고른다. */
  private envForScan(url: URL): EnvRow | undefined {
    const siteId = this.store.findEnvByHost(hostKey(url))?.site_id;
    if (siteId === undefined) return undefined;
    const same = this.store.listEnvs(siteId).filter((e) => originKey(e.base_url) === originKey(url));
    const last = this.store.defaultEnv(siteId);
    return same.find((e) => e.id === last?.id) ?? same[0];
  }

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
  /** guarded면 기본 환경과 상관없이 AI에 운영 환경으로 알린다. */
  private async draft(siteId: number, signal: AbortSignal, guarded = false): Promise<number> {
    const map = this.store.getScanMap(siteId);
    if (!map) throw new Error('먼저 URL 스캔을 실행해 주세요.');
    const env = this.store.defaultEnv(siteId);
    const { suites } = await generateChecklist(await this.provider('draft'), map, { signal, ...(guarded ? { env: 'prod' as const } : env ? { env: aiEnv(env) } : {}) });
    return this.store.addSuites(siteId, suites);
  }

  // ── 사이트 ──
  private normalizeEnvs(envs: EnvInput[]): EnvInput[] {
    if (!envs.length) throw new Error('환경을 하나 이상 등록해 주세요.');
    if (envs.length > MAX_ENVS) throw new Error(`환경은 ${MAX_ENVS}개까지 등록할 수 있습니다.`);
    const out = envs.map((e) => { const u = parseSiteUrl(e.url); u.hash = ''; u.search = ''; return { ...e, name: checkLabel(e.name, NAME_MAX, '환경 이름'), url: u.toString() }; });
    if (new Set(out.map((e) => labelKey(e.name))).size !== out.length) throw new Error('이름이 같은 환경이 있습니다. 대소문자만 다른 이름도 같은 이름으로 봅니다.');
    const keys = out.flatMap((e) => (e.key === undefined ? [] : [e.key]));
    if (new Set(keys).size !== keys.length) throw new Error('같은 환경을 두 번 저장할 수 없습니다.');
    return out;
  }
  createSite(name: string, envs: EnvInput[]) {
    const list = this.normalizeEnvs(envs).map(({ key: _key, ...e }) => e);
    const siteId = this.store.createSite(name || new URL(list[0]!.url).host, list);
    this.emit('changed', {});
    return { siteId };
  }
  /** 세션을 지우는 일은 모두 여기를 거친다. 세션의 다른 작업이 끝나기를 기다리는 동안 실행이나 로그인이 시작됐으면 거절한다. */
  private async changeSessions<T>(siteId: number, work: (remove: SessionRemover) => T): Promise<T> {
    this.assertIdle();
    try {
      return await this.sessions.change(siteId, (remove) => { this.assertIdle(); return work(remove); });
    } finally {
      this.emit('changed', {});
    }
  }
  /** 사용자가 확인한 것(confirmed)에 없는 로그인 상태나 인증 헤더가 지워진다면 아무것도 바꾸지 않고 목록을 돌려준다. */
  updateSite(siteId: number, name: string, envs: EnvInput[], confirmed: string[] = []): Promise<{ saved: true } | { saved: false; drops: SessionDrop[] }> {
    const list = this.normalizeEnvs(envs);
    return this.changeSessions(siteId, (remove) => {
      const names = new Map(this.store.profiles(siteId).map((p) => [p.profile_key, p.name]));
      const stored = this.sessions.stored(siteId);
      const drops = this.store.staleEnvs(siteId, list).flatMap(({ env, reason }): SessionDrop[] => {
        const sessions = stored.filter((s) => s.envKey === env.env_key).map((s) => ({ key: s.profileKey, name: names.get(s.profileKey) ?? '삭제된 세션', ...this.sessions.kept(s) }));
        return sessions.length ? [{ envKey: env.env_key, envName: env.name, reason, sessions }] : [];
      });
      if (!dropKeys(drops).every((x) => confirmed.includes(x))) return { saved: false, drops };
      this.store.updateSite(siteId, name, list, remove.env);
      return { saved: true };
    });
  }
  /**
   * 세션, 실행 기록 폴더, DB 순서로 지운다. 앞의 것을 지우지 못하면 뒤의 것은 남겨, 사이트가 목록에 있는 동안 다시 삭제할 수 있게 한다.
   */
  deleteSite(siteId: number): Promise<void> {
    return this.changeSessions(siteId, (remove) => {
      remove.site();
      const left = this.store.runIds(siteId).map((runId) => removePath(join(this.dataDir, 'runs', String(runId)))).filter((e) => e !== null);
      if (left.length) throw new Error(`실행 기록 폴더 ${left.length}개를 지우지 못해 사이트를 삭제하지 않았습니다(${left[0]}). 로그인 세션과 나머지 스크린샷은 이미 지웠습니다. 파일을 사용하는 다른 프로그램을 닫고 다시 삭제해 주세요.`);
      this.store.deleteSite(siteId);
    });
  }
  /** 저장된 것을 읽어 쓰는 일이 하나도 없는지 */
  private assertQuiet() {
    this.assertIdle();
    if (this.scanAbort) throw new Error('스캔이 끝난 뒤 다시 시도해 주세요.');
  }
  private assertIdle() {
    if (this.runAbort) throw new Error('실행 중에는 변경할 수 없습니다. 실행을 중지한 뒤 다시 시도해 주세요.');
    if (this.login) throw new Error('로그인 창을 먼저 닫아 주세요.');
  }

  // ── qa-spec.md ──
  async importSpec(siteId: number, file: string) {
    if (statSync(file).size > 1_000_000) throw new Error('파일이 너무 큽니다. (최대 1MB)');
    const spec = parseQaSpec(await readFile(file, 'utf8'));
    if (spec.problems) throw new Error(`체크리스트 형식을 읽지 못해 가져오지 않았습니다. ${spec.problems.slice(0, 3).join(' ')}${spec.problems.length > 3 ? ` 외 ${spec.problems.length - 3}건` : ''}`);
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
  checkSessions(siteId?: number) {
    const profiles = new Map<number, string[]>();
    const keys = (id: number) => profiles.get(id) ?? profiles.set(id, this.store.profiles(id).map((p) => p.profile_key)).get(id)!;
    return this.sessions.check(this.store.listEnvs(siteId).flatMap((env) => keys(env.site_id).map((key) => keyOf(env, key))));
  }
  /** 필요한 세션을 모두 읽는다. 하나라도 쓸 수 없으면 어느 환경의 어떤 세션이고 어느 케이스가 쓰는지 모두 알리고 아무것도 시작하지 않는다. */
  private async fixSessions(wants: { env: EnvRow; uses: { key: string; code: string | null; label?: string | null }[] }[]): Promise<Map<string, Fixed>[]> {
    const results = await Promise.all(wants.map(async ({ env, uses }) => {
      const site = this.store.getSiteBasic(env.site_id)!.name;
      const profiles = new Map(this.store.profiles(env.site_id).map((p) => [p.profile_key, p]));
      const fixed = new Map<string, Fixed>();
      const problems: string[] = [];
      for (const key of new Set(uses.map((u) => u.key))) {
        const mine = uses.filter((u) => u.key === key);
        const codes = mine.flatMap((u) => u.code ?? []);
        const used = codes.length ? ` (${codes.slice(0, 5).join(', ')}${codes.length > 5 ? ` 외 ${codes.length - 5}개` : ''})` : '';
        const block = (why: string) => problems.push(`${site}: ${why}${used}`);
        const profile = profiles.get(key);
        if (key === GUEST) fixed.set(key, { tag: GUEST_TAG, state: null, headers: null });
        else if (key === MISSING) block(`가져온 파일에 적힌 세션(${[...new Set(mine.map((u) => `'${u.label ?? ''}'`))].join(', ')})을 찾지 못한 케이스가 있습니다. 케이스 편집에서 세션을 다시 골라 주세요.`);
        else if (!profile) block(`${env.name} 환경에서 삭제된 세션을 쓰려고 합니다. 세션을 다시 골라 주세요.`);
        else {
          try {
            const saved = await this.sessions.loadAll(keyOf(env, key));
            if (saved) fixed.set(key, { tag: { key, name: profile.name, memo: profile.memo }, state: saved.state, headers: saved.headers.length ? Object.fromEntries(saved.headers.map((h) => [h.name, h.value])) : null });
            else block(`${describe(env, profile.name)}에 로그인이 필요합니다. 로그인하거나 인증 헤더를 등록하거나 다른 세션을 골라 주세요.`);
          } catch (e) {
            block(`${describe(env, profile.name)}을 쓸 수 없습니다. ${(e as Error).message}`);
          }
        }
      }
      return { fixed, problems };
    }));
    const problems = results.flatMap((r) => r.problems);
    if (problems.length) {
      this.emit('changed', {});
      throw new Error(problems.join('\n'));
    }
    return results.map((r) => r.fixed);
  }
  saveProfile(siteId: number, key: string | null, name: string, memo: string, useIn: number | null) {
    const saved = this.store.saveProfile(siteId, key, name, memo, useIn);
    this.emit('changed', {});
    return { key: saved };
  }
  /** 모든 환경의 로그인 상태와 인증 헤더를 먼저 지운다. 하나라도 남으면 프로필도 남긴다. */
  deleteProfile(siteId: number, key: string, caseCount: number): Promise<void> {
    return this.changeSessions(siteId, (remove) => {
      const now = this.store.profileCases(siteId, key);
      if (now !== caseCount) throw new Error(`이 세션을 쓰는 케이스가 ${now}개로 바뀌어 삭제하지 않았습니다. 확인하고 다시 삭제해 주세요.`);
      const envs = new Set([...this.store.listEnvs(siteId).map((e) => e.env_key), ...this.sessions.stored(siteId).map((s) => s.envKey)]);
      for (const envKey of envs) remove.profile(envKey, key);
      this.store.deleteProfile(siteId, key);
    });
  }
  selectSession(envId: number, key: string) {
    this.store.selectSession(envId, key);
    this.emit('changed', {});
  }
  async countSessions(): Promise<{ total: number; unavailable: number; headers: number }> {
    const keys = this.sessions.stored();
    await this.sessions.check(keys);
    // 쓰다 만 임시 파일은 확인하면서 지워지므로 세지 않는다.
    const states = keys.map((k) => this.sessions.state(k));
    return {
      total: states.filter((s) => s.status !== 'none').length, headers: states.filter((s) => s.headers.status !== 'none').length,
      unavailable: states.filter((s) => s.login.status === 'unavailable' || s.headers.status === 'unavailable').length,
    };
  }
  /** 등록되지 않은 사이트의 것까지 모두 지운다. 프로필과 케이스의 지정은 그대로 둔다. */
  async clearAllSessions(): Promise<void> {
    this.assertQuiet();
    try {
      await this.sessions.removeAll(() => this.assertQuiet());
    } finally {
      this.emit('changed', {});
    }
  }
  async startLogin(envId: number, profileKey: string) {
    this.assertIdle();
    const env = this.store.getEnv(envId);
    const profile = this.store.profiles(env.site_id).find((p) => p.profile_key === profileKey);
    if (!profile) throw new Error('세션을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다.');
    const entry: LoginEntry = { view: { envId, profileKey, envName: env.name, profileName: profile.name }, session: null, replaces: null, cancelled: false };
    this.login = entry;
    this.emit('changed', {});
    try {
      // 로그인을 다 마친 뒤에 저장이 거부되지 않도록 창을 열기 전에 확인한다.
      await this.sessions.assertWritable();
      const key = keyOf(env, profileKey);
      // 읽지 못했거나 기한이 지난 세션은 빈 창에서 다시 로그인한다. 로그인하지 않고 창만 닫았을 때 기존 파일을 덮어쓰지 않도록 완료를 눌러야만 저장한다.
      const state = await this.sessions.load(key).catch(() => {
        const { status } = this.sessions.view(key);
        entry.replaces = status === 'damaged' || status === 'expired' ? status : 'unavailable';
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
  /** 프로필과 인증 헤더는 남기고 이 환경의 로그인 상태만 지운다. */
  clearSession(envId: number, profileKey: string): Promise<void> {
    const env = this.store.getEnv(envId);
    return this.changeSessions(env.site_id, (remove) => remove.login(env.env_key, profileKey));
  }

  // ── 인증 헤더 ──
  /** 한 세션의 인증 헤더를 고친다. 실행, 스캔, 로그인은 시작할 때 읽은 값을 쓰므로 끝날 때까지 바꾸지 않는다. */
  private async changeHeaders(envId: number, profileKey: string, work: Parameters<SessionStore['changeHeaders']>[2]): Promise<void> {
    this.assertQuiet();
    const find = () => {
      const env = this.store.getEnv(envId);
      if (!this.store.profiles(env.site_id).some((p) => p.profile_key === profileKey)) throw new Error('세션을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다.');
      return env;
    };
    const env = find();
    const before = () => {
      this.assertQuiet();
      // 기다리는 동안 환경의 주소가 바뀌었으면, 확인한 적 없는 주소로 토큰이 가지 않게 한다.
      if (originKey(find().base_url) !== originKey(env.base_url)) throw new Error('환경의 주소가 바뀌어 인증 헤더를 바꾸지 않았습니다. 확인하고 다시 시도해 주세요.');
    };
    try {
      await this.sessions.changeHeaders(keyOf(env, profileKey), before, work);
    } finally {
      this.emit('changed', {});
    }
  }
  /** 값은 여기로 한 번 들어올 뿐 다시 나가지 않는다. short는 너무 짧아 기록에서 가릴 수 없다는 뜻이다. */
  async saveHeader(envId: number, profileKey: string, name: string, value: string, replace: boolean): Promise<{ short: boolean }> {
    await this.changeHeaders(envId, profileKey, (file) => (replace ? file.replace(name, value) : file.add(name, value)));
    return { short: isTooShortToMask(value.trim()) };
  }
  deleteHeader(envId: number, profileKey: string, name: string): Promise<void> { return this.changeHeaders(envId, profileKey, (file) => file.delete(name)); }
  clearHeaders(envId: number, profileKey: string): Promise<void> { return this.changeHeaders(envId, profileKey, (file) => file.clear()); }

  // ── 실행 ──
  async startRun(siteId: number, envId: number, caseIds: number[], viewports: ViewportKind[], headed: boolean, forceAi: boolean) {
    const env = this.store.getEnv(envId);
    if (env.site_id !== siteId) throw new Error('환경이 이 사이트에 속하지 않습니다.');
    const cases = this.store.casesForRun(siteId, caseIds);
    if (!cases.length) throw new Error('실행할 케이스를 선택해 주세요.');
    return this.launch([{ env, cases, viewports, headed, forceAi }]);
  }
  /** 캐시가 있으면 읽기만 하고, 없는 케이스는 AI로 실행한다. */
  async startChaos(siteId: number, envId: number, caseIds: number[], viewports: ViewportKind[], headed: boolean, chaos: ResolvedChaos) {
    const env = this.store.getEnv(envId);
    if (env.site_id !== siteId) throw new Error('환경이 이 사이트에 속하지 않습니다.');
    this.assertAttackable(envId);
    const cases = this.store.casesForRun(siteId, caseIds);
    if (!cases.length) throw new Error('공격할 케이스를 선택해 주세요.');
    return this.launch([{ env, cases, viewports, headed, forceAi: false, chaos }]);
  }
  /** 저장된 환경을 그때그때 다시 읽어 확인한다. */
  private assertAttackable(envId: number): void {
    const env = this.store.getEnv(envId);
    if (!canAttack(env, this.store.listEnvs(env.site_id))) throw new Error(`${CHAOS_PRODUCTION}.`);
  }
  private batch(): Plan[] {
    const { defaultViewport } = this.store.getSettings();
    return this.store.listSiteIds().flatMap((id): Plan[] => {
      const env = this.store.defaultEnv(id);
      const cases = this.store.casesForRun(id, null);
      return env && cases.length ? [{ env, cases, viewports: [defaultViewport], headed: false, forceAi: false }] : [];
    });
  }
  getBatch(): BatchItem[] {
    return this.batch().map(({ env, cases }) => {
      const names = new Map([[GUEST, GUEST_NAME], [MISSING, '찾지 못한 세션'], ...this.store.profiles(env.site_id).map((p) => [p.profile_key, p.name] as const)]);
      const keys = new Set(cases.map((c) => c.session_key ?? env.session_key));
      return { siteId: env.site_id, siteName: this.store.getSiteBasic(env.site_id)!.name, envName: env.name, production: isProduction(env), caseCount: cases.length, sessions: [...keys].map((k) => names.get(k) ?? '삭제된 세션') };
    });
  }
  async startBatch() {
    const plans = this.batch();
    if (!plans.length) throw new Error('실행할 체크리스트가 있는 사이트가 없습니다.');
    return this.launch(plans);
  }

  private async launch(plans: Plan[]): Promise<{ runId: number }> {
    this.assertIdle();
    const abort = (this.runAbort = new AbortController());
    let made: ReturnType<Ai> | undefined;
    const ai: Ai = () => (made ??= this.provider('run').then((provider) => ({ provider }), (e: Error) => ({ problem: e.message })));
    let firstId: number;
    let jobs: Job[];
    try {
      const uses = (p: Plan) => p.cases.map((c) => ({ id: c.id, key: c.session_key ?? p.env.session_key, code: c.code, label: c.session_label }));
      const fixed = await this.fixSessions(plans.map((p) => ({ env: p.env, uses: uses(p) })));
      jobs = plans.map((p, i) => ({ ...p, sessions: new Map(uses(p).map((u) => [u.id, fixed[i]!.get(u.key)!])) }));
      // 실행할 케이스가 모두 AI를 써야 하는데 연결할 수 없으면 실행 기록을 만들기 전에 알린다.
      if (!jobs.some((j) => this.cachedCount(j))) {
        const r = await ai();
        if ('problem' in r) throw new Error(r.problem);
      }
      const model = await this.modelLabel(jobs[0]!, ai);
      // 세션과 AI 연결을 확인하는 동안 운영 환경으로 바뀌었을 수 있다.
      for (const p of plans) {
        if (!p.chaos) continue;
        this.assertAttackable(p.env.id);
        if (this.store.getEnv(p.env.id).base_url !== p.env.base_url) throw new Error('환경의 주소가 바뀌어 공격하지 않았습니다. 다시 시도해 주세요.');
      }
      firstId = this.store.createRun(jobs[0]!.env, jobs[0]!.headed, model, jobs[0]!.chaos ?? null);
    } catch (e) {
      this.runAbort = null;
      throw e;
    }
    this.runDone = this.execute(jobs, ai, firstId, abort.signal);
    return { runId: firstId };
  }
  private cache(job: Job, c: RunCaseRow, viewport: ViewportKind): CaseCache | null { return job.forceAi ? null : this.store.getCache(c, viewport); }
  /** 규칙이 손상된 케이스는 실행하지 않는다. 공격은 예상 오류 규칙을 쓰지 않으므로 상관없다. */
  private damaged(job: Job, c: RunCaseRow): boolean { return !job.chaos && readRules(c.expected_errors_json).damaged; }
  /** AI 없이 끝나는 실행의 수 */
  private cachedCount(job: Job): number { return job.cases.flatMap((c) => job.viewports.filter((v) => this.damaged(job, c) || this.cache(job, c, v))).length; }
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
        if (i > 0) runId = this.store.createRun(job.env, job.headed, await this.modelLabel(job, ai), job.chaos ?? null);
        const site = this.store.getSiteBasic(job.env.site_id)!;
        const launch = { headless: !job.headed, ...(job.headed ? { slowMo: 150 } : {}) };
        // 인증 헤더가 있는 케이스와 공격은 core가 브라우저를 따로 띄우므로, 함께 쓸 케이스가 있을 때만 띄운다.
        const browser = !job.chaos && [...job.sessions.values()].some((x) => !x.headers) ? await launchBrowser(launch) : null;
        try {
          for (const testCase of job.cases) {
            const fixed = job.sessions.get(testCase.id)!;
            const { tag: session, state } = fixed;
            const headerNames = namesOf(fixed);
            const extraHeaders = headersFor(job.env, fixed);
            const { rules: expectedErrors } = readRules(testCase.expected_errors_json);
            const rulesDamaged = this.damaged(job, testCase);
            for (const viewport of job.viewports) {
              if (signal.aborted) break;
              const cache = this.cache(job, testCase, viewport);
              const executionMode = cache ? 'cached' : 'ai';
              const resultId = this.store.startResult(runId, testCase, viewport, executionMode, session, headerNames);
              const base: RunProgress = {
                runId, siteId: site.id, siteName: site.name, index: ++index, total, caseCode: testCase.code, caseTitle: testCase.title, viewport, stepTitle: '브라우저 준비 중', headed: job.headed, executionMode, envName: job.env.name, session, headerNames, healing: false, chaos: job.chaos ?? null,
              };
              const report = (stepTitle: string) => this.emit('run', (this.progress = { ...base, stepTitle }));
              report(base.stepTitle);
              // 자가복구를 껐으면 AI 연결을 만들지도 않는다. 켰어도 여기서는 준비만 하고 부르지 않으며, 연결할 수 없으면 복구 없이 실행한다.
              const link: { provider?: LlmProvider; problem?: string } = rulesDamaged || (cache && (job.chaos || !s.selfHealingEnabled)) ? {} : await ai();
              const result = rulesDamaged ? notRun(RULES_DAMAGED, executionMode) : link.problem !== undefined && !cache ? notRun(`캐시가 없어 AI로 실행해야 하지만 연결할 수 없습니다: ${link.problem}`, 'ai') : await runCase({
                ...(link.provider ? { provider: link.provider } : {}), cache, secrets, testCase, ...(extraHeaders ? { extraHeaders } : {}), ...(browser && !extraHeaders ? { browser } : launch), viewport, signal, baseUrl: job.env.base_url, env: aiEnv(job.env), artifactsDir: this.resultDir(runId, resultId),
                ...(state ? { storageState: state } : {}), maxSteps: s.maxSteps, timeoutMs: s.timeoutSec * 1000, slowApiMs: s.slowApiMs,
                failOnHardErrors: s.failOnHardErrors, failOn4xx: s.failOn4xx, failOnConsoleError: s.failOnConsoleError, expectedErrors, selfHealingEnabled: s.selfHealingEnabled && !job.chaos,
                ...(job.chaos ? { chaos: job.chaos, production: isProduction(job.env) } : {}),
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
          await browser?.close().catch(() => {});
          job.sessions.clear();
        }
        this.store.finishRun(runId, signal.aborted ? 'cancelled' : 'done');
      }
    } catch (e) {
      error = (e as Error).message;
      this.store.finishRun(runId, 'cancelled');
    } finally {
      for (const job of jobs) job.sessions.clear();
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
    this.readRetention();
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
