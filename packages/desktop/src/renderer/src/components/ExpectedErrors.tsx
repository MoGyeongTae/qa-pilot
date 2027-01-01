import { useRef, useState } from 'react';
import type { ExpectedErrorRule } from '../../../shared/api';
import { Field } from '../util';

const KIND: Record<ExpectedErrorRule['kind'], string> = { http: 'HTTP', console: 'Console', pageerror: '미처리 예외' };
const STATUSES = ['401', '403', '400', '404', '422', '4xx', '5xx'];
/** 편집 중인 규칙. 상태 코드는 고른 항목과 직접 입력한 값을 따로 둔다. */
interface Draft { key: number; kind: ExpectedErrorRule['kind']; status: string; custom: string; pattern: string; required: boolean }

let nextKey = 0;
const toDraft = (r: ExpectedErrorRule): Draft => {
  const status = r.status === undefined ? '' : String(r.status);
  const listed = !status || STATUSES.includes(status);
  return { key: nextKey++, kind: r.kind, status: listed ? status : 'custom', custom: listed ? '' : status, pattern: r.pattern ?? '', required: r.required === true };
};
const toRule = ({ kind, status, custom, pattern, required }: Draft): ExpectedErrorRule => {
  const code = status === 'custom' ? custom : status;
  return { kind, ...(kind === 'http' && code ? { status: code === '4xx' || code === '5xx' ? code : Number(code) } : {}), ...(pattern.trim() ? { pattern } : {}), ...(required ? { required } : {}) };
};

/** 케이스의 예상 오류 규칙 편집기. 값이 맞는지는 저장할 때 main이 확인한다. */
export function ExpectedErrorsEditor({ value, damaged, onChange }: { value: ExpectedErrorRule[]; /** 저장된 규칙을 읽을 수 없는지 */ damaged: boolean; onChange: (rules: ExpectedErrorRule[]) => void }) {
  const [drafts, setDrafts] = useState(() => value.map(toDraft));
  const [locked, setLocked] = useState(damaged);
  const add = useRef<HTMLButtonElement>(null);
  const [added, setAdded] = useState<number | null>(null);
  const update = (next: Draft[]) => { setDrafts(next); onChange(next.map(toRule)); };
  const patch = (key: number, p: Partial<Draft>) => update(drafts.map((d) => (d.key === key ? { ...d, ...p } : d)));
  return (
    <fieldset className="mb-3 min-w-0 rounded-[7px] border border-line p-2.5" aria-describedby="expected-help">
      <legend className="px-1 text-[11px] font-semibold">예상 오류</legend>
      <p id="expected-help" className="mb-2 text-[11px]">이 케이스에서 나는 것이 정상인 오류입니다. <b>발생 허용</b>은 나도 실패로 보지 않고, <b>필수 발생</b>은 한 번 이상 나야 통과합니다. 등록 사이트에서 난 오류에만 적용합니다.</p>
      {locked ? (
        <div role="alert" className="text-[11px]">
          <p className="mb-2"><b>저장된 규칙이 손상되어 읽을 수 없습니다.</b> 다시 작성해 저장할 때까지 이 케이스는 실행하지 않습니다.</p>
          <button type="button" className="btn btn-sm" onClick={() => { setLocked(false); update([]); }}>규칙 비우고 새로 작성</button>
        </div>
      ) : (
        <>
          {drafts.map((d, i) => (
            <div key={d.key} role="group" aria-label={`예상 오류 ${i + 1}`} className="mb-2 rounded-[7px] border border-line p-2 pb-0">
              <div className={`grid gap-2 ${d.kind === 'http' ? 'grid-cols-3' : 'grid-cols-2'}`}>
                <Field label="종류">
                  <select className="input w-full" autoFocus={d.key === added} value={d.kind} onChange={(e) => patch(d.key, { kind: e.target.value as Draft['kind'] })}>
                    {Object.entries(KIND).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                  </select>
                </Field>
                {d.kind === 'http' && (
                  <Field label="상태 코드">
                    <select className="input w-full" value={d.status} onChange={(e) => patch(d.key, { status: e.target.value })}>
                      {STATUSES.map((s) => <option key={s} value={s}>{s}{s === '4xx' ? ' (400~499)' : s === '5xx' ? ' (500~599)' : ''}</option>)}
                      <option value="custom">직접 입력</option><option value="">모든 4xx·5xx</option>
                    </select>
                  </Field>
                )}
                <Field label="판정">
                  <select className="input w-full" value={d.required ? 'required' : 'allowed'} onChange={(e) => patch(d.key, { required: e.target.value === 'required' })}>
                    <option value="allowed">발생 허용</option><option value="required">필수 발생</option>
                  </select>
                </Field>
              </div>
              <div className="flex items-end gap-2">
                {d.kind === 'http' && d.status === 'custom' && <span className="w-24 shrink-0"><Field label="코드 (400~599)"><input className="input w-full" type="number" min={400} max={599} required value={d.custom} onChange={(e) => patch(d.key, { custom: e.target.value })} /></Field></span>}
                <span className="min-w-0 flex-1">
                  <Field label={d.kind === 'http' ? '경로에 들어 있는 글자 (비우면 모든 주소)' : '메시지에 들어 있는 글자 (비우면 모든 메시지)'}>
                    <input className="input w-full font-mono" maxLength={200} value={d.pattern} onChange={(e) => patch(d.key, { pattern: e.target.value })} placeholder={d.kind === 'http' ? '/api/admin' : '예: 권한이 없습니다'} />
                  </Field>
                </span>
                <button type="button" className="btn btn-sm mb-2.5 shrink-0" aria-label={`예상 오류 ${i + 1} 삭제`} onClick={() => { update(drafts.filter((x) => x.key !== d.key)); add.current?.focus(); }}>삭제</button>
              </div>
            </div>
          ))}
          <button ref={add} type="button" className="btn btn-sm" disabled={drafts.length >= 20} onClick={() => { const d = toDraft({ kind: 'http', status: 403 }); setAdded(d.key); update([...drafts, d]); }}>+ 예상 오류 추가</button>
        </>
      )}
    </fieldset>
  );
}
