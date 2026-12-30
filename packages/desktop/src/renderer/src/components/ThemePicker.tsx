import { THEMES } from '../../../shared/themes';
import { useStore } from '../store';

/** 설정 폼 밖에 둔다. 고르면 바로 저장되며, 폼에서 저장하지 않은 값과 섞이지 않아야 한다. */
export function ThemePicker() {
  const theme = useStore((s) => s.theme);
  const setTheme = useStore((s) => s.setTheme);
  return (
    <section className="card mb-3 p-3.5" aria-labelledby="theme-title">
      <h2 id="theme-title" className="mb-2.5 text-[13px] font-bold">테마 <span className="text-[11px] font-normal text-dim">고르면 바로 적용되고 저장됩니다.</span></h2>
      <div className="grid grid-cols-2 gap-3">
        {([['light', '라이트'], ['dark', '다크']] as const).map(([mode, label]) => (
          <fieldset key={mode} className="min-w-0">
            <legend className="mb-1.5 text-[11px] text-dim">{label}</legend>
            <div className="grid grid-cols-3 gap-2">
              {THEMES.filter((t) => t.mode === mode).map((t) => {
                const selected = t.id === theme;
                return (
                  <label key={t.id} className={`block cursor-pointer overflow-hidden rounded-lg border-2 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-info ${selected ? 'border-info' : 'border-line hover:border-dim'}`}>
                    <input type="radio" name="theme" value={t.id} className="sr-only" checked={selected} onChange={() => void setTheme(t.id)} />
                    {/* 미리보기는 data-theme을 다시 지정해 그 테마의 실제 토큰으로 그린다. */}
                    <span data-theme={t.id} aria-hidden className="flex h-12 bg-canvas">
                      <span className="w-1/4 border-r border-line bg-sidebar" />
                      <span className="flex flex-1 flex-col justify-center gap-1.5 px-2">
                        <span className="h-1 w-3/4 rounded-full bg-fg" />
                        <span className="h-1 w-1/2 rounded-full bg-dim" />
                        <span className="flex gap-1"><span className="h-2 w-5 rounded-sm bg-primary" /><span className="size-2 rounded-full bg-ok" /><span className="size-2 rounded-full bg-warn" /><span className="size-2 rounded-full bg-err" /><span className="size-2 rounded-full bg-info" /></span>
                      </span>
                    </span>
                    <span className={`flex items-center justify-between gap-1 border-t border-line px-2 py-1.5 text-[11px] ${selected ? 'font-bold' : ''}`}><span className="truncate">{t.name}</span><span aria-hidden>{selected && '✓'}</span></span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        ))}
      </div>
    </section>
  );
}
