import { mostNotable, statusChange, type ExecutionMode, type StatusChange, type ViewportKind } from '@qa-pilot/core';
import { isFreeCacheResult, VIEWPORT_KINDS, type DashboardView, type FailureView, type LatestResult, type Overview, type PendingHealItem, type ResultStatus, type RunPoint, type SessionState, type SiteSummary } from '../../shared/api';
import type { ProfileState, SessionKey } from '../sessions';
import type { CacheStore } from './cache';
import { readNames, type DbClient } from './client';
import { AUTO_BASELINE, canAttack, COMPLETED, ENV_ORDER, REGULAR, isProduction, tagOf, type EnvRow, type ProfileRow } from './schema';

/** 케이스의 최근 실행에서 나온 뷰포트별 결과 */
interface LatestRow {
  id: number; run_id: number; case_id: number; site_id: number; site_name: string; case_code: string; case_title: string; viewport: ViewportKind; status: ResultStatus; summary: string;
  started_at: number; execution_mode: ExecutionMode; llm_calls: number; env_name: string; session_key: string; session_name: string | null; session_memo: string | null; header_names_json: string | null; prev_status: ResultStatus | null; prev_at: number | null; change: StatusChange | null;
}
interface DoneRun { id: number; site_id: number; env_name: string; started_at: number; total: number; passed: number; failed_id: number | null; healed_id: number | null; first_id: number }
/** 대시보드의 추이에 보여 줄 완료 실행 수 */
const TREND = 5;

/** 저장한 세션이 없으면 null */
export type SessionLookup = (key: SessionKey) => ProfileState | null;
/** 화면에 넘길 것만 하나씩 고른다. 헤더는 이름만 넘긴다. */
const stateOf = (profileKey: string, s: ProfileState | null): SessionState => ({
  profileKey, status: s?.status ?? 'none', at: s?.at ?? null, expiresAt: s?.expiresAt ?? null, note: s?.note ?? null,
  login: { status: s?.login.status ?? 'none', expiresAt: s?.login.expiresAt ?? null, note: s?.login.note ?? null },
  headerNames: s?.headers.items.map((h) => h.name) ?? [], headersStatus: s?.headers.status ?? 'none', headersAt: s?.headers.items.length ? Math.min(...s.headers.items.map((h) => h.at)) : null,
  headersExpiresAt: s?.headers.expiresAt ?? null, headersNote: s?.headers.note ?? null,
});

/** 사이트 카드와 대시보드의 집계 */
export class Dashboard {
  constructor(private db: DbClient, private cache: CacheStore, private session: SessionLookup) {}

  /** 대시보드에 필요한 집계. 사이트가 많아도 쿼리 수는 같고, 결과의 스텝·진단 JSON은 읽지 않는다. */
  dashboard(): DashboardView {
    const latest = this.latestRows(null);
    const runs = this.doneRuns(null);
    const pendingHeals = this.cache.pendingHeals();
    return { sites: this.summaries(null, latest, runs, pendingHeals), failures: failuresOf(latest), pendingHeals, overview: overviewOf(latest) };
  }
  /** 사이트 하나의 카드와 케이스별 최근 결과. 없는 사이트면 undefined. */
  site(id: number): { summary: SiteSummary; latest: Map<number, LatestResult> } | undefined {
    const rows = this.latestRows(id);
    const [summary] = this.summaries(id, rows, this.doneRuns(id), this.cache.pendingHeals({ siteId: id }));
    return summary && { summary, latest: latestOf(rows) };
  }

  private summaries(siteId: number | null, latest: Map<number, LatestRow[]>, runs: DoneRun[], heals: PendingHealItem[]): SiteSummary[] {
    const bySite = <T extends { site_id: number }>(rows: T[]) => { const m = new Map<number, T[]>(); for (const r of rows) (m.get(r.site_id) ?? m.set(r.site_id, []).get(r.site_id)!).push(r); return m; };
    const where = (column: 'id' | 'site_id' | 't.site_id') => (siteId === null ? '' : `WHERE ${column} = ?`);
    const args = siteId === null ? [] : [siteId];
    const envs = bySite(this.db.all<EnvRow>(`SELECT * FROM site_environments ${where('site_id')} ORDER BY ${ENV_ORDER}`, ...args));
    const profiles = bySite(this.db.all<ProfileRow & { n: number }>(`
      SELECT p.*, (SELECT COUNT(*) FROM test_cases c JOIN test_suites t ON t.id = c.suite_id WHERE t.site_id = p.site_id AND c.session_key = p.profile_key) n
      FROM session_profiles p ${siteId === null ? '' : 'WHERE p.site_id = ?'} ORDER BY p.sort, p.profile_key`, ...args));
    const cases = bySite(this.db.all<{ site_id: number; n: number }>(`SELECT t.site_id, COUNT(*) n FROM test_cases c JOIN test_suites t ON t.id = c.suite_id ${where('t.site_id')} GROUP BY t.site_id`, ...args));
    const last = bySite(this.db.all<{ site_id: number; at: number }>(`SELECT t.site_id, MAX(t.started_at) at FROM test_runs t WHERE ${REGULAR} ${siteId === null ? '' : 'AND t.site_id = ?'} GROUP BY t.site_id`, ...args));
    const results = bySite([...latest.values()].map((rows) => ({ site_id: rows[0]!.site_id, rows })));
    const done = bySite(runs);
    const reviewing = new Set(heals.map((h) => h.runId));
    return this.db.all<{ id: number; name: string; favicon: string | null; last_env_id: number | null }>(`SELECT id, name, favicon, last_env_id FROM sites ${where('id')} ORDER BY created_at, id`, ...args).map(({ last_env_id, ...s }) => {
      const mine = results.get(s.id) ?? [];
      const changes: SiteSummary['changes'] = {};
      for (const { rows } of mine) { const { change } = mostNotable(rows)!; if (change) changes[change] = (changes[change] ?? 0) + 1; }
      const mineEnvs = envs.get(s.id) ?? [];
      const mineProfiles = profiles.get(s.id) ?? [];
      const points = (done.get(s.id) ?? []).map((r): RunPoint => ({
        runId: r.id, resultId: r.failed_id ?? r.healed_id ?? r.first_id, envName: r.env_name, startedAt: r.started_at, passed: r.passed, total: r.total,
        state: r.passed < r.total ? 'failed' : r.healed_id !== null || reviewing.has(r.id) ? 'healed' : 'passed',
      }));
      return {
        ...s, changes,
        envs: mineEnvs.map((e) => ({
          id: e.id, key: e.env_key, name: e.name, url: e.base_url, production: isProduction(e), chaosAllowed: canAttack(e, mineEnvs), sessionKey: e.session_key,
          sessions: mineProfiles.map((p) => stateOf(p.profile_key, this.session({ siteId: s.id, envKey: e.env_key, profileKey: p.profile_key }))),
        })),
        profiles: mineProfiles.map((p) => ({ key: p.profile_key, name: p.name, memo: p.memo, caseCount: p.n })), lastEnvId: (mineEnvs.find((e) => e.id === last_env_id) ?? mineEnvs[0])?.id ?? null,
        caseCount: cases.get(s.id)?.[0]!.n ?? 0, executed: mine.length, passed: mine.filter(({ rows }) => isPassed(rows)).length, free: mine.filter(({ rows }) => isFree(rows)).length, lastRunAt: last.get(s.id)?.[0]!.at ?? null,
        reviews: heals.filter((h) => h.siteId === s.id).length,
        runs: points, reportId: points.at(-1)?.resultId ?? lastResult(mine.flatMap(({ rows }) => rows)),
      };
    });
  }
  /** 사이트마다 최근 완료 실행 TREND회를 오래된 것부터. 취소되었거나 실행 중인 실행은 빠진다. */
  private doneRuns(siteId: number | null): DoneRun[] {
    return this.db.all<DoneRun>(`
      WITH done AS (
        SELECT t.id, t.site_id, t.env_name, t.started_at, ROW_NUMBER() OVER (PARTITION BY t.site_id ORDER BY t.id DESC) n
        FROM test_runs t WHERE t.status = 'done' AND ${REGULAR} ${siteId === null ? '' : 'AND t.site_id = ?'} AND EXISTS (SELECT 1 FROM run_results b WHERE b.run_id = t.id AND ${COMPLETED})
      )
      SELECT d.id, d.site_id, d.env_name, d.started_at, COUNT(*) total, SUM(b.status = 'passed') passed,
        MIN(CASE WHEN b.status <> 'passed' THEN b.id END) failed_id, MIN(CASE WHEN b.execution_mode = 'self-healed' THEN b.id END) healed_id, MIN(b.id) first_id
      FROM done d JOIN run_results b ON b.run_id = d.id AND ${COMPLETED}
      WHERE d.n <= ${TREND} GROUP BY d.id ORDER BY d.id`, ...(siteId === null ? [] : [siteId]));
  }

  /**
   * 케이스별로 최근 실행의 결과와 상태 변화. 첫 행이 그 케이스의 상태다(뷰포트가 여럿이면 통과하지 못한 쪽).
   * 워크스페이스와 대시보드가 함께 쓴다. 케이스가 많아도 쿼리는 한 번이고, 기록 전체에서는 JSON 뒤에 저장된 열을 읽지 않는다.
   */
  private latestRows(siteId: number | null): Map<number, LatestRow[]> {
    const rows = this.db.all<Omit<LatestRow, 'change'>>(`
      SELECT x.*, s.name site_name, p.status prev_status, p.started_at prev_at FROM (
        SELECT r.id, r.run_id, r.case_id, r.case_code, r.case_title, r.viewport, r.status, r.summary, r.started_at, r.execution_mode, r.llm_calls, r.session_key, r.session_name, r.session_memo, r.header_names_json, cur.site_id, cur.env_name, ${AUTO_BASELINE} prev_id
        FROM (
          SELECT b.id, b.run_id, MAX(b.run_id) OVER (PARTITION BY b.case_id) last_run FROM run_results b JOIN test_runs t ON t.id = b.run_id
          WHERE ${siteId === null ? '' : 't.site_id = ? AND'} b.case_id IS NOT NULL AND ${COMPLETED} AND ${REGULAR}
        ) l JOIN run_results r ON r.id = l.id JOIN test_runs cur ON cur.id = r.run_id WHERE l.run_id = l.last_run
      ) x JOIN sites s ON s.id = x.site_id LEFT JOIN run_results p ON p.id = x.prev_id ORDER BY (x.status = 'passed'), x.id DESC`, ...(siteId === null ? [] : [siteId]));
    const byCase = new Map<number, LatestRow[]>();
    for (const r of rows) {
      const row = { ...r, change: statusChange(r.status, r.prev_status) };
      const list = byCase.get(r.case_id);
      if (list) list.push(row); else byCase.set(r.case_id, [row]);
    }
    return byCase;
  }
}

/** 워크스페이스의 케이스별 최근 결과. 변화는 뷰포트 중 가장 중요한 것 하나다. */
function latestOf(latest: Map<number, LatestRow[]>): Map<number, LatestResult> {
  return new Map([...latest].map(([caseId, rows]) => {
    const { id, status, started_at } = rows[0]!;
    const top = mostNotable(rows)!;
    return [caseId, {
      id, status, startedAt: started_at,
      change: top.change && { kind: top.change, resultId: top.id, viewport: top.viewport, envName: top.env_name, session: tagOf(top), baselineAt: top.prev_at },
    }];
  }));
}
/** 최근 결과가 통과가 아닌 케이스 전부. 신규 실패가 먼저고 그 안에서는 최근 것부터다. */
function failuresOf(latest: Map<number, LatestRow[]>): FailureView[] {
  return [...latest.values()].flatMap((rows): FailureView[] => {
    const failed = rows.filter((r) => r.status !== 'passed');
    const r = mostNotable(failed);
    return r ? [{
      resultId: r.id, siteId: r.site_id, siteName: r.site_name, caseCode: r.case_code, caseTitle: r.case_title, status: r.status, summary: r.summary, startedAt: r.started_at,
      envName: r.env_name, session: tagOf(r), headerNames: readNames(r.header_names_json), viewports: VIEWPORT_KINDS.filter((v) => failed.some((x) => x.viewport === v)), change: r.change, executionMode: r.execution_mode, llmCalls: r.llm_calls,
    }] : [];
  }).sort((a, b) => Number(b.change === 'new_failure') - Number(a.change === 'new_failure') || b.resultId - a.resultId);
}
/** 최근 결과가 모두 통과한 케이스인지. 통과하지 못한 행이 앞에 온다. */
const isPassed = (rows: LatestRow[]) => rows[0]!.status === 'passed';
/** 최근 결과가 모두 AI를 부르지 않은 캐시 실행인 케이스인지 */
const isFree = (rows: LatestRow[]) => rows.every((r) => isFreeCacheResult({ executionMode: r.execution_mode, llmCalls: r.llm_calls }));
/** 사이트 카드와 같은 케이스별 최근 결과를 모두 합한다. 증감은 최근 결과마다 직전 결과가 있는 케이스만 양쪽에서 똑같이 센다. */
function overviewOf(latest: Map<number, LatestRow[]>): Overview {
  const cases = [...latest.values()];
  const compared = cases.filter((rows) => rows.every((r) => r.prev_status !== null));
  return {
    passed: cases.filter(isPassed).length, total: cases.length, free: cases.filter(isFree).length,
    trend: compared.length ? { total: compared.length, now: compared.filter(isPassed).length, before: compared.filter((rows) => rows.every((r) => r.prev_status === 'passed')).length } : null,
  };
}
/** 가장 최근 실행에서 먼저 볼 결과. 통과하지 못한 것이 있으면 그중 첫 번째다. */
function lastResult(rows: LatestRow[]): number | null {
  const run = Math.max(...rows.map((r) => r.run_id));
  const mine = rows.filter((r) => r.run_id === run).sort((a, b) => Number(a.status === 'passed') - Number(b.status === 'passed') || a.id - b.id);
  return mine[0]?.id ?? null;
}
