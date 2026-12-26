# 权限快照

**状态**：D2=(b) 已拍板后的更新版（2026-10-25）。① ② 是删除 `optional_host_permissions`
**之前**的采集；⑥ 是删除**之后**的复测。核对人 / 日期仍留空待填。
**边界**：本文只记录"这一份构建在这一次安装里被 Chrome 授予了什么"，不含权限取舍的论证
（D2 的取舍见 `store-listing.md` §2 与 `manual.md` 的隐私段）。

## 采集环境

| 项 | 值 |
| --- | --- |
| Chrome | `Chrome/156.0.8078.47`（CDP `/json/version` 的 `Browser` 字段） |
| 构建 | `<repo-root>/dist`，`manifest.version = 0.1.0`，**v0.1.0 tag 内容** |
| 加载方式 | `Extensions.loadUnpacked`（**未打包**），独立临时 profile，采集后整个删掉 |
| 扩展 id | `ohfkjmjkijhmlakejkjiklefeommpmgp`（unpacked 的 id 由目录路径派生，换路径/换机器会变） |
| 采集时刻 | 2026-10-25 13:43（本地） |

## ① `chrome.permissions.getAll()` 原始输出

在 `chrome-extension://<id>/options/options.html` 里执行 `await chrome.permissions.getAll()`，原样落盘：

```json
{
  "origins": [
    "http://*/*",
    "https://*/*"
  ],
  "permissions": [
    "activeTab",
    "contextMenus",
    "storage"
  ]
}
```

- 原始文件：`docs/compliance/shots/permissions-getAll.json`
- 同次采集的 manifest 快照：`docs/compliance/shots/manifest-snapshot.json`
  （`permissions = [storage, contextMenus, activeTab]`；`host_permissions = []`；`optional_host_permissions = [http://*/*, https://*/*]`；`content_scripts[0].matches = [http://*/*, https://*/*]`）
  - ⚠ 这份快照是**删除 `optional_host_permissions` 之前**的状态，作为 ④ 对照实验的原始记录保留。
    当前 manifest 的事实见 §⑥（该字段已不存在，并新增 `minimum_chrome_version: "102"`）。

## ② `chrome://extensions` 详情页截图

- 路径：`docs/compliance/shots/extensions-detail.png`
- 图中关键行：**「有权访问的网站 → 允许此扩展程序读取和更改您访问网站时留存的所有数据 → 在所有网站上」**
- 同一张图里还有顶部横幅「Chrome 建议您检查此扩展程序 / Chrome 无法验证此扩展程序的来源」——那是 **unpacked 的开发者警告**，不是安装提示，引用时不要混为一谈。

## ③ 安装提示截图

- 路径：**未获取（未执行）**
- 原因：**unpacked 加载不产生任何安装确认对话框**，本环境复现不出来。要拿到它只有两条路：① 从商店安装；② 把 `dist` 打成 `.crx` 后拖入（Chrome 对非商店 CRX 有拦截，需开发者模式 + 策略放行，本机未做）。
- 因此本项**没有任何图片**，不得用 ② 的详情页冒充"安装提示"。

## ④ 全站访问与 `getAll().origins` 的关系

计划口径是：「静态 `content_scripts` 造成的全站站点访问不出现在 `getAll().origins` 中，故 ③ 才是安装提示的唯一依据」。

**本条经本次实测被推翻**（Chrome 156）：

| 变体 | `content_scripts.matches` | `getAll().origins` | 详情页「有权访问的网站」 |
| --- | --- | --- | --- |
| A（删掉 `optional_host_permissions`） | `http://*/*`, `https://*/*` | `["http://*/*","https://*/*"]` | 在所有网站上 |
| B（删掉 `optional_host_permissions`，并把 matches 收窄） | `https://example.com/*` | `["https://example.com/*"]` | 自动允许访问以下网站：`https://example.com/*` |

`origins` 随 `content_scripts.matches` 一起变 ⇒ **静态 `content_scripts` 的站点访问会进入 `getAll().origins`**，详情页的「有权访问的网站」也由它驱动。
证据文件：`docs/compliance/shots/probe-content-scripts.json`、`docs/compliance/shots/probe-narrowed-content-scripts.png`。

**结论**：在 Chrome 156 上，① 与 ② 都能证明"全站访问"这一事实，③ 不再是唯一依据。对外文案若要写"读取和更改您在所有网站上的数据"，① 的 JSON 与 ② 的截图可以互证；是否这样引用属 T5/T5.1 的叙事选择（D2 未签，本文不代签）。

## ⑤ 核对人 / 日期

- 核对人：________
- 日期：________
- 核对时请确认：① 与 ② 来自**同一次**采集（同一 profile、同一构建）；③ 的"未获取"没有被改成"已获取"；② 里的横幅没有被裁掉。

## ⑥ D2=(b) 删除 `optional_host_permissions` 之后的复测

**动机**：D2 选 (b) 后，该字段整条删除。删除前必须回答两个"删了会不会坏"的问题，而所有单测里的
`chrome.permissions` 都是替身（`tests/helpers/chrome-stub.ts` **不看 manifest**），一条都守不住：

1. 删掉之后，`getAll().origins` 还是不是全站？（对外文案的口径靠它）
2. 删掉之后，用户配置的远端接口地址还能不能通过 `permissions.contains` 那道闸、`request` 会不会失败？
   （决定翻译能不能用——`shared/host-permission.ts` 与 `engines/host-access.ts` 都读它）

**采集**（Chrome 156，unpacked 加载 `dist`，同一台机器）：

```json
{
  "all": { "origins": ["http://*/*", "https://*/*"], "permissions": ["activeTab", "contextMenus", "storage"] },
  "containsRemote": true,
  "containsLocal": true,
  "requestRemote": { "ok": true, "granted": true }
}
```

| 读数 | 值 | 含义 |
| --- | --- | --- |
| `getAll().origins` | `["http://*/*","https://*/*"]` | 与 ④ 的变体 A 一致：**删除不改变全站访问**，来源仍是 `content_scripts.matches` |
| `contains('https://api.deepseek.com/*')` | `true` | 引擎那道闸放行，翻译可用 |
| `contains('http://localhost:11434/*')` | `true` | 本机 Ollama 同样放行 |
| `request('https://api.deepseek.com/*')` | `{ ok: true, granted: true }`（**不弹框**） | 设置页「保存」不会失败；也不需要用户点任何授权 |

**结论**：删除是安全的。`optional_host_permissions` 在这份 manifest 里是**纯粹的冗余声明**——
它声明的范围已经由静态 `content_scripts` 提供，所以它既不贡献 `origins`，也没有任何需要它的调用路径。

**副作用（已写进 `manual.md`）**：设置页保存时**不再弹授权框**。旧文案"必须允许，否则请求会被拦下"
在删除后是错的，已改。

- 原始读数：`.qa/perf/hostperm-after-d2b.json`（`.qa/` 是台架目录，不入包）
- 复跑：`node .qa/probe-hostperm.mjs`

## 附：复跑命令

手动路径：

1. `chrome://extensions` → 打开「开发者模式」→「加载已解压的扩展程序」→ 选 `<repo-root>/dist`；
2. 打开该扩展的「扩展程序选项」页，在 Console 里执行 `await chrome.permissions.getAll()`，原样保存；
3. 打开 `chrome://extensions/?id=<扩展 id>`，截详情页（含「有权访问的网站」整行，不要裁掉顶部横幅）。

自动路径（本次用的就是它，需 Node 22+ 与本机 Chrome）：

```bash
node --input-type=module -e "
import { startChrome, loadUnpacked, loadDir, sleep, kill } from './scripts/perf/harness.mjs';
import { writeFileSync } from 'node:fs';
const { child, cdp } = await startChrome();
const id = await loadUnpacked(cdp, loadDir());
const opt = await cdp.openTab('chrome-extension://' + id + '/options/options.html');
await sleep(1200);
const all = await cdp.eval(opt.sessionId, '(async () => JSON.stringify(await chrome.permissions.getAll(), null, 2))()');
console.log(all);
writeFileSync('docs/compliance/shots/permissions-getAll.json', all + '\n');
const t = await cdp.openTab('chrome://extensions/?id=' + id);
await sleep(1500);
writeFileSync('docs/compliance/shots/extensions-detail.png', await cdp.screenshot(t.sessionId));
await cdp.send('Browser.close').catch(() => {});
await sleep(1500);
await kill(child);
"
```

③ 的复跑没有自动路径：必须在一次**真实安装**（商店或 .crx）里截，截不到就保持"未执行"。

## 未执行项

| 项 | 状态 | 原因 |
| --- | --- | --- |
| ③ 安装提示截图 | 未执行 | unpacked 无安装确认对话框；打包/商店安装未做 |
| 打包安装形态下的 `getAll()` | 未执行 | 同上。⑥ 的读数来自 unpacked；商店安装形态下 `getAll()` 是否同样含 `http://*/*`、`https://*/*` **未测**，不能拿 unpacked 读数替代，上架前需补一次 |
