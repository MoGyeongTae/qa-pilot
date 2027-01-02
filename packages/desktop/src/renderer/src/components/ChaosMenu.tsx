import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CHAOS_BLOCKED, type CaseView, type ChaosConfig, type EnvView, type SiteDetail, type ViewportKind } from '../../../shared/api';
import { api, useStore } from '../store';
import { focusLost, useLayer } from '../util';
import { isCached } from './CachePanel';

const MODES: [ChaosConfig['mode'], string, string][] = [
  ['double_click', '더블클릭 중복 요청', '버튼을 누르자마자 같은 버튼을 한 번 더 눌러, 같은 변경 요청이 두 번 나가는지 봅니다.'],
  ['api_delay', 'API 지연', '서버가 보낸 API 응답을 늦게 전달해, 기다리는 동안 화면이 버티는지 봅니다.'],
  ['api_error', 'API 오류', '서버에 보내지 않고 오류를 돌려주어, 화면이 비거나 로딩에서 멈추지 않는지 봅니다.'],
];
const DELAYS = [1500, 3000, 5000] as const;
const STATUSES = [500, 429] as const;

/** 하나만 고르는 버튼 묶음. 방향키로 옮길 수 있게 라디오로 만든다. */
function Choice<T extends string | number>({ label, name, value, options, onChange }: { label: string; name: string; value: T; options: readonly (readonly [T, ReactNode])[]; onChange: (v: T) => void }) {
  return (
    <fieldset className="mb-2.5 min-w-0">
      <legend className="mb-1 text-[11px] font-semibold">{label}</legend>
      <span className="flex flex-wrap gap-x-3.5 gap-y-1">
        {options.map(([v, text]) => <label key={v} className="inline-flex cursor-pointer items-center gap-1.5"><input type="radio" className="accent-info" name={name} checked={value === v} onChange={() => onChange(v)} />{text}</label>)}
      </span>
    </fieldset>
  );
}

/** 엣지케이스 공격을 고르고 시작하는 버튼과 창. reasonId는 공격할 수 없는 이유를 적은 요소다. */
export function ChaosMenu({ site, env, cases, selected, viewports, headed, reasonId }: { site: SiteDetail; env: EnvView; cases: CaseView[]; selected: CaseView[]; viewports: ViewportKind[]; headed: boolean; reasonId: string }) {
  const attempt = useStore((s) => s.attempt);
  const running = useStore((s) => s.run !== null);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<ChaosConfig['mode']>('double_click');
  const [delayMs, setDelay] = useState<(typeof DELAYS)[number]>(3000);
  const [statusCode, setStatus] = useState<(typeof STATUSES)[number]>(500);
  const [target, setTarget] = useState<'all_api' | 'first_api'>('all_api');
  const [scope, setScope] = useState<'selected' | 'all'>('selected');
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const blocked = !env.chaosAllowed;
  const shown = open && !blocked;
  useLayer(shown, () => {
    if (focusLost() || box.current?.contains(document.activeElement)) button.current?.focus();
    setOpen(false);
  }, panel);
  useEffect(() => {
    if (!shown) return;
    panel.current?.scrollIntoView({ block: 'nearest' });
    const outside = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [shown]);

  const targets = scope === 'selected' ? selected : cases;
  const uncached = targets.filter((c) => !isCached(c, viewports)).length;
  const chaos: ChaosConfig = mode === 'double_click' ? { mode } : mode === 'api_delay' ? { mode, delayMs, target } : { mode, statusCode, target };
  const start = async () => {
    setBusy(true);
    const started = await attempt(() => api.startChaos({ siteId: site.id, envId: env.id, caseIds: targets.map((c) => c.id), viewports, headed, chaos }));
    setBusy(false);
    if (!started) return;
    button.current?.focus();
    setOpen(false);
  };

  return (
    <div ref={box} className="relative">
      {/* disabled로 막으면 키보드로 갈 수 없어 이유를 알 수 없다. 누를 수 없는 것으로만 알리고 포커스는 받는다. */}
      <button ref={button} type="button" className="btn btn-sm" aria-haspopup="dialog" aria-expanded={shown} aria-disabled={blocked} {...(blocked ? { 'aria-describedby': reasonId, title: CHAOS_BLOCKED } : {})} onClick={() => { if (!blocked) setOpen(!open); }}>⚡ 엣지케이스 공격</button>
      {shown && (
        <div ref={panel} tabIndex={-1} role="dialog" aria-label="엣지케이스 공격" className="absolute top-full right-0 z-10 mt-1 flex max-h-[min(520px,70vh)] w-[420px] flex-col rounded-lg border border-line bg-surface text-xs shadow-xl outline-none">
          <div className="min-h-0 flex-1 overflow-y-auto px-3 pt-2.5">
            <fieldset className="mb-2.5 min-w-0">
              <legend className="mb-1 text-[11px] font-semibold">공격 유형</legend>
              {MODES.map(([m, label, hint]) => (
                <label key={m} className="flex cursor-pointer items-start gap-2 py-1">
                  <input type="radio" name="chaos-mode" className="mt-0.5 accent-info" aria-label={label} aria-describedby={`chaos-${m}`} autoFocus={mode === m} checked={mode === m} onChange={() => setMode(m)} />
                  <span className="min-w-0"><b>{label}</b><span id={`chaos-${m}`} className="block text-[11px]">{hint}</span></span>
                </label>
              ))}
            </fieldset>
            {mode === 'api_delay' && <Choice label="지연 시간" name="chaos-delay" value={delayMs} options={DELAYS.map((d) => [d, `${d / 1000}초`] as const)} onChange={setDelay} />}
            {mode === 'api_error' && <Choice label="돌려줄 오류" name="chaos-status" value={statusCode} options={[[500, '500 서버 오류'], [429, '429 요청이 너무 많음']] as const} onChange={setStatus} />}
            {mode !== 'double_click' && <Choice label="대상 API" name="chaos-target" value={target} options={[['all_api', '모든 API'], ['first_api', '케이스마다 처음 보낸 API 1건']] as const} onChange={setTarget} />}
            <Choice label="공격할 케이스" name="chaos-scope" value={scope} options={[['selected', `선택한 케이스 (${selected.length})`], ['all', `전체 케이스 (${cases.length})`]] as const} onChange={setScope} />
            <p className="mb-2 rounded-[7px] border border-warn p-2 text-[11px] break-words"><b>공격은 {env.name} 환경에 실제 요청을 보냅니다.</b> 테스트 데이터가 중복되거나 바뀔 수 있습니다.</p>
            <p className="mb-2.5 text-[11px]">확정 캐시 · 자가복구 · 일반 회귀 기준에는 영향을 주지 않습니다.</p>
          </div>
          <div className="flex items-center justify-between gap-3 border-t border-line px-3 py-2.5">
            <span role="status" className="min-w-0 text-[11px] break-words"><b>{env.name}</b> · 케이스 {targets.length}개{viewports.length > 1 && ` × 화면 ${viewports.length}종`} · {uncached ? `캐시 없는 ${uncached}개는 AI 사용` : 'AI 사용 없음(0토큰)'}</span>
            <button type="button" className="btn btn-primary btn-sm shrink-0" disabled={running || busy || !targets.length} title={running ? '실행이 끝난 뒤 시작할 수 있습니다.' : undefined} onClick={() => void start()}>⚡ 공격 시작</button>
          </div>
        </div>
      )}
    </div>
  );
}
