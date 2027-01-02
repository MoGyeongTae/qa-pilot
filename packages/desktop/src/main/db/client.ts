import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { CHAOS_FINDINGS, CHAOS_VERDICTS, CLICK_OUTCOMES, parseChaosConfig, parseExpectedErrors, type ChaosReport, type ResolvedChaos, type Diagnostic, type ErrorVerdict, type ExpectedErrorRule, type HealRecord, type StepRecord } from '@qa-pilot/core';

/** 모든 저장소 모듈이 같은 연결을 함께 쓴다. 그래야 여러 모듈에 걸친 저장도 하나의 트랜잭션이 된다. */
export class DbClient {
  readonly raw: Database.Database;
  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.raw = new Database(file);
    closeOnError(this, () => {
      this.raw.pragma('journal_mode = WAL');
      this.raw.pragma('foreign_keys = ON');
    });
  }
  close() { this.raw.close(); }

  all<T>(sql: string, ...args: unknown[]) { return this.raw.prepare(sql).all(...args) as T[]; }
  one<T>(sql: string, ...args: unknown[]) { return this.raw.prepare(sql).get(...args) as T | undefined; }
  exec(sql: string, ...args: unknown[]) { return Number(this.raw.prepare(sql).run(...args).lastInsertRowid); }
  /** 지운 뒤에도 다시 쓰지 않는 새 id. 사이트와 실행의 폴더 이름으로 쓴다. 같은 트랜잭션에서 그 행을 넣어야 한다. */
  newId(name: 'sites' | 'runs'): number {
    const table = name === 'sites' ? 'sites' : 'test_runs';
    const id = this.one<{ n: number }>(`SELECT MAX((SELECT COALESCE(MAX(id), 0) FROM ${table}), COALESCE((SELECT value FROM id_floors WHERE name = ?), 0)) + 1 n`, name)!.n;
    this.exec('INSERT INTO id_floors (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value', name, id);
    return id;
  }
  /** 도중에 던지면 모두 되돌린다. 안에서 다시 불러도 된다. */
  transaction<T>(f: () => T): () => T { return this.raw.transaction(f); }
}

/** 여는 도중에 실패하면 연결을 닫고 원래 오류를 던진다. 닫다가 난 오류가 원래 오류를 가리지 않게 한다. */
export function closeOnError(db: { close(): void }, open: () => void) {
  try {
    open();
  } catch (e) {
    try { db.close(); } catch { /* 원래 오류를 알린다 */ }
    throw e;
  }
}

/** 아직 확인하지 않아 어떤 값이 들어 있는지 모르는 객체 */
type Loose = Record<string, unknown>;
export const isRecord = (v: unknown): v is Loose => !!v && typeof v === 'object' && !Array.isArray(v);
/** 저장된 JSON을 읽는다. 없거나 깨졌으면 fallback이다. 형식까지 맞는지는 호출자가 확인한다. */
export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** 케이스의 예상 오류 규칙. 하나라도 틀리면 읽지 않고 damaged로 알린다. 필수 규칙이 빠진 채 실행하면 잘못 통과할 수 있기 때문이다. */
export function readRules(json: string): { rules: ExpectedErrorRule[]; damaged: boolean } {
  try {
    return { rules: parseExpectedErrors(JSON.parse(json)), damaged: false };
  } catch {
    return { rules: [], damaged: true };
  }
}
/** 오류 기준으로 실패한 이유. 없거나 읽을 수 없으면 null이고, 이때도 요약에는 이유가 남아 있다. */
export function readVerdict(json: string | null): ErrorVerdict | null {
  const v = parseJson<unknown>(json, null);
  const texts = (x: unknown): x is string[] => Array.isArray(x) && x.every((t) => typeof t === 'string');
  return isRecord(v) && Number.isInteger(v.unexpected) && texts(v.reasons) && texts(v.missing) ? { unexpected: v.unexpected as number, reasons: v.reasons, missing: v.missing } : null;
}

/** 실행에 붙인 인증 헤더의 이름. 기록하기 전의 결과이거나 읽을 수 없으면 null이다. */
export function readNames(json: string | null): string[] | null {
  const v = parseJson<unknown>(json, null);
  return Array.isArray(v) && v.every((n) => typeof n === 'string') ? v : null;
}

/** 공격 설정. 읽을 수 없으면 null이고, 이때도 공격 실행인 것은 그대로다. */
export function readChaosConfig(json: string): ResolvedChaos | null {
  try { return parseChaosConfig(JSON.parse(json)); } catch { return null; }
}
/** 공격 진단. 읽을 수 없으면 null이고, 형식이 다른 항목은 뺀다. 화면에서 쓰는 값만 옮긴다. */
export function readChaosReport(json: string | null): ChaosReport | null {
  const v = parseJson<unknown>(json, null);
  if (!isRecord(v) || !CHAOS_VERDICTS.includes(v.verdict as ChaosReport['verdict'])) return null;
  const count = (x: unknown) => (Number.isInteger(x) && (x as number) >= 0 ? (x as number) : 0);
  const items = <T>(x: unknown, valid: (i: Loose) => boolean) => (Array.isArray(x) ? x.filter((i): i is T => isRecord(i) && Number.isInteger(i.stepIndex) && valid(i)) : []);
  const num = (x: unknown) => x === undefined || Number.isFinite(x);
  const call = (i: Loose) => typeof i.method === 'string' && typeof i.path === 'string';
  const findings = items<ChaosReport['findings'][number]>(v.findings, (i) => CHAOS_FINDINGS.includes(i.kind as never) && typeof i.message === 'string');
  const clicks = items<ChaosReport['clicks'][number]>(v.clicks, (i) => CLICK_OUTCOMES.includes(i.outcome as never) && num(i.intervalMs) && (i.reason === undefined || typeof i.reason === 'string'));
  const duplicates = items<ChaosReport['duplicates'][number]>(v.duplicates, (i) => call(i) && Number.isInteger(i.count) && Number.isFinite(i.intervalMs));
  return {
    verdict: v.verdict as ChaosReport['verdict'], applied: count(v.applied), pressed: count(v.pressed), findings, findingCount: Math.max(count(v.findingCount), findings.length), clicks, clickCount: Math.max(count(v.clickCount), clicks.length),
    duplicates, duplicateCount: Math.max(count(v.duplicateCount), duplicates.length), requests: items(v.requests, (i) => call(i) && num(i.status) && num(i.injectedMs) && num(i.durationMs)),
    errorNoticeDetected: v.errorNoticeDetected === true, notes: Array.isArray(v.notes) ? v.notes.filter((n): n is string => typeof n === 'string') : [],
  };
}

/** 저장된 목록을 읽는다. JSON이 깨졌거나 형식이 다른 항목은 빼고 damaged로 알린다. 기록 하나 때문에 리포트 전체가 열리지 않는 일을 막는다. */
function readList<T>(json: string, valid: (v: Loose) => boolean): { items: T[]; damaged: boolean } {
  try {
    const all: unknown = JSON.parse(json);
    if (!Array.isArray(all)) return { items: [], damaged: true };
    const items = all.filter((v) => !!v && valid(v as Loose)) as T[];
    return { items, damaged: items.length !== all.length };
  } catch {
    return { items: [], damaged: true };
  }
}
const isStep = (v: Loose) => Number.isInteger(v.index) && typeof v.title === 'string' && typeof (v.action as Loose | null | undefined)?.type === 'string'
  && Number.isFinite(v.durationMs) && typeof v.url === 'string' && (v.status === 'ok' || v.status === 'error');
const isHeal = (v: Loose) => Number.isInteger(v.stepIndex) && typeof v.intent === 'string' && typeof v.beforeText === 'string';
const isDiagnostic = (v: Loose) => typeof v.kind === 'string' && typeof v.message === 'string' && Number.isInteger(v.stepIndex);
export const readSteps = (json: string) => readList<StepRecord>(json, isStep);
export const readDiagnostics = (json: string) => readList<Diagnostic>(json, isDiagnostic);
/** NULL은 복구를 시도하지 않은 것이라 손상이 아니다. */
export const readHeals = (json: string | null) => readList<HealRecord>(json ?? '[]', isHeal);
