import { useRef, useState } from 'react';
import { hostKey, inferEnvKind, parseSiteUrl } from '@qa-pilot/core/url';
import { dropKeys, MAX_ENVS, NAME_MAX, type SessionDrop, type SiteSummary } from '../../../shared/api';
import { api, useStore } from '../store';
import { Field, Modal } from '../util';

interface Row {
  id: number;
  key?: string;
  name: string;
  url: string;
  production: boolean;
  /** 운영 환경인지 정할 때 본 호스트. 경로만 바뀌면 그대로라 사용자가 고른 값을 유지한다. */
  host: string | null;
  /** 저장되어 있던 값. 주소를 고치다 원래 호스트로 돌아오면 되돌린다. */
  saved: { host: string | null; production: boolean } | null;
  /** 주소가 바뀌어 자동으로 켰는지 */
  auto: boolean;
  /** 사용자가 이름을 직접 적었는지. 적기 전에는 주소에 맞는 이름을 넣는다. */
  named: boolean;
}
const KIND_NAME = { local: 'Local', staging: 'Staging', prod: 'Prod' } as const;
const parse = (url: string): URL | null => { try { return parseSiteUrl(url); } catch { return null; } };
const hostIn = (url: string) => { const u = parse(url); return u && hostKey(u); };

/** 사이트 직접 등록과 편집에 함께 쓴다. */
export function SiteForm({ site, onClose }: { site?: SiteSummary; onClose: () => void }) {
  const attempt = useStore((s) => s.attempt);
  const openSite = useStore((s) => s.openSite);
  const go = useStore((s) => s.go);
  const next = useRef(1);
  const blank = (): Row => ({ id: next.current++, name: '', url: '', production: true, host: null, saved: null, auto: false, named: false });
  const [name, setName] = useState(site?.name ?? '');
  const [rows, setRows] = useState<Row[]>(() => site?.envs.map(({ key, name, url, production }) => {
    const host = hostIn(url);
    return { id: next.current++, key, name, url, production, host, saved: { host, production }, auto: false, named: true };
  }) ?? [blank()]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [drops, setDrops] = useState<SessionDrop[] | null>(null);
  const [busy, setBusy] = useState(false);

  const patch = (id: number, p: Partial<Row>) => setRows(rows.map((r) => (r.id === id ? { ...r, ...p } : r)));
  const setUrl = (row: Row, url: string) => {
    const u = parse(url);
    const host = u && hostKey(u);
    if (!host || host === row.host) return patch(row.id, { url });
    const kind = inferEnvKind(u);
    const same = row.saved?.host === host;
    const production = same ? row.saved!.production : kind === 'prod';
    const suggested = rows.some((r) => r.id !== row.id && r.name === KIND_NAME[kind]) ? '' : KIND_NAME[kind];
    patch(row.id, { url, host, production, auto: !same && production && row.saved?.production === false, ...(row.named ? {} : { name: suggested }) });
  };

  const save = async (confirmed: SessionDrop[]) => {
    setBusy(true);
    await attempt(async () => {
      const envs = rows.map(({ key, name, url, production }) => ({ ...(key === undefined ? {} : { key }), name, url, production }));
      if (site) {
        const r = await api.updateSite({ siteId: site.id, name, envs, confirmed: dropKeys(confirmed) });
        if (!r.saved) return setDrops(r.drops);
      } else await openSite((await api.createSite({ name, envs })).siteId);
      onClose();
    });
    setBusy(false);
  };

  if (drops) {
    const headers = drops.some((d) => d.sessions.some((s) => s.headers));
    return (
      <Modal title={headers ? '로그인 세션과 인증 헤더를 지우고 저장할까요?' : '로그인 세션을 지우고 저장할까요?'} onClose={() => setDrops(null)}>
        <p className="mb-2 text-xs">{headers ? '로그인 상태와 인증 헤더는 등록한 주소에서만 쓸 수 있어, 저장하면 아래 세션의 로그인과 인증 헤더가 지워지고 다시 로그인하거나 등록해야 합니다.' : '로그인 상태는 로그인한 주소에서만 쓸 수 있어, 저장하면 아래 세션의 로그인이 지워지고 다시 로그인해야 합니다.'} 실행 기록과 세션의 이름은 남습니다.</p>
        <ul aria-label="지워지는 로그인 세션" className="card mb-3 max-h-60 overflow-y-auto p-3 text-xs">
          {drops.map((d) => (
            <li key={d.envKey} className="py-0.5 break-words"><b>{d.envName}</b> · {d.reason === 'removed' ? '환경 삭제' : '주소 변경'} · {d.sessions.map((s) => `${s.name}${s.headers ? (s.login ? ' (로그인, 인증 헤더)' : ' (인증 헤더)') : ''}`).join(', ')}</li>
          ))}
        </ul>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn btn-sm" autoFocus onClick={() => setDrops(null)}>돌아가기</button>
          <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => void save(drops)}>세션을 지우고 저장</button>
        </div>
      </Modal>
    );
  }
  return (
    <Modal title={site ? '사이트 설정' : '사이트 직접 등록'} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void save([]); }}>
        <Field label="사이트 이름"><input className="input w-full" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="비워 두면 도메인을 사용합니다" /></Field>
        <fieldset className="mb-2.5">
          <legend className="mb-1 text-[11px]">환경 ({rows.length}/{MAX_ENVS}) · 이름은 {NAME_MAX}자까지</legend>
          <ul className="flex flex-col gap-2">
            {rows.map((r, i) => {
              const what = r.name.trim() || `${i + 1}번째 환경`;
              return (
                <li key={r.id} className="rounded-[7px] border border-line p-2">
                  <div className="flex gap-1.5">
                    <input className="input w-[132px] shrink-0" aria-label={`환경 ${i + 1} 이름`} value={r.name} onChange={(e) => patch(r.id, { name: e.target.value, named: true })} placeholder="예: QA, 운영(KR)" />
                    <input className="input min-w-0 flex-1 font-mono" aria-label={`환경 ${i + 1} URL`} value={r.url} onChange={(e) => setUrl(r, e.target.value)} placeholder="https://example.com" />
                    <button type="button" className="btn btn-sm" aria-label={`${what} 환경 삭제`} disabled={rows.length === 1} onClick={() => setRows(rows.filter((x) => x.id !== r.id))}>✕</button>
                  </div>
                  <label className="mt-1.5 flex items-start gap-1.5 text-[11px]">
                    <input type="checkbox" className="mt-0.5" aria-label={`${what} 운영 환경`} checked={r.production} onChange={(e) => patch(r.id, { production: e.target.checked, auto: false })} />
                    <span><b>운영 환경</b> · {r.production ? 'AI에게 기존 데이터를 수정·삭제하지 말라고 지시합니다.' : 'AI에게 기존 데이터를 보호하라는 지시를 하지 않습니다.'}
                      {r.auto && <span className="block text-warn">주소가 바뀌어 켰습니다. 실제 서비스가 아니면 꺼 주세요.</span>}</span>
                  </label>
                </li>
              );
            })}
          </ul>
          <button type="button" className="btn btn-sm mt-2" disabled={rows.length >= MAX_ENVS} onClick={() => setRows([...rows, blank()])}>+ 환경 추가</button>
        </fieldset>
        <p className="mb-3 text-[11px] text-dim">QA 실행 중 이동은 선택한 환경의 도메인 안으로 제한됩니다.</p>
        <div className="flex justify-between">
          {site ? (
            <button type="button" className="btn btn-sm btn-danger" onClick={() => {
              if (!confirmDelete) return setConfirmDelete(true);
              void attempt(async () => { await api.deleteSite({ siteId: site.id }); onClose(); go('dashboard'); });
            }}>{confirmDelete ? '정말 삭제 (기록·세션 포함)' : '사이트 삭제'}</button>
          ) : <span />}
          <span className="flex gap-2">
            <button type="button" className="btn btn-sm" onClick={onClose}>취소</button>
            <button className="btn btn-primary btn-sm" disabled={busy}>{site ? '저장' : '등록'}</button>
          </span>
        </div>
      </form>
    </Modal>
  );
}
