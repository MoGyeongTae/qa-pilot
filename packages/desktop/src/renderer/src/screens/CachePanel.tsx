import { useEffect, useState } from 'react';
import type { CachePreview, CaseView, ViewportKind } from '../../../shared/api';
import { StepList } from '../StepList';
import { api, useStore } from '../store';
import { ago, VIEWPORT_LABEL } from '../util';

/** 고른 뷰포트 전부에 캐시가 있을 때만 0토큰이다. */
export const isCached = (c: CaseView, viewports: ViewportKind[]) => viewports.every((v) => c.caches.find((x) => x.viewport === v)?.ready);

export function CachePanel({ item, viewports, onForce }: { item: CaseView; viewports: ViewportKind[]; onForce: () => void }) {
  const { attempt, run } = useStore();
  const [previews, setPreviews] = useState<CachePreview[]>([]);
  const [json, setJson] = useState(false);
  const version = item.caches.map((c) => c.updatedAt).join();
  useEffect(() => {
    let alive = true;
    void attempt(async () => { const p = await api.getCache({ caseId: item.id }); if (alive) setPreviews(p); });
    return () => { alive = false; };
  }, [item.id, version, attempt]);
  const any = item.caches.some((c) => c.ready);

  return (
    <div role="region" aria-label={`${item.code} 캐시`} className="border-b border-line bg-surface px-3 py-2.5 text-xs last:border-b-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <strong>저장된 스텝</strong>
        <span className="flex gap-1.5">
          {any && <button className="btn btn-sm" aria-pressed={json} onClick={() => setJson(!json)}>{json ? '단계 보기' : 'JSON 보기'}</button>}
          <button className="btn btn-sm" disabled={!any || !!run} onClick={() => void attempt(() => api.clearCache({ caseId: item.id }))}>캐시 초기화</button>
          <button className="btn btn-sm" disabled={!!run} onClick={onForce}>AI로 강제 재실행</button>
        </span>
      </div>
      {item.caches.filter((c) => c.ready || viewports.includes(c.viewport)).map((c) => {
        const steps = previews.find((p) => p.viewport === c.viewport)?.steps ?? [];
        return (
          <div key={c.viewport} className="mb-1.5 last:mb-0">
            <div className="font-semibold">{VIEWPORT_LABEL[c.viewport]}{c.ready && <span className="font-normal"> · {c.stepCount}스텝 · {ago(c.updatedAt)} 저장</span>}</div>
            {c.note && <p className="mt-0.5">{c.ready ? `최근 AI 실행은 새 캐시를 만들지 못해 이전 캐시를 씁니다: ${c.note}` : c.note}</p>}
            {c.ready && (json
              ? <pre className="max-h-[320px] overflow-auto font-mono text-[11px] whitespace-pre-wrap select-text">{JSON.stringify(steps.map((s) => s.step), null, 2)}</pre>
              : <StepList items={steps.map(({ step, target }) => ({ title: step.intent, action: step.action, target, value: step.value ?? step.relativePath ?? null }))} />)}
          </div>
        );
      })}
    </div>
  );
}
