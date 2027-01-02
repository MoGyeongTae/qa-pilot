import { describeLocator, isFirstScreenOnly, parseCaseCache, specHash, usableCache, type CaseCache, type StepRecord, type ViewportKind } from '@qa-pilot/core';
import { VIEWPORT_KINDS, type CachePreview, type CacheView, type HealView, type PendingHealItem, type PendingHealView } from '../../shared/api';
import { readHeals, readSteps, type DbClient } from './client';
import { REGULAR, type CacheRow, type HealRow, type RunCaseRow } from './schema';

/** 제안과 그것을 만든 실행 결과 */
type ProposalRow = HealRow & { case_id: number; viewport: ViewportKind; run_id: number; env_name: string; result_steps_json: string; heals_json: string | null };
/** 복구 제안 목록을 좁히는 조건. 비우면 모두다. */
export interface HealFilter { siteId?: number; runId?: number }

/** 확정 캐시와 수락을 기다리는 복구 제안 */
export class CacheStore {
  constructor(private db: DbClient) {}

  // ── 스텝 캐시 ──
  private cacheRow(caseId: number, viewport: ViewportKind) {
    return this.db.one<CacheRow>('SELECT * FROM cached_steps WHERE case_id = ? AND viewport = ?', caseId, viewport);
  }
  /** 손상되었거나, 모르는 버전이거나, 케이스 내용이 달라졌으면 null. */
  getCache(c: RunCaseRow, viewport: ViewportKind): CaseCache | null {
    const row = this.cacheRow(c.id, viewport);
    return row ? usableCache(readCache(row), c) : null;
  }
  /** 실행을 시작한 뒤 케이스가 수정되거나 삭제되었으면 저장하지 않고 false를 돌려준다. */
  saveCache(caseId: number, viewport: ViewportKind, cache: CaseCache): boolean {
    return this.db.transaction(() => {
      const now = this.db.one<RunCaseRow>('SELECT * FROM test_cases WHERE id = ?', caseId);
      if (!now || specHash(now) !== cache.specHash) return false;
      this.db.exec(`INSERT INTO cached_steps (case_id, viewport, format_version, spec_hash, steps_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(case_id, viewport) DO UPDATE SET format_version = excluded.format_version, spec_hash = excluded.spec_hash, steps_json = excluded.steps_json, updated_at = excluded.updated_at`,
        caseId, viewport, cache.version, cache.specHash, JSON.stringify(cache.steps), Date.now());
      // 확정 캐시가 바뀌면 이전 캐시에서 나온 제안은 의미가 없다.
      this.db.exec('DELETE FROM pending_heals WHERE case_id = ? AND viewport = ?', caseId, viewport);
      return true;
    })();
  }
  /** 쓸 수 있는지와 상관없이 저장된 것이 있는지 */
  hasCacheRow(caseId: number, viewport: ViewportKind): boolean { return this.cacheRow(caseId, viewport) !== undefined; }
  clearCache(caseId: number) {
    this.db.transaction(() => {
      this.db.exec('DELETE FROM cached_steps WHERE case_id = ?', caseId);
      this.db.exec('DELETE FROM pending_heals WHERE case_id = ?', caseId);
    })();
  }

  // ── 복구 제안 ──
  private healRow(caseId: number, viewport: ViewportKind) {
    return this.db.one<HealRow>('SELECT p.*, r.expected_errors_json run_rules FROM pending_heals p JOIN run_results r ON r.id = p.result_id WHERE p.case_id = ? AND p.viewport = ?', caseId, viewport);
  }
  /** 지금 케이스와 확정 캐시에 그대로 적용할 수 있으면 제안한 캐시, 아니면 이유. */
  private checkHeal(row: HealRow, c: RunCaseRow, current: CaseCache | null): { cache: CaseCache } | { problem: string } {
    const proposed = parseCaseCache(readCache(row));
    if (!proposed) return { problem: '복구 제안이 손상되었거나 이 버전에서 읽을 수 없는 형식이라 수락할 수 없습니다.' };
    if (proposed.specHash !== specHash(c)) return { problem: '복구 제안이 나온 뒤 케이스 내용이 바뀌어 수락할 수 없습니다. 다시 실행해 주세요.' };
    // 제안은 그 실행이 통과했다는 것이 근거다. 규칙이 달라졌으면 지금도 통과하는지 알 수 없다.
    if ((row.run_rules ?? '[]') !== c.expected_errors_json) return { problem: '복구 제안이 나온 뒤 예상 오류 규칙이 바뀌어 수락할 수 없습니다. 다시 실행해 주세요.' };
    if (!current || JSON.stringify(current.steps) !== row.base_steps_json) return { problem: '복구 제안이 나온 뒤 저장된 캐시가 바뀌어 수락할 수 없습니다. 다시 실행해 주세요.' };
    return { cache: proposed };
  }
  /** base는 실행을 시작할 때의 확정 캐시다. 그동안 케이스나 캐시가 바뀌었으면 저장하지 않고 false를 돌려준다. */
  saveHeal(caseId: number, viewport: ViewportKind, resultId: number, base: CaseCache, proposed: CaseCache): boolean {
    return this.db.transaction(() => {
      const c = this.db.one<RunCaseRow>('SELECT * FROM test_cases WHERE id = ?', caseId);
      const run_rules = this.db.one<{ expected_errors_json: string | null }>('SELECT expected_errors_json FROM run_results WHERE id = ?', resultId)?.expected_errors_json ?? null;
      const row: HealRow = { run_rules, result_id: resultId, format_version: proposed.version, spec_hash: proposed.specHash, base_steps_json: JSON.stringify(base.steps), steps_json: JSON.stringify(proposed.steps), created_at: Date.now() };
      if (!c || 'problem' in this.checkHeal(row, c, this.getCache(c, viewport))) return false;
      this.db.exec(`INSERT OR REPLACE INTO pending_heals (case_id, viewport, result_id, format_version, spec_hash, base_steps_json, steps_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        caseId, viewport, row.result_id, row.format_version, row.spec_hash, row.base_steps_json, row.steps_json, row.created_at);
      return true;
    })();
  }
  /** resultId를 주면 화면에서 본 바로 그 제안일 때만 처리한다. 그 사이 다른 실행의 제안으로 바뀌었을 수 있다. */
  private takeHeal(caseId: number, viewport: ViewportKind, resultId: number | undefined): HealRow {
    const row = this.healRow(caseId, viewport);
    if (!row) throw new Error('검토할 복구 제안이 없습니다. 이미 처리했거나 케이스·캐시가 바뀌어 정리되었습니다.');
    if (resultId !== undefined && row.result_id !== resultId) throw new Error('더 최근에 실행한 복구 제안으로 바뀌었습니다. 새 제안을 확인해 주세요.');
    this.db.exec('DELETE FROM pending_heals WHERE case_id = ? AND viewport = ?', caseId, viewport);
    return row;
  }
  acceptHeal(caseId: number, viewport: ViewportKind, resultId?: number) {
    this.db.transaction(() => {
      const row = this.takeHeal(caseId, viewport, resultId);
      const c = this.db.one<RunCaseRow>('SELECT * FROM test_cases WHERE id = ?', caseId)!;
      const checked = this.checkHeal(row, c, this.getCache(c, viewport));
      if ('problem' in checked) throw new Error(checked.problem); // 되돌려져 아무것도 바뀌지 않는다
      this.saveCache(caseId, viewport, checked.cache);
    })();
  }
  rejectHeal(caseId: number, viewport: ViewportKind, resultId?: number) {
    this.db.transaction(() => { this.takeHeal(caseId, viewport, resultId); })();
  }
  /** 지금 수락할 수 있는 제안을 만든 결과의 id. 손상되거나 오래된 제안은 없는 것으로 다룬다. */
  proposedBy(c: RunCaseRow, viewport: ViewportKind): number | null {
    const row = this.healRow(c.id, viewport);
    return row && !('problem' in this.checkHeal(row, c, this.getCache(c, viewport))) ? row.result_id : null;
  }
  /** 지금 수락할 수 있고 바뀐 요소가 있는 제안만 보여 준다. */
  pendingHeals({ siteId, runId }: HealFilter = {}): PendingHealItem[] {
    return this.db.all<RunCaseRow & HealRow & { viewport: ViewportKind; site_id: number; site_name: string; run_id: number; env_name: string; heals_json: string | null; cache_version: number; cache_hash: string; cache_steps: string }>(`
      SELECT c.id, c.code, c.title, c.steps, c.expected, c.path, c.expected_errors_json, p.*, r.expected_errors_json run_rules, s.id site_id, s.name site_name, r.run_id, r.heals_json, run.env_name, k.format_version cache_version, k.spec_hash cache_hash, k.steps_json cache_steps
      FROM pending_heals p JOIN test_cases c ON c.id = p.case_id JOIN test_suites t ON t.id = c.suite_id JOIN sites s ON s.id = t.site_id
        JOIN run_results r ON r.id = p.result_id JOIN test_runs run ON run.id = r.run_id JOIN cached_steps k ON k.case_id = p.case_id AND k.viewport = p.viewport
      WHERE (:siteId IS NULL OR t.site_id = :siteId) AND (:runId IS NULL OR r.run_id = :runId) ORDER BY p.created_at DESC, p.result_id DESC`, { siteId: siteId ?? null, runId: runId ?? null }).flatMap((h) => {
      const cache = usableCache(readCache({ format_version: h.cache_version, spec_hash: h.cache_hash, steps_json: h.cache_steps }), h);
      if ('problem' in this.checkHeal(h, h, cache)) return [];
      const changes = readHeals(h.heals_json).items.flatMap((x) => (x.afterText ? [{ before: x.beforeText, after: x.afterText }] : []));
      return changes.length ? [{ resultId: h.result_id, runId: h.run_id, siteId: h.site_id, siteName: h.site_name, caseCode: h.code, caseTitle: h.title, viewport: h.viewport, envName: h.env_name, changes }] : [];
    });
  }
  previewCache(caseId: number): CachePreview[] {
    const c = this.db.one<RunCaseRow>('SELECT * FROM test_cases WHERE id = ?', caseId);
    return c ? VIEWPORT_KINDS.flatMap((viewport) => {
      const cache = this.getCache(c, viewport);
      return cache ? [{ viewport, firstScreenOnly: isFirstScreenOnly(cache.steps), steps: cache.steps.map((step) => ({ step, target: step.locator ? describeLocator(step.locator) : null })) }] : [];
    }) : [];
  }
  /** 한 사이트의 케이스마다 화면 크기별 캐시 상태. 케이스가 많아도 쿼리 수는 같다. */
  cacheViews(siteId: number, cases: RunCaseRow[]): Map<number, CacheView[]> {
    const key = (r: { case_id: number; viewport: string }) => `${r.case_id}/${r.viewport}`;
    const index = <T extends { case_id: number; viewport: string }>(rows: T[]) => new Map(rows.map((r) => [key(r), r]));
    const caches = index(this.db.all<CacheRow>(`SELECT k.* FROM cached_steps k JOIN test_cases c ON c.id = k.case_id JOIN test_suites t ON t.id = c.suite_id WHERE t.site_id = ?`, siteId));
    const heals = index(this.db.all<ProposalRow>(`
      SELECT p.*, r.expected_errors_json run_rules, r.run_id, r.steps_json result_steps_json, r.heals_json, run.env_name
      FROM pending_heals p JOIN test_cases c ON c.id = p.case_id JOIN test_suites t ON t.id = c.suite_id JOIN run_results r ON r.id = p.result_id JOIN test_runs run ON run.id = r.run_id WHERE t.site_id = ?`, siteId));
    // 지금 내용으로 통과한 최근 AI 실행이 캐시를 만들지 못했다면 그 이유를 보여 준다. 케이스 내용의 해시는 SQL로 구할 수 없어 목록으로 넘긴다.
    const wanted = cases.flatMap((c) => { const hash = specHash(c); return VIEWPORT_KINDS.map((v) => [c.id, v, hash]); });
    const notes = index(this.db.all<{ case_id: number; viewport: string; cache_note: string | null }>(`
      SELECT json_extract(w.value, '$[0]') case_id, json_extract(w.value, '$[1]') viewport, (
        SELECT r.cache_note FROM run_results r JOIN test_runs t ON t.id = r.run_id WHERE ${REGULAR} AND r.case_id = json_extract(w.value, '$[0]') AND r.viewport = json_extract(w.value, '$[1]')
          AND r.execution_mode = 'ai' AND r.status = 'passed' AND r.spec_hash = json_extract(w.value, '$[2]') ORDER BY r.id DESC LIMIT 1) cache_note
      FROM json_each(?) w`, JSON.stringify(wanted)));
    return new Map(cases.map((c) => [c.id, VIEWPORT_KINDS.map((viewport) => {
      const at = key({ case_id: c.id, viewport });
      return this.cacheView(c, viewport, caches.get(at), notes.get(at)?.cache_note ?? null, heals.get(at));
    })]));
  }
  private cacheView(c: RunCaseRow, viewport: ViewportKind, row: CacheRow | undefined, note: string | null, proposal: ProposalRow | undefined): CacheView {
    const cache = row ? usableCache(readCache(row), c) : null;
    if (cache) return { viewport, ready: true, stepCount: cache.steps.length, updatedAt: row!.updated_at, note, heal: proposal ? this.pendingView(proposal, c, cache) : null };
    return {
      viewport, heal: null, ready: false, stepCount: 0, updatedAt: null,
      note: note ?? (!row ? '저장된 캐시가 없습니다. AI 실행이 통과하면 만듭니다.' : parseCaseCache(readCache(row)) ? '케이스 내용이 바뀌어 이전 캐시를 쓰지 않습니다.' : '저장된 캐시를 읽을 수 없습니다. AI로 다시 실행하면 새로 만듭니다.'),
    };
  }
  /** pendingHeals와 같은 조건으로 고른다. */
  private pendingView(row: ProposalRow, c: RunCaseRow, current: CaseCache): PendingHealView | null {
    if ('problem' in this.checkHeal(row, c, current)) return null;
    const items = healViews(row.heals_json, readSteps(row.result_steps_json).items).items.filter((h) => h.afterText);
    return items.length ? { resultId: row.result_id, runId: row.run_id, envName: row.env_name, createdAt: row.created_at, items } : null;
  }
}

/** 복구 기록에 그 스텝이 끝난 뒤의 스크린샷을 붙인다. 읽을 수 없는 항목은 빼고 damaged로 알린다. */
export function healViews(healsJson: string | null, steps: StepRecord[]): { items: HealView[]; damaged: boolean } {
  const heals = readHeals(healsJson);
  return { damaged: heals.damaged, items: heals.items.map(({ beforeLocator: _b, afterLocator: _a, ...h }) => ({ ...h, stepShot: steps.find((s) => s.index === h.stepIndex)?.screenshot ?? null })) };
}

/** steps_json이 깨져 있으면 그대로 넘겨 검증에서 걸러지게 한다. */
function readCache(row: Pick<CacheRow, 'format_version' | 'spec_hash' | 'steps_json'>): unknown {
  try {
    return { version: row.format_version, specHash: row.spec_hash, steps: JSON.parse(row.steps_json) };
  } catch {
    return null;
  }
}
