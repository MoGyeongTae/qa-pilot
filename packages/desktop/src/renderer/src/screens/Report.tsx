import { useEffect, useState } from 'react';
import type { ComparisonView, Diagnostic, ResultDetail, RunView } from '../../../shared/api';
import { ChangeBadge, CompareBar, StepShots } from '../Compare';
import { HealReview } from '../HealReview';
import { StepList } from '../StepList';
import { api, useStore } from '../store';
import { ago, CHANGE, ENV_LABEL, Header, modeOf, seconds, STATUS, VIEWPORT_LABEL } from '../util';

const isNetwork = (d: Diagnostic) => d.kind === 'http' || d.kind === 'network' || d.kind === 'slow';
const isSoft = (d: Diagnostic) => d.kind === 'slow' || !d.firstParty;

/** fresh: 비교 기준에 없던 오류인지. 비교하지 않았거나 비교 대상이 아니면 undefined. */
function LogLine({ d, fresh }: { d: Diagnostic; fresh: boolean | undefined }) {
  return (
    <div className="mb-2">
      <div className={`rounded-[5px] px-2 py-[5px] break-all ${isSoft(d) ? 'bg-warn-soft text-warn' : 'bg-err-soft text-err'}`}>
        {fresh !== undefined && <span className={`badge mr-1.5 font-sans ${fresh ? 'b-alert' : 'b-plain text-fg'}`}>{fresh ? '새 오류' : '기존 오류'}</span>}
        <span className="mr-1.5 font-semibold">Step {d.stepIndex}</span>{d.message}{d.kind === 'http' && d.durationMs !== undefined && ` (${d.durationMs}ms)`}{!d.firstParty && ' · 제3자'}
      </div>
      {d.requestBody && <div className="px-2 break-all text-dim">Request: {d.requestBody}</div>}
      {d.responseBody && <div className="px-2 break-all text-dim">Response: {d.responseBody}</div>}
      {d.location && <div className="px-2 break-all text-dim">위치: {d.location}</div>}
    </div>
  );
}

function Detail({ result, run, comparison }: { result: ResultDetail; run: RunView; comparison: ComparisonView | null }) {
  const { openResult, openSite } = useStore();
  const [tab, setTab] = useState<'network' | 'console' | 'steps' | 'replay'>('network');
  const [index, setIndex] = useState(result.initialStep);
  const step = result.steps[index];
  const network = result.diagnostics.filter(isNetwork);
  const consoles = result.diagnostics.filter((d) => !isNetwork(d));
  const errorsAt = (n: number) => result.diagnostics.filter((d) => d.stepIndex === n && !isSoft(d)).length;
  const errors = comparison?.baseline?.errors;
  const fresh = new Set(errors?.fresh.map((i) => result.diagnostics[i]));
  const freshIn = (list: Diagnostic[]) => { const n = list.filter((d) => fresh.has(d)).length; return n > 0 && <span className="text-err"> · 새 오류 {n}건</span>; };
  const change = comparison?.changes[result.id];
  const st = STATUS[result.status];
  const cached = result.executionMode !== 'ai';
  const free = cached && result.llmCalls === 0;
  const mode = modeOf(result.executionMode, !free);
  const current = step ? result.diagnostics.find((d) => d.stepIndex === step.index && !isSoft(d)) : undefined;
  const replay = JSON.stringify(result.steps.map(({ action }) => ({ action: action.type, ...(action.locator ? { locator: action.locator } : {}), ...(action.value !== undefined ? { value: action.value } : {}) })), null, 2);

  return (
    <>
      <Header title={`실행 리포트 · ${result.caseCode} ${st.label}`}
        sub={`${run.siteName} (${ENV_LABEL[run.envKind]} · ${VIEWPORT_LABEL[result.viewport]}) · ${ago(result.startedAt)} · 소요 ${seconds(result.durationMs)} · 콘솔 ${consoles.length}건 · 네트워크 ${network.length}건`}>
        <span className={`badge ${st.cls}`}>{st.label}</span>
        <ChangeBadge change={change} />
        <span className={`badge ${mode.cls}`} title={free ? '저장된 스텝으로 실행해 AI를 호출하지 않았습니다.' : `${run.model} · 입력 ${result.inputTokens.toLocaleString()} / 출력 ${result.outputTokens.toLocaleString()} 토큰`}>
          {mode.label} ({result.steps.length}스텝{!free && ` · LLM ${result.llmCalls}회`})
        </span>
        <button className="btn btn-sm" onClick={() => void openSite(run.siteId)}>← 케이스 목록</button>
      </Header>
      {comparison && <CompareBar result={result} comparison={comparison} />}
      {run.results.length > 1 && (
        <div className="mb-3 flex flex-wrap gap-1.5" aria-label="이 실행의 다른 결과">
          {run.results.map((r) => {
            const c = comparison?.changes[r.id];
            return <button key={r.id} title={r.caseTitle} aria-current={r.id === result.id} className={`badge ${c === 'new_failure' ? CHANGE[c].cls : STATUS[r.status].cls} ${r.id === result.id ? 'ring-2 ring-info' : ''}`} onClick={() => void openResult(r.id)}>
              {r.caseCode}{run.results.some((x) => x.viewport !== r.viewport) && (r.viewport === 'pc' ? ' PC' : ' 모바일')} {STATUS[r.status].label}{c && ` · ${CHANGE[c].label}`}
            </button>;
          })}
        </div>
      )}
      <p className="mb-3 text-xs select-text"><b>검증 내용:</b> {result.caseTitle}</p>
      {result.damaged && <p className="mb-3 text-xs">저장된 기록 일부를 읽을 수 없어 그 부분을 빼고 보여 줍니다.</p>}

      {result.heals.length > 0 && (
        <HealReview caseId={result.caseId} viewport={result.viewport} pending={result.healPending} steps={result.steps.map((s) => s.index)} onShow={(n) => setIndex(result.steps.findIndex((s) => s.index === n))}
          heal={{ resultId: result.id, runId: result.runId, envKind: run.envKind, createdAt: result.startedAt, items: result.heals }} />
      )}
      <div className="mb-3 grid grid-cols-[230px_minmax(0,1fr)] items-start gap-3">
        <ol className="overflow-hidden rounded-lg border border-line" aria-label="스텝 타임라인">
          {result.steps.length === 0 && <li className="p-3 text-xs text-dim">기록된 스텝이 없습니다.</li>}
          {result.steps.map((s, i) => {
            const errs = errorsAt(s.index);
            return (
              <li key={s.index} className="border-b border-line last:border-b-0">
                <button aria-current={i === index} className={`flex w-full items-start gap-2 px-2.5 py-[9px] text-left text-xs ${i === index ? 'bg-info-soft font-semibold' : 'hover:bg-hover'}`} onClick={() => setIndex(i)}>
                  <span>{s.status === 'error' ? '❌' : errs ? '⚠️' : '✅'}</span>
                  <span className="min-w-0"><span className="block break-words">{s.index}. {s.title}</span>
                    <span className="mt-0.5 block text-[10px] font-normal text-dim">{s.action.type} · {seconds(s.durationMs)}{errs > 0 && ` · 에러 ${errs}건`}</span></span>
                </button>
              </li>
            );
          })}
        </ol>
        <div className="card flex flex-col gap-2.5 p-3.5">
          <div className="flex items-center justify-between"><strong className="text-xs">{step ? `Step ${step.index} 스크린샷 · ${step.title}` : '스크린샷'}</strong><span className="text-[11px] text-dim">{VIEWPORT_LABEL[result.viewport]} · 자동 캡처</span></div>
          {step && (
            <StepShots result={result} index={index} baseline={comparison?.baseline ?? null}
              state={<span className={`max-w-[50%] shrink-0 truncate font-semibold ${current || step.status === 'error' ? 'text-err' : 'text-ok'}`}>{current ? current.message : step.status === 'error' ? (cached && result.status === 'blocked' ? st.label : '실패') : '정상'}</span>} />
          )}
          {step?.error && step.error !== result.summary && <div className="text-[11px] text-err select-text">{step.error}</div>}
          <div className="text-[11px] text-dim select-text"><strong>{cached ? '실행 요약' : 'AI 요약'}:</strong> {result.summary}</div>
          {result.cacheNote && <div className="text-[11px] select-text"><strong>캐시 미저장:</strong> {result.cacheNote}</div>}
        </div>
      </div>

      <div className="overflow-hidden rounded-lg border border-line">
        <div role="tablist" className="flex border-b border-line bg-titlebar">
          {([['network', <>Network 오류 ({network.length}){freshIn(network)}</>], ['console', <>Console 에러 ({consoles.length}){freshIn(consoles)}</>], ['steps', `실행 스텝 (${result.steps.length})`], ['replay', '재현 스텝 (JSON)']] as const).map(([k, label]) => (
            <button key={k} role="tab" aria-selected={tab === k} className={`border-b-2 px-3 py-[7px] text-[11px] font-semibold ${tab === k ? 'border-info bg-canvas' : 'border-transparent text-dim'}`} onClick={() => setTab(k)}>{label}</button>
          ))}
        </div>
        <div role="tabpanel" className="px-3 py-2.5 font-mono text-[11px] select-text">
          {tab === 'replay' ? <pre className="font-mono whitespace-pre-wrap">{replay}</pre>
            : tab === 'steps' ? <StepList items={result.steps.map((s) => ({ title: s.title, action: s.action.type, target: s.action.locator ?? null, value: s.action.value ?? null, ...(s.error ? { error: s.error } : {}) }))} />
            : (tab === 'network' ? network : consoles).map((d, i) => <LogLine key={i} d={d} fresh={errors && d.kind !== 'slow' ? fresh.has(d) : undefined} />)}
          {tab === 'network' && !network.length && <div className="rounded-[5px] bg-ok-soft px-2 py-[5px] text-ok">수집된 네트워크 오류가 없습니다.</div>}
          {tab === 'console' && !consoles.length && <div className="rounded-[5px] bg-ok-soft px-2 py-[5px] text-ok">수집된 콘솔 에러가 없습니다.</div>}
        </div>
      </div>
    </>
  );
}

export function Report() {
  const { result, resultRun, comparison, app, openResult } = useStore();
  const [runs, setRuns] = useState<RunView[]>([]);
  useEffect(() => { void api.listRuns().then(setRuns).catch(() => {}); }, [app?.latestResultId, result?.id]);
  return (
    <>
      {result && resultRun ? <Detail key={`${result.id}-${result.status === 'running'}`} result={result} run={resultRun} comparison={comparison} /> : <Header title="실행 리포트" sub="실행 기록을 선택해 주세요." />}
      <h2 className="mt-5 mb-2 text-xs font-bold">실행 기록</h2>
      {runs.length === 0 && <div className="card p-5 text-center text-xs text-dim">아직 실행 기록이 없습니다.</div>}
      <ul>
        {runs.map((r) => {
          const passed = r.results.filter((x) => x.status === 'passed').length;
          const target = r.results.find((x) => x.status !== 'passed') ?? r.results[0];
          return (
            <li key={r.id}>
              <button disabled={!target} className={`mb-1 flex w-full items-center justify-between rounded-md border border-line px-3 py-2 text-left text-xs hover:bg-hover ${resultRun?.id === r.id ? 'bg-info-soft' : ''}`} onClick={() => target && void openResult(target.id)}>
                <span>{r.siteName} <span className="text-dim">· {ENV_LABEL[r.envKind]} · {new Date(r.startedAt).toLocaleString('ko-KR')}{r.status === 'cancelled' && ' · 중단됨'}</span></span>
                <span className={`badge ${r.results.length && passed === r.results.length ? 'b-ok' : 'b-err'}`}>{passed}/{r.results.length} 통과</span>
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}
