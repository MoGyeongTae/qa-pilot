import { Fragment, useState } from 'react';
import { CHAOS_BLOCKED, currentSession, GUEST, GUEST_NAME, type CaseInput, type CaseView, type SiteDetail, type ViewportKind } from '../../../shared/api';
import { api, scanSite, useStore } from '../store';
import { CaseSessionTag, CHANGE, ChangeSummary, ChangeTag, ContextTags, ModeTag, Pill, PlainTag, ResultBadge, RuleTag, ReviewTag, SessionBadge, stateLabel, STATUS } from '../components/Badges';
import { ago, Field, formatDateTime, Header, Modal, SiteIcon, VIEWPORT_LABEL } from '../util';
import { ChaosMenu } from '../components/ChaosMenu';
import { CachePanel, isCached } from '../components/CachePanel';
import { ExpectedErrorsEditor } from '../components/ExpectedErrors';
import { PlaywrightExport } from '../components/PlaywrightExport';
import { SessionMenu } from '../components/SessionMenu';
import { SiteForm } from '../components/SiteForm';

function CaseEditor({ item, site, onClose }: { item: CaseView; site: SiteDetail; onClose: () => void }) {
  const attempt = useStore((s) => s.attempt);
  const [v, setV] = useState<CaseInput>({ title: item.title, steps: item.steps, expected: item.expected, path: item.path });
  const { session } = item;
  const lost = session.kind === 'deleted' ? '⚠ 삭제된 세션 — 다시 골라 주세요' : session.kind === 'missing' ? `⚠ 찾지 못한 세션: ${session.name} — 다시 골라 주세요` : null;
  // 고르지 않으면 sessionKey를 보내지 않아 저장된 지정이 그대로다. 빈 값은 다시 골라야 하는 상태다.
  const chosen = v.sessionKey !== undefined ? (v.sessionKey ?? 'current') : lost ? '' : session.kind === 'guest' ? GUEST : session.kind === 'profile' ? session.key : 'current';
  return (
    <Modal title={`${item.code} 편집`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void attempt(async () => { await api.updateCase({ caseId: item.id, ...v }); onClose(); }); }}>
        <Field label="검증할 내용"><textarea className="input w-full" autoFocus rows={2} value={v.title} onChange={(e) => setV({ ...v, title: e.target.value })} /></Field>
        <Field label="시작 경로"><input className="input w-full font-mono" value={v.path} onChange={(e) => setV({ ...v, path: e.target.value })} placeholder="/ (비우면 기본 주소)" /></Field>
        <Field label="절차 (선택)"><textarea className="input w-full" rows={4} value={v.steps} onChange={(e) => setV({ ...v, steps: e.target.value })} /></Field>
        <Field label="기대 결과 (선택)"><textarea className="input w-full" rows={2} value={v.expected} onChange={(e) => setV({ ...v, expected: e.target.value })} /></Field>
        <Field label="실행할 세션" hint="권한마다 결과가 다른 케이스는 세션을 지정해 주세요. 지정한 세션은 환경마다 로그인되어 있어야 합니다.">
          <select className="input w-full" value={chosen} onChange={(e) => setV({ ...v, sessionKey: e.target.value === 'current' ? null : e.target.value })}>
            {lost && <option value="" disabled>{lost}</option>}
            <option value="current">현재 선택된 세션 사용</option><option value={GUEST}>{GUEST_NAME}</option>
            {site.profiles.map((p) => <option key={p.key} value={p.key}>{p.name}{p.memo && ` — ${p.memo}`}</option>)}
          </select>
        </Field>
        <ExpectedErrorsEditor value={item.expectedErrors} damaged={item.rulesDamaged} onChange={(expectedErrors) => setV((old) => ({ ...old, expectedErrors }))} />
        <div className="flex justify-between">
          <button type="button" className="btn btn-sm btn-danger" onClick={() => void attempt(async () => { await api.deleteCase({ caseId: item.id }); onClose(); })}>삭제</button>
          <span className="flex gap-2"><button type="button" className="btn btn-sm" onClick={onClose}>취소</button><button className="btn btn-primary btn-sm">저장</button></span>
        </div>
      </form>
    </Modal>
  );
}

/** 이번 실행에서 케이스들이 쓰는 세션과 그 수. 쓸 수 없는 세션은 왜 막히는지도 알린다. */
function sessionPlan(site: SiteDetail, env: SiteDetail['envs'][number], cases: CaseView[]) {
  const now = currentSession(site, env);
  const states = new Map(env.sessions.map((s) => [s.profileKey, s]));
  const plan = new Map<string, { name: string; count: number; blocked: string | null }>();
  for (const { session: s } of cases) {
    const key = s.kind === 'current' ? (now.deleted ? 'deleted' : env.sessionKey) : s.kind === 'guest' ? GUEST : s.kind === 'profile' ? s.key : s.kind === 'missing' ? `missing ${s.name}` : 'deleted';
    const name = s.kind === 'current' ? now.name : s.kind === 'guest' ? GUEST_NAME : s.kind === 'deleted' ? '삭제된 세션' : s.name;
    const state = states.get(key);
    const ready = key === GUEST || state?.status === 'ready';
    const old = plan.get(key);
    plan.set(key, { name, count: (old?.count ?? 0) + 1, blocked: ready ? null : state ? stateLabel(state).replace(/^\S+ (?=만료|세션|확인|헤더)/, '') : '다시 골라야 함' });
  }
  return [...plan.values()];
}

/** 다음 실행이 캐시를 쓰는지. 누르면 저장된 스텝을 펼친다. */
function CacheTag({ item, viewports, open, onClick }: { item: CaseView; viewports: ViewportKind[]; open: boolean; onClick: () => void }) {
  const cached = isCached(item, viewports);
  const label = cached ? '캐시 0토큰' : '캐시 없음';
  const props = {
    onClick, 'aria-expanded': open, 'aria-label': `${item.code} ${label}`, children: `${label} ${open ? '▴' : '▾'}`,
    title: cached ? '저장된 스텝으로 실행합니다. 눌러서 확인' : (item.caches.find((x) => viewports.includes(x.viewport) && !x.ready)?.note ?? ''),
  };
  return cached ? <ModeTag mode="cached" usedAi={false} {...props} /> : <PlainTag {...props} />;
}

export function Workspace({ site }: { site: SiteDetail }) {
  const app = useStore((s) => s.app);
  const envId = useStore((s) => s.envId);
  const running = useStore((s) => s.run !== null);
  const setEnv = useStore((s) => s.setEnv);
  const attempt = useStore((s) => s.attempt);
  const notify = useStore((s) => s.notify);
  const openResult = useStore((s) => s.openResult);
  const openSite = useStore((s) => s.openSite);
  const [viewport, setViewport] = useState<ViewportKind | 'both'>(app!.settings.defaultViewport);
  const [headed, setHeaded] = useState(app!.settings.headed);
  const [title, setTitle] = useState('');
  const [suiteId, setSuiteId] = useState<number | null>(null);
  const [editing, setEditing] = useState<CaseView | null>(null);
  const [siteForm, setSiteForm] = useState(false);
  const [openCache, setOpenCache] = useState<number | null>(null);
  /** 미리 볼 Playwright 코드의 범위 */
  const [exporting, setExporting] = useState<{ item: CaseView | null } | null>(null);
  const [busy, setBusy] = useState<'scan' | 'draft' | null>(null);

  const env = site.envs.find((e) => e.id === envId) ?? site.envs[0];
  const cases = site.suites.flatMap((s) => s.cases);
  const selected = cases.filter((c) => c.enabled);
  const login = app!.login;
  const targetSuite = site.suites.some((s) => s.id === suiteId) ? suiteId : null;

  const work = async (kind: 'scan' | 'draft', fn: () => Promise<void>) => { setBusy(kind); await attempt(fn); setBusy(null); };
  const rescan = () => env && work('scan', async () => {
    const r = await scanSite({ url: env.url, include: [], exclude: [], envId: env.id });
    await openSite(r.siteId);
    if (r.draftError) notify('err', `구조는 갱신했지만 초안을 만들지 못했습니다: ${r.draftError}`);
    else notify('ok', '사이트 구조를 다시 수집했습니다.');
  });
  const draft = () => work('draft', async () => notify('ok', `AI 초안 ${(await api.generateDraft({ siteId: site.id })).added}개를 추가했습니다.`));
  const viewports: ViewportKind[] = viewport === 'both' ? ['pc', 'mobile'] : [viewport];
  const start = () => attempt(() => api.startRun({ siteId: site.id, envId: env!.id, caseIds: selected.map((c) => c.id), viewports, headed }));
  const force = (c: CaseView) => attempt(() => api.startRun({ siteId: site.id, envId: env!.id, caseIds: [c.id], viewports, headed, forceAi: true }));

  const now = env && currentSession(site, env);
  const plan = env ? sessionPlan(site, env, selected) : [];
  const status = now?.state?.status;

  return (
    <>
      <Header title={<><SiteIcon site={site} size={20} />{site.name}<button className="text-xs font-normal text-dim hover:text-fg" aria-label="사이트 설정" onClick={() => setSiteForm(true)}>✎</button></>}
        sub={<>{env?.url} · {site.lastRunAt ? `최근 실행 ${ago(site.lastRunAt)}` : '아직 실행하지 않음'}{site.scan && ` · 스캔 ${site.scan.pages}페이지`}</>}>
        <button className="btn btn-sm" disabled={!!busy || running} onClick={() => void rescan()}>🔍 {busy === 'scan' ? '스캔 중...' : 'URL 재스캔'}</button>
        {env && <ChaosMenu key={env.id} site={site} env={env} cases={cases} selected={selected} viewports={viewports} headed={headed} reasonId="chaos-blocked" />}
        <button className="btn btn-primary btn-sm" disabled={running || !env || !selected.length} onClick={() => void start()}>▶ 선택 실행 ({selected.length})</button>
      </Header>

      <div className="card relative mb-3.5 px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <select className="input max-w-[240px]" aria-label="환경" value={env?.id} onChange={(e) => setEnv(Number(e.target.value))}>
            {site.envs.map((e) => <option key={e.id} value={e.id}>{e.name} — {e.url}</option>)}
          </select>
          <button className="btn btn-sm" onClick={() => setSiteForm(true)}>환경 편집</button>
          {env && <SessionMenu key={env.id} site={site} env={env} />}
          <select className="input" aria-label="뷰포트" value={viewport} onChange={(e) => setViewport(e.target.value as ViewportKind | 'both')}>
            <option value="pc">{VIEWPORT_LABEL.pc}</option><option value="mobile">{VIEWPORT_LABEL.mobile}</option><option value="both">PC + 모바일 모두</option>
          </select>
        </div>
        <div className="flex items-center gap-2">
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-line bg-canvas px-2 py-1 text-[11px]">
            <input type="checkbox" checked={headed} onChange={(e) => setHeaded(e.target.checked)} />브라우저 보며 실행 (Headed)
          </label>
        </div>
      </div>
      {env && now && (
        <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1.5 border-t border-line pt-2.5">
          <ContextTags env={env.name} session={{ key: env.sessionKey, name: now.name, memo: now.memo }} headerNames={now.state?.headerNames} deleted={now.deleted} />
          {now.state && <SessionBadge state={now.state} />}
          {env.production && <Pill tone="warn">운영 환경 · 실제 데이터 주의</Pill>}
          {!env.chaosAllowed && <span id="chaos-blocked" className="min-w-0 basis-full text-[11px] break-words">⚡ {CHAOS_BLOCKED}{!env.production && ' (이 사이트의 다른 환경이 같은 호스트와 포트를 운영으로 등록했습니다)'}.</span>}
          <span aria-label="실행에 쓰는 세션" role="group" className="min-w-0 basis-full text-[11px] break-words">
            재스캔: {now.name} · 선택 실행: {plan.length === 0 ? '선택한 케이스 없음' : plan.map((p) => `${p.name} ${p.count}개${p.blocked ? ` (⚠ ${p.blocked})` : ''}`).join(', ')}
          </span>
        </div>
      )}
      </div>

      {env && now && (now.deleted || (status && (status !== 'ready' || now.state?.note))) && (
        <p role="status" className="card mb-3.5 border-warn px-3.5 py-2.5 text-xs break-words">
          {now.deleted ? <><b>이 환경에서 고른 세션이 삭제되었습니다.</b> 세션 선택에서 다시 골라 주세요. 고를 때까지 실행하거나 스캔할 수 없습니다.</>
            : status === 'ready' ? <><b>예전 세션 파일이 남아 있습니다.</b> {now.state!.note}</>
              : status === 'none' ? <><b>'{now.name}' 세션에 로그인이 필요합니다.</b> 세션 선택에서 로그인하거나 인증 헤더를 등록하거나 다른 세션을 골라 주세요. 그 전에는 이 세션으로 실행하거나 스캔할 수 없습니다.</>
                : <><b>'{now.name}' 세션으로 실행하거나 스캔할 수 없습니다.</b> {now.state!.note}</>}
        </p>
      )}

      {cases.some((c) => c.latest) && (
        <section aria-label="최근 결과의 변화" className="card mb-3.5 flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs">
          <span><strong>최근 결과의 변화</strong> · 케이스마다 같은 환경·세션·화면 크기의 직전 완료 결과와 비교</span>
          <ChangeSummary kinds={['new_failure', 'now_passing', 'still_failing']} changes={cases.map((c) => c.latest?.change?.kind)} />
        </section>
      )}

      {login && (
        <div className="card mb-3.5 flex items-center justify-between gap-3 border-info px-3.5 py-3 text-xs">
          <span><b>{login.envName} 환경의 '{login.profileName}' 세션 로그인 창이 열려 있습니다.</b> 그 창에서 직접 로그인한 뒤 완료를 눌러 주세요. 비밀번호는 저장하지 않고 로그인 상태만 암호화해 이 PC에 보관합니다.
            {login.replaces && (
              <span className="mt-1.5 block">
                <b>⚠ {login.replaces === 'damaged' ? '손상된 기존 세션을 새 로그인으로 바꿉니다.' : login.replaces === 'expired' ? '보관 기한이 지난 기존 세션을 새 로그인으로 바꿉니다.' : '기존 세션을 읽지 못해 빈 창으로 열었습니다. 완료를 누르면 아직 정상일 수 있는 기존 세션을 새 로그인으로 바꿉니다.'}</b> 완료를 누르지 않고 창을 닫으면 저장하지 않으며 기존 세션 파일은 그대로 둡니다.
              </span>
            )}
          </span>
          <span className="flex shrink-0 gap-2">
            <button className="btn btn-sm" onClick={() => void attempt(() => api.finishLogin({ save: false }))}>취소</button>
            <button className="btn btn-primary btn-sm" onClick={() => void attempt(() => api.finishLogin({ save: true }))}>로그인 완료 · 저장</button>
          </span>
        </div>
      )}

      {cases.length === 0 && (
        <div className="card mb-3 p-7 text-center text-xs text-dim">
          <p className="mb-3">아직 체크리스트가 없습니다. {site.scan ? 'AI로 초안을 만들거나' : 'URL을 스캔해 초안을 만들거나'}, 아래에 직접 추가해 주세요.</p>
          <button className="btn btn-sm" disabled={!!busy} onClick={() => void (site.scan ? draft() : rescan())}>{busy ? '처리 중...' : site.scan ? '✨ AI 초안 생성 (LLM 1회)' : '🔍 URL 스캔'}</button>
        </div>
      )}

      {site.suites.map((s) => {
        const all = s.cases.every((c) => c.enabled);
        return (
          <section key={s.id} className="mb-3 overflow-hidden rounded-lg border border-line">
            <div className="flex items-center justify-between border-b border-line bg-titlebar px-3 py-2 text-xs font-semibold">
              <label className="flex items-center gap-2"><input type="checkbox" checked={all} onChange={() => void attempt(() => api.setCasesEnabled({ caseIds: s.cases.map((c) => c.id), enabled: !all }))} />📁 {s.name}</label>
              <span className="text-[11px] font-normal text-dim">{s.cases.length}개</span>
            </div>
            {s.cases.map((c) => (
              <Fragment key={c.id}>
              <div className="flex items-center justify-between gap-2.5 border-b border-line px-3 py-[9px] text-xs last:border-b-0">
                <label className="flex min-w-0 items-center gap-2">
                  <input type="checkbox" checked={c.enabled} onChange={(e) => void attempt(() => api.setCasesEnabled({ caseIds: [c.id], enabled: e.target.checked }))} />
                  <span className="shrink-0 font-mono text-[11px] text-dim">{c.code}</span><span>{c.title}</span>
                </label>
                <span className="flex max-w-[62%] shrink-0 flex-wrap items-center justify-end gap-1.5">
                  <CaseSessionTag session={c.session} />
                  <button className="px-1 text-[11px] text-dim hover:text-fg" aria-label={`${c.code} 편집`} onClick={() => setEditing(c)}>편집</button>
                  {c.rulesDamaged ? <RuleTag damaged title="다시 등록할 때까지 이 케이스는 실행하지 않습니다." aria-label={`${c.code} 예상 오류 손상`} onClick={() => setEditing(c)}>예상 오류 손상</RuleTag>
                    : c.expectedErrors.length > 0 && <RuleTag title={`예상 오류 규칙 ${c.expectedErrors.length}개 (필수 ${c.expectedErrors.filter((r) => r.required).length}개)`}>예상 오류 {c.expectedErrors.length}</RuleTag>}
                  {c.caches.some((x) => x.heal) && <ReviewTag aria-label={`${c.code} 복구 검토 필요`} title="AI가 다시 찾은 요소를 확인하고 수락하거나 거절해 주세요." onClick={() => setOpenCache(c.id)} />}
                  <CacheTag item={c} viewports={viewports} open={openCache === c.id} onClick={() => setOpenCache(openCache === c.id ? null : c.id)} />
                  {c.latest?.change && (
                    <ChangeTag change={c.latest.change.kind} aria-label={`${c.code} ${CHANGE[c.latest.change.kind].label}`} onClick={() => void openResult(c.latest!.change!.resultId)}
                      title={`${c.latest.change.envName} · ${c.latest.change.session.name ?? '세션 기록 없음'} · ${VIEWPORT_LABEL[c.latest.change.viewport]} · ${c.latest.change.baselineAt ? `${formatDateTime(c.latest.change.baselineAt)} 결과와 비교` : CHANGE[c.latest.change.kind].hint}`} />
                  )}
                  {c.latest
                    ? <ResultBadge status={c.latest.status} title={ago(c.latest.startedAt)} onClick={() => void openResult(c.latest!.id)}>{STATUS[c.latest.status].label} · 보기</ResultBadge>
                    : <Pill tone="muted">미실행</Pill>}
                </span>
              </div>
              {openCache === c.id && env && <CachePanel item={c} viewports={viewports} roles={site.profiles.length > 0} onForce={() => void force(c)} onExport={() => setExporting({ item: c })} />}
              </Fragment>
            ))}
          </section>
        );
      })}

      <form className="mt-2.5 flex gap-2" onSubmit={(e) => { e.preventDefault(); void attempt(async () => { await api.addCase({ siteId: site.id, suiteId: targetSuite, title }); setTitle(''); }); }}>
        {site.suites.length > 1 && (
          <select className="input max-w-[160px]" aria-label="추가할 그룹" value={targetSuite ?? site.suites.at(-1)!.id} onChange={(e) => setSuiteId(Number(e.target.value))}>
            {site.suites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        )}
        <input className="input flex-1" aria-label="새 QA 케이스" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="한글로 새 QA 케이스 추가 (예: 월 이동 버튼 클릭 시 해당 월 내역으로 전환)" />
        <button className="btn btn-sm" disabled={!title.trim()}>+ 케이스 추가</button>
      </form>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px] text-dim">
        <button className="btn btn-sm" onClick={() => void attempt(async () => { const r = await api.importSpec({ siteId: site.id }); if (r) notify(r.missing.length ? 'err' : 'ok', `가져오기 완료: ${r.added}개 추가, ${r.updated}개 갱신${r.missing.length ? `\n파일에 적힌 세션을 찾지 못한 케이스는 세션을 다시 고를 때까지 실행하지 않습니다: ${r.missing.slice(0, 5).join(', ')}${r.missing.length > 5 ? ` 외 ${r.missing.length - 5}개` : ''}` : ''}`); })}>qa-spec.md 가져오기</button>
        <button className="btn btn-sm" disabled={!cases.length} onClick={() => void attempt(async () => { const f = await api.exportSpec({ siteId: site.id }); if (f) notify('ok', `저장했습니다: ${f}`); })}>내보내기</button>
        <button className="btn btn-sm" disabled={!cases.length || !env} title="캐시가 있는 케이스를 고른 환경의 Playwright 테스트 코드로 바꿉니다." onClick={() => setExporting({ item: null })}>Playwright .spec.ts 내보내기</button>
        {site.scan && cases.length > 0 && <button className="btn btn-sm" disabled={!!busy} onClick={() => void draft()}>{busy === 'draft' ? '생성 중...' : '✨ AI 초안 더 추가 (LLM 1회)'}</button>}
      </div>

      {editing && <CaseEditor item={editing} site={site} onClose={() => setEditing(null)} />}
      {exporting && env && <PlaywrightExport siteId={site.id} envId={env.id} item={exporting.item} onClose={() => setExporting(null)} />}
      {siteForm && <SiteForm site={site} onClose={() => setSiteForm(false)} />}
    </>
  );
}
