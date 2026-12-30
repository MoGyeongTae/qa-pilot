import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react';
import { ENV_LABEL, type EnvView, type ExecutionMode, type ResultStatus, type SessionStatus, type StatusChange } from '../../../shared/api';

/**
 * 배지는 세 계층이고 모양이 서로 다르다. 화면에서 클래스를 직접 조합하지 말고 여기 있는 것을 쓴다.
 * 1. 판정 결과(ResultBadge): 둥근 채움  2. 실행 방식(ModeTag): 각진 테두리  3. 직전 대비 변화(ChangeTag·Delta): 왼쪽 굵은 선이 있는 사각
 */
type Props = Omit<HTMLAttributes<HTMLElement> & ButtonHTMLAttributes<HTMLElement>, 'className'> & { children?: ReactNode };
/** onClick을 주면 버튼이 된다. */
const make = (cls: string, { onClick, ...rest }: Props) => (onClick ? <button type="button" className={`${cls} hover:underline`} onClick={onClick} {...rest} /> : <span className={cls} {...rest} />);

export type Tone = 'ok' | 'err' | 'warn' | 'info' | 'muted';
export const STATUS: Record<ResultStatus, { label: string; tone: Tone }> = {
  running: { label: '실행 중', tone: 'info' }, passed: { label: '통과', tone: 'ok' }, failed: { label: '실패', tone: 'err' },
  blocked: { label: '검증 불가', tone: 'warn' }, error: { label: '오류', tone: 'err' }, max_steps: { label: '스텝 초과', tone: 'warn' },
  timeout: { label: '시간 초과', tone: 'warn' }, cancelled: { label: '취소됨', tone: 'muted' },
};
export const Pill = ({ tone, ...p }: Props & { tone: Tone }) => make(`badge b-${tone}`, p);
export const ResultBadge = ({ status, children = STATUS[status].label, ...p }: Props & { status: ResultStatus }) => <Pill tone={STATUS[status].tone} {...p}>{children}</Pill>;
/** 판정이 아닌 상태(세션, 환경 등). 판정과 헷갈리지 않도록 채우지 않는다. */
export const InfoBadge = (p: Props) => <Pill tone="muted" {...p} />;

/**
 * 로그인 세션의 상태. 환경이 여럿이면 가장 먼저 손봐야 할 것 하나를 보인다. 문제는 색 말고도 ⚠와 글자로 구분한다.
 * labels는 상태마다 보일 말이다. children에는 배지 안에 넣을 버튼을 준다.
 */
export function SessionBadge({ envs, labels, children }: { envs: EnvView[]; labels: Record<SessionStatus, string>; children?: ReactNode }) {
  const status = (['damaged', 'unavailable', 'ready'] as const).find((s) => envs.some((e) => e.sessionStatus === s)) ?? 'none';
  const title = envs.filter((e) => e.sessionStatus !== 'none').map((e) => `${ENV_LABEL[e.kind]}: ${[e.sessionAt && new Date(e.sessionAt).toLocaleString('ko-KR'), e.sessionNote].filter(Boolean).join(' · ')}`).join('\n');
  return <Pill tone={status === 'damaged' ? 'warn' : 'muted'} {...(title ? { title } : {})}>{labels[status]}{children}</Pill>;
}

/** 실행 방식 표시. AI가 쓴 비용이 있었는지를 뜻한다. 캐시로 실행했어도 자가복구로 AI를 불렀으면 0토큰이 아니다. */
const MODE = {
  ai: { label: 'AI 실행', cls: '' }, cached: { label: '캐시 0토큰', cls: 't-cache' }, 'self-healed': { label: '자가복구', cls: 't-heal' }, tried: { label: '캐시 + AI 복구 시도', cls: 't-warn' },
} satisfies Record<ExecutionMode | 'tried', { label: string; cls: string }>;
const modeOf = (mode: ExecutionMode, usedAi: boolean) => MODE[mode === 'cached' && usedAi ? 'tried' : mode];
export const modeLabel = (r: { executionMode: ExecutionMode; llmCalls: number }) => modeOf(r.executionMode, r.llmCalls > 0).label;
export const ModeTag = ({ mode, usedAi, children, ...p }: Props & { mode: ExecutionMode; usedAi: boolean }) => { const m = modeOf(mode, usedAi); return make(`tag ${m.cls}`, { ...p, children: children ?? m.label }); };
export const PlainTag = (p: Props) => make('tag', p);
/** 케이스에 등록한 예상 오류 규칙 */
export const RuleTag = ({ damaged, ...p }: Props & { damaged?: boolean }) => make(`tag ${damaged ? 't-warn' : ''}`, p);
/** 리포트의 오류가 실행할 때의 예상 오류 규칙에 맞았다는 표시. met은 필수 규칙을 채운 것이다. */
export const ExpectedTag = ({ met }: { met: boolean }) => make(`tag ${met ? 't-ok' : ''}`, { children: met ? '✓ 필수 충족' : '예상 오류' });
/** 사람이 수락하거나 거절해야 하는 복구 제안. 끝난 자가복구와 달리 점선이고 배경이 있다. */
export const ReviewTag = ({ children = '복구 검토 필요', ...p }: Props) => make('tag t-review', { ...p, children });

/** 직전 결과와 비교한 상태 변화. 자가복구와 헷갈리지 않도록 '복구'라는 말을 쓰지 않는다. */
export const CHANGE: Record<StatusChange, { label: string; tone: DeltaTone; hint: string }> = {
  new_failure: { label: '신규 실패', tone: 'alert', hint: '비교 기준에서는 통과했지만 이번에는 통과하지 못했습니다.' },
  now_passing: { label: '통과 전환', tone: 'ok', hint: '비교 기준에서는 통과하지 못했지만 이번에는 통과했습니다.' },
  still_failing: { label: '지속 실패', tone: 'warn', hint: '비교 기준과 이번 모두 통과하지 못했습니다.' },
  first: { label: '신규', tone: 'info', hint: '이 환경·화면 크기에서 처음 완료한 결과입니다.' },
  no_target: { label: '비교 대상 없음', tone: 'plain', hint: '비교 기준에서 이 케이스의 결과를 찾을 수 없습니다.' },
};
type DeltaTone = 'alert' | 'ok' | 'warn' | 'info' | 'plain';
/** 기준과의 차이를 나타내는 값. alert는 신규 실패와 새 오류에만 쓴다. */
export const Delta = ({ tone, ...p }: Props & { tone: DeltaTone }) => make(`delta d-${tone}`, p);
export const ChangeTag = ({ change, count, ...p }: Props & { change: StatusChange; count?: number }) => (
  <Delta tone={CHANGE[change].tone} title={CHANGE[change].hint} {...p}>{CHANGE[change].label}{count !== undefined && ` ${count}`}</Delta>
);
/** 화면 위쪽의 건수. 0건은 강조하지 않는다. */
export function ChangeSummary({ changes, kinds }: { changes: (StatusChange | null | undefined)[]; kinds: StatusChange[] }) {
  return (
    <span className="flex flex-wrap items-center gap-1.5" role="group" aria-label="상태 변화 요약">
      {kinds.map((kind) => { const n = changes.filter((c) => c === kind).length; return <Delta key={kind} tone={n ? CHANGE[kind].tone : 'plain'}>{CHANGE[kind].label} {n}건</Delta>; })}
    </span>
  );
}
