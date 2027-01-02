import { join } from 'node:path';
import type { Locator } from 'playwright';
import { AbortedError, abortReason } from './abort.js';
import { toolNameOf } from './actions.js';
import { fromRelativePath, isAssertion, isMutation, matchesUrl } from './cache.js';
import { storeProblem } from './compiler.js';
import { buildHealRequest, elementProblem, FORCE_AI, parseHealAnswer } from './healer.js';
import type { LlmProvider } from './llm/index.js';
import { captureLocator, locatorMatchesNow, LocatorMissError, resolveLocator, textVisible } from './locator.js';
import { describeLocator } from './locatorText.js';
import { redactText, truncate } from './redact.js';
import { CaseSession, START_TIMEOUT, type Outcome, type SessionOptions } from './session.js';
import type { CachedStep, CaseCache, CaseRunResult, HealRecord, StepAction } from './types.js';
import { isAllowedUrl } from './url.js';

const ALREADY_TRUE = '첫 조작 전부터 통과 근거가 이미 모두 충족되어 있어 기능 동작 여부를 판별할 수 없습니다. 이전 실행 데이터가 남아 있는지 확인해 주세요.';
/** 첫 조작 전에 느린 API를 더 기다리는 한도. 화면 안정화(2초)로 끝나지 않은 요청이 있을 때만 쓴다. */
const API_WAIT = 3_000;

/** 케이스를 한 번 실행하는 동안 AI에 다시 찾아 달라고 하는 스텝 수. 답을 얻지 못한 것도 센다. */
const MAX_HEALS = 2;

export interface HealOptions extends SessionOptions {
  /** 쓸 수 있는 캐시가 있으면 없어도 된다. 이때는 자가복구를 하지 않는다. */
  provider?: LlmProvider;
  /** 캐시 실행 중 조작할 요소를 찾지 못하면 AI에게 한 번 물어 이어서 실행한다. */
  selfHealingEnabled?: boolean;
  /** 자가복구로 AI를 부르기 직전에 알린다. */
  onHeal?: (stepIndex: number) => void;
}

/** 저장된 스텝을 순서대로 실행한다. 자가복구를 켰을 때 조작할 요소를 못 찾은 경우에만 LLM을 부르고, 그 밖의 실패는 그 스텝에서 멈춘다. */
export class CachedRunner extends CaseSession<HealOptions> {
  protected readonly mode = 'cached';
  protected readonly passedBy = '캐시 스텝은 모두 통과했지만';

  protected get stepLimit() { return this.cache.steps.length; }

  /** 화면을 처음 바꾸는 스텝과, 그 뒤에 확인할 통과 근거. */
  private readonly firstMutIdx: number;
  private readonly postAssertions: CachedStep[];
  private blocked = false;
  private readonly heals: HealRecord[] = [];

  constructor(options: HealOptions, private cache: CaseCache) {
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
        const healed = this.applied(this.heals).map((h) => `${h.stepIndex}번`);
        const note = healed.length ? ` (자가복구한 스텝: ${healed.join(', ')}. 실패했으므로 변경을 제안하지 않고 기존 캐시를 그대로 둡니다.)` : '';
        return { status, summary: `${i + 1}번 스텝(${step.intent})에서 실패했습니다: ${error}${note}`, failedStep: i + 1 };
      }
    }
    const checks = steps.filter((s) => isAssertion(s.action)).length;
    const healed = this.applied(this.heals).length;
    const how = healed ? `중 ${healed}개는 AI가 요소를 다시 찾아 실행했고,` : this.usage.llmCalls ? '를 실행했고(자가복구를 시도했지만 기존 요소를 그대로 썼습니다),' : '를 AI 호출 없이 실행했고,';
    return { status: 'passed', summary: `저장된 스텝 ${steps.length}개${healed ? ' ' : ''}${how} 검증 ${checks}개를 모두 확인했습니다.${this.firstMutIdx < 0 ? ' 조작 없이 첫 화면만 확인했습니다.' : ''}` };
  }

  private async play(step: CachedStep, index: number): Promise<string | undefined> {
    const url = step.relativePath === undefined ? undefined : fromRelativePath(step, this.o.baseUrl);
    const action: StepAction = {
      type: toolNameOf(step.action),
      ...(step.locator ? { locator: describeLocator(step.locator) } : {}),
      ...(url ? { value: this.urlOf(url) } : step.value !== undefined ? { value: this.cut(step.value, 500) } : {}),
    };
    const { signal } = this;
    const record = await this.record('cache', step.intent, action, async () => {
      if (url && !isAllowedUrl(url, this.allowed)) throw new Error('등록된 사이트 밖의 주소입니다.');
      switch (step.action) {
        case 'assert_text_visible':
        case 'assert_text_hidden':
          return this.expectText(step.value!, step.action === 'assert_text_visible', this.patience);
        case 'assert_url':
          return this.expect(() => matchesUrl(this.page.url(), url!), this.patience, () => `주소가 다릅니다. 기대: ${this.urlOf(url!)}, 실제: ${this.urlOf(this.page.url())}`);
        case 'assert_visible':
          await resolveLocator(this.page, step.locator!, this.patience, signal);
          return;
        default: {
          const first = index === this.firstMutIdx && this.postAssertions.length > 0;
          let found = await this.find(step);
          // 요소가 없으면 목록이 아직 비어 있어 근거가 참으로 보일 수 있다. 아래에서 API를 기다려 다시 찾은 뒤에 확인한다.
          const missed = found instanceof LocatorMissError;
          if (first && !missed) await this.stopIfAlreadyTrue();
          // 목록 API가 늦으면 이전 데이터나 조작할 요소가 아직 안 보일 수 있다. 기다리는 동안 화면이 바뀌므로 요소도 다시 찾는다.
          if ((first || missed) && (await this.waitForApi(API_WAIT + this.delayMs))) {
            found = await this.find(step);
            if (first) await this.stopIfAlreadyTrue();
          } else if (first && missed) await this.stopIfAlreadyTrue();
          let target: Locator | null;
          if (found instanceof LocatorMissError) {
            target = await this.heal(step, index, found, action);
            if (first) await this.stopIfAlreadyTrue();
          } else target = found;
          await this.operate({
            action: step.action, ...(step.value !== undefined ? { value: step.value } : {}), ...(url ? { url } : {}), ...(step.promptText !== undefined ? { promptText: step.promptText } : {}),
            ...(index === 0 ? { timeoutMs: START_TIMEOUT } : {}),
          }, target);
        }
      }
    }, !isAssertion(step.action));
    return record.error;
  }

  /** 조작할 요소. 자가복구를 쓸 수 있으면 못 찾은 것을 던지지 않고 돌려준다. */
  private async find(step: CachedStep): Promise<Locator | LocatorMissError | null> {
    if (!step.locator) return null;
    try {
      return await resolveLocator(this.page, step.locator, this.patience, this.signal);
    } catch (e) {
      if (e instanceof LocatorMissError && this.o.selfHealingEnabled === true && this.o.provider) return e;
      throw e;
    }
  }

  // ── 자가복구 ──
  private applied(heals: HealRecord[]) {
    return heals.filter((h) => h.afterLocator);
  }

  /** 요소가 바뀐 것이 아니라 기능이 고장 났을 때는 AI를 부르지 않는다. */
  private whyNotHeal(index: number): string | null {
    const last = this.cache.steps.slice(0, index).findLastIndex((s, i) => i > 0 && isMutation(s.action));
    if (last > 0 && this.apiFailedSince(last + 1)) return '앞선 조작 뒤에 API 요청이 실패해 자가복구하지 않았습니다.';
    // 최종 판정과 같은 기준이다. 어차피 실패할 실행이면 AI를 부르지 않는다.
    if (this.failingError) return `이미 ${this.failingError === 'hard' ? '5xx 응답이나 미처리 예외가' : '예상하지 않은 4xx 응답이나 console.error가'} 있어 자가복구하지 않았습니다.`;
    if (this.heals.length >= MAX_HEALS) return `자가복구는 한 번 실행할 때 ${MAX_HEALS}스텝까지만 시도합니다. ${FORCE_AI}`;
    return isAllowedUrl(this.page.url(), this.allowed) ? null : '등록된 사이트 밖의 화면이라 자가복구하지 않았습니다.';
  }

  /** AI에게 대체 요소를 한 번 물어 확인한 뒤 돌려준다. 조작은 호출자가 한 번만 한다. */
  private async heal(step: CachedStep, index: number, miss: LocatorMissError, action: StepAction): Promise<Locator> {
    const { page, signal } = this;
    const before = step.locator!;
    const missed = this.cut(miss.message, 200);
    const why = this.whyNotHeal(index);
    if (why) throw new Error(`${missed} — ${why}`);
    const heal: HealRecord = { stepIndex: index + 1, intent: step.intent, beforeLocator: before, beforeText: this.cut(describeLocator(before), 300), reason: '', error: '자가복구를 끝내지 못했습니다.' };
    this.heals.push(heal);
    this.o.onHeal?.(index + 1);
    try {
      const screen = await this.observe();
      if (!isAllowedUrl(page.url(), this.allowed)) throw new Error('등록된 사이트 밖으로 이동해 화면을 AI에 보내지 않았습니다.');
      if (!screen.includes('[ref=')) throw new Error('현재 화면을 읽지 못했습니다.');
      const res = await this.ask(this.o.provider!, buildHealRequest(this.o.testCase, step, { forAi: (t) => this.forAi(t), scrubForAi: (t) => this.scrubForAi(t), asPageData: (t) => this.asPageData(t) }, screen));
      if (res.stop === 'refusal') throw new Error('AI가 답을 거절했습니다.');
      if (res.stop === 'length') throw new Error('AI 응답이 길이 제한으로 잘렸습니다.');
      const answer = parseHealAnswer(res.text);
      heal.reason = truncate(this.scrub(redactText(answer.reason)).replace(/\s+/g, ' ').trim(), 300);
      // 답을 기다리는 사이에 기존 요소가 나타났으면 화면이 느렸을 뿐이다.
      const late = await resolveLocator(page, before, 0, signal).catch(() => null);
      if (late) {
        heal.error = '기존 요소가 늦게 나타나 바꾸지 않았습니다.';
        return late;
      }
      if (!answer.ref) throw new Error(`AI가 대신할 요소를 찾지 못했습니다. ${FORCE_AI}`);
      const marker = `[ref=${answer.ref}]`;
      const element = page.getByRef(answer.ref);
      if (!screen.includes(marker) || (await element.count()) !== 1) throw new Error('AI가 화면에 없는 요소를 골랐습니다.');
      const problem = await elementProblem(element, step, screen, marker);
      if (problem) throw new Error(problem);
      const after = await captureLocator(page, element, marker);
      if (!after) throw new Error('새 요소를 다시 찾을 수 있는 방법이 없습니다.');
      const unsafe = storeProblem([{ ...step, locator: after }], this.secrets);
      if (unsafe) throw new Error(unsafe);
      // 다음 캐시 실행과 같은 방법으로 찾아서 조작한다.
      const target = await resolveLocator(page, after, this.patience, signal);
      await this.shootTarget(target, heal);
      delete heal.error;
      heal.afterLocator = after;
      heal.afterText = this.cut(describeLocator(after), 300);
      action.locator = describeLocator(after);
      return target;
    } catch (e) {
      if (signal.aborted) throw e;
      heal.error = truncate(redactText(this.lineOf(e)), 300);
      throw new Error(`${missed} — 자가복구 실패: ${heal.error}`);
    }
  }

  /** 누르고 나면 요소가 사라질 수 있으므로, 검토할 수 있게 조작하기 전 화면과 위치를 남긴다. */
  private async shootTarget(target: Locator, heal: HealRecord): Promise<void> {
    const file = `heal-${String(heal.stepIndex).padStart(2, '0')}.jpg`;
    try {
      await target.scrollIntoViewIfNeeded({ timeout: 2000 });
      const box = await target.boundingBox({ timeout: 2000 });
      await this.page.screenshot({ path: join(this.o.artifactsDir, file), type: 'jpeg', quality: 70, timeout: 5000 });
      heal.screenshot = file;
      const view = this.page.viewportSize();
      if (box && view) heal.box = { x: box.x / view.width, y: box.y / view.height, width: box.width / view.width, height: box.height / view.height };
    } catch {
      /* 화면을 남기지 못해도 복구는 계속한다 */
    }
  }

  protected override finish(result: CaseRunResult): CaseRunResult {
    if (!this.heals.length) return result;
    const clean = (s: string) => this.scrub(redactText(s));
    const heals = this.heals.map((h) => ({
      ...h, intent: clean(h.intent), beforeText: clean(h.beforeText), reason: clean(h.reason),
      ...(h.afterText !== undefined ? { afterText: clean(h.afterText) } : {}), ...(h.error !== undefined ? { error: clean(h.error) } : {}),
    }));
    const applied = this.applied(heals);
    // 확정 에러까지 반영한 최종 판정이 통과일 때만 변경을 제안한다.
    if (result.status !== 'passed' || !applied.length) return { ...result, heals };
    const steps = this.cache.steps.map((s, i) => {
      const after = applied.find((h) => h.stepIndex === i + 1)?.afterLocator;
      return after ? { ...s, locator: after } : s;
    });
    const problem = storeProblem(steps, this.secrets);
    return { ...result, executionMode: 'self-healed', heals, ...(problem ? { cacheSkipReason: problem } : { proposedCache: { ...this.cache, steps } }) };
  }

  private async stopIfAlreadyTrue(): Promise<void> {
    if (!(await this.alreadyTrue())) return;
    this.blocked = true;
    throw new Error(ALREADY_TRUE);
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
