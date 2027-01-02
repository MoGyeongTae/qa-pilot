import { useEffect, useRef, useState, type ReactNode } from 'react';
import { isFreeCacheResult, matchesFilter, type ComparisonView, type Diagnostic, type ErrorVerdict, type ResultDetail, type ResultFilter, type ResultRow, type RunView } from '../../../shared/api';
import { ChangeTag, ChaosTag, ContextTags, Delta, ExpectedTag, ModeTag, Pill, ResultBadge, ReviewTag, STATUS } from '../components/Badges';
import { ChaosBanner, ChaosCard } from '../components/ChaosReport';
import { BaselinePicker, ResultLanes, StepShots } from '../components/Compare';
import { HealReview } from '../components/HealReview';
import { StepList } from '../components/StepList';
import { api, runListKey, useStore } from '../store';
import { ago, formatDateTime, Header, seconds, VIEWPORT_LABEL, VIEWPORT_SHORT } from '../util';

const isNetwork = (d: Diagnostic) => d.kind === 'http' || d.kind === 'network' || d.kind === 'slow';
const isSoft = (d: Diagnostic) => d.kind === 'slow' || !d.firstParty || !!d.expected || !!d.exempt;
const EXEMPT: Record<NonNullable<Diagnostic['exempt']>, string> = { browser_message: '브라우저가 남긴 문구 · 판정 제외', auto_request: '브라우저 자동 요청 · 판정 제외', chaos_injected: '공격이 주입한 응답 · 판정 제외' };

/** fresh: 비교 기준에 없던 오류인지. 비교하지 않았거나 비교 대상이 아니면 undefined. */
function LogLine({ d, fresh, action }: { d: Diagnostic; fresh: boolean | undefined; action: ReactNode }) {
  return (
    <div className="mb-2">
      <div className="flex items-start gap-2">
        <div className={`min-w-0 flex-1 rounded-[5px] px-2 py-[5px] break-all ${d.expected ? 'bg-hover' : isSoft(d) ? 'bg-warn-soft text-warn' : 'bg-err-soft text-err'}`}>
          {d.expected && <span className="mr-1.5 font-sans"><ExpectedTag met={!!d.required} /></span>}
          {fresh !== undefined && <span className="mr-1.5 font-sans"><Delta tone={fresh ? 'alert' : 'plain'}>{fresh ? '새 오류' : '기존 오류'}</Delta></span>}
          <span className="mr-1.5 font-semibold">Step {d.stepIndex}</span>{d.message}{d.kind === 'http' && d.durationMs !== undefined && ` (${d.durationMs}ms)`}{!d.firstParty && ' · 제3자'}{d.exempt && ` · ${EXEMPT[d.exempt]}`}
        </div>
        {action}
      </div>
      {d.requestBody && <div className="px-2 break-all text-dim">Request: {d.requestBody}</div>}
      {d.responseBody && <div className="px-2 break-all text-dim">Response: {d.responseBody}</div>}
      {d.location && <div className="px-2 break-all text-dim">위치: {d.location}</div>}
    </div>
  );
}

/** 이 오류를 예상 오류로 등록하는 버튼. 이미 지금 규칙에 있으면 그렇다고 알린다. */
function ExpectButton({ result, index }: { result: ResultDetail; index: number }) {
  const running = useStore((s) => s.run !== null);
  const expectError = useStore((s) => s.expectError);
  const [busy, setBusy] = useState(false);
  const d = result.diagnostics[index]!;
  if (result.chaos || result.caseId === null || d.expected || d.exempt || !d.firstParty || d.kind === 'slow' || d.kind === 'network') return null;
  if (result.registered.includes(index)) return <span className="shrink-0 py-[5px] font-sans" title="다시 실행하면 적용됩니다.">✓ 예상 오류로 등록됨</span>;
  return (
    <button type="button" className="btn btn-sm shrink-0 font-sans" aria-label={`예상 오류로 추가: ${d.message}`} disabled={running || busy} title={running ? '실행이 끝난 뒤 추가할 수 있습니다.' : '이 오류가 나도 실패로 보지 않도록 케이스에 등록합니다.'}
      onClick={() => { setBusy(true); void expectError(index).finally(() => setBusy(false)); }}>예상 오류로 추가</button>
  );
}

/** 화면 검증은 통과했지만 오류 기준으로 실패한 이유 */
function VerdictNote({ verdict }: { verdict: ErrorVerdict }) {
  return (
    <section aria-label="실패 사유" className="card mb-3 border-err p-3 text-xs break-words select-text">
      {verdict.unexpected > 0 && (
        <>
          <strong className="text-err">예상하지 않은 오류 {verdict.unexpected}건이 나서 실패로 처리했습니다.</strong>
          <ul className="my-1 list-disc pl-4 font-mono text-[11px] break-all">{verdict.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
          <p className="text-[11px]">이 케이스에서 나는 것이 정상이면 아래 오류 목록에서 <b>예상 오류로 추가</b>를 누르세요. 모든 케이스의 기준은 <b>설정 → 오류 판정 기준</b>에서 바꿉니다.</p>
        </>
      )}
      {verdict.missing.length > 0 && (
        <div className={verdict.unexpected ? 'mt-2.5' : ''}>
          <strong className="text-err">꼭 나야 하는 오류가 나지 않아 실패로 처리했습니다.</strong>
          <ul className="mt-1 list-disc pl-4 font-mono text-[11px] break-all">{verdict.missing.map((r) => <li key={r}>필수 예상 오류 미발생: {r}</li>)}</ul>
        </div>
      )}
    </section>
  );
}

const FILTERS: [ResultFilter, string][] = [['all', '전체'], ['failed', '실패 · 신규 실패'], ['healed', '자가복구 · 검토'], ['now_passing', '통과 전환']];

/** 이 실행의 결과(케이스 × 화면 크기) 목록 */
function CaseList({ rows, currentId, mixed, roles, comparison }: { rows: ResultRow[]; currentId: number; mixed: boolean; /** 세션이 여럿인 실행인지 */ roles: boolean; comparison: ComparisonView | null }) {
  const openResult = useStore((s) => s.openResult);
  const list = useRef<HTMLUListElement>(null);
  // 케이스가 많아도 고른 케이스가 목록 안에서 보이게 한다. 화면 전체는 움직이지 않는다.
  useEffect(() => {
    const box = list.current;
    const row = box?.querySelector<HTMLElement>('[aria-current=true]')?.parentElement;
    if (!box || !row) return;
    if (row.offsetTop < box.scrollTop || row.offsetTop + row.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = row.offsetTop - (box.clientHeight - row.offsetHeight) / 2;
  }, [currentId, rows.length]);
  return (
    <ul ref={list} aria-label="이 실행의 케이스" className="card sticky top-0 max-h-[calc(100vh-240px)] overflow-y-auto">
      {rows.map((r) => {
        const change = comparison?.changes[r.id];
        const on = r.id === currentId;
        return (
          <li key={r.id} className="border-b border-line last:border-b-0">
            <button aria-current={on} title={r.caseTitle} className={`block w-full border-l-[3px] px-2.5 py-2 text-left text-xs -outline-offset-2 ${on ? 'border-l-info bg-canvas inset-ring inset-ring-info' : 'border-l-transparent hover:border-l-line'}`} onClick={() => void openResult(r.id, 'case')}>
              <span className="flex items-center justify-between gap-1.5"><strong className="font-mono">{r.caseCode}{mixed && ` ${VIEWPORT_SHORT[r.viewport]}`}</strong><ResultBadge status={r.status} /></span>
              <span className="mt-0.5 line-clamp-2 break-words">{r.caseTitle}</span>
              {roles && <span className="mt-1 block"><ContextTags session={{ ...r.session, memo: null }} headerNames={r.headerNames} /></span>}
              <span className="mt-1 flex flex-wrap gap-1"><ModeTag mode={r.executionMode} usedAi={r.llmCalls > 0} />{change && <ChangeTag change={change} />}{r.healPending && <ReviewTag>검토 필요</ReviewTag>}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function Detail({ result, run, comparison, wide }: { result: ResultDetail; run: RunView; comparison: ComparisonView | null; /** 케이스 목록이 없어 넓게 쓸 수 있는지 */ wide: boolean }) {
  const [tab, setTab] = useState<'network' | 'console' | 'steps' | 'replay'>('network');
  const [index, setIndex] = useState(result.initialStep);
  const step = result.steps[index];
  const network = result.diagnostics.filter(isNetwork);
  const consoles = result.diagnostics.filter((d) => !isNetwork(d));
  /** 비교하지 않는 기록이면 undefined */
  const freshness = (d: Diagnostic) => (errors && d.kind !== 'slow' && !d.expected && !d.exempt ? fresh.has(d) : undefined);
  const errorsAt = (n: number) => result.diagnostics.filter((d) => d.stepIndex === n && !isSoft(d)).length;
  const errors = comparison?.baseline?.errors;
  const fresh = new Set(errors?.fresh.map((i) => result.diagnostics[i]));
  const freshIn = (list: Diagnostic[]) => { const n = list.filter((d) => fresh.has(d)).length; return n > 0 && <span className="text-err"> · 새 오류 {n}건</span>; };
  const cached = result.executionMode !== 'ai';
  const current = step ? result.diagnostics.find((d) => d.stepIndex === step.index && !isSoft(d)) : undefined;
  const replay = JSON.stringify(result.steps.map(({ action }) => ({ action: action.type, ...(action.locator ? { locator: action.locator } : {}), ...(action.value !== undefined ? { value: action.value } : {}) })), null, 2);

  return (
    <>
      <h2 className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 text-[13px] font-bold select-text"><span className="min-w-0 break-words">{result.caseCode} · {result.caseTitle}</span><span className="text-[11px] font-normal">{ago(result.startedAt)} 실행</span></h2>
      <div className="mb-2"><ContextTags env={run.envName} session={result.session} headerNames={result.headerNames} /></div>
      <p className="mb-2 text-[11px] break-words select-text">인증 헤더: {result.headerNames === null ? '기록 없음' : result.headerNames.length ? <span className="font-mono break-all">{result.headerNames.join(', ')}</span> : '없음'}</p>
      <div className="mb-3"><ResultLanes result={result} run={run} comparison={comparison} /></div>
      {result.chaos && <ChaosCard result={result} chaos={result.chaos} />}
      {result.errorVerdict && <VerdictNote verdict={result.errorVerdict} />}
      {result.damaged && <p className="mb-3 text-xs">저장된 기록 일부를 읽을 수 없어 그 부분을 빼고 보여 줍니다.</p>}

      {result.heals.length > 0 && (
        <HealReview caseId={result.caseId} viewport={result.viewport} pending={result.healPending} steps={result.steps.map((s) => s.index)} onShow={(n) => setIndex(result.steps.findIndex((s) => s.index === n))}
          heal={{ resultId: result.id, runId: result.runId, envName: run.envName, createdAt: result.startedAt, items: result.heals }} />
      )}
      <div className={`mb-3 grid items-start gap-3 ${wide ? 'grid-cols-[230px_minmax(0,1fr)]' : 'min-[1180px]:grid-cols-[190px_minmax(0,1fr)]'}`}>
        <ol className={`rounded-lg border border-line ${wide ? 'overflow-hidden' : 'max-h-[176px] overflow-y-auto min-[1180px]:max-h-none min-[1180px]:overflow-hidden'}`} aria-label="스텝 타임라인">
          {result.steps.length === 0 && <li className="p-3 text-xs text-dim">기록된 스텝이 없습니다.</li>}
          {result.steps.map((s, i) => {
            const errs = errorsAt(s.index);
            return (
              <li key={s.index} className="border-b border-line last:border-b-0">
                <button aria-current={i === index} className={`flex w-full items-start gap-2 -outline-offset-2 px-2.5 py-[9px] text-left text-xs ${i === index ? 'bg-info-soft font-semibold' : 'hover:bg-hover'}`} onClick={() => setIndex(i)}>
                  <span>{s.status === 'error' ? '❌' : errs ? '⚠️' : '✅'}</span>
                  <span className="min-w-0"><span className="block break-words">{s.index}. {s.title}</span>
                    <span className="mt-0.5 block text-[10px] font-normal text-dim">{s.action.type} · {seconds(s.durationMs)}{errs > 0 && ` · 에러 ${errs}건`}</span></span>
                </button>
              </li>
            );
          })}
        </ol>
        <div className="card flex min-w-0 flex-col gap-2.5 p-3.5">
          <div className="flex items-center justify-between gap-3"><strong className="min-w-0 text-xs break-words">{step ? `Step ${step.index} 스크린샷 · ${step.title}` : '스크린샷'}</strong><span className="shrink-0 text-[11px] text-dim">자동 캡처</span></div>
          {step && (
            <StepShots result={result} index={index} baseline={comparison?.baseline ?? null}
              state={<span className={`max-w-[50%] shrink-0 truncate font-semibold ${current || step.status === 'error' ? 'text-err' : 'text-ok'}`}>{current ? current.message : step.status === 'error' ? (cached && result.status === 'blocked' ? STATUS.blocked.label : '실패') : '정상'}</span>} />
          )}
          {step?.error && step.error !== result.summary && <div className="text-[11px] text-err select-text">{step.error}</div>}
          <div className="text-[11px] text-dim select-text"><strong>{cached ? '실행 요약' : 'AI 요약'}:</strong> {result.summary}</div>
          {result.cacheNote && <div className="text-[11px] select-text"><strong>캐시 미저장:</strong> {result.cacheNote}</div>}
        </div>
      </div>

      <div className="overflow-hidden rounded-lg border border-line">
        <div role="tablist" className="flex flex-wrap border-b border-line bg-titlebar">
          {([['network', <>Network 오류 ({network.length}){freshIn(network)}</>], ['console', <>Console 에러 ({consoles.length}){freshIn(consoles)}</>], ['steps', `실행 스텝 (${result.steps.length})`], ['replay', '재현 스텝 (JSON)']] as const).map(([k, label]) => (
            <button key={k} role="tab" aria-selected={tab === k} className={`border-b-2 px-3 py-[7px] text-[11px] font-semibold ${tab === k ? 'border-info bg-canvas' : 'border-transparent text-dim'}`} onClick={() => setTab(k)}>{label}</button>
          ))}
        </div>
        <div role="tabpanel" className="px-3 py-2.5 font-mono text-[11px] select-text">
          {tab === 'replay' ? <pre className="font-mono whitespace-pre-wrap">{replay}</pre>
            : tab === 'steps' ? <StepList items={result.steps.map((s) => ({ title: s.title, action: s.action.type, target: s.action.locator ?? null, value: s.action.value ?? null, ...(s.error ? { error: s.error } : {}) }))} />
            : (tab === 'network' ? network : consoles).map((d, i) => <LogLine key={i} d={d} fresh={freshness(d)} action={<ExpectButton result={result} index={result.diagnostics.indexOf(d)} />} />)}
          {tab === 'network' && !network.length && <div className="rounded-[5px] bg-ok-soft px-2 py-[5px] text-ok">수집된 네트워크 오류가 없습니다.</div>}
          {tab === 'console' && !consoles.length && <div className="rounded-[5px] bg-ok-soft px-2 py-[5px] text-ok">수집된 콘솔 에러가 없습니다.</div>}
        </div>
      </div>
    </>
  );
}

/** 실행 하나의 리포트: 필터와 비교 기준, 케이스 목록, 고른 케이스의 상세. */
function RunReport({ result, run, comparison }: { result: ResultDetail; run: RunView; comparison: ComparisonView | null }) {
  const filter = useStore((s) => s.filter);
  const openResult = useStore((s) => s.openResult);
  const openSite = useStore((s) => s.openSite);
  const matching = (f: ResultFilter) => run.results.filter((r) => matchesFilter(f, r, comparison?.changes[r.id]));
  const rows = matching(filter);
  // 필터나 비교 기준이 바뀌거나 실행이 진행되어 보고 있던 케이스가 빠지면 첫 번째로 맞는 케이스를 연다.
  const next = rows.some((r) => r.id === result.id) ? undefined : rows[0]?.id;
  // 여는 도중에 기준을 바꾸면 그 요청은 버려지므로 비교가 바뀌어도 다시 연다.
  useEffect(() => { if (next !== undefined) void openResult(next, 'filter'); }, [next, comparison, openResult]);
  const passed = run.results.filter((r) => r.status === 'passed').length;
  const free = run.results.filter((r) => isFreeCacheResult(r) && r.status !== 'running' && r.status !== 'cancelled').length;
  const single = run.results.length === 1;
  const sessions = [...new Map(run.results.map((r): [string, ResultRow] => [JSON.stringify(r.session), r])).values()];
  return (
    <>
      <Header title={<span className="min-w-0 break-words">실행 리포트 · {run.siteName}</span>}
        sub={`${formatDateTime(run.startedAt)} · ${passed}/${run.results.length} 통과 · 캐시 0토큰 ${free}건${run.status === 'running' ? ' · 실행 중' : run.status === 'cancelled' ? ' · 중단됨' : ''}`}>
        <button className="btn btn-sm" onClick={() => void openSite(run.siteId)}>← 케이스 목록</button>
      </Header>
      <div role="group" aria-label="이 실행의 환경과 세션" className="-mt-2 mb-3 flex flex-wrap items-center gap-1">
        {sessions.map((r, i) => <ContextTags key={i} {...(i === 0 ? { env: run.envName } : {})} session={r.session} headerNames={r.headerNames} />)}
      </div>
      {run.chaos && <ChaosBanner run={run} config={run.chaos.config} />}
      <section aria-label={run.chaos ? '필터' : '필터와 비교 기준'} className="card mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 p-2.5 text-xs">
        <div role="group" aria-label="케이스 필터" className="flex flex-wrap gap-1.5">
          {FILTERS.filter(([f]) => !run.chaos || f === 'all' || f === 'failed').map(([f, label]) => <button key={f} className="chip" aria-pressed={filter === f} onClick={() => useStore.setState({ filter: f })}>{run.chaos && f === 'failed' ? '통과하지 못함' : label} ({matching(f).length})</button>)}
        </div>
        {comparison && !run.chaos && <BaselinePicker comparison={comparison} />}
      </section>
      {rows.length === 0 ? (
        <div role="status" className="card p-8 text-center text-xs">
          <p className="mb-3">이 필터에 맞는 케이스가 없습니다.</p>
          <button className="btn btn-sm" onClick={() => useStore.setState({ filter: 'all' })}>전체 보기</button>
        </div>
      ) : (
        <div className={single ? '' : 'grid grid-cols-[190px_minmax(0,1fr)] items-start gap-3 min-[1180px]:grid-cols-[230px_minmax(0,1fr)]'}>
          {!single && <CaseList rows={rows} currentId={result.id} mixed={run.results.some((r) => r.viewport !== run.results[0]!.viewport)} roles={sessions.length > 1} comparison={comparison} />}
          <div className="min-w-0">
            {next === undefined ? <Detail key={`${result.id}-${result.status === 'running'}`} result={result} run={run} comparison={comparison} wide={single} /> : <p className="p-8 text-center text-xs">불러오는 중...</p>}
          </div>
        </div>
      )}
    </>
  );
}

export function Report() {
  const result = useStore((s) => s.result);
  const resultRun = useStore((s) => s.resultRun);
  const comparison = useStore((s) => s.comparison);
  const openResult = useStore((s) => s.openResult);
  const listKey = useStore(runListKey);
  const [runs, setRuns] = useState<RunView[]>([]);
  useEffect(() => {
    let current = true;
    api.listRuns().then((list) => { if (current) setRuns(list); }, () => {});
    return () => { current = false; };
  }, [listKey]);
  return (
    <>
      {result && resultRun ? <RunReport result={result} run={resultRun} comparison={comparison} /> : <Header title="실행 리포트" sub="실행 기록을 선택해 주세요." />}
      <h2 className="mt-5 mb-2 text-xs font-bold">실행 기록</h2>
      {runs.length === 0 && <div className="card p-5 text-center text-xs text-dim">아직 실행 기록이 없습니다.</div>}
      <ul>
        {runs.map((r) => {
          const passed = r.results.filter((x) => x.status === 'passed').length;
          const target = r.results.find((x) => x.status !== 'passed') ?? r.results[0];
          return (
            <li key={r.id}>
              <button disabled={!target} className={`mb-1 flex w-full items-center justify-between rounded-md border border-line px-3 py-2 text-left text-xs hover:bg-hover ${resultRun?.id === r.id ? 'bg-info-soft' : ''}`} onClick={() => target && void openResult(target.id)}>
                <span className="min-w-0 break-words">{r.siteName} <span className="text-dim">· {r.envName} · {formatDateTime(r.startedAt)}{r.status === 'cancelled' && ' · 중단됨'}</span></span>
                <span className="flex shrink-0 items-center gap-1.5">{r.chaos && <ChaosTag config={r.chaos.config} />}<Pill tone={r.results.length && passed === r.results.length ? 'ok' : 'err'}>{passed}/{r.results.length} 통과</Pill></span>
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}
