import { MAX_DIAGNOSTICS } from './errorCollector.js';
import type { CaseStatus, Diagnostic, ExecutionMode, StepRecord } from './types.js';

/** 회귀 비교. 표시에만 쓰며 판정·캐시·자가복구에 영향을 주지 않는다. 화면과 DB를 모르는 순수 함수만 둔다. */

type Status = CaseStatus | 'running';
/**
 * new_failure: 통과 → 실패 계열, now_passing: 실패 계열 → 통과, still_failing: 실패 계열 → 실패 계열,
 * first: 이전 완료 기록이 없음, no_target: 비교할 결과가 없음(고른 실행에 이 케이스가 없거나 케이스가 삭제됨)
 */
export type StatusChange = 'new_failure' | 'now_passing' | 'still_failing' | 'first' | 'no_target';

/** 끝까지 판정이 난 결과인지. 취소되었거나 실행 중인 기록은 비교하지 않는다. */
const isCompleted = (status: Status): boolean => status !== 'running' && status !== 'cancelled';

/** baseline이 null이면 과거 완료 기록이 없는 것, 'none'이면 비교 대상이 없는 것이다. 표시할 변화가 없으면 null. */
export function statusChange(current: Status, baseline: Status | 'none' | null): StatusChange | null {
  if (!isCompleted(current)) return null;
  if (baseline === null) return 'first';
  if (baseline === 'none' || !isCompleted(baseline)) return 'no_target';
  if (baseline === 'passed') return current === 'passed' ? null : 'new_failure';
  return current === 'passed' ? 'now_passing' : 'still_failing';
}

/** 케이스 하나에 여러 뷰포트의 변화가 있을 때 먼저 보여 줄 순서. */
const CHANGE_ORDER: (StatusChange | null)[] = ['new_failure', 'still_failing', 'now_passing', 'first', 'no_target', null];
export function mostNotable<T extends { change: StatusChange | null }>(items: readonly T[]): T | undefined {
  return [...items].sort((a, b) => CHANGE_ORDER.indexOf(a.change) - CHANGE_ORDER.indexOf(b.change))[0];
}

// ── 오류 정규화 ──
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ISO_TIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g;
/** new Date().toString()과 HTTP 날짜. */
const LONG_DATE = /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),? (?:\d{1,2} )?(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)(?: \d{1,2})? \d{4}(?: [\d:]+)?(?: GMT(?:[+-]\d{4})?)?(?: \([^)]*\))?/g;
const HEX = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,}\b/gi;
/** 숫자가 두 곳 이상에 섞인 긴 영숫자. v1beta1처럼 짧은 이름은 건드리지 않는다. */
const OPAQUE = /\b(?=[A-Za-z_]*\d+[A-Za-z_]+\d)(?=\w*[A-Za-z])\w{10,}\b/g;
/** 빌드할 때마다 바뀌는 파일 이름의 해시. 예: index-BxYz12Ab.js */
const FILE_HASH = /([-.])([\w-]{8}|[A-Za-z0-9]{8,})(?=\.(?:m?js|css|map|json|png|jpe?g|webp|svg|gif|woff2?)\b)/g;
const looksHashed = (s: string) => /\d[A-Za-z]/.test(s) || (s.match(/[a-z][A-Z]/g)?.length ?? 0) >= 2;

/** 실행할 때마다 바뀌는 부분을 #으로 바꾼다. v1, v2처럼 글자에 붙은 두 자리 이하 숫자는 이름의 일부로 보고 남긴다. */
function maskVolatile(text: string): string {
  return text
    .replace(ISO_TIME, '#').replace(LONG_DATE, '#').replace(UUID, '#')
    .replace(FILE_HASH, (m, sep: string, hash: string) => (looksHashed(hash) ? `${sep}#` : m))
    .replace(HEX, '#').replace(OPAQUE, '#')
    .replace(/(?<![A-Za-z\d])\d+|\d{3,}/g, '#')
    .replace(/#(?:[.,:]#)+/g, '#');
}

/** 쿼리와 해시를 빼고 경로에서 바뀌는 값을 가린다. */
export function normalizePath(pathname: string): string {
  return pathname.replace(/[?#].*$/s, '').split('/').map((segment) => {
    try { return maskVolatile(decodeURIComponent(segment)); } catch { return maskVolatile(segment); }
  }).join('/');
}

const REASON = 'Bad Request|Unauthorized|Payment Required|Forbidden|Not Found|Method Not Allowed|Conflict|Gone|Unprocessable|Too Many|Internal Server|Not Implemented|Bad Gateway|Service Unavailable|Gateway Time|error|오류|에러';
const CODE_AFTER = /((?:status(?:\s*code)?|code|https?|error|failed|응답|상태|코드|오류|에러|실패)[\s:=(["']*)([45]\d{2})(?![\d.])/gi;
const CODE_BEFORE = new RegExp(`(?<![\\d.])([45]\\d{2})(?=[\\s)(\\]:,-]*(?:${REASON}))`, 'gi');
/** 숫자를 가릴 때 404와 500이 합쳐지지 않도록 상태 코드를 글자로 바꿔 둔다. */
const keepCode = (code: string) => `<${[...code].map((d) => 'abcdefghij'[Number(d)]).join('')}>`;

/** 콘솔 문구에서 실행마다 바뀌는 부분을 가린다. HTTP 상태 코드는 남긴다. */
export function normalizeMessage(message: string): string {
  return maskVolatile(message
    .replace(CODE_AFTER, (_m, before: string, code: string) => before + keepCode(code))
    .replace(CODE_BEFORE, (_m, code: string) => keepCode(code))
    .replace(/(\/[^\s?"'<>()]*)\?[^\s"'<>)]*/g, '$1'))
    .replace(/\s+/g, ' ').trim();
}

/** 두 실행의 오류가 같은 오류인지 비교하는 값. 지연과 판정에서 뺀 기록은 비교하지 않으므로 null. */
export const errorKey = (d: Diagnostic): string | null => (d.exempt ? null : seenKey(d));
/** 판정에서 뺀 기록까지 포함해, 같은 오류가 나기는 했는지 확인하는 값 */
function seenKey(d: Diagnostic): string | null {
  if (d.kind === 'slow') return null;
  if (d.kind === 'console' || d.kind === 'pageerror') return `${d.kind}|${normalizeMessage(d.message)}`;
  let where = normalizeMessage(d.message);
  try {
    const url = new URL(d.url ?? '');
    // 등록 사이트는 환경 주소의 포트나 www가 바뀔 수 있으므로 경로만 본다.
    where = `${d.firstParty ? '' : url.host}${normalizePath(url.pathname)}`;
  } catch { /* 주소가 없으면 문구로 비교한다 */ }
  return `${d.kind}|${d.method ?? ''}|${d.status ?? ''}|${where}`;
}

export interface ErrorDiff {
  /** 기준에는 없던 오류의 diagnostics 배열 위치 */
  fresh: number[];
  /** 같은 오류를 하나로 센 종류 수 */
  freshKinds: number;
  keptKinds: number;
  /** 기준에는 있었지만 이번에는 없는 오류 */
  goneKinds: number;
}
/**
 * 실행할 때 예상 오류로 맞았거나 판정에서 뺀 것은 오류로 세지 않는다. 다만 기준에 있던 오류가 지금 그렇게 표시되어 나면 사라진 것은 아니고,
 * 그 반대도 새 오류는 아니다. 이전 버전의 기록에는 이 표시가 없다.
 */
export function diffErrors(current: readonly Diagnostic[], baseline: readonly Diagnostic[]): ErrorDiff {
  const kinds = (list: readonly Diagnostic[], key: typeof errorKey) => new Set(list.map(key).filter((k) => k !== null));
  const errors = (list: readonly Diagnostic[]) => kinds(list.filter((d) => !d.expected), errorKey);
  const [now, before] = [kinds(current, seenKey), kinds(baseline, seenKey)];
  const counted = errors(current);
  const freshKinds = [...counted].filter((k) => !before.has(k)).length;
  return {
    fresh: current.flatMap((d, i) => { const k = errorKey(d); return k !== null && !d.expected && !before.has(k) ? [i] : []; }),
    freshKinds, keptKinds: counted.size - freshKinds, goneKinds: [...errors(baseline)].filter((k) => !now.has(k)).length,
  };
}

// ── API 호출 수 ──
const SURGE_RATIO = 2;
const SURGE_MIN = 3;
/** 두 배 이상이면서 3회 이상 늘었는지. 1회 → 2회 같은 작은 변화는 알리지 않는다. 기준이 0회면 3회부터다. */
export const isApiSurge = (baseline: number, current: number): boolean => current >= baseline * SURGE_RATIO && current - baseline >= SURGE_MIN;

// ── 스텝 맞추기 ──
type StepKey = Pick<StepRecord, 'index' | 'title'> & { action: Pick<StepRecord['action'], 'type'> };
/** same: 번호·동작·의도가 같음, moved: 동작·의도가 같은 다른 번호, similar: 번호와 동작만 같음, last: 맞는 것이 없어 마지막 스텝으로 대신함 */
export type StepMatch = 'same' | 'moved' | 'similar' | 'last';
export function matchStep<T extends StepKey>(step: StepKey, baseline: readonly T[]): { step: T; match: StepMatch } | null {
  const last = baseline.at(-1);
  if (!last) return null;
  const intent = (s: StepKey) => `${s.action.type}|${s.title.replace(/\s+/g, ' ').trim()}`;
  const [alike] = baseline.filter((b) => intent(b) === intent(step)).sort((a, b) => Math.abs(a.index - step.index) - Math.abs(b.index - step.index));
  if (alike) return { step: alike, match: alike.index === step.index ? 'same' : 'moved' };
  const similar = baseline.find((b) => b.index === step.index && b.action.type === step.action.type);
  return similar ? { step: similar, match: 'similar' } : { step: last, match: 'last' };
}

/** 리포트에서 처음 열 스텝의 배열 위치. healed는 검토를 기다리는 제안이 복구한 스텝 번호다. */
export function initialStep(status: Status, steps: readonly Pick<StepRecord, 'index' | 'status'>[], healed?: number): number {
  const last = Math.max(0, steps.length - 1);
  if (healed !== undefined) {
    const at = steps.findIndex((s) => s.index === healed);
    if (at >= 0) return at;
  }
  if (status === 'passed') return last;
  const failed = steps.findLastIndex((s) => s.status === 'error');
  return failed >= 0 ? failed : last;
}

// ── 결과 비교 ──
export interface Comparable {
  status: Status;
  steps: readonly StepRecord[];
  /** 저장된 기록을 읽을 수 없으면 null */
  diagnostics: readonly Diagnostic[] | null;
  durationMs: number;
  /** 세지 않은 과거 결과는 null. 0회와 다르다. */
  apiCount: number | null;
  executionMode: ExecutionMode;
  llmCalls: number;
  specHash: string | null;
  baseUrl: string;
}
/**
 * 값을 그대로 견주기 어려운 이유.
 * mode: AI와 캐시로 다르게 실행, heal: 한쪽에 자가복구 시간이 포함, spec: 케이스 내용이 다름, url: 환경 주소가 다름,
 * base_short/current_short: 그쪽이 앞 스텝에서 끝남, steps: 그 밖에 스텝 수가 다름, base_full/current_full: 진단이 한도까지 참
 */
export type ComparisonNote = 'mode' | 'heal' | 'spec' | 'url' | 'base_short' | 'current_short' | 'steps' | 'base_full' | 'current_full';
export interface ResultComparison {
  api: { baseline: number | null; current: number | null; surge: boolean };
  duration: { baseline: number; current: number };
  /** 어느 한쪽의 진단 기록을 읽을 수 없으면 null */
  errors: ErrorDiff | null;
  notes: ComparisonNote[];
}
export function compareResults(current: Comparable, baseline: Comparable): ResultComparison {
  const usedAi = (r: Comparable) => r.executionMode === 'ai';
  const healed = (r: Comparable) => !usedAi(r) && r.llmCalls > 0;
  const shorter = (a: Comparable, b: Comparable) => a.status !== 'passed' && a.steps.length < b.steps.length;
  const full = (r: Comparable) => (r.diagnostics?.length ?? 0) >= MAX_DIAGNOSTICS;
  const modeDiffers = usedAi(current) !== usedAi(baseline);
  const baseShort = shorter(baseline, current);
  const currentShort = shorter(current, baseline);
  const notes: [ComparisonNote, boolean][] = [
    ['mode', modeDiffers],
    ['heal', !modeDiffers && healed(current) !== healed(baseline)],
    ['spec', !!current.specHash && !!baseline.specHash && current.specHash !== baseline.specHash],
    ['url', current.baseUrl !== baseline.baseUrl],
    ['base_short', baseShort],
    ['current_short', currentShort],
    ['steps', !baseShort && !currentShort && current.steps.length !== baseline.steps.length],
    ['base_full', full(baseline)],
    ['current_full', full(current)],
  ];
  const { apiCount: now } = current;
  const { apiCount: before } = baseline;
  return {
    api: {
      baseline: before, current: now,
      // 실행 방식이 다르거나 기준이 도중에 끝났으면 늘어난 것이 당연할 수 있어 경고하지 않는다.
      surge: before !== null && now !== null && !modeDiffers && !baseShort && isApiSurge(before, now),
    },
    duration: { baseline: baseline.durationMs, current: current.durationMs },
    errors: current.diagnostics && baseline.diagnostics ? diffErrors(current.diagnostics, baseline.diagnostics) : null,
    notes: notes.flatMap(([note, on]) => (on ? [note] : [])),
  };
}
