import { randomInt } from 'node:crypto';

/**
 * 환경과 세션 프로필의 바뀌지 않는 키. 폴더 이름으로도 쓰므로 앱만 만들고, 읽을 때마다 형식을 확인한다.
 * 소문자와 숫자뿐이라 대소문자를 구분하지 않는 파일 시스템에서도 겹치지 않고, 길이가 13자라 Windows의 예약 이름(con, com1 등)이 될 수 없다.
 * 무작위로 만들어 지운 키가 다시 나오지 않는다. 아래의 이름 있는 키는 v0.2 B-7 전의 데이터에서만 나온다.
 */
export const LEGACY_ENVS = ['local', 'staging', 'prod'] as const;
/** 환경마다 세션이 하나이던 때의 세션 */
export const DEFAULT_PROFILE = 'default';
/** 가져온 파일의 세션을 찾지 못한 케이스 */
export const MISSING = 'missing';

const make = (prefix: string) => prefix + Array.from({ length: 12 }, () => randomInt(36).toString(36)).join('');
export const newEnvKey = () => make('e');
export const newProfileKey = () => make('p');
export const isLegacyEnv = (v: unknown) => (LEGACY_ENVS as readonly unknown[]).includes(v);
export const isEnvKey = (v: unknown): v is string => typeof v === 'string' && (isLegacyEnv(v) || /^e[0-9a-z]{12}$/.test(v));
export const isProfileKey = (v: unknown): v is string => typeof v === 'string' && (v === DEFAULT_PROFILE || /^p[0-9a-z]{12}$/.test(v));
