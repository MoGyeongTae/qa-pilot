import type { CaseStatus } from './types.js';

// ── 설정 ──
/** 엣지케이스 공격 하나. 케이스를 실행하는 동안 일부러 나쁜 상황을 만들고 화면이 버티는지 본다. */
export type ChaosConfig =
  | { mode: 'double_click'; intervalMs?: number; windowMs?: number }
  | { mode: 'api_delay'; delayMs: 1500 | 3000 | 5000; target?: 'all_api' | 'first_api' }
  | { mode: 'api_error'; statusCode: 500 | 429; target?: 'all_api' | 'first_api' };
/** 기본값까지 채운 설정 */
export type ResolvedChaos =
  | { mode: 'double_click'; intervalMs: number; windowMs: number }
  | { mode: 'api_delay'; delayMs: 1500 | 3000 | 5000; target: 'all_api' | 'first_api' }
  | { mode: 'api_error'; statusCode: 500 | 429; target: 'all_api' | 'first_api' };

export const CHAOS_DELAYS = [1500, 3000, 5000] as const;
export const CHAOS_STATUSES = [500, 429] as const;
/** first_api는 케이스를 한 번 실행하는 동안 처음 보낸 대상 API 한 건이다. 페이지를 옮겨도 다시 세지 않는다. */
export const CHAOS_TARGETS = ['all_api', 'first_api'] as const;
/** 더블클릭의 간격과 중복을 보는 시간. 정수만 받는다. */
const INTERVAL = { min: 30, max: 400, base: 80 };
const WINDOW = { min: 500, max: 5_000, base: 1_500 };
export const CHAOS_PRODUCTION = '운영 환경에서는 엣지케이스 공격을 실행할 수 없습니다';

/** 정해진 값만 받아 기본값을 채운다. 모르는 항목이 하나라도 있으면 던진다. */
export function parseChaosConfig(value: unknown): ResolvedChaos {
  const bad = (): never => { throw new Error('엣지케이스 공격 설정이 올바르지 않습니다.'); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return bad();
  const v = value as Record<string, unknown>;
  const only = (...keys: string[]) => { if (Object.keys(v).some((k) => k !== 'mode' && !keys.includes(k))) bad(); };
  const pick = <T>(x: unknown, allowed: readonly T[]): T => (allowed.includes(x as T) ? (x as T) : bad());
  const within = (x: unknown, r: typeof INTERVAL): number => (x === undefined ? r.base : typeof x === 'number' && Number.isInteger(x) && x >= r.min && x <= r.max ? x : bad());
  switch (v.mode) {
    case 'double_click':
      only('intervalMs', 'windowMs');
      return { mode: 'double_click', intervalMs: within(v.intervalMs, INTERVAL), windowMs: within(v.windowMs, WINDOW) };
    case 'api_delay':
      only('delayMs', 'target');
      return { mode: 'api_delay', delayMs: pick(v.delayMs, CHAOS_DELAYS), target: pick(v.target === undefined ? 'all_api' : v.target, CHAOS_TARGETS) };
    case 'api_error':
      only('statusCode', 'target');
      return { mode: 'api_error', statusCode: pick(v.statusCode, CHAOS_STATUSES), target: pick(v.target === undefined ? 'all_api' : v.target, CHAOS_TARGETS) };
    default:
      return bad();
  }
}

/** 배지와 안내에 쓰는 짧은 이름 */
export function describeChaos(c: ChaosConfig): string {
  return c.mode === 'double_click' ? '더블클릭 공격' : c.mode === 'api_delay' ? `API 지연 ${c.delayMs / 1000}s` : `HTTP ${c.statusCode} 주입`;
}

// ── 결과 ──
/**
 * resilient: 버텼다, defect: 공격 때문에 드러난 결함, not_applied: 공격할 대상이 없었다,
 * unrelated: 공격을 시작하기 전에 난 실패, inconclusive: 공격은 했지만 결함인지 정할 수 없다
 */
export const CHAOS_VERDICTS = ['resilient', 'defect', 'not_applied', 'unrelated', 'inconclusive'] as const;
export type ChaosVerdict = (typeof CHAOS_VERDICTS)[number];
export const CHAOS_FINDINGS = ['duplicate_mutation', 'pageerror', 'http_5xx', 'blank_screen', 'render_crash', 'stuck_loading', 'step_failed', 'timeout'] as const;
export interface ChaosFinding { kind: (typeof CHAOS_FINDINGS)[number]; stepIndex: number; message: string }
/** clicked가 아닌 것 중 skipped만 공격으로 세지 않는 것이고, 나머지는 화면이 2차 클릭을 막은 것이다. */
export const CLICK_OUTCOMES = ['clicked', 'disabled', 'removed', 'covered', 'dialog', 'navigated', 'skipped'] as const;
export interface ChaosClick { stepIndex: number; outcome: (typeof CLICK_OUTCOMES)[number]; intervalMs?: number; reason?: string }
export interface ChaosDuplicate { stepIndex: number; method: string; path: string; count: number; intervalMs: number }
export interface ChaosRequest { stepIndex: number; method: string; path: string; status?: number; injectedMs?: number; durationMs?: number }
export interface ChaosReport {
  verdict: ChaosVerdict;
  /** 주입한 API 수. 더블클릭이면 두 번 눌렀거나 화면이 막은 클릭의 수 */
  applied: number;
  /** 더블클릭에서 실제로 두 번 누른 수 */
  pressed: number;
  findings: ChaosFinding[];
  /** 목록에서 잘린 것까지 센 수 */
  findingCount: number;
  clicks: ChaosClick[];
  clickCount: number;
  duplicates: ChaosDuplicate[];
  duplicateCount: number;
  /** 지연은 오래 걸린 순서, 오류 주입은 보낸 순서 */
  requests: ChaosRequest[];
  /** 오류 안내로 보이는 화면이 있었는지. 참고용이며 판정에는 쓰지 않는다. */
  errorNoticeDetected: boolean;
  notes: string[];
}
/** 목록마다 남기는 최대 개수 */
export const MAX_CHAOS_ITEMS = 20;

export interface ChaosEvidence {
  config: ResolvedChaos;
  /** 공격을 넣지 않았다면 어떻게 끝났을지가 아니라, 실행기가 실제로 끝낸 상태 */
  status: CaseStatus;
  summary: string;
  failedStep: number;
  byAi: boolean;
  applied: number;
  pressed: number;
  skipped: number;
  findings: readonly ChaosFinding[];
}

/** 실행 결과와 검사에서 찾은 것으로 최종 판정을 정한다. AI의 통과와 실패는 그대로 쓰지 않는다. */
export function judgeChaos(e: ChaosEvidence): { verdict: ChaosVerdict; status: CaseStatus; summary: string; findings: ChaosFinding[] } {
  const { config: c, status, summary, applied } = e;
  const label = describeChaos(c);
  const blocked = applied - e.pressed;
  const what = c.mode === 'double_click' ? (!applied ? '화면을 옮기는 클릭을 연달아 눌렀' : !e.pressed ? `2차 클릭 ${blocked}번을 화면이 모두 막았` : `클릭 ${e.pressed}번을 연달아 눌렀${blocked ? `고 ${blocked}번은 화면이 2차 클릭을 막았` : ''}`) : c.mode === 'api_delay' ? `API ${applied}건을 ${c.delayMs / 1000}초씩 늦췄` : `API ${applied}건에 ${c.statusCode} 오류를 돌려줬`;
  const end = (verdict: ChaosVerdict, s: CaseStatus, text: string, findings: ChaosFinding[] = []) => ({ verdict, status: s, summary: text, findings });
  if (status === 'cancelled') return end('inconclusive', status, summary);
  const stopped = status !== 'passed';
  // 화면만 옮기는 클릭은 공격한 수에 넣지 않지만, 두 번 눌러 드러난 결함은 버리지 않는다.
  if (!applied && !e.findings.length) {
    if (status === 'error' || status === 'timeout') return end('unrelated', status, `공격을 시작하기 전에 멈췄습니다. ${summary}`);
    if (stopped) return end('unrelated', 'blocked', `공격을 시작하기 전에 실패해 ${label}을 검증하지 못했습니다. 공격 없이 먼저 통과하는지 확인해 주세요. ${summary}`);
    return end('not_applied', 'blocked', c.mode !== 'double_click' ? '주입 대상 API 없음 (0건). 이 케이스는 대상 환경으로 fetch나 XHR 요청을 보내지 않아 검증하지 못했습니다.'
      : e.skipped ? `두 번 눌러 확인할 수 있는 클릭이 없어 검증하지 못했습니다. (건너뛴 클릭 ${e.skipped}번)` : '이 케이스에는 클릭하는 스텝이 없어 검증하지 못했습니다.');
  }
  const findings = [...e.findings];
  // 지연은 기다리는 시간도 함께 늘렸으므로 끝까지 가지 못한 것을 결함으로 본다. AI는 다른 이유로도 멈추거나 오래 걸리므로 그렇게 보지 않는다.
  if (c.mode === 'api_delay' && !e.byAi && (status === 'failed' || status === 'timeout')) findings.push({ kind: status === 'timeout' ? 'timeout' : 'step_failed', stepIndex: e.failedStep, message: summary });
  if (findings.length) {
    const reasons = [...new Set(findings.map((f) => f.message))];
    return end('defect', 'failed', `${what}${c.mode === 'double_click' && blocked > 0 && !e.pressed ? '지만' : '더니'} 결함이 드러났습니다. ${reasons.slice(0, 3).join(' / ')}`, findings);
  }
  if (status === 'error' || status === 'timeout') return end('inconclusive', status, `공격 도중 실행이 멈춰 판정하지 못했습니다. ${summary}`);
  // 오류를 돌려주면 기능이 되지 않는 것이 정상이므로, 스텝이 실패했어도 화면이 버텼으면 통과다.
  if (stopped && c.mode !== 'api_error') {
    const why = c.mode === 'double_click' ? '중복 요청이나 오류는 없었지만 2차 클릭 뒤에 케이스를 끝까지 진행하지 못했습니다. 한 번 더 누르면 상태가 되돌아가는 버튼일 수 있습니다.' : '예외, 빈 화면, 끝나지 않는 로딩은 없었지만 케이스를 끝까지 확인하지 못했습니다.';
    return end('inconclusive', 'blocked', `${why} ${summary}`);
  }
  const clean = c.mode === 'double_click' ? '중복 변경 요청, 예외, 5xx, 빈 화면이 없었습니다.' : '예외, 빈 화면, 끝나지 않는 로딩이 없었습니다.';
  return end('resilient', 'passed', `${what}${c.mode === 'double_click' && !e.pressed ? '고' : '지만'} ${clean}${stopped ? ' 오류 때문에 케이스의 기능은 끝까지 진행되지 않았습니다.' : ''}`);
}
