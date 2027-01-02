import type { ReactNode } from 'react';
import { type ChaosReport, type ResolvedChaos, type ResultDetail, type RunView } from '../../../shared/api';
import { seconds } from '../util';
import { ChaosTag, InfoBadge } from './Badges';

const TARGET = { all_api: '모든 API', first_api: '케이스마다 처음 보낸 API 1건' };
const describe = (c: ResolvedChaos): string => (c.mode === 'double_click' ? `2차 클릭 간격 ${c.intervalMs}ms · 중복 확인 ${c.windowMs}ms` : `${c.mode === 'api_delay' ? `응답 지연 ${c.delayMs}ms` : `응답 코드 ${c.statusCode}`} · 대상: ${TARGET[c.target]}`);

/** 공격 실행의 리포트 맨 위에 보이는 요약 */
export function ChaosBanner({ run, config }: { run: RunView; config: ResolvedChaos | null }) {
  const applied = run.results.reduce((n, r) => n + (r.chaosApplied ?? 0), 0);
  const pressed = run.results.reduce((n, r) => n + (r.chaosPressed ?? 0), 0);
  return (
    <section aria-label="엣지케이스 공격 요약" className="card mb-3 border-warn px-3 py-2.5 text-xs break-words select-text">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1"><ChaosTag config={config} />{config && <span>{describe(config)}</span>}<span>{config?.mode === 'double_click' ? `두 번 누름 ${pressed}번 · 화면이 막음 ${applied - pressed}번` : `주입 ${applied}건`}</span></p>
      <p className="mt-1.5 text-[11px]">일부러 나쁜 상황을 만든 실행이라 <b>회귀 비교 기준, 대시보드 집계, 확정 캐시에 반영하지 않습니다.</b> 케이스 목록의 최근 결과도 그대로입니다.</p>
    </section>
  );
}

const VERDICT: Record<ChaosReport['verdict'], string> = { resilient: '버팀', defect: '결함 발견', not_applied: '공격할 대상 없음', unrelated: '공격과 관계없는 실패', inconclusive: '판정하지 못함' };
const FINDING: Record<ChaosReport['findings'][number]['kind'], string> = {
  duplicate_mutation: '중복 변경 요청', pageerror: '미처리 예외', http_5xx: '5xx 응답', blank_screen: '빈 화면', render_crash: '렌더링 중단', stuck_loading: '무한 로딩', step_failed: '스텝 완료 불가', timeout: '시간 초과',
};
const CLICK: Record<ChaosReport['clicks'][number]['outcome'], string> = {
  clicked: '한 번 더 눌렀습니다', disabled: '막음: 비활성화됨', removed: '막음: 버튼이 사라짐', covered: '막음: 가려졌거나 자리가 바뀜', dialog: '막음: 확인 창이 열림', navigated: '막음: 요청을 보내고 화면이 이동함', skipped: '공격으로 세지 않음',
};
const List = ({ title, total, shown, children }: { title: string; total: number; shown: number; children: ReactNode }) => (
  <div className="mt-2.5">
    <strong>{title} {total}건{shown < total && ` (${shown}건만 표시)`}</strong>
    <ul className="mt-1 list-disc pl-4 text-[11px] break-all">{children}</ul>
  </div>
);

/** 케이스 하나의 공격 진단 */
export function ChaosCard({ result, chaos: { config, report: r } }: { result: ResultDetail; chaos: NonNullable<ResultDetail['chaos']> }) {
  if (result.status === 'running') return null;
  const has = (...kinds: string[]) => r!.findings.some((f) => kinds.includes(f.kind));
  const checks: [string, boolean][] = !r || !config ? [] : [
    ...(config.mode === 'double_click' ? [['중복 변경 요청', has('duplicate_mutation')] as [string, boolean]] : []),
    ['미처리 예외', has('pageerror')],
    ...(config.mode === 'api_error' ? [] : [['5xx 응답', has('http_5xx')] as [string, boolean]]),
    ['빈 화면·렌더링 중단', has('blank_screen', 'render_crash')],
    ...(config.mode === 'double_click' ? [] : [['무한 로딩·시간 초과', has('stuck_loading', 'step_failed', 'timeout')] as [string, boolean]]),
  ];
  const judged = r?.verdict === 'resilient' || r?.verdict === 'defect';
  return (
    <section aria-label="엣지케이스 공격 진단" className={`card mb-3 p-3 text-xs break-words select-text ${r?.verdict === 'defect' ? 'border-err' : ''}`}>
      <div className="flex flex-wrap items-center gap-2"><strong>엣지케이스 공격 진단</strong><ChaosTag config={config} />{r && <InfoBadge>{VERDICT[r.verdict]}</InfoBadge>}</div>
      <p className="mt-1.5">{result.summary}</p>
      {!r ? <p className="mt-1.5 text-[11px]">이 케이스의 공격 진단 기록이 없거나 읽을 수 없습니다.</p> : (
        <>
          {judged && <ul aria-label="검사 항목" className="mt-2 flex flex-wrap gap-x-3.5 gap-y-1">{checks.map(([label, bad]) => <li key={label} className={bad ? 'font-semibold text-err' : ''}>{bad ? '✕' : '✓'} {label} {bad ? '있음' : '없음'}</li>)}</ul>}
          {r.findings.length > 0 && <List title="찾은 결함" total={r.findingCount} shown={r.findings.length}>{r.findings.map((f, i) => <li key={i}><b className="text-err">{FINDING[f.kind]}</b> · Step {f.stepIndex} · {f.message}</li>)}</List>}
          {r.duplicates.length > 0 && <List title="중복 전송" total={r.duplicateCount} shown={r.duplicates.length}>{r.duplicates.map((d, i) => <li key={i}>Step {d.stepIndex} · <span className="font-mono">{d.method} {d.path}</span> · {d.count}번 전송 · 클릭 간격 {d.intervalMs}ms</li>)}</List>}
          {r.clicks.length > 0 && <List title="클릭" total={r.clickCount} shown={r.clicks.length}>{r.clicks.map((c, i) => <li key={i}>Step {c.stepIndex} · {CLICK[c.outcome]}{c.intervalMs !== undefined && ` (${c.intervalMs}ms 뒤)`}{c.reason && ` · ${c.reason}`}</li>)}</List>}
          {r.requests.length > 0 && <List title={config?.mode === 'api_delay' ? '늦춘 API' : '오류를 돌려준 API'} total={r.applied} shown={r.requests.length}>{r.requests.map((q, i) => <li key={i}>Step {q.stepIndex} · <span className="font-mono">{q.method} {q.path}</span>{q.status !== undefined && ` · ${q.status}`}{q.injectedMs !== undefined && ` · 주입 ${q.injectedMs}ms · ${q.durationMs === undefined ? '응답을 다 받지 못함' : `실제 소요 ${seconds(q.durationMs)}`}`}</li>)}</List>}
          {config?.mode !== 'double_click' && r.applied > 0 && <p className="mt-2 text-[11px]">오류 안내로 보이는 화면: {r.errorNoticeDetected ? '있음' : '찾지 못함'} (참고용이며 판정에는 쓰지 않습니다)</p>}
          {r.notes.map((n) => <p key={n} className="mt-2 text-[11px]">참고: {n}</p>)}
        </>
      )}
    </section>
  );
}
