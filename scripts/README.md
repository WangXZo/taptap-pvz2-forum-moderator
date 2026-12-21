# scripts/ 目录说明

> 2026-12-09 建立。**目的**：这里 168 个 `.mjs` 混着生产入口、运维工具、测试三类，
> 直接 `ls` 看不清哪个是哪个。本文件是分类索引。
>
> ⚠️ **测试脚本保留在 `scripts/` 顶层是刻意的**（2026-12-09 试过挪到 `scripts/tests/`，
> 119 个文件里有 29 个因为 import 改写不准而失败 → 已回滚）。
> `run-all-tests.mjs` 两个位置都扫（顶层 + `tests/`），将来真要挪随时可以。

---

## 一、生产入口（守护 / 计划任务调用，改这些会影响线上）

| 文件 | 谁调 |
|---|---|
| `collect.mjs` | 核心：抓帖 → 判定 → 回复 → 报表（单轮入口） |
| `watch.mjs` | 守护：每 2 分钟跑一轮 `collect`（端口 45871） |
| `mod-watch.mjs` | 守护：管理任务（移除/举报类，端口 45872） |
| `review-watch.mjs` | 守护：评价自动值守（端口 45873） |
| `schedule.ps1` | 计划任务注册（`计划任务注册操作手册.md`） |
| `run-watch.cmd` | 前台启动包装 |
| `rerank_server.py` | 重排服务（端口 8790） |
| `config.json` | **全部配置**（改这个等于改行为） |

## 二、运维 / 诊断工具（手动跑）

| 文件 | 用途 |
|---|---|
| `doctor.mjs` | 体检：环境、依赖、配置、库 |
| `audit-real.mjs` | 真实调用审计（不是 mock） |
| `config-doc.mjs` | 由 `config/schema.json` 生成 `docs/config-reference.md` |
| `inspect-accuracy.mjs` | D2 指标（漏接精确率 / 召回 / 说错误判率） |
| `inspect-dryrun.mjs` | **干跑采样**：翻历史帖判定 → 出待标注 CSV（不发送） |
| `inspect-review.mjs` | 巡检人工复核辅助 |
| `publish-repo.mjs` | 生成发布产物（脱敏）→ `output/repo/` |
| `install.mjs` | 安装/初始化 |
| `whoami.mjs` | 当前账号确认 |
| `waf.mjs` / `probe-dom.mjs` | 反爬 / 页面结构探针 |
| `probe-moment.mjs` | **只读**：按帖子 id 拉详情 + 全量评论（`<momentId> [--comments]`），用于资料收集/排查 |
| `check-repo-clean.mjs` | 通用仓库发布前脱敏扫描（`<repoDir>`，只读；动态取系统用户名，无硬编码真实值） |

## 三、答疑库（qa）相关

| 文件 | 用途 |
|---|---|
| `qa-admin.mjs` | 答疑库管理（增删改查/归档） |
| `qa-index.mjs` | 建索引（`data/qa-index.sqlite`） |
| `qa-merge.mjs` | 多人协作合并（含 GitHub 写回） |
| `qa-lint.mjs` | 库体检（格式/重复/过期） |
| `qa-split-once.mjs` / `qa-resplit.mjs` | 单文件 ↔ 一条一文件 转换 |
| `qa-sync.mjs` | 与远端同步 |
| `restore-qa.mjs` | 从备份恢复 |
| `facts-expand.mjs` | 事实核验扩展 |

## 四、报表 / 评测

| 文件 | 用途 |
|---|---|
| `report-daily.mjs` / `report-weekly.mjs` | 日报 / 周报 |
| `report-gaps.mjs` | 缺口报表（漏接/需人工） |
| `report-perf.mjs` / `report-offline.mjs` | 性能 / 离线报表 |
| `eval.mjs` / `eval-harvest.mjs` | 评测跑分 / 采集候选 |
| `review-analyze.mjs` | 评价分析 |

## 五、管理动作

| 文件 | 用途 |
|---|---|
| `post-admin.mjs` | 帖子级操作（置顶/加精等） |
| `mod-task.mjs` | 管理任务执行器 |
| `scene-admin.mjs` | 场景/话术管理 |
| `removed-list.mjs` | 已移除内容清单 |
| `api-write.mjs` | 底层写接口（调试用） |
| `cold-store.mjs` | 冷数据检索 |
| `fetch-latest.mjs` / `ingest.mjs` / `emoji-map.mjs` | 采集辅助 |

## 六、测试（120 个 `test-*.mjs`）

全部以 `test-` 开头。跑法：

```powershell
node scripts/run-all-tests.mjs              # 全部
node scripts/run-all-tests.mjs merge        # 只跑名字含 merge 的
node scripts/test-self-identify.mjs         # 单个
```

按主题大致分：

| 前缀 | 覆盖 |
|---|---|
| `test-decycle-*` / `test-self-identify` | **去环 / 识别自己**（S1~S5 安全前提） |
| `test-summon-*` / `test-complaint` | 喊我们 / 投诉判定 |
| `test-self-heal-*` / `test-wrong-ignored` / `test-thread-parents` | 巡检漏回 / 说错 / 父链 |
| `test-merge-followups` / `test-interact-*` / `test-expected-count` | 合并回复 / 互动续聊 / **期望条数（解析延拓）** |
| `test-collect-*` / `test-post-gates` / `test-is-new` | 主流程 / 闸 / 「新的」判定 |
| `test-qa-*` | 答疑库 |
| `test-send-*` / `test-tier-*` / `test-channel-*` | 发送层 / 三级降级链路 |
| `test-publish-*` | 发布产物（脱敏 / 引用 / 依赖） |
| `test-docs-links` / `test-dead-links` | 文档链接 |
| `test-limits-*` | 平台字数上限 |

## 七、子目录

| 目录 | 内容 |
|---|---|
| `lib/` | **全部模块**（117 个）：判定 / 发送 / 存储 / 上下文 / 检索 |
| `plugins/` | 插件（interact / praise / share / inspect 等 10 个） |
| `workers/` | 工作线程（1 个） |
| `config/` | `schema.json`（配置 schema） |

## 八、关键实现速查（改判定前必看）

| 想改什么 | 看哪个 |
|---|---|
| 时间窗（回不回） | `lib/self-heal.mjs:431-432` + `config.json` 的 `watch.interact.inspectDelayMin/inspectMaxAgeHours` |
| 「喊我们」判定 | `lib/signature.mjs` 的 `isSummonText()` + `references/summon.md` |
| 「识别自己」 | `lib/signature.mjs` 的 `isOurComment()`（三道严格判据，或关系） |
| 平台字数上限 | `lib/limits.mjs` 的 `LIMITS`（标题 30 / 正文 50000 / 回复 1000 **字符**） |
| 合并回复 | `lib/interact.mjs` 的 `mergeFollowUps()` |
| 父链上下文 | `lib/self-heal.mjs` 的 `byId` / `parentOf` |
| 发送三级降级 | `lib/send-layer.mjs` 的 `tierOf()` |
