# QA Pilot (v0.1 MVP)

대상 웹 프로젝트에 테스트 코드를 넣지 않고, 한글 QA 체크리스트로 localhost부터 운영 URL까지 검증하는 Windows 우선 데스크톱 앱입니다.
URL을 스캔하면 구조를 압축해 체크리스트 초안을 만들고, AI가 실제 브라우저를 조작해 판정하며, 콘솔·네트워크 오류와 스크린샷을 함께 남깁니다.

## 설치와 실행

필요한 것: Windows 10/11, Node.js 22.12 이상, Chrome 또는 Edge.

```powershell
npm install
npm run build
npm start          # 빌드된 앱 실행
npm run dev        # 개발 모드 (HMR)
```

- Electron 실행 파일은 처음 실행할 때 자동으로 내려받습니다(인터넷 필요).
- 브라우저는 PC에 설치된 Chrome → Edge 순으로 사용합니다. 둘 다 없으면 `npm run setup:browser`로 Playwright Chromium을 받으세요. 받아 두면 그것을 우선 사용합니다.
- `better-sqlite3`는 N-API 바이너리가 함께 배포되어 별도 리빌드가 필요 없습니다.

첫 사용 순서: **설정**에서 AI 연결(API Key 또는 로컬 CLI) → 빈 화면에 URL 입력 → 체크리스트 검토 → **선택 실행**.
로그인이 필요한 사이트는 워크스페이스의 **로그인 세션 저장**으로 창을 열어 한 번 직접 로그인합니다.

테마는 **설정 → 테마**에서 라이트 3종, 다크 3종 중 고릅니다. 고르기 전에는 OS의 다크모드 설정을 따릅니다. ([화면](docs/screenshots/themes), [명암비 미달 조합](docs/v0.1-themes-report.md))

## 명령

| 명령 | 내용 |
| --- | --- |
| `npm run typecheck` | core·desktop 타입 검사 |
| `npm test` | core 자동 테스트 (로컬 픽스처와 모의 HTTP 서버만 사용) |
| `npm run test:e2e` | 실제 Electron 앱으로 전체 흐름(API 방식, 로컬 CLI 방식)과 테마 6종 확인, `docs/screenshots/` 갱신. 창이 잠깐 뜹니다 |
| `npm run verify:cli -- gemini` | 설치된 실제 CLI로 연결·초안·실행·도구 차단 확인. 계정 사용량이 듭니다(6~9회 호출) |
| `npm run contrast` | 테마별 글자 명암비 계산, WCAG AA 미달 조합 출력 |
| `npm run fixture` | 검증용 로컬 사이트 실행 (`http://127.0.0.1:4173`) |

## 구조

```
packages/core      순수 Node.js 엔진 (Electron 의존성 없음)
  crawler.ts         읽기 전용 크롤러 → 압축 인터랙션 JSON
  draft.ts spec.ts   체크리스트 초안(LLM 1회), qa-spec.md 변환
  llm/               Claude / Gemini / OpenAI·호환 서버, 로컬 CLI(localCli·cliPresets·cliProcess·cliParse)
  runner.ts tools.ts ARIA 스냅샷 + Tool Calling 실행 루프
  errorCollector.ts  콘솔·예외·4xx/5xx·지연 API 수집
packages/desktop   electron-vite + React + Tailwind + Zustand
  src/main           IPC 검증, SQLite, 암호화된 키, 실행 관리
  src/preload        허용된 메서드만 노출
  src/renderer       5개 화면
  src/shared         IPC 타입, 테마 팔레트(themes.ts)
fixtures/          로컬 검증 사이트, 모의 LLM, 모의 CLI
```

데이터는 `%APPDATA%\qa-pilot`에 저장됩니다: `qa-pilot.sqlite`, `secrets.json`(암호화된 키), `sessions/<사이트>/<환경>/storageState.json`, `runs/<실행>/<결과>/step-XX.jpg`. 환경변수 `QA_PILOT_DATA_DIR`로 위치를 바꿀 수 있습니다.

### 로컬 CLI로 연결 (API Key 없이)

1. AI CLI를 설치하고 터미널에서 한 번 실행해 로그인합니다.
2. **설정 → AI 연결 → 로컬 CLI**에서 종류를 고릅니다. 실행 파일은 자동으로 찾고, 못 찾으면 **찾아보기**로 지정합니다.
3. **저장 후 연결 테스트**를 누릅니다. 타이틀바에 `로컬 CLI (gemini)`처럼 표시됩니다.

| 종류 | 확인 수준 (2026-12-28) | 도구를 막는 방법 |
| --- | --- | --- |
| `gemini` | 실제 호출 (0.72.0) | 관리자 등급 정책으로 모든 도구 거부, 확장·MCP·훅·스킬·지침 파일 끔 |
| `agy` | 실제 호출 (1.6.4) | 도구 없는 전용 에이전트, 파일·명령·웹·MCP 거부 규칙, `strict` 모드 |
| `claude` | 공식 문서와 모의 CLI만 | `--tools ""`, `--safe-mode`, MCP 차단, `dontAsk` |
| `codex` | 공식 문서·소스와 모의 CLI만 | 읽기 전용 샌드박스, 승인 요청 없음, 셸·웹·플러그인 기능 끔 |
| 사용자 지정 | 모의 CLI만 | **막지 못합니다.** 인자에 도구를 끄는 옵션을 직접 넣어야 합니다 |

- CLI는 다음 행동을 JSON 텍스트로만 답하고, 브라우저 조작은 API 방식과 같은 실행기가 검증한 뒤 합니다. 도구를 쓴 흔적이 보이거나 도구가 꺼졌는지 확인할 수 없으면 답을 버리고 중단합니다.
- 프롬프트는 표준 입력으로만 보냅니다. 사용자 지정 CLI는 표준 입력으로 프롬프트를 받고 표준 출력으로 답해야 합니다.
- `yolo`, `skip-permissions`, `full-auto` 같은 자동 승인 옵션은 사용하지 않으며, 사용자 지정 인자에 넣어도 거부합니다.

### API로 연결 (2026-12-28 공식 문서 확인)

| 프로바이더 | API | 기본 모델 (실행 / 초안) |
| --- | --- | --- |
| Claude | Messages API, 공식 SDK | `claude-sonnet-5-6` / `claude-haiku-5-5` |
| Gemini | Interactions API (`store: false`) | `gemini-helium` / `gemini-3.5-flash-lite` |
| OpenAI | Responses API (`store: false`) | `gpt-6.2-sol` / `gpt-6-luna` |
| 호환 서버 | Chat Completions | 직접 입력 |

모델명은 설정에서 자유롭게 바꿀 수 있습니다.

### 판정 방식

AI가 `pass / fail / blocked`로 판정합니다. 이와 별개로 등록 사이트에서 **5xx 응답이나 미처리 예외**가 나면 AI가 통과라고 해도 실패로 처리합니다(설정에서 끌 수 있음). `console.error`, 4xx, 지연 API, 제3자 오류는 리포트에만 표시합니다.

## 안전장치

- 실행 중 최상위 페이지 이동은 선택한 환경의 호스트(포트 포함, `www` 유무는 무시)로 제한합니다. 벗어나면 되돌리고 그 화면은 AI에 보내지 않습니다.
- 페이지 내용은 실행마다 바뀌는 태그로 감싸 데이터로만 전달하고, 그 안의 지시를 따르지 않도록 합니다. 프롬프트 방어는 완전하지 않으므로 도메인 제한과 `maxSteps`·타임아웃을 함께 둡니다.
- 크롤러는 클릭·입력·제출을 하지 않고, 로그아웃·삭제처럼 보이는 링크도 열지 않습니다.
- API Key는 Electron `safeStorage`로 암호화하고 화면으로 돌려주지 않습니다. OpenAI 호환 주소를 바꾸면 기존 키를 삭제합니다.
- 비밀번호 필드 값과 토큰처럼 보이는 본문·URL 값은 기록 전에 가립니다.

## 알려진 한계

- **실제 LLM API로는 아직 검증하지 않았습니다.** 요청/응답 변환과 전체 흐름은 모의 서버로만 확인했습니다. 실제 모델의 판정 품질과 비용은 확인이 필요합니다.
- 로컬 CLI는 화면 이미지를 볼 수 없어 텍스트 구조로만 판정합니다. AI가 화면 캡처를 요청했던 케이스는 결과 요약에 이 사실을 표시합니다.
- 로컬 CLI는 스텝마다 새로 실행되어 느립니다(실측 호출당 약 7~15초). 스텝이 많은 케이스는 기본 타임아웃 180초를 넘을 수 있으니 설정에서 늘리세요.
- CLI는 자기 폴더(`~/.gemini` 등)에 대화 기록을 남길 수 있고, 여기에 페이지 내용이 들어갑니다. `agy`는 사용자가 등록한 전역 훅을 끄는 방법이 없어 그대로 실행됩니다.
- CLI가 스스로 업데이트되어 옵션이 바뀌면 연결이 실패할 수 있습니다. 업데이트 후에는 `npm run verify:cli`로 다시 확인하세요.
- 실행 시 페이지의 텍스트 구조와 (AI가 요청하면) 스크린샷이 선택한 LLM 업체로 전송됩니다. 민감한 화면은 주의하세요.
- 운영 환경에서도 AI가 실제로 클릭·입력합니다. 되돌릴 수 없는 동작을 피하도록 지시하지만 기술적으로 차단하지는 않습니다.
- 서버 리다이렉트로 다른 도메인에 갈 때는 첫 요청이 나간 뒤 되돌립니다. 외부 SSO·결제창을 거치는 흐름은 실행할 수 없으므로 로그인 세션을 미리 저장하세요.
- Google 등 일부 로그인은 자동화 브라우저를 거부할 수 있습니다.
- `storageState.json`에는 로그인 쿠키가 암호화 없이 들어 있습니다(Windows 사용자 폴더 권한으로만 보호).
- 크롤러는 `<a href>`만 따라갑니다. 버튼으로만 이동하는 SPA 화면은 수집되지 않습니다. 페이지가 로드되며 스스로 보내는 요청은 막지 않습니다.
- 파일 업로드·다운로드·드래그는 지원하지 않으며, 긴 화면의 ARIA 스냅샷은 16,000자에서 잘립니다.
- 일부 테마의 보조 글자와 Crimson Graphite의 주 버튼은 WCAG AA 명암비(4.5:1)에 못 미칩니다. 목록은 [테마 보고](docs/v0.1-themes-report.md)에 있습니다.
- 한 번에 한 실행만 가능하고, "PC + 모바일 모두"는 순서대로 실행합니다. 오래된 실행 기록과 스크린샷은 자동 삭제하지 않습니다.
- 스텝 캐싱·Self-Healing(v0.2)은 테이블(`cached_steps`)과 스텝 로케이터만 준비했습니다. 프록시, 엣지케이스 모드(v0.3), 설치 파일·코드 서명은 포함하지 않습니다. macOS·Linux는 확인하지 않았습니다.
