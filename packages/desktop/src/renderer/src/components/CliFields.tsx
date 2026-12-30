import { useCallback, useEffect, useState } from 'react';
import type { CliPreset, CliSettings, CliStatus } from '../../../shared/api';
import { api, useStore } from '../store';
import { Field } from '../util';
import { Pill } from './Badges';

const PRESETS: Record<CliPreset, string> = { gemini: 'Gemini CLI (gemini)', agy: 'Antigravity CLI (agy)', claude: 'Claude Code (claude)', codex: 'Codex CLI (codex)', custom: '사용자 지정' };

export function CliFields({ value, onChange }: { value: CliSettings; onChange: (v: CliSettings) => void }) {
  const attempt = useStore((s) => s.attempt);
  const [status, setStatus] = useState<CliStatus | null>(null);
  const { preset } = value;
  const path = value.paths[preset];
  const patch = (p: Partial<CliSettings>) => onChange({ ...value, ...p });

  // 응답이 늦게 와도 지금 선택한 CLI의 결과만 보여 준다.
  const detect = useCallback(() => {
    let current = true;
    setStatus(null);
    api.detectCli({ preset, path }).then((r) => current && setStatus(r), (e: Error) => current && setStatus({ preset, path: null, version: null, error: e.message }));
    return () => { current = false; };
  }, [preset, path]);
  useEffect(() => {
    let stop: (() => void) | undefined;
    const timer = setTimeout(() => { stop = detect(); }, 400);
    setStatus(null);
    return () => { clearTimeout(timer); stop?.(); };
  }, [detect]);

  return (
    <>
      <p className="mb-2.5 text-[11px] leading-snug text-dim">이 PC에 설치하고 로그인해 둔 AI CLI를 사용합니다. API Key는 필요 없습니다. 페이지 내용은 해당 CLI의 AI 서비스로 전송되고, 사용량은 그 계정에서 차감됩니다.</p>
      <Field label="CLI 종류">
        <select className="input w-full" value={preset} onChange={(e) => patch({ preset: e.target.value as CliPreset })}>
          {(Object.keys(PRESETS) as CliPreset[]).map((p) => <option key={p} value={p}>{PRESETS[p]}</option>)}
        </select>
      </Field>
      <div role="status" className="mb-2.5 rounded-[7px] border border-line bg-canvas px-2.5 py-2 text-[11px]">
        {!status ? <span className="text-dim">설치 상태 확인 중...</span> : (
          <>
            <Pill tone={status.path && !status.error ? 'ok' : 'warn'}>{!status.path ? '찾지 못함' : status.error ? '확인 필요' : '설치됨'}{status.version && ` · v${status.version}`}</Pill>
            <span className="mt-1 block break-all font-mono text-dim select-text">{status.path ?? status.error}</span>
            {status.path && status.error && <span className="mt-1 block text-dim">{status.error}</span>}
          </>
        )}
      </div>
      <Field label="실행 파일 경로" hint={preset === 'custom' ? '전체 경로를 지정해 주세요. (.exe, .cmd, .bat, .ps1)' : '비우면 자동으로 찾습니다.'}>
        <span className="flex gap-2">
          <input className="input min-w-0 flex-1 font-mono" value={path} onChange={(e) => patch({ paths: { ...value.paths, [preset]: e.target.value } })} placeholder={preset === 'custom' ? 'C:\\tools\\my-ai.cmd' : '자동 감지'} />
          <button type="button" className="btn btn-sm" onClick={() => void attempt(async () => { const p = await api.pickCliPath(); if (p) patch({ paths: { ...value.paths, [preset]: p } }); })}>찾아보기</button>
        </span>
      </Field>
      <Field label="모델명 (선택)" hint="비우면 CLI의 기본 모델을 사용합니다."><input className="input w-full font-mono" value={value.models[preset]} onChange={(e) => patch({ models: { ...value.models, [preset]: e.target.value } })} placeholder="기본 모델" /></Field>
      {preset === 'custom' && (
        <>
          <Field label="인자 (한 줄에 하나씩)" hint="프롬프트는 표준 입력(stdin)으로 전달하고 표준 출력 전체를 답으로 읽습니다. {model}은 모델명으로 바뀝니다.">
            <textarea className="input h-20 w-full resize-y font-mono" value={value.customArgs.join('\n')} onChange={(e) => patch({ customArgs: e.target.value.split('\n') })} placeholder={'--print\n--model\n{model}'} />
          </Field>
          <p role="note" className="mb-2.5 rounded-[7px] bg-warn-soft px-2.5 py-2 text-[11px] leading-snug text-warn">
            <b>주의:</b> 사용자 지정 CLI는 QA Pilot이 도구를 끌 수 없습니다. AI CLI가 파일 수정이나 명령 실행을 할 수 있다면, 검사하는 웹페이지에 숨은 지시로 이 PC가 피해를 볼 수 있습니다. 도구를 끄는 옵션을 인자에 직접 넣고, 믿을 수 있는 사이트에만 사용하세요.
          </p>
        </>
      )}
      <p className="text-[11px] leading-snug text-dim">{preset !== 'custom' && 'CLI의 파일·명령·웹 도구는 끄고 텍스트 답변만 받습니다. '}로컬 CLI는 화면 이미지를 볼 수 없어 텍스트 구조로만 판정합니다. 스텝마다 CLI를 새로 실행해 API보다 느리니, 시간 초과가 나면 케이스 타임아웃을 늘려 주세요.</p>
    </>
  );
}
