import { useState, type ReactNode, type SyntheticEvent } from 'react';
import { currentSession, type BatchItem, type FailureView, type Overview, type PendingHealItem, type RunPoint, type SiteSummary } from '../../../shared/api';
import { ChangeTag, ContextTags, Delta, InfoBadge, ModeTag, Pill, PlainTag, ResultBadge, ReviewTag, SessionSummary } from '../components/Badges';
import { api, useStore } from '../store';
import { ago, formatDateTime, Header, hostOf, Modal, percent, Progress, SiteIcon, VIEWPORT_SHORT } from '../util';

const BASIS = '케이스마다 가장 최근에 완료한 결과를 센 값입니다. 화면 크기가 여럿이면 모두 만족해야 셉니다.';

function Kpi({ label, value, cls = '', badge, children }: { label: string; value: string; cls?: string; badge?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={label} className="card px-3.5 py-3 text-[11px]">
      <div className="flex min-h-5 items-center justify-between gap-2"><h2>{label}</h2>{badge}</div>
      <div className={`mt-0.5 text-xl font-bold ${cls}`}>{value}</div>
      {children}
    </section>
  );
}

/** 케이스별 직전 결과와의 통과율 차이. 단위는 %p다. */
function RateTrend({ trend: { total, now, before }, executed }: { trend: NonNullable<Overview['trend']>; executed: number }) {
  const diff = ((now - before) / total) * 100;
  const size = diff && Math.max(0.1, Math.abs(diff));
  const rate = (n: number) => `${percent(n, total)}% (${n}/${total})`;
  return (
    <Delta tone={!size ? 'plain' : diff > 0 ? 'ok' : 'warn'} title={`케이스별 직전 결과와 비교한 값입니다. 직전 결과가 있는 케이스 ${total}/${executed}개 기준: ${rate(before)} → ${rate(now)}`}>
      {!size ? '변화 없음' : `${diff > 0 ? '▲ +' : '▼ -'}${size.toFixed(1)}%p`}
    </Delta>
  );
}

const POINT: Record<RunPoint['state'], { text: string; cls: string; shape: ReactNode }> = {
  passed: { text: '모두 통과', cls: 'text-ok', shape: <rect x="1.5" y="1.5" width="9" height="9" rx="1.5" fill="currentColor" /> },
  failed: { text: '실패·오류 포함', cls: 'text-err', shape: <path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" /> },
  healed: { text: '통과 · 자가복구 있음', cls: 'text-heal', shape: <path d="M6 .4L11.6 6 6 11.6.4 6z" fill="currentColor" /> },
};
/**
 * 최근 완료 실행의 추이. 색과 함께 모양(네모, X, 마름모)으로 구분한다.
 * 툴팁은 도트가 아니라 카드의 줄에 맞춰 카드 폭을 넘지 않는다. 화면 위쪽에 자리가 없으면 아래에 보인다.
 */
function Trend({ site }: { site: SiteSummary }) {
  const openResult = useStore((s) => s.openResult);
  const [below, setBelow] = useState(false);
  const place = (e: SyntheticEvent<HTMLElement>) => setBelow(e.currentTarget.getBoundingClientRect().top - e.currentTarget.closest('main')!.getBoundingClientRect().top < 64);
  return (
    <span className="flex items-center gap-1">최근 {site.runs.length}회
      <ol aria-label={`${site.name} 최근 완료 실행 추이, 오래된 것부터`} className="flex" onMouseOver={place} onFocus={place}>
        {site.runs.map((r) => {
          const { text, cls, shape } = POINT[r.state];
          const detail = `${formatDateTime(r.startedAt)} · ${r.envName} · ${r.passed}/${r.total} 통과`;
          return (
            <li key={r.runId}>
              <button data-state={r.state} aria-label={`${detail} · ${text}, 리포트 열기`} className={`peer block scroll-my-16 rounded-[3px] p-[3px] hover:inset-ring hover:inset-ring-current ${cls}`} onClick={() => void openResult(r.resultId)}><svg aria-hidden width="12" height="12" viewBox="0 0 12 12">{shape}</svg></button>
              <span aria-hidden className={`pointer-events-none absolute right-0 z-10 my-1 hidden w-max max-w-full rounded-md border border-line bg-surface px-2 py-1 text-[11px] text-fg shadow-lg peer-hover:block peer-focus-visible:block ${below ? 'top-full' : 'bottom-full'}`}>{detail}<br />{text}</span>
            </li>
          );
        })}
      </ol>
    </span>
  );
}

/** 카드 오른쪽 위에는 가장 먼저 봐야 할 것 하나를 보인다. */
function Headline({ site: s }: { site: SiteSummary }) {
  const failing = s.executed - s.passed;
  if (!s.executed) return <Pill tone="muted">미실행</Pill>;
  if (s.changes.new_failure) return <ChangeTag change="new_failure" count={s.changes.new_failure} />;
  if (failing) return <Pill tone="err">실패 {failing}</Pill>;
  return s.reviews ? <ReviewTag>복구 검토 {s.reviews}</ReviewTag> : <Pill tone="ok">모두 통과</Pill>;
}

/** 0토큰으로 실행한 케이스가 없으면 캐시 색을 쓰지 않는다. */
function CacheRate({ site: { free, executed } }: { site: SiteSummary }) {
  const props = { title: `케이스별 최근 결과 ${executed}건 중 ${free}건이 AI를 부르지 않은 캐시 실행입니다.`, children: `캐시 ${percent(free, executed, 0)}%` };
  return free ? <ModeTag mode="cached" usedAi={false} {...props} /> : <PlainTag {...props} />;
}

function SiteCard({ site: s, onRun }: { site: SiteSummary; onRun: () => void }) {
  const openSite = useStore((s) => s.openSite);
  const openResult = useStore((s) => s.openResult);
  const running = useStore((s) => s.run !== null);
  const url = s.envs[0]?.url;
  const { reportId } = s;
  const env = s.envs.find((e) => e.id === s.lastEnvId);
  const current = env && currentSession(s, env);
  const { new_failure: fresh, still_failing: still, now_passing: passing, first } = s.changes;
  return (
    <article aria-label={s.name} className="flex flex-col justify-between gap-2.5 rounded-[9px] border border-line bg-surface p-3.5 text-[11px] transition hover:border-info">
      <div className="flex items-start justify-between gap-2">
        <button className="flex min-w-0 items-center gap-2 text-left" onClick={() => void openSite(s.id)}>
          <SiteIcon site={s} size={22} />
          <span className="min-w-0"><span className="block truncate text-[13px] font-bold">{s.name}</span><span className="block truncate font-mono text-[11px] text-dim">{url ? hostOf(url) : ''}</span></span>
        </button>
        <Headline site={s} />
      </div>
      <div className="flex flex-wrap gap-1.5">
        {s.executed > 0 && <CacheRate site={s} />}
        {still && <ChangeTag change="still_failing" count={still} />}
        {passing && <ChangeTag change="now_passing" count={passing} />}
        {s.reviews > 0 && (fresh || s.executed > s.passed) && <ReviewTag>복구 검토 {s.reviews}</ReviewTag>}
        {first && <ChangeTag change="first" count={first} />}
        <InfoBadge title={s.envs.map((e) => e.name).join('\n')}><span className="max-w-[150px] truncate">{s.envs.map((e) => e.name).join(' · ')}</span>{s.envs.length > 1 && ` (${s.envs.length})`}</InfoBadge>
        <SessionSummary site={s} />
      </div>
      {s.executed > 0 && (
        <div className="relative flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <span title={BASIS}>케이스 {s.passed}/{s.executed} 통과</span>
          {s.runs.length > 0 && <Trend site={s} />}
        </div>
      )}
      {env && current && <div className="flex min-w-0 items-center gap-1.5"><span className="shrink-0">바로 실행</span><ContextTags env={env.name} session={{ key: env.sessionKey, name: current.name, memo: null }} headerNames={current.state?.headerNames} deleted={current.deleted} /></div>}
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-line pt-2">
        <span>{ago(s.lastRunAt)}</span>
        <span className="flex items-center gap-2.5">
          <button className="link disabled:opacity-40" disabled={running || s.caseCount === 0} onClick={onRun}>▶ 바로 실행</button>
          {reportId !== null && <button className="link" onClick={() => void openResult(reportId)}>리포트</button>}
          <button className="link" onClick={() => void openSite(s.id)}>열기 →</button>
        </span>
      </div>
    </article>
  );
}

function Panel({ label, count, badge, line, empty, children }: { label: string; count: number; badge: ReactNode; line: string; empty: string; children: ReactNode }) {
  return (
    <section aria-label={label} className={`min-w-0 rounded-lg border border-l-[3px] border-line bg-surface p-3 text-xs ${line}`}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2"><h2 className="font-bold">{label} ({count})</h2>{badge}</div>
      {count ? <ul className="flex max-h-[380px] flex-col gap-1.5 overflow-y-auto">{children}</ul> : <p className="py-5 text-center">{empty}</p>}
    </section>
  );
}
/** 줄 어디를 눌러도 열린다. */
function PanelItem({ title, action, name, onOpen, children }: { title: string; action: string; name: string; onOpen: () => void; children: ReactNode }) {
  return (
    <li className="relative flex items-center justify-between gap-2.5 rounded-md border border-line bg-canvas px-2.5 py-2 hover:border-info">
      <div className="min-w-0"><div className="font-bold break-words">{title}</div>{children}</div>
      <button className="btn btn-sm after:absolute after:inset-0" aria-label={name} onClick={onOpen}>{action}</button>
    </li>
  );
}
function FailureItem({ item: f }: { item: FailureView }) {
  const openResult = useStore((s) => s.openResult);
  return (
    <PanelItem title={`${f.siteName} · ${f.caseCode} ${f.caseTitle}`} action="보기" name={`${f.siteName} ${f.caseCode} 리포트 보기`} onOpen={() => void openResult(f.resultId)}>
      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
        {f.change && <ChangeTag change={f.change} />}<ResultBadge status={f.status} /><ModeTag mode={f.executionMode} usedAi={f.llmCalls > 0} />
        <ContextTags env={f.envName} session={{ ...f.session, memo: null }} headerNames={f.headerNames} />
        <span>{f.viewports.map((v) => VIEWPORT_SHORT[v]).join('·')} · {ago(f.startedAt)}</span>
      </div>
      <p className="mt-1 line-clamp-1 text-[11px] break-all" title={f.summary}>{f.summary}</p>
    </PanelItem>
  );
}
function HealItem({ item: h }: { item: PendingHealItem }) {
  const openResult = useStore((s) => s.openResult);
  return (
    <PanelItem title={`${h.siteName} · ${h.caseCode} ${h.caseTitle}`} action="검토" name={`${h.caseCode} 복구 제안 검토`} onOpen={() => void openResult(h.resultId)}>
      {h.changes.map((c, i) => <div key={i} className="mt-1 font-mono text-[11px] break-words">{c.before} → {c.after}</div>)}
      <div className="mt-1 text-[11px]">{h.envName} · {VIEWPORT_SHORT[h.viewport]} · {h.changes.length}스텝 변경</div>
    </PanelItem>
  );
}

export function Dashboard() {
  const app = useStore((s) => s.app);
  const go = useStore((s) => s.go);
  const attempt = useStore((s) => s.attempt);
  const running = useStore((s) => s.run !== null);
  const [confirming, setConfirming] = useState(false);
  /** 일괄 실행이 실제로 실행할 것. 아직 모르면 null이고, 그동안은 운영 환경이 있을 수 있다고 알린다. */
  const [batch, setBatch] = useState<BatchItem[] | null>(null);
  if (!app) return null;
  const total = app.sites.reduce((n, s) => n + s.caseCount, 0);
  const { overview: o, failures, pendingHeals } = app;
  const rate = percent(o.passed, o.total);
  const rateTone = rate === 100 ? 'ok' : rate >= 80 ? 'warn' : 'err';
  const freeRate = percent(o.free, o.total);
  const fresh = failures.filter((f) => f.change === 'new_failure').length;

  const production = (batch ?? []).filter((b) => b.production);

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
        <button className="btn btn-primary btn-sm" disabled={running || total === 0} onClick={() => { setBatch(null); setConfirming(true); void attempt(async () => setBatch(await api.getBatch())); }}>▶ 전체 사이트 일괄 QA</button>
      </Header>

      <div className="mb-4 grid grid-cols-2 gap-2.5 min-[1100px]:grid-cols-4">
        <Kpi label="관리 사이트" value={`${app.sites.length}개`}><p>총 {total}개 케이스</p></Kpi>
        <Kpi label="최근 전체 통과율" value={o.total ? `${rate.toFixed(1)}%` : '—'} cls={o.total ? { ok: 'text-ok', warn: 'text-warn', err: 'text-err' }[rateTone] : ''} badge={o.trend && <RateTrend trend={o.trend} executed={o.total} />}>
          <p title={BASIS}>{o.total ? `케이스별 최근 결과 ${o.passed}/${o.total}건 통과` : '완료한 결과 없음'}</p>
          {o.total > 0 && <Progress label="최근 전체 통과율" percent={rate} text={`${rate.toFixed(1)}%, ${o.total}건 중 ${o.passed}건 통과`} tone={rateTone} />}
        </Kpi>
        <Kpi label="캐시 실행 비율" value={o.total ? `${freeRate.toFixed(1)}%` : '—'} cls={o.total ? 'text-info' : ''}>
          <p title={BASIS}>{o.total ? `케이스별 최근 결과 ${o.free}/${o.total}건 0토큰` : '완료한 결과 없음'}</p>
          {o.total > 0 && <Progress label="캐시 실행 비율" percent={freeRate} text={`${freeRate.toFixed(1)}%, ${o.total}건 중 ${o.free}건 0토큰`} />}
        </Kpi>
        <Kpi label="확인 필요" value={`${failures.length + pendingHeals.length}건`} cls={failures.length ? 'text-err' : pendingHeals.length ? 'text-heal' : ''}>
          <p>실패 {failures.length}{failures.length > 0 && ` (신규 ${fresh})`} · 복구 검토 {pendingHeals.length}</p>
        </Kpi>
      </div>

      {app.sites.length === 0 && <div className="card p-8 text-center text-dim">아직 등록된 사이트가 없습니다. <button className="link" onClick={() => go('zero')}>URL로 시작하기 →</button></div>}
      <div className="mb-[18px] grid grid-cols-2 gap-3 lg:grid-cols-3">
        {app.sites.map((s) => <SiteCard key={s.id} site={s} onRun={() => void quickRun(s)} />)}
      </div>

      {app.sites.length > 0 && (
        <div className="grid items-start gap-2.5 min-[1100px]:grid-cols-2">
          <Panel label="실패 · 회귀 확인" count={failures.length} line="border-l-err" badge={fresh > 0 && <ChangeTag change="new_failure" count={fresh} />}
            empty={app.sites.some((s) => s.executed) ? '최근 결과에 실패한 케이스가 없습니다.' : '아직 실행한 케이스가 없습니다.'}>
            {failures.map((f) => <FailureItem key={f.resultId} item={f} />)}
          </Panel>
          <Panel label="자가복구 검토 대기" count={pendingHeals.length} line="border-l-heal" badge={<InfoBadge title="수락하기 전에는 기존 캐시로 실행합니다.">승인 전 캐시 불변</InfoBadge>} empty="검토할 복구 제안이 없습니다.">
            {pendingHeals.map((h) => <HealItem key={h.resultId} item={h} />)}
          </Panel>
        </div>
      )}

      {confirming && (
        <Modal title="전체 사이트 일괄 QA" onClose={() => setConfirming(false)}>
          <p className="mb-2 text-xs text-dim">각 사이트의 마지막 사용 환경에서 체크된 케이스를 순서대로 Headless로 실행합니다.</p>
          <ul aria-label="실행할 사이트" className="card mb-3 max-h-60 overflow-y-auto p-3 text-xs">
            {!batch && <li className="text-dim">확인하는 중...</li>}
            {batch?.length === 0 && <li>체크된 케이스가 없습니다.</li>}
            {batch?.map((b) => <li key={b.siteId} className="py-0.5 break-words">{b.siteName} · 케이스 {b.caseCount}개 · {b.envName}{b.production && ' (운영 환경)'} · 세션 {b.sessions.join(', ')}</li>)}
          </ul>
          <p className="mb-3 text-[11px] break-words text-warn">
            {!batch ? '운영 환경에서는 실제 데이터가 바뀔 수 있습니다. ' : production.length > 0 && `운영 환경이 포함되어 있어 실제 데이터가 바뀔 수 있습니다: ${production.map((b) => `${b.siteName} (${b.envName})`).join(', ')}. `}
            캐시가 없거나 자가복구를 하는 케이스마다 AI 사용료가 발생합니다.
          </p>
          <div className="flex justify-end gap-2">
            <button className="btn btn-sm" onClick={() => setConfirming(false)}>취소</button>
            <button className="btn btn-primary btn-sm" autoFocus onClick={() => { setConfirming(false); void attempt(() => api.startBatch()); }}>실행</button>
          </div>
        </Modal>
      )}
    </>
  );
}
