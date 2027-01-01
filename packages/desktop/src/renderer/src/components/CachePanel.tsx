import { useEffect, useState } from 'react';
import type { CachePreview, CaseView, ViewportKind } from '../../../shared/api';
import { HealReview } from './HealReview';
import { StepList } from './StepList';
import { api, useStore } from '../store';
import { ago, VIEWPORT_LABEL } from '../util';

/** 고른 뷰포트 전부에 캐시가 있을 때만 0토큰이다. */
export const isCached = (c: CaseView, viewports: ViewportKind[]) => viewports.every((v) => c.caches.find((x) => x.viewport === v)?.ready);

export function CachePanel({ item, viewports, roles, onForce, onExport }: { item: CaseView; viewports: ViewportKind[]; /** 세션을 바꿔 가며 실행하는 사이트인지 */ roles: boolean; onForce: () => void; /** 이 케이스의 Playwright 코드를 미리 본다 */ onExport: () => void }) {
  const attempt = useStore((s) => s.attempt);
  const notify = useStore((s) => s.notify);
  const running = useStore((s) => s.run !== null);
  const [previews, setPreviews] = useState<CachePreview[]>([]);
  const [json, setJson] = useState(false);
  const version = item.caches.map((c) => c.updatedAt).join();
  useEffect(() => {
    let alive = true;
    // 닫았거나 다시 읽기 시작했으면 늦게 온 결과도 오류도 버린다.
    api.getCache({ caseId: item.id }).then((p) => { if (alive) setPreviews(p); }, (e: Error) => { if (alive) notify('err', e.message); });
    return () => { alive = false; };
  }, [item.id, version, notify]);
  const any = item.caches.some((c) => c.ready);

  return (
    <div role="region" aria-label={`${item.code} 캐시`} className="border-b border-line bg-surface px-3 py-2.5 text-xs last:border-b-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <strong>저장된 스텝</strong>
        <span className="flex flex-wrap gap-1.5">
          {any && <button className="btn btn-sm" aria-pressed={json} onClick={() => setJson(!json)}>{json ? '단계 보기' : 'JSON 보기'}</button>}
          {any && <button className="btn btn-sm" onClick={onExport}>.spec.ts 보기 / 내보내기</button>}
          <button className="btn btn-sm" disabled={!any || running} onClick={() => void attempt(() => api.clearCache({ caseId: item.id }))}>캐시 초기화</button>
          <button className="btn btn-sm" disabled={running} onClick={onForce}>AI로 강제 재실행</button>
        </span>
      </div>
      {roles && <p className="mb-2 text-[11px]">캐시는 모든 세션이 함께 씁니다. 권한에 따라 화면이 크게 다르면 세션을 바꾼 뒤 <b>AI로 강제 재실행</b>해 주세요.</p>}
      {item.caches.filter((c) => c.ready || c.heal || viewports.includes(c.viewport)).map((c) => {
        const preview = previews.find((p) => p.viewport === c.viewport);
        const steps = preview?.steps ?? [];
        return (
          <div key={c.viewport} className="mb-1.5 last:mb-0">
            <div className="font-semibold">{VIEWPORT_LABEL[c.viewport]}{c.ready && <span className="font-normal"> · {c.stepCount}스텝 · {ago(c.updatedAt)} 저장</span>}</div>
            {c.note && <p className="mt-0.5">{c.ready ? `캐시 미저장: ${c.note} 이전 캐시를 계속 씁니다.` : c.note}</p>}
            {c.heal && <HealReview caseId={item.id} viewport={c.viewport} heal={c.heal} />}
            {c.ready && preview?.firstScreenOnly && <p className="mt-0.5">조작 없이 첫 화면만 확인합니다. 조작이 필요한 케이스라면 캐시를 초기화하고 절차를 자세히 적어 주세요.</p>}
            {c.ready && (json
              ? <pre className="max-h-[320px] overflow-auto font-mono text-[11px] whitespace-pre-wrap select-text">{JSON.stringify(steps.map((s) => s.step), null, 2)}</pre>
              : <StepList items={steps.map(({ step, target }) => ({ title: step.intent, action: step.action, target, value: step.value ?? step.relativePath ?? null }))} />)}
          </div>
        );
      })}
    </div>
  );
}
