import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import type { Diagnostic, HealRecord, StepRecord } from '@qa-pilot/core';

/** 모든 저장소 모듈이 같은 연결을 함께 쓴다. 그래야 여러 모듈에 걸친 저장도 하나의 트랜잭션이 된다. */
export class DbClient {
  readonly raw: Database.Database;
  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.raw = new Database(file);
    this.raw.pragma('journal_mode = WAL');
    this.raw.pragma('foreign_keys = ON');
  }
  close() { this.raw.close(); }

  all<T>(sql: string, ...args: unknown[]) { return this.raw.prepare(sql).all(...args) as T[]; }
  one<T>(sql: string, ...args: unknown[]) { return this.raw.prepare(sql).get(...args) as T | undefined; }
  exec(sql: string, ...args: unknown[]) { return Number(this.raw.prepare(sql).run(...args).lastInsertRowid); }
  /** 도중에 던지면 모두 되돌린다. 안에서 다시 불러도 된다. */
  transaction<T>(f: () => T): () => T { return this.raw.transaction(f); }
}

/** 저장된 목록을 읽는다. JSON이 깨졌거나 형식이 다른 항목은 빼고 damaged로 알린다. 기록 하나 때문에 리포트 전체가 열리지 않는 일을 막는다. */
export function readList<T>(json: string, valid: (v: any) => v is T): { items: T[]; damaged: boolean } {
  try {
    const all: unknown = JSON.parse(json);
    if (!Array.isArray(all)) return { items: [], damaged: true };
    const items = all.filter((v) => !!v && valid(v));
    return { items, damaged: items.length !== all.length };
  } catch {
    return { items: [], damaged: true };
  }
}
export const isStep = (v: any): v is StepRecord => Number.isInteger(v.index) && typeof v.title === 'string' && typeof v.action?.type === 'string'
  && Number.isFinite(v.durationMs) && typeof v.url === 'string' && (v.status === 'ok' || v.status === 'error');
export const isHeal = (v: any): v is HealRecord => Number.isInteger(v.stepIndex) && typeof v.intent === 'string' && typeof v.beforeText === 'string';
export const isDiagnostic = (v: any): v is Diagnostic => typeof v.kind === 'string' && typeof v.message === 'string' && Number.isInteger(v.stepIndex);
