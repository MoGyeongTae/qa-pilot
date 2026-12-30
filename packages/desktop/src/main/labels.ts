import { hasSecretNote } from '@qa-pilot/core';

/** 대소문자와 유니코드 표기만 다른 이름은 같은 이름으로 본다. */
export const labelKey = (name: string): string => name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase().normalize('NFC');

/**
 * 사람이 짓는 환경과 세션의 이름, 메모를 확인해 정리한다. 평문으로 저장되고 리포트에 그대로 보이므로 비밀번호나 토큰이 적힌 것은 거절한다.
 * 비밀 값일 수 있으므로 오류 문구에 입력한 내용을 넣지 않는다.
 */
export function checkLabel(input: string, max: number, what: string, required = true): string {
  const text = input.normalize('NFC').replace(/[ \t\r\n]+/g, ' ').trim();
  if (required && !text) throw new Error(`${what}을(를) 입력해 주세요.`);
  // 보이지 않거나 글자 순서를 바꾸는 문자가 있으면 다른 이름이 같아 보일 수 있다.
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) throw new Error(`${what}에 보이지 않는 문자가 있습니다. 직접 입력해 주세요.`);
  if (hasSecretNote(text)) throw new Error(`${what}에 비밀번호나 토큰으로 보이는 값이 있어 저장하지 않았습니다. 비밀 값은 적지 마세요.`);
  if ([...text].length > max) throw new Error(`${what}은(는) ${max}자까지 쓸 수 있습니다.`);
  return text;
}
