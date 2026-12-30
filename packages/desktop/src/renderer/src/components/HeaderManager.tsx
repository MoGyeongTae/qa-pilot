import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent } from 'react';
import { MAX_AUTH_HEADERS, type EnvView, type ProfileView } from '../../../shared/api';
import { api, useStore } from '../store';
import { Field, focusLost, formatDateTime, Modal } from '../util';

const SHORT = '값이 6자보다 짧아 리포트, 로그, AI에 보내는 글에서 가리지 못합니다. 더 긴 값을 쓰는 것이 안전합니다.';
const LINE_BREAK = '붙여 넣은 값에 줄바꿈이 있어 넣지 않았습니다. 한 줄로 붙여 넣어 주세요.';

/** 한 환경의 한 세션에 등록한 인증 헤더를 관리한다. 저장한 값은 다시 볼 수 없다. */
export function HeaderManager({ env, profile, onClose }: { env: EnvView; profile: ProfileView; onClose: () => void }) {
  const locked = useStore((s) => s.run !== null || !!s.app?.login || !!s.app?.scanning || s.scan !== null);
  const s = env.sessions.find((x) => x.profileKey === profile.key);
  const [name, setName] = useState('');
  const [replacing, setReplacing] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  // 값은 React 상태에 두지 않고, 보내기 직전에 읽어 바로 지운다.
  const added = useRef<HTMLInputElement>(null);
  const replaced = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { (nameInput.current ?? closeButton.current)?.focus(); }, []);
  /** 일을 시작한 자리에 있거나 포커스가 사라졌을 때만 다음 자리로 옮긴다. 그사이 사용자가 옮긴 포커스는 뺏지 않는다. */
  const moveFrom = (from: Element | null) => (next: HTMLInputElement | null) => { if (focusLost() || document.activeElement === from) (next ?? closeButton.current)?.focus(); };
  /** 지우기를 시작한 자리. 이름 칸은 목록이 바뀐 뒤에 생길 수도 있어 그때까지 기다렸다가 옮긴다. */
  const leaving = useRef<{ from: Element | null } | null>(null);
  useEffect(() => {
    if (busy || !leaving.current || !nameInput.current) return;
    moveFrom(leaving.current.from)(nameInput.current);
    leaving.current = null;
  });
  if (!s) return null;
  const { headerNames: names, headersStatus: status } = s;
  const usable = status !== 'damaged' && status !== 'unavailable';
  const target = { envId: env.id, profileKey: profile.key };

  const erase = async (fn: () => Promise<string>) => { leaving.current = { from: document.activeElement }; if (!(await work(fn))) leaving.current = null; };
  const work = async (fn: () => Promise<string | { short: boolean }>) => {
    setBusy(true);
    setMessage(null);
    try {
      const r = await fn();
      setMessage(typeof r === 'string' ? { kind: 'ok', text: r } : r.short ? { kind: 'warn', text: `저장했습니다. ${SHORT}` } : { kind: 'ok', text: '암호화해 저장했습니다. 값은 다시 볼 수 없습니다.' });
      return true;
    } catch (e) {
      setMessage({ kind: 'err', text: (e as Error).message });
      return false;
    } finally {
      setBusy(false);
    }
  };
  /** 실패해도 값은 입력 칸에 남기지 않는다. */
  const take = (input: HTMLInputElement | null) => { const value = input?.value ?? ''; if (input) input.value = ''; return value; };
  const save = async (input: HTMLInputElement | null, header: string, replace: boolean) => {
    const value = take(input);
    const move = moveFrom(document.activeElement);
    if (!value.trim()) return setMessage({ kind: 'err', text: '헤더 값을 입력해 주세요.' });
    const ok = await work(() => api.saveHeader({ ...target, name: header, value, replace }).catch((e: Error) => { throw new Error(`${e.message} 입력한 값은 지웠으니 다시 붙여 넣어 주세요.`); }));
    if (!ok) return move(input);
    if (replace) setReplacing(null); else setName('');
    move(nameInput.current);
  };
  const paste = (e: ClipboardEvent<HTMLInputElement>) => {
    if (!/[\r\n]/.test(e.clipboardData.getData('text').trim())) return;
    e.preventDefault();
    setMessage({ kind: 'err', text: LINE_BREAK });
  };
  const submit = (e: FormEvent, fn: () => Promise<unknown>) => { e.preventDefault(); if (!busy) void fn(); };
  const secret = { type: 'password', autoComplete: 'new-password', spellCheck: false, onPaste: paste, disabled: locked } as const;
  const remove = (header: string) => {
    if (deleting !== header) return setDeleting(header);
    void erase(async () => { await api.deleteHeader({ ...target, name: header }); return `${header} 헤더를 삭제했습니다.`; }).then(() => { setDeleting(null); });
  };

  return (
    <Modal title="인증 헤더" onClose={onClose}>
      <p className="mb-2 text-xs break-words"><b>{env.name}</b> 환경 · <b>{profile.name}</b> 세션</p>
      <ul className="mb-3 list-disc pl-4 text-[11px] leading-relaxed">
        <li>1st-party 도메인 요청에만 전송합니다: <span className="font-mono break-all">{new URL(env.url).origin}</span> (<span className="font-mono">www.</span> 유무는 같은 주소로 봅니다)</li>
        <li>사이트가 같은 이름의 헤더를 보내면 등록한 값으로 덮어씁니다.</li>
        <li>로그인 창과 WebSocket 연결에는 붙지 않습니다. 화면에 나타난 값은 스크린샷에서 가리지 못합니다.</li>
      </ul>
      {s.headersNote && <p role="status" className="mb-3 rounded-[7px] border border-warn p-2.5 text-xs break-words">{s.headersNote}</p>}
      {status === 'damaged' && (
        <button type="button" className="btn btn-sm btn-danger mb-3" disabled={locked || busy} onClick={() => void erase(async () => { await api.clearHeaders(target); return '인증 헤더를 모두 삭제했습니다.'; })}>인증 헤더 모두 삭제</button>
      )}
      {usable && (
        <>
          <h3 className="mb-1 text-[11px]">등록한 헤더 ({names.length}/{MAX_AUTH_HEADERS}){s.headersExpiresAt !== null && ` · ${formatDateTime(s.headersExpiresAt)} ${status === 'expired' ? '만료됨' : '만료 예정'}`}</h3>
          {names.length === 0 ? <p className="card mb-3 p-3 text-xs">등록한 헤더가 없습니다.</p> : (
            <ul aria-label="등록한 인증 헤더" className="card mb-3 text-xs">
              {names.map((n) => (
                <li key={n} className="border-b border-line px-3 py-2 last:border-b-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 font-mono break-all"><b>{n}</b>: ••••••</span>
                    <span className="flex gap-1.5">
                      <button type="button" className="btn btn-sm" aria-label={`${n} 새 값으로 교체`} aria-expanded={replacing === n} disabled={locked || busy} onClick={() => { setMessage(null); setReplacing(replacing === n ? null : n); }}>새 값으로 교체</button>
                      <button type="button" className={`btn btn-sm ${deleting === n ? 'btn-danger' : ''}`} aria-label={`${n} ${deleting === n ? '정말 삭제' : '삭제'}`} disabled={locked || busy} onBlur={() => setDeleting((d) => (d === n ? null : d))} onClick={() => remove(n)}>{deleting === n ? '정말 삭제' : '삭제'}</button>
                    </span>
                  </div>
                  {replacing === n && (
                    <form className="mt-2 flex gap-2" onSubmit={(e) => submit(e, () => save(replaced.current, n, true))}>
                      <input ref={replaced} {...secret} autoFocus className="input min-w-0 flex-1 font-mono" aria-label={`${n}의 새 값`} placeholder="새 값" />
                      <button className="btn btn-primary btn-sm" disabled={locked || busy}>교체</button>
                    </form>
                  )}
                </li>
              ))}
            </ul>
          )}
          {names.length < MAX_AUTH_HEADERS && (
            <form aria-label="인증 헤더 추가" onSubmit={(e) => submit(e, () => save(added.current, name, false))}>
              <Field label="헤더 이름" hint="이름은 리포트에 그대로 보입니다. 토큰은 값 칸에만 넣어 주세요."><input ref={nameInput} className="input w-full font-mono" autoComplete="off" spellCheck={false} disabled={locked} value={name} onChange={(e) => setName(e.target.value)} placeholder="예: Authorization" /></Field>
              <Field label="헤더 값" hint="OS 암호화로 이 PC에만 저장하고, 저장한 뒤에는 다시 보여 주지 않습니다."><input ref={added} {...secret} className="input w-full font-mono" placeholder="예: Bearer …" /></Field>
              <button className="btn btn-primary btn-sm mb-3" disabled={locked || busy}>저장</button>
            </form>
          )}
        </>
      )}
      <div aria-live="polite">
        {locked && <p className="mb-3 text-xs">실행, 스캔, 로그인이 끝난 뒤 바꿀 수 있습니다.</p>}
        {message && <p role={message.kind === 'err' ? 'alert' : 'status'} className={`mb-3 text-xs break-words ${{ ok: 'text-ok', warn: 'text-warn', err: 'text-err' }[message.kind]}`}>{message.text}</p>}
      </div>
      <div className="flex justify-end"><button ref={closeButton} type="button" className="btn btn-sm" onClick={onClose}>닫기</button></div>
    </Modal>
  );
}
