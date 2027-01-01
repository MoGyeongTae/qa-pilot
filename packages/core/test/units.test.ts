import { describe, expect, it } from 'vitest';
import {
  buildAnthropicBody, buildChatBody, buildGeminiBody, buildResponsesBody, checkBaseUrl, compressMap, inferEnvKind, isAllowedUrl, normalizeUrl,
  parseAnthropicResponse, parseChatResponse, parseChecklist, parseGeminiResponse, parseQaSpec, parseResponsesResponse, parseSiteUrl, passesPathFilter,
  QA_TOOLS, redactBody, redactUrl, serializeQaSpec, toUrlPattern, UrlDeduper, type LlmRequest, type QaSpec,
} from '../src/index.js';
import { cachedActionOf, toolNameOf } from '../src/actions.js';
import { evaluateDiagnostics } from '../src/errorCollector.js';
import { parseHealAnswer } from '../src/healer.js';
import { hasSecretQuery } from '../src/redact.js';
import { validateToolCall } from '../src/tools.js';

describe('URL', () => {
  it('동적 구간을 패턴으로 바꾼다', () => {
    const p = (s: string) => toUrlPattern(`https://a.com${s}`);
    expect(p('/product/12')).toBe('/product/:id');
    expect(p('/u/3f2504e0-4f89-41d3-9a0c-0305e82c3301/edit')).toBe('/u/:id/edit');
    expect(p('/log/2026-12-28')).toBe('/log/:date');
    expect(p('/post/hello-world-42')).toBe('/post/:slug');
    expect(p('/list?page=2&utm_source=x&a=1')).toBe('/list?a&page');
    expect(p('/privacy-policy')).toBe('/privacy-policy');
    expect(p('/app#/users/9')).toBe('/app#/users/:id');
    expect(p('/app#section')).toBe('/app');
  });
  it('같은 패턴과 형제 슬러그가 많은 경로를 건너뛴다', () => {
    const d = new UrlDeduper(3);
    expect(d.accept('https://a.com/product/1')).toBe(true);
    expect(d.accept('https://a.com/product/2')).toBe(false);
    expect(['a', 'b', 'c', 'd', 'e'].map((s) => d.accept(`https://a.com/blog/${s}`))).toEqual([true, true, true, false, false]);
    expect(d.skipped).toBe(3);
  });
  it('정규화와 경로 필터', () => {
    expect(normalizeUrl('/b/?z=1&a=2&gclid=q#x', 'https://a.com')).toBe('https://a.com/b?a=2&z=1');
    expect(normalizeUrl('javascript:alert(1)')).toBeNull();
    expect(passesPathFilter('/admin/users', [], ['/admin/**'])).toBe(false);
    expect(passesPathFilter('/admin', [], ['/admin/**'])).toBe(false);
    expect(passesPathFilter('/administrator', [], ['/admin/**'])).toBe(true);
    expect(passesPathFilter('/shop/a', ['/shop/*'])).toBe(true);
    expect(passesPathFilter('/shop/a/b', ['/shop/*'])).toBe(false);
  });
  it('입력 검증과 도메인 제한', () => {
    expect(parseSiteUrl('localhost:3000').href).toBe('http://localhost:3000/');
    expect(parseSiteUrl('example.com').href).toBe('https://example.com/');
    expect(() => parseSiteUrl('file:///c:/x')).toThrow();
    expect(() => parseSiteUrl('https://u:p@a.com')).toThrow();
    const hosts = ['example.com', 'localhost:3000'];
    expect(isAllowedUrl('https://www.example.com/x', hosts)).toBe(true);
    expect(isAllowedUrl('https://example.com.evil.io', hosts)).toBe(false);
    expect(isAllowedUrl('https://example.com@evil.io', hosts)).toBe(false);
    expect(isAllowedUrl('http://localhost:3001', hosts)).toBe(false);
    expect(isAllowedUrl('file:///etc/passwd', hosts)).toBe(false);
    expect(['http://192.168.0.2', 'https://stg.a.com', 'https://a.com'].map((u) => inferEnvKind(new URL(u)))).toEqual(['local', 'staging', 'prod']);
  });
});

describe('민감정보 마스킹', () => {
  it('본문과 URL', () => {
    expect(redactBody('{"id":"a","password":"p","n":{"accessToken":"t"}}')).toBe('{"id":"a","password":"••••••","n":{"accessToken":"••••••"}}');
    expect(redactBody('id=a&passwd=zzz')).toBe('id=a&passwd=••••••');
    expect(redactUrl('https://a.com/?token=abc&q=1')).toBe('https://a.com/?token=***&q=1');
  });
  it.each([
    // 이름, 기록에서 가리는지, 캐시를 막는지
    ['access_token', true, true], ['passwd', true, true], ['apiKey', true, true], ['otp', true, true], ['code', true, true], ['State', true, true],
    ['card', true, false], ['cookie_id', true, false], ['pass', true, false], ['ssn', true, false], ['zipcode', false, false], ['q', false, false],
  ])('쿼리 이름 %s: 가림 %s, 캐시하지 않음 %s', (key, masked, refused) => {
    expect(redactUrl(`https://a.com/?${key}=v1`).includes('***')).toBe(masked);
    expect([hasSecretQuery(`/a?${key}=v1`), hasSecretQuery(`/a#${key}=v1`), hasSecretQuery(`/a?${key}=`)]).toEqual([refused, refused, false]);
  });
});

describe('qa-spec.md', () => {
  const spec: QaSpec = {
    title: '월간 가계부', url: 'https://a.com/',
    suites: [
      { name: '지출 · 수입', cases: [
        { code: 'TC-01', title: '지출 추가: 합계 반영', steps: '1. 추가 클릭\n2. <br> 태그 입력', expected: '합계가 바뀐다', path: '/tx', enabled: true },
        { code: 'TC-07', title: '[중요] 음수 차단', steps: '', expected: '', path: '', enabled: false },
      ] },
      { name: '로그인', cases: [{ code: 'TC-08', title: '로그인', steps: '', expected: '이동', path: '', enabled: true }] },
    ],
  };
  it('왕복해도 같다', () => expect(parseQaSpec(serializeQaSpec(spec))).toEqual(spec));
  it('CRLF도 왕복한다', () => expect(parseQaSpec(serializeQaSpec(spec).replace(/\n/g, '\r\n'))).toEqual(spec));
  it('손으로 쓴 느슨한 형식과 중복 코드를 처리한다', () => {
    const s = parseQaSpec('# 내 사이트\n- 첫 케이스\n- [ ] TC-01: 둘째\n* TC-01: 셋째\n## 빈 그룹\n');
    expect(s.suites).toHaveLength(1);
    expect(s.suites[0]!.cases.map((c) => [c.code, c.title, c.enabled])).toEqual([['TC-02', '첫 케이스', true], ['TC-01', '둘째', false], ['TC-03', '셋째', true]]);
  });
});

describe('초안·압축', () => {
  it('LLM JSON을 검증하고 코드를 매긴다', () => {
    const text = '```json\n{"suites":[{"name":"A","cases":[{"title":"t","path":"/product/:id","steps":"s","expected":"e"},{"title":" ","path":"","steps":"","expected":""}]}]}\n```';
    expect(parseChecklist(text, 5)).toEqual([{ name: 'A', cases: [{ code: 'TC-05', title: 't', path: '', steps: 's', expected: 'e', enabled: true }] }]);
    expect(() => parseChecklist('죄송합니다')).toThrow(/형식/);
    expect(() => parseChecklist('{"suites":[]}')).toThrow();
  });
  it('예산 안으로 줄인다', () => {
    const raw = Array.from({ length: 30 }, (_, n) => ({ pattern: `/p${n}`, data: { title: `t${n}`, buttons: Array.from({ length: 40 }, (_, i) => `버튼 ${n}-${i}`), inputs: [], links: [] } }));
    const map = compressMap('s', 'https://a.com', raw, [], ['a.com'], 4000);
    expect(JSON.stringify(map).length).toBeLessThanOrEqual(4000);
    expect(map.pages.length).toBeGreaterThan(3);
  });
});

describe('도구 인자 검증', () => {
  it.each([
    ['click', { ref: 'e12' }, true], ['click', { ref: 'text=삭제' }, false], ['click', {}, false], ['rm', {}, false],
    ['fill', { ref: 'f1e2', value: 3 }, false], ['finish', { verdict: 'ok', summary: 's' }, false],
  ])('%s %j', (name, args, ok) => expect(validateToolCall(name, args) === null).toBe(ok));
});

describe('프로바이더 변환', () => {
  const image = { mediaType: 'image/jpeg' as const, base64: 'QUJD' };
  const req = (raw: unknown): LlmRequest => ({
    system: 'SYS', tools: [QA_TOOLS[1]!],
    messages: [
      { role: 'user', text: '시작' },
      { role: 'assistant', text: '', toolCalls: [], raw },
      { role: 'tool', results: [{ callId: 'c1', name: 'click', text: '완료', image }, { callId: 'c2', name: 'click', text: '없음', isError: true }] },
    ],
  });
  const schema = { name: 'x', schema: { type: 'object' } };

  it('Anthropic', () => {
    const content = [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'tool_use', id: 'c1', name: 'click', input: { ref: 'e1' } }];
    const body = buildAnthropicBody('m', req(content)) as any;
    expect(body).toMatchObject({ model: 'm', system: 'SYS', max_tokens: 16000 });
    expect(body.messages[1]).toEqual({ role: 'assistant', content });
    expect(body.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: '완료' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } }] },
      { type: 'tool_result', tool_use_id: 'c2', is_error: true, content: [{ type: 'text', text: '없음' }] },
    ]);
    expect(body.tools[0].input_schema.required).toContain('ref');
    expect(body.tool_choice).toBeUndefined();
    expect((buildAnthropicBody('m', { system: '', messages: [], jsonSchema: schema }) as any).output_config.format).toEqual({ type: 'json_schema', schema: { type: 'object' } });
    const usage = { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 10 };
    expect(parseAnthropicResponse({ content, stop_reason: 'tool_use', usage } as any)).toMatchObject({ stop: 'tool', toolCalls: [{ id: 'c1', name: 'click', args: { ref: 'e1' } }], usage: { inputTokens: 11, outputTokens: 2 } });
    expect(parseAnthropicResponse({ content, stop_reason: 'max_tokens', usage } as any)).toMatchObject({ stop: 'length', toolCalls: [] });
    expect(parseAnthropicResponse({ content: [], stop_reason: 'refusal', usage } as any).stop).toBe('refusal');
  });

  it('Gemini Interactions', () => {
    const steps = [{ type: 'thought', signature: 'sig' }, { type: 'function_call', id: 'c1', name: 'click', arguments: { ref: 'e1' } }];
    const body = buildGeminiBody('g', { ...req(steps), jsonSchema: schema }) as any;
    expect(body).toMatchObject({ model: 'g', store: false, system_instruction: 'SYS' });
    expect(body.input).toEqual([
      { type: 'user_input', content: [{ type: 'text', text: '시작' }] }, ...steps,
      { type: 'function_result', name: 'click', call_id: 'c1', result: [{ type: 'text', text: '완료' }, { type: 'image', mime_type: 'image/jpeg', data: 'QUJD' }] },
      { type: 'function_result', name: 'click', call_id: 'c2', is_error: true, result: [{ type: 'text', text: '없음' }] },
    ]);
    expect(body.response_format).toEqual({ type: 'text', mime_type: 'application/json', schema: { type: 'object' } });
    expect(parseGeminiResponse({ status: 'requires_action', steps, usage: { total_input_tokens: 3, total_output_tokens: 1, total_thought_tokens: 2 } }))
      .toMatchObject({ stop: 'tool', toolCalls: [{ id: 'c1', args: { ref: 'e1' } }], usage: { inputTokens: 3, outputTokens: 3 }, raw: steps });
    expect(parseGeminiResponse({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: '안녕' }] }] })).toMatchObject({ text: '안녕', stop: 'end' });
    expect(parseGeminiResponse({ status: 'incomplete', steps })).toMatchObject({ stop: 'length', toolCalls: [] });
    expect(() => parseGeminiResponse({ status: 'failed' })).toThrow();
  });

  it('OpenAI Responses', () => {
    const output = [{ type: 'reasoning', encrypted_content: 'x' }, { type: 'function_call', call_id: 'c1', name: 'click', arguments: '{"ref":"e1"}' }];
    const body = buildResponsesBody('o', { ...req(output), jsonSchema: schema }) as any;
    expect(body).toMatchObject({ store: false, instructions: 'SYS', text: { format: { type: 'json_schema', strict: true } } });
    expect(body.input.slice(1, 3)).toEqual(output);
    expect(body.input[3]).toEqual({ type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: '완료' }, { type: 'input_image', image_url: 'data:image/jpeg;base64,QUJD', detail: 'auto' }] });
    expect(body.input[4]).toEqual({ type: 'function_call_output', call_id: 'c2', output: '없음' });
    expect(body.tools[0]).toMatchObject({ type: 'function', name: 'click', strict: false });
    expect(parseResponsesResponse({ status: 'completed', output })).toMatchObject({ stop: 'tool', toolCalls: [{ id: 'c1', args: { ref: 'e1' } }] });
    expect(parseResponsesResponse({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output })).toMatchObject({ stop: 'length', toolCalls: [] });
    expect(parseResponsesResponse({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }] })).toMatchObject({ stop: 'end', text: 'hi' });
  });

  it('OpenAI 호환 Chat Completions', () => {
    const raw = { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'click', arguments: '{"ref":"e1"}' } }] };
    const body = buildChatBody('o', req(raw)) as any;
    expect(body.messages.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'tool', 'user']);
    expect(body.messages[5].content[1].image_url.url).toBe('data:image/jpeg;base64,QUJD');
    expect(body.max_tokens).toBe(16000);
    expect(buildChatBody('o', req(raw), true)).toHaveProperty('max_completion_tokens');
    expect(parseChatResponse({ choices: [{ message: raw, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 2 } })).toMatchObject({ stop: 'tool', toolCalls: [{ id: 'c1', name: 'click', args: { ref: 'e1' } }], raw });
    expect(parseChatResponse({ choices: [{ message: raw, finish_reason: 'length' }] })).toMatchObject({ stop: 'length', toolCalls: [] });
  });

  it('API 주소는 https 또는 로컬 http만 허용한다', () => {
    expect(checkBaseUrl('http://localhost:11434/v1/')).toBe('http://localhost:11434/v1');
    expect(() => checkBaseUrl('http://api.example.com')).toThrow(/https/);
    expect(() => checkBaseUrl('nope')).toThrow();
  });
});

describe('공용 판정', () => {
  it('확정 오류는 설정을 껐을 때만 없는 것으로 본다', () => {
    const d = (extra: object) => ({ kind: 'http' as const, stepIndex: 1, message: '', status: 500, firstParty: true, ...extra });
    const list = [d({}), d({ status: 404 }), d({ firstParty: false }), d({ kind: 'pageerror', status: undefined }), d({ kind: 'console' })];
    expect([true, undefined, false].map((on) => evaluateDiagnostics(list, { ...(on === undefined ? {} : { failOnHardErrors: on }), failOn4xx: false }).unexpectedFailures)).toEqual([[list[0], list[3]], [list[0], list[3]], []]);
  });
  it('도구와 캐시 동작의 이름이 서로 맞고, 캐시하지 않는 도구는 이름이 없다', () => {
    const cached = QA_TOOLS.map((t) => [t.name, cachedActionOf(t.name as Parameters<typeof cachedActionOf>[0])] as const);
    expect(cached.filter(([, c]) => !c).map(([n]) => n)).toEqual(['screenshot', 'finish']);
    for (const [name, c] of cached) if (c) expect(toolNameOf(c)).toBe(name);
  });
  it('복구 답은 형식에 맞는 것이 하나일 때만 받고 골뱅이를 되돌린다', () => {
    const answer = (ref: string, reason = '') => JSON.stringify({ status: 'found', ref, reason });
    expect(parseHealAnswer(`설명 ${answer('f1e12', 'a\\u0040b')}`)).toEqual({ ref: 'f1e12', reason: 'a@b' });
    expect(parseHealAnswer('{"status":"not_found","ref":"","reason":"없음"}')).toEqual({ ref: null, reason: '없음' });
    for (const bad of ['', '{"status":"found"}', `${answer('e1')}${answer('e2')}`]) expect(() => parseHealAnswer(bad)).toThrow('AI 응답이 정해진 형식이 아닙니다.');
    expect(() => parseHealAnswer(answer('e1; drop'))).toThrow('AI가 요소를 올바르게 지정하지 않았습니다.');
  });
});
