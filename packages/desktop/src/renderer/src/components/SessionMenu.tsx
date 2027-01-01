import { useEffect, useRef, useState } from 'react';
import { currentSession, GUEST, MAX_PROFILES, MEMO_MAX, NAME_MAX, type EnvView, type ProfileView, type SessionState, type SessionStatus, type SiteDetail } from '../../../shared/api';
import { api, useStore } from '../store';
import { Field, focusLost, formatDateTime, Modal, useLayer } from '../util';
import { headerLabel, PlainTag, SESSION_LABEL } from './Badges';
import { HeaderManager } from './HeaderManager';

/** 로그인 창을 여는 버튼의 말. 쓸 수 없는 세션은 이어서 열지 않고 새로 로그인한다. */
const LOGIN: Record<SessionStatus, string> = { none: '로그인', ready: '세션 갱신', expired: '다시 로그인', damaged: '다시 로그인', unavailable: '새로 로그인' };

function ProfileForm({ site, env, profile, onClose }: { site: SiteDetail; env: EnvView; profile: ProfileView | null; onClose: () => void }) {
  const attempt = useStore((s) => s.attempt);
  const [name, setName] = useState(profile?.name ?? '');
  const [memo, setMemo] = useState(profile?.memo ?? '');
  const [use, setUse] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const count = (s: string, max: number) => `${[...s.trim()].length}/${max}자`;
  const unavailable = profile ? site.envs.filter((e) => e.sessions.some((s) => s.profileKey === profile.key && s.status === 'unavailable')).map((e) => e.name) : [];
  return (
    <Modal title={profile ? '세션 편집' : '새 세션 프로필'} onClose={onClose}>
      <form onSubmit={(e) => {
        e.preventDefault();
        void attempt(async () => {
          await api.saveProfile({ siteId: site.id, name, memo, ...(profile ? { key: profile.key } : use ? { useIn: env.id } : {}) });
          onClose();
        });
      }}>
        <Field label="세션 이름" hint={`예: 관리자, 판매자 · ${count(name, NAME_MAX)}`}><input className="input w-full" autoFocus value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="메모 (선택)" hint={`비밀번호·토큰은 적지 마세요. 이름과 메모는 리포트에 그대로 보입니다. · ${count(memo, MEMO_MAX)}`}><input className="input w-full" value={memo} onChange={(e) => setMemo(e.target.value)} placeholder="예: 실결제 주의" /></Field>
        {!profile && <label className="mb-3 flex items-center gap-2 text-xs"><input type="checkbox" checked={use} onChange={(e) => setUse(e.target.checked)} /><span className="min-w-0 break-words">{env.name} 환경에서 바로 사용</span></label>}
        {deleting && profile && (
          <div role="alert" className="mb-3 rounded-[7px] border border-warn p-2.5 text-xs">
            <p><b>이 세션을 쓰는 케이스가 {profile.caseCount}개 있습니다.</b> 삭제하면 모든 환경의 로그인 상태와 인증 헤더도 지워집니다.{profile.caseCount > 0 && ' 그 케이스는 세션을 다시 고를 때까지 실행하지 않습니다.'}</p>
            {unavailable.length > 0 && <p className="mt-1 break-words">지금 확인할 수 없어 정상일 수도 있는 세션도 지웁니다: {unavailable.join(', ')}</p>}
          </div>
        )}
        <div className="flex justify-between">
          {profile ? (
            <button type="button" className="btn btn-sm btn-danger" onClick={() => {
              if (!deleting) return setDeleting(true);
              void attempt(async () => { await api.deleteProfile({ siteId: site.id, key: profile.key, caseCount: profile.caseCount }); onClose(); });
            }}>{deleting ? '정말 삭제' : '세션 프로필 삭제'}</button>
          ) : <span />}
          <span className="flex gap-2"><button type="button" className="btn btn-sm" onClick={onClose}>취소</button><button className="btn btn-primary btn-sm">저장</button></span>
        </div>
      </form>
    </Modal>
  );
}

const when = (s: SessionState) => [
  s.at !== null && `${formatDateTime(s.at)} 로그인`,
  s.login.expiresAt !== null && `${formatDateTime(s.login.expiresAt)} ${s.login.status === 'expired' ? '만료됨' : '만료 예정'}`,
  s.headersExpiresAt !== null && `인증 헤더 ${formatDateTime(s.headersExpiresAt)} ${s.headersStatus === 'expired' ? '만료됨' : '만료 예정'}`,
].filter(Boolean).join(' · ');

/** 이 환경에서 쓸 세션을 고르고, 프로필과 로그인을 관리한다. 목록은 이것을 담은 relative 카드의 바로 아래에 열린다. */
export function SessionMenu({ site, env }: { site: SiteDetail; env: EnvView }) {
  const attempt = useStore((s) => s.attempt);
  const locked = useStore((s) => s.run !== null || !!s.app?.login);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<{ profile: ProfileView | null } | null>(null);
  const [headers, setHeaders] = useState<string | null>(null);
  /** 로그인만 지우면 인증 헤더로 실행된다는 것을 확인하는 프로필 */
  const [clearing, setClearing] = useState<string | null>(null);
  const managed = site.profiles.find((p) => p.key === headers);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const { name } = currentSession(site, env);
  useLayer(open, () => {
    // 메뉴 밖으로 옮긴 포커스는 그대로 둔다.
    if (focusLost() || box.current?.contains(document.activeElement)) button.current?.focus();
    setOpen(false);
  }, panel);
  // 닫거나 환경을 바꾸면 삭제 확인을 처음부터 다시 받는다.
  useEffect(() => () => setClearing(null), [open, env.id]);
  useEffect(() => {
    if (!open) return;
    // 막대가 길거나 창이 작으면 목록이 화면 아래로 열린다.
    panel.current?.scrollIntoView({ block: 'nearest' });
    const outside = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  const pick = (key: string) => void attempt(() => api.selectSession({ envId: env.id, key }));
  const radio = (key: string, label: string) => (
    <input type="radio" name="session" className="mt-0.5 accent-info" aria-label={`${label} 세션 사용`} autoFocus={env.sessionKey === key} checked={env.sessionKey === key} onChange={() => pick(key)} />
  );

  return (
    <div ref={box} className="min-w-0">
      <button ref={button} type="button" className="btn btn-sm max-w-[240px]" aria-haspopup="dialog" aria-expanded={open} aria-label={`세션 선택: ${name}`} onClick={() => setOpen(!open)}><span className="truncate">세션: {name}</span><span aria-hidden>{open ? '▴' : '▾'}</span></button>
      {open && (
        <div ref={panel} tabIndex={-1} role="dialog" aria-label="세션 선택" className="outline-none absolute top-full left-0 z-10 mt-1 flex max-h-[min(400px,55vh)] w-[460px] max-w-full flex-col rounded-lg border border-line bg-surface text-xs shadow-xl">
          <p className="border-b border-line px-3 py-2 break-words"><b>{env.name}</b> 환경에서 쓸 세션</p>
          <ul className="min-h-0 flex-1 overflow-y-auto">
            <li className="border-b border-line px-3 py-2"><label className="flex cursor-pointer items-start gap-2">{radio(GUEST, '비로그인')}<span><b>🔓 비로그인</b><span className="block text-[11px]">로그인하지 않은 상태로 실행합니다.</span></span></label></li>
            {site.profiles.map((p) => {
              const s = env.sessions.find((x) => x.profileKey === p.key)!;
              const { status } = s.login;
              const header = headerLabel(s);
              return (
                <li key={p.key} data-status={s.status} className="border-b border-line px-3 py-2">
                  <label className="flex cursor-pointer items-start gap-2">{radio(p.key, p.name)}
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1"><b className="min-w-0 break-words">{p.name}</b><span className={status === 'ready' || status === 'none' ? '' : 'font-semibold text-warn'}>{SESSION_LABEL[status]}</span>{header && <span className={s.headersStatus === 'ready' ? '' : 'font-semibold text-warn'}>{header}</span>}</span>
                      {p.memo && <span className="mt-1 block"><PlainTag><span className="whitespace-normal break-words">{p.memo}</span></PlainTag></span>}
                      {when(s) && <span className="mt-0.5 block text-[11px]">{when(s)}</span>}
                      {s.note && <span className="mt-0.5 block text-[11px]">{s.note}</span>}
                    </span>
                  </label>
                  <div className="mt-1.5 flex flex-wrap gap-1.5 pl-[21px]">
                    <button type="button" className="btn btn-sm" aria-label={`${p.name} ${LOGIN[status]}`} disabled={locked} title={status === 'unavailable' ? '저장된 세션을 이어 열지 않고, 새로 로그인한 세션으로 바꿉니다.' : undefined}
                      onClick={() => { setOpen(false); void attempt(() => api.startLogin({ envId: env.id, profileKey: p.key })); }}>{LOGIN[status]}</button>
                    {/* 확인할 수 없는 세션은 정상일 수 있어, 한 번에 지우는 버튼을 두지 않는다. */}
                    {(status === 'ready' || status === 'expired' || status === 'damaged') && (
                      <button type="button" className="btn btn-sm" aria-label={`${p.name} 로그인 삭제`} disabled={locked} title="이 환경의 로그인 상태만 지웁니다. 세션 프로필은 남습니다."
                        onClick={() => { if (s.headersStatus !== 'none' && clearing !== p.key) return setClearing(p.key); setClearing(null); void attempt(() => api.clearSession({ envId: env.id, profileKey: p.key })); }}>{clearing === p.key ? '로그인만 삭제' : '로그인 삭제'}</button>
                    )}
                    <button type="button" className="btn btn-sm" aria-label={`${p.name} 인증 헤더`} onClick={() => setHeaders(p.key)}>인증 헤더</button>
                    <button type="button" className="btn btn-sm" aria-label={`${p.name} 편집`} onClick={() => setForm({ profile: p })}>편집</button>
                  </div>
                  {clearing === p.key && <p role="alert" className="mt-1.5 rounded-[7px] border border-warn p-2 text-[11px]">로그인만 지우고 인증 헤더는 남깁니다. <b>지운 뒤에는 인증 헤더만으로 실행하고 스캔합니다.</b> 헤더도 지우려면 [인증 헤더]에서 삭제해 주세요.</p>}
                </li>
              );
            })}
          </ul>
          <div className="px-3 py-2"><button type="button" className="btn btn-sm" disabled={site.profiles.length >= MAX_PROFILES} onClick={() => setForm({ profile: null })}>+ 새 세션 프로필</button></div>
        </div>
      )}
      {managed && <HeaderManager env={env} profile={managed} onClose={() => { setHeaders(null); button.current?.focus(); }} />}
      {form && <ProfileForm site={site} env={env} profile={form.profile} onClose={() => { setForm(null); button.current?.focus(); }} />}
    </div>
  );
}
