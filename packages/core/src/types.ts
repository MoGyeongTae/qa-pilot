import type { ChaosReport, ResolvedChaos } from './chaos.js';

export type EnvKind = 'local' | 'staging' | 'prod';
export type ViewportKind = 'pc' | 'mobile';

export const VIEWPORTS: Record<ViewportKind, { width: number; height: number }> = {
  pc: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
};

/** 케이스를 실행하는 동안 나도 되거나(허용) 꼭 나야 하는(필수) 오류. 등록 사이트에서 난 오류에만 적용한다. */
export interface ExpectedErrorRule {
  kind: 'http' | 'console' | 'pageerror';
  /** kind가 http일 때만 쓴다. 400~599의 상태 코드나 범위. 없으면 모든 4xx·5xx */
  status?: number | '4xx' | '5xx';
  /** http는 주소, 나머지는 메시지에 들어 있는 문자열. 대소문자를 무시한다. 없으면 전부 */
  pattern?: string;
  /** true면 한 번 이상 나야 통과한다. */
  required?: boolean;
}

/** 체크리스트 한 줄. qa-spec.md와 1:1로 대응한다. */
export interface QaCase {
  code: string;
  title: string;
  steps: string;
  expected: string;
  path: string;
  enabled: boolean;
  /** 없으면 규칙이 적혀 있지 않은 것이라 가져올 때 기존 규칙을 그대로 둔다. 빈 배열은 규칙이 없다고 적은 것이다. */
  expectedErrors?: ExpectedErrorRule[];
  /** 이 케이스를 실행할 로그인 세션. 없으면 적혀 있지 않은 것이라 가져올 때 기존 지정을 그대로 둔다. */
  session?: SessionChoice;
}
/** current: 실행할 때 고른 세션, guest: 항상 비로그인, profile: 이름으로 가리킨 세션 */
export type SessionChoice = { kind: 'current' } | { kind: 'guest' } | { kind: 'profile'; name: string };
export interface QaSuite {
  name: string;
  cases: QaCase[];
}
export interface QaSpec {
  title: string;
  url: string;
  suites: QaSuite[];
  /** 형식이 틀린 줄과 이유. 있으면 가져오지 않는다. */
  problems?: string[];
}

export type StepActionType =
  | 'navigate'
  | 'click'
  | 'fill'
  | 'select_option'
  | 'press_key'
  | 'scroll'
  | 'wait'
  | 'go_back'
  | 'set_dialog_policy'
  | 'screenshot'
  | 'reload'
  | 'assert_text_visible'
  | 'assert_text_hidden'
  | 'assert_visible'
  | 'assert_url'
  | 'finish';

/** 리포트에 남기는 구조화된 동작. */
export interface StepAction {
  type: StepActionType;
  /** URL, 입력값, 키 등. 비밀번호 필드의 값은 마스킹된다. */
  value?: string;
  /** 사람이 읽는 Playwright 코드 형태의 로케이터. 재실행에는 CachedStep.locator를 쓴다. */
  locator?: string;
  /** AI가 본 대상 이름 (사람이 읽는 용도). */
  target?: string;
}

export interface StepRecord {
  index: number;
  title: string;
  action: StepAction;
  status: 'ok' | 'error';
  error?: string;
  url: string;
  durationMs: number;
  /** 산출물 폴더 기준 파일명. */
  screenshot?: string;
  /** 스텝을 만든 주체. */
  source: 'system' | 'ai' | 'cache';
}

// ── 스텝 캐시 ──
export type CachedAction =
  | 'goto' | 'click' | 'fill' | 'select' | 'press' | 'reload' | 'go_back' | 'scroll' | 'wait' | 'set_dialog'
  | 'assert_text_visible' | 'assert_text_hidden' | 'assert_visible' | 'assert_url';

/** 보이는 요소 중에서 찾는다. 저장할 때 실제로 조작한 요소 하나를 가리키는지 확인한 값이다. */
export interface CachedLocator {
  by: 'role' | 'label' | 'placeholder' | 'text' | 'testId' | 'css';
  /** role이면 역할 이름, 나머지는 찾을 문자열. */
  value: string;
  /** role의 접근성 이름 (정확히 일치). */
  name?: string;
  /** css일 때 요소가 바뀌었는지 알아보는 문구. */
  hasText?: string;
  /** 같은 요소가 여럿일 때 구분하는 바깥 영역. */
  within?: { selector: string; hasText?: string };
  /** 영역으로도 구분되지 않을 때의 순번. 재실행 때 전체 개수가 count와 다르면 모호한 것으로 보고 실패시킨다. */
  nth?: number;
  count?: number;
  /** 바깥에서 안쪽 순서의 iframe 선택자. */
  frame?: string[];
}

export interface CachedStep {
  action: CachedAction;
  /** 짧은 의도 설명. 화면 표시와 이후 복구에 쓴다. */
  intent: string;
  locator?: CachedLocator;
  /** 입력값, 선택값, 키, 방향, 초, 대화상자 정책(accept/dismiss), 검증할 문구. */
  value?: string;
  /** goto와 assert_url. Base URL 아래의 경로(쿼리·해시 포함). */
  relativePath?: string;
  /** Base URL의 하위 경로 밖이면 host. 이때 relativePath는 호스트 루트 기준이다. */
  relativeTo?: 'host';
  /** set_dialog에서 prompt에 넣을 값. */
  promptText?: string;
}

export interface CaseCache {
  version: number;
  specHash: string;
  steps: CachedStep[];
}

/** 캐시 실행이 요소를 찾지 못해 AI에 물어본 기록. 한 스텝에 하나다. */
export interface HealRecord {
  /** 1부터 센다. StepRecord.index와 같다. */
  stepIndex: number;
  intent: string;
  beforeLocator: CachedLocator;
  beforeText: string;
  /** 새 요소를 받아들였을 때만 있다. */
  afterLocator?: CachedLocator;
  afterText?: string;
  /** AI가 밝힌 이유. 화면에서 온 말이 섞일 수 있으므로 텍스트로만 보여 준다. */
  reason: string;
  /** 요소를 바꾸지 않은 이유. */
  error?: string;
  /** 새 요소를 조작하기 직전의 화면. 산출물 폴더 기준 파일명. */
  screenshot?: string;
  /** 그 화면에서 새 요소의 위치. 뷰포트에 대한 비율(0~1). */
  box?: { x: number; y: number; width: number; height: number };
}

/** self-healed: 캐시로 실행하다 AI가 요소를 다시 찾아 통과한 실행. 복구하고도 실패했으면 cached다. */
export const EXECUTION_MODES = ['ai', 'cached', 'self-healed'] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export type DiagnosticKind = 'console' | 'pageerror' | 'http' | 'network' | 'slow';
export interface Diagnostic {
  kind: DiagnosticKind;
  stepIndex: number;
  message: string;
  url?: string;
  method?: string;
  status?: number;
  durationMs?: number;
  requestBody?: string;
  responseBody?: string;
  location?: string;
  /** 등록 사이트에서 발생했는지 여부. false면 제3자 리소스. */
  firstParty: boolean;
  /** 실행할 때의 예상 오류 규칙에 맞았는지. 이 기능 전의 기록에는 없다. */
  expected?: true;
  /** 맞은 규칙 중에 필수 규칙이 있는지. */
  required?: true;
  /**
   * 기록만 하고 판정과 규칙에는 쓰지 않는 이유.
   * browser_message: 앱이 아니라 브라우저가 남긴 콘솔 문구, auto_request: 브라우저가 스스로 보낸 /favicon.ico 요청,
   * chaos_injected: 엣지케이스 공격이 서버 대신 돌려준 오류 응답
   */
  exempt?: 'browser_message' | 'auto_request' | 'chaos_injected';
}

/** 통과를 오류 기준으로 실패로 바꾼 이유. */
export interface ErrorVerdict {
  /** 예상하지 않은 실패 오류의 수. 기록 한도를 넘은 것도 센다. */
  unexpected: number;
  /** 그중 먼저 난 서로 다른 오류 몇 개 */
  reasons: string[];
  /** 나지 않은 필수 예상 오류 */
  missing: string[];
}

export type CaseStatus = 'passed' | 'failed' | 'blocked' | 'error' | 'max_steps' | 'timeout' | 'cancelled';

export interface CaseRunResult {
  status: CaseStatus;
  summary: string;
  /** AI가 낸 판정. 확정 에러로 뒤집힌 경우 status와 다를 수 있다. */
  aiVerdict?: 'pass' | 'fail' | 'blocked';
  steps: StepRecord[];
  diagnostics: Diagnostic[];
  /** 통과를 오류 기준으로 실패로 바꿨을 때만 있다. */
  errorVerdict?: ErrorVerdict;
  durationMs: number;
  usage: { inputTokens: number; outputTokens: number; llmCalls: number };
  /** 등록 사이트로 보낸 fetch/xhr 수. 브라우저를 열지 못해 세지 않았으면 없다. */
  apiCount?: number;
  executionMode: ExecutionMode;
  /** 캐시 실행이 실패했을 때 멈춘 스텝 번호. */
  failedStep?: number;
  /** AI 실행이 통과했고 다시 쓸 수 있을 때만 있다. */
  cache?: CaseCache;
  /** AI 실행은 통과했지만 캐시를 만들지 않은 이유. */
  cacheSkipReason?: string;
  /** 자가복구를 시도한 기록. 실패한 실행에도 남는다. */
  heals?: HealRecord[];
  /** 복구한 로케이터를 넣은 캐시. 끝까지 통과했을 때만 있고, 사용자가 수락하기 전에는 쓰지 않는다. */
  proposedCache?: CaseCache;
  /** 엣지케이스 공격으로 실행했을 때만 있다. 이때는 캐시와 자가복구 제안이 없다. */
  chaos?: ChaosReport;
  chaosConfig?: ResolvedChaos;
}
