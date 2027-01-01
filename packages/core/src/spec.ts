import { formatRule, parseExpectedErrors, readRule } from './expectedErrors.js';
import type { QaCase, QaSpec, QaSuite, SessionChoice } from './types.js';

const enc = (s: string) => s.trim().replace(/<br>/g, '\\<br>').replace(/\r?\n/g, '<br>');
const dec = (s: string) => s.trim().replace(/(?<!\\)<br>/g, '\n').replace(/\\<br>/g, '<br>');
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

const GUEST = '비로그인';
const CURRENT = '현재 선택된 세션';
/** 이름은 항상 따옴표로 감싼다. 이름이 `비로그인`과 같거나 줄바꿈처럼 보이는 글자가 있어도 뜻이 바뀌지 않는다. */
const formatSession = (s: SessionChoice): string => (s.kind === 'current' ? CURRENT : s.kind === 'guest' ? GUEST : JSON.stringify(s.name));
function readSession(text: string): SessionChoice {
  if (/^(비로그인|guest|none)$/i.test(text)) return { kind: 'guest' };
  if (/^(현재 ?(선택된 ?)?세션( ?사용)?|current)$/i.test(text)) return { kind: 'current' };
  let name = text;
  if (text.startsWith('"')) { try { name = JSON.parse(text) as string; } catch { name = ''; } }
  if (typeof name !== 'string' || !name.trim()) throw new Error(`세션은 "세션 이름", ${GUEST}, ${CURRENT} 가운데 한 형식으로 적어 주세요.`);
  return { kind: 'profile', name };
}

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
      if (c.session) out.push(`  - 세션: ${formatSession(c.session)}`);
      for (const rule of c.expectedErrors?.map(formatRule) ?? []) out.push(`  - 예상 오류: ${rule}`);
      if (c.expectedErrors?.length === 0) out.push('  - 예상 오류: 없음');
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
  const problems: string[] = [];
  const rules = new Map<QaCase, { line: number; raw: unknown }[]>();
  for (const [i, line] of markdown.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
    let m: RegExpExecArray | null;
    if ((m = /^#\s+(?:QA Spec:\s*)?(.+)$/i.exec(line))) {
      spec.title ||= m[1]!.trim();
    } else if ((m = /^#{2,4}\s+(.+)$/.exec(line))) {
      suite = { name: m[1]!.trim(), cases: [] };
      spec.suites.push(suite);
      current = null;
    } else if (!suite && (m = /^[-*]\s+URL:\s*(\S+)\s*$/i.exec(line))) {
      spec.url = m[1]!;
    } else if ((m = /^\s+[-*]\s+(?:예상 ?오류|expected errors?)\s*:\s*(.*)$/i.exec(line))) {
      const text = m[1]!.trim();
      if (!current) { problems.push(`${i + 1}번째 줄: 어느 케이스의 예상 오류인지 알 수 없습니다.`); continue; }
      const list = rules.get(current) ?? [];
      rules.set(current, list);
      if (/^(없음|none)$/i.test(text)) list.push({ line: i + 1, raw: null });
      else try { list.push({ line: i + 1, raw: readRule(text) }); } catch (e) { problems.push(`${i + 1}번째 줄: ${(e as Error).message}`); }
    } else if ((m = /^\s+[-*]\s+(?:세션|session)\s*:\s*(.*)$/i.exec(line))) {
      if (!current) problems.push(`${i + 1}번째 줄: 어느 케이스의 세션인지 알 수 없습니다.`);
      else if (current.session) problems.push(`${i + 1}번째 줄: 한 케이스에는 세션을 하나만 적을 수 있습니다.`);
      else try { current.session = readSession(m[1]!.trim()); } catch (e) { problems.push(`${i + 1}번째 줄: ${(e as Error).message}`); }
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
  for (const [c, list] of rules) {
    if (!list.length) continue; // 줄마다 이미 이유를 남겼다
    const line = list[0]!.line;
    if (list.some((r) => r.raw === null)) {
      if (list.length > 1) problems.push(`${line}번째 줄: "없음"은 다른 예상 오류와 함께 쓸 수 없습니다.`);
      else c.expectedErrors = [];
      continue;
    }
    try { c.expectedErrors = parseExpectedErrors(list.map((r) => r.raw)); } catch (e) { problems.push(`${line}번째 줄부터 (${c.code}): ${(e as Error).message}`); }
  }
  if (problems.length) spec.problems = problems;
  spec.suites = spec.suites.filter((s) => s.cases.length > 0);
  return spec;
}
