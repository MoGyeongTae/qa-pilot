import type { CachedAction, StepActionType } from './types.js';

/** 캐시에 저장하는 동작 이름과 AI가 부르는 도구 이름. 리포트에는 도구 이름을 쓴다. */
const TOOL_NAME: Record<CachedAction, StepActionType> = {
  goto: 'navigate', click: 'click', fill: 'fill', select: 'select_option', press: 'press_key', reload: 'reload', go_back: 'go_back', scroll: 'scroll', wait: 'wait', set_dialog: 'set_dialog_policy',
  assert_text_visible: 'assert_text_visible', assert_text_hidden: 'assert_text_hidden', assert_visible: 'assert_visible', assert_url: 'assert_url',
};
const CACHED_NAME = new Map((Object.entries(TOOL_NAME) as [CachedAction, StepActionType][]).map(([cached, tool]) => [tool, cached]));

export const toolNameOf = (action: CachedAction): StepActionType => TOOL_NAME[action];
/** 캐시에 남기지 않는 도구(screenshot, finish)면 undefined. */
export const cachedActionOf = (tool: StepActionType): CachedAction | undefined => CACHED_NAME.get(tool);
