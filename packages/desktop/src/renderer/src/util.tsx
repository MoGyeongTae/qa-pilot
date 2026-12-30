import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import type { KeyClearReason, ProviderKind, Settings, SiteSummary, ViewportKind } from '../../shared/api';

export const VIEWPORT_LABEL: Record<ViewportKind, string> = { pc: 'PC (1440×900)', mobile: '모바일 (390×844)' };
export const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };
/** 비율(%). 반올림 때문에 전부가 아닌데 100이 되거나, 하나라도 있는데 0이 되지 않게 한다. */
export function percent(n: number, total: number, digits = 1): number {
  if (!total || !n) return 0;
  if (n === total) return 100;
  const unit = 10 ** -digits;
  return Number(Math.min(100 - unit, Math.max(unit, (n / total) * 100)).toFixed(digits));
}
export const VIEWPORT_SHORT: Record<ViewportKind, string> = { pc: 'PC', mobile: '모바일' };
export const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}초`;

export const formatDateTime = (ms: number) => new Date(ms).toLocaleString('ko-KR');

/** 설정을 저장하면서 기존 OpenAI 키를 지웠다는 안내. 지우지 않았거나 새 OpenAI 키를 함께 저장했으면 null. keyFor는 함께 저장한 키의 제공자다. */
export function keyClearNotice(reason: KeyClearReason | null, keyFor: ProviderKind | null): string | null {
  if (!reason || keyFor === 'openai') return null;
  return `${reason === 'damaged' ? '저장된 설정이 손상되었거나 이전 API 주소를 확인할 수 없어 기존 OpenAI 키를 안전하게 삭제했습니다.' : 'API 주소가 바뀌어 기존 OpenAI 키를 삭제했습니다.'} 새 키를 등록해 주세요.`;
}

/** 설정과 함께 저장할 새 API Key. 로컬 CLI를 고르면 입력란이 숨으므로, 그 전에 적은 값은 저장하지 않는다. */
export const keyToSave = (connection: Settings['connection'], typed: string): string => (connection === 'api' ? typed.trim() : '');

export function ago(ms: number | null): string {
  if (!ms) return '실행 기록 없음';
  const min = Math.floor((Date.now() - ms) / 60_000);
  if (min < 1) return '방금 전';
  if (min < 60) return `${min}분 전`;
  if (min < 24 * 60) return `${Math.floor(min / 60)}시간 전`;
  return new Date(ms).toLocaleDateString('ko-KR');
}

export function SiteIcon({ site, size = 18 }: { site: Pick<SiteSummary, 'name' | 'favicon'>; size?: number }) {
  if (site.favicon) return <img src={site.favicon} alt="" width={size} height={size} className="shrink-0 rounded-[5px]" />;
  return (
    <span aria-hidden className="inline-flex shrink-0 items-center justify-center rounded-[5px] bg-info-soft text-[10px] font-bold text-info" style={{ width: size, height: size }}>
      {[...site.name][0] ?? '?'}
    </span>
  );
}

export function Header({ title, sub, children }: { title: ReactNode; sub: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2.5">
      <div className="min-w-0">
        <h1 className="flex items-center gap-2 text-base font-bold">{title}</h1>
        <p className="mt-0.5 text-xs text-dim">{sub}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}

export function Progress({ percent, label, text, tone = 'info' }: { percent: number; label: string; /** 화면 낭독기가 읽을 값 */ text?: string; tone?: 'info' | 'ok' | 'warn' | 'err' }) {
  const fill = { info: 'bg-info', ok: 'bg-ok', warn: 'bg-warn', err: 'bg-err' }[tone];
  return (
    <div role="progressbar" aria-label={label} aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-valuetext={text ?? `${percent}%`} className="my-2 h-1.5 overflow-hidden rounded-full bg-line">
      <div className={`h-full ${fill} transition-[width] duration-300`} style={{ width: `${percent}%` }} />
    </div>
  );
}

interface Layer { close: () => void }
/** 열려 있는 창과 메뉴. 나중에 연 것이 뒤에 있다. */
const layers: Layer[] = [];
const closeTop = (e: KeyboardEvent) => {
  // 한글 조합을 취소하는 Esc이거나, 누르고 있어 되풀이된 Esc면 닫지 않는다.
  if (e.key === 'Escape' && !e.isComposing && !e.repeat) layers.at(-1)?.close();
};
/** 포커스가 있던 요소가 사라졌는지. 창으로 되돌려 놓은 것도 아직 갈 곳이 정해지지 않은 것으로 본다. */
export const focusLost = () => !document.activeElement || document.activeElement === document.body || document.activeElement.matches('[role="dialog"]');
/**
 * Esc를 누르면 맨 위의 창 하나만 닫는다. 누른 버튼이 사라져 포커스가 문서로 떨어져도 되도록 문서에서 듣는다.
 * 맨 위의 창에서 포커스가 떨어졌으면 창으로 되돌린다. box에는 tabIndex가 있어야 한다.
 */
export function useLayer(open: boolean, close: () => void, box: RefObject<HTMLElement | null>): void {
  const layer = useRef<Layer>({ close }).current;
  useEffect(() => {
    if (!open) return;
    if (!layers.length) document.addEventListener('keydown', closeTop);
    layers.push(layer);
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      if (!layers.length) document.removeEventListener('keydown', closeTop);
    };
  }, [open, layer]);
  useEffect(() => {
    layer.close = close;
    if (open && layers.at(-1) === layer && focusLost()) box.current?.focus({ preventScroll: true });
  });
}

export function Modal({ title, onClose, wide = false, children }: { title: string; onClose: () => void; /** 코드처럼 넓은 내용 */ wide?: boolean; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useLayer(true, onClose, box);
  return (
    <div className="fixed inset-0 z-20 flex items-center justify-center bg-scrim p-6" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} className={`outline-none max-h-full w-full ${wide ? 'max-w-4xl' : 'max-w-lg'} overflow-auto rounded-[10px] border border-line bg-surface p-5 shadow-xl`}>
        <h2 className="mb-3.5 text-sm font-bold">{title}</h2>
        {children}
      </div>
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="mb-2.5 block text-[11px] text-dim">
      <span className="mb-1 block">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[10.5px] leading-snug">{hint}</span>}
    </label>
  );
}
