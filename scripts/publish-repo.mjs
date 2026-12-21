#!/usr/bin/env node
// 发布：把运行中的 skill 同步到 GitHub 仓库（脱敏）
//
// 为什么要有这个脚本：
//   两份拷贝 —— **运行中**（真 user_id、真昵称、真实答疑库）vs **发布**（脱敏、可公开）。
//   手抄容易漏文件、容易把个人信息带出去，所以做成一个命令：
//     node scripts/publish-repo.mjs --repo <仓库目录>
//   它只做三件事：① 复制代码/文档 ② 写一份脱敏的 config.json ③ 扫一遍个人信息
//
// 脱敏规则（用户 2026-10-29 定）：
//   保留首尾各 1~3 位，中间用 * 补足到统一长度 8 位，保留字符不超过 50%
//   例：'abcdefg'(7位) → 'ab****fg'；'昵称甲'(3字) → '昵******甲'
//   **是脱敏，不是移除** —— 字段和结构都保留，别人照着填自己的就行。
//   ⚠️ 示例只能用**假值** —— 真值写进文档就等于带进仓库（本脚本的扫描会当场抓出来）。
//
// 用法：
//   node scripts/publish-repo.mjs --repo E:/path/to/repo            # 同步 + 体检
//   node scripts/publish-repo.mjs --repo <dir> --check              # 只体检，不写
//   node scripts/publish-repo.mjs --repo <dir> --files a.mjs,b.mjs   # 只同步指定文件

import { readFile, writeFile, copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { readdirSync, existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL = join(HERE, '..');

const argv = process.argv.slice(2);
const arg = (name, def = '') => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const flag = (name) => argv.includes(`--${name}`);

const REPO = arg('repo');
/** 是否「直接运行」（被 import 时（比如回归测试）不校验参数、不执行 main） */
const IS_MAIN = Boolean(process.argv[1] && /publish-repo\.mjs$/.test(process.argv[1]));
if (IS_MAIN && !REPO) {
  console.error('用法：node scripts/publish-repo.mjs --repo <仓库目录> [--check] [--files a,b]');
  process.exit(1);
}
const CHECK_ONLY = flag('check');
// ★★ 2026-12-10（大哥）：**答疑库 `qa/entries/` 默认随包发布** —— 原话「这个大家共建，
//   配置改为默认共享发布」。所以本脚本**默认就写 entries**（摘昵称会遮罩），
//   `--no-qa` 只作特殊场景的逃生口，**不是默认动作**。
//   历史：2026-12-09 曾默认加 `--no-qa` 跳过它，反而与 README「仓库里有一份脱敏副本」的
//   说明自相矛盾（外部人 clone 后没有任何答案可回，只能全转人工）。现已归位。
//   ⚠️ 推送风险仍真实：189 个 `q-*.md` 是**中文文件名**，用 push-via-api 大批量推时可能 EOF
//      （实测 3 次；后判定主因是网络，不是文件名）。推不动时先换网络重试，别无脑加 --no-qa。
const NO_QA = flag('no-qa');
const ONLY_FILES = arg('files')
  ? arg('files').split(',').map((s) => s.trim()).filter(Boolean)
  : null;

/** 要同步的文件（相对 skill 根） */
const DEFAULT_FILES = [
  'SKILL.md',
  'README.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'LICENSE',
  '.gitignore',
  '.gitattributes',
  'package.json',
  'assets/qa-library.example.md',
  '重启.ps1',
  'scripts/run-watch.cmd',
  'scripts/schedule.ps1',
  'scripts/api-write.mjs',
  'scripts/collect.mjs',
  'scripts/emoji-map.mjs',
  'scripts/qa-index.mjs',
  'scripts/qa-lint.mjs',
  'scripts/qa-merge.mjs',
  'scripts/qa-resplit.mjs',
  'scripts/qa-split-once.mjs',
  'scripts/post-records.mjs',
  'scripts/removed-list.mjs',
  'scripts/config.json',
  'scripts/doctor.mjs',
  'scripts/digest-catchup.mjs',
  'scripts/lib/digest-catchup.mjs',
  'scripts/lib/official-docs.mjs',
  'scripts/lib/review-window.mjs',
  'scripts/test-review-window.mjs',
  'scripts/test-official-docs.mjs',
  'scripts/test-digest-catchup.mjs',
  'scripts/digest-catchup.mjs',
  'scripts/lib/digest-catchup.mjs',
  'scripts/test-digest-catchup.mjs',
  'scripts/fetch-latest.mjs',
  'scripts/install.mjs',
  'scripts/mod-task.mjs',
  'scripts/mod-watch.mjs',
  'scripts/post-admin.mjs',
  'scripts/probe-moment.mjs', // 2026-12-21 转正：只读拉帖详情+全量评论（.gitignore 已放行）
  'scripts/check-repo-clean.mjs', // 2026-12-21 通用仓库发布前脱敏扫描（只读）
  // ★ 2026-12-10：**移除** `'scripts/probe-dom.mjs'` —— 它与 `.gitignore` 的 `probe-*.mjs` 冲突：
//   白名单把它复制进产物，但 git 不跟踪它 → 产物里多一个推不上去的脏文件（实测 583 vs 582）。
//   本机临时探针**不该发布**（见下方 findUnlisted 的同款豁免注释），所以从白名单删掉。
  'scripts/publish-repo.mjs',
  'scripts/qa-admin.mjs',
  'scripts/qa-sync.mjs',
  'scripts/reply.mjs',
  'scripts/report-gaps.mjs',
  'scripts/report-offline.mjs',
  'scripts/restore-qa.mjs',
  'scripts/test-archive.mjs',
  'scripts/test-api-contents.mjs',
  'scripts/test-cold-store.mjs',
  'scripts/test-comfort.mjs',
  'scripts/test-publish-mask.mjs',
  'scripts/test-qa-collab.mjs',
  'scripts/test-qa-github.mjs',
  'scripts/test-prune-flags.mjs',
  'scripts/test-qa-govern-entries.mjs',
  'scripts/test-signature-split.mjs',
  'scripts/test-qa-materials.mjs',
  'scripts/inspect-review.mjs',
  'playbook/踩坑.md',
  'playbook/写playbook的规范.md',
  'playbook/答疑库治理.md',
  'playbook/识图调优.md',
  'playbook/运营SOP.md',
  '.github/workflows/ci.yml',
  'scripts/test-interact.mjs',
  'scripts/test-limits-codes.mjs',
  'scripts/test-match.mjs',
  'scripts/test-mod-task.mjs',
  'scripts/test-post-records.mjs',
  'scripts/test-removed-list.mjs',
  'scripts/test-praise.mjs',
  'scripts/test-qa-health.mjs',
  'scripts/test-qa-vector.mjs',
  'scripts/test-question.mjs',
  'scripts/test-summarize.mjs',
  'scripts/test-summon.mjs',
  'scripts/test-summon-dedupe.mjs',
  'scripts/test-thread-context.mjs',
  'scripts/test-variants.mjs',
  'scripts/test-watch-queue.mjs',
  'scripts/test-websearch.mjs',
  'scripts/test-complaint.mjs',
  'scripts/test-scene-feedback.mjs',
  'scripts/test-collect-scope.mjs',
  'scripts/test-code-match-templates.mjs',
  'scripts/test-doctor-ok.mjs',
  'scripts/cold-store.mjs',
  'scripts/watch.mjs',
  'scripts/waf.mjs',
  'scripts/whoami.mjs',
  'scripts/lib/archive.mjs',
  'scripts/lib/classify.mjs',
  'scripts/lib/db.mjs',
  'scripts/lib/emoji.mjs',
  'scripts/lib/http.mjs',
  'scripts/lib/page-fetch.mjs',
  'scripts/lib/mod-task.mjs',
  'scripts/lib/mod-report.mjs',
  'scripts/lib/code-guard.mjs',
  'scripts/lib/code-match.mjs',
  'scripts/lib/code-match-templates.mjs',
  'scripts/lib/complaint.mjs',
  'scripts/lib/scene-feedback.mjs',
  'scripts/scene-admin.mjs',
  'scripts/lib/websearch.mjs',
  'scripts/lib/window-fetch.mjs',
  'scripts/lib/cold-store.mjs',
  'scripts/lib/compose-reply.mjs',
  'scripts/lib/cross-check.mjs',
  'scripts/lib/interact.mjs',
  'scripts/lib/interact-send.mjs',
  'scripts/lib/limits.mjs',
  'scripts/lib/llm.mjs',
  'scripts/lib/mod-seen.mjs',
  'scripts/lib/notify.mjs',
  // ★ 2026-12-04：通知落库（修「通知通道 100% 漏报」）——collect.mjs / watch.mjs 都 import 它
  'scripts/lib/notify-store.mjs',
  'scripts/lib/post-records.mjs',
  'scripts/lib/praise-send.mjs',
  'scripts/lib/praise-store.mjs',
  'scripts/lib/praise.mjs',
  'scripts/lib/paths.mjs',
  'scripts/lib/qa-health.mjs',
  'scripts/lib/qa-junk.mjs',
  'scripts/lib/qa-vector.mjs',
  'scripts/lib/qa.mjs',
  'scripts/lib/qa-entry.mjs',
  'scripts/lib/qa-merge.mjs',
  'scripts/lib/qa-split.mjs',
  'scripts/lib/qa-github.mjs',
  'scripts/lib/qa-materials.mjs',
  'scripts/lib/remove-post.mjs',
  'scripts/lib/replier.mjs',
  'scripts/lib/reply-nested.mjs',
  'scripts/lib/report.mjs',
  'scripts/lib/signature.mjs',
  'scripts/lib/single-instance.mjs',
  'scripts/lib/state.mjs',
  'scripts/lib/summarize.mjs',
  'scripts/lib/summon-send.mjs',
  'scripts/lib/summon.mjs',
  'scripts/lib/taptap-api.mjs',
  'scripts/lib/thread-context.mjs',
  'scripts/lib/usage.mjs',
  'scripts/lib/util.mjs',
  'scripts/lib/variants.mjs',
  'scripts/lib/waf-unlock.mjs',
  'scripts/lib/watch-queue.mjs',
  // 图片识别流水线 v1.4.0（S1–S6）
  // 图片识别：识别能力是独立 skill（image-recognition-ai-ocr），本 skill 只留业务薄壳
  'scripts/lib/image-recognition.mjs',
  'scripts/lib/semantic-gate.mjs',
  'scripts/lib/facts.mjs',
  'scripts/lib/plugins.mjs',
  'scripts/plugins/image.mjs',
  'scripts/test-semantic-gate.mjs',
  'scripts/test-inspect-send.mjs',
  'scripts/test-inspect-samples.mjs',
  'scripts/lib/govern.mjs',
  'scripts/lib/verify.mjs',
  'scripts/lib/retrieve.mjs',
  'scripts/lib/bm25.mjs',
  'scripts/lib/hybrid.mjs',
  'scripts/lib/rerank.mjs',
  'scripts/lib/intent.mjs',
  'scripts/lib/ingest.mjs',
  'scripts/lib/embed.mjs',
  'scripts/lib/assemble.mjs',
  'scripts/lib/eval.mjs',
  'scripts/lib/trace.mjs',
  'scripts/lib/daily-report.mjs',
  'scripts/lib/abstain.mjs',
  'scripts/lib/qa-dedup.mjs',
  'scripts/lib/qa-govern.mjs',
  'scripts/lib/facts-expand.mjs',
  'scripts/lib/decision.mjs',
  'scripts/lib/eval-harvest.mjs',
  'scripts/lib/readiness.mjs',
  'scripts/lib/exec-queue.mjs',
  'scripts/lib/send-layer.mjs',
  'scripts/lib/plugin-runner.mjs',
  'scripts/lib/worker-pool.mjs',
  'scripts/lib/multi-queue.mjs',
  'scripts/lib/inspect-send.mjs',
  'scripts/lib/inspect-samples.mjs',
  'scripts/workers/send-worker.mjs',
  'scripts/plugins/comfort.mjs',
  'scripts/plugins/share.mjs',
  'scripts/plugins/praise.mjs',
  'scripts/plugins/interact.mjs',
  'scripts/test-exec-queue.mjs',
  'scripts/test-send-layer.mjs',
  'scripts/test-plugin-comfort.mjs',
  'scripts/test-plugin-channels.mjs',
  'scripts/test-worker-pool.mjs',
  'scripts/test-llm-quota.mjs',
  'scripts/test-eval-weekly.mjs',
  'scripts/test-ingest-sources.mjs',
  'scripts/lib/ingest-sources.mjs',
  'scripts/plugins/ingest.mjs',
  'scripts/plugins/weekly.mjs',
  'scripts/plugins/comment.mjs',
  'scripts/plugins/review.mjs',
  'scripts/lib/weekly-report.mjs',
  'scripts/report-weekly.mjs',
  'scripts/review-analyze.mjs',
  'scripts/test-plugin-tasks.mjs',
  'scripts/test-mention-dedup.mjs',
  'scripts/test-taptap-cli.mjs',
  'scripts/lib/taptap-cli.mjs',
  'scripts/lib/thread-source.mjs',
  'scripts/test-thread-source.mjs',
  'scripts/test-config.mjs',
  'scripts/lib/config.mjs',
  'scripts/config/schema.json',
  'docs/config-reference.md',
  'docs/install.md',
  'docs/install-requirements.md',
  'docs/install-services.md',
  'docs/install-troubleshooting.md',
  'scripts/config-doc.mjs',
  'scripts/test-perf.mjs',
  'scripts/lib/perf.mjs',
  'scripts/report-perf.mjs',
  'scripts/test-rate-adapt.mjs',
  'scripts/lib/rate-adapt.mjs',
  'scripts/test-multi-queue.mjs',
  'scripts/test-sent-comment-ids.mjs',
  'scripts/test-mention-node.mjs',
  'scripts/test-reply-to.mjs',
  'scripts/test-revisit.mjs',
  'scripts/lib/revisit.mjs',
  'scripts/test-core-send-layer.mjs',
  'scripts/eval-harvest.mjs',
  'scripts/facts-expand.mjs',
  'scripts/test-facts-expand.mjs',
  'scripts/test-decision.mjs',
  'scripts/test-cli-args.mjs',
  'scripts/test-eval-harvest.mjs',
  'scripts/test-readiness.mjs',
  'scripts/test-state-prune.mjs',
  'scripts/test-docs-links.mjs',
  'references/install-guide.md',
  'references/历史/skill-full.md',
  'scripts/report-daily.mjs',
  'scripts/test-abstain.mjs',
  'scripts/test-qa-govern.mjs',
  'scripts/eval.mjs',
  'scripts/inspect-accuracy.mjs',
  'scripts/test-embed.mjs',
  'scripts/test-assemble.mjs',
  'scripts/test-eval.mjs',
  'scripts/test-llm-health.mjs',
  'scripts/test-trace.mjs',
  'scripts/test-daily-report.mjs',
  'assets/eval-set.json',
  'references/entity-eval.md',
  'scripts/ingest.mjs',
  'scripts/test-intent.mjs',
  'scripts/test-ingest.mjs',
  'scripts/test-hybrid.mjs',
  'scripts/test-rerank.mjs',
  'scripts/lib/confidence.mjs',
  'scripts/lib/feedback.mjs',
  'scripts/test-retrieve.mjs',
  'scripts/test-confidence.mjs',
  'scripts/test-facts.mjs',
  'scripts/test-plugins.mjs',
  'scripts/test-govern.mjs',
  'scripts/test-verify.mjs',
  'scripts/rerank_server.py',
  'scripts/test-image-gate.mjs',
  'scripts/test-ocr-bridge.mjs',
  'scripts/test-vision-channel.mjs',
  'scripts/test-image-pipeline.mjs',
  'scripts/test-features.mjs',
  // ★ 2026-12-02 移除：识图 skill 走**独立仓库**（WangXZo/image-recognition-ai-ocr），
  //   不再随本仓库分发。原来这里有 21 条 `skills/image-recognition-ai-ocr/*`，
  //   是「真源 + 独立仓库两个分发口」时期的遗留；大哥已确认只保留独立仓库。
  //   留着它的代价：publish-repo 会去读一个**本就不该存在**的 skill 内副本，
  //   缺了只打「跳过」不报错 → 长期没人发现；而《人工命令说明》的 OCR 启动命令
  //   也跟着指向那个副本 → 8791 长期从「发布副本」启动（执行目录非预期）。
  // PVZ2 专用模板库（留本 skill，运行时传给识图 skill）
  'assets/game-features/features.json',
  'assets/game-features/templates/diamond.png',
  'assets/game-features/templates/tile_turnip_burst.png',
  'assets/game-features/templates/tile_turnip_card.png',
  'assets/game-features/templates/zixuan_item.png',
  'assets/game-features/templates/zixuan_select.png',
  'references/image-recognition.md',
  'references/confidence.md',
  'references/retrieval.md',
  'references/context-verify.md',
  'references/tone-guidelines.md',
  'docs/历史/图片识别-调研报告-20261116.md',
  'docs/历史/图片识别-技术设计稿-20261116.md',
  'docs/evidence/06-图片取图schema实测-20261116.md',
  // 该文档里引用的截图（2026-12-03 死链扫描发现：不带图 → 文档里是死链）
  'docs/evidence/实测样本-活动页面-20261116.jpg',
  // 发布前死链扫描（2026-12-03 新增，已接进 npm test）
  'scripts/test-dead-links.mjs',
  // 发布产物的引用审计（2026-12-03 新增：绝对路径 / 私有引用 / 命令引用 / 真值 / 脱敏依赖）
  'scripts/test-publish-refs.mjs',
  // 喊我们的 sure/unsure 分档与语气提示（2026-12-04 新增，已接进 npm test）
  'scripts/test-summon-tone.mjs',
  // 通知通道健康度（2026-12-04 新增：修「通知漏报恒 100%」，已接进 npm test）
  'scripts/test-notify-health.mjs',
  // 计划任务注册操作手册（2026-12-04：协作方要能自己注册合并任务 → 必须随包发布）
  '计划任务注册操作手册.md',
  // 无 shell 定位命令行工具入口（消除 DEP0190，2026-12-03 新增）
  'scripts/lib/cli-entry.mjs',
  // v1.3.4 评价接口 + 队列语义守卫（此前漏列，补齐保证仓库代码完整：taptap-api 依赖 review/text）
  'scripts/lib/review.mjs',
  'scripts/lib/review-guard.mjs',
  'scripts/lib/text.mjs',
  'scripts/review-watch.mjs',
  'scripts/test-review-api.mjs',
  'scripts/test-review-watch.mjs',
  'scripts/test-watch-semantics.mjs',
  'references/review-api.md',
  'docs/历史/方案-评价自动值守.md',
  'docs/历史/方案-初版-20261026.md',
  'references/api.md',
  'references/admin.md',
  'references/emojis.md',
  'references/mod-task.md',
  'references/ops.md',
  'references/praise.md',
  'references/question-detect.md',
  'references/selectors.md',
  'references/summon.md',
  'docs/历史/方案.md',
  'docs/github-survey.md',
  // ★ 2026-11-30 独立质检补齐（v6 整改新增的模块 —— 漏了会让人 clone 下来直接崩）：
  //   这 9 个 lib 模块都被生产代码 import，漏发 = ERR_MODULE_NOT_FOUND = 整个 skill 起不来
  //   （collect.mjs → self-heal/post-stop/post-delta/lib-lookup/inspect-report；
  //     http.mjs → feed-cli；replier/reply-nested → channel）
  'scripts/lib/self-heal.mjs',
  'scripts/lib/post-stop.mjs',
  'scripts/lib/post-delta.mjs',
  'scripts/lib/human-owned.mjs',
  'scripts/lib/lib-lookup.mjs',
  'scripts/lib/self-correct.mjs',
  'scripts/lib/inspect-report.mjs',
  'scripts/lib/feed-cli.mjs',
  'scripts/lib/channel.mjs',
  // ★ 2026-12-08 v8 阶段 1（N-1 兜底）：发送后回查新发 id —— 三个 send 都 import 它，漏发 = 起不来
  'scripts/lib/sent-id-probe.mjs',
  // ★ 2026-12-08 v8 阶段 2（V8-1）：玩家纠正更新答疑库 + 置信度
  'scripts/lib/qa-correct.mjs',
  // 巡检触发的执行渠道（漏发 = 触发无人执行，静默失效）
  'scripts/plugins/inspect.mjs',
  'scripts/test-qa-correct.mjs',
  // ★ 2026-12-08 v8 阶段 2（V8-3）：「新的」判定（通知 ∪ 呼喊 + 时间边界）
  'scripts/lib/is-new.mjs',
  'scripts/test-is-new.mjs',
  // ★ 2026-12-08 v8 阶段 2（V8-6）：kind 表三处一致
  'scripts/test-kind-table.mjs',
  // ★ 2026-12-08 v8 阶段 2（V8-5）：插件四通道接 CLI
  'scripts/test-plugin-cli.mjs',
  // ★ 2026-12-08 v8 阶段 2（V8-7）：TapTap-AI 第二取数源
  'scripts/lib/taptap-ai.mjs',
  'scripts/test-taptap-ai.mjs',
  'scripts/test-expected-count.mjs', // 2026-12-10 解析延拓（期望回复条数）回归
  'scripts/README.md', // 脚本分类索引（168 个脚本 + 改判定前必看速查）；大哥 2026-12-10 定「发吧」
  'scripts/test-paths-env.mjs', // 路径配置注入环境变量（config.paths → OPENCLI_MAIN / DSH_* 等）
  // ★ 2026-12-08 阶段 3（P1-13）：日志自己写盘
  'scripts/lib/log-sink.mjs',
  'scripts/test-log-sink.mjs',
  // ★ 2026-12-08 阶段 3（P1-8）：T1「零变化就跳过」判据回归
  'scripts/test-comment-count.mjs',
  // ★ 2026-12-08 阶段 3（P2-9 / P2-11）：旧块过全闸 + 无死字段/死导入
  'scripts/test-post-gates.mjs',
  // ★ 2026-12-08 阶段 3（P1-7）：wrongIgnored 判过就销账、且不永久屏蔽
  'scripts/test-wrong-ignored.mjs',
  // ★ 2026-12-08 阶段 3（P2-6 / P2-7）：降级层可观测性
  'scripts/test-tier-observability.mjs',
  // ★ 2026-12-09（大哥口径）：评论级精准识图
  'scripts/test-comment-image.mjs',
  // ★ 2026-12-09（大哥三条口径）：征集帖判定 + 帖子上下文 + 样本不截断
  'scripts/lib/collect-post.mjs',
  'scripts/test-collect-post.mjs',
  // ★ 2026-12-09（父链上下文 C 全用）
  'scripts/test-thread-parents.mjs',
  // ★ 2026-12-09（大哥口径：识别自己只用严格判据，三道或关系）
  'scripts/test-self-identify.mjs',
  // ★ 2026-12-09（同玩家同父级连发 → 合并回一条）
  'scripts/test-merge-followups.mjs',
  // ★ 2026-12-09：本地干跑采样工具（翻历史帖 → 判定 → 出待标注 CSV，**不发送**）
  'scripts/inspect-dryrun.mjs',
  // v6 整改的新回归用例 + 审计脚本（不发布 = clone 后 CI 跑不到这些用例）
  'scripts/test-self-heal.mjs',
  'scripts/test-interact-loop.mjs',
  'scripts/test-state-concurrency.mjs',
  'scripts/test-channel-priority.mjs',
  'scripts/test-d2-readiness.mjs',
  'scripts/test-feed-cli-priority.mjs',
  'scripts/test-no-spontaneous-reply.mjs',
  'scripts/test-qa-merge-schedule.mjs',
  'scripts/test-qa-superseded.mjs',
  'scripts/test-feed-cli-shape.mjs',
  'scripts/test-publish-deps.mjs',
  'scripts/audit-real.mjs',
  // ★ 2026-12-07 v8 阶段 1（S1~S5）：去环三道 + 写键回归（不发布 = clone 后 CI 跑不到）
  'scripts/test-decycle-s1-s5.mjs',
  // ★ 2026-11-30：测试 runner + 发布依赖自检 + lead 新增的 CLI 形状用例
  'scripts/run-all-tests.mjs',
  'scripts/test-publish-deps.mjs',
  'scripts/test-feed-cli-shape.mjs',
  'docs/evidence/01-facts.md',
  '人工命令说明.md',
];

/** 脱敏：保留首尾各 1~3 位，中间用 * 补到 8 位（保留 ≤50%） */
export function maskValue(s) {
  const str = String(s ?? '');
  if (!str) return '';
  const len = [...str].length;
  if (len === 1) return '*'.repeat(8);
  if (len <= 5) return [...str][0] + '*'.repeat(6) + [...str][len - 1];
  const keep = len >= 6 ? 2 : 1;
  const head = [...str].slice(0, keep).join('');
  const tail = [...str].slice(-keep).join('');
  return head + '*'.repeat(Math.max(1, 8 - keep * 2)) + tail;
}

/**
 * 助手别称（**不是隐私**，用户 2026-11-05 确认）
 *
 * 这些是我们自己助手的昵称，公开写在代码和文档里，玩家喊我们时也要认。
 * 所以它们**不当敏感串扫**，也不脱敏 —— 只有真正的个人隐私（uid / 队友 uid / 真实好友码）才拦。
 */
const PUBLIC_ALIASES = ['大肥鱼', '肥鱼', '鱼八股', '吃白米饭的'];

/**
 * 公开账号昵称（**不是个人隐私**）—— 官方版主号 / 机构号
 *
 * 为什么单独列：答疑库会把「提问者昵称」抽成敏感串去扫全仓库，
 * 而官方号也会在论坛提问（例：官方号发活动帖 → 沉淀时记了它的 author），
 * 于是它被当成「玩家昵称」扫到 → 产出的文档/测试里一提它就报真值。
 *
 * 但它和玩家昵称不同：**社区里人人可见、是机构身份的公开名称**，
 * 写进代码与文档只是事实描述，不构成个人隐私（同 PUBLIC_ALIASES 的道理）。
 * 所以这份名单只做「不扫描」，不做「脱敏」。
 */
const PUBLIC_ACCOUNTS = ['拓维游戏'];

/**
 * 2026-12-18：与通用词撞车的玩家昵称 —— **字段照常遮**，但不拿去扫全库。
 *
 * 这两个名字都真实出现在答疑库的 `author:` 里（会被 maskQa 正常遮罩），
 * 但同时又是普通词汇，若当敏感串扫全仓库会误报：
 *   · 「空闲」     —— docs/install.md 的「磁盘 ≥ 2 GB 空闲」
 *   · 「我的世界」 —— 另一条答疑正文里的游戏名（Minecraft）
 * 误报会拦住整个发布。所以把它们排除出「全库敏感串」，字段行仍然遮。
 */
const COMMON_WORD_NICKNAMES = ['空闲', '我的世界'];

/**
 * 路径占位符（★ 2026-12-10 大哥：「代码里不要拿占位符当路径值，要赋给变量，变量名一看就懂」）
 *
 * 这些**只在「生成给外人看的文档/示例配置」时**作为替换文本使用，**从不被当成真实路径去访问**。
 * 集中定义在这里，改措辞只改一处；代码里看到 `PH_USER` / `PH_DRIVE` 就知道是干什么的，
 * 不会像散落的 `'<你>'` 那样看不出意图。
 */
const PH_USER = '<你>'; // 用户名段（C:\Users\<你>\...）
const PH_DRIVE = '<盘符>'; // 盘符段（<盘符>:\work\...）
const PH_MODEL_DIR = '<你的模型目录>'; // 重排模型目录
const PH_LOCAL_PATH = '<你的本机路径>'; // 其它本机路径

/** 生成发布用的示例配置（scripts/config.example.json；真实 config.json 不发布） */
async function buildMaskedConfig() {
  const cfg = JSON.parse(await readFile(join(SKILL, 'scripts/config.json'), 'utf8'));
  // 示例配置必须留空让使用者填自己的；不要把脱敏后的半截 ID 当模板发出去
  cfg.myUserId = '';
  if (cfg.myUserName) delete cfg.myUserName; // 旧版本残留字段（有就删）
  if (cfg.teamUserIds) cfg.teamUserIds = [];
  if (cfg.summon?.aliases?.length) {
    // 助手别称保持原样（公开称呼），其它马甲照常脱敏
    cfg.summon.aliases = cfg.summon.aliases.map((a) =>
      PUBLIC_ALIASES.includes(a) ? a : maskValue(a)
    );
  }

  // ★★ 2026-12-09：**本机绝对路径也要脱敏**
  //   实测：`rerank.modelDir` 发布出去是 `E:\Ollama\models\bge-reranker-v2-m3` ——
  //   别人机器上根本没这个盘 → 默认配置直接不可用；而且暴露了本机目录结构。
  //   规则：`X:\...` / `X:/...` 开头的路径串 → 换成占位符（**保留结构、保留字段**，
  //   别人照着填自己的即可，符合「是脱敏不是移除」的既定原则）。
  const LOCAL_PATH_RE = /[A-Za-z]:[\\/][^\s"'；，,）)]*/g;
  const PLACEHOLDER = (m) => (/bge-reranker/i.test(m) ? `${PH_MODEL_DIR}/bge-reranker-v2-m3` : PH_LOCAL_PATH);
  const maskPathsDeep = (v) => {
    if (typeof v === 'string') return v.replace(LOCAL_PATH_RE, PLACEHOLDER);
    if (Array.isArray(v)) return v.map(maskPathsDeep);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[k] = maskPathsDeep(x);
      return o;
    }
    return v;
  };
  return maskPathsDeep(cfg);
}

/** 答疑库文件（脱敏后单独写，不走普通复制） */
const QA_FILE = 'qa/答疑库.md';
/** 事实核验记录（脱敏后单独写） */
const EVIDENCE_FILE = 'docs/evidence/01-facts.md';

/**
 * 这个昵称有没有隐私价值？
 *
 * 「摘自」行里会混进一些**没信息量**的名字：`123`、`我`、`A`……
 * 它们当敏感串去扫全仓库 → 每个文件都命中（谁还没写过「我」字）→ 扫描直接不可用。
 * 判断标准：**至少 2 个汉字**（昵称基本都是中文；`123`/`abc` 这种不算个人标识）。
 */
function meaningfulName(name) {
  const s = String(name || '').trim();
  if (!s) return false;
  const cjk = (s.match(/[\u4e00-\u9fa5]/g) || []).length;
  return cjk >= 2;
}

/**
 * 答疑库脱敏（用户 2026-11-05：答疑库**恢复随仓库分发**，但必须脱敏）
 *
 * 只遮罩四类东西，答案本身要保留可读性：
 *   ① `- 摘自：玩家昵称（徽章）` → 昵称遮罩，徽章保留
 *   ② 真实好友码（and/ios + 8 位）
 *   ③ 天宫码（JFA + 7 位）—— 是具体玩家的码，不该进公开仓库
 *   ④ **正文里**出现的同一个真实昵称 → 一并遮（否则从正文漏出去）
 *
 * ⚠️ 2026-12-15（大哥：「不能全文替换，需要防止昵称攻击污染正文」）：
 *    **删掉了原来的「正文全文替换」**（`out.split(name).join(maskValue(name))`）。
 *
 *    为什么必须删：昵称是**玩家可控输入**。有人把昵称注册成「冰车」「💎」「在吗」，
 *    全文替换就会把整篇答案改写 —— 这不是脱敏，是把内容交给陌生人。
 *    而且替换是有序的：遮完 A 可能改变 B 的匹配位置，越遮越乱。
 *
 *    实测依据（267 条答疑库全量扫描）：正文提到自己昵称的 **0 处**。
 *    也就是说这段代码**从来没有真正发挥过作用**，只留下风险。
 *
 *    现在的姿势：**正文一个字不动**；昵称仍进 `names`（敏感串名单）——
 *    万一将来正文真的写了真实昵称，**发布体检会当场拦下**（报错让人处置），
 *    而不是让脚本自作主张去改正文。
 *    没信息量的昵称（`123`、`我`）字段值照样遮，但不进名单 —— 否则全库误报。
 *
 * 不动的：`- 来源：https://...`（可追溯性，不是个人信息）、问题正文、答案正文、
 *        帖子标题里带的关卡号（公开内容）。
 *
 * @returns {{text:string, names:string[]}} names = 抽出来的真实昵称，供后面的扫描当敏感串
 */
export function maskQa(text) {
  const names = new Set();
  let out = String(text || '');

  // ①「- 摘自：昵称（徽章）」→ 昵称遮罩
  out = out.replace(/^(\s*-\s*摘自：)(.+)$/gm, (_m, prefix, rest) => {
    const mm = String(rest).match(/^(.+?)(（[^）]*）)?\s*$/);
    const name = String(mm ? mm[1] : rest).trim();
    const badge = mm && mm[2] ? mm[2] : '';
    if (!name) return prefix + rest;
    if (name.includes('*')) return prefix + rest; // 已经遮过 → 保持幂等，别二次遮
    if (/官方/.test(badge)) return prefix + rest; // 官方账号名（如「植物大战僵尸2（官方）」）公开，不遮不扫
    if (PUBLIC_ACCOUNTS.includes(name)) return prefix + rest; // 游戏公司官方账号（大哥 2026-12-15：保留）
    // ★ 2026-12-15（大哥：「对真实玩家昵称进行脱敏」）：
    //   `123` / `…………` 这类**也是真实玩家昵称**（实测 live 里确有其人），
    //   字段值本身照样遮；但**不进 names**（不进敏感串名单）——
    //   否则 `123`/`我` 会在全仓库正文里误伤一片，扫描直接不可用。
    //   两件事分开：字段要不要遮（隐私） ≠ 要不要拿去扫全库（误报率）。
    if (!meaningfulName(name)) return prefix + maskValue(name) + badge;
    names.add(name);
    return prefix + maskValue(name) + badge;
  });

  // ①-b **`author:` 字段**（2026-12-10 补，真实漏洞）
  //   live 运行时自动沉淀的新条目会在 frontmatter 写 `author: 真实玩家昵称`
  //   （旧的 189 条都没有这个字段 → 一直没暴露；live 已长到 211 条、23 个带昵称）。
  //   跟「摘自」同等处理：遮罩 + 把昵称记进 names（这样正文里同名也会被 ④ 遮掉）。
  out = out.replace(/^(author:\s*)(.+)$/gm, (_m, prefix, rest) => {
    const name = String(rest).trim();
    if (!name) return prefix + rest;
    if (name.includes('*')) return prefix + rest; // 已遮过 → 幂等
    if (PUBLIC_ACCOUNTS.includes(name)) return prefix + rest; // 游戏公司官方账号：保留，不当玩家昵称遮
    // 同上：字段值一律遮；只是不进 names（避免 `123`/`我` 在全库正文误伤）
    if (!meaningfulName(name)) return prefix + maskValue(name);
    names.add(name);
    return prefix + maskValue(name);
  });

  // ①-c **`signature:` 行直接删掉**（2026-12-16，真实漏洞）
  //   live 自动沉淀的条目会写 `signature: 真实玩家昵称`（答案原作者的署名）。
  //   这是**内部溯源字段**，对读者没有意义，而且它会绕过 ①-b：
  //   实测 `q-妙趣横生.md` → `author` 已遮成 `靳******年`，`signature` 却还是原样。
  //   处理方式与 `lib/qa-github.mjs` 的 `writeEntry` 对齐：**整行去掉**。
  out = out.replace(/^signature:[^\r\n]*\r?\n/gm, '');

  // ② 好友码 / ③ 天宫码 → 统一遮罩
  out = out.replace(/\b(?:and|ios)[A-Za-z0-9]{8}\b/g, (m) => maskValue(m));
  out = out.replace(/\bJFA[A-Za-z0-9]{7}\b/g, (m) => maskValue(m));

  // ④ **不再做正文全文替换**（2026-12-15，大哥：防止昵称攻击污染正文）
  //   `names` 照旧返回 → 由 `scanPersonal` 当敏感串扫全仓库：
  //   正文真写到真实昵称时**拦下来报错**，不自动改写。宁可发布失败，也不能被昵称改写内容。

  return { text: out, names: [...names] };
}

/**
 * 事实核验记录脱敏（docs/evidence/01-facts.md，用户 2026-11-05）
 *
 * 那份文档是「可行性」的一手证据（官方 CLI 只读、1557 条接口路径逆向、实测结论），
 * 要**完整**进仓库。只遮三类，接口路径 / 命令 / 结论一个字不动：
 *   ① 本机路径里的 Windows 用户名   C:\Users\<用户名>\ → C:\Users\Wa****Z\
 *   ② 真实好友码 / 天宫码
 *   ③ @ 提及的玩家昵称
 *   ④ 传进来的敏感串（我的 uid / 队友 uid / 答疑库里抽出的玩家昵称）—— **精确遮，不误伤帖子 id**
 *
 * 帖子 id / 评论 id **不遮** —— 那是平台公开内容，遮了反而失去证据价值。
 *
 * @param {string} text
 * @param {{secrets?:string[]}} [opt]
 */
/**
 * 本机盘符路径 → 占位符（**保留路径结构**，只换盘符/用户名段）
 *
 * ★★ 2026-12-09：文档里大量「实测输出示例」带本机盘符（`<盘符>:\Ollama\...`、
 *   `<盘符>:\Users\<你>\.taptap-cli\...`）。逐个手改会漏（实测 35 处），
 *   所以在**发布复制时统一脱敏** —— 保留结构，别人照着填自己的即可。
 */
export function maskLocalPaths(text) {
  let out = String(text || '');
  // ① 用户名段 → **占位符 `<你>`**（不是遮罩）
  //   ★ 2026-12-10（大哥）：「应使用对应变量/或对应路径功能命名，因为别人路径一定不一样」
  //     —— 示例路径的价值在于「别人照抄时知道该替换哪一段」。遮成 `Wa****XZ` 既用不了、
  //     也看不出该填什么；换成 `<你>` 才是可移植的写法。
  //     已经是占位符的（`<你>` / `%USERPROFILE%` / `$HOME` / `${HOME}`）原样保留，别二次处理。
  out = out.replace(/([A-Za-z]:\\Users\\)([^\\\s`"']+)/g, (m, prefix, user) =>
    /^(Public|Default|All Users|Default User)$/i.test(user) || /[<>{}%$]/.test(user) ? m : prefix + PH_USER
  );
  // ② 盘符段 → `<盘符>:`（后面跟常见根目录才换，避免误伤正文里的 `C:` 之类）
  //   ⚠️ 必须兼容**双反斜杠**：文档里的实测输出常写成 JSON 转义形态（`E:\\Ollama\\...`），
  //      只匹配单反斜杠会漏掉一大批（实测第一版就漏了）。
  const ROOTS = 'Users|npm-global|Program|Windows|Ollama|work|tmp|Temp|nvm4w|Python|Test_work';
  out = out.replace(
    new RegExp(`([A-Za-z]):(\\\\+)(?=(?:${ROOTS})(?:\\\\+|$|[\\\\]))`, 'g'),
    (m, drive, slashes) => `${PH_DRIVE}:${slashes}`
  );
  out = out.replace(new RegExp(`([A-Za-z]):(\\/+)(?=(?:${ROOTS})(?:\\/+|$|[/]))`, 'g'), (m, drive, slashes) => `${PH_DRIVE}:${slashes}`);
  return out;
}

export function maskEvidence(text, { secrets = [] } = {}) {
  let out = String(text || '');
  // ① 本机路径里的用户名（系统账户不遮）
  out = out.replace(/([A-Za-z]:\\Users\\)([^\\\s`"']+)/g, (m, prefix, user) =>
    /^(Public|Default|All Users|Default User)$/i.test(user) ? m : prefix + maskValue(user)
  );
  // ② 好友码 / 天宫码
  out = out.replace(/\b(?:and|ios)[A-Za-z0-9]{8}\b/g, (m) => maskValue(m));
  out = out.replace(/\bJFA[A-Za-z0-9]{7}\b/g, (m) => maskValue(m));
  // ③ @昵称（@taptap / @here 这类非人名不遮；遇到路径分隔符就截断，别把 npm 路径当昵称）
  out = out.replace(/([@＠])([^\s，,。:：()（）\[\]{}"'\\/]{2,20})/g, (m, at, name) =>
    /^(taptap|here|all|everyone)$/i.test(name) ? m : at + maskValue(name)
  );
  // ④ 指定敏感串（我的 uid / 队友 uid / 答疑库里抽出的昵称）—— 精确替换，不误伤帖子 id
  for (const s of secrets) {
    const v = String(s || '');
    if (v.length < 2) continue;
    if (out.includes(v)) out = out.split(v).join(maskValue(v));
  }

  // ⑤ 本机盘符路径 —— **不在这里改**（2026-12-09 试过，回滚了）
  //   原因：`E:\Ollama\...` 这类**盘符+目录结构本身不是隐私**（别人看了也不吃亏），
  //   而把它遮成 `<盘符>:` 会破坏既有约定（测试明确要求「npm 全局路径不动」「系统账户 Public 不动」）。
  //   真正的本机路径修复放在两处源头：① `config.json` 脱敏（见 buildMaskedConfig 的 deep mask）
  //   ② schema 默认值不再写死本机路径（`rerank.modelDir` 已改空）。
  return out;
}

/**
 * 覆盖度校验：skill 里有、但发布清单里没列的文件
 *
 * 为什么需要：DEFAULT_FILES 是**手写白名单** —— 新增脚本忘了加进去，
 * 仓库里就会少一个文件，而发布过程不会报错（就是「多版本并存」的老毛病）。
 * 2026-11-05 真踩到一次：`test-publish-mask.mjs` 漏了，直到三方比对才发现。
 */
async function findUnlisted(files) {
  const { readdir } = await import('node:fs/promises');
  const { sep } = await import('node:path');
  const listed = new Set(files);
  const SPECIAL = new Set(['scripts/config.json', QA_FILE, EVIDENCE_FILE]); // 单独脱敏写入
  const SKIP_DIRS = new Set(['data', 'reports', 'qa', 'logs', 'node_modules', '.git']);
  // 本机运行时产物 / 不该分发的东西（存在但不必进仓库）
  const SKIP_FILES = new Set([
    'scripts/node-path.txt', // 写入本机 node 路径，换机器就失效
    'scripts/config.local.json', // 个人配置覆盖，本来就该私藏
  ]);
  const missing = [];
  const walk = async (dir) => {
    let entries = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        await walk(p);
        continue;
      }
      const rel = relative(SKILL, p).split(sep).join('/');
      if (!/\.(mjs|md|json|ps1|cmd|txt)$/i.test(rel)) continue;
      // ★ 2026-11-30：本机临时探针（probe-*.mjs）不进仓库，也不该报警
      if (/^probe-[^/]*\.mjs$/i.test(rel)) continue;
      if (listed.has(rel) || SPECIAL.has(rel) || SKIP_FILES.has(rel)) continue;
      missing.push(rel);
    }
  };
  await walk(SKILL);
  return missing.sort();
}

/**
 * ★ 发布产物的**依赖完整性**校验（2026-11-30 独立质检新增）
 *
 * 为什么必须有：DEFAULT_FILES 是**手写白名单**。漏发一个「被生产代码 import 的模块」→
 *   发布物在别人机器上 import 就炸（ERR_MODULE_NOT_FOUND）→ **整个 skill 起不来**，
 *   而发布过程**不会报错**（体检①只是 ⚠️ 警告，CI 照样绿灯）。
 *
 * 实测踩到过：v6 整改新增了 9 个 lib 模块（self-heal / post-stop / post-delta /
 *   human-owned / lib-lookup / self-correct / inspect-report / feed-cli / channel），
 *   全都没进白名单 → collect.mjs、http.mjs、replier.mjs、reply-nested.mjs 全都 import 不着。
 *
 * 这里改成**硬闸**：缺依赖 → 退出码非 0 → CI 的 privacy job 会红。
 *
 * @param {string[]} files 发布清单
 * @returns {Promise<Array<{dep:string, users:string[]}>>}
 */
export async function findBrokenPublishDeps(files) {
  const listed = new Set(files);
  const broken = new Map();
  for (const f of files) {
    if (!f.endsWith('.mjs')) continue;
    const src = join(SKILL, f);
    let text;
    try {
      text = await readFile(src, 'utf8');
    } catch {
      continue; // 源文件不存在 → 复制阶段会跳过，不算依赖问题
    }
    // 静态 import + 动态 import() 的相对路径
    const specs = [
      ...text.matchAll(/(?:^|\n)\s*import\s[^;]*?from\s*['"](\.[^'"]+)['"]/g),
      ...text.matchAll(/import\(\s*['"](\.[^'"]+)['"]\s*\)/g),
    ].map((m) => m[1]);
    for (const spec of specs) {
      const target = relative(SKILL, join(dirname(src), spec)).split(/[\\/]/).join('/');
      // 目标不在磁盘上（.json/.css 之类由别处提供）→ 不管
      try {
        const st = await stat(join(SKILL, target));
        if (!st.isFile()) continue;
      } catch {
        continue;
      }
      if (listed.has(target)) continue;
      if (!broken.has(target)) broken.set(target, new Set());
      broken.get(target).add(f);
    }
  }
  return [...broken.entries()].map(([dep, users]) => ({ dep, users: [...users] }));
}

/**
 * 收集「真实好友码」—— 从运行数据里抽，不靠猜
 *
 * 为什么这样做：好友码是**玩家个人数据**（用户 2026-10-30：「好友码，也脱敏」），
 * 但文档里必须举例说明码长什么样。所以文档里一律写 `andABCDEFGH` 这种掩码，
 * 这里把**真实出现过的码**当敏感串来扫 —— 一旦有人在文档里贴了真码，发布当场被拦下。
 */
async function collectRealCodes() {
  const codes = new Set();
  const add = (s) => {
    const v = String(s || '').trim();
    if (v.length >= 6) codes.add(v);
  };
  // ① 管理任务记账里的 inviteCode
  try {
    const st = JSON.parse(await readFile(join(SKILL, 'data/mod-state.json'), 'utf8'));
    for (const p of Object.values(st.posts || {})) add(p?.modTask?.inviteCode);
  } catch {}
  // ② 已移除清单缓存里的正文（含正文里抽出来的码）
  try {
    const cache = JSON.parse(await readFile(join(SKILL, 'data/removed-codes.json'), 'utf8'));
    for (const body of Object.values(cache.body || {})) {
      for (const m of String(body).matchAll(/[A-Za-z][A-Za-z0-9]{5,19}/g)) {
        const t = m[0];
        if (t.length < 6) continue;
        if (!/[0-9]/.test(t) && !/[A-Z]/.test(t)) continue;
        if (/^(taptap|android|iphone|moment|comment|https|www)$/i.test(t)) continue;
        add(t);
      }
    }
  } catch {}
  return [...codes];
}

/** 扫一遍个人信息（真值不该出现在发布目录里） */
async function scanPersonal(dir, secrets) {
  const hits = [];
  // 这些目录是运行时产物 / 被 .gitignore 忽略，不进版本库，不必扫
  const SKIP_DIRS = new Set(['.git', 'node_modules', 'data', 'reports', 'logs']);
  const walk = async (d) => {
    const { readdir } = await import('node:fs/promises');
    let entries = [];
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) {
        await walk(p);
        continue;
      }
      if (!/\.(mjs|js|json|md|ps1|cmd|txt)$/i.test(e.name)) continue;
      const text = await readFile(p, 'utf8').catch(() => '');
      for (const s of secrets) {
        if (!s) continue;
        if (text.includes(s)) hits.push({ file: relative(dir, p), secret: s });
      }
    }
  };
  await walk(dir);
  return hits;
}

/**
 * 剔除仓库里的旧内容（2026-11-26）
 *
 * 为什么要有：本脚本原来只「写」不「删」，于是 live 里删掉 / 改名 / 归档的东西
 *   会**永远**留在仓库里。2026-11-26 审计实测积了 12 个死文件：
 *     · 10 条已归档的答疑条目（live 已移到 qa/归档/，归档不进库）
 *     · qa/资料/doc-garden-camp.md（已被 doc-garden + doc-summer-camp 取代）
 *     · skills/baidu-websearch/（整个技能 live 里已不存在）
 *
 * 范围刻意收窄 —— 只清「发布时本来就是整体镜像」的地方：
 *   ① RETIRED_FILES：明确退役、仓库里必须删的文件
 *   ② MIRRORED_DIRS：仓库有、live 没有 → 删（live 是真源）
 *   ③ 仓库侧 `skills/` 整目录：**一次性清理**（本 skill 已不再随包分发任何子技能，
 *      见下方 ③ 的注释；识图 skill 走独立仓库 WangXZo/image-recognition-ai-ocr）
 *   白名单文件（DEFAULT_FILES）**不 prune** —— 从白名单去掉一个文件，
 *   不代表仓库里该删它（可能只是这台机器上暂时不想更新）。
 */
const MIRRORED_DIRS = ['qa/entries', 'qa/资料', 'qa/素材'];
/** 已退役：真源不再有这个文件，仓库里留着就是旧内容 */
const RETIRED_FILES = ['qa/答疑库.md'];

async function listDirSafe(dir) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function pruneStale() {
  const removed = [];

  // ① 退役文件
  for (const f of RETIRED_FILES) {
    const p = join(REPO, f);
    try {
      await stat(p);
      await rm(p, { force: true });
      removed.push(f);
    } catch {
      /* 本来就不在 */
    }
  }

  // ② 镜像目录：仓库有、live 没有 → 删
  for (const d of MIRRORED_DIRS) {
    const keep = new Set(
      (await listDirSafe(join(SKILL, d)))
        .filter((e) => e.isFile())
        .map((e) => e.name)
    );
    for (const e of await listDirSafe(join(REPO, d))) {
      if (!e.isFile() || keep.has(e.name)) continue;
      await rm(join(REPO, d, e.name), { force: true });
      removed.push(`${d}/${e.name}`);
    }
  }

  // ③ 随包分发的技能目录：**已停用（2026-12-02）**
  //
  //   原来这里读 skill 内的 `skills/` 子目录，把仓库里「多出来」的 skills/<name>/ 删掉。
  //   但识图 skill 已改为**只走独立仓库**（WangXZo/image-recognition-ai-ocr），
  //   skill 内不再有 `skills/` 副本 → 这段判断没有意义，而且会误导人以为
  //   「skill 根下应该有个 skills/」。
  //
  //   只保留一个**一次性清理**：仓库侧历史上发布过的 `repo/skills/` 还在，
  //   不删会一直跟着发布产物走。本 skill 不再分发任何子技能 → 整目录删除。
  const repoSkills = await listDirSafe(join(REPO, 'skills'));
  if (repoSkills.length) {
    await rm(join(REPO, 'skills'), { recursive: true, force: true });
    removed.push('skills/（整个目录：本 skill 不再随包分发子技能）');
  }

  if (removed.length) {
    console.log(`\n  剔除仓库旧内容 ${removed.length} 项：`);
    for (const r of removed) console.log(`   - ${r}`);
  } else {
    console.log('\n  仓库无旧内容需要剔除');
  }
  return removed;
}

/**
 * ★★ 2026-12-10（大哥）：「推送内容不对 —— `人工命令启动说明.md` 是改过名之前的旧文档」
 *
 * 实测产物里积了 6 个**旧路径 / 旧名**文件（live 和 mirror 里都不存在）：
 *   `人工命令启动说明.md`（改名前）
 *   `docs/方案.md`、`docs/方案-评价自动值守.md`、`docs/图片识别-*.md`（已移到 `docs/历史/`）
 *   `references/skill-full.md`（已移到 `references/历史/`）
 *
 * 根因：`pruneStale()` 范围**刻意收窄**（只清 qa 三个目录 + 一个退役文件），
 *   注释还明确写「白名单文件不 prune」→ 文件一旦改名/移动，旧路径就永远删不掉，
 *   于是产物里长期躺着一批 live 根本没有的残骸。
 *
 * ⇒ 改为**纯净构建**：产物里凡是不在「应发布集合」里的文件一律删。
 *   应发布集合 = DEFAULT_FILES ∪ qa 三目录（单独逐条生成）∪ 单独脱敏写入的文件。
 *   保留 `.git/`（版本库）不动。
 */
async function purgeUnlisted() {
  const allowed = new Set([...DEFAULT_FILES, 'scripts/config.example.json', EVIDENCE_FILE]);
  const prefixes = ['qa/entries/', 'qa/资料/', 'qa/素材/'];
  const purged = [];
  const walk = async (dir, rel = '') => {
    let ents = [];
    try {
      ents = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      if (relPath === '.git' || relPath.startsWith('.git/')) continue; // 版本库保留
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        await walk(abs, relPath);
        continue;
      }
      const ok = allowed.has(relPath) || prefixes.some((p) => relPath.startsWith(p));
      if (!ok) {
        await rm(abs, { force: true });
        purged.push(relPath);
      }
    }
  };
  await walk(REPO);
  return purged;
}

async function main() {
  const files = ONLY_FILES || DEFAULT_FILES;

  if (!CHECK_ONLY) {
    for (const f of files) {
      if (f === 'scripts/config.json') continue; // 单独处理（脱敏）
      if (f === QA_FILE) continue; // 单独处理（脱敏）
      if (f === EVIDENCE_FILE) continue; // 单独处理（脱敏）
      const src = join(SKILL, f);
      const dst = join(REPO, f);
      try {
        await mkdir(dirname(dst), { recursive: true }); // 新目录（如 assets/game-features）也要建，否则 copyFile 静默跳过
        // ★★ 2026-12-10（大哥）：**文档里的本机路径要占位化，别直接复制**。
        //   「别人路径一定不一样」→ 复制过去的 `<盘符>:\Users\<你>\...` 别人照抄必然失败。
        //   ⚠️ **只处理 .md**：代码文件（.mjs/.py）里的路径替换了会让人跑不了，
        //      那是「该改代码去动态取」，不是发布时偷偷改（如 lib/replier.mjs 已改为环境变量）。
        if (f.endsWith('.md')) {
          const raw = await readFile(src, 'utf8');
          const masked = maskLocalPaths(raw);
          if (masked !== raw) {
            await writeFile(dst, masked, 'utf8');
            console.log(`  写入 ${f}（本机盘符/用户名已占位化）`);
            continue;
          }
        }
        await copyFile(src, dst);
        console.log(`  复制 ${f}`);
      } catch (e) {
        console.log(`  跳过 ${f}（源文件不存在：${e.code || e.message}）`);
      }
    }
    // ★★ 2026-12-10（大哥）：「具体路径需要非发布文件，发布时给出示例配置文件」。
    //   原来写的是 `config.json` —— 别人 clone 下来直接看到一个**半脱敏的坏配置**
    //   （myUserId 是 `63****64`、模型目录是占位符）：跑不了，也不知道该改哪儿，
    //   还容易误以为「这仓库本身就带一个能用的配置」。
    //   ⇒ 改为写 **`config.example.json`**，真实 `config.json` **不发布**：
    //      · 别人 `cp scripts/config.example.json scripts/config.json` 再填自己的值
    //      · 或直接跑 `node scripts/install.mjs`（已支持「缺配置就生成默认的」）
    const cfg = await buildMaskedConfig();
    await mkdir(join(REPO, 'scripts'), { recursive: true });
    await writeFile(
      join(REPO, 'scripts/config.example.json'),
      JSON.stringify(cfg, null, 2) + '\n',
      'utf8'
    );
    console.log('  写入 scripts/config.example.json（**示例配置**；真实 config.json 不发布）');
    // 老版本曾在产物里写 config.json → 会误导后来者，主动剔掉
    try {
      await rm(join(REPO, 'scripts/config.json'), { force: true });
    } catch {
      /* 不存在就正常 */
    }
  }

  // 答疑库：只发「一条一文件」（qa/entries/），单文件形态**不再发布**（2026-11-26 大哥审计后定）
  //   为什么：`qa/答疑库.md` 是兼容回退，内容已落后真源 —— 实测单文件 197 条、entries 189 条，
  //   多出的 10 条是已归档的垃圾条目。继续发出去 = 仓库里两份不一致的库，协作者不知道信哪个。
  //   它留在 live 本地当回退即可，靠 RETIRED_FILES 把它从仓库里剔掉。
  let qaNames = [];

  // 条目目录（一条一文件形态）：逐个脱敏后写入
  // 为什么要单独处理：条目文件不进 DEFAULT_FILES 白名单（193 个文件，白名单会撑爆），
  //   但它们是答疑库的**新真源** —— 不发布的话，别人 clone 下来只有旧的单文件。
  let entryCount = 0;
  // ★ 2026-12-09：`--no-qa` 开关 —— **只发代码+文档，不发答疑库条目**。
  //   为什么需要：push-via-api 逐个文件上传，**中文文件名的条目会 EOF 失败**
  //   （实测 `q-有意思.md` / `q-这个蓝色瓶子从哪里获得.md` —— PowerShell 传中文参数的编码坑，
  //     发布文档里记过同类）。而答疑库条目有**独立同步通道**（`qa-merge` 的 github-main 写回），
  //   不该被每次「代码发布」拖住。
  if (!NO_QA && !CHECK_ONLY) {
    try {
      const { readdir } = await import('node:fs/promises');
      const srcDir = join(SKILL, 'qa', 'entries');
      const dstDir = join(REPO, 'qa', 'entries');
      const files = (await readdir(srcDir).catch(() => [])).filter((f) => f.endsWith('.md'));
      if (files.length) {
        await mkdir(dstDir, { recursive: true });
        for (const f of files) {
          const raw = await readFile(join(srcDir, f), 'utf8');
          const masked = maskQa(raw);
          qaNames.push(...(masked.names || []));
          await writeFile(join(dstDir, f), masked.text, 'utf8');
          entryCount++;
        }
        console.log(`  写入 qa/entries/（${entryCount} 个条目，摘自昵称遮罩）`);
      }
    } catch (e) {
      console.log(`  跳过 qa/entries/（${e.code || e.message}）`);
    }
  }

  // 资料库（qa/资料/）：机制/流程/规则，同样逐个脱敏后写入
  // 与 entries 一样不进白名单（文件会持续增加），扫目录复制
  let docCount = 0;
  if (!CHECK_ONLY) {
    try {
      const { readdir } = await import('node:fs/promises');
      const srcDir = join(SKILL, 'qa', '资料');
      const dstDir = join(REPO, 'qa', '资料');
      const files = (await readdir(srcDir).catch(() => [])).filter((f) => f.endsWith('.md'));
      if (files.length) {
        await mkdir(dstDir, { recursive: true });
        for (const f of files) {
          const raw = await readFile(join(srcDir, f), 'utf8');
          const masked = maskQa(raw);
          qaNames.push(...(masked.names || []));
          await writeFile(join(dstDir, f), masked.text, 'utf8');
          docCount++;
        }
        console.log(`  写入 qa/资料/（${docCount} 份资料）`);
      }
    } catch (e) {
      console.log(`  跳过 qa/资料/（${e.code || e.message}）`);
    }
  }

  // 素材库（qa/素材/）：暂不能作答案但有信息量的原始内容
  let rawCount = 0;
  if (!CHECK_ONLY) {
    try {
      const { readdir } = await import('node:fs/promises');
      const srcDir = join(SKILL, 'qa', '素材');
      const dstDir = join(REPO, 'qa', '素材');
      const files = (await readdir(srcDir).catch(() => [])).filter((f) => f.endsWith('.md'));
      if (files.length) {
        await mkdir(dstDir, { recursive: true });
        for (const f of files) {
          const raw = await readFile(join(srcDir, f), 'utf8');
          const masked = maskQa(raw);
          qaNames.push(...(masked.names || []));
          await writeFile(join(dstDir, f), masked.text, 'utf8');
          rawCount++;
        }
        console.log(`  写入 qa/素材/（${rawCount} 份素材）`);
      }
    } catch (e) {
      console.log(`  跳过 qa/素材/（${e.code || e.message}）`);
    }
  }

  // 事实核验记录：脱敏后写入（保留完整证据链，只遮本机用户名 / 码 / @昵称 / 我的 uid / 玩家昵称）
  if (!CHECK_ONLY) {
    try {
      const raw = await readFile(join(SKILL, EVIDENCE_FILE), 'utf8');
      const runCfg2 = JSON.parse(await readFile(join(SKILL, 'scripts/config.json'), 'utf8'));
      const evSecrets = [
        runCfg2.myUserId,
        ...(runCfg2.teamUserIds || []),
        ...qaNames, // 答疑库里抽出来的玩家昵称，evidence 里可能也提到
      ].filter(Boolean);
      await mkdir(join(REPO, 'docs', 'evidence'), { recursive: true });
      await writeFile(join(REPO, EVIDENCE_FILE), maskEvidence(raw, { secrets: evSecrets }), 'utf8');
      console.log(`  写入 ${EVIDENCE_FILE}（本机用户名 / 码 / @昵称 / ${evSecrets.length} 个指定敏感串已脱敏）`);
    } catch (e) {
      console.log(`  跳过 ${EVIDENCE_FILE}（读不到：${e.code || e.message}）`);
    }
  }

  // 剔除仓库旧内容（2026-11-26）：只清镜像目录 + 退役文件，白名单文件不动
  if (!CHECK_ONLY && !ONLY_FILES) await pruneStale();

  // ★★ 2026-12-10：**纯净构建** —— 删掉产物里所有不在发布清单的文件。
  //   pruneStale 的范围太窄，改名/移动后的旧路径删不掉（实测积了 6 个 live 没有的文件）。
  if (!CHECK_ONLY && !ONLY_FILES) {
    const purged = await purgeUnlisted();
    if (purged.length) {
      console.log(`\n  纯净构建：剔除 ${purged.length} 个「不在发布清单」的文件（live 里没有的残骸）：`);
      for (const p of purged) console.log(`   - ${p}`);
    } else {
      console.log('\n  纯净构建：产物与发布清单一致，无多余文件');
    }
  }

  // 体检①：发布清单覆盖度（防手写白名单漏文件 —— 2026-11-05 真踩到过）
  const unlisted = await findUnlisted(DEFAULT_FILES);
  if (unlisted.length) {
    console.log('\n⚠️ 这些文件在 skill 里存在、但发布清单没列（不会进仓库）：');
    for (const f of unlisted) console.log(`   ${f}`);
    console.log('   → 要发就加进 publish-repo.mjs 的 DEFAULT_FILES');
  }

  // 体检③：发布产物的**依赖完整性**（★ 2026-11-30 独立质检新增，硬闸）
  //   体检①只是警告 → 漏发「被 import 的模块」会一路绿灯到发布，
  //   然后别人 clone 下来 import 就炸。缺依赖 = 发布物是坏的 → 直接拦下。
  const brokenDeps = await findBrokenPublishDeps(files);
  if (brokenDeps.length) {
    console.log('\n❌ 发布产物会缺依赖（clone 下来直接 ERR_MODULE_NOT_FOUND，整个 skill 起不来）：');
    for (const b of brokenDeps) {
      console.log(`   ${b.dep}  ← 被 ${b.users.slice(0, 4).join(', ')}${b.users.length > 4 ? ` 等 ${b.users.length} 处` : ''}`);
    }
    console.log('   → 把这些文件加进 publish-repo.mjs 的 DEFAULT_FILES');
    process.exitCode = 1;
    return;
  }
  console.log('\n✓ 发布产物依赖完整（已发布文件的本地 import 都在清单里）');

  // 体检②：发布目录里不能有真值
  //
  // ★ 2026-12-16：**没有真实 config.json 时退回 example，别崩**。
  //   本脚本也被 CI 在**发布产物里**以 `--check` 跑（产物只有 config.example.json），
  //   原来这里硬读 config.json → ENOENT → privacy job 一路红。
  //   退回 example 后：结构检查照做，真值扫描只剩 example 里的占位串（本来就该空转），
  //   所以会打印一行提示，别让"扫了 1 个串"看起来像真的体检过了。
  const runCfgPath = join(SKILL, 'scripts/config.json');
  const runCfgIsReal = existsSync(runCfgPath);
  const runCfg = JSON.parse(
    await readFile(runCfgIsReal ? runCfgPath : join(SKILL, 'scripts/config.example.json'), 'utf8')
  );
  if (!runCfgIsReal) {
    console.log(
      '\n⚠️ 没有真实 `scripts/config.json`（发布产物 / CI 环境）→ 真值体检降级：' +
        '只能扫示例配置里的占位串，**真实 uid / 昵称扫不到**。严格体检请在 live 跑。'
    );
  }
  const realCodes = await collectRealCodes();

  /**
   * ★ 2026-12-15：**撞常用词组的昵称**不能当全库敏感串。
   *
   * 实例：live 里真的有个玩家昵称叫「植物和僵尸」（`q-无尽求助.md` 的 author）。
   * 于是「顶飞范围内的植物和僵尸」这种**机制描述**一出现就报真值 —— 这不是泄露，是误报。
   * 昵称是玩家可控输入，**可以撞任何常用词**（冰车、植物和僵尸、在吗…），
   * 逐个往白名单里加是补不完的。
   *
   * 判据用「是否出现在人写文档里」：`qa/资料/` + `references/`。
   *   这些是维护者写的机制/流程文档，里面是通用词；真实玩家昵称**不会**出现在那里。
   *   ⚠️ **不能用 `docs/`** —— `docs/evidence/01-facts.md` 是**从答疑库生成的证据**，
   *      本身就带着玩家昵称，拿它当判据等于"用泄露内容证明不是泄露"（试过一次，误放过真昵称）。
   *   出现在 → 判为通用词 → **不纳入全库扫描**；
   *   但它的**字段行照样被遮**（隐私处理不受影响）。
   *
   * 实例二：「无求」—— 某个玩家昵称叫这个，而 `references/历史/skill-full.md` 里
   * 「无求贴不处理」指的是「没人求码的帖子」，纯属撞词。
   */
  let docCorpus = '';
  try {
    const corpusDirs = [join(SKILL, 'qa', '资料'), join(SKILL, 'references')];
    for (const dir of corpusDirs) {
      let names = [];
      try {
        names = readdirSync(dir, { recursive: true });
      } catch {
        continue;
      }
      for (const f of names) {
        if (!String(f).endsWith('.md')) continue;
        try {
          docCorpus += await readFile(join(dir, String(f)), 'utf8');
        } catch {
          /* 单个文件读失败不影响整体判断 */
        }
      }
    }
  } catch {
    docCorpus = '';
  }
  const isCommonWord = (n) => docCorpus.includes(n) || COMMON_WORD_NICKNAMES.includes(n);
  const universalNames = qaNames.filter((n) => n && isCommonWord(n));
  if (universalNames.length) {
    console.log(`\n· 通用词昵称不入扫描名单（仍遮字段）：${universalNames.join('、')}`);
  }

  const secrets = [
    runCfg.myUserId,
    ...(runCfg.summon?.aliases || []).filter((a) => !PUBLIC_ALIASES.includes(a)),
    ...(runCfg.teamUserIds || []),
    ...realCodes, // 真实好友码（玩家个人数据，用户 2026-10-30）
    // 答疑库里「摘自」的玩家昵称（脱敏时抽出来的）—— 官方号昵称不算个人隐私，排除
    ...qaNames.filter((n) => !PUBLIC_ACCOUNTS.includes(n) && !isCommonWord(n)),
  ].filter(Boolean);
  const hits = await scanPersonal(REPO, secrets);
  if (hits.length) {
    console.log('\n❌ 发布目录里发现了真值：');
    for (const h of hits) console.log(`   ${h.file}  含「${h.secret}」`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `\n✓ 个人信息扫描通过（扫了 ${secrets.length} 个敏感串：uid / 私有马甲 / 队友 / ${realCodes.length} 个真实好友码；助手别称不属隐私，不扫）`
  );
}

// 只在**直接运行**时执行（被 import 时不跑 main，方便写回归测试）
if (IS_MAIN) await main();
