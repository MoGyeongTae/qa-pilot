import { useEffect, useMemo, useRef, useState } from 'react';
import type { CaseView, PlaywrightPreview } from '../../../shared/api';
import { api, useStore } from '../store';
import { focusLost, Modal, VIEWPORT_SHORT } from '../util';

const CHUNK = 100;
/** 줄 높이(px). leading-4와 같아야 아직 그리지 않은 부분의 높이가 맞는다. */
const LINE = 16;

/** 코드가 길어도 화면이 멈추지 않도록 100줄씩 나누고, 보이는 부분만 그리게 한다. */
function Code({ code }: { code: string }) {
  const chunks = useMemo(() => {
    const lines = code.split('\n');
    return Array.from({ length: Math.ceil(lines.length / CHUNK) }, (_, i) => {
      const part = lines.slice(i * CHUNK, (i + 1) * CHUNK);
      return { text: part.join('\n') + ((i + 1) * CHUNK < lines.length ? '\n' : ''), height: part.length * LINE };
    });
  }, [code]);
  return (
    <pre role="region" aria-label="Playwright 코드" tabIndex={0} className="max-h-[44vh] min-h-[160px] overflow-auto rounded-md border border-line bg-canvas p-3 font-mono text-[11px] leading-4 whitespace-pre select-text">
      {chunks.map((c, i) => <span key={i} className="block" style={{ contentVisibility: 'auto', containIntrinsicSize: `auto ${c.height}px` }}>{c.text}</span>)}
    </pre>
  );
}

/** Playwright 코드를 미리 보고 복사하거나 저장하는 창. item이 null이면 사이트 전체다. 복사하고 저장하는 코드는 main이 갖고 있는, 여기 보이는 것과 같은 코드다. */
export function PlaywrightExport({ siteId, envId, item, onClose }: { siteId: number; envId: number; item: CaseView | null; onClose: () => void }) {
  const attempt = useStore((s) => s.attempt);
  const notify = useStore((s) => s.notify);
  const [seen, setSeen] = useState<PlaywrightPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState<'copy' | 'save' | null>(null);
  const alive = useRef(true);
  const opener = useRef(document.activeElement);
  const caseId = item?.id;

  const load = async () => {
    try {
      const next = await api.previewPlaywright({ siteId, envId, ...(caseId === undefined ? {} : { caseId }) });
      if (alive.current) { setSeen(next); setError(null); }
    } catch (e) {
      if (alive.current) { setSeen(null); setError((e as Error).message); }
    }
  };
  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
      if (focusLost() && opener.current instanceof HTMLElement) opener.current.focus({ preventScroll: true });
    };
    // 창을 여는 동안 범위는 바뀌지 않는다.
  }, []);

  // 처리하는 동안 버튼을 잠그면 포커스가 사라지므로, 잠그지 않고 다시 누른 것만 무시한다.
  const run = async (kind: 'copy' | 'save') => {
    if (busy || !seen) return;
    setBusy(kind);
    setChanged(false);
    await attempt(async () => {
      let same = true;
      if (kind === 'copy') {
        same = await api.copyPlaywright({ id: seen.id });
        if (same) notify('ok', '코드를 클립보드에 복사했습니다.');
      } else {
        const r = await api.savePlaywright({ id: seen.id });
        same = r.status !== 'changed';
        if (r.status === 'saved') notify('ok', `저장했습니다: ${r.file}`);
      }
      if (!same) { await load(); if (alive.current) setChanged(true); }
    });
    if (alive.current) setBusy(null);
  };

  return (
    <Modal wide title={item ? `${item.code} Playwright 코드` : 'Playwright .spec.ts 내보내기'} onClose={onClose}>
      <div className="flex flex-col gap-2.5 text-xs">
        {!seen && !error && <p role="status">코드를 만드는 중입니다...</p>}
        {error && <p role="alert" className="rounded-md border border-l-4 border-line border-l-err px-3 py-2 break-words whitespace-pre-line select-text">{error}</p>}
        {changed && <p role="status" className="rounded-md border border-l-4 border-line border-l-warn px-3 py-2">미리 본 뒤에 캐시나 환경, 세션, 설정이 바뀌어 {error ? '복사하거나 저장하지 않았습니다.' : '복사하거나 저장하지 않고 코드를 새로 만들었습니다. 확인한 뒤 다시 눌러 주세요.'}</p>}
        {seen && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 break-words">
                <b>캐시된 {seen.cases}개 포함 · 미캐시 {seen.uncached}개 제외{seen.excluded.length > seen.uncached && ` · 그 밖에 ${seen.excluded.length - seen.uncached}건 제외`}</b>
                {seen.code && ` · 테스트 ${seen.tests}개`} · {seen.envName} 환경
              </p>
              {seen.code && (
                <span className="flex gap-1.5">
                  <button className="btn btn-sm" aria-busy={busy === 'copy'} onClick={() => void run('copy')}>클립보드 복사</button>
                  <button className="btn btn-primary btn-sm" aria-busy={busy === 'save'} onClick={() => void run('save')}>.spec.ts 파일 저장</button>
                </span>
              )}
            </div>
            {!seen.code && <p role="status">내보낼 케이스가 없어 코드를 만들지 않았습니다. {seen.uncached > 0 && '캐시는 AI 실행이 통과하면 생깁니다.'}</p>}
            {seen.excluded.length > 0 && (
              <section aria-label="제외한 케이스" className="rounded-md border border-l-4 border-line border-l-warn px-3 py-2">
                <b>코드에 넣지 않은 것 {seen.excluded.length}건</b>
                <ul tabIndex={0} aria-label="제외한 이유" className="mt-1 flex max-h-[96px] flex-col gap-1 overflow-auto">
                  {seen.excluded.map((x, i) => (
                    <li key={i} className="break-words"><span className="font-mono text-[11px]">{x.code}</span>{x.viewport && ` (${VIEWPORT_SHORT[x.viewport]})`} {x.title} — {x.reason}</li>
                  ))}
                </ul>
              </section>
            )}
            {seen.notices.length > 0 && <ul aria-label="안내" className="flex list-disc flex-col gap-0.5 pl-4 text-[11px]">{seen.notices.map((n) => <li key={n}>{n}</li>)}</ul>}
            {seen.code && <Code code={seen.code} />}
          </>
        )}
        <div className="flex justify-end"><button className="btn btn-sm" onClick={onClose}>닫기</button></div>
      </div>
    </Modal>
  );
}
