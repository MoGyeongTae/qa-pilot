import type { QaCase, QaSpec, QaSuite } from './types.js';

const enc = (s: string) => s.trim().replace(/<br>/g, '\\<br>').replace(/\r?\n/g, '<br>');
const dec = (s: string) => s.trim().replace(/(?<!\\)<br>/g, '\n').replace(/\\<br>/g, '<br>');
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

export const formatCode = (n: number) => `TC-${String(n).padStart(2, '0')}`;

export function serializeQaSpec(spec: QaSpec): string {
  const out = [`# QA Spec: ${oneLine(spec.title)}`, '', '<!-- qa-pilot:v1 -->', `- URL: ${spec.url}`, ''];
  for (const suite of spec.suites) {
    out.push(`## ${oneLine(suite.name)}`, '');
    for (const c of suite.cases) {
      out.push(`- [${c.enabled ? 'x' : ' '}] ${c.code}: ${oneLine(c.title)}`);
      if (c.path) out.push(`  - 경로: ${oneLine(c.path)}`);
      if (c.steps.trim()) out.push(`  - 절차: ${enc(c.steps)}`);
      if (c.expected.trim()) out.push(`  - 기대: ${enc(c.expected)}`);
    }
    out.push('');
  }
  return out.join('\n');
}

/** 사람이 손으로 쓴 파일도 받아들인다: 체크박스·코드·스위트 제목이 없어도 된다. */
export function parseQaSpec(markdown: string): QaSpec {
  const spec: QaSpec = { title: '', url: '', suites: [] };
  let suite: QaSuite | null = null;
  let current: QaCase | null = null;
  const used = new Set<string>();
  for (const line of markdown.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    let m: RegExpExecArray | null;
    if ((m = /^#\s+(?:QA Spec:\s*)?(.+)$/i.exec(line))) {
      spec.title ||= m[1]!.trim();
    } else if ((m = /^#{2,4}\s+(.+)$/.exec(line))) {
      suite = { name: m[1]!.trim(), cases: [] };
      spec.suites.push(suite);
      current = null;
    } else if (!suite && (m = /^[-*]\s+URL:\s*(\S+)\s*$/i.exec(line))) {
      spec.url = m[1]!;
    } else if (current && (m = /^\s{2,}[-*]\s+(경로|절차|기대|path|steps|expected)\s*:\s*(.*)$/i.exec(line))) {
      const key = m[1]!.toLowerCase();
      if (key === '경로' || key === 'path') current.path = m[2]!.trim();
      else if (key === '절차' || key === 'steps') current.steps = dec(m[2]!);
      else current.expected = dec(m[2]!);
    } else if ((m = /^[-*]\s+(?:\[([ xX])\]\s+)?(?:(TC-\d+)\s*[:.]\s*)?(.+)$/.exec(line))) {
      if (!suite) {
        suite = { name: '기본', cases: [] };
        spec.suites.push(suite);
      }
      let code = m[2] ?? '';
      if (used.has(code)) code = '';
      if (code) used.add(code);
      current = { code, title: m[3]!.trim(), steps: '', expected: '', path: '', enabled: m[1] === undefined || m[1].toLowerCase() === 'x' };
      suite.cases.push(current);
    }
  }
  let n = 0;
  for (const c of spec.suites.flatMap((s) => s.cases)) {
    if (c.code) continue;
    do n++; while (used.has(formatCode(n)));
    c.code = formatCode(n);
    used.add(c.code);
  }
  spec.suites = spec.suites.filter((s) => s.cases.length > 0);
  return spec;
}
