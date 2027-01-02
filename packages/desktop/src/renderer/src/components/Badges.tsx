import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react';
import { chaosLabel, GUEST, type CaseSession, type ChaosConfig, type ExecutionMode, type ResultStatus, type SessionState, type SessionStatus, type SessionTag, type SiteSummary, type StatusChange } from '../../../shared/api';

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

/** 로그인 세션의 상태. 문제는 색 말고도 기호와 글자로 구분한다. */
export const SESSION_LABEL: Record<SessionStatus, string> = { none: '미로그인', ready: '🔐 저장됨', expired: '⌛ 만료', damaged: '⚠ 세션 손상', unavailable: '⚠ 확인 불가' };
const HEADER_LABEL: Record<Exclude<SessionStatus, 'none' | 'ready'>, string> = { expired: '⌛ 헤더 만료', damaged: '⚠ 헤더 손상', unavailable: '⚠ 헤더 확인 불가' };
/** 인증 헤더의 상태. 없으면 null */
export const headerLabel = (s: Pick<SessionState, 'headersStatus' | 'headerNames'>): string | null => (s.headersStatus === 'none' ? null : s.headersStatus === 'ready' ? `헤더 ${s.headerNames.length}` : HEADER_LABEL[s.headersStatus]);
/** 로그인과 인증 헤더를 합친 상태. 문제가 헤더에만 있으면 헤더라고 알린다. */
export const stateLabel = (s: Pick<SessionState, 'status' | 'login' | 'headersStatus' | 'headerNames'>): string => (s.status === s.headersStatus && s.status !== s.login.status && s.status !== 'ready' ? headerLabel(s)! : SESSION_LABEL[s.status]);
export const SessionBadge = ({ state: s, ...p }: Props & { state: SessionState }) => <Pill tone={s.status === 'ready' || s.status === 'none' ? 'muted' : 'warn'} {...p}>{stateLabel(s)}</Pill>;
/** 사이트의 모든 환경과 프로필을 합친 세션 요약. 저장된 수와, 손봐야 하는 상태마다 그 수를 보인다. */
export function SessionSummary({ site }: { site: Pick<SiteSummary, 'envs' | 'profiles'> }) {
  const all = site.envs.flatMap((e) => e.sessions.map((s, i) => ({ status: s.status, name: `${e.name} · ${site.profiles[i]?.name ?? ''}` })));
  const of = (status: SessionStatus) => all.filter((s) => s.status === status);
  const names = (status: SessionStatus) => of(status).map((s) => s.name).join('\n');
  const problems = (['damaged', 'expired', 'unavailable'] as const).filter((s) => of(s).length);
  return (
    <>
      {of('ready').length ? <InfoBadge title={names('ready')}>🔐 저장됨 {of('ready').length}개</InfoBadge> : problems.length === 0 && <InfoBadge>저장된 세션 없음</InfoBadge>}
      {problems.map((s) => <Pill key={s} tone="warn" title={names(s)}>{SESSION_LABEL[s]} {of(s).length}개</Pill>)}
    </>
  );
}

/** 길면 잘리고, 전체는 title로 보인다. relative가 없으면 sr-only 글자가 스크롤 영역 밖에 놓여 문서가 길어진다. */
const CutTag = ({ what, text, warn }: { what: string; text: string; warn?: boolean }) => (
  <span className={`tag relative min-w-0 max-w-full ${warn ? 't-warn' : ''}`} title={`${what}: ${text}`}><span className="sr-only">{what} </span><span className="truncate">{text}</span></span>
);
/** 어떤 환경에서 어떤 세션으로 실행하는지. [환경] [세션 이름] [메모] 순서이고 메모와 인증 헤더의 수는 있을 때만 보인다. */
export function ContextTags({ env, session, headerNames, deleted }: { env?: string; session: SessionTag; headerNames?: string[] | null | undefined; deleted?: boolean }) {
  return (
    <span role="group" aria-label="환경과 세션" className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-1">
      {env !== undefined && <CutTag what="환경" text={env} />}
      <CutTag what="세션" warn={!!deleted} text={session.name === null ? '세션 기록 없음' : `${deleted ? '⚠' : session.key === GUEST ? '🔓' : '🔐'} ${session.name}`} />
      {session.memo && <CutTag what="메모" text={session.memo} />}
      {!!headerNames?.length && <span className="tag shrink-0" title={`인증 헤더: ${headerNames.join(', ')}`}>헤더 {headerNames.length}</span>}
    </span>
  );
}
/** 케이스에 따로 지정한 세션. 실행할 때 고른 세션을 쓰는 케이스에는 보이지 않는다. */
export function CaseSessionTag({ session: s }: { session: CaseSession }) {
  if (s.kind === 'current') return null;
  const [text, title] = s.kind === 'guest' ? ['🔓 비로그인', '항상 비로그인으로 실행합니다.']
    : s.kind === 'profile' ? [`🔐 ${s.name}`, `항상 '${s.name}' 세션으로 실행합니다.${s.memo && ` (${s.memo})`}`]
      : s.kind === 'deleted' ? ['⚠ 삭제된 세션', '세션을 다시 고를 때까지 실행하지 않습니다.'] : [`⚠ 세션 없음: ${s.name}`, `가져온 파일에 적힌 '${s.name}' 세션을 찾지 못했습니다. 다시 고를 때까지 실행하지 않습니다.`];
  return <span className={`tag relative max-w-[150px] ${s.kind === 'deleted' || s.kind === 'missing' ? 't-warn' : ''}`} title={title}><span className="sr-only">지정한 세션 </span><span className="truncate">{text}</span></span>;
}

/** 실행 방식 표시. AI가 쓴 비용이 있었는지를 뜻한다. 캐시로 실행했어도 자가복구로 AI를 불렀으면 0토큰이 아니다. */
const MODE = {
  ai: { label: 'AI 실행', cls: '' }, cached: { label: '캐시 0토큰', cls: 't-cache' }, 'self-healed': { label: '자가복구', cls: 't-heal' }, tried: { label: '캐시 + AI 복구 시도', cls: 't-warn' },
} satisfies Record<ExecutionMode | 'tried', { label: string; cls: string }>;
const modeOf = (mode: ExecutionMode, usedAi: boolean) => MODE[mode === 'cached' && usedAi ? 'tried' : mode];
export const modeLabel = (r: { executionMode: ExecutionMode; llmCalls: number }) => modeOf(r.executionMode, r.llmCalls > 0).label;
export const ModeTag = ({ mode, usedAi, children, ...p }: Props & { mode: ExecutionMode; usedAi: boolean }) => { const m = modeOf(mode, usedAi); return make(`tag ${m.cls}`, { ...p, children: children ?? m.label }); };
export const PlainTag = (p: Props) => make('tag', p);
/** 엣지케이스 공격으로 실행했다는 표시. 판정이 아니라 실행 방식이다. config가 null이면 저장된 설정을 읽을 수 없는 공격이다. */
export const ChaosTag = ({ config, ...p }: Props & { config: ChaosConfig | null }) => make('tag t-warn', { title: '엣지케이스 공격 · 회귀 비교와 집계에는 들어가지 않습니다.', ...p, children: `⚡ ${chaosLabel(config)}` });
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
  first: { label: '신규', tone: 'info', hint: '이 환경·세션·화면 크기에서 처음 완료한 결과입니다.' },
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
