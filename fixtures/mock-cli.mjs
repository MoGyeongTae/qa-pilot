// 로컬 CLI를 흉내 내는 모의 프로그램. 실제 AI가 아니라 정해진 답을 출력한다.
//   qa                    프롬프트를 읽고 mock-llm과 같은 규칙으로 답한다 (설명·코드펜스를 섞는다)
//   reply <파일> [인자…]  받은 인자·폴더·입력을 <파일>.log에 남기고 <파일> 내용을 출력한다
//   fail                  토큰이 섞인 오류를 내고 코드 3으로 끝난다
//   hang <파일>           자식 프로세스를 띄우고 두 PID를 <파일>에 남긴 뒤 멈춰 있는다
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { decide, DRAFT, heal } from './mock-llm.mjs';

const [mode, file, ...rest] = process.argv.slice(2);
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const input = Buffer.concat(chunks).toString('utf8');

if (mode === 'reply') {
  appendFileSync(`${file}.log`, `${JSON.stringify({ args: rest, cwd: process.cwd(), input, files: readdirSync('.', { recursive: true }), electron: process.env.ELECTRON_RUN_AS_NODE ?? null })}\n`);
  // 두 번째 호출부터는 <파일>.2가 있으면 그것을 답한다.
  const calls = readFileSync(`${file}.log`, 'utf8').trim().split('\n').length;
  process.stdout.write(readFileSync(calls > 1 && existsSync(`${file}.2`) ? `${file}.2` : file));
} else if (mode === 'fail') {
  process.stderr.write('\u001b[31m인증 실패\u001b[0m token=abcd1234secret user@example.com Bearer eyJhbGciOi.eyJzdWIi.sig AIzaSyA1234567890abcdefghijk');
  process.exitCode = 3;
} else if (mode === 'hang') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
  writeFileSync(file, JSON.stringify([process.pid, child.pid]));
  setInterval(() => {}, 1000);
} else if (mode === 'qa') {
  const tag = /\((msg_[0-9a-f]+) 태그/.exec(input)[1];
  const messages = [...input.matchAll(new RegExp(`<${tag} role="(\\w+)">\\n([\\s\\S]*?)\\n</${tag}>`, 'g'))].map((m) => ({ role: m[1], text: m[2] }));
  if (input.includes('브라우저 동작 (')) {
    const caseText = messages[0].text.slice(0, messages[0].text.indexOf('</test_case>'));
    const snap = messages.findLast((m) => m.text.includes('<page_data_')).text;
    const calls = decide(caseText, snap, messages.filter((m) => m.role === 'assistant').length + 1);
    process.stdout.write(`다음 동작입니다. {참고}\n\`\`\`json\n${JSON.stringify({ tool_calls: calls }, null, 2)}\n\`\`\`\n이상입니다.\n`);
  } else if (input.includes('찾지 못한 스텝 (')) process.stdout.write(`찾았습니다.\n\`\`\`json\n${JSON.stringify(heal(messages.at(-1).text))}\n\`\`\``);
  else process.stdout.write(input.includes('JSON 스키마에 맞는') ? `초안입니다.\n\`\`\`json\n${JSON.stringify(DRAFT)}\n\`\`\`` : '확인');
}
