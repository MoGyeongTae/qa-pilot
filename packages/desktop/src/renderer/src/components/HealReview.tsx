import { useState } from 'react';
import { shotUrl, type HealView, type PendingHealView, type ViewportKind } from '../../../shared/api';
import { ReviewTag } from './Badges';
import { api, useStore } from '../store';
import { ENV_LABEL } from '../util';

/** 조작하기 직전 화면에 AI가 고른 요소를 표시한다. 없으면 스텝이 끝난 뒤의 화면을 보여 준다. */
function Shot({ heal, runId, resultId, mobile }: { heal: HealView; runId: number; resultId: number; mobile: boolean }) {
  const file = heal.screenshot ?? heal.stepShot;
  if (!file) return <p className="mt-1.5">스크린샷을 남기지 못했습니다.</p>;
  const pct = (n: number) => `${n * 100}%`;
  return (
    <figure className="mt-1.5">
      <div className={`relative overflow-hidden rounded-md border border-line ${mobile ? 'w-[200px]' : 'max-w-[760px]'}`}>
        <img src={shotUrl(runId, resultId, file)} alt={`${heal.stepIndex}번 스텝 ${heal.screenshot ? '조작 직전' : ''} 화면`} className="w-full" />
        {heal.screenshot && heal.box && <span aria-hidden className="absolute rounded-sm outline-2 outline-offset-2 outline-warn" style={{ left: pct(heal.box.x), top: pct(heal.box.y), width: pct(heal.box.width), height: pct(heal.box.height) }} />}
      </div>
      <figcaption className="mt-0.5 text-[11px]">{heal.screenshot ? '조작하기 직전 화면. 테두리가 AI가 고른 요소입니다.' : '스텝이 끝난 뒤의 화면'}</figcaption>
    </figure>
  );
}

/** 자가복구 기록의 변경 전·후와 이유. 아직 검토하지 않은 제안이면 수락·거절 버튼을 함께 보여 준다. steps는 onShow로 볼 수 있는 스텝이다. */
export function HealReview({ caseId, viewport, heal, pending = true, steps = [], onShow }: { caseId: number | null; viewport: ViewportKind; heal: PendingHealView; pending?: boolean; steps?: number[]; onShow?: (stepIndex: number) => void }) {
  const attempt = useStore((s) => s.attempt);
  const notify = useStore((s) => s.notify);
  const running = useStore((s) => s.run !== null);
  const [busy, setBusy] = useState(false);
  const tried = heal.items.some((h) => h.afterText) ? null : `자가복구 시도 ${heal.items.length}스텝`;
  const decide = async (accept: boolean) => {
    if (busy || caseId === null) return;
    setBusy(true);
    await attempt(async () => {
      await (accept ? api.acceptHeal : api.rejectHeal)({ caseId, viewport, resultId: heal.resultId });
      notify('ok', accept ? '변경을 캐시에 반영했습니다. 다음 실행부터 AI 없이 이 요소를 씁니다.' : '제안을 버렸습니다. 기존 캐시를 그대로 씁니다.');
    });
    setBusy(false);
  };
  return (
    <section aria-label={tried ?? '복구 제안'} className={`card my-2 border-l-[3px] p-3 text-xs ${pending ? 'border-l-heal' : ''}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <strong>{tried ?? `자가복구 ${heal.items.length}스텝`}</strong>
          {pending && <ReviewTag />}
        </span>
        {pending && (
          <span className="flex gap-1.5">
            <button className="btn btn-sm" disabled={busy || running} onClick={() => void decide(false)}>거절 · 기존 유지</button>
            <button className="btn btn-sm btn-primary" disabled={busy || running} onClick={() => void decide(true)}>변경 수락</button>
          </span>
        )}
      </div>
      {pending && <p className="mt-1">{ENV_LABEL[heal.envKind]} 환경의 실행에서 나온 제안입니다. 수락하면 캐시를 함께 쓰는 다른 환경에도 적용됩니다.</p>}
      <ol>
        {heal.items.map((h) => (
          <li key={h.stepIndex} className="mt-2 border-t border-line pt-2 select-text">
            <div className="flex items-center justify-between gap-2">
              <b className="min-w-0 break-words">{h.stepIndex}번 스텝 · {h.intent}</b>
              {onShow && steps.includes(h.stepIndex) && <button className="btn btn-sm" onClick={() => onShow(h.stepIndex)}>스텝 화면 보기</button>}
            </div>
            <dl className="mt-1.5 grid grid-cols-[70px_minmax(0,1fr)] gap-x-2 gap-y-1">
              <dt>변경 전</dt><dd className="rounded bg-err-soft px-1.5 font-mono break-words text-err">{h.beforeText}</dd>
              {h.afterText && <><dt>→ 변경 후</dt><dd className="rounded bg-ok-soft px-1.5 font-mono break-words text-ok">{h.afterText}</dd></>}
              {h.error && <><dt>결과</dt><dd className="break-words">{h.error}</dd></>}
              {h.reason && <><dt>AI 이유</dt><dd className="break-words">{h.reason}</dd></>}
            </dl>
            {h.afterText && (pending ? <Shot heal={h} runId={heal.runId} resultId={heal.resultId} mobile={viewport === 'mobile'} />
              : <details className="mt-1.5"><summary className="cursor-pointer">AI가 고른 요소 보기</summary><Shot heal={h} runId={heal.runId} resultId={heal.resultId} mobile={viewport === 'mobile'} /></details>)}
          </li>
        ))}
      </ol>
    </section>
  );
}
