import { AbortedError, abortReason } from './abort.js';
import { fromRelativePath, isAssertion, isMutation, matchesUrl } from './cache.js';
import { describeLocator, locatorMatchesNow, resolveLocator, textVisible } from './locator.js';
import { redactUrl, truncate } from './redact.js';
import { ACTION_TIMEOUT, CaseSession, START_TIMEOUT, type Outcome, type SessionOptions } from './session.js';
import type { CachedAction, CachedStep, CaseCache, StepAction, StepActionType } from './types.js';
import { isAllowedUrl } from './url.js';

/** 리포트의 동작 이름은 AI 실행과 같게 쓴다. */
const REPORT_TYPE: Partial<Record<CachedAction, StepActionType>> = { goto: 'navigate', select: 'select_option', press: 'press_key', set_dialog: 'set_dialog_policy' };

const ALREADY_TRUE = '첫 조작 전부터 통과 근거가 이미 모두 충족되어 있어 기능 동작 여부를 판별할 수 없습니다. 이전 실행 데이터가 남아 있는지 확인해 주세요.';
/** 첫 조작 전에 느린 API를 더 기다리는 한도. 화면 안정화(2초)로 끝나지 않은 요청이 있을 때만 쓴다. */
const API_WAIT = 3_000;

/** 저장된 스텝을 순서대로 실행한다. LLM을 받지도 부르지도 않는다. 실패하면 복구하지 않고 그 스텝에서 멈춘다. */
export class CachedRunner extends CaseSession<SessionOptions> {
  protected readonly mode = 'cached';
  protected readonly passedBy = '캐시 스텝은 모두 통과했지만';

  /** 화면을 처음 바꾸는 스텝과, 그 뒤에 확인할 통과 근거. */
  private readonly firstMutIdx: number;
  private readonly postAssertions: CachedStep[];
  private blocked = false;

  constructor(options: SessionOptions, private cache: CaseCache) {
    super(options);
    const { steps } = cache;
    this.firstMutIdx = steps.findIndex((s, i) => i > 0 && isMutation(s.action));
    this.postAssertions = this.firstMutIdx < 0 ? [] : steps.slice(this.firstMutIdx + 1).filter((s) => isAssertion(s.action));
  }

  protected async drive(): Promise<Outcome> {
    const { steps } = this.cache;
    for (const [i, step] of steps.entries()) {
      let error: string | undefined;
      try {
        error = await this.play(step, i);
      } catch (e) {
        const reason = this.signal.aborted ? abortReason(this.signal) : e;
        // 전체 제한 시간을 넘긴 경우에도 어느 스텝이었는지 남긴다.
        if (reason instanceof AbortedError && reason.reason === 'timeout') return { status: 'timeout', summary: `${i + 1}번 스텝(${step.intent}) 실행 중 ${reason.message}`, failedStep: i + 1 };
        throw e;
      }
      if (this.blocked) return { status: 'blocked', summary: ALREADY_TRUE, failedStep: i + 1 };
      if (error) {
        // 시작 페이지가 열리지 않으면 AI 실행과 같이 실행 오류로 본다.
        const status = i === 0 ? 'error' : 'failed';
        return { status, summary: `${i + 1}번 스텝(${step.intent})에서 실패했습니다: ${error}`, failedStep: i + 1 };
      }
    }
    const checks = steps.filter((s) => isAssertion(s.action)).length;
    return { status: 'passed', summary: `저장된 스텝 ${steps.length}개를 AI 호출 없이 실행했고, 검증 ${checks}개를 모두 확인했습니다.${this.firstMutIdx < 0 ? ' 조작 없이 첫 화면만 확인했습니다.' : ''}` };
  }

  private async play(step: CachedStep, index: number): Promise<string | undefined> {
    const url = step.relativePath === undefined ? undefined : fromRelativePath(step, this.o.baseUrl);
    const action: StepAction = {
      type: REPORT_TYPE[step.action] ?? (step.action as StepActionType),
      ...(step.locator ? { locator: describeLocator(step.locator) } : {}),
      ...(url ? { value: redactUrl(url) } : step.value !== undefined ? { value: truncate(step.value, 500) } : {}),
    };
    const { signal } = this;
    const record = await this.record('cache', step.intent, action, async () => {
      if (url && !isAllowedUrl(url, this.allowed)) throw new Error('등록된 사이트 밖의 주소입니다.');
      switch (step.action) {
        case 'assert_text_visible':
        case 'assert_text_hidden':
          return this.expectText(step.value!, step.action === 'assert_text_visible', ACTION_TIMEOUT);
        case 'assert_url':
          return this.expect(() => matchesUrl(this.page.url(), url!), ACTION_TIMEOUT, () => `주소가 다릅니다. 기대: ${redactUrl(url!)}, 실제: ${redactUrl(this.page.url())}`);
        case 'assert_visible':
          await resolveLocator(this.page, step.locator!, ACTION_TIMEOUT, signal);
          return;
        default: {
          const find = async () => (step.locator ? resolveLocator(this.page, step.locator, ACTION_TIMEOUT, signal) : null);
          let target = await find();
          if (index === this.firstMutIdx && this.postAssertions.length) {
            let already = await this.alreadyTrue();
            // 목록 API가 늦으면 이전 데이터가 아직 안 보일 수 있다. 기다리는 동안 화면이 바뀌므로 요소도 다시 찾는다.
            if (!already && (await this.waitForApi(API_WAIT))) {
              already = await this.alreadyTrue();
              target = await find();
            }
            if (already) {
              this.blocked = true;
              throw new Error(ALREADY_TRUE);
            }
          }
          await this.operate({
            action: step.action, ...(step.value !== undefined ? { value: step.value } : {}), ...(url ? { url } : {}), ...(step.promptText !== undefined ? { promptText: step.promptText } : {}),
            ...(index === 0 ? { timeoutMs: START_TIMEOUT } : {}),
          }, target);
        }
      }
    }, !isAssertion(step.action));
    return record.error;
  }

  /** 조작하기 전인데 통과 근거가 모두 참인지 기다리지 않고 한 번만 본다. */
  private async alreadyTrue(): Promise<boolean> {
    for (const s of this.postAssertions) {
      const holds = s.action === 'assert_url' ? matchesUrl(this.page.url(), fromRelativePath(s, this.o.baseUrl))
        : s.action === 'assert_visible' ? await locatorMatchesNow(this.page, s.locator!)
        : (await textVisible(this.page, s.value!)) === (s.action === 'assert_text_visible');
      if (!holds) return false;
    }
    return true;
  }
}
