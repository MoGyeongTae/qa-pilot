import { useState } from 'react';
import type { SiteSummary } from '../../../shared/api';
import { api, useStore } from '../store';
import { ago, ENV_LABEL, Header, hostOf, Modal, SiteIcon } from '../util';

function Kpi({ label, value, sub, cls = '' }: { label: string; value: string; sub: string; cls?: string }) {
  return (
    <div className="card px-3.5 py-3">
      <div className="text-[11px] text-dim">{label}</div>
      <div className={`mt-0.5 text-lg font-bold ${cls}`}>{value} <span className="text-[11px] font-medium text-dim">{sub}</span></div>
    </div>
  );
}

export function Dashboard() {
  const { app, go, openSite, openResult, attempt, run } = useStore();
  const [confirming, setConfirming] = useState(false);
  if (!app) return null;
  const total = app.sites.reduce((n, s) => n + s.caseCount, 0);
  const executed = app.sites.reduce((n, s) => n + s.executed, 0);
  const passed = app.sites.reduce((n, s) => n + s.passed, 0);
  const rate = executed ? (passed / executed) * 100 : null;
  const failing = executed - passed;

  const quickRun = (s: SiteSummary) => attempt(async () => {
    const site = await api.getSite({ siteId: s.id });
    const caseIds = site.suites.flatMap((x) => x.cases).filter((c) => c.enabled).map((c) => c.id);
    if (!site.lastEnvId) throw new Error('등록된 환경 URL이 없습니다.');
    if (!caseIds.length) throw new Error('선택된 체크리스트가 없습니다. 사이트를 열어 케이스를 추가해 주세요.');
    await api.startRun({ siteId: s.id, envId: site.lastEnvId, caseIds, viewports: [app.settings.defaultViewport], headed: app.settings.headed });
  });

  return (
    <>
      <Header title="통합 QA 대시보드" sub={`등록된 ${app.sites.length}개 사이트의 최근 자동 검증 현황`}>
        <button className="btn btn-sm" onClick={() => go('zero')}>+ 새 사이트</button>
        <button className="btn btn-primary btn-sm" disabled={!!run || total === 0} onClick={() => setConfirming(true)}>▶ 전체 사이트 일괄 QA</button>
      </Header>

      <div className="mb-4 grid grid-cols-3 gap-2.5">
        <Kpi label="관리 중인 사이트" value={`${app.sites.length}개`} sub={`총 ${total}개 케이스`} />
        <Kpi label="최근 전체 통과율" value={rate === null ? '—' : `${rate.toFixed(1)}%`} sub={rate === null ? '아직 실행 전' : `${passed}/${executed} 통과`} cls={rate === null ? '' : rate === 100 ? 'text-ok' : rate >= 80 ? 'text-warn' : 'text-err'} />
        <Kpi label="확인이 필요한 케이스" value={`${failing}건`} sub="최신 결과 기준" cls={failing ? 'text-err' : ''} />
      </div>

      {app.sites.length === 0 && <div className="card p-8 text-center text-dim">아직 등록된 사이트가 없습니다. <button className="link" onClick={() => go('zero')}>URL로 시작하기 →</button></div>}
      <div className="mb-[18px] grid grid-cols-2 gap-3 lg:grid-cols-3">
        {app.sites.map((s) => {
          const bad = s.executed - s.passed;
          const url = s.envs[0]?.url;
          return (
            <article key={s.id} className="flex flex-col justify-between gap-2.5 rounded-[9px] border border-line bg-surface p-3.5 transition hover:border-info">
              <div className="flex items-start justify-between gap-2">
                <button className="flex min-w-0 items-center gap-2 text-left" onClick={() => void openSite(s.id)}>
                  <SiteIcon site={s} size={22} />
                  <span className="min-w-0"><span className="block truncate text-[13px] font-bold">{s.name}</span><span className="block truncate font-mono text-[11px] text-dim">{url ? hostOf(url) : ''}</span></span>
                </button>
                {s.executed === 0 ? <span className="badge b-muted">미실행</span> : bad ? <span className="badge b-err">{bad}건 확인 필요</span> : <span className="badge b-ok">모두 통과</span>}
              </div>
              <div className="flex flex-wrap gap-1.5">
                <span className="badge b-muted">{s.envs.map((e) => ENV_LABEL[e.kind]).join(' · ')}</span>
                {s.envs.some((e) => e.sessionAt) ? <span className="badge b-ok">세션 저장됨</span> : <span className="badge b-muted">비로그인</span>}
              </div>
              <div className="flex items-center justify-between border-t border-line pt-2 text-[11px] text-dim">
                <span>{ago(s.lastRunAt)}{s.executed > 0 && ` · ${s.passed}/${s.executed} 통과`}</span>
                <span className="flex items-center gap-2.5">
                  <button className="link disabled:opacity-40" disabled={!!run || s.caseCount === 0} onClick={() => void quickRun(s)}>▶ 바로 실행</button>
                  <button className="link" onClick={() => void openSite(s.id)}>열기 →</button>
                </span>
              </div>
            </article>
          );
        })}
      </div>

      {app.pendingHeals.length > 0 && (
        <section aria-label="복구 검토 필요" className="mb-2 rounded-lg border border-l-[3px] border-line border-l-warn bg-surface px-3.5 py-3 text-xs">
          <h2 className="font-bold text-warn">복구 검토 필요 · {app.pendingHeals.length}건</h2>
          <p className="mt-0.5">AI가 다시 찾은 요소로 통과했습니다. 수락하기 전에는 기존 캐시로 실행합니다.</p>
          <ul className="max-h-[240px] overflow-y-auto">
            {app.pendingHeals.map((h) => (
              <li key={h.resultId} className="mt-2 flex items-center justify-between gap-2.5">
                <span className="min-w-0 truncate"><b>{h.siteName} ({h.caseCode})</b> {h.caseTitle} · {h.viewport === 'pc' ? 'PC' : '모바일'} · {ENV_LABEL[h.envKind]} · {h.count}스텝 변경</span>
                <button className="btn btn-sm" aria-label={`${h.caseCode} 복구 제안 검토`} onClick={() => void openResult(h.resultId)}>검토하기</button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {app.failures.map((f) => (
        <div key={f.resultId} className="mb-2 flex items-center justify-between gap-2.5 rounded-lg border border-l-[3px] border-line border-l-err bg-surface px-3.5 py-3">
          <div className="min-w-0">
            <div className="text-xs font-bold text-err">주의 필요 · {f.siteName} ({f.caseCode})</div>
            <div className="mt-0.5 line-clamp-2 text-xs text-dim">{f.caseTitle} — {f.summary}</div>
          </div>
          <button className="btn btn-sm" onClick={() => void openResult(f.resultId)}>{f.status === 'failed' ? '실패 리포트 보기' : '리포트 보기'}</button>
        </div>
      ))}

      {confirming && (
        <Modal title="전체 사이트 일괄 QA" onClose={() => setConfirming(false)}>
          <p className="mb-2 text-xs text-dim">각 사이트의 마지막 사용 환경에서 체크된 케이스를 순서대로 Headless로 실행합니다.</p>
          <ul className="card mb-3 p-3 text-xs">
            {app.sites.filter((s) => s.caseCount > 0).map((s) => <li key={s.id} className="py-0.5">{s.name} <span className="text-dim">· 케이스 {s.caseCount}개 · {s.envs.map((e) => ENV_LABEL[e.kind]).join('/')}</span></li>)}
          </ul>
          <p className="mb-3 text-[11px] text-warn">운영(Prod) 환경에서는 실제 데이터가 바뀔 수 있고, 캐시가 없거나 자가복구를 하는 케이스마다 AI 사용료가 발생합니다.</p>
          <div className="flex justify-end gap-2">
            <button className="btn btn-sm" onClick={() => setConfirming(false)}>취소</button>
            <button className="btn btn-primary btn-sm" autoFocus onClick={() => { setConfirming(false); void attempt(() => api.startBatch()); }}>실행</button>
          </div>
        </Modal>
      )}
    </>
  );
}
