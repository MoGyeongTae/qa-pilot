export type EnvKind = 'local' | 'staging' | 'prod';
export type ViewportKind = 'pc' | 'mobile';

export const VIEWPORTS: Record<ViewportKind, { width: number; height: number }> = {
  pc: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
};

/** 체크리스트 한 줄. qa-spec.md와 1:1로 대응한다. */
export interface QaCase {
  code: string;
  title: string;
  steps: string;
  expected: string;
  path: string;
  enabled: boolean;
}
export interface QaSuite {
  name: string;
  cases: QaCase[];
}
export interface QaSpec {
  title: string;
  url: string;
  suites: QaSuite[];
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
  | 'finish';

/** 재현과 (v0.2) 캐싱에 쓰는 구조화된 동작. */
export interface StepAction {
  type: StepActionType;
  /** URL, 입력값, 키 등. 비밀번호 필드의 값은 마스킹된다. */
  value?: string;
  /** Playwright 코드 형태의 안정적인 로케이터. v0.2 스텝 캐시/Self-Healing이 사용할 자리. */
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
  /** 스텝을 만든 주체. v0.2에서 'cache' | 'healed'가 추가될 자리. */
  source: 'system' | 'ai';
}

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
}

export type CaseStatus = 'passed' | 'failed' | 'blocked' | 'error' | 'max_steps' | 'timeout' | 'cancelled';

export interface CaseRunResult {
  status: CaseStatus;
  summary: string;
  /** AI가 낸 판정. 확정 에러로 뒤집힌 경우 status와 다를 수 있다. */
  aiVerdict?: 'pass' | 'fail' | 'blocked';
  steps: StepRecord[];
  diagnostics: Diagnostic[];
  durationMs: number;
  usage: { inputTokens: number; outputTokens: number; llmCalls: number };
}
