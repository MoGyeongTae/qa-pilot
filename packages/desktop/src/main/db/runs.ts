import { compareResults, initialStep, matchesRule, matchStep, specHash, statusChange, type CaseCache, type CaseRunResult, type ChaosConfig, type Comparable, type ExecutionMode, type StatusChange, type ViewportKind } from '@qa-pilot/core';
import type { BaselineRun, ComparisonView, ResultDetail, ResultRow, ResultStatus, RunView, SessionTag } from '../../shared/api';
import { healViews, type CacheStore } from './cache';
import { readChaosConfig, readChaosReport, readDiagnostics, readNames, readRules, readSteps, readVerdict, type DbClient } from './client';
import { AUTO_BASELINE, CHOSEN_BASELINE, COMPLETED, REGULAR, type CaseRow, type EnvRow, type ResultRecord, tagOf, type RunCaseRow, type RunRow } from './schema';

/** recordResult에 넘기는 값 */
export interface RecordInput { runId: number; resultId: number; caseId: number; viewport: ViewportKind; base: CaseCache | null; model: string | null; result: CaseRunResult }

/** 실행 기록과 회귀 비교 */
export class RunStore {
  constructor(private db: DbClient, private cache: CacheStore) {}

  // ── 실행 ──
  casesForRun(siteId: number, ids: number[] | null): RunCaseRow[] {
    const rows = this.db.all<CaseRow>(`SELECT c.* FROM test_cases c JOIN test_suites t ON t.id = c.suite_id WHERE t.site_id = ? ORDER BY t.sort, t.id, c.sort, c.id`, siteId);
    return ids ? rows.filter((r) => ids.includes(r.id)) : rows.filter((r) => r.enabled);
  }
  /** chaos가 있으면 엣지케이스 공격이다. */
  createRun(env: EnvRow, headed: boolean, model: string, chaos: ChaosConfig | null = null): number {
    return this.db.exec(`INSERT INTO test_runs (id, site_id, env_key, env_name, base_url, headed, model, chaos_config_json, status, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
      this.db.newId('runs'), env.site_id, env.env_key, env.name, env.base_url, headed ? 1 : 0, model, chaos && JSON.stringify(chaos), Date.now());
  }
  finishRun(runId: number, status: 'done' | 'cancelled') { this.db.exec('UPDATE test_runs SET status = ?, finished_at = ? WHERE id = ?', status, Date.now(), runId); }
  startResult(runId: number, c: RunCaseRow, viewport: ViewportKind, mode: ExecutionMode, session: SessionTag, headerNames: string[]): number {
    return this.db.exec(`INSERT INTO run_results (run_id, case_id, case_code, case_title, viewport, execution_mode, spec_hash, expected_errors_json, session_key, session_name, session_memo, header_names_json, status, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
      runId, c.id, c.code, c.title, viewport, mode, specHash(c), c.expected_errors_json, session.key, session.name, session.memo, JSON.stringify(headerNames), Date.now());
  }
  /**
   * 한 케이스의 결과와 거기서 나온 캐시·복구 제안·모델을 함께 저장한다. 도중에 실패하면 아무것도 남지 않는다.
   * base는 실행에 쓴 확정 캐시, model은 AI를 부른 캐시 실행의 모델이다. 복구 제안을 저장했으면 proposed가 true다.
   */
  recordResult({ runId, resultId, caseId, viewport, base, model, result: r }: RecordInput): { proposed: boolean } {
    return this.db.transaction(() => {
      // core가 넘기지 않더라도, 공격 실행은 확정 캐시와 복구 제안을 바꾸지 않는다.
      if (this.isChaos(runId)) {
        this.finishResult(resultId, r, null);
        return { proposed: false };
      }
      const saved = !!r.cache && this.cache.saveCache(caseId, viewport, r.cache);
      const proposed = !!base && !!r.proposedCache && this.cache.saveHeal(caseId, viewport, resultId, base, r.proposedCache);
      this.finishResult(resultId, r, r.cache && !saved ? '실행하는 동안 케이스가 수정되어 저장하지 않았습니다.'
        : r.proposedCache && !proposed ? '실행하는 동안 케이스나 캐시가 바뀌어 복구 제안을 저장하지 않았습니다.' : (r.cacheSkipReason ?? null));
      if (model) this.setRunModel(runId, model);
      return { proposed };
    })();
  }
  private isChaos(runId: number): boolean { return !!this.db.one('SELECT 1 FROM test_runs WHERE id = ? AND chaos_config_json IS NOT NULL', runId); }
  private finishResult(id: number, r: CaseRunResult, cacheNote: string | null) {
    this.db.exec(`UPDATE run_results SET status = ?, summary = ?, ai_verdict = ?, steps_json = ?, diagnostics_json = ?, duration_ms = ?, input_tokens = ?, output_tokens = ?, llm_calls = ?, execution_mode = ?, cache_note = ?, heals_json = ?, api_count = ?, error_verdict_json = ?, chaos_report_json = ? WHERE id = ?`,
      r.status, r.summary, r.aiVerdict ?? null, JSON.stringify(r.steps), JSON.stringify(r.diagnostics), r.durationMs, r.usage.inputTokens, r.usage.outputTokens, r.usage.llmCalls, r.executionMode, cacheNote, r.heals ? JSON.stringify(r.heals) : null, r.apiCount ?? null, r.errorVerdict ? JSON.stringify(r.errorVerdict) : null, r.chaos ? JSON.stringify(r.chaos) : null, id);
  }
  private setRunModel(runId: number, model: string) { this.db.exec('UPDATE test_runs SET model = ? WHERE id = ?', model, runId); }

  /** 최근 실행부터. 실행이 많아도 쿼리 수는 같다. */
  listRuns(limit = 30): RunView[] {
    const runs = this.db.all<NamedRun>('SELECT r.*, s.name site_name FROM test_runs r JOIN sites s ON s.id = r.site_id ORDER BY r.id DESC LIMIT ?', limit);
    const results = new Map<number, ResultColumns[]>(runs.map((r) => [r.id, []]));
    for (const x of this.db.all<ResultColumns>(`SELECT ${RESULT_COLUMNS} FROM run_results WHERE run_id IN (SELECT id FROM test_runs ORDER BY id DESC LIMIT ?) ORDER BY id`, limit)) results.get(x.run_id)?.push(x);
    const reviewing = new Set(this.cache.pendingHeals().map((h) => h.resultId));
    return runs.map((r) => toRun(r, results.get(r.id)!, reviewing));
  }
  getRun(id: number): RunView {
    const r = this.db.one<NamedRun>('SELECT r.*, s.name site_name FROM test_runs r JOIN sites s ON s.id = r.site_id WHERE r.id = ?', id);
    if (!r) throw new Error('실행 기록을 찾을 수 없습니다.');
    return toRun(r, this.db.all<ResultColumns>(`SELECT ${RESULT_COLUMNS} FROM run_results WHERE run_id = ? ORDER BY id`, id), new Set(this.cache.pendingHeals({ runId: id }).map((h) => h.resultId)));
  }
  getResult(id: number): ResultDetail {
    const r = this.db.one<ResultRecord>('SELECT * FROM run_results WHERE id = ?', id);
    if (!r) throw new Error('결과를 찾을 수 없습니다.');
    const c = r.case_id === null ? undefined : this.db.one<RunCaseRow>('SELECT * FROM test_cases WHERE id = ?', r.case_id);
    const run = this.db.one<Pick<RunRow, 'chaos_config_json'>>('SELECT chaos_config_json FROM test_runs WHERE id = ?', r.run_id)!;
    const chaos = run.chaos_config_json === null ? null : { config: readChaosConfig(run.chaos_config_json), report: readChaosReport(r.chaos_report_json) };
    const steps = readSteps(r.steps_json);
    const { items: heals, damaged: healsDamaged } = healViews(r.heals_json, steps.items);
    const healPending = !!c && this.cache.proposedBy(c, r.viewport) === id && heals.some((h) => h.afterText);
    const diagnostics = readDiagnostics(r.diagnostics_json);
    const rules = c && !chaos ? readRules(c.expected_errors_json).rules : [];
    return {
      ...toRow(r, healPending), caseId: r.case_id, heals, runId: r.run_id, summary: r.summary, aiVerdict: r.ai_verdict, steps: steps.items, diagnostics: diagnostics.items, damaged: steps.damaged || diagnostics.damaged || healsDamaged,
      initialStep: initialStep(r.status, steps.items, healPending ? heals.find((h) => h.afterText)?.stepIndex : undefined), apiCount: r.api_count,
      inputTokens: r.input_tokens, outputTokens: r.output_tokens, startedAt: r.started_at, cacheNote: r.cache_note, errorVerdict: readVerdict(r.error_verdict_json), chaos,
      registered: diagnostics.items.flatMap((d, i) => (rules.some((rule) => matchesRule(rule, d)) ? [i] : [])),
    };
  }

  // ── 회귀 비교 ──
  /** 같은 사이트·환경에서 이 실행보다 먼저 끝까지 실행한 것. 환경 키는 이름을 바꿔도 그대로이고 다시 쓰지 않으며, 환경을 지워도 남는다. */
  private baselineRuns(run: RunRow, r: ResultRecord): BaselineRun[] {
    return this.db.all<{ runId: number; startedAt: number; passed: number; total: number; hasCase: number }>(`
      SELECT t.id runId, t.started_at startedAt, SUM(b.status = 'passed') passed, COUNT(*) total,
        MAX(b.case_id IS ? AND b.case_id IS NOT NULL AND b.viewport = ? AND b.session_key = ? AND ${COMPLETED}) hasCase
      FROM test_runs t JOIN run_results b ON b.run_id = t.id
      WHERE t.site_id = ? AND t.env_key = ? AND t.id < ? AND t.status = 'done' AND ${REGULAR} GROUP BY t.id ORDER BY t.id DESC`, r.case_id, r.viewport, r.session_key, run.site_id, run.env_key, run.id)
      .map((x) => ({ ...x, hasCase: !!x.hasCase }));
  }
  /** baselineRunId가 null이면 케이스·세션·뷰포트별 직전 완료 결과, 아니면 그 실행의 결과와 비교한다. */
  getComparison(resultId: number, baselineRunId: number | null): ComparisonView {
    const current = this.db.one<ResultRecord>('SELECT * FROM run_results WHERE id = ?', resultId);
    if (!current) throw new Error('결과를 찾을 수 없습니다.');
    const run = this.db.one<RunRow>('SELECT * FROM test_runs WHERE id = ?', current.run_id)!;
    if (run.chaos_config_json !== null) {
      if (baselineRunId !== null) throw new Error('엣지케이스 공격 결과는 다른 실행과 비교하지 않습니다.');
      return { selectedRunId: null, runs: [], changes: {}, baseline: null };
    }
    const runs = this.baselineRuns(run, current);
    if (baselineRunId !== null && !runs.some((x) => x.runId === baselineRunId)) throw new Error('비교 기준으로 쓸 수 없는 실행입니다. 같은 사이트·환경에서 이 실행보다 먼저 완료한 실행만 고를 수 있습니다.');
    const pairs = this.db.all<{ id: number; case_id: number | null; status: ResultStatus; base_id: number | null; base_status: ResultStatus | null }>(`
      SELECT p.id, p.case_id, p.status, p.base_id, x.status base_status FROM (
        SELECT r.id, r.case_id, r.status, ${baselineRunId === null ? AUTO_BASELINE : CHOSEN_BASELINE} base_id
        FROM run_results r JOIN test_runs cur ON cur.id = r.run_id WHERE r.run_id = :run) p LEFT JOIN run_results x ON x.id = p.base_id`,
      { run: run.id, ...(baselineRunId === null ? {} : { chosen: baselineRunId }) });
    const changes: Record<number, StatusChange> = {};
    for (const p of pairs) {
      // 삭제된 케이스는 어느 과거 결과가 같은 케이스인지 알 수 없으므로 신규라고 하지 않는다.
      const change = statusChange(p.status, p.base_status ?? (baselineRunId === null && p.case_id !== null ? null : 'none'));
      if (change) changes[p.id] = change;
    }
    const baseId = pairs.find((p) => p.id === resultId)?.base_id;
    const base = baseId && current.status !== 'running' ? this.db.one<ResultRecord & { base_url: string; run_status: RunRow['status'] }>('SELECT r.*, t.base_url, t.status run_status FROM run_results r JOIN test_runs t ON t.id = r.run_id WHERE r.id = ?', baseId) : undefined;
    if (!base) return { selectedRunId: baselineRunId, runs, changes, baseline: null };
    const now = toComparable({ ...current, base_url: run.base_url });
    const before = toComparable(base);
    return {
      selectedRunId: baselineRunId, runs, changes,
      baseline: {
        ...compareResults(now, before), resultId: base.id, runId: base.run_id, status: base.status, startedAt: base.started_at, stepCount: before.steps.length, executionMode: base.execution_mode, llmCalls: base.llm_calls, runCancelled: base.run_status === 'cancelled',
        steps: now.steps.map((s) => {
          const m = matchStep(s, before.steps);
          return m && { match: m.match, index: m.step.index, title: m.step.title, url: m.step.url, screenshot: m.step.screenshot ?? null };
        }),
      },
    };
  }
  /** 리포트 메뉴로 처음 열 결과. 집계가 아니라 방금 한 실행을 보는 곳이므로 공격 실행도 연다. */
  latestResultId(): number | null {
    return this.db.one<{ id: number }>(`SELECT id FROM run_results WHERE run_id = (SELECT MAX(run_id) FROM run_results) ORDER BY (status = 'passed'), id LIMIT 1`)?.id ?? null;
  }
}

type NamedRun = RunRow & { site_name: string };
/** 목록에 보이는 열. 스텝과 진단은 읽지 않는다. */
const RESULT_COLUMNS = 'id, run_id, case_code, case_title, viewport, status, duration_ms, execution_mode, llm_calls, session_key, session_name, session_memo, header_names_json, chaos_report_json';
type ResultColumns = Pick<ResultRecord, 'id' | 'run_id' | 'case_code' | 'case_title' | 'viewport' | 'status' | 'duration_ms' | 'execution_mode' | 'llm_calls' | 'session_key' | 'session_name' | 'session_memo' | 'header_names_json' | 'chaos_report_json'>;
function toRun(r: NamedRun, results: ResultColumns[], reviewing: Set<number>): RunView {
  return {
    id: r.id, siteId: r.site_id, siteName: r.site_name, envName: r.env_name, baseUrl: r.base_url, headed: !!r.headed, status: r.status, model: r.model,
    startedAt: r.started_at, finishedAt: r.finished_at, chaos: r.chaos_config_json === null ? null : { config: readChaosConfig(r.chaos_config_json) }, results: results.map((x) => toRow(x, reviewing.has(x.id))),
  };
}
function toRow(r: ResultColumns, healPending: boolean): ResultRow {
  const chaos = readChaosReport(r.chaos_report_json);
  return { id: r.id, caseCode: r.case_code, caseTitle: r.case_title, viewport: r.viewport, status: r.status, durationMs: r.duration_ms, executionMode: r.execution_mode, llmCalls: r.llm_calls, healPending, session: tagOf(r), headerNames: readNames(r.header_names_json), chaosApplied: chaos?.applied ?? null, chaosPressed: chaos?.pressed ?? null };
}

function toComparable(r: ResultRecord & { base_url: string }): Comparable {
  const diagnostics = readDiagnostics(r.diagnostics_json);
  return {
    status: r.status, steps: readSteps(r.steps_json).items, diagnostics: diagnostics.damaged ? null : diagnostics.items, durationMs: r.duration_ms, apiCount: r.api_count,
    executionMode: r.execution_mode, llmCalls: r.llm_calls, specHash: r.spec_hash, baseUrl: r.base_url,
  };
}
