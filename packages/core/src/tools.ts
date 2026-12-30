import type { ToolDef } from './llm/index.js';
import type { StepActionType } from './types.js';

/** 스냅샷의 요소 ref. 예: e12, iframe 안이면 f1e12 */
export const REF_PATTERN = /^(f\d+)*e\d+$/;

const intent = { type: 'string', description: '이 스텝에서 하려는 일을 나타내는 짧은 한국어 문구. 예: 지출 추가 버튼 클릭' };
const ref = { type: 'string', description: '최신 페이지 스냅샷의 요소 ref. 예: e12' };

const text = { type: 'string', description: '화면에 있는 문구 그대로. 실행마다 바뀌는 번호나 시각은 넣지 않는다' };

function tool(name: StepActionType, description: string, properties: Record<string, unknown>, required: string[]): ToolDef {
  return { name, description, parameters: { type: 'object', additionalProperties: false, properties, required } };
}

export const QA_TOOLS: ToolDef[] = [
  tool('navigate', '등록된 사이트 안의 경로로 이동한다. 다른 도메인으로는 갈 수 없다.', { intent, path: { type: 'string', description: '/로 시작하는 경로' } }, ['intent', 'path']),
  tool('click', '요소를 클릭한다.', { intent, ref }, ['intent', 'ref']),
  tool('fill', '입력 필드의 기존 값을 지우고 새 값을 입력한다. submit이 true면 Enter까지 누른다.', { intent, ref, value: { type: 'string' }, submit: { type: 'boolean' } }, ['intent', 'ref', 'value']),
  tool('select_option', '드롭다운(select)에서 표시 이름 또는 값으로 옵션을 고른다.', { intent, ref, value: { type: 'string' } }, ['intent', 'ref', 'value']),
  tool('press_key', '키보드 키를 누른다. 예: Enter, Escape, Tab, ArrowDown', { intent, key: { type: 'string' } }, ['intent', 'key']),
  tool('scroll', '페이지를 스크롤한다.', { intent, direction: { type: 'string', enum: ['up', 'down'] } }, ['intent', 'direction']),
  tool('wait', '비동기 처리가 끝나기를 기다린다. 최대 5초.', { intent, seconds: { type: 'number' } }, ['intent', 'seconds']),
  tool('go_back', '이전 페이지로 돌아간다.', { intent }, ['intent']),
  tool('set_dialog_policy', '이후 뜨는 confirm/prompt 대화상자의 처리 방식을 정한다. 기본은 취소다. 대화상자를 띄우는 동작보다 먼저 호출한다.', { intent, accept: { type: 'boolean' }, prompt_text: { type: 'string' } }, ['intent', 'accept']),
  tool('reload', '현재 페이지를 새로고침한다.', { intent }, ['intent']),
  tool('assert_text_visible', '문구가 화면에 보이는지 코드로 확인하고 통과 근거로 남긴다. 다음 동작을 하면 사라질 중간 화면의 근거를 남길 때 쓴다.', { intent, text }, ['intent', 'text']),
  tool('assert_text_hidden', '앞에서 보이던 문구가 사라졌는지 코드로 확인하고 통과 근거로 남긴다.', { intent, text }, ['intent', 'text']),
  tool('assert_visible', '요소가 화면에 보이는지 코드로 확인하고 통과 근거로 남긴다.', { intent, ref }, ['intent', 'ref']),
  tool('assert_url', '현재 주소의 경로를 코드로 확인하고 통과 근거로 남긴다.', { intent, path: { type: 'string', description: '/로 시작하는 경로. 쿼리나 해시를 쓰면 그것까지 비교한다' } }, ['intent', 'path']),
  tool('screenshot', '스냅샷만으로 판단하기 어려운 시각적 상태를 확인할 때 현재 화면 이미지를 받는다.', { intent }, ['intent']),
  tool('finish', '검증을 끝내고 판정한다. 기대 결과를 화면에서 직접 확인했으면 pass, 기대와 다르면 fail, 로그인 필요·기능 없음 등으로 검증할 수 없으면 blocked.', {
    verdict: { type: 'string', enum: ['pass', 'fail', 'blocked'] },
    summary: { type: 'string', description: '판정 근거를 1~3문장 한국어로. 실제로 관찰한 내용만 쓴다.' },
    assertions: {
      type: 'array', description: 'pass일 때 필수. 기대 결과를 직접 증명하는 조건 1~3개. 늘 떠 있는 메뉴나 로고는 쓰지 않는다. 현재 화면에서 코드로 확인하고, 다음 실행부터 AI 없이 같은 조건으로 검증한다.',
      items: {
        type: 'object', additionalProperties: false, required: ['type', 'value'],
        properties: {
          type: { type: 'string', enum: ['text_visible', 'text_hidden', 'element_visible', 'url'] },
          value: { type: 'string', description: 'text_*: 화면의 문구 그대로, element_visible: 요소 ref, url: /로 시작하는 경로' },
        },
      },
    },
    first_screen_only: { type: 'boolean', description: '케이스가 시작 페이지를 열어 처음 보이는 것만 확인하라고 하면 true. 입력, 클릭, 이동, 추가, 삭제 같은 행동이나 그 결과를 말하는 케이스는 동작을 하지 않았어도 false' },
  }, ['verdict', 'summary']),
];

export type ToolArgs = Record<string, unknown>;

/** 모델이 만든 인자를 실행 전에 검증한다. 문제가 있으면 모델에게 돌려줄 메시지를 반환한다. */
export function validateToolCall(name: string, args: ToolArgs): string | null {
  const def = QA_TOOLS.find((t) => t.name === name);
  if (!def) return `알 수 없는 도구입니다: ${name}`;
  const schema = def.parameters as { properties: Record<string, { type: string; enum?: string[] }>; required: string[] };
  for (const key of schema.required) {
    // intent는 표시용이므로 빠져도 실행을 막지 않는다.
    if (key !== 'intent' && args[key] === undefined) return `필수 인자가 없습니다: ${key}`;
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = schema.properties[key];
    if (!prop || value === null) continue;
    if ((Array.isArray(value) ? 'array' : typeof value) !== prop.type) return `${key}는 ${prop.type}이어야 합니다.`;
    if (prop.enum && !prop.enum.includes(value as string)) return `${key}는 ${prop.enum.join(', ')} 중 하나여야 합니다.`;
  }
  if (typeof args.ref === 'string' && !REF_PATTERN.test(args.ref)) return 'ref는 스냅샷에 표시된 값(예: e12)이어야 합니다.';
  return null;
}
