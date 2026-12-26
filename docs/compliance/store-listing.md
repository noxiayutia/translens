# 商店上架材料 · store-listing

**状态**：定稿态（D2 已拍板 = (b)；**单一用途说明仍留 `TODO: 阻塞于 D1`**）。
**对应验收**：T5.1 验收 3（单一用途）、验收 4②（权限理由）、验收 6（与 `manifest.json` 交叉核对）。
**机器守卫**：`node scripts/check-claims.mjs`（禁词、必备表述、权限双向对齐、表格行数）。

## 1. 单一用途说明

> `TODO: 阻塞于 D1` —— 定稿态填写，≤1 句，须含"在网页上就地翻译正文"；不得出现"通用浏览器增强""效率套件"等泛化措辞。

## 2. 权限理由（**4 项**，逐项一行）

D2=(b)：保留静态全站注入、改口径。`optional_host_permissions` 已**整条删除**（见本节末的说明），
所以它不再是一行理由——它已经不是一项权限。

| # | 权限项 | manifest 位置 | 理由（≤1 句） | 状态 |
| --- | --- | --- | --- | --- |
| 1 | `storage` | `permissions[0]` | 保存用户设置、引擎档案与本地翻译缓存；不同步、不上传。 | 已填 |
| 2 | `contextMenus` | `permissions[1]` | 在右键菜单提供"翻译此页 / 翻译选中文本"入口，由用户主动触发。 | 已填 |
| 3 | `activeTab` | `permissions[2]` | 用户点击图标、右键菜单或快捷键主动触发翻译时的临时授权通道；静态注入在受限页不生效时的兜底。 | 已填 |
| 4 | 静态全站 `content_scripts` | `content_scripts[0].matches` | 读取所有网站内容以提供整页翻译；整页 / 划词 / 悬停翻译的核心功能必需（安装提示即"读取和更改您在所有网站上的数据"）。 | 已填 |

**关于 `optional_host_permissions`（已删除，不再申请）**：D2=(b) 的连带动作。删除依据是两条实测
（Chrome 156，读数见 `docs/compliance/permission-snapshot.md` §④ 与 §⑥）：
① 它**不贡献** `chrome.permissions.getAll().origins`——那两项 `http://*/*`、`https://*/*` 来自静态
`content_scripts.matches`；② 删掉之后 `permissions.contains(<任意远端 origin>)` 仍为 `true`、
`permissions.request(...)` 直接返回 `true` 且不弹框，**没有任何代码需要它**。
留着的唯一后果是在商店审核里多一项要解释的声明，而它没有用途。

## 3. 与 `manifest.json` 的交叉核对

只核"要权限的项"，图标 / 弹窗 / 快捷键不是权限项，不进这张表。

| manifest 项 | 当前值 | 文档落点 | 核对状态 |
| --- | --- | --- | --- |
| `permissions[0]` | `storage` | §2 第 1 行 | 已填 |
| `permissions[1]` | `contextMenus` | §2 第 2 行 | 已填 |
| `permissions[2]` | `activeTab` | §2 第 3 行 | 已填 |
| `host_permissions` | `[]`（显式空数组） | 无对应行（不声明任何默认主机权限） | 已核（空） |
| `optional_host_permissions` | **键不存在**（D2=(b) 已删除） | §2 末的说明段落 | 已核（不存在） |
| `content_scripts[0].matches` | `["http://*/*","https://*/*"]` | §2 第 4 行 | 已填 |
| `content_scripts[0].all_frames` | `false` | 未列（不产生额外站点访问） | 已核（false） |
| `minimum_chrome_version` | `"102"` | 非权限项（低于它直接拒绝安装） | 已核 |

反向核对（文档 → manifest）：§2 的四行都能在上表找到对应 manifest 项，无多写、无漏写。
这一步现在由 `scripts/check-claims.mjs` 自动执行（表格行数 = 需要理由的权限项数）。

## 4. 上架产物清单

| 产物 | 现状 | 阻塞 |
| --- | --- | --- |
| 图标 `store-assets/icon-128.png` | **已就位**，与 `dist/icons/128.png` 同哈希（`ab203f01…`） | 无 |
| 商店截图（3–5 张） | 只有计划 `store-assets/screenshot-plan.md` | 定稿态拍摄；文案受 D1 影响 |
| 单一用途说明 | 本文 §1，**`TODO: 阻塞于 D1`** | D1 |
| 远程代码声明 `remote-code-declaration.md` | **已定稿**（零远程代码 + 数据流向） | 无 |
| 数据使用披露 `store-data-usage-form.md` | **已建**（逐字段对应 CWS 表单） | 最终措辞 `TODO: 阻塞于 D1` |
| 隐私政策 `docs/privacy-policy.md` | **已建**（五要素齐备） | 无 |
| 权限快照 `permission-snapshot.md` | 已更新为 D2=(b) 后的 manifest 事实（含 §⑥ 删除后的实测） | ③ 安装提示截图仍缺（商店形态补拍） |
| `scripts/check-claims.mjs` | **已建**，`node scripts/check-claims.mjs` 通过 | 无 |

## 5. 写作纪律（给填表的人）

- 每一项理由只写"这一项让用户得到什么"，不写"可能用于""未来支持"。
- **不许**把静态 `content_scripts` 写成"仅在被授权时访问"：它是**安装即全站生效**，
  `getAll().origins` 已经把这件事写死。
- 任何与 `manifest.json` 不一致的措辞，`node scripts/check-claims.mjs` 会直接判红。
- 单一用途说明定稿时，同步检查 `docs/privacy-policy.md` 与 `store-data-usage-form.md` 的第一段
  是否是同一口径（三份文件对外说的是同一件事，不能各写一套）。

## 6. 核对人 / 日期

- 核对人：________
- 日期：________
