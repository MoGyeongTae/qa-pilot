import { AbortedError, abortReason } from './abort.js';
import { fromRelativePath, isAssertion, matchesUrl } from './cache.js';
import { describeLocator, resolveLocator } from './locator.js';
import { redactUrl, truncate } from './redact.js';
import { ACTION_TIMEOUT, CaseSession, START_TIMEOUT, type Outcome, type SessionOptions } from './session.js';
import type { CachedAction, CachedStep, CaseCache, StepAction, StepActionType } from './types.js';
import { isAllowedUrl } from './url.js';

/** 리포트의 동작 이름은 AI 실행과 같게 쓴다. */
const REPORT_TYPE: Partial<Record<CachedAction, StepActionType>> = { goto: 'navigate', select: 'select_option', press: 'press_key', set_dialog: 'set_dialog_policy' };

/** 저장된 스텝을 순서대로 실행한다. LLM을 받지도 부르지도 않는다. 실패하면 복구하지 않고 그 스텝에서 멈춘다. */
export class CachedRunner extends CaseSession<SessionOptions> {
  protected readonly mode = 'cached';
  protected readonly passedBy = '캐시 스텝은 모두 통과했지만';

  constructor(options: SessionOptions, private cache: CaseCache) {
    super(options);
  }

  protected async drive(): Promise<Outcome> {
    const { steps } = this.cache;
    for (const [i, step] of steps.entries()) {
      let error: string | undefined;
      try {
        error = await this.play(step, i === 0);
      } catch (e) {
        const reason = this.signal.aborted ? abortReason(this.signal) : e;
        // 전체 제한 시간을 넘긴 경우에도 어느 스텝이었는지 남긴다.
        if (reason instanceof AbortedError && reason.reason === 'timeout') return { status: 'timeout', summary: `${i + 1}번 스텝(${step.intent}) 실행 중 ${reason.message}`, failedStep: i + 1 };
        throw e;
      }
      if (error) {
        // 시작 페이지가 열리지 않으면 AI 실행과 같이 실행 오류로 본다.
        const status = i === 0 ? 'error' : 'failed';
        return { status, summary: `${i + 1}번 스텝(${step.intent})에서 실패했습니다: ${error}`, failedStep: i + 1 };
      }
    }
    const checks = steps.filter((s) => isAssertion(s.action)).length;
    return { status: 'passed', summary: `저장된 스텝 ${steps.length}개를 AI 호출 없이 실행했고, 검증 ${checks}개를 모두 확인했습니다.` };
  }

  private async play(step: CachedStep, first: boolean): Promise<string | undefined> {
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
          const target = step.locator ? await resolveLocator(this.page, step.locator, ACTION_TIMEOUT, signal) : null;
          await this.operate({
            action: step.action, ...(step.value !== undefined ? { value: step.value } : {}), ...(url ? { url } : {}), ...(step.promptText !== undefined ? { promptText: step.promptText } : {}),
            ...(first ? { timeoutMs: START_TIMEOUT } : {}),
          }, target);
        }
      }
    }, !isAssertion(step.action));
    return record.error;
  }
}
