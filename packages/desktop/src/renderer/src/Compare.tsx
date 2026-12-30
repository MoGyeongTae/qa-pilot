import { useState, type ReactNode } from 'react';
import { shotUrl, type ComparisonView, type ResultDetail, type StatusChange } from '../../shared/api';
import { useStore } from './store';
import { CHANGE, modeOf, STATUS } from './util';

type Baseline = NonNullable<ComparisonView['baseline']>;
const at = (ms: number) => new Date(ms).toLocaleString('ko-KR');
const signed = (n: number, text: string) => (n > 0 ? `+${text}` : n < 0 ? `-${text}` : '변화 없음');

export function ChangeBadge({ change }: { change: StatusChange | null | undefined }) {
  return change ? <span className={`badge ${CHANGE[change].cls}`} title={CHANGE[change].hint}>{CHANGE[change].label}</span> : null;
}

/** 리포트와 워크스페이스 위쪽의 건수. 신규 실패가 있으면 가장 눈에 띈다. */
export function ChangeSummary({ changes }: { changes: (StatusChange | null | undefined)[] }) {
  return (
    <span className="flex flex-wrap items-center gap-1.5" role="group" aria-label="상태 변화 요약">
      {(['new_failure', 'now_passing', 'still_failing'] as const).map((kind, i) => {
        const n = changes.filter((c) => c === kind).length;
        return <span key={kind} className="flex items-center gap-1.5">{i > 0 && <span aria-hidden>·</span>}<span className={`badge ${n ? CHANGE[kind].cls : 'b-plain'}`}>{CHANGE[kind].label} {n}건</span></span>;
      })}
    </span>
  );
}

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
  const mode = (r: Pick<ResultDetail, 'executionMode' | 'llmCalls'>) => modeOf(r.executionMode, r.llmCalls > 0).label;
  const text: Record<Baseline['notes'][number], string> = {
    mode: `실행 방식이 다릅니다 (${mode(b)} → ${mode(result)}). 동작 경로와 시간이 원래 다르므로 API 급증은 판단하지 않습니다.`,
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

/** 비교 기준 선택, 이 실행 전체의 건수, 보고 있는 결과의 증감. */
export function CompareBar({ result, comparison }: { result: ResultDetail; comparison: ComparisonView }) {
  const setBaseline = useStore((s) => s.setBaseline);
  const { baseline: b, runs, selectedRunId, changes } = comparison;
  const cautions = b ? notes(b, result) : [];
  const none = result.status === 'running' ? '실행이 끝나면 비교합니다.'
    : result.caseId === null ? '삭제된 케이스라 비교할 이전 결과를 찾을 수 없습니다.'
    : selectedRunId !== null ? '고른 실행에는 이 케이스·화면 크기의 완료 결과가 없습니다.'
    : '이 환경·화면 크기에서 먼저 완료한 결과가 없습니다.';
  return (
    <section aria-label="회귀 비교" className="card mb-3 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex min-w-0 items-center gap-2"><strong className="shrink-0">비교 기준</strong>
          <select className="input min-w-0 max-w-[400px]" value={selectedRunId ?? ''} onChange={(e) => void setBaseline(e.target.value ? Number(e.target.value) : null)}>
            <option value="">자동 (케이스별 직전 완료 결과)</option>
            {runs.map((r) => <option key={r.runId} value={r.runId}>{r.passed === r.total ? '✅ ' : ''}{at(r.startedAt)} · {r.passed}/{r.total} {r.passed === r.total ? '전부 통과' : '통과'}{r.hasCase ? '' : ' · 이 케이스 없음'}</option>)}
          </select>
        </label>
        <ChangeSummary changes={Object.values(changes)} />
      </div>
      <div className="mt-2 border-t border-line pt-2 select-text">
        {!b ? <p>{none}</p> : (
          <>
            <p><strong>{at(b.startedAt)}</strong> 결과({STATUS[b.status].label})와 비교{b.runCancelled && <> <span className="badge b-plain" title="도중에 취소된 실행에서 이 케이스만 먼저 완료한 결과입니다. 비교 기준 목록에는 완료된 실행만 나옵니다.">중단된 실행</span></>}{result.status === 'cancelled' && ' · 취소된 결과라 상태 변화는 표시하지 않습니다.'}</p>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1.5">
              <span className="flex flex-wrap items-center gap-1.5">{apiText(b.api)}{b.api.surge && <span className="badge b-warn" title="기준보다 2배 이상, 3회 이상 늘었습니다.">⚠ API 급증</span>}</span>
              <span>{durationText(b.duration)}</span>
              {b.errors && (
                <span className="flex flex-wrap items-center gap-1.5">
                  <span className={`badge ${b.errors.freshKinds ? 'b-alert' : 'b-plain'}`}>새 오류 {b.errors.freshKinds}종</span>
                  <span>기존 오류 {b.errors.keptKinds}종 · 사라진 오류 {b.errors.goneKinds}종</span>
                </span>
              )}
            </div>
            {cautions.length > 0 && <ul className="mt-1.5 list-disc pl-4" aria-label="비교할 때 주의할 점">{cautions.map((n) => <li key={n}>{n}</li>)}</ul>}
          </>
        )}
      </div>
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
  const { shotMode, shotSide } = useStore();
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
