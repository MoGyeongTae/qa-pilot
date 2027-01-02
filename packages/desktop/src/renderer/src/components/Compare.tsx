import { useState, type ReactNode } from 'react';
import { isFreeCacheResult, shotUrl, type ComparisonView, type ResultDetail, type RunView } from '../../../shared/api';
import { ChangeSummary, ChangeTag, Delta, InfoBadge, ModeTag, modeLabel, ResultBadge, STATUS } from './Badges';
import { useStore } from '../store';
import { formatDateTime, seconds, VIEWPORT_LABEL } from '../util';

type Baseline = NonNullable<ComparisonView['baseline']>;
const signed = (n: number, text: string) => (n > 0 ? `+${text}` : n < 0 ? `-${text}` : '변화 없음');

function apiText({ baseline: b, current: c }: Baseline['api']): string {
  if (b !== null && c !== null) return `API ${b}회 → ${c}회 (${signed(c - b, String(Math.abs(c - b)))})`;
  if (c !== null) return `API ${c}회 · 비교 불가 (기준 실행에 횟수 기록이 없습니다)`;
  return `API 비교 불가 (${b === null ? '두 실행 모두' : '이번 실행에'} 횟수 기록이 없습니다)`;
}
/** 화면에 보이는 두 값의 차이와 증감이 어긋나지 않도록 반올림한 값으로 뺀다. */
function durationText({ baseline, current }: Baseline['duration']): string {
  const [b, c] = [Math.round(baseline / 100), Math.round(current / 100)];
  const s = (n: number) => `${(n / 10).toFixed(1)}s`;
  return `소요 ${s(b)} → ${s(c)} (${signed(c - b, s(Math.abs(c - b)))})`;
}

function notes(b: Baseline, result: ResultDetail): string[] {
  const count = `기준 ${b.stepCount}스텝, 이번 ${result.steps.length}스텝`;
  const text: Record<Baseline['notes'][number], string> = {
    mode: `실행 방식이 다릅니다 (${modeLabel(b)} → ${modeLabel(result)}). 동작 경로와 시간이 원래 다르므로 API 급증은 판단하지 않습니다.`,
    heal: '한쪽 실행의 소요 시간에 자가복구가 포함되어 있습니다.',
    spec: '기준 실행 뒤에 케이스 내용이 바뀌었습니다.',
    url: '환경 주소가 기준 실행 때와 다릅니다.',
    base_short: `기준 실행이 앞 스텝에서 끝났습니다 (${count}). 그 뒤 스텝에서 나온 새 오류와 늘어난 API 호출은 전부터 있던 것일 수 있습니다.`,
    current_short: `이번 실행이 앞 스텝에서 끝났습니다 (${count}). 줄어든 API 호출과 사라진 오류는 실행하지 않은 스텝 때문일 수 있습니다.`,
    steps: `스텝 수가 다릅니다 (${count}).`,
    base_full: '기준 실행의 진단이 한도(200건)까지 차서 잘렸습니다. 새 오류로 표시한 것이 전부터 있었을 수 있습니다.',
    current_full: '이번 실행의 진단이 한도(200건)까지 차서 잘렸습니다. 새 오류가 더 있을 수 있습니다.',
  };
  return [...b.notes.map((n) => text[n]), ...(b.errors ? [] : ['저장된 진단 기록을 읽을 수 없어 오류를 비교하지 못했습니다.'])];
}

/** 비교 기준 선택과 이 실행 전체의 건수. 통과 전환 건수는 필터 칩에 있다. */
export function BaselinePicker({ comparison: { runs, selectedRunId, changes } }: { comparison: ComparisonView }) {
  const setBaseline = useStore((s) => s.setBaseline);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <label className="flex min-w-0 items-center gap-2"><strong className="shrink-0">비교 기준</strong>
        <select className="input min-w-0 max-w-[330px]" value={selectedRunId ?? ''} onChange={(e) => void setBaseline(e.target.value ? Number(e.target.value) : null)}>
          <option value="">자동 (케이스별 직전 완료 결과)</option>
          {runs.map((r) => <option key={r.runId} value={r.runId}>{r.passed === r.total ? '✅ ' : ''}{formatDateTime(r.startedAt)} · {r.passed}/{r.total} {r.passed === r.total ? '전부 통과' : '통과'}{r.hasCase ? '' : ' · 이 케이스 없음'}</option>)}
        </select>
      </label>
      <ChangeSummary kinds={['new_failure', 'still_failing']} changes={Object.values(changes)} />
    </div>
  );
}

/** 비교할 결과가 없는 이유. 첫 실행이 아닌 경우를 구분해서 알린다. */
function whyNone(result: ResultDetail, selected: boolean): string {
  if (result.status === 'running') return '실행이 끝나면 비교합니다.';
  if (result.caseId === null) return '삭제된 케이스라 비교할 이전 결과를 찾을 수 없습니다.';
  if (selected) return '고른 실행에는 이 케이스·화면 크기의 완료 결과가 없습니다.';
  if (result.status === 'cancelled') return '취소된 결과라 비교하지 않습니다. 이 환경·세션·화면 크기에서 먼저 완료한 결과도 없습니다.';
  return '비교 기준 없음 (첫 실행)';
}

function Lane({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label} className="grid grid-cols-[58px_minmax(0,1fr)] gap-2">
      <strong className="py-0.5 text-[11px]">{label}</strong>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
const LINE = 'flex flex-wrap items-center gap-x-2.5 gap-y-1.5';

/** 케이스 상세의 두 줄: 이번 실행의 정보와 기준 대비 변화. API 호출 수와 소요 시간은 기준이 있으면 비교 줄에만 나온다. */
export function ResultLanes({ result, run, comparison }: { result: ResultDetail; run: RunView; comparison: ComparisonView | null }) {
  const b = comparison?.baseline;
  const change = comparison?.changes[result.id];
  const cautions = b ? notes(b, result) : [];
  return (
    <section aria-label="실행과 비교 요약" className="card flex flex-col gap-2 p-3 text-xs select-text">
      <Lane label="실행 정보">
        <div className={LINE}>
          <ResultBadge status={result.status} />
          <ModeTag mode={result.executionMode} usedAi={result.llmCalls > 0} title={isFreeCacheResult(result) ? '저장된 스텝으로 실행해 AI를 호출하지 않았습니다.' : `${run.model} · 입력 ${result.inputTokens.toLocaleString()} / 출력 ${result.outputTokens.toLocaleString()} 토큰`} />
          <span>{result.steps.length}스텝 · LLM {result.llmCalls}회 · {VIEWPORT_LABEL[result.viewport]}</span>
          {!b && <span>{result.apiCount !== null && `API ${result.apiCount}회 · `}소요 {seconds(result.durationMs)}</span>}
        </div>
      </Lane>
      {!result.chaos && <Lane label="직전 비교">
        {!b ? <div className={LINE}>{change && <ChangeTag change={change} />}<span>{comparison ? whyNone(result, comparison.selectedRunId !== null) : '비교 결과를 읽지 못했습니다.'}</span></div> : (
          <>
            <div className={LINE}>
              {result.status === 'cancelled' ? <span>취소된 결과라 상태 변화는 표시하지 않습니다.</span>
                : <span className="flex items-center gap-1.5">{change ? <ChangeTag change={change} /> : <Delta tone="plain">통과 유지</Delta>}{change && <span>{STATUS[b.status].label} → {STATUS[result.status].label}</span>}</span>}
              {b.errors && <Delta tone={b.errors.freshKinds ? 'alert' : 'plain'}>새 오류 {b.errors.freshKinds}종</Delta>}
              <span className="flex flex-wrap items-center gap-1.5">{apiText(b.api)}{b.api.surge && <Delta tone="warn" title="기준보다 2배 이상, 3회 이상 늘었습니다.">⚠ API 급증</Delta>}</span>
              <span>{durationText(b.duration)}</span>
            </div>
            <p className="mt-1.5 text-[11px]">기준: {formatDateTime(b.startedAt)} 결과{b.runCancelled && <> <InfoBadge title="도중에 취소된 실행에서 이 케이스만 먼저 완료한 결과입니다. 비교 기준 목록에는 완료된 실행만 나옵니다.">중단된 실행</InfoBadge></>}{b.errors && <> · 기존 오류 {b.errors.keptKinds}종 · 사라진 오류 {b.errors.goneKinds}종</>}</p>
            {cautions.length > 0 && <ul className="mt-1 list-disc pl-4 text-[11px]" aria-label="비교할 때 주의할 점">{cautions.map((n) => <li key={n}>{n}</li>)}</ul>}
          </>
        )}
      </Lane>}
    </section>
  );
}

/** 스크린샷 하나. 파일이 없으면 깨진 이미지 대신 안내를 보인다. */
function Shot({ src, alt, mobile }: { src: string | null; alt: string; mobile: boolean }) {
  const [missing, setMissing] = useState<string | null>(null);
  if (!src || missing === src) return <div className="p-10 text-center text-xs">{src ? '스크린샷 파일이 없습니다. 지워졌거나 옮겨졌을 수 있습니다.' : '이 스텝의 스크린샷을 남기지 못했습니다.'}</div>;
  return <img key={src} src={src} alt={alt} className={mobile ? 'mx-auto w-full max-w-[300px]' : 'w-full'} onError={() => setMissing(src)} />;
}

function Frame({ label, url, state, children }: { label?: string; url: string; state?: ReactNode; children: ReactNode }) {
  return (
    <figure className="min-w-0 overflow-hidden rounded-[7px] border border-line bg-canvas">
      <figcaption className="border-b border-line bg-titlebar px-2.5 py-1.5 text-[11px]">
        {label && <span className="mb-0.5 block truncate font-semibold" title={label}>{label}</span>}
        <span className="flex justify-between gap-3 font-mono"><span className="truncate">{url}</span>{state}</span>
      </figcaption>
      {children}
    </figure>
  );
}

/** 스텝의 화면. 비교 기준이 있으면 이전 화면과 나란히 보거나 번갈아 본다. */
export function StepShots({ result, index, baseline, state }: { result: ResultDetail; index: number; baseline: ComparisonView['baseline']; state: ReactNode }) {
  const shotMode = useStore((s) => s.shotMode);
  const shotSide = useStore((s) => s.shotSide);
  const step = result.steps[index]!;
  const mobile = result.viewport === 'mobile';
  const before = baseline?.steps[index];
  const now = (label?: string) => (
    <Frame {...(label ? { label } : {})} url={step.url} state={state}>
      <Shot src={step.screenshot ? shotUrl(result.runId, result.id, step.screenshot) : null} alt={`Step ${step.index} 화면`} mobile={mobile} />
    </Frame>
  );
  if (!baseline) return <div className="max-h-[540px] overflow-auto">{now()}</div>;
  if (!before) return <><p className="text-[11px]">기준 실행에 기록된 스텝이 없어 화면을 비교할 수 없습니다.</p><div className="max-h-[540px] overflow-auto">{now()}</div></>;
  const current = now(`현재 · ${step.index}. ${step.title}`);
  const previous = (
    <Frame label={`이전 · ${before.index}. ${before.title}`} url={before.url}>
      <Shot src={before.screenshot ? shotUrl(baseline.runId, baseline.resultId, before.screenshot) : null} alt={`이전 Step ${before.index} 화면`} mobile={mobile} />
    </Frame>
  );
  const toggle = (on: boolean, label: string, patch: { shotMode?: 'side' | 'toggle'; shotSide?: 'before' | 'now' }) => (
    <button key={label} aria-pressed={on} className={`btn btn-sm ${on ? 'bg-info-soft text-info' : ''}`} onClick={() => useStore.setState(patch)}>{label}</button>
  );
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span role="group" aria-label="비교 방법" className="flex gap-1">{toggle(shotMode === 'side', '나란히 보기', { shotMode: 'side' })}{toggle(shotMode === 'toggle', '이전/현재 전환', { shotMode: 'toggle' })}</span>
        {shotMode === 'toggle' && <span role="group" aria-label="볼 화면" className="flex gap-1">{toggle(shotSide === 'before', '이전', { shotSide: 'before' })}{toggle(shotSide === 'now', '현재', { shotSide: 'now' })}</span>}
      </div>
      {before.match === 'last' && <p className="rounded-[5px] bg-warn-soft px-2 py-[5px] text-[11px] text-warn">기준 실행에 맞는 스텝이 없어 마지막 스텝({before.index}. {before.title})과 비교합니다.</p>}
      {(before.match === 'moved' || before.match === 'similar') && <p className="text-[11px]">기준 실행의 {before.index}번 스텝({before.title})과 비교합니다.</p>}
      <div className="max-h-[540px] overflow-auto">
        {shotMode === 'side' ? <div className="grid grid-cols-2 items-start gap-2">{previous}{current}</div> : shotSide === 'before' ? previous : current}
      </div>
    </>
  );
}
