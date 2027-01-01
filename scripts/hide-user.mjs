import { userInfo } from 'node:os';

/** PR 등에 첨부할 수 있는 스크린샷에서 OS 계정 이름을 가린다. 찍은 뒤 화면을 원래대로 되돌린다. */
export async function hiddenUserShot(page, path) {
  const swap = (from, to) => page.evaluate(([a, b]) => {
    for (const i of document.querySelectorAll('input:not([type=checkbox], [type=radio]), textarea')) if (i.value.includes(a)) i.value = i.value.replaceAll(a, b);
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) if (walk.currentNode.data.includes(a)) walk.currentNode.data = walk.currentNode.data.replaceAll(a, b);
  }, [from, to]);
  const { username } = userInfo();
  await page.waitForTimeout(250);
  await swap(`\\${username}\\`, '\\<사용자>\\');
  try { await page.screenshot({ path }); } finally { await swap('\\<사용자>\\', `\\${username}\\`); }
}
