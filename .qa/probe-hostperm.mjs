// .qa/probe-hostperm.mjs
//
// D2=(b) 之后的一次性事实核对：删掉 `optional_host_permissions` 之后，
//   ① `getAll().origins` 还是不是全站（预期不变——来源是 content_scripts）
//   ② `permissions.contains(<任意远端 origin>)` 是不是 true（决定引擎那道闸放不放行）
//   ③ `permissions.request(<该 origin>)` 会怎样（真机上设置页「保存」走的就是它）
//
// 为什么必须实测：②决定"删了之后翻译还能不能用"，而所有单测里的 `chrome.permissions` 都是
// 替身（`tests/helpers/chrome-stub.ts` 不看 manifest）。这一条没有任何测试守得住。
import { writeFileSync } from 'node:fs';
import { loadDir, loadUnpacked, sleep, startChrome, kill } from '../scripts/perf/harness.mjs';

const REMOTE = 'https://api.deepseek.com/*';
const LOCAL = 'http://localhost:11434/*';

let browser = null;
try {
  const started = await startChrome();
  browser = started.child;
  const cdp = started.cdp;
  const id = await loadUnpacked(cdp, loadDir());
  const tab = await cdp.openTab(`chrome-extension://${id}/options/options.html`);
  await sleep(1500);

  const snapshot = await cdp.eval(
    tab.sessionId,
    `(async () => {
      const out = { extensionId: ${JSON.stringify(id)} };
      out.manifest = chrome.runtime.getManifest();
      out.all = await chrome.permissions.getAll();
      out.containsRemote = await chrome.permissions.contains({ origins: [${JSON.stringify(REMOTE)}] });
      out.containsLocal = await chrome.permissions.contains({ origins: [${JSON.stringify(LOCAL)}] });
      return JSON.stringify(out, null, 2);
    })()`,
  );

  // ③ 单独发一次（要 userGesture）：Chrome 只在用户手势的调用栈里处理 request。
  const requestRes = await cdp
    .send(
      'Runtime.evaluate',
      {
        expression: `(async () => {
          try {
            const granted = await chrome.permissions.request({ origins: [${JSON.stringify(REMOTE)}] });
            return JSON.stringify({ ok: true, granted });
          } catch (e) {
            return JSON.stringify({ ok: false, error: String(e) });
          }
        })()`,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      },
      tab.sessionId,
    )
    .catch((e) => ({ result: { value: JSON.stringify({ ok: false, error: `CDP: ${String(e)}` }) } }));

  const parsed = JSON.parse(snapshot);
  parsed.requestRemote = JSON.parse(requestRes.result?.value ?? '{"ok":false,"error":"no-value"}');
  // 三个关键读数的摘要，方便人眼先扫一遍。
  parsed.summary = {
    containsRemote: parsed.containsRemote,
    containsLocal: parsed.containsLocal,
    requestOk: parsed.requestRemote.ok,
    requestGranted: parsed.requestRemote.granted ?? null,
    requestError: parsed.requestRemote.error ?? null,
    origins: parsed.all?.origins ?? null,
  };

  const text = `${JSON.stringify(parsed, null, 2)}\n`;
  writeFileSync('.qa/perf/hostperm-after-d2b.json', text);
  console.log(text);
} catch (e) {
  console.error('probe 失败：', e?.stack ?? e);
  process.exitCode = 1;
} finally {
  try {
    if (browser) await kill(browser);
  } catch {}
}
