# 变更记录（Changelog）

> 本文件记录 `taptap-pvz2-forum-moderator` 的版本沿革与关键改造。
> 操作细节见 `SKILL.md`；本文件侧重「改了什么、为什么、踩了什么坑」。

---

## 2026-12-15 补丁：清死代码 +「@ 互动对象」改走平台原生 `reply_to`

### ① 回复互动玩家时不 @ 对方（大哥报的现场）

现象：`https://www.taptap.cn/moment/881881558045165473` 里我们回的几条，界面上看不出在回谁。

根因不是文案，是**接口字段**。平台用 `reply_to_id`（CLI：`reply_to_reply_id`）
记录「在回哪一条」，我们从 2026-11-02 起就一直传空串。

| 证据 | 内容 |
|---|---|
| 玩家的回复 | `408324045` / `408335515` / `408325751` → `reply_to = {name, user_id}` 有值 |
| 我们的回复 | `408323848` / `408325839` / `408335634` → `reply_to = null` |

另一条**一直是死参数**的旧路：mention 节点。
提示词明确让模型「正文不要写 @」，正文又过 `stripLeadingMention`，
而 `buildContentsWithMentions*` 只在**正文里找到 `@名字`** 时才生成节点
⇒ 节点数恒为 0，一次都没 @ 出去。

改法（一条链路贯通）：

| 层 | 改动 |
|---|---|
| `lib/interact.mjs` | `replyTargetFor()` 新增 `replyToId`：同层楼中楼 = 被回的那条评论 id；一级回复的楼中楼 = 空（挂载点本身就是对方那条，天然有通知） |
| `plugins/interact.mjs` | plan 用 `replyToId` 取代 `mentions`（后者在此路径永不生效） |
| `lib/send-layer.mjs` / `lib/interact-send.mjs` | 透传 `plan.replyToId` |
| `lib/reply-nested.mjs` | CLI 档 → `replyToReplyId`；接口档 → `replyToId`，且被拒时**退回「不指定人」重发**（宁可少个 @，不能发不出去） |
| `lib/taptap-cli.mjs` | `createChildReply({ replyToReplyId })` → `reply_to_reply_id`（不传就不带该键） |
| `lib/taptap-api.mjs` | `childComment({ replyToId })` → `reply_to_id` 不再恒空 |
| `post-admin.mjs fetch` | 打印 `↳回复@名字`，以后一眼能验 |

正文**不塞 @ 名字**：玩家自己的回复正文里也没有 @，归属全在 `reply_to`；再塞反而双重 @。

### ② 清掉无人使用的残留

| 删的 | 为什么 |
|---|---|
| `review.accountLost.scanPages`（config + schema + `SCAN_PAGES` 常量） | 评价守值改按时间窗口扫之后**没有任何读取点**，纯残留 |
| `scripts/lib/review-cursor.mjs` + `test-review-watch.mjs` 的「采集页规划」整段 | 同上，`from` 游标深翻已被窗口扫描取代 |
| `人工命令说明.md` 里「游标卡上限 → 删 `data/review-cursor.json`」 | 机制已不存在，照做会找不到文件 |

### ③ 脱敏口径（大哥 2026-12-15 定）

| 对象 | 处理 |
|---|---|
| 游戏公司官方账号（如 `拓维游戏`） | **保留**：不遮、不扫 —— 是公司机构号，社区公开名称 |
| 版主昵称（个人身份） | 正常脱敏 |
| 玩家昵称（含 `123`、`…………` 这类没信息量的） | 正常脱敏 |
| 我们自己的助手别称 | 保留（既有约定，`PUBLIC_ALIASES`） |

修掉一处漏：`maskQa` 原来对「不含 2 个汉字」的昵称**整个跳过** →
`author: 123`（live 里确有其人，`user_id` 771406825）原样进了仓库。
现在**字段值一律遮**，只是**不进敏感串名单** ——
否则 `123` / `我` 会在全仓库正文里误伤一片、扫描直接不可用。
「要不要遮」和「要不要拿去扫全库」是两件事。

测试示例仍用虚构昵称（大哥确认可以），真实昵称从不写进源码。

**删掉「正文全文替换」**（大哥：不能全文替换，要防止昵称攻击污染正文）：

```diff
- for (const name of names) {
-   out = out.split(name).join(maskValue(name));   // ← 昵称是玩家可控输入
- }
+ // 正文一个字不动；昵称仍进敏感串名单 → 发布体检发现就报错，不自动改写
```

昵称是**陌生人能改的输入**：注册成「冰车」「在吗」就能把整篇答案改写；
逐个替换还会互相改变匹配位置，越遮越乱。
实测全量扫描 267 条答疑库：正文提到自己昵称的 **0 处** ——
这段代码从没真正起过作用，只留下风险。
现在改成**拦截而不是改写**：正文真写到真实昵称 → 发布当场失败，由人处置。

### ④ 测试

新增 `scripts/test-reply-to.mjs`（29 条）：`replyTargetFor` 的归属决策、CLI `--data`
里真的出现 `reply_to_reply_id`、不传时不出现、`replyToComment` 透传与回传、
接口档 `reply_to_id` 取值与降级重发、发送层 `plan.replyToId` 全链路。
全量 **125 套 / 0 失败**。

---

---

## v2.10.0 — v8 实施：三道去环 + 取消数量闸 + 合并回复 / 父链 / 评论级识图（2026-12-03 ~ 12-10）

> 这一版是 `实施准绳 v8 · 草案` 的落地。原则：**先把安全前提修好，再开无限**。
> 过程记录见任务目录 `output/01-准绳与设计/实施准绳 v8 · 草案的处理报告.md`。

### ⑪ 官方公告 → 资料库（2026-12-10）

大哥指出：官方【前瞻】公布的活动信息（例：新手狂欢季）**没有自动通道** ——
`config.ingest` 的 official 源只吃手填 url 列表、产出是 facts；`qa/资料/` 全是人写的；
而 collect 的沉淀只处理「他人已回复」的提问帖，公告帖根本不走那条路。

现在：官方帖本来就在论坛 feed 里 → 复用现有抓取（不新增接口）→ 命中官方账号 →
**用 CLI 读全文** → 判「像不像公告」→ 落 `qa/资料/doc-official-<momentId>.md`。

| 设计点 | 做法 |
|---|---|
| 认官方 | 按作者 uid（默认 `742642281`，可配 `official.uids`） |
| 判公告 | 标题带【前瞻】/【公告】等 + 正文有活动要素 + 不含整活特征 |
| 🔴 不看字数 | 大哥：「为什么有字数？用 CLI 读全文」→ 列表正文是 **200 字截断**，拿它下判断既漏短公告又误收长整活。现在**一律先读全文**（`getMomentDetail` 的 CLI 档 `fullText:true`，实测该帖 **1507 字**），拿不到全文就跳过 |
| 不做更新 | 同名资料已存在即跳过，绝不覆盖人写的文件（大哥口径） |
| 不标前瞻 | 生成的文件里不写 status/前瞻字段，只把活动说清楚（大哥口径） |
| 幂等 | `data/official-docs.json` 记已处理 momentId（人工资料覆盖的帖也在这里登记） |

验收：`test-official-docs.mjs` **35 条**；全量 **123 套 0 失败**；live 实跑：CLI 读到 1507 字全文、
判为公告、但该帖已有人工资料 `doc-newbie-carnival` → `created:0`（不重复建档）。

### ⑩ 补沉淀通道：修「评论晚到 → 答案永远进不了库」（2026-12-10）

大哥问「Skill 流程中处理不了吗？我每次都提示」。查出来是**一条断链**，不是单点 bug：

- `collect.mjs` 的「他人已回复 → 沉淀」只在**处理那一帖的瞬间**有效；
- 实测（帖 `880067978626862669`）：12:36 首处理时评论 0 条 → 判 `no_need`（终态）；
  12:56 / 14:28 才有人答，`stat.comments` 0 → 8；
- 而重新入队的判据里**没有「评论数变了」**（2026-12-06 为堵自我循环砍掉的，一帖曾被回 29 次），
  加上 `no_need` 属终态 → **永不重新入队** → 沉淀代码永远执行不到。

修法：新增 `lib/digest-catchup.mjs` + `scripts/digest-catchup.mjs`（CLI），
守护循环按 `catchup.everyMinutes`（默认 60）复查一次：

| 设计点 | 做法 |
|---|---|
| 选谁 | 只挑 `qa_status ∈ {no_need, manual}` 且「记录评论数 < 当前评论数」的帖 |
| 幂等 | 处理完把当前评论数写回 `post_comment_count`；沉淀成功再落 `post_event(kind='digest')` |
| 不自我循环 | **绝不发评论**（不 import replier / 发送链路）→ 评论数只会因玩家发言而变 |
| 只写库 | 不改帖子状态、不夸奖；条目仍走 `buildQaEntry()` 的有效回答闸 + 排除自己评论 |

验收：`test-digest-catchup.mjs` **34 条**（含「绝不发评论」静态锁）· 全量 **122 套 0 失败**。
live 预演当场捞到 1 条真遗漏 ——《大佬们，没有五阶塔黄和龙，香蕉该怎么搭配打无尽》→ 65%。

### ① 安全前提 S1~S5（开无限之前必须先修）

| 项 | 问题 | 修法 |
|---|---|---|
| **S1** A2 写键断点 | live `post_event` 9,837 行里 `sentCommentId` **0 行** → 第二道去环完全空转 | 发送成功时落库 `sentCommentId` |
| **S2** A3 写键分叉 | 队友 id 写两处不同步 | 统一 `teamIds` 写键 |
| **S3** A3 哨兵生产不可达 | 哨兵分支在产品路径走不到 | 修通触发条件 |
| **S4** 产物队友识别 | 发布产物里 id 被脱敏 → 判不出自己人 | 三道判据改「或」+ 配置文档 + install.md §2.5b |
| **S5** 去环回归真实性 | 用例没有真构造，拿掉任一判据仍全绿 | 补真构造，**6 处变异测试全部翻面** |

### ② 口径落地 V8-1 ~ V8-6

- **V8-1** 巡检只判定/触发/写库，**不发言**；「正常、无需处理」也写库
- **V8-2** 取消数量闸 —— 移除 `inspectMaxPerRound` / `inspectMaxWrongPerRound` / `samePlayerLimit`（靠安全前提兜底，不靠限条数）
- **V8-3**「新的」= 通知 **或** 呼喊（OR），两个入口都先过「识别自己」
- **V8-5** 插件四通道接 CLI —— 恢复 **CLI → 页面 → 匿名接口** 三级降级链，`test-d2-readiness` 断言锁死顺序
- **V8-6** kind 表补齐 `chat` / `refuse` / `proactive`

### ③ V8-7：TapTap-AI 接入为第二取数源

薄适配层，与 `baidu-websearch` **并行**；Node 直连 `ask` 真机验证通过（200 / 1648 字 / cid 可回查）。

### ④ 新增四个功能

| 功能 | 要点 | 回归 |
|---|---|---|
| **合并回复** | 同玩家 + 同父级 + 中间无他人插话 → **合成一条**（无固定时间窗）；`mergedIds` 整组标 `done` | `test-merge-followups`(27) |
| **识别自己加固** | 三道严格判据（或关系），兼容 CLI 原始对象；**宽泛别名 `summon.aliases` 绝不参与** | `test-self-identify`(26) |
| **父链上下文 C 全用** | 帖子 → 一级回复 → 楼中楼；父评论是别人时不算「冲我们来」 | `test-thread-parents`(13) |
| **干跑采样工具** | 翻历史帖判定 → 出待标注 CSV，**不发送** | `scripts/inspect-dryrun.mjs` |

### ⑤ 阶段 3：19 项 P0/P1/P2

含 `schedule.ps1` 编码错配、**日志恒 0 字节**（3 个 JS + rerank；live 实测 0 → 20 万+ 字节）、
`local-src` 静默跳过、T1 判据双份、旧内核块「复活成无闸版」、只写不读字段等。
`wrongIgnored` 不再占 `pending` 池。

### ⑥ 评论级识图 / 征集帖判定 / 上下文不截断

- **图片不只看帖子配图**：**每条评论的图**也进识别 → 纯图片评论不再被判成「漏回」
- 帖子上下文按 `lib/limits.mjs` 的字数上限截断，不再硬砍

### ⑦ 时间窗户径（重要澄清）

`watch.interact.inspectDelayMin=10`（太新等通知）/ `inspectMaxAgeHours=2`（太旧只留证据）。
**窗口决定「回不回」，不是「该不该回」** —— `too_old` / `too_new` 仍计入 `missed`，只是不补发。

### ⑧ 部署与回归

- live 同步三轮，**119 套全绿**（在 live 目录实跑）
- 5 端口全部 LISTENING：45871 / 45872 / 45873（单实例锁）+ 8790 / 8791（Python 服务）
- 日志复活：`mod-watch.log` / `review-watch.log` 从 **0 字节** 变有内容，且每轮一条心跳

### ⑨ 文档一致性校准（2026-12-10）

- `package.json` 版本 **2.9.3 → 2.10.0**（原先落后于本文件里的 v2.9.4）
- **安装文档补齐第三个守护 `review-watch`** 与 **45871/45872/45873 单实例锁端口**
  （此前安装文档完全未提 → 新人会漏装评价通道、把「端口占用」误判成故障）
- `references/install-guide.md`：**Node ≥18 → ≥22.5**（与主文档冲突）、答疑库形态改 `qa/entries/`、识图改独立仓库
- 统一 pip 包名：`rapidocr`、`opencv-python-headless`
- `README`：「自检 81 套」→ **119 套**；「评价还不会自动跑」→ **已在跑**；文档表补全 4 份安装文档
- `SKILL.md`：删掉已不存在的 `skills/image-recognition-ai-ocr/`，补「v8 新增能力速查」

### ⑩ 发布加固（2026-12-10 下午）—— 路径可移植 / 脱敏补漏 / 示例配置

**起因**：发现真实工作邮箱进了 4 个公开仓库的提交元数据（已彻底清除、仓库已重建）。
由此定下三条规则（已并入 agent 常驻规范）：个人信息进本地配置、代码零硬编码、对外身份必须申请。

| 项 | 变化 |
|---|---|
| **脱敏补漏** | `maskQa` 补 **`author:` 字段**遮罩（live 自动沉淀的条目带真实昵称，旧的 189 条没这字段所以一直没暴露）；`maskValue` 统一 **8 位**（中间 `*`，保留首尾） |
| **文档路径占位化** | `maskLocalPaths` **接进发布流程**（此前写好但从未被调用）：`.md` 里本机路径 → `<盘符>:\Users\<你>`。**只处理文档，不处理代码**（代码里替换会让人跑不了） |
| **代码零硬编码** | `lib/replier.mjs` 的硬编码盘符 → 环境变量 `NPM_GLOBAL_ROOT`；`test-publish-refs.mjs` 的检测规则改 `userInfo().username` **动态取**（写死真实用户名 = 把要防的东西印在检查器上） |
| **配置统一** | `config.paths` 新增 5 个外部路径键（`opencliMain` / `npmGlobalRoot` / `baiduWebsearchSkill` / `imageRecognitionSkill` / `taptapAiSkill`）；启动时由 `lib/config.mjs` 注入对应环境变量 → **改配置即可，不用改代码**；空值 = 自动探测 |
| **示例配置** | 发布包**不再带真实 `config.json`**，改发 `scripts/config.example.json`（占位 + 字段说明）。`cp` 后填，或直接跑 `install.mjs`（缺配置会自动生成） |
| **回归** | **120 套**（新增 `test-paths-env`：25 条断言，覆盖 config→env 注入、env 优先、目录自动拼入口、`{{SKILL}}` 展开） |
| **推送工具** | `push-via-api.ps1` / `push-incremental.ps1` **不内置任何账号**：身份从 `-AuthorName/-AuthorEmail` 或 `git config` 读，缺了报错并教怎么配 —— 别人用它推自己的仓库时用自己的身份 |

> 给使用者的影响：**clone 下来没有 `config.json` 是正常的**，见 `docs/install.md` §2.5。

---

## v2.9.4 — 目录整治 + 4 个新 bug（OCR 双实例 / 只增不减 / 审计器假红）（2026-12-02 下午）

### ① 目录整治（大哥要求「分类整理 / 归档 / 无用清理」）

| 目录 | 处理 | 效果 |
|---|---|---|
| `logs/` | 删 28 个调试时手动启动留下的日志 | **6.24 MB → 1.19 MB** |
| `reports/` | 11 月产物 → `归档-2026-11/` | 根 **58 → 12 个** |
| `data/` | 删空壳 `post-records.db`（全 0 行）、清 `tmp/` | −8 个文件 |
| `data/review-state.json` | **10002 → 3000 条** | **2.53 MB → 0.77 MB** |
| `qa/` | 删 `答疑库.md.backup.md` | −77 KB |
| `docs/` `references/` | 设计文档与 `skill-full.md` → 各自 `历史/`（连带改 **46 处**链接） | 死链 0 |

### ② N19 OCR 双实例（根治）

`ThreadingHTTPServer` 默认 `allow_reuse_address=1`，Windows 下**第二个实例也能绑同一端口** →
实测 8791 两个 PID 同时 LISTENING，两份模型常驻、请求随机分配、分不清谁在服务。
node 侧早有端口锁，Python 服务一直没有。

修：`server.py` 加 `_port_taken()` 启动前探测 + 绑定 `try/except` 兜底，
占用就打印「已有实例在运行」并 **exit 0**（不是错误）。
实测 `_port_taken('127.0.0.1', 8791) === True` / `(…, 8799) === False`。

### ③ N20/N21 「只增不减」的目录

| 目录 | 原来 | 现在 |
|---|---|---|
| `data/replied/*.flag` | 只增不减，积 133 个 | `pruneFlags()` 保留 30 天，进每日整理 |
| `review-state.reviews` | 只增不减，10002 条 / 2.53 MB | `pruneReviews()` 保留最近 10000 条（保存前跑）；已手动瘦身到 3000 条 |

> **都不能全清**：flag 是「这帖已回过」的凭据、reviews 是「这条评价处理过」的去重凭据，
> 清了会**重复回复玩家**。所以按时间/条数保留，不按「全删」。

### ④ N22 审计器把代码当注释删了（假红）

`codeOnly()` 原来**先删块注释**。只要**行注释里出现通配路径**
（我写的那条 `data/replied/*.flag`），正则就从那个位置一路吃到下一个闭注释符
→ **把 L504~L1180 共 676 行代码当注释删掉**
→ 审计从 **54✅ 掉成 44✅/6⚠️/4❌**，`test-d2-readiness` 3 项假红。

修：**先删行注释，再删块注释**；`test-d2-readiness` 同一个坑一起修；
那条注释也改写成不含通配符。

> 这是本轮最值得记的：**代码没问题，是工具坏了**。
> 我差点以为是 collect.mjs 被写坏，去恢复备份——查到底才发现是注释触发的正则。

### ⑤ 交付纪律新增 D7 / D8（见准绳 §十七）

- **D7**：任何"去注释再分析"的脚本，必须**先删行注释、再删块注释**
- **D8**：「只增不减」的目录必须有清理（但要按时间/条数保留，不能全清）

### ⑥ D2 判定 + 提速

D2 档位与纪律 ✅，但**两项准确率算不出来**（漏接样本 1 条、说错 0 条）→ **不能进 D3**。
按大哥选择 **B 提速**：`interact.revisitLimit` **10 → 20**（D2 只记录不执行、零风险）。

### 验证

`npm test` **99 / 99**（exit 0）· `audit-real` **54 / 54** · `test-d2-readiness` 26/0 ·
`test-prune-flags` 11/0 · live 就地复跑同样全绿 · 5 程序各 1 实例。

---

## 相关独立 skill 进展（2026-12-03 上午）—— **forum-moderator 本体无代码改动，版本号仍为 v2.9.4**

这一节记的是**同一项目下另外两个独立 skill** 的进展，它们不影响 forum-moderator 的代码与版本号。

### ① `taptap-ai`：从「只读」升级为「可读 + 可问」

上一轮的唯一缺口（TapTap-AI 的「发起提问」接口没拿到）**已补上**。

| 项 | 之前 | 现在 |
|---|---|---|
| 提问接口 | ❌ 未知 | ✅ `POST /webapiv2/sight/search/v1/conversation`（SSE 流式） |
| 实测 | —— | 一次完整问答 **703~754 事件 / 1275 字 / 10.3 s**，exit 0 |

**关键约束（写进 SKILL.md §五）**：`TAPTAP_SESSION` 是 **httpOnly**，
`document.cookie` 读不到、Node 也拿不到 → 实测直连 **401 `未认证: Unauthenticated`**，
补空 session 一样 401。所以 **`ask` 必须借浏览器身份在页面内发 fetch**；
读接口（list/detail/abstract/video/guide）仍走 Node 直连。

> 🔴 **2026-12-09 / 12-10 更正 —— 上面这条约束已作废。**
> 真因是**拿不到 httpOnly 的 `TAPTAP_SESSION` 值**（`document.cookie` 读不到），
> 不是「Node 不能用」。把真实 session 配进 `data/taptap-ai-auth.json`（或 `TAPTAP_AI_*` 环境变量）后，
> `ask` Node 直连 **200 / 940+ SSE 事件 / 1450+ 字**，`convId` 可用 `get-conversation-detail` 回查。
> 浏览器通道（`page-ask.mjs`）降为 **`--browser` 兜底**；`cli.mjs ask` 默认走 Node
> （此前文档改了、代码没改，2026-12-10 才真正接上）。
> 另：`postSse` 现以服务端的 `event:end` 判完整性，输出 `ended` / `incomplete`；
> **空流改为 `ok:false`**（此前流一结束就无条件 `ok:true`，断流会被当成功）。

**踩到的三个环境坑**：

| # | 坑 | 现象 | 解法 |
|---|---|---|---|
| E1 | PowerShell 5.1 传参拆散 | 引号被剥掉（`split("=")` → `split(=)`） | Node `spawnSync(process.execPath, [mainJs, ...args])` 数组传参；或 `node <entry> --% args` |
| E2 | 沙盒禁管道捕获子进程输出 | `spawnSync … EPERM` | stdio 用**文件 fd** 而非 `pipe`，跑完再读文件 |
| E3 | CDP `Runtime.evaluate` 等不了完整 SSE | 约 115 s 超时，标签页被卡死（后续 eval 全排队超时） | 拆三步：发起 → 轮询 → 取结果 |

**提问格式约定**：游戏名 + 问题，游戏名用**全称**「植物大战僵尸2」而非「PVZ2」。
`format.mjs` 规范化，`test-format.mjs` **19 断言**锁死。

**新增文件**：`scripts/page-ask.mjs`（浏览器内 SSE 提问）· `scripts/format.mjs` ·
`scripts/test-format.mjs`（19 断言）· `scripts/test-ask.mjs`（端到端，真发一次提问）。

### ② `js-bundle-recon`：新技能（通用工具）

大哥要求：「『扒页面 JS bundle』这个方式需要单独作为技能/脚本，后续你会经常用到。」

抓包抓不到接口时的替代路径：从**公开 JS bundle** 里反查 API 路径 / 请求方法 / 字段名。
**纯只读静态分析，不需要登录、不产生业务数据**。

实战：TapTap AI 原抓包 5 个接口**全是 GET**，提问口完全没出现；
一条 `recon.mjs` 命令就从懒加载 chunk 里挖出了 `/webapiv2/sight/search/v1/conversation`。

**脚本自己踩的坑**：路径后面紧跟 `?` 会被漏掉 —— 代码常写成
`"/webapiv2/x/v1/y?X-UA=".concat(…)`，只认引号的正则会把**最关键的那条整条漏掉**。
匹配结尾必须用 lookahead 同时接受 `?` 和引号。

### ③ 工具选择的教训

大哥当场纠正：「**？为什么不用 OpenCLI**」——
我第一反应走 `bsk_*`，结果扩展没连上就卡住；
而 **opencli 扩展一直是绿的**（`opencli doctor` → `extensionConnected: true`），我却没先查。

**教训**：抓不到请求时**先查能力清单再选工具**，`opencli browser network` 本身就是抓包能力。

### ④ 发布前死链 19 处（上一轮「归档」埋的雷）+ 新增 `test-dead-links.mjs`

上一轮把 `docs/方案.md` 归档到 `docs/历史/`、`references/skill-full.md` 归档到 `references/历史/` 时，
**外面指向它们的链接改了（46 处），但它们自己内部的相对链接没改** —— 归档多了一层目录，
`../references/x.md` 就解析成了 `docs/references/x.md`。
而这些归档文件**都在发布白名单里** → **发布后 GitHub 上全是死链**。

| 文件 | 死链 |
|---|---|
| `docs/历史/方案.md` | 5 |
| `docs/历史/方案-初版-20261026.md` | 3 |
| `docs/历史/图片识别-技术设计稿-20261116.md` | 2 |
| `docs/历史/图片识别-调研报告-20261116.md` | 2 |
| `references/历史/skill-full.md` | 6 |

**全部已修（死链 0）**，并新增 `scripts/test-dead-links.mjs` 接进 `npm test`：

- **口径单一真相源**：从 `publish-repo.mjs` 的白名单里解析「哪些会发布」，
  不自己维护一份表（曾因两套口径不一致误报 `CONTRIBUTING.md`）
- 目录链接单独判（GitHub 渲染成文件列表，目录里有已发布文件就算活链）
- 判「是不是目录」必须用 `stat` —— `playbook/` 全是 `.md`、没有子目录，但它就是目录链接
- 剥代码块再扫（否则 PowerShell 的 `$_` 被当路径 → 误报）

顺带：`docs/evidence/06-图片取图schema实测-20261116.md` 引用的截图不在白名单 → 已加进去。

### ⑤ 镜像与真源不一致：镜像里多一份识图副本

| 位置 | 之前 | 现在 |
|---|---|---|
| live（真源） | 没有 `skills/` 目录 | 不变 ✅ |
| 镜像 `work/skill/skills/` | **21 文件 / 164.8 KB** | **已删** |

`README.md` 指向 `skills/image-recognition-ai-ocr/SKILL.md` → **发布后死链**；
且让人以为「skill 根下应该有个 `skills/`」。链接已改指独立仓库。

### ⑥ 顺手抓到的真 bug：测试把临时 SQLite 泄漏到系统 temp（累积 52.94 MB）

清理 `work/_qc_tmp`（641 MB / 9057 文件）时发现根因，顺手查了当前沙盒 temp：

| 指标 | 修复前 | 修复后 |
|---|---|---|
| sqlite 三元组（`.sqlite` + `-wal` + `-shm`） | **768 个** | **0** |
| WAL 占用 | **52.94 MB** | **0** |
| 删不掉的临时目录 | **295 个** | **0** |
| 单个 `-wal` 最大 | **1.4 MB** | —— |

**两个根因**：

| # | 根因 | 修法 |
|---|---|---|
| **N23-a** | 8 个测试只 `unlinkSync(f)` 删主库，漏了 `-wal`/`-shm`（SQLite 开了 WAL） | 临时库改放进 `mkdtemp` 目录 → 收尾整目录删；显式 `closeDb(db)` |
| **N23-b** | 9 个测试「先删目录、后关句柄」→ Windows 锁住 `.sqlite` → `rmSync(..., {force:true})` **静默失败**；其中 3 个压根没写清理 | 收尾统一：**先 `closeAllDbs()`、再删目录** |

**核心修法（`scripts/lib/db.mjs`）**：`openDb` 登记所有打开的连接，**进程退出时统一关闭**
（用 `Set` 管理 → 只注册一个 exit 监听器，不触发 MaxListeners 警告）；
另加 `closeDb(db)` / `closeAllDbs()` 供显式使用。

> 不是「测试洁癖」：Windows 上不关句柄 → 临时目录删不掉 → 每跑一次回归漏一份。
> 而 `rmSync` 的 `force:true` **把错误吞了**，所以一直没人发现。

`test-collect-scope` 立了功：第一版把清理插在块外（`dir` 是块内 const），
它立刻报「跨块引用 2 处」并给出修法。

### ⑦ 顺带清理

| 项 | 处理 |
|---|---|
| `work/skill/probe-cli-live.mjs` | 无引用的调试遗留 → 删（`scripts/probe-dom.mjs` 是发布清单里的正式工具，保留） |
| `__pycache__/*.pyc` | live 的 4 个 skill 里都有 → 删（Python 自建，不影响运行） |
| `work/skill/.gitignore` | 补 `__pycache__/` `*.pyc` |

### 验证

`taptap-ai`：`test-format` 19/19 · `test-ask` PASS · `node --check` 四脚本全 0 ·
**live 就地复跑**（`test-format` 19/19 · `test-ask` PASS · `cli.mjs ask` exit 0，1275 字/754 事件）。

`forum-moderator`：**`npm test` 99 → 100 / 100**（新增死链测试）· `audit-real` 54/54 ·
`test-d2-readiness` 26/0 · `test-dead-links` 5/0 · **死链 0** · **沙盒 temp 残留 0** ·
**live 就地复跑同样全绿**。

> ⚠️ `db.mjs` 的改动**要等守护进程下次重启才生效**（ESM 不热重载）；
> 当前运行中的 5 个程序不受影响。

### ⑧ `taptap-ai` 建独立仓库发布

| 项 | 值 |
|---|---|
| 仓库 | <https://github.com/WangXZo/taptap-ai>（public） |
| commit | `a559f65` |
| 文件 | **10 个**（README / LICENSE / .gitignore / SKILL.md / 6 个 scripts） |
| 校验 | 本地与远端 `SKILL.md` **SHA-256 一致** |

发布前跑了**脱敏扫描**（`work/tools/check-repo-clean.mjs`）：
抓绝对路径 / 本机用户名 / 真实 token / 凭据文件混入。
抓到 1 处真问题 —— 注释里写了 Windows 系统绝对路径，已改成通用描述。

> 至此两个独立 skill（识图 / TapTap AI）都**只有独立仓库一个分发口**，
> 主仓库不再随包分发任何子技能。发布文档合并为 `output/发布-独立skill仓库.md`。

### ⑨ work 根目录 219 个散落文件已清

| 项 | 结果 |
|---|---|
| 清理前 | **219 个文件 / 5.6 MB**（160+ 个一次性探针 `probe-*` / `verify-*` / `check-*` / `audit*`…） |
| 处理 | **先打包再删**（零风险）：`_archive-work-root-mjs-20261203.zip`（168）+ `_archive-work-root-rest-20261203.zip`（51） |
| 校验 | zip 条目数与原始文件数**逐一核对**（168 + 51 = 219） |
| work 体积 | **52.1 MB → 49.7 MB** |

**顺带救回长期工具**：`push-via-api.ps1` / `push-incremental.ps1` / `push-prune.ps1`
是发布脚本不是垃圾 → 恢复到 **`work/tools/`**，并把写死的提交说明**参数化**（`-Message`）。

### ⑩ 5 个后台程序已重启（载入 `db.mjs` 修复）

| 程序 | 端口 | 旧 PID → 新 PID |
|---|---|---|
| 答疑 watch | 45871 | 28184 → **43152** |
| 版主 mod-watch | 45872 | 14504 → **36860** |
| 评价 review-watch | 45873 | 33976 → **35412** |
| rerank | 8790 | 19900 → **55888** |
| OCR | 8791 | 37952 → **43992** |

5 个全部 1 个实例、日志正常、`/health` 200。

> 坑：`Stop-Process` / `taskkill` 在**沙盒内**都返回 `Access denied`（进程跑在沙盒外），
> 必须提权才能停。
>
> 又踩了一次老坑：改完 `push-via-api.ps1` 丢了 BOM → PS 5.1 中文乱码 → 解析报错。
> **PS 脚本必须存成 UTF-8 with BOM**（文档里早有这条，我还是漏了）。

### ⑪ 五阶段全量核实（2026-12-04）—— 抓到 3 处「代码在、功能不通」

4 个只读审计子代理逐条读代码 + 实跑 + 查 live SQLite。
**主产出**：`output/各阶段实现情况-20261204.md`（逐阶段判定表 + 待办清单）。

| 阶段 | 判定 |
|---|---|
| 阶段 1 去环 | A1/A2/A4/A5 ✅；**A3 ⚠️**（代码真落地但**零直接断言**，且写键漏传 teamIds → 读写键分叉） |
| 阶段 2 增量基线 | 增量表 ✅ / 完整性守卫 ✅ / stuck 顺序 ✅；**首日基线「零回复」⚠️**（只关补发通道，主答疑通道未关）；**handled 三义 ⚠️**（主通道不落 handled=1，live 实测 12 行） |
| 阶段 3 实时并发 | 并发 5 ✅ / 库缓存 ✅；**通知 20s ⚠️**（无回归）；**T1 ⚠️**（代码真实生效但**零回归**） |
| 阶段 4 协作线 | **gh 通道 ❌ → 本轮已修**；probe ✅；**「不算新增」只做到显示层 ⚠️**；**`schedule.ps1` 的 `$at` 未定义 ❌**（方式 A 装不上）；**计划任务 02:00-05:00 窗口实机整段错过 ⚠️** |
| 阶段 5 通道优先级 | 降级层 ✅；**夸赞/安慰/分享/互动四条插件通道实际只有两级 ⚠️**（`plugin-runner.mjs:112` ctx 丢 cli） |
| **D2 只巡检不自愈** | ✅ **真实成立**（双闸无旁路；DB 实证 0 次自愈补发 / 0 次库侧补纠正；巡检报告照常产出） |
| D1 建基线 | ❌ **「零回复」无代码闸** —— 切 D1 只改 baselineOnly 会立刻回帖 |
| D3 | 🟡 接线完整但**前置条件 1 不满足**：真值标注 **0 条** |

### ⑫ 本轮修的（都已实测）

| # | 修的什么 | 证据 |
|---|---|---|
| **F1** | **gh endpoint 补 `repos/{owner}/{repo}` 前缀** | N11 只改对 argv，**漏了 endpoint 前缀** → `gh api git/ref/heads/main` 恒 404，`access:'gh-cli'` 下**协作线从未通过**。实测：带前缀拿到 sha `86da2b94…`、远端 `qa/entries` 实有 **189 条** |
| **F2** | 同步修 `test-qa-github.mjs` —— 它**把错的 endpoint 形态断言成了对的**（21 条全绿而功能是坏的） | 改成断言带前缀 + 新增「每个调用的 endpoint 都带前缀」防再犯断言。22 条全绿 |
| **F3** | **`selfHealEnabled` fail-open → fail-safe**（`!== false` → `=== true`，两处） | 键缺失时自愈由「开」变「关」。配新纪律 **D11** |
| **F5** | **「喊我们」sure/unsure 分档 + unsure 语气带试探确认**（大哥 2026-12-04 新口径） | `isSummonText` 返回 `confidence`；`summonToneHint` 注入 hint；`test-summon-tone` **30 条**全绿。巡检通道也接上 `isSummonText`（之前只看投诉 → 这类话永远漏接） |
| **F6** | **`test-d2-readiness` 的 5 条恒真断言修好** | 异步断言全部 `await` 化；断言对象不再是「可能为空的数组」；新增 4 条**行为级**断言。26 → **30 条** |
| **F7** | **发布产物真值清零** | 3 个测试文件硬编码真实 user id + 真实昵称 → 换假值 |
| **F8** | **`test-signature-split` 不再依赖会被脱敏的字段** | 发布产物 config 的 `myUserId` 被脱敏 → 断言恒红 → **别人 clone 下来测试是红的**。改用 fixture + 新增「脱敏占位不参与匹配」断言 |
| **F9** | **本机绝对路径出仓库** | `playbook/踩坑.md`、`docs/历史/方案-初版`、`计划任务注册操作手册.md`（**要给别人照抄的**）→ 改占位写法 |
| **F10** | **新增 `test-publish-refs.mjs`**（发布产物引用审计，6 条） | 本机绝对路径 / 私有资源 / 命令引用不存在 / 依赖非公共包 / 真值 / 测试依赖脱敏字段 |

### ⑬ 发布前体检：发布产物现在「别人 clone 下来能跑」

| 检查 | 修复前 | 修复后 |
|---|---|---|
| **发布产物独立 `npm test`** | **99 / 1 失败** | **102 / 102** |
| 发布产物真值 | 3 文件 / 13 处 | **0** |
| 发布产物死链 | 19 处 | **0** |
| 发布产物引用审计 | 无此检查 | **6 / 6** |

### ⑭ 我的两个失误（如实记）

| # | 失误 | 后果 | 处理 |
|---|---|---|---|
| 1 | **新建 `scripts/lib/summon.mjs` 覆盖了同名旧文件**（原有内容是「回复护栏 `assertKind`」） | 删掉后全仓 import 报错（9 个测试红） | 已从 live 恢复；新增纪律 **D13**（写文件前先确认不存在；发现同名就扩展它） |
| 2 | **PowerShell 传参把 `{...}` 当脚本块** | 绝对路径正则变成「任意字母」→ 第一轮扫描全是误报 | 改用不带花括号的形式重扫 |

### ⑮ 验证

| 项 | 镜像 | live 就地 | 发布产物 |
|---|---|---|---|
| `npm test` | **102 / 102** | **102 / 102** | **102 / 102** |
| `audit-real` | 54 / 54 | **54 / 54** | —— |
| `test-d2-readiness` | **30 / 0** | **30 / 0** | —— |
| `test-dead-links` | 5 / 0 | **5 / 0** | —— |
| `test-publish-refs` | 6 / 0 | **6 / 0** | **6 / 0**（严格模式） |

### ⑪ CLI 写通道三处修：参数补齐 + 诊断日志 + 消除 DEP0190

大哥看日志问了三条：① `[CLI] create-community-moment-reply 返回 10：confirmation_required`
② `[插件] 线程池模式：4 线程 + 多队列` ③ `DEP0190 DeprecationWarning`。
查下来 ①③ 是**真问题**，② 是正常启动信息。

| # | 问题 | 根因 | 修法 |
|---|---|---|---|
| **N24-a** | 写命令一律 `confirmation_required`（exit 10），请求根本没发出去 | CLI 给写操作加了风险闸门，**必须显式 `--yes`**，我们没传 | 写命令补 `--yes`（读命令不加，否则可能被判未知 flag） |
| **N24-b** | 加了 `--yes` 仍过不了：`developer_id` 缺失 | CLI 只认 **`--dev-id` flag**，`--data` 里的 `developer_id` **不采纳** | 统一用 `buildArgs()` 拼参数，scope 走 flag |
| **N24-c** | `DEP0190` 警告 | `shell: true` 下参数**不转义、只拼接** → 真实注入面 | 顺着包装脚本找到 **entry js**，直接 `spawn(node, [entry, ...args])`，无 shell 零转义 |

**实测前后对比**（同一命令，live 就地）：

```
修复前：[CLI] create-community-moment-reply 返回 10：confirmation_required（…requires explicit --yes…）
        + DEP0190 警告

修复后：[CLI] create-community-moment-reply 失败 exit=3：authorization/permission_denied
          — TapTap denied access: 无权访问目标资源（需要 App 54031 论坛的主管理员权限，
            你当前是该论坛的普通版主：请在开发者后台「权限管理 - 论坛主管理员设置」…）
          ↳ schema=1.0.98  app_id=54031  dev_id=1  --yes=已带  data=…
        （无 DEP0190）
```

> 从「不知道自己少传了参数」变成「**直接告诉你是权限不够、怎么才能解决**」。

#### ★ 大哥的要求：出错必须在日志里输出对应信息，不能只为消除提示

这条**写进了代码和回归**：

| 位置 | 做法 |
|---|---|
| `unwrap()` | 原来只留 `subtype`/`message`，把 CLI 用来定位问题的 **`hint` / `param` / `params` / `catalog.source_version` 全丢了** → 全部保留并回传 |
| `logFailure()` | 新增：两行式诊断日志 —— 第一行「哪个操作/什么错/退出码」，第二行「hint / param / params / schema 版本 / app_id / dev_id / --yes 状态 / stderr 尾部」 |
| `channel.mjs` | 降级日志原来只有 `（cli_failed）` 这种代号 → 补上 `message`，排查不用复跑 |
| `replier.mjs` / `reply-nested.mjs` | CLI 失败时把 `message`/`hint`/`exitCode` 带出去 |
| `install.mjs` / `replier.mjs` | 「没找到 CLI」「npm root -g 无输出」原来被 catch 吞掉 → 补诊断输出 |
| `test-taptap-cli.mjs` | 新增 **17 条断言**锁死：日志必须含 op / exit / 分类 / hint / param / schema / app_id / dev_id / --yes 状态；`unwrap` 必须保留 6 个诊断字段 |

#### 通道优先级维持现状（大哥 2026-12-03 重申）

**CLI → 接口 → 浏览器** 不变。CLI 写失败照常降级，不因「预期失败」就跳过尝试 ——
但现在失败原因在日志里说清楚了。

#### 新增文件

`scripts/lib/cli-entry.mjs`（无 shell 定位 entry js，`install.mjs`/`replier.mjs`/`taptap-cli.mjs` 共用）

#### 测试修复中暴露的一个好问题

`test-taptap-cli` 一开始挂了 —— 因为测试靠 `args[1]` 猜 op 位置，
而 entry js 分支会多一个前置参数。**这说明测试与内部实现耦合过紧**。
已改为：① 注入 `resolveEntry` 让测试**不依赖机器上装没装 taptap-cli**（否则「本机绿、别人红」）；
② op 按内容查找而非位置；③ 两个分支各有用例覆盖。

---

## v2.9.3 — 答疑库双源收敛（治理/体检作用于真源）＋ 计划任务真正注册（2026-12-01 傍晚）

### ① U1 双源收敛：治理与体检终于作用到 bot 实际使用的库

**背景**：2026-11-26 起真源是 `qa/entries/`（一条一文件），单文件 `qa/答疑库.md` 变成废弃回退。
但 `governQa` / `purgeTagged` 的 `qaFile` 仍指单文件 —— **治理扫的不是同一份库**，结果再对也没用。

**改动**：
- `purgeTagged({ entriesDir })` —— 新增 entries 模式：逐文件检查正文，命中**移动文件**归档
- **新增 `governEntries({ entriesDir })`** —— 直接对 entries 治理（junk 剔除 / 近重复合并）
- `scanJunkOfEntries()` —— 对条目数组做分层扫描，不再依赖单文件原文
- `collect.mjs` 每日体检 + 治理、`qa-admin purge-tag` 全部改指真源

### ② 顺带修掉一个「会让条目彻底消失」的 bug

同 id 双文件（拆分迁移遗留的 `q-xxx.md` / `q-xxx-2.md`）交给 `findNearDuplicates` 时，
keep 与 drop 的 **id 和 question 完全相同** → 用 question 作 key 过滤时**两条一起被过滤掉**
→ 该条目从库里消失（dry-run 实测复现）。

修法：**读取阶段按 id 去重**（保留 claims 更多/有来源/已拆分的那条），后续全程用 key 而非 question。

验证：`before 193 → after 192`（去重 1 个重复文件），保留条目数 = **1（不是 0）**，
`test-qa-govern-entries` **18 断言**锁死（含幂等与「归档可恢复」）。

### ③ `mergeInto` 不再丢要点

原来只并 keywords、把同义问法拼到 `answer` —— 但 entries 形态渲染用的是 `claims` / `body`，
`answer` 根本不参与渲染：
- drop 若带独有 claims → **静默丢失**
- 同义问法写进 answer → **不落盘**

现在：**不同 id** 的 drop 合并 claims（去重）；**同 id**（同一来源的重复文件）不重复并；
body 同步追加同义问法。

### ④ 计划任务真正注册成功（此前从未装过）

`schtasks` 全表搜 0 条 → 确认「脚本就绪但从未注册」。安装时暴露 `schedule.ps1` 两个真 bug：

| # | bug | 后果 |
|---|---|---|
| 1 | **`$at` 从未定义**，XML 里直接 `$at.ToString('yyyy-MM-ddTHH:mm:ss')` | `You cannot call a method on a null-valued expression` → **任务根本装不上** |
| 2 | XML 文件按 **UTF-16** 写，却用 `-Encoding UTF8` 读回 | 读到乱码/空串 → 注册失败 |

修完注册成功，`schtasks` 独立核实：
`Next Run 2026-12-02 02:00` · `Ready` · `<Interval>PT30M</Interval>` · `<Duration>PT3H</Duration>` ·
`IgnoreNew` · 命令带 `--schedule --apply`。

顺带修 `schedule.ps1` 的进程误报：`watch\.mjs$` 会把 `mod-watch.mjs` / `review-watch.mjs`
也当成守护进程 → 假报「多个 watch 同时在跑」。改为 `(?<!-)watch\.mjs$`。

### 验证

`npm test` **98 / 98**（exit 0）· `audit-real` **54 / 54** · `test-qa-govern-entries` 18 断言 ·
**live 就地复跑同样全绿**（18/18）。

---

## v2.9.2 — 签名识别口径 / 撮合上限 / 只拉有新增（2026-12-01 下午·大哥当天追加）

> 这三条都是大哥当天追加的**口径**要求，不是优化项。

### ① N14/N15 签名识别：严格 / 宽松彻底分离（口径变更）

大哥原话：

> 「签名识别必须识别，配置中，脚本添加的签名（如「版主助手-小鲸鱼」）。**其他的均视为玩家**。
>  若有队友，我会在配置中添加队友的配置。bot 的回复必须过加签名的脚本。
>  若有已知队友使用了不同签名，我会告诉你，并让加到"队友列表"。**这个不能写死**。
>  宽松集合里不该含「版主助手-小鲸鱼」；严格判断可以补充作者 id（配置）。」

**事故**：`isOurReplyText('好活跃的大肥鱼') = true` ——
`summon.aliases`（大肥鱼/肥鱼/吃白米饭的）被混进了签名集合，而 `isOurReplyText` 用同一集合判归属。
→ `pickInteractions` 直接 continue → **那条玩家永远接不到回复**；整帖静默。
实机铁证：`[互动] 跳过：最新回复是我们/队友（奖学金大家：好活跃的大肥鱼）→ 等人接话`，
而「奖学金大家」是真实玩家（不在 teamUserIds）。

**改法**：

| 集合 | 内容 | 用途 |
|---|---|---|
| 严格 `signatureTagsFromConfig` | `reply.signature` + **`reply.teamSignatures[]`**（可多个） | 这条**是不是我们方发的** |
| 宽松 `tagsFromConfig` | 称呼兜底（版主助手/小鲸鱼）+ `summon.aliases`；**排除完整签名** | 玩家**是不是在喊我们** |

- 新增 `reply.teamSignatures: []`（config + schema）
- `isOurComment` 补**作者 id**：`teamIds` ∪ 配置的 `myUserId + teamUserIds`（最可靠判据）
- **没配签名 → 严格集合为空 → 认不出 → 按「其他均视为玩家」**（靠作者 id 兜底，不会自反馈）

### ② 清除 4 处写死的签名

| 文件 | 写死会导致 |
|---|---|
| `lib/compose-reply.mjs` | 模型带了签名却剥不掉 → `clampReply` 再追加一次 → **双签名** |
| `lib/notify.mjs` | 「被回复的是不是我们」判不出 → 漏接 |
| `lib/summarize.mjs` | 把玩家说「小鲸鱼」的评论当成"我发的"排除 → **好答案进不了答疑库** |
| `lib/cold-store.mjs` | 喊话别名写死，签名改了就不认 |

同时：**答疑库体检/治理改用严格集合**（`qa-health` / `qa-admin purge-tag` / collect 每日体检）——
用宽松集会认不出完整签名 → 自己的夸奖楼又沉淀进库（这正是那个"反复发作"的老问题）。

### ③ N16 撮合发言每帖最多 2 条

大哥原话：「这个帖子，**撮合的发言**（非其他功能回复），**每个帖子回复的撮合的发言最多 2 条**。」
点名帖 `876841389034311545`，实收 **4 条**。

**成因**：`isDone` 只防「同一对（求码帖×发码帖）」，这 4 条来自 **4 个不同发码帖**；
而 `maxSharesPerAsker` 只在**单轮内**的 Map 里计数，跨轮归零。

**改法**：
- 新增 `countDoneEvents(db, postId, kind)` —— 按 `post_event` 持久化计数
- `pickCodeMatches({ usedOf })`：`used = max(本轮 Map, 历史累计)`
- `codeMatch.maxSharesPerAsker` **1 → 2**

### ④ T1 只拉有新增（大哥定「坚持做完再谈 D3」）

实测 CLI：一级回复字段**没有** per-reply 子回复计数 → 「按子回复数判断」走不通。
改走轻量判据：`moment.stat.comments` **含楼中楼**（事故帖 53 = 3 一级 + 50 子），
且它和 `commented_time` **都在 feed 列表里返回** → **零额外调用**。

`collect.mjs` 加 `staleSkip`：`stat.comments` 没变、且不是「通知驱动 / 有互动待处理 / 首次见」
→ **整帖跳过拉评论**。开关 `watch.delta.onlyFetchOnNew`（默认开）。

### ⑤ N13 治理丢条目

`governQa` 的 `finalList` 原来基于 `survivors`（= entries 与单文件**对得上**的子集），
entries 里对不上的条目会从 `g.keep` 里**静默消失**（collect 用它做后续归档）。
→ 改为基于 `list`（全部 entries）。

### 验证

`npm test` **97 / 97**（exit 0）· `audit-real` **54 / 54** · `test-watch-queue` 83 断言 ·
`test-signature-split` 26 断言 · **live 就地复跑同样全绿**。

> ⚠️ 本轮踩到一次交付事故：**改完 10 个文件却没同步 live，也没重启** ——
> Node ESM 不热重载，live 是另一份副本 → **等于没改**。大哥因此两次反馈「仍然不对」。
> 已写进准绳 §十七 交付纪律 D1。

---

## v2.9.1 — 三处真 bug：stuck 顺序 / gh api 参数 / 远端不可比 ＋ 准绳 v7 校订（2026-12-01 下午）

> 起点是大哥那句「**你只是汇报了问题，没有待定项**」。
> 所以这轮不做「再确认一遍接线」，而是**逐条读准绳、把每条可判定要求拿去和代码/实机对照**。

### ① N10 — `stuck` 判定被放在 `observe_only` 之后 → 一次都没执行过

准绳 §四 两条处置**不同**：

```
收到过 → 不是漏接，是处理卡住   → 重新入队 + 告警
没收到 → 通知漏报               → 按类型决定补不补
```

`stuck` 的动作是「交回正常通道重新处理」——**既不是补发、也不是自愈动作**，
所以它跟 `inspectReplyKinds`（补发白名单）和 `selfHealEnabled`（自愈总闸）**都无关**。

但我把它判在了 `kind_skipped` / `gated` / `observe_only` **之后**。而当前正是 **D2 档**
（`selfHealEnabled=false`）→ `!autoReplyOn` 先命中 → **一律判 `observe_only`**。
⇒ **这个分支写完之后一次都没真正执行过**，准绳 §四 的「重新入队+告警」形同不存在。

→ 修：`stuck` 判定**前置**到 kind/gate/开关之前。
→ 「重新入队」本来就是隐式成立的：collect 的 settled 名单只标 `too_old` / 已纠正，
   `stuck` 的评论保持 `post_delta.handled=0` → 下一轮 `findMissedReplies` 的
   `pendingComments()` 仍会捞到它。唯一缺的是**告警** —— 现在 collect 里打 `[巡检·告警]`
   并列出前 5 条 commentId。

### ② N11 — `gh api` 参数拼接错 → **跨设备协作线从未真正通过**

```js
// 改前：整体当成**一个 argv 元素**
const args = [method === 'GET' ? `GET ${path}` : `--method ${method} ${path}`];
//       ↓ execFileSync('gh', ['api', ...args])
//  读 → gh api "GET repos/..."     → **404 Not Found**
//  写 → gh api "--method PUT ..."  → **unknown flag**
```

表现是「写回 github-main：新增 0，跳过 191」—— **看着像「没变化」，实际是远端一条没比上。**
实机对照：

```
❌ gh api "GET repos/WangXZo/taptap-pvz2-forum-moderator/git/ref/heads/main" → 404
✅ gh api      repos/WangXZo/taptap-pvz2-forum-moderator/git/ref/heads/main  → sha 86da2b9…
```

→ 修：`gh api <endpoint> [--method M] [--input -]`（GET 是默认，不写前缀）。
→ **补了 `test-qa-github.mjs`（21 断言）** —— 这条线此前**一个测试都没有**
   （`test-qa-collab.mjs` 里 `runner` 零出现）。没测过的代码，绿不绿都不说明问题。
→ 修复后实测：远端 `qa/entries/*.md` = **189 条**，本地也 189 条 —— **两边本来就一致**。

### ③ N12 — 远端不可比时统计失真（静默降级）

`listEntries` / `getRefSha` 把错误**吞成 `[]` / `null`**，与「远端真的空」**完全同形**。
→ 远端读空时，合并把**全部本地条目**算成「新增」（实测「新增 189」）。

→ 修：`loadRemoteEntries` 带出 `listed / readFailed / parseFailed` 统计；
   新增 **`remote.probe()` 连通性探针**，探不通就明确说「远端不可比」并**跳过写回**，
   不再把「通道坏了」和「远端没数据」混为一谈。

修复后的输出：

```
⚠️ 远端连通性探测失败：spawnSync gh EPERM
   → 本轮按「远端不可比」处理：不读远端，也不会把本地条目误算成新增
合并结果  新增：189 …
⚠️ 远端本轮不可比 → 上面「新增 189」不代表真新增，实质是「全部本地条目都没得比」
```

### ④ 审计器新增 `order` 模式（N10 这类 bug 的唯一防线）

前面三次自我纠错是「找错了符号形态」，这次是**根本维度不够**：
`ident` / `call` 只能查「有没有」，**查不出「先后」**。
N10 的两个分支都写了、都正确，只是顺序错 → 存在性审计永远绿。

→ `audit-real.mjs` 加 `kind:'order'`（比较两个 token 的行号先后），
   并补 5 条防线：`stuck` 顺序 / `ghCall` / `probe` / `remoteOk` / `readFailed`。
   审计 49 → **54**。

### ⑤ 准绳升 v7：修正 v6 自己三处错误

| # | 位置 | 错在哪 |
|---|---|---|
| **E1** | §十四 指标 4 | 「该帖 interact_reply **停在 32 条**」—— 32 是**事故现场数字**，不是目标值 → 改为「不再无限增长」 |
| **E2** | §十五 改动清单 | 「**21 个文件**」vs 实际 **75 个**（自 11-26 起） |
| **E3** | §十五 路径 | `scripts/schema.json` **不存在**，实际是 `scripts/config/schema.json` |

> 教训：准绳是评审基准，**它自己错了比代码错更贵** —— 代码错测试能抓，准绳错会把评审带偏。

### 验证

`npm test` **96 套全绿（exit 0，10.9s）** · `audit-real` **54/54** ·
`test-self-heal` 73/0（+⑦b/⑪b 共 7 断言）· `test-qa-github` 21/0 · `test-publish-deps` 19/0 ·
**live 就地复跑同样全绿**。

---

## v2.9.0 — 语义层复核（不只查接线）＋ 指标 8/9 落地成可核对样本（2026-12-01）

### 为什么这轮换个方法
v2.8.1 的审计是 **49/49 全绿**，当天实跑就发了一条不该发的道歉。
→ **「有没有接线」≠「判得对」**。这轮改成**逐条读准绳、把每条可判定要求拿去和代码对照**。

### 一、两个真 bug（接线全绿也照样错）

**① 巡检补发把回复发到了错误的位置**
`replyToComment({commentId})` 的 `commentId` 语义 = **「楼中楼挂在谁下面」（父 id）**，
不是「要回哪条评论」。互动续聊走 `replyTargetFor()` 算父 id：
`level 1 → 挂那条回复下面` / `level 2 → 挂同层（用 parentId）`。
巡检补发原来**直接传 `m.commentId`** → **level 2 时挂错位置**（挂到玩家那条楼中楼下面，
而不是它的父级一级回复下）。而「回复了我们」的主力恰恰是 level 2。
→ 修：两条路径都按 `level` 算父 id；算不出（level 2 无 parentId）→ **跳过不发**，不瞎发。
→ `out.wrong` 补上 `parentId` / `level` 字段（之前根本没有，发送层无从判断）。

**② `stuck` 被当成漏报来补发（准绳语义走偏）**
准绳 §四 原文：
> 收到过 → 不是漏接，是**处理卡住** → **重新入队**+告警
> 没收到 → **通知漏报** → 按类型决定补不补

两者处置**完全不同**。原来代码把两者都判成 `verdict:'reply'` → 都走补发。三个后果：
- **抢答**：`stuck` 的那条评论正常通道**同一轮就会处理**（通知驱动的帖 `forceComments=true`
  → 互动插件会算候选并接话）。巡检在 2b 先跑、插件在后面 → 巡检用**答疑文案**抢先回了
  一条本该**接话**的评论 → 文案不搭。
- **重复风险**：靠幂等门（`interact_reply` + `commentId`）挡住互动那条 ——
  幂等门有效，但挡不住「用错通道」。
- **统计失真**：准绳明确「stuck 不算漏报」。

→ 修：`stuck` 独立成 `verdict:'stuck'`，**巡检只记录、不补发**，交回正常通道。
（不会漏掉它：通知驱动那一轮 `forceComments=true` → 一定会读评论、一定会算候选。）

### 二、指标 8/9 从「没工具」变成「有样本可核对」

准绳 §十三 给 D2 档的通过标准是「漏接判定 ≥ 90%；说错误判 ≤ 10%」。
这两个数必须有**真值**才能算 —— 真值只有人有（人看一眼那条评论到底是不是在纠正我们）。

新增：
- `scripts/lib/inspect-samples.mjs` —— 每轮巡检把判定落成**可核对的样本**
  （`reports\巡检判定样本-YYYY-MM-DD.jsonl`）：
  漏回判定 / 说错判定 / **「疑似纠正但不成立」的**（漏判就藏在这批里）三档都记，
  带玩家原话、通知验证结论、分支、库内事实。
- `scripts/inspect-accuracy.mjs` —— 人填完 `humanLabel`（`ok`/`false_positive`/`false_negative`）
  后跑它出两个准确率，并直接判定**过没过 D2 标准**。
- `collect.mjs` 接线：巡检后自动采样（同一条不重复写）。

> **这是 11-30 事故的直接产物**：接线全绿不等于判得对，
> **判定本身必须落成可核对的样本**，攒够一批才能算准确率。

### 三、顺带修的
- `inspect-report.mjs` 的 `VERDICT_LABEL` 补 `kind_skipped` / `observe_only`
  （之前没有标签 → 报告直接显示英文 verdict，读不懂）
- `人工命令说明.md` 补「§一之二 计划任务」一节（`TapTap-PVZ2-答疑库合并` 已注册，
  含注册/查状态/卸载命令、怎么确认在跑、为什么只注册合并不注册守护）
- `schedule.ps1` 加 `-MergeOnly`（只装/卸合并任务，不动守护任务）

### 四、准绳自己的两处问题（**未擅自改准绳正文**，只记录）
1. **§十四 指标 4「该帖 interact_reply 停在 32 条」** —— 「32」是**事故现场的数字**
   （bot 自己接自己回了 32 条），不是「应该停在 32」的目标值。写成指标是笔误。
   真实通过标准应是「**不再无限增长**」。实现侧靠 `maxPerPost=1` + `samePlayerLimit=1`
   + `stopMaxPerPost=3` 三道闸，无「32」这个硬阈值。
2. **§十五 改动清单「21 个文件」** vs 实际 **90 个文件**（上轮已报，待大哥决策）。

### 五、验证
- `test-self-heal.mjs`：**66 断言**（stuck 语义改判 + 事故回归组）
- `test-inspect-send.mjs`：**57 断言**（挂载位置：level 1 / level 2 / 无 parentId 跳过；说错同样）
- `test-inspect-samples.mjs`：**21 断言**（样本落盘/幂等/隐私/准确率算分）
- `npm test`：**95 套全绿** · `audit-real.mjs`：**49/49** · `test-publish-deps.mjs`：**19/19**
- live 就地验证同结果；watch 已带修复重启（PID 48692）

---

## v2.8.1 — 「说错」误道歉事故：四个根因（2026-11-30 15:06）

### 事故
帖子 `874782910052305151`《你们都更新了吗，为什么我还没有双人对决》，
2026-11-30 15:06:44 bot 发了一条**道歉**：
> 抱歉，上面那条我说错了。应用商店更新了最新版才能进——以你说的为准。谢谢纠正，我记下了。

**这不该发。** 玩家 423728594 那条评论是**信息补充**，不是纠正。

### 真相（live 库倒推）
| 时间 | 事件 |
|---|---|
| 11-26 02:15 | 玩家发**顶层**评论 `406330806`「应用商店更新了最新版才能进」 |
| 11-26 09:13 | **我们**回了一条 praise_reply「对，应用商店更新到最新版才进，这个提醒太顶了」 |
| 11-27 17:55 | 巡检**已经**把它判成「玩家纠正」→ 当时只写报告、没动作 |
| **11-30 15:06:44** | **我今天新接的线** → 真发了道歉 |

玩家在我们开口**之前**就说了，我们不但没说错话、还夸了他。

### 四个根因

**① 纠正词正则过宽** —— `CORRECTION_RE` 里混着 `更新了|已经改|改成|新版本` 这类**时效词**。
时效词只说明「东西变了」，不等于「我们说错了」。
实测误判：
```
extractCorrection("应用商店更新了最新版才能进") → true   ← 误判
extractCorrection("这游戏更新了啊")             → true   ← 误判
extractCorrection("已经改成30秒冷却了")         → true   ← 误判
```
→ 修：拆**强/弱两档**。强档=明确否定（不对/错了/你说错了/官方改了…）；
弱档=只说明东西变了，必须另有「对象」证据才成立。

**② 丢了 `parentId`** —— `inspectPost` 里写的是 `for (const { c } of flattenPairs(comments))`，
**把 parentId 解构丢了**。`flattenPairs` 明明算好了 parentId。
判不出「这条是不是在回我们」→ 玩家那条是顶层评论、压根不是在纠正我们。

**③ 没有「对象 + 时序」前提** —— 光凭「库内与玩家一致」就道歉。
库内一致只说明**玩家说的对**，不说明**我们说的错**。
→ 修：新增 `lib/self-correct.mjs` 的 `targetsUs()`：
- **对象**：回我们的评论（父 id ∈ 我们发过的 id）**或**正文明确提到我们（`MENTIONS_US_RE`）
- **时序**：必须**晚于**我们在这帖的发言（早于我们开口的话不可能是纠正我们）

**④ 我今天接的线漏了 `selfHealEnabled` 总闸**（自承）
D2 档 `selfHealEnabled=false`。漏回那条被门挡住了（`observe_only`），
**说错这条没有门** → 我接的线在 D2 档直接对外发了道歉，违反准绳 §十三「D2 = 只巡检不自愈」。
→ 修：`collect.mjs` 加总闸，`selfHealEnabled=false` → 一律 observe_only。

### 连带修的
- **重复处理**：同一条纠正在 15:06 / 15:37 / 16:09 被处理 3 次。
  → 说错段加幂等门（`hasDoneEvent wrong_reply`）；`recordPlayerCorrection` 也改成「已存在就跳过」。
- **库污染**：误判的 `corr_406330806` 已写进 live 的 `facts` 表 → **已删除**（含 7 行 fact_sources）。

### 验证
- `test-self-heal.mjs`：**64 断言**（新增 ⑦b 事故回归组，用事故帖真实数据：
  顶层评论 → 判不出说错 / 回我们说「不对」→ 判出 / 提到我们但早于我们发言 → 不算 / 幂等门生效）
- `test-d2-readiness.mjs`：26 断言（3 个用「顶层评论」当样例的用例改成「回我们的评论」结构）
- `npm test`：**94 套全绿**
- **实机验证**：拿 live 答疑库 202 条 + 事故帖真实评论跑新判据 →
  `wrong=0`、`wrongIgnored=1（时效词+不是回我们的 → 只是陈述事实）`；
  反例（玩家回我们说「不对」）仍判出 branch=D。

---

## v2.8.0 — 补上「自愈」的最后一步 + 两个只在 live 日志里看得见的 bug（2026-11-30）

### 背景
大哥要求「检查实施准绳、修正错误、后继续」。上一轮审计是 39✅ / 1⚠️ / 4❌，这次清零（45/45）。
但更值得注意的是：**审计方法本身又错了一次**（见第四节）。

### 一、四个 ❌ 的真相：判定都写了，动作一个都没有
准绳 §四 要的闭环是「发现 → 核实 → **自动走对应流程闭环**」。实测：
`inspectPost()` 把漏回判成 `verdict:'reply'`、把说错判成 `branch:'C'`，
而 `collect.mjs` **只拿它们打日志 + 写报告** → 一条都没真发出去。「自愈」停在纸面上。

| # | 缺的那一跳 | 后果 |
|---|---|---|
| 1 | `verdict:'reply'` 无人消费 | 漏回永远补不出来，只能靠报告给人工看 |
| 2 | `action.apologize/discuss` 无人消费 | 说错了不道歉、不降调 |
| 3 | `correctedClaim` 生成了没人写 | 库侧自愈为空，玩家纠正白白丢掉 |

**修法**：新增 `scripts/lib/inspect-send.mjs` —— 判定与动作分离
（`inspectPost` 只读可单测；发帖有副作用，观察期能整块不调）。

- `dispatchMissed()`：只处理 `verdict:'reply'`；**每帖每轮上限**（默认 2，`inspectMaxPerRound`）；
  发前二次去重（`hasDoneEvent interact_reply`）；通道 CLI → 接口 → 浏览器
- `dispatchWrong()`：道歉 / 降调讨论 + 补库。**先补库后发** —— 发送失败也要留下玩家纠正
- `composeWrongReply()`：模板而不是 LLM。**道歉不能由模型自由发挥**；
  C 案**不许道歉**（准绳 §五 细则 1：道歉只认事实错 A/B/D）
- `recordPlayerCorrection()`：写 `facts`，`confidence` **钳死 ≤50**、`status='unverified'`
  （准绳 §五 细则 3：玩家单方说 = 单一来源，不许因为「是自己纠正的」就抬高）

### 二、顺手抓到一个「配置项从来没生效」
`self-heal.mjs` 里 `const kind = 'interact'` 是**硬编码** → 准绳 §六 的
「答疑类必回 / 凑热闹类可不回」分流形同虚设，`inspectReplyKinds:['answer']`
这个配置**从没被读过**（所有补发都按 interact 放行）。

修法：按内容判 kind，且只补白名单里的类型。
⚠️ **不能用 `qa.mjs` 的 `looksLikeQuestion`** —— 那是**帖级**判据，末尾兜底 `return true`
（原则：尽量回答）。拿来给单条评论分流，会把「哈哈哈说得对」也判成答疑类。
新增 `looksExplicitQuestion()`：只认问号或实义疑问词。

### 三、两个只在 live 日志里才看得见的真 bug

**① 评价守护的方向反了**（比 400 死循环更隐蔽）
```
page = st.cursor.page + i     // 游标到 172 时 → 每轮只看第 1720 条**以前**的旧评价
```
而接口是 `sort:'new'` → **第 0 页才是最新评价**。
⇒ 新评价要等游标绕一整圈（≈500 页 ≈ 8 小时）才可能被扫到。
实测 live 日志连续 8 轮：`from=1580 页 158` → `page 171`，**第 0 页从没出现在本轮计划里**。
修：抽出 `lib/review-cursor.mjs` 的 `planScanPages()` —— 每轮**必扫第 0 页**，
游标只负责补历史覆盖（历史覆盖速度减半是可接受的代价：不漏当下优先）。

**② `markHandled` 会把「没处理」的也标成已处理**
原来把全部 `insp.wrong` 都标 `handled=1`。被每轮上限截掉的那些、
发送失败的那些 → **永久从待处理里消失**（下轮再也发现不到）。修：只认 `dispatchWrong` 回报的 `handled` 名单。

### 四、审计器自身的两个假阴性（同一个坑踩了第二次）
1. `callHit()` 对 `a|b` 这种**正则选择**做了 `esc()` → `|` 变字面量 → **永不命中**。
   （这条 11-27 在 `ident` 分支修过一次，`call` 分支原样复现。）
2. 两个检测项按「函数名」找，但真实形态是**属性**（`w.correctedClaim`）和
   **文案函数**（`WRONG_TEXTS.apologize(...)`）→ 明明做了也报 ❌。
   改：检测项按真实形态重写（`ident` / `call` 分开，`in` 指到真实消费点）。

### 五、验证
- `scripts/audit-real.mjs`：**45 / 45 ✅**（上轮 39✅ / 1⚠️ / 4❌）
- `npm test`：**94 套全绿**
  - 新增 `test-inspect-send.mjs`（50 断言：四分支文案 / 补库置信度 / 上限 / dry-run / 发送失败仍补库）
  - `test-review-watch.mjs` +11 条（采集页规划：游标 172 时仍从第 0 页开始）
  - `test-self-heal.mjs` +2 条（非提问的漏回 → `kind_skipped`）
- `test-publish-deps.mjs` 强制 3 个新文件进发布清单（不登记 = clone 后 CI 跑不到）

### 六、仍然没做的（别当成已做）
- 准绳 §九「评论拉取只拉有新增」的**性能**优化没做：现在接的是**判据**
  （能区分「老评论一直没回」vs「本轮新评论」），**拉取请求数没减少**。
- 指标 8/9（漏接判定 ≥90% / 说错误判 ≤10%）仍无标注集，验不了准确率。
- 计划任务（答疑守护 / 答疑库合并）**仍未注册** → 重启机器后不会自动拉起。

---

## v2.7.0 — 切 D2 前的 4 个前置 + 审计方法纠偏（2026-11-27）

### 背景
大哥先要求「检查实际实现情况，实施准绳-v6」，随后指示「**直接切 D2**（有人工版主处理后事）」。

检查过程中发现：**上一轮自称「高危 5 项已修」里有假修复**。根因是审计方法错了——审计脚本用正则匹配整个文件（含注释、含函数定义本身），只要代码里出现某个字样就算「已完成」，
于是 4 个「有定义、生产零调用」的死函数全被判成通过。

本版两件事：**① 把审计方法改对 ② 补齐真正缺的，然后才切 D2**。

### 一、审计方法纠偏（这次的真正教训）
旧审计：`/函数名/` 命中文件即通过 → 假通过。
新审计 `scripts/audit-real.mjs`：按「**定义存在 + 生产代码真调用**」双判定，且
- 排除注释行 / 块注释（注释里写「已实现」不算）
- 排除定义行本身（`export function foo(` 不算调用）
- 排除 `test-*.mjs`（测试里调了 ≠ 生产调了）
- Windows 路径先统一成 `/` 再匹配（否则 `in: /plugins\/x\.mjs$/` 全部落空，满屏假「没接」）

**抓出的 4 个死函数**（有定义、生产零调用）：

| 函数 | 本该干什么 | 后果 |
|---|---|---|
| `markHandled` | 清理增量表 pending | pending **永久累积**，每条漏回被无限重复判定 |
| `classifyWrong` | 说错四分支 A/B/C/D/E | 分支**恒退化成 D**（无条件道歉+补库），"不能盲从玩家"的 C 案护栏等于没有 |
| `withTierFallback` | 统一三级降级层 | 通道优先级没落地，降级率也进不了 doctor |
| `newPlayerComments` | 只拉有新增 | 评论仍是全量拉 |

### 二、写通道「CLI 优先」原来是假的
三处叠加导致 CLI 写路径 **100% 死代码**：
1. `config.json` 里 `reply.nestedVia="api"` → `wantAuto=false` → CLI 分支被跳过
2. 三个发送器（interact-send / praise-send / summon-send）**全部显式传 `via:'ui'`** → 连函数默认值都覆盖了
3. `opencli_missing` 的早退写在 CLI 分支**之前** → 只要 opencli 不可用，即使 CLI 能用也直接失败

**修法**：
- `via`/`nestedVia` 改 `auto`，三个发送器默认值与调用点全部对齐
- CLI 和接口两级收拢进 `lib/channel.mjs` 的 `withTierFallback`（降级率可统计、顺序只有一处可改）
- **`opencli_missing` 判定后移到浏览器层**——CLI 通道不依赖 opencli，不该被它拖死
- `collect.mjs` 建**共享 CLI 实例** `tapCli`，读写两条路共用（之前只在拉讨论时临时建一个，发送路径拿不到）

### 三、新增「首见即基线」（切 D2 的安全前提）
实测发现 live 的 `post-records.sqlite` 里**根本没有 `post_delta` 表**——D1 基线从未建立过。
若直接切 D2，第一轮会把**所有存量帖的全部历史评论**当成「新增」→ 全进 pending → 巡检全判「漏接」→ 观测指标失真；
一旦 `selfHealEnabled` 打开就会一次性回一堆，**正是 874370548564495081 事故形态**。

**修法**（`isFirstSight` + `hasAnyEvent`）：某个帖第一次进增量表时，若 `post_event` 里已有该帖记录（= bot 之前处理过），
则这次拉到的评论全是**存量** → 一律 `handled=1`（建基线、不回）。
反向兜住：bot **从没处理过的新帖**保持 `handled=0`，否则玩家回话永远接不到。

### 四、`classifyWrong` 真接线 + 库内核实器
- `self-heal.mjs` 新增 `lookupLib` 回调参数，把「库内有没有 / 冲不冲突」交给调用方
- 新增 `lib/lib-lookup.mjs`：`makeLibLookup(qa)` 用 2~3 字滑窗抽词、命中门槛（≥2 词且覆盖率 ≥30%）避免碰巧撞词
- **判定故意保守**：拿不准一律落 **C（不道歉 + 降调讨论）**，而不是 B（道歉+补库）。
  因为「判成 B 而其实没错」= 乱道歉，比漏回更伤玩家体验。
- 置信度仍固定 **50**（准绳 §五 细则 3：玩家单方说 = 单一来源，不许因为「是自己纠正的」就抬高）

### 五、顺手做掉的：答疑库进程级缓存
`collect` 一轮里 `loadQaLibrary` 被调 4+ 次，每次全量重载（条目目录一条一文件 → 几百次 readFile）。
新增 `loadQaLibraryCached`：按 **mtime + 条数**做失效判据，且**返回副本**——
（⚠️ 返回原数组会被调用方的 `qa.length = 0` 清空缓存，这个坑已在测试里锁死）

### 六、切到 D2
`watch.delta.baselineOnly: true → false`，`watch.interact.selfHealEnabled` 保持 `false`。

**D2 语义 = 只判定不执行**：漏回/说错都只写报告，不补发、不改库。通过标准：
漏接判定 ≥ 90%；「说错」误判 ≤ 10%；且「玩家无新发言时 bot 新回复数 = 0」。

### 七、准绳剩余 6 项（协作线 + 阶段 3 收尾）
| 项 | 做法 |
|---|---|
| **feed / 详情走 CLI 优先** | `lib/feed-cli.mjs` 接 `listMoments`/`getMoment`；补 `moment_intent` 意图过滤。修了一个静默失效坑：开启意图过滤后 CLI 返 0 条是**合法结果**，原来会被判成 `no_moment_id` → 降级到接口拿回整页未过滤帖 → 过滤等于没开。现在返 `emptyByIntent:true` 不降级，真降级时标 `intentDropped:true` |
| **沉淀拆要点** | `appendQaEntry` 走 `splitClaims`，成功标 `split:true`、失败或开关关闭标 `split:false`（原来**一处标记都没有**） |
| **superseded** | 写入（要点级 `- 标记: superseded` / 条目级 `superseded: true`）+ 读取（`validClaimsOf` 过滤，不参与正文与置信度）+ 合并（旧说法不进同义匹配池）+ 配置（`qa.supersededEntries` 真生效） |
| **qa-merge 计划任务** | `schedule.ps1` 注册 `TapTap-PVZ2-答疑库合并`，02:00~05:00 每 30 分钟；注册前先 Unregister 同名任务（幂等）+ `IgnoreNew` 防并行；`--schedule` 用**日期做种子**算窗口内随机时刻（不用 `Math.random`），结果写锁文件，当天跑过就跳过 |
| **完整性标记** | 统一成字面 `complete:true/false` 硬信号 |
| **指标 3 端到端验收** | 重建 `test-no-spontaneous-reply.mjs`：7 场景 / 36 断言，连跑 10 次全绿 |

### 八、指标 3「偶发红」的根因（值得单独记一笔）
一条测试**单独跑绿、全量连跑偶发红**，看起来像环境抖动，实际是三个问题叠加：

1. **真因：`latestReplyState` 在时间戳并列时「谁先被遍历谁赢」**
   旧实现 `if (!latest || t > latest.t)` —— 并列时保留先遍历到的那条，而遍历顺序 = 评论列表顺序（线上是接口返回顺序，测试是 push 顺序）。
   同一份数据换个顺序，结论就翻转：判「玩家刚说话」→ 放行一条；判「我们在最后」→ 沉默。
   **修法**：并列时只要有一条是我们的，就按「我们」算（保守 = 不说话），结果与顺序无关。
2. **潜在随机源：概率闸 `Math.random` 没有注入点**
   `decideInteraction` 在「同帖同玩家已回过 1 次且非强信号」时按 50% 随机，但插件不收 `rng`，测试想固定也固定不了。
   旧测试数据里 `interactCounts` 恒空所以没触发 —— 但只要有人补上计数，就开始随机红。
   **修法**：`planBatch` 收 `ctx.rng`，测试注入固定序列。
3. **放大器：改动期间别人正在写同一批文件**（这次确实是并行开发）

> 这条教训是：**「偶发红」不要先怀疑环境**。先找「有没有依赖遍历顺序 / 未注入的随机源」——测试里出现 `Math.random` 就是必红隐患，不是偶发。

### 九、一次真实的 TDZ 回归（我自己踩的）
为了让「发送路径也能拿到 CLI 实例」，我在 `collect.mjs` 里加了：
```js
const makeTapCli = () => createTapCli({ ..., log });
const tapCli = makeTapCli();          // ❌ log 在 137 行之后才定义 → TDZ
```
**症状**：daemon 能启动、端口能监听、日志正常，但每帖处理都 `Cannot access 'log' before initialization` —— 一片异常，什么都不干。
**修法**：改成惰性 `let __tapCli = null; const getTapCli = () => (__tapCli ||= makeTapCli());`，
并把「不许立即调用」写进测试断言（`test-d2-readiness.mjs`）。

> 教训：**模块顶部的立即调用最容易吃 TDZ**，尤其当被引用的是函数体里后来才 `const` 的变量。
> 92 套测试全是单测，没有一套端到端跑 `collect` 的处理循环 —— 所以**测试全绿也没抓到这个**。
> 是看真实 daemon 的 stderr 才发现的。

### 十、`--dry-run` 不再写增量表
增量表是「哪些评论还没处理」的账本，写进去就是状态变更。
D2 下新评论会记成 `handled=0`（漏接候选）→ **dry-run 一次就污染一批候选** → 巡检把它们当「漏回」判。
已加 `&& !dryRun`。

### 测试
**91 套全绿**。本版新增/重写：
- `test-d2-readiness.mjs`（25 条）：首见即基线 / markHandled 生产接线 / classifyWrong 可达 / CLI 优先真生效 / **cli 必须惰性创建（防 TDZ）** / 缓存返回副本 / 当前档位=D2
- `test-no-spontaneous-reply.mjs`（36 条，7 场景）：指标 3 端到端，含「并列时间戳两种顺序都必须 0 条」「rng 固定序列」
- `test-qa-superseded.mjs`（44 条）、`test-qa-merge-schedule.mjs`（18 条）、`test-feed-cli-priority.mjs`（30 条）
- 审计脚本 `scripts/audit-real.mjs` 本身也修了 3 个 bug（Windows 反斜杠、`ident` 类被 `esc()` 转义、定义行算命中）

### 踩坑
- **PowerShell 5.1 的 `Set-Content -Encoding UTF8` 会写 BOM** → `.mjs` 带 BOM 直接 `SyntaxError: Invalid or unexpected token`。
  已改用 `[System.IO.File]::WriteAllText($p, $t, (New-Object System.Text.UTF8Encoding($false)))`。
- **沙盒下 `os.tmpdir()` 不可写** → 37 套测试会因 `EPERM mkdtemp` / SQLite 打不开假红。
  跑测试前须把 `$env:TEMP` / `$env:TMP` 指到工作区目录。
- **`node --test` 不可用**（会 spawn 子进程 → EPERM），一律 `node scripts/test-xxx.mjs` 直接跑。

---

## v2.6.0 — 自检整改：发布补齐「删旧」能力 + 资料召回补口语 + 口径对齐（2026-11-26）

### 背景
大哥要求自行体检：① 资料引用是否真被用 ② 总结沉淀机制 ③ 是否保存同步 ④ 内容是否最新、旧内容是否剔除、文件是否规范。

审计结果：**能用，但有 4 类问题**，本版逐条修掉。

### 一、发布只写不删 → 仓库积了 12 个死文件（已修，根治）
`publish-repo.mjs` 原来只 `copyFile`，于是 live 里删掉 / 改名 / 归档的东西**永远**留在仓库里。实测积压：

| 死文件 | 来源 |
|---|---|
| `qa/entries/q-唉-挂机得了.md` 等 **10 条** | live 已移到 `qa/归档/`（归档不进库） |
| `qa/资料/doc-garden-camp.md` | 已被 `doc-garden` + `doc-summer-camp` 取代，且用的是错误叫法「令营」 |
| `skills/baidu-websearch/`（整个技能） | live 里已不存在 |

**修法**：新增 `pruneStale()`，发布时自动剔除。范围**刻意收窄**，只清三类：
① `RETIRED_FILES`（明确退役）② `MIRRORED_DIRS`（`qa/entries` `qa/资料` `qa/素材` 仓库有 live 没有的）
③ `skills/<name>/`（仓库有 live 没有的整目录）。
**白名单文件不 prune** —— 从白名单去掉一个文件不代表仓库该删它。

### 二、单文件答疑库退役（不再发布）
`qa/答疑库.md` 已落后真源：**197 条 vs `entries/` 189 条**，多出的 10 条是已归档垃圾。
继续发布 = 仓库里两份不一致的库，协作者不知道信哪个。

→ 从 `DEFAULT_FILES` 移除 + 加入 `RETIRED_FILES`；本机保留它作 `entries/` 为空时的兜底。

### 三、资料召回漏召 → 补口语关键词（14/15 → 15/15）
实测 15 条真实问法，`doc-account-recovery` 漏了 2 条：
「我**号丢了**能找回吗」「数据**被清空**了怎么办」—— 只写了书面词「号没了 / 丢失」，整词匹配一个字都不中。

→ keywords 补 `号丢了 / 数据被清空 / 存档没了 / 找不回来 / 数据丢失` 等 9 个口语变体；
→ `qa/资料/README.md` 把「keywords 必须覆盖口语变体」升为**第 4 条硬规矩**（附这次的反例）。

### 四、口径对齐（6 处文档说的还是旧形态）
| 文件 | 改了什么 |
|---|---|
| `SKILL.md` | description 里 `qa/答疑库.md` → `qa/entries/` + 补资料库；目录树补 `qa/资料` `qa/素材` `qa/归档` `docs`；`81 套`→`82 套`；铁律 2 的事实来源改成 entries + 资料；导航加资料库一行；skill-full.md 标注「归档·部分过时」 |
| `README.md` | 新增「资料库在哪」整节（四层目录分工 + 匹配门槛 + 开关配置） |
| `CONTRIBUTING.md` | 「事实来源只有 `qa/答疑库.md`」→ `qa/entries/` + `qa/资料/`；`81 套`→`82 套` |
| `playbook/答疑库治理.md` | 新增「内容该进哪一层」「术语拿不准就问大哥」「已知缺口」三节 + 2 条检查项 |
| `qa/资料/README.md` | 现有文件表 6 份 → **13 份**（原来漏了 7 份）；新增第 4 条硬规矩 |

### 五、清掉本机备份垃圾（约 557KB）
7 份 `答疑库.md.before-*` / `migrate-backup-*` → 移入 `qa/归档/旧备份/`（保留回滚点，不再堆在 `qa/` 根）；
删掉 `scripts/collect.mjs.bak-t33`（117KB 死备份）。
`scripts/node-path.txt` **保留** —— 它被 `run-watch.cmd` / `schedule.ps1` 真实引用，不是垃圾。

### 六、工作区镜像落后一天 → 用 live 覆盖刷新
`work/skill` 缺整个 `qa/资料/` `qa/素材/`，entries 停在 11-25 19:06（live 是 11-26 14:07）。已 robocopy /MIR 对齐（526 文件，零差异）。

### 验证
```
test-qa-materials 25 ✓   test-qa-collab 68 ✓   test-interact 49 ✓   test-summarize 27 ✓
资料召回 15/15 ✓        负例（今天天气怎么样）仍不命中 ✓
qa-lint 通过             隐私扫描 359 串通过
```

### 遗留（未在本版改，已写进 playbook 已知缺口）
- 自动沉淀**不拆要点**（`appendQaEntry` 整段当一个 claim）
- **每日自动合并只有本地一条源**：`collab.remote.owner/repo` 为空，`merge-lock.json` 从未生成
- 沉淀去重只看来源 URL

---

## v2.5.0 — 多人协作体系：答疑库一条一文件 + 要点级置信度 + N 路合并（2026-11-25）

### 背景
大哥要「多人提交代码、合并各自积累的答疑库、共享各自经验」，并提出关键洞察：
**外部通常判断不出任务类型/来源，需要内部判断**；进一步地 —— **同一问题可以有多个答案**，
一个回答应被拆成各个点分别评价，各带置信度，多源进来做语义合并后更新置信度。

### 一、调查先行：facts 层已有这套模型，qa 层没有

盘点后确认 **facts 层（SQLite）早已实现「多源 + 置信度聚合」**：
`calibratedConfidence`（官方95/待核实30/>3渠道且≥3玩家80/≥2渠道一致70/单一50）、
`fact_sources` 表（一事实挂多源，每源带置信度）、`cross-check` 的 `sameQuestion/sameConclusion` 语义判定、
`qa-dedup` 的数字否决闸。

→ 本次设计的本质是**把这套证据聚合模型从 facts 层下放到 qa 层**，不是从零发明。

### 二、答疑库：单文件 → 一条一文件

| 项 | 之前 | 之后 |
|---|---|---|
| 存储 | `qa/答疑库.md`（76.8KB / 192 条） | `qa/entries/<id>.md`，**一条一文件** |
| 身份 | `slug(question)`（问法变了 id 就变） | 显式 `id` 固化在 frontmatter |
| 答案 | 一整段文本 | **多个要点**，每点带置信度与多来源 |
| 置信度 | 条目级 | **要点级** |
| 并行提交 | 两人同时加条目 → git 文本冲突 | 不同条目 → **零冲突**；同条目 → 冲突范围只有一条 |

**迁移无损**：一次性脚本 `qa-split-once.mjs` 拆分 193 条，正文逐字相同、关键词/置信度零丢失（脚本自带校验）。

### 三、要点（claim）模型

```markdown
---
id: q-tahuang-wujin-dapei
question: 买了塔黄无尽用什么好
keywords: [塔黄, 保龄球, 卡波]
confidence: 70
updated: 2026-11-25
source: https://www.taptap.cn/moment/xxx
---

## 要点
- [70%] 优先买神器保龄球
  - 来源: https://www.taptap.cn/moment/xxx
  - 来源: https://www.taptap.cn/moment/yyy
- [50%] 卡波建议塔黄空吸到最高再点下一波
  - 来源: https://www.taptap.cn/moment/zzz
```

- 置信度聚合规则**直接搬 facts 层的阈值**
- **任何情况下不覆盖高置信度要点**：同义 → 并来源重算置信度；异义 → 作为**补充要点**并列；矛盾 → 标 conflict 待人复核
- 下游**零改动**：`entryToQa()` 把要点拼成 answer，既有检索/回复逻辑照旧用

### 四、N 路合并（GitHub + 本地一起）

合并输入是四路：**GitHub main + GitHub contrib/\* + 本地运行副本 + 本地真源** → 写回同样四处。

- 远端读写**走 GitHub API 而非 git**（本机 git/curl 的 TLS 被重置，`gh` 能通），访问方式可插拔：
  `gh-cli` / `api-token` / `git`，每人按自己情况配（大哥明确要求「渠道不能定死」）
- 合并器抽成 `lib/qa-merge.mjs`：N 路合并 + 要点语义合并 + 置信度聚合 + 冲突报告
- 裁决按**条目性质分流**（大哥定）：自动沉淀（有来源）→ 时间新的赢；人工条目（无来源）→ 正文取长 + 关键词并集
- **写回用 contents API 的 sha 乐观锁**：sha 不匹配 → 409 → 跳过该条目，不覆盖别人的

### 五、每日定时合并：窗口内随机时刻

- 窗口写进配置（默认 **02:00~05:00**，本地时间，**每个提交者可按自己习惯改**）
- 每天在窗口内**随机**取一个时刻执行（种子来自日期，跨进程稳定）→ 避开多人同时拉取/提交
- 幂等锁 `data/merge-lock.json`：一天只跑一次；重复执行是幂等的，不会灌重复内容

### 六、自动管道（降低门槛）

`qa-admin submit --question … --answer-file 答案.md` → 质量闸（垃圾/自签名/隐私/脱敏）
→ **自动拆要点**（LLM，1~6 条；拆不动就整段当一个要点）→ 合并入库（原子排他写）。
拿不准的进拒绝清单并说明原因。

### 七、协作规范与工具链

- `CONTRIBUTING.md` 补：分支策略（`main` 受保护，代码走 PR + CI + 1 人 approve，答疑库免 PR 直提）、条目格式、要点纪律、置信度口径
- 新增 `playbook/`（4 篇，按主题）：踩坑 / 答疑库治理 / 识图调优 / 运营SOP
- 新增 CI（`.github/workflows/ci.yml`）：回归测试 + 条目格式校验 + 隐私扫描
- 新增 `scripts/qa-lint.mjs`：条目格式校验（id 唯一且与文件名一致、关键词非空、置信度范围、隐私串；公开客服联系方式不误报）
- config 新增 `collab` 段（remotes / merge.window / lockFile / writeBack）

### 验证
- 识图 skill 209 断言 · 主 skill **991 断言 / 43 套 / 0 失败**（新增 test-qa-collab 68 断言）
- 拆分无损：193 条正文逐字相同、关键词与置信度零丢失
- 运行时切换（读条目目录）后既有行为**零回归**

---

## v2.4.0 — 识图三类任务按「用途」定规格 + 任务判定内化（2026-11-25）

### 背景
大哥给出三类任务的口径表，指出两个不合规格的点：`match` 每图不是最短、`text` 不该限制文本量。
另提出关键观察：**外部通常判断不出任务类型**（是截图还是画面），需内部判断。

### 一、三类任务规格（按用途定，不按技术定）

| 任务 | 你给什么 | 它回什么 | 目标耗时 |
|---|---|---|---|
| `match` 判断 | 意图 + 图 | 每意图置信度 + **一句话依据（≤20 字）** | 最短 ≈3s/图 |
| `text` 读字 | 图 | **全量原文**（不限字）+ 标签 + `chars` | ≈2s/图 |
| `feature` 认特征 | 图 + 说明（+ 模板） | 特征 + 描述（`maxDescChars` 默认 200，0 = 不限） | 5~8s/图 |

### 二、`match` 提速三刀（实测合计 −3~5s/图）
1. **砍掉 VLM 二分类预筛** —— 之前每图先问「图里有信息吗」再判定，等于同一张图问两遍；纯判断本身就是在判断
2. **reason 压成一句话** —— 原来让它「罗列具体可见元素」，生成几百 token 白等
3. **不注入资料/背景** —— 提示词短一截，首字更快；`maxTokens` 改为按意图数算（140 + 100×n，下限 320、上限 1200）

> 踩到的坑：第一版预算给成 204 token，3 个意图的 JSON 被从尾巴切断 → 整体解析失败 → **这张图的判定全丢**
> （实测 3 次里有 2 次空手）。修法两层：预算抬到 320 起；再加 `salvageJsonObjects()` 抢救 —— 
> 撞断时把每个**能完整闭合**的对象单独抠出来，前两个意图照样保住，只丢最后一个，并记 `degraded: match:<ref>:salvaged`。

### 三、`text` 不限文本量
- OCR 原文全量（服务端与客户端都不截断、不 trim 中间、不限行数）
- VLM 兜底预算 1500 → **4000** token，提示词由「原样读出」加一句「有多少读多少，禁止概括/省略」
- 结果行新增 `chars`（下游「关注文本量」不用自己数）

### 四、任务判定内化（auto）
`task` 变可选，**不传 = auto**：

```
质量预筛 → OCR（免费）→ 按文字量分流：
    ≥20 字 → 文字图：出 text
    <20 字 → 画面图：出 feature 描述
   给了 intents → 再补一次 match
```

- 理由：调用方判断错会白花钱（把画面当截图读字），而 OCR 文字量本身就是最便宜的判据
- auto 下**不跑 VLM 二分类**（OCR 分流已覆盖它的职责）
- 显式传 `task` → 自动分流不介入（调用方明确要什么时，内部规则别多嘴）

### 五、输出改「一图一条」
`results` 永远是数组，一行一张图：`{image, tasks, text, chars, labels, matches, features, description, method}`。
**去掉了 byTask 分组** —— auto 下每张图跑的任务可能不同，按任务分组本身不成立。
被预筛挡下的图也留一行（带 `skipped` 原因），下游能对上号。主 skill 侧 `enrichPostImages` 同步改读 `results`。

### 六、本 skill（PVZ2）保持显式 `tasks:['text','feature']`
auto 按文字量二选一，但 PVZ2 需要**模板匹配**认植物/奖励图标、判庆祝场景，这与有没有文字无关。
显式传任务时识图 skill 仍会「文字已读够就不做 VLM 描述」，该省的照省。

### 七、识图 skill 独立仓库上线

- 新建 **<https://github.com/WangXZo/image-recognition-ai-ocr>**（public，独立安装即可用）
- ~~主 skill 仓库里仍带一份 `skills/image-recognition-ai-ocr/`（离线分发用），两边内容一致~~
  → **已于 2026-12-02 取消**：大哥确认**只保留独立仓库一个分发口**，本仓库不再随包分发识图 skill；
  → **已于 2026-12-03 删掉镜像里的那份副本**（21 文件 / 164.8 KB）：live 真源早已没有，镜像多留一份
  会让人以为「skill 根下应该有个 skills/」，且 `README.md` 指向它 → **发布后死链**。
  README 里的链接已改指独立仓库。
- 独立仓库带 `README.md`（GitHub 首页）+ `.gitignore`，指向 `docs/` 三份文档
- 发布方式：本机到 github.com 的 **HTTPS 握手被重置**（curl/git 都不行，gh CLI 可以），
  故走 **GitHub git-data API** 推送（blob → tree → commit → ref），脚本见 `output/发布-独立skill仓库.md`

### 验证
- 识图 skill 自测 **209 断言**（+23：auto 分流、纯判断只调 1 次模型、一图一条、被挡图留行、描述字数、截断抢救）
- 主 skill **80 套**全绿；work ↔ live 零差异（部署时校验）
- **真实渠道实测**（单张 2.2MB / 3168×1440 论坛图）：
  `match` 1.9~2.7s（3 意图全出、无降级）、`text` 8.0s（86 字全量）、
  `feature` 14.2s（描述 171 字，未超 200）、`auto` 命中缓存 2.1s（判为文字图）

---

## v2.3.0 — 图片识别独立成 skill `image-recognition-ai-ocr`（2026-11-24）

### 背景
主 skill 里塞着图片识别（5 个模块 + 模板库 + 4 个测试），越滚越大；而这套能力**本身是通用的**
—— 不该绑死在 TapTap 版主 skill 上。

**第一版设计被全盘否定**（大哥：「skill 不行，全盘否定。请先设计」）。原因：我把它做成了
固定流水线（取图→门控→识别→回灌），且把业务判断塞进了识图侧。大哥指出真正的定位是
**「为 AI 识图准备的通用能力」：图片、任务、资料都由使用者提供，按任务给结构化结果，业务判断归下游。**

### 一、新定位：任务驱动，不是流水线驱动

| 任务 | 你给什么 | 它回什么 |
|---|---|---|
| `match` | 意图 A/B/C + 图片 1/2/3 | 每图对每意图的**置信度** + 依据 |
| `text` | 图片 A | 文字 + 标签 + 逐行置信度 |
| `feature` | 图片 + 任务说明（+ 模板库） | 特征列表 + 整体描述 |

- 支持组合任务 `tasks:['text','feature']`：**一次取图、一次下载**，结果按任务分组
- 判断粒度：默认返回全部意图置信度；`onlyBest:true` 只留最高分
- 模型漏答的意图补 `confidence:0, missing:true`（不凭空消失）

### 二、零领域耦合（关键改动）

| 项 | 归属 |
|---|---|
| 取图 / 看图渠道 / 领域 prompt / 模板库 / 业务资料 | **调用方注入或传入** |
| 通用资料（场景分类法） | 识图 skill 内置 `assets/materials/` |
| 业务判断（该不该回、怎么回） | **下游自己做** |

- **不给** `recognizePost` / `mergeInto` 这类便捷入口 —— 识图 skill 不假设调用方的对象结构
- 只保留 `extractor` 注入：只告诉它「去哪取图」，不要求对象长什么样
- PVZ2 的看图 prompt 与模板库**留在本 skill**，运行时注入/传入

### 三、资料层（大哥补充要求：识图 skill 可以有自己的资料）

三层合并，优先级从低到高：

| 层 | 来源 | 放什么 |
|---|---|---|
| `builtin` | 识图 skill 的 `assets/materials/` | **通用**知识（场景分类法） |
| `caller` | 调用时传 `materials` / `context` | **具体项目**背景（这是什么游戏、术语表） |
| `learned` | 运行时 `data/materials.json` | 人工确认过的新标签/说明 |

业务专属资料**不放内置层** —— 内置层只放「放到任何识图场景都成立」的通用知识。

### 四、预筛（大哥选定：质量预筛 + VLM 二分类）

- **质量预筛**（免费）：无图 / 下载失败 / 体积过小 / 本批重复 → 跳过
- **VLM 二分类**（计费，可关）：问「这图有信息吗」，答「无」→ 跳过后续识别
- 判不准时**保留**（宁可多识别，不漏信息）；被挡下的写进 `meta.skipped` 带原因

### 五、服务解耦（OCR 交给识图 skill）

原来一个 `ocr_server.py` 同时提供 `/ocr`、`/match`、`/rerank` —— 前两个属识图，后一个属检索。

现在拆成两个，各自独立可启：

| 服务 | 归属 | 端口 | 接口 |
|---|---|---|---|
| `server.py` | 识图 skill | **8791** | `/health` `/ocr` `/match` |
| `rerank_server.py`（原名 ocr_server.py） | **本 skill** | **8790** | `/health` `/rerank` |

本 skill 不再做 OCR，配置里 `image.ocr.server` / `image.features.server` 改指向 8791。

### 六、本 skill 侧只留业务

`scripts/lib/image-recognition.mjs`（薄壳 + 业务）：

1. **业务意图门控**：求码/加好友帖 → 不读图（复用 `code-guard` / `mod-task`，**只有这一份实现**）
2. **业务相关性**：正文长且明确 → 装饰配图不值得读
3. **模板库**：`loadTemplates()` 读 `assets/game-features` → 传给识图 skill
4. **回灌**：`post.text += '\n[图片内容] ' + imageText`
5. **降级**：找不到识图 skill → `skipped='no-image-skill'`，主流程照跑

入口查找顺序：`DSH_IMAGE_RECOGNITION`（`none`=禁用）→ `~/.dsh/skills/` → `~/.openclaw/skills/`
→ 同级兄弟目录 → 本 skill 自带的 `skills/` → 当前目录 `./skills/`。

### 七、顺带修的

- **发布清单漏了 4 张模板图**：原来只列 `features.json` + `diamond.png`，瓷砖萝卜、自选碎片那 4 张
  从没进过仓库 → 别人 clone 下来模板匹配是残的。现在列全 5 张。
- 修 `normalizeImages` 不认 `extractor` 返回对象（TapTap 的 `extractImages` 返的是对象数组）
- 修单任务时 `results` 是数组（而非按任务分组对象）导致回灌侧读空

### 测试

- 识图 skill 自带 `test/test-all.mjs`：**110 断言**（任务归一化/取图/缓存/资料层/预筛/JSON 解析/三类任务/编排/降级）
- 本 skill 图片相关 5 套：**117 断言**（门控 45 / 编排 17 / OCR 11 / 视觉 25 / 模板 19）
- 全套 **79 套件 0 失败**

---

## v2.2.0 — 重复处理专项修复（F0~F6）+ 评价自动答疑通道（2026-11-24）

### 背景
两件事撞在一起：

1. 大哥给了两帖说「队友处理完了，不用再次重复处理」，并要求**检查代码实现**而不是单独标记这两帖；
2. 新增需求 —— 给**玩家评价**（与论坛发言是两条路）开一条后台通道，识别到「账号丢失/存档丢失」语义时回官方客服固定文案。

查下来的根因不在配置、也不在运气 —— 是**发送不记账**，以及**旧块与插件双实现**。

### 一、F0 多队列把执行器静默丢掉 → 发出去了却没记账 → 同帖双发

`multi-queue.dispatch(plans)` 只收一个参数，plugin-runner 传进去的 executor 被**静默忽略**，
直接裸调 `pool.run` → **worker 真发了，`bookkeep` 没跑**：没有 `post_event`、没有 `stateFlags`、
没有 trace、没有 `recentReplies` → 幂等门查不到「这条回过了」→ 同轮旧块再发一次 → **同帖双发**。
日志里的症状是恒定的一行「本轮执行 0 条（失败 0）」（历史日志全中此症）。

- 修：`dispatch(plans, executor)`，有 executor 就用它，没有才退回 `pool.run`
- 实测：重启后连续 4 次「本轮执行 1 条（失败 0）」，日志出现 `[OK] praise 已发送`

### 二、F1 旧块与插件双实现 → `pluginOwns` 守卫收口

`pluginOwns` 早在 T33 就 import 了，却**全文件零调用** —— 删旧块时把守卫一起丢了，
于是「夸无私分享（天宫码）」那条**旧块是真在跑的**，与插件并存。

| 通道 | 插件 | 旧块（collect.mjs） | 处理 |
|---|---|---|---|
| 夸无私分享 | `plugins/share.mjs` | 3d 块（真在跑） | 加守卫 → 插件开则旧块让位 |
| 夸奖答题玩家 | `plugins/praise.mjs` | 3b 块（死块） | 加守卫防将来双发 |
| 互动续聊 | `plugins/interact.mjs` | 3f 块（死块） | 加守卫防将来双发 |

### 三、F2 捧场类通道不认队友 → 同一问题两套标准

提问帖认队友（`isOurComment` 含 `teamUserIds` + 签名），捧场类却只查**自己**发过的事件 → 队友回过看不见 → 我又去捧一次。
修：core 统一给出 `post.teamSpoke` → `rec._teamSpoke` → share / comfort 据此让位。

### 四、F3 码型串台 → 天宫码被贴到「求好友码」的帖下面

`CODE_ASK_RE` 把 `and[A-Za-z0-9]{6,12}` 也算成「码」，于是
`and2CU6H43V\n有没有加好友的`（真实帖）被判成「求天宫码」→ **撮合时把天宫码发到求好友码的帖下面**。
修：拆成「码词」（天宫码/兑换码/激活码/…）、「通用码型」、「好友码整串」三组 —— **先剥掉好友码再判**，
好友码永不参与求码判定。加好友的帖不再进撮合队列。

### 五、F4 诊断工具盲区

`post-admin.mjs fetch` 的 `★我` 只比对 `myUserId`，队友回过完全看不出来（这次是靠肉眼比 id 才发现的）。
修：改用 `teamUserIdsOf(config)`，输出 `★我` / `★队友`。

### 六、F5 线程池缺 `state` → 评论已发出却记成失败

worker 只传 `config/runner/persist`，**不传 `state`**；而 `praise-send` / `summon-send` / `interact-send`
在**发送成功之后**才写 `state.posts[postId]` → `TypeError` → 被 send-layer catch 成
`{ok:false, stage:'exception'}` → **发出去了却记成失败** → 下一轮重发。
（F0 修好记账之后才暴露出来。）

修：send-layer 统一把 `state` 补齐成可写哑对象（`posts` / `recentReplies`），一处覆盖三条发送路径。

### 七、F6 天宫码捧场关闭

按大哥要求「天宫码，捧场，关闭。（其他不涉及）」—— **只关这一条通道**。

- 新增开关 `share.codePraise`（默认 true），已写进 `scripts/config/schema.json`
- `config.json` 置 `false`；`share.enabled` 仍为 `true`
- 分享帖轻互动、天宫码撮合、夸答题玩家、互动续聊、情绪陪聊**全部照常**

### 八、新功能：评价回复通道（与论坛发言是两条路）

- 新增 `scripts/review-watch.mjs` —— 守护进程，每轮**严格处理 1 条**评价，从新到旧（游标翻到底自动回卷）
- 新增 `scripts/lib/review-guard.mjs` —— 语义判定：「账号丢失/存档丢失」**同一句内**共现才命中
  （整段共现会把「5 星攻略 + 按你的账号登录」这类误判成丢号）
- 命中就回官方客服固定文案，**带签名**，内容同步沉淀到 `qa/答疑库.md`
- 发完**回查**确认落库（默认 3 次递增等待）；查不到只记人工，**绝不重发**
- 每条记录都存下当时的评价原文片段与判定理由，便于事后核查
- 评价接口的翻页参数是 **`from`**（不是 `page`/`offset`）—— 之前传 `page` 被静默丢掉，只看到最新 10 条

### 测试

新增 `test-review-watch`（65 项）；`test-multi-queue` / `test-plugin-channels` / `test-limits-codes` /
`test-watch-queue` / `test-send-layer` 均有增量。全套 **79 套件 0 失败**。

---

## v2.1.0 — 正确性三项 + 内核收口（2026-11-23）

### 背景
v2.0.0 把「读」切到官方 CLI 后，剩下的问题集中在**发送侧**与**判定侧**：
@ 重复、回复接不上、发送慢、core 里两套实现并存。这一版把它们收口。

### 一、T15 发送后按 id 直查
以前判断「玩家这条是不是在回我们」靠**当轮评论列表按作者 id 反查** ——
但我们的子回复常常**不在列表里**（旧接口 `child_posts` 只返前 2 条）→ 漏判 → 玩家回了我们没人接。

- 新增 `lib/post-records.mjs`：`ourSentCommentIds(db, postId)` / `sentCommentRecorded(...)`
- 发送时把**我们自己那条评论的 id** 落进 `post_event.detail.sentCommentId`
- 判定时**数据库优先**、列表反查只作兜底
- `reply`/`childComment` 从响应提取 `comment_id`（`extractReplyId`）

### 二、T29 @ 改真 mention 节点
纯文本 `@名字` 只是几个字 —— **不触发对方 @ 通知**、不可点击、不会变蓝。
官方 CLI 的接口规范给了标准结构，现在直接用：

```
{ type:'mention', children:[{text:'@名字'}], info:{id, name} }
```

- 新增 `buildContentsWithMentions(text, mentions, emojiMap)`
- 正文**不再拼纯文本 @名字**；缺 id 时降级纯文本并打日志
- 同一个人**只 @ 一次**（这是 T14 那个「@两次」bug 的结构性根治）
- `replyTargetFor` 补 `mentionId`（= 对方 user_id）

### 三、T30 「我回过的帖」定期回访
唤醒原本只靠**通知接口**，而 @ 当时是纯文本（不触发通知）→ 玩家回了我们可能根本不知道。

- 新增 `lib/revisit.mjs`：定期把**我们回过**的帖重新读一遍评论
- `interact.revisitRepliedPosts` / `revisitDays` / `revisitEveryMinutes` / `revisitLimit` 全部可配
- 入队时带 `needsComments=true`（强制重读评论 —— 楼中楼回复不一定改顶层评论数）

### 四、T32 内核答疑/婉拒改走统一发送层
core 的答疑与婉拒原来**自己调 `replyOne` 再自己记账**，但**没写幂等事件** → 幂等门查不到 → 同一条可能重复回。
现在统一由 `send-layer.bookkeep` 记账（幂等事件 + state 标记 + recentReplies + 引用统计 + trace）。

### 五、T33 删 collect.mjs 旧通道块
插件接管后，core 里那 4 个旧块（praise / interact / share / comfort）已是死代码 —— 删了 **476 行**（2433 → 2061）。
同时修好两个**删除会暴露的严重问题**：

1. **误删 `code_praise`**（夸天宫码无私分享者）—— 它**不在插件里**（插件只有 codematch 撮合），已恢复并改走 send-layer
2. **interact 插件依赖已删的 `r.interactCandidates`** → 插件静默失效 → 改为**插件自己算**（用 T15 的数据库查询）

另外把 `pluginOwns` 改成**新键优先**（`config.<id>.enabled` 优先于 `config.plugins.<id>`），
否则用户改新开关不生效。

### 测试
新增 4 个测试套件（`test-sent-comment-ids` 20 / `test-mention-node` 44 / `test-revisit` 27 / `test-core-send-layer` 22），全套 **87 套件 0 失败**。

---

## v2.0.0 — 官方 CLI 读通道 + 配置统一 + 性能重做（2026-11-20）

### 背景
三个问题同时逼到台面：① 回复「@ 两次」；② 长帖答偏（正文读不全）；③ 回复慢（6 秒/条限速）。排查后发现根因都不是表面现象——**是平台接口硬截断、配置三重语义、以及每步都 spawn 浏览器**。

### 一、官方 CLI 读通道（解决「读不全」）
旧接口两个**平台级硬截断**：
- `moment/v3/detail` 的 `topic.summary` **恒定 200 字**（5 种参数组合都一样，无全文字段）→ 长帖答偏，我们曾自己回复「正文断在这儿了？」
- `child_posts` 只返**前 2 条**，且 `by-comment` 400 / `child`、`by-parent` 404 → 自己发的子回复读不到（幂等门盲判）、漏读关键答案

改用 `taptap-cli community-management`（`@taptap/cli`）：
- `get-community-moment` → `content` **954 字全文**（同帖 summary 仍 200）
- `list-community-moment-child-replies` → **total=5 全量**

新增 `lib/taptap-cli.mjs`（读 5 个接口 + `listThread` 聚合 + `available`）、`lib/thread-source.mjs`（CLI 优先 + 旧接口**自动降级** + 结构适配）。
**权限边界**：读只要「该论坛版主」；写要「论坛主管理员」（普通版主 403，换 token 无效）→ `taptapCli.writeEnabled` 默认 false，写继续走页面内 fetch。

### 二、@ 双重修复
线上实测 4/4 条 interact 回复全是 `@狐玖儿 @狐玖儿`——提示词让模型写 @，发送层又拼一次。
三道保险：提示词禁止写 @ → `stripLeadingMention()` 剥开头所有 @ → `assertSingleMention()` 发送前断言同名只出现一次。

### 三、配置统一（`scripts/config/schema.json`）
以前一个功能有 **3 套开关**（`features.*` / `plugins.*` / 顶层 `x.enabled`），且 `plugins` 覆盖 `features`，读配置必然误判。
- `schema.json` 为唯一权威（169 项字段：类型/默认/范围/enum/说明）
- `lib/config.mjs`：迁移（双写保留旧键）+ 补默认（只补缺失）+ 环境变量覆盖 + 校验（不阻断运行）
- `docs/config-reference.md` **自动生成**（`node scripts/config-doc.mjs`，`--check` 可校验过期）
- 9 处硬编码变可配：`reply.apiIntervalMs` / `reply.maxChars.post|nested` / `collect.commentPageSize|commentMaxPages|childPageSize` / `exec.maxQueues` / `interact.strongTextLen` / `taptapCli.*`

### 四、性能重做（实测数据驱动）
| 项 | 改前 | 改后 |
|---|---|---|
| 限速 | 4 处叠加 ≈ 6 秒/条 | `mode=adaptive`：默认全速，检出 WAF 才 ×0.5 退避 + 硬刹车 |
| 队列 | 硬编码 3 条（social 合并 4 通道） | `perPlugin` 每插件一条 + `maxQueues=32` |
| `send` | 5578 ms | **~1700 ms** |
| `fetch_comments` | 1880 ms | ~1600 ms（多回复帖 **3.1x**） |
| 单帖合计 | ~9.8 秒 | **~5.6 秒（-43%）** |

新增 `lib/perf.mjs`（分阶段打点）+ `scripts/report-perf.mjs`（p50/p90/瓶颈标注）+ `lib/rate-adapt.mjs`（AIMD 自适应限速）。

### 五、修掉的三个隐藏 bug
1. **`ingest` 不检查 `llm.enabled`**：LLM 关闭时仍逐条撞渠道 → 留下未收尾请求，进程退出触发 libuv 断言 `UV_HANDLE_CLOSING`，**测试 100% 崩**。
2. **`ensureOrigin` 每次都跑 `browser state`**（实测 3327ms）：每条回复白跑一次。加 60 秒缓存后 → **1 ms**。
3. **`engines.node` 写 `>=18`**：但代码用了 `node:sqlite`（需 **≥22.5**），照文档装会在**运行时**才崩，极易误判。

### 六、文档
新增 `docs/install.md`（TL;DR + 6 步 + 首次检查清单）、`docs/install-requirements.md`（依赖矩阵 + 版本兼容表）、`docs/install-services.md`（Python 服务 + 模型放置 + fp16 坑）、`docs/install-troubleshooting.md`（**8 大类实际踩过的坑**）、`docs/config-reference.md`（自动生成）。

### 测试
新增 8 个测试套件（`test-mention-dedup` / `test-taptap-cli` / `test-thread-source` / `test-config` / `test-perf` / `test-rate-adapt` / `test-multi-queue` 等），全套 **80 套件 0 失败**。

---

## v1.4.0 — 图片识别流水线（S1–S6，带门控）

### 背景
论坛大量帖子带图（求助截图 / 活动页面 / 植物图鉴 / 晒卡），此前 skill **零图片识别**：`flattenContents` 只抽文本丢图，好友码截图被标「码在图里取不到」。大哥 2026-11-16 拍板**带门控流水线**设计（调研 + 设计稿见任务目录 `output/PVZ2论坛图片识别调研报告-20261116.md` / `output/PVZ2图片识别-技术设计稿-20261116.md`）。

### 三条规则
1. **好友码/天宫码意图 → 跳过图片识别**（走原固定提醒/撮合流程，不读图）。
2. **其他帖先判图片相关性**（纯启发式起步）：无关配图跳过、相关图才识别。
3. **识别内容并入 `post.text`** → QA 匹配 / 联网搜索 / LLM 组答自动受益（现有通道，无需新建）。

### 新增模块
- `lib/image.mjs`：流水线编排（`isCodeIntent` / `imageRelevance` / `enrichPostImages` / `defaultRecognize`）。
- `lib/ocr.mjs` + `scripts/ocr_server.py`：**S3 RapidOCR 本地 OCR** 微服务（`/ocr` + `/match`，`pip install rapidocr`）。
- `lib/vision.mjs` + `llm.mjs` 多模态扩展：**S4 VLM 看图**（`resolveVisionChannels` / `chatVision` / `toApiContent`，**跟随 DSH + 他人 key**）。
- `lib/features.mjs` + `assets/game-features/`：**S6 模板匹配**（`features.json` + 模板图，opencv 多尺度 `/match`）。
- `lib/image-cache.mjs`：识别结果缓存（`data/image-cache.json`，TTL）。
- `http.mjs` `extractImages`：取图（实测图在 `moment.topic.footer_images[]`，feed 层即带，匿名+X-UA，CDN 无防盗链）。
- `collect.mjs` 接入 `enrichPostImages` + 缓存；`compose-reply.mjs` 图片二手信息置信度框定。

### 配置
`config.image`（enabled / skipIntents / relevanceGate / ocr / vision / features）+ `config.llm.vision`（他人 key / 跟随 DSH）。详见 `references/image-recognition.md`。

### 测试
新增 5 套（test-image-gate / test-ocr-bridge / test-vision-channel / test-image-pipeline / test-features），**共 33 套全绿**。OCR 与模板匹配经真实活动页面样本端到端验证（识别「获得奖励/狂欢嘉年华/钻石334」；钻石模板自匹配命中）。

### 踩坑
- 图片**不在 contents.json 而在 `topic.footer_images[]`**；匿名需 **X-UA 头**（否则 `INVALID_XUA`，非 WAF）；moment id 用 **`id_str`**。
- `features.mjs` 在 `scripts/lib/`，`SKILL_ROOT` 要 `resolve('../..')` 才到 skill 根（少跳一级读不到资产库）。
- `llm.mjs` `return /regex/i.test()` 触发 collect-scope 误报（`i` 标志被当变量）→ 正则提成模块常量 `VISION_RE`。
- RapidOCR 3.x 返回 `RapidOCROutput.txts/.scores`。

---

## v1.3.4 — doctorOk 兼容新格式 + taptap-cli / 自动化任务结论更正

### A. 修复：doctorOk 误判 opencli 不可用（DSH 升级引发，**严重**）
- **事故**：DSH 升到 0.2.2-rc.2（opencli 2.0.3）后，`opencli doctor` 输出从**纯文本**改成 **JSON**
  （`{"ok":true,"data":{"extensionConnected":true,...,"issues":[]}}`）。
  `doctorOk` 只认旧正则 `/Extension:\s*connected/` → 永远判「不可用」→
  **所有浏览器通道操作被静默跳过**（回复/夸码/撮合/版主任务全废，日志只有一行 `[FAIL] opencli 不可用`）。
  mod-watch 甚至因此直接退出码 1。
- **修法**：`lib/replier.mjs` 的 `doctorOk` 两种格式都认 —— 优先解析 JSON（`extensionConnected` 或
  `profiles[].extensionConnected` 为 true 且 `issues` 为空），解析不了再退回旧文本正则。
  `scripts/schedule.ps1` 的 doctor 自检同样兼容两种格式。
- **新增 `test-doctor-ok.mjs`（9 项）**：新 JSON / 旧文本 / 真不通 / profiles 兜底 / 坏输出不崩，全锁住。
- ⚠️ 教训：**上游 CLI 的输出格式是会变的**，凡是「解析外部命令输出」的判定都要兼容 + 有回归测试，
  否则一次升级就静默废掉整条通道。

### B. 文档更正：taptap-cli 写能力已出现，但当前账号无开发者 scope（2026-11-13 实测）
- `references/api.md` §7 旧写「community-management 共 8 个方法，全部只读」→ **已过时**。
  实测 taptap-cli 0.2.2-rc.2 有 **16 个命令**，含 `create-community-moment-reply`（回帖）、
  `create-community-moment-reply-child`（楼中楼）、发帖草稿三件套、上传图片/视频。
- **新能力**：`contents` 行内支持 **tap_emoji**（`info.id`）→ 表情本可直接经 API 发，不必驱动浏览器点表情面板。
  （行内**不支持 link** → 撮合链接只能当纯文字 URL，是否渲染成可点链接待实测。）
- **但当前账号调不动**：`developers.count=0`，所有命令要 `--dev-id/--app-id`，实调报
  `no TapTap developer accounts are visible to the current credentials` → 连只读列表都调不动。
- `SKILL.md` 硬约束①「官方无写接口」更正为：**结论（回复靠 opencli）不变，但理由是「账号无开发者 scope」，不是「官方无写接口」**。
  拿到开发者账号后 API 直发是更稳方向（可选增强，不替换现有 opencli 通道）。

### C. 文档新增：DSH「自动化任务」不能托管守护（概念错配）
- DSH Schedule 的性质是「到点把指令投递到 Agent 会话由 LLM 执行」，**不直接拉起 OS 进程**。
  拿它启动守护会踩：session 级进程随宿主死、端口锁致第二次起不来、每次烧 LLM 额度。
- **正确分工**：守护存活 → Windows 计划任务（`schedule.ps1`，唯一能跨 DSH 重启/升级活着）；
  巡检 / 日报 → DSH 自动化任务（可选）。
- **当前决策（用户 2026-11-13）**：Windows 计划任务不装、DSH 自动化任务也先不建；守护继续用会话后台进程跑。

### D. 新增：游戏评价（review）接口能力入库（2026-11-13）

大哥提供两条**真实 cURL**（评价列表 / 评价回复），要求「学习验证，保存的 skill 中」。
逐条实测校准后入库（**全程只读**，没额外发过任何回复）。

**新增能力**（`scripts/lib/review.mjs` + `taptap-api.mjs` 四个方法）：

| 方法 | 端点 | 说明 |
|---|---|---|
| `api.reviewList({appId, limit, sort})` | `GET /webapiv2/review/v2/list-by-app` | 评价列表（**匿名可读**） |
| `api.reviewReply({reviewId, text, signature})` | `POST /webapiv2/review-comment/v1/create` | 回一条评价 |
| `api.reviewComments({reviewId, limit, from, order})` | `GET /webapiv2/review-comment/v1/by-review` | 读**全量**回复 |
| `api.hasReviewReplyText({reviewId, text})` | （基于上一条） | 校验回复是否落库 |

**实测踩到的坑（都写进 `references/review-api.md`）**：

1. ⚠️ **评价回复的 `contents` 是纯文本**，不是论坛那套富文本 JSON（`[{type:'paragraph',…}]`）。
   落库形态 = `{text, raw_text}`。→ 表情标记一律**剥掉**再发（表情节点在评价接口没验证过）。
2. ⚠️ `by-review` 的 **`order` 必填**（`asc|desc`，oneof 校验），漏了 400。
3. ⚠️ `by-review` 的 **`limit` 上限是 10**（15 / 20 都 400：`failed on the 'max' tag`）。
4. ⚠️ **列表里的 `review_comments` 只是预览子集**（实测：列表 1 条 vs by-review 2 条）
   → 校验落库必须走 `by-review`，否则会误判「没发出去」。
5. ⚠️ `review/v2/detail` 的 `data.review` 是**空壳**，真数据在 `data.moment.review`。
6. 列表接口**不需要 Cookie**（匿名可读），但仍走页面上下文统一通道。

**无损验证方式**：没真发新回复，而是**读回大哥手动发过的那条**（review `51123606` →
comment `36692150`，作者 `63****64`）确认端点与参数正确。

**顺带的结构改动**：`stripEmojiMarks` 从 `taptap-api.mjs` 挪到新模块 `lib/text.mjs`
（`taptap-api.mjs` 再导出一次，老引用不用改）—— 否则 `taptap-api.mjs` ↔ `review.mjs`
会形成**循环依赖**。新增单测 `test-review-api.mjs`（74 条断言），测试套数 26 → **27**。

> 当前只入库**能力**（A 级），**尚未**接入自动值守（C 级方案见 `docs/方案-评价自动值守.md`）。

### E. 清理失效内容 + 钉死「守护每轮只处理一条」语义（2026-11-13，用户强烈纠正后）

**起因（我犯的错）**：给 TapTap 官方的确认文档里写了「配置上限：单轮答疑 8 条」——
这是**替官方虚构了一个我们没做过的承诺**。真实情况：**答疑守护是队列模式，每轮只处理队首一条，
没有「每轮 N 条」这概念**；`match.maxAutoReplyPerRun`(8) **只管手动单次跑 `collect.mjs`**，守护根本不读它。

**「8 条」残留的根源**：`config.collect.topN` 早已随队列模式移除，但 `collect.mjs` / `watch.mjs` /
`fetch-latest.mjs` 三处仍在 `config.collect.topN ?? 8` 回落 → 读一个不存在的 key，看着像「一轮 8 条」。

**代码清理**：三处删掉 `config.collect.topN` 引用；`TOP` 统一为 `Math.max(Number(top ?? 10), 10)`
并注明「**这是拉取窗口，不是回复条数**」；`collect` 日志区分队列模式（单帖处理）vs 手动模式（窗口 + 单轮上限）。

**文档清理（失效内容移除，历史留副本）**：
- `docs/方案.md` **重写为《架构总览（当前版本）》**；初版正文归档到 `docs/历史/方案-初版-20261026.md`
- `docs/evidence/01-facts.md` 加「历史流水非当前规格」警示头 + 4 条已推翻结论更正表
- `references/ops.md` 风险控制节明写「守护没有每轮 N 条」「maxAutoReplyPerRun 只管手动跑」「collect.topN 已移除别加回」
- `references/mod-task.md` / `SKILL.md` 澄清 `maxPerRound` 是 **mod-watch** 的参数（实际值 0=处理到队列空，旧文档「默认 20」已过时）

**新增护栏 `test-watch-semantics.mjs`（16 条断言）**：剥注释后检查三文件不含 `collect.topN`、
config 无该键、watch 只取 `queue[0]`+`only:[head.id]`、watch 不读 `maxAutoReplyPerRun`、
TOP 用 `??10`、ops.md 口径一致。**谁再把失效配置加回来 / 把守护改成批量，当场红。**
测试套数 27 → **28**（`package.json` test 脚本同步补齐 review-api + watch-semantics）。

> ⚠️ 教训：**给外部看的文档必须以代码实际行为为准**，不能照抄配置项字面意思；
> 配置删/改后必须同步清理 references/docs/SKILL 里对它的所有描述。

---

## v1.3.3 — 天宫码撮合扩容：模板池动态化 + 求码窗口 2 小时

用户 2026-11-12 要求两条：
> 「现在这套「4 选 1 + 按帖 id 散列」要扩。每次预生成使用后替换。即 LLM 预生成模板，使用完即抛弃，
> 模板减少就替换已使用的模板。补足模板数。（建议：少于 4 模板，补足到 8 模板，每次 LLM 预生成模板）」
> 「撮合通知，时间范围扩大一下。改为 2 小时内求天宫码的贴。」

### A. 撮合文案模板池（新增 `lib/code-match-templates.mjs`）
- **用一条少一条**（用完即弃）→ 同一条模板不会被发两次（旧方案是「4 选 1 + 按帖 id 散列」，同帖可重复）。
- **LLM 预生成**：池里剩 < `minTemplates`(4) → 生成到 `targetTemplates`(8)。
- **兜底**：池空 / LLM 挂 / 首次运行 → 用**内置 4 条模板**（绝不因生成失败就发不出撮合通知）。
- **质量闸**（不合格直接丢）：承诺/引流词、含真实网址、长度异常、缺人格自称「小鲸鱼」、与已有重复。
- **占位符**：模板带 `{link}`，发送时替换成真实链接（位置由模板决定 —— LLM 多放在句中或句尾，比死放句尾更自然）。
- **池文件 `data/code-match-templates.json`**：**独立文件、watch 拥有** —— 不写 state.json（那边 collect 拥有，双写会互相覆盖）。
- **新增老化（建议项）**：模板带 `createdAt`，超 `maxAgeHours`(24) 作废。
  ⚠️ 为什么加：一天只撮合 1~2 次时，8 条只少 1~2 条，剩下 7 条永远不会被替换 → 实际退化回「固定池」，
  跟原来的 4 选 1 没本质区别。加老化后池子定期换新血，才真的「每次都是新的」。
- **池维护与 feed 解耦**：读取/补足放在撮合门外，**不管本轮有没有新帖都维护**。
  ⚠️ 为什么：最初把补足绑在 `pulledForMatch`（本轮新帖）上，论坛安静没新帖时池子永远补不满。
- **择优补到 target**：质量闸会筛掉一些（不同渠道合规率不同）→ 多要几条（`need+4`，封顶 12）、但只补到 `targetTemplates`、不超。
  实测：首轮 0 条 → 预生成 12 → 择优补入 8 → 池 8 条。

### B. 求码窗口 30 分钟 → 2 小时
- `config.codeMatch.askWindowMinutes` 30 → 120（发码帖窗口仍是 5 分钟不变）。
- **新增 `maxSharesPerAsker`（默认 1）**：同一个求码帖最多被通知 1 次。
  ⚠️ 为什么必须加：窗口从 30 分钟放大到 2 小时后，同一个求码帖很容易被**多个不同的发码帖**各通知一次
  → 同一个帖子被回复 2~3 次 = 又一种刷屏（用户 2026-11-12 专门处理过刷屏，不能自己又造一个）。

### C. 测试
- 新增 `test-code-match-templates.mjs`（32 项）：质量闸 / 解析（含围栏与夹带解释）/ 取用即弃 / 渲染 / 老化 / 预生成过滤（注入假 ask，不联网）。
- `test-watch-queue.mjs` 更新：2 小时窗口（100 分钟能撮合、121 分钟不能）、同一求码帖只通知 1 次、`maxSharesPerAsker=0` 不限。

---

## v1.3.2 — 行为治理：刷屏自查 + 场景级负反馈

本次会话核心。目标：**让小鲸鱼「认得出自己闯祸、收得住手」，并且玩家反感某类行为时跨帖收敛。**

### A. 刷屏自我审查 + 刹车（`lib/complaint.mjs`）
- **事故背景**：两个帖子连发 13 条几乎一样的「恭喜恭喜」式凑热闹回复，玩家开骂「这大肥鱼疯了」，版主只能手动道歉。
- **闭环三步**：① 审查自己（数这帖回了几条、几条「同样含义」）→ ② 认错（走回复流程、语气认错、自审结论喂给模型）→ ③ 刹车。
- **「同样含义」判定**：char-ngram 包含度（不同语句也算）。实测不同内容=0.000、同义凑热闹=0.15~0.67，分离干净。
- **刹车范围（关键）**：**只停「凑热闹类」**（夸无私分享/分享互动/情绪陪聊）；**答疑、认错致歉、有内容的互动续聊照常** —— 只停无意义刷屏，不是停止回复。
- **两条触发**：投诉触发（玩家指出 + 自审确认重复≥2）；预防性自查（不等投诉，这帖已回 >3 条自动收手）。
- 喊话通道与互动续聊通道**共用判定** → 玩家在楼中楼骂我们也认得出。

### B. 场景级负反馈（`lib/scene-feedback.mjs`，跨帖）
- **三个捧场场景独立计分**：`praise_code`（贴码捧场）/ `share_reply`（分享凑热闹）/ `comfort`（情绪陪聊）。
- **三档用区间判断**（`config.sceneFeedback.bands`）：
  - `normal (−∞,1.5)` 观察 / `downgraded [1.5,2.5)` 降权（每轮1条+25%）/ `cooldown [2.5,∞)` 冷却（60min+踢出队列）。
- **信号归属**：提到我们（签名/别名）→满权重；回复/@我们→满权重；其余→0.5。**第二人称「你/你们」不算对我们说**。
- **跨帖传染**：信号涉及整类（「捧场/一直/天天/到处…」）→同大类其它场景**减半**跟着降权；只喷一种→不传染。
- **正反馈**：玩家夸我们（「谢谢小鲸鱼」）→该场景 **−1**（只认夸我们的、不传染、可拉回观察档）。
- **密度信号（全站口径）**：30min 内同类帖≥3 → +2 分；分母用 `state.posts` 累积，按窗口去重。
- **衰减**：24h 半衰期 —— 昨天的烂场子今天不该继续罚。
- **队列收敛**：冷却→该场景帖全踢；降权→只留最新一条。踢出凭据写**独立文件** `data/watch-scene-skip.json`（不写 state.json，避免与 collect 互相覆盖），watch 每轮重读。
- **只影响捧场类**：答疑/认错/有内容互动/天宫码撮合不受影响。

### C. 人工解除（`scripts/scene-admin.mjs`）
```
node scripts/scene-admin.mjs list              # 看各场景分数/档位/冷却/被踢帖数
node scripts/scene-admin.mjs reset praise_code # 解除某场景（清分数+冷却+踢出凭据）
node scripts/scene-admin.mjs reset-all         # 解除全部
```
同时清三处，watch 每轮重读凭据 → **即时生效不用重启**。

### D. 本次修掉的坑（重要经验）
| 坑 | 后果 | 教训 |
|---|---|---|
| **浮点掉档** | 半衰期让分数 `1.9999…`，`>=` 判断永远差一点触发不到档位 | 比阈值前先四舍五入到 3 位 |
| **测试用精确相等比分数** | 半衰期让分数是 `0.4999999959887316` 而非 `0.5`；两次 `Date.now()` 跨一毫秒就挂 → **随机 flaky** | 断言分数一律用 `near()` 容差，别用 `===` |
| **密度时间单位** | `publishTime` 是秒、按毫秒比 → 密度信号一次都没触发 | 时间戳统一单位再比 |
| **密度分母偏窄** | 只数本轮≤8条，低估泛滥 | 用全站累积口径 |
| **密度每轮重复计分** | 泛滥期每轮+2 虚涨 | 按窗口分桶 cid 去重 |
| **签名未剥就比较相似度** | 每条都带签名→正常回复被误判重复 | 比相似度前先剥签名/别名 |
| **`emoji is not defined`** | 分享互动日志引用未定义变量→整轮处理中断 | 日志变量要在作用域内 |
| **`sceneGateOf is not defined`** | 场景闸定义在 3d 分享块里，3e 安慰块跨块引用→**每条都报异常，答疑/夸码/撮合全废** | 兄弟块共用的变量要提到函数体作用域；已加静态守卫（见 F） |
| **游戏语境误判** | 「刷副本/刷金币」是日常、「这操作魔了」是赞叹 | 反感词要带限定词 + 赞叹语境排除 |

### E. 阈值是暂定值
`bands / cooldownMinutes / downgradedProb / halfLifeHours / flood*` 全在 `config.sceneFeedback`，**改配置即可，不用动代码**。后续按实际效果调。

### F. 静态作用域守卫（`scripts/test-collect-scope.mjs`，新增）
- **为什么**：`collect.mjs` 2000+ 行、几十个 if 兄弟块，已因「变量定义在 A 块却被兄弟块 B 引用」翻车两次（`shares`、`sceneGateOf`）。单测只测 lib 函数，**覆盖不到作用域**——23 套全绿也照样漏到线上。
- **做法**：仓库零依赖，自带词法作用域分析器——抹掉注释/字符串/正则/模板串→按花括号建作用域树→每个标识符从内往外找绑定，找不到且本文件声明过→报「跨块引用」。
- **自检**：内置坏样本必须抓到、提升后的好样本必须干净，防止分析器自己坏成「永远报干净」。
- **覆盖**：扫描 `scripts/` 全部 `.mjs`（含 lib 与测试），当前 98 文件全干净。已并入 `npm test` 与发布白名单。

### G. 表情落位支持注入表情表（发布侧自测缺口）
- **缺口**：`loadEmojiMap()` 读运行时采集的 `data/emoji-map.json`，而 `data/` 不进仓库 → 发布副本里 `npm test` 的表情断言必挂（v1.3.1 就是这样，先天缺口）。
- **修法**：`applyEmojiPlacement` / `pickEmoji` 加**可选** `map` 参数 —— 不给时行为完全不变（仍读采集表），测试则自带固定表情表。
- **效果**：发布仓库也能自测通过，且测试不再依赖采集产物（采集表变了也不会误挂）。

---

## v1.3.1 — 口径统一：置信度 ≠ 概率
- **置信度/可信度** = 这条答案有多可信（答疑库五档、联网答案 50% 置信度）。
- **概率** = 这次要不要回（互动续聊回复概率）。两者不混用。
- 答疑库档位标签 `低/中/高概率` → `低/中/高置信度`（数据字段名「置信度」不动，老库照常解析）。

## v1.3.0 — 联网补答 + 多项行为能力
- **新技能 `baidu-websearch`**（独立可复用，纯查询+三级降级+单轮配额）：结果页抠 `sseApi`→SSE 流式拼答案（`mode=answer`）；无则退普通结果页（`mode=page`）；都没有返回失败原因。
- **联网补答接线**：答疑库没命中→搜一次；`answer`→升待回复、按 **50% 置信度**作答；`page`/失败→转人工。薄适配层 `lib/websearch.mjs`，找不到就按正常流程走。
- **天宫码撮合**、**喊话分流护栏**（调戏/问罪/注入）、**求码帖全网静默**、**动态窗口** `window-fetch`+高水位游标。
- **gaps 报表新增「搜索」列**（只有结果页/没搜到/被风控/搜到答案），作为优先补库线索。

## v1.2.0 及更早
置信度体系+交叉验证+三源队列+端口锁+页面通道+重复回复修复+安慰通道+签名/表情规则等（见 git 历史）。

---

## 发布约定
- 运行目录 `~/.dsh/skills/taptap-pvz2-forum-moderator/` 是**运行库**；仓库副本由 `publish-repo.mjs` 脱敏后生成。
- **答疑库同步方向只能是 运行中→构建源**，反向覆盖会丢自动沉淀。
- 发布前跑 `publish-repo.mjs`（个人信息扫描 + 覆盖度体检）；自检 28 套全绿再发。
