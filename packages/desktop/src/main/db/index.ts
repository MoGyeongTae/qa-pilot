import type { CaseCache, ChaosConfig, CrawlResult, ExecutionMode, QaSpec, QaSuite, ViewportKind } from '@qa-pilot/core';
import type { CachePreview, CaseInput, ComparisonView, DashboardView, EnvInput, PendingHealItem, ResultDetail, RunView, SessionTag, Settings, SiteDetail } from '../../shared/api';
import type { ThemeId } from '../../shared/themes';
import { CacheStore, type HealFilter } from './cache';
import { closeOnError, DbClient } from './client';
import { Dashboard, type SessionLookup } from './dashboard';
import { RunStore, type RecordInput } from './runs';
import { migrate, type EnvRow, type Probe, type ProfileRow, type RunCaseRow } from './schema';
import { SiteStore } from './sites';

export type { EnvRow, Probe, ProfileRow, RunCaseRow };

/**
 * 저장소의 유일한 입구. 밖에서는 이 클래스만 쓴다.
 * 모듈은 cache ← dashboard ← sites, cache ← runs 방향으로만 기대고, 모두 같은 DbClient를 받는다.
 */
export class Store {
  private db: DbClient;
  private cache: CacheStore;
  private aggregates: Dashboard;
  private sites: SiteStore;
  private runs: RunStore;

  /** probe는 이전 버전의 DB를 옮길 때만 쓴다. */
  constructor(file: string, session: SessionLookup, probe?: Probe) {
    this.db = new DbClient(file);
    closeOnError(this.db, () => {
      migrate(this.db, probe);
      // 앱이 비정상 종료되며 남은 실행을 정리한다.
      this.db.raw.exec(`UPDATE run_results SET status = 'cancelled', summary = '앱이 종료되어 중단되었습니다.' WHERE status = 'running';
        UPDATE test_runs SET status = 'cancelled' WHERE status = 'running';`);
    });
    this.cache = new CacheStore(this.db);
    this.aggregates = new Dashboard(this.db, this.cache, session);
    this.sites = new SiteStore(this.db, this.cache, this.aggregates);
    this.runs = new RunStore(this.db, this.cache);
  }
  close() { this.db.close(); }

  // ── 설정 ──
  getSettings(): Settings { return this.sites.readSettings().settings; }
  /** damaged: 저장된 설정을 읽지 못해 일부나 전부가 기본값인지. 이때는 사용자가 고른 AI 연결을 알 수 없다. */
  readSettings(): { settings: Settings; damaged: boolean } { return this.sites.readSettings(); }
  saveSettings(s: Settings) { this.sites.saveSettings(s); }
  /** 고른 적이 없거나 알 수 없는 값이면 null */
  getTheme(): ThemeId | null { return this.sites.getTheme(); }
  /** 세션 프로필이 생긴 구조로 옮긴 시각(ms). 그 전에 로그인한 세션의 보관 기한은 이때부터 센다. */
  sessionsSince(): number { return this.sites.sessionsSince(); }
  saveTheme(id: ThemeId) { this.sites.saveTheme(id); }

  // ── 사이트 ──
  /** 대시보드와 같은 순서의 사이트 id. 집계는 하지 않는다. */
  listSiteIds(): number[] { return this.sites.listSiteIds(); }
  getSiteBasic(id: number): { id: number; name: string } | undefined { return this.sites.getSiteBasic(id); }
  dashboard(): DashboardView { return this.aggregates.dashboard(); }
  getSite(id: number): SiteDetail { return this.sites.getSite(id); }
  getEnv(envId: number): EnvRow { return this.sites.getEnv(envId); }
  listEnvs(siteId?: number): EnvRow[] { return this.sites.listEnvs(siteId); }
  findEnvByHost(host: string): EnvRow | undefined { return this.sites.findEnvByHost(host); }
  defaultEnv(siteId: number): EnvRow | undefined { return this.sites.defaultEnv(siteId); }
  setLastEnv(siteId: number, envId: number) { this.sites.setLastEnv(siteId, envId); }
  createSite(name: string, envs: EnvInput[], favicon: string | null = null): number { return this.sites.createSite(name, envs, favicon); }
  /** envs로 바꾸면 로그인 세션을 더 쓸 수 없는 환경. 삭제됐거나 주소의 호스트, 포트, 스킴이 달라진 것이다. */
  staleEnvs(siteId: number, envs: EnvInput[]): { env: EnvRow; reason: 'removed' | 'moved' }[] { return this.sites.staleEnvs(siteId, envs); }
  /** 그런 환경마다 dropSession을 부른다. 던지면 아무것도 바꾸지 않는다. */
  updateSite(siteId: number, name: string, envs: EnvInput[], dropSession: (envKey: string) => void) { this.sites.updateSite(siteId, name, envs, dropSession); }
  /** 이 사이트의 실행 전부. 사이트를 지우기 전에 그 산출물 폴더를 지울 때 쓴다. */
  runIds(siteId: number): number[] { return this.sites.runIds(siteId); }
  deleteSite(siteId: number) { this.sites.deleteSite(siteId); }

  // ── 세션 프로필 ──
  profiles(siteId: number): ProfileRow[] { return this.sites.profiles(siteId); }
  saveProfile(siteId: number, key: string | null, name: string, memo: string, useIn: number | null = null): string { return this.sites.saveProfile(siteId, key, name, memo, useIn); }
  profileCases(siteId: number, key: string): number { return this.sites.profileCases(siteId, key); }
  deleteProfile(siteId: number, key: string) { this.sites.deleteProfile(siteId, key); }
  selectSession(envId: number, key: string) { this.sites.selectSession(envId, key); }

  getScanMap(siteId: number): CrawlResult['map'] | null { return this.sites.getScanMap(siteId); }
  /** 스캔 결과를 저장한다. 등록되지 않은 도메인이면 사이트를 새로 만든다. */
  upsertScan(result: CrawlResult, baseUrl: string, envId: number | null = null): number { return this.sites.upsertScan(result, baseUrl, envId); }

  // ── 체크리스트 ──
  nextNumber(siteId: number): number { return this.sites.nextNumber(siteId); }
  addCase(siteId: number, suiteId: number | null, title: string) { this.sites.addCase(siteId, suiteId, title); }
  addSuites(siteId: number, suites: QaSuite[]): number { return this.sites.addSuites(siteId, suites); }
  updateCase(id: number, c: CaseInput) { this.sites.updateCase(id, c); }
  /** 리포트의 오류 하나를 그 케이스의 예상 오류로 등록한다. */
  addExpectedError(resultId: number, index: number): { code: string; rule: string } { return this.sites.addExpectedError(resultId, index); }
  setCasesEnabled(ids: number[], enabled: boolean) { this.sites.setCasesEnabled(ids, enabled); }
  deleteCase(id: number) { this.sites.deleteCase(id); }
  exportSpec(siteId: number): QaSpec { return this.sites.exportSpec(siteId); }
  /** 같은 코드의 케이스는 내용을 갱신하고, 없는 코드는 추가한다. 파일에 없는 기존 케이스는 지우지 않는다. */
  importSpec(siteId: number, spec: QaSpec): { added: number; updated: number; missing: string[] } { return this.sites.importSpec(siteId, spec); }

  // ── 스텝 캐시와 복구 제안 ──
  /** 손상되었거나, 모르는 버전이거나, 케이스 내용이 달라졌으면 null. */
  getCache(c: RunCaseRow, viewport: ViewportKind): CaseCache | null { return this.cache.getCache(c, viewport); }
  previewCache(caseId: number): CachePreview[] { return this.cache.previewCache(caseId); }
  /** 실행을 시작한 뒤 케이스가 수정되거나 삭제되었으면 저장하지 않고 false를 돌려준다. */
  saveCache(caseId: number, viewport: ViewportKind, cache: CaseCache): boolean { return this.cache.saveCache(caseId, viewport, cache); }
  /** 쓸 수 있는지와 상관없이 저장된 것이 있는지 */
  hasCacheRow(caseId: number, viewport: ViewportKind): boolean { return this.cache.hasCacheRow(caseId, viewport); }
  clearCache(caseId: number) { this.cache.clearCache(caseId); }
  /** base는 실행을 시작할 때의 확정 캐시다. 그동안 케이스나 캐시가 바뀌었으면 저장하지 않고 false를 돌려준다. */
  saveHeal(caseId: number, viewport: ViewportKind, resultId: number, base: CaseCache, proposed: CaseCache): boolean { return this.cache.saveHeal(caseId, viewport, resultId, base, proposed); }
  /** resultId를 주면 화면에서 본 바로 그 제안일 때만 처리한다. */
  acceptHeal(caseId: number, viewport: ViewportKind, resultId?: number) { this.cache.acceptHeal(caseId, viewport, resultId); }
  rejectHeal(caseId: number, viewport: ViewportKind, resultId?: number) { this.cache.rejectHeal(caseId, viewport, resultId); }
  pendingHeals(filter?: HealFilter): PendingHealItem[] { return this.cache.pendingHeals(filter); }

  // ── 실행 ──
  casesForRun(siteId: number, ids: number[] | null): RunCaseRow[] { return this.runs.casesForRun(siteId, ids); }
  /** chaos가 있으면 엣지케이스 공격이다. 마지막으로 쓴 환경은 일괄 실행의 환경이 되므로 공격할 때는 바꾸지 않는다. */
  createRun(env: EnvRow, headed: boolean, model: string, chaos: ChaosConfig | null = null): number {
    if (!chaos) this.sites.setLastEnv(env.site_id, env.id);
    return this.runs.createRun(env, headed, model, chaos);
  }
  finishRun(runId: number, status: 'done' | 'cancelled') { this.runs.finishRun(runId, status); }
  startResult(runId: number, c: RunCaseRow, viewport: ViewportKind, mode: ExecutionMode, session: SessionTag, headerNames: string[] = []): number { return this.runs.startResult(runId, c, viewport, mode, session, headerNames); }
  /** 한 케이스의 결과와 거기서 나온 캐시·복구 제안·모델을 함께 저장한다. 도중에 실패하면 아무것도 남지 않는다. */
  recordResult(input: RecordInput): { proposed: boolean } { return this.runs.recordResult(input); }
  listRuns(limit?: number): RunView[] { return this.runs.listRuns(limit); }
  getRun(id: number): RunView { return this.runs.getRun(id); }
  getResult(id: number): ResultDetail { return this.runs.getResult(id); }
  /** baselineRunId가 null이면 케이스·세션·뷰포트별 직전 완료 결과, 아니면 그 실행의 결과와 비교한다. */
  getComparison(resultId: number, baselineRunId: number | null): ComparisonView { return this.runs.getComparison(resultId, baselineRunId); }
  latestResultId(): number | null { return this.runs.latestResultId(); }
}
