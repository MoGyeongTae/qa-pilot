import { useState } from 'react';
import type { ProviderKind, Settings } from '../../../shared/api';
import { api, useStore } from '../store';
import { Field, Header, keyClearNotice, keyToSave, Modal, VIEWPORT_LABEL } from '../util';
import { CliFields } from '../components/CliFields';
import { ThemePicker } from '../components/ThemePicker';

const PROVIDERS: Record<ProviderKind, string> = { anthropic: 'Anthropic (Claude)', gemini: 'Google (Gemini)', openai: 'OpenAI / OpenAI 호환 (Ollama 등)' };

export function SettingsScreen() {
  const app = useStore((s) => s.app);
  const attempt = useStore((s) => s.attempt);
  const notify = useStore((s) => s.notify);
  const [s, setS] = useState<Settings>(app!.settings);
  const [key, setKey] = useState('');
  const [testing, setTesting] = useState(false);
  const patch = (p: Partial<Settings>) => setS({ ...s, ...p });
  const models = s.models[s.provider];
  const setModel = (p: Partial<typeof models>) => patch({ models: { ...s.models, [s.provider]: { ...models, ...p } } });
  const hasKey = app!.hasKey[s.provider];
  const weakKey = app!.weakKey[s.provider];
  const locked = useStore((x) => x.run !== null || !!x.app?.login || !!x.app?.scanning || x.scan !== null);
  /** 모든 세션 삭제를 확인하는 동안 지워질 수 */
  const [clearing, setClearing] = useState<{ total: number; unavailable: number; headers: number } | null>(null);
  const num = (k: 'maxSteps' | 'timeoutSec' | 'slowApiMs' | 'crawlDepth' | 'crawlPages') => ({ type: 'number', className: 'input w-full', value: Number.isNaN(s[k]) ? '' : s[k], onChange: (e: React.ChangeEvent<HTMLInputElement>) => patch({ [k]: e.target.valueAsNumber }) });

  // API 주소가 바뀌면 이전 키가 지워지므로 설정을 먼저 저장한 뒤 새 키를 등록한다.
  const save = () => attempt(async () => {
    const { keyClearReason } = await api.saveSettings(s);
    const newKey = keyToSave(s.connection, key);
    if (newKey) {
      await api.setApiKey({ provider: s.provider, key: newKey }).catch((e: Error) => {
        throw new Error([e.message, keyClearNotice(keyClearReason, null)].filter(Boolean).join(' '));
      });
    }
    setKey('');
    const notice = keyClearNotice(keyClearReason, newKey ? s.provider : null);
    notify(notice ? 'err' : 'ok', notice ?? '설정을 이 PC에 저장했습니다.');
    return { notice };
  });
  const test = async () => {
    setTesting(true);
    const saved = await save();
    // 결과가 키를 지웠다는 안내를 바로 덮으므로 함께 보인다.
    const show = (kind: 'ok' | 'err', message: string) => notify(saved?.notice ? 'err' : kind, [message, saved?.notice].filter(Boolean).join(' '));
    if (saved) await api.testProvider().then((r) => show('ok', r.message), (e: Error) => show('err', e.message));
    setTesting(false);
  };

  return (
    <>
      <Header title="설정" sub="API 키, 로그인 세션, 인증 헤더는 내 PC에만 저장됩니다. 모두 OS 암호화로 보관하며 화면에 다시 표시하지 않습니다.">
        <button type="button" className="btn btn-sm" disabled={testing} onClick={() => void test()}>{testing ? '확인 중...' : '저장 후 연결 테스트'}</button>
        <button form="settings-form" className="btn btn-primary btn-sm">저장</button>
      </Header>
      <ThemePicker />
      <form id="settings-form" className="grid grid-cols-2 items-start gap-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <section className="card p-3.5">
          <h2 className="mb-2.5 text-[13px] font-bold">AI 연결</h2>
          <div role="radiogroup" aria-label="AI 연결 방식" className="mb-3 grid grid-cols-2 gap-1 rounded-lg border border-line bg-canvas p-1">
            {([['api', 'API Key (BYOK)'], ['cli', '로컬 CLI']] as const).map(([value, label]) => (
              <label key={value} className={`cursor-pointer rounded-md px-2 py-1.5 text-center text-xs font-semibold has-focus-visible:outline-2 has-focus-visible:outline-info ${s.connection === value ? 'bg-hover inset-ring inset-ring-line' : 'text-dim'}`}>
                <input type="radio" name="connection" className="sr-only" checked={s.connection === value} onChange={() => { patch({ connection: value }); setKey(''); }} />{label}
              </label>
            ))}
          </div>
          {s.connection === 'cli' ? <CliFields value={s.cli} onChange={(cli) => patch({ cli })} /> : <>
          <Field label="기본 프로바이더">
            <select className="input w-full" value={s.provider} onChange={(e) => { patch({ provider: e.target.value as ProviderKind }); setKey(''); }}>
              {(Object.keys(PROVIDERS) as ProviderKind[]).map((p) => <option key={p} value={p}>{PROVIDERS[p]}{app!.hasKey[p] ? ' · 키 등록됨' : ''}</option>)}
            </select>
          </Field>
          {s.provider === 'openai' && (
            <>
              <Field label="API 주소 (Base URL)" hint="비우면 공식 OpenAI. 호환 서버 예: http://localhost:11434/v1 — 주소를 바꾸면 기존 키는 삭제됩니다."><input className="input w-full font-mono" value={s.openaiBaseUrl} onChange={(e) => patch({ openaiBaseUrl: e.target.value })} placeholder="https://api.openai.com/v1" /></Field>
              <Field label="API 형식">
                <select className="input w-full" value={s.openaiApi} onChange={(e) => patch({ openaiApi: e.target.value as Settings['openaiApi'] })}>
                  <option value="auto">자동 (공식은 Responses, 호환 서버는 Chat Completions)</option><option value="responses">Responses</option><option value="chat">Chat Completions</option>
                </select>
              </Field>
            </>
          )}
          <Field label="API Key (로컬 암호화 보관)">
            <span className="flex gap-2">
              <input className="input min-w-0 flex-1" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder={hasKey ? '•••••••••••• 등록됨 (바꾸려면 새 키 입력)' : 'API Key 입력'} />
              {(hasKey || weakKey) && <button type="button" className="btn btn-sm btn-danger" onClick={() => void attempt(async () => { await api.setApiKey({ provider: s.provider, key: '' }); notify('ok', 'API Key를 삭제했습니다.'); })}>삭제</button>}
            </span>
          </Field>
          {weakKey && <p role="alert" className="mb-2.5 rounded-[7px] border border-warn p-2 text-[11px]"><b>저장된 키가 사실상 평문입니다.</b> 키링 없이 누구나 아는 고정 키로 저장된 것이라 쓰지 않습니다. 삭제하거나, 키링을 켜고 앱을 다시 시작한 뒤 새로 등록해 주세요.</p>}
          <Field label="기본 모델 (실행)"><input className="input w-full font-mono" list="model-list" value={models.run} onChange={(e) => setModel({ run: e.target.value })} /></Field>
          <Field label="초안 생성용 모델">
            <select className="input w-full" value={s.draftMode} onChange={(e) => patch({ draftMode: e.target.value as Settings['draftMode'] })}>
              <option value="auto">자동 (저비용 모델로 초안 생성)</option><option value="single">단일 모델 사용 (기본 모델)</option>
            </select>
          </Field>
          {s.draftMode === 'auto' && <Field label="초안용 저비용 모델" hint="모델명은 직접 입력해 바꿀 수 있습니다."><input className="input w-full font-mono" list="model-list" value={models.draft} onChange={(e) => setModel({ draft: e.target.value })} /></Field>}
          <datalist id="model-list">{app!.suggestions[s.provider].map((m) => <option key={m} value={m} />)}</datalist>
          </>}
        </section>

        <section className="card p-3.5">
          <h2 className="mb-2.5 text-[13px] font-bold">실행 안전장치 &amp; 저장소</h2>
          <Field label="케이스당 최대 AI 스텝 (무한 루프 방지)"><input {...num('maxSteps')} min={1} max={50} /></Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label="케이스 타임아웃 (초)"><input {...num('timeoutSec')} min={10} max={1800} /></Field>
            <Field label="지연 API 기준 (ms)"><input {...num('slowApiMs')} min={100} max={60000} /></Field>
            <Field label="스캔 깊이 (Depth)"><input {...num('crawlDepth')} min={0} max={5} /></Field>
            <Field label="스캔 최대 페이지"><input {...num('crawlPages')} min={1} max={100} /></Field>
          </div>
          <Field label="기본 뷰포트">
            <select className="input w-full" value={s.defaultViewport} onChange={(e) => patch({ defaultViewport: e.target.value as Settings['defaultViewport'] })}><option value="pc">{VIEWPORT_LABEL.pc}</option><option value="mobile">{VIEWPORT_LABEL.mobile}</option></select>
          </Field>
          <label className="mb-2 flex items-center gap-2 text-xs"><input type="checkbox" checked={s.headed} onChange={(e) => patch({ headed: e.target.checked })} />기본으로 브라우저를 보며 실행 (Headed)</label>
          <fieldset className="mt-3 mb-3 rounded-[7px] border border-line p-2.5" aria-describedby="policy-help">
            <legend className="px-1 text-xs font-semibold">오류 판정 기준</legend>
            <p id="policy-help" className="mb-2 text-[11px]">화면 검증을 통과해도 등록 사이트에서 아래 오류가 나면 실패로 처리합니다. 케이스에 예상 오류로 등록한 것과 외부 사이트의 오류는 제외합니다.</p>
            {([['failOnHardErrors', '5xx · 미처리 예외 발생 시 실패'], ['failOn4xx', '1st-party 4xx(400~499) 발생 시 실패'], ['failOnConsoleError', 'console.error 발생 시 실패']] as const).map(([k, label]) => (
              <label key={k} className="mb-1.5 flex items-center gap-2 text-xs last:mb-0"><input type="checkbox" checked={s[k]} onChange={(e) => patch({ [k]: e.target.checked })} />{label}</label>
            ))}
          </fieldset>
          <label className="mb-1 flex items-center gap-2 text-xs"><input type="checkbox" role="switch" aria-describedby="heal-help" checked={s.selfHealingEnabled} onChange={(e) => patch({ selfHealingEnabled: e.target.checked })} />자가복구 (Self-Healing)</label>
          <p id="heal-help" className="mb-3 pl-5 text-[11px]">캐시로 실행하다 요소를 못 찾으면 AI가 대신할 요소를 찾아 이어서 실행합니다(케이스당 최대 2스텝, AI 사용량 발생). 찾은 요소는 내가 수락한 뒤에만 캐시에 반영됩니다.</p>
          <Field label="세션 자동 만료 기한" hint="로그인하거나 인증 헤더를 저장한 뒤 이 기간이 지난 세션으로는 실행하지 않습니다. 파일은 지우지 않으므로 기한을 늘리면 다시 쓸 수 있습니다.">
            <select className="input w-full" value={s.sessionDays} onChange={(e) => patch({ sessionDays: e.target.value as Settings['sessionDays'] })}>
              <option value="1">1일</option><option value="7">7일 (기본)</option><option value="30">30일</option><option value="never">만료 안 함</option>
            </select>
          </Field>
          <button type="button" className="btn btn-sm btn-danger mb-3" disabled={locked} title={locked ? '실행, 스캔, 로그인이 끝난 뒤 지울 수 있습니다.' : undefined} onClick={() => void attempt(async () => setClearing(await api.countSessions()))}>저장된 모든 세션 삭제</button>
          <Field label="로컬 데이터 폴더 (SQLite · 스크린샷 · 세션 · 인증 헤더)">
            <span className="flex gap-2"><input className="input min-w-0 flex-1 font-mono" readOnly value={app!.dataDir} /><button type="button" className="btn btn-sm" onClick={() => void attempt(() => api.openDataFolder())}>열기</button></span>
          </Field>
        </section>
      </form>
      {clearing && (
        <Modal title="저장된 모든 세션 삭제" onClose={() => setClearing(null)}>
          <p className="mb-2 text-xs">모든 사이트의 로그인 세션 <b>{clearing.total}개</b>를 지웁니다.{clearing.headers > 0 && <> 그중 <b>{clearing.headers}개</b>에 등록한 인증 헤더도 모두 지웁니다.</>} 세션의 이름과 메모, 케이스에 지정한 세션은 남고, 다시 로그인하거나 인증 헤더를 등록하면 쓸 수 있습니다.</p>
          {clearing.unavailable > 0 && <p className="mb-2 text-xs text-warn">지금 확인할 수 없는 세션 {clearing.unavailable}개도 지웁니다. 잠금이 풀리면 다시 쓸 수 있는 정상 세션일 수 있습니다.</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn btn-sm" autoFocus onClick={() => setClearing(null)}>취소</button>
            <button type="button" className="btn btn-sm btn-danger" onClick={() => { setClearing(null); void attempt(async () => { await api.clearAllSessions(); notify('ok', clearing.headers ? '저장된 모든 로그인 세션과 인증 헤더를 삭제했습니다.' : '저장된 모든 로그인 세션을 삭제했습니다.'); }); }}>모두 삭제</button>
          </div>
        </Modal>
      )}
    </>
  );
}
