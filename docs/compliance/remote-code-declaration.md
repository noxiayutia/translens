# 远程代码声明（草稿）

**状态**：草稿，未核对。对应 T5.1 验收 4（草稿态，无前置）。
**构建**：`dist`，`manifest.version = 0.1.0`，Manifest V3。

## 声明

> **本扩展不加载、不执行任何远程代码；远端仅接收待译文本，endpoint 由用户自行配置。**
>
> 浏览器对已安装扩展的自动更新由平台完成，不涉及扩展自身从远端拉取脚本；本扩展的更新内容仅限随包分发的静态文件。

补充两句，避免审核员按"最常见的三种远程代码形态"逐个追问：

- 扩展的**全部逻辑**随安装包分发（`content.js` / `background.js` / `options.js` / `popup.js` 与各 chunk），运行时不做任何形式的代码下载、拼接或求值。
- 远端返回的内容**只当纯文本用**：译文经 `textContent` 写入 Shadow DOM（`src/content/renderer.ts:543`，同文件 `:569` 的注释写明"绝不 innerHTML"），不会被解析成 HTML、更不会被执行。

## 数据流向

```
 页面 DOM（用户当前页，或本地 fixture）
      │  内容脚本按段落抽取待译文本
      │  chrome.runtime.sendMessage
      ▼
 service worker（background.js）
      │  组批 / 去重 / 查缓存
      │  HTTPS POST  {用户配置的 baseUrl}/chat/completions
      ▼
 用户自己配置的 OpenAI 兼容 endpoint
 （DeepSeek / OpenAI / 自建服务 / 本机 Ollama …，地址与 Key 都由用户填）
      │  返回 JSON：{"choices":[{"message":{"content":"<译文>"}}]}
      ▼
 service worker → 内容脚本 → 页面内的 <jy-translation> 宿主
      │
      ▼
 chrome.storage.local（译文缓存，用户可在设置页清除；不写入任何第三方）
```

反方向（扩展 → 我们）**没有**任何通道：无遥测、无统计上报、无崩溃上报、无版本心跳。

## 实际发往远端的字段

请求体只有两个消息项，逐字来自 `buildMessages()`（`src/engines/openai-compat.ts:41-54`）：

| 位置 | 内容 | 是否含用户数据 |
| --- | --- | --- |
| `messages[0].role = "system"` | `Target language: <语言名>` + 分段规则 + 可选术语表 + 可选自定义提示词（全部在本地拼装） | 否（用户自己写的提示词除外） |
| `messages[1].role = "user"` | 待译段落的文本，多段时带 `<<<n>>>` 编号 | 是，仅限页面上被选中的正文 |

**不发送**：页面 URL、页面标题、域名、标签页 id、设备信息、用户标识、浏览历史、任何遥测字段。

## 依据（可复跑）

在仓库根目录执行，结果均为 0 命中：

```bash
grep -rn "\beval(" src/ --include=*.ts                    # 0
grep -rn "new Function" src/ --include=*.ts               # 0
grep -rn "createElement(['\"]script" src/ --include=*.ts  # 0
grep -rn "import(" src/ --include=*.ts                    # 0（无动态 import）
grep -rn "executeScript" src/ --include=*.ts              # 0（不注入脚本）
grep -rn "@import\|url(http\|@font-face" src/ --include=*.css   # 0（无远程样式/字体）
grep -c "eval(\|new Function" dist/*.js dist/chunks/*.js  # 全部 0（构建产物同样干净）
```

唯一的外呼点是两处 `fetch`，目标都是用户档案里的 `baseUrl`：

| 文件 | 方法 | 用途 |
| --- | --- | --- |
| `src/engines/openai-compat.ts:126` | `POST {baseUrl}/chat/completions` | 送翻 |
| `src/background/models.ts:129` | `GET {baseUrl}/models` | 设置页"获取可用模型" |

## 边界澄清（容易被误读成远程代码的三处）

1. **`PROVIDER_PRESETS` 里的 `api.openai.com` / `api.deepseek.com`**（`src/shared/settings.ts:82-87`）只是**表单预填值**：用户点"OpenAI"预设时才把地址填进输入框，不点就不发请求；扩展不会自动连任何预设域名。
2. **提示词是数据，不是代码**：`systemPrompt` 由用户填写、随请求体发送，不参与任何求值。
3. **译文不经 `innerHTML`**：远端文本只经 `textContent` 落地；即使模型返回 `<script>`，也只会显示成一段文字。

## 变更纪律

任何引入下列之一的改动，都必须先更新本文件并重新提审，不得随版本静默上线：

- 从远端拉取 `.js` / `.wasm` / 远程 `import()`；
- 用 `eval` / `new Function` / `setTimeout(string)` 求值远端字符串；
- 注入远程 `<script>` 或 `<link rel=stylesheet>`；
- 增加任何遥测、上报、心跳端点。

## 核对人 / 日期

- 核对人：________
- 日期：________
- 核对时请重跑上面那段 grep，并确认 `dist` 与 `src` 出自同一次构建（`npm run build` 后比对 `dist/manifest.json` 的 `version`）。
