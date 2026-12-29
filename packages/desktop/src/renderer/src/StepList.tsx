export interface StepItem { title: string; action: string; target: string | null; value: string | null; error?: string }

/** 스텝을 번호, 동작, 대상, 값으로 보여 준다. 워크스페이스의 캐시 미리보기와 리포트가 함께 쓴다. */
export function StepList({ items }: { items: StepItem[] }) {
  return (
    <ol className="font-mono text-[11px] select-text">
      {items.map((s, i) => (
        <li key={i} className="flex gap-2 border-b border-line py-1 last:border-b-0">
          <span className="w-5 shrink-0 text-right">{i + 1}.</span>
          <span className="w-[130px] shrink-0 font-semibold">{s.action}</span>
          <span className="min-w-0 break-words">
            {s.title}{s.target && <> · {s.target}</>}{s.value !== null && <> = {JSON.stringify(s.value)}</>}
            {s.error && <span className="block text-err">{s.error}</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}
