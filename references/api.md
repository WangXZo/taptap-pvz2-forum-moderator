# TapTap 社区接口实测手册

> 全部来自实机抓包与逆向，**不要凭猜**。参数一旦报错，照本表核对。

## 1. 基础信息

| 项 | 值 |
|---|---|
| Host | `https://www.taptap.cn/webapiv2` |
| 必需请求头 | `X-UA: V=1&PN=WebApp&LANG=zh_CN&VN_CODE=102&VN=3.62.0&LOC=CN&PLT=PC&DS=Android&OS=Windows&OSV=10&DT=PC&CH=chrome` |
| 其它头 | `User-Agent`（普通 Chrome UA 即可）、`Accept: application/json` |
| 登录态 | 读接口匿名可读；写接口需登录 Cookie |

**缺 X-UA 会报**：`INVALID_XUA: XUA is empty`

## 2. 关键接口

| 用途 | 路径 | 方法 | 认证 |
|---|---|---|---|
| 论坛帖子流 | `/feed/v7/by-group` | GET | 匿名 |
| 论坛内搜索 | `/forum-feed-search/v1/by-keyword` | GET | 匿名 |
| 帖子回复列表 | `/moment-comment/v1/by-moment` | GET | 匿名 |
| 按 App 帖子流 | `/feeds/v2/by-app`、`/feeds/v3/by-app` | GET | 匿名但实测返回空 |
| **发回复** | `/moment-comment/v1/create` | POST (multipart) | 需登录 Cookie + `x-xsrf-token` |
| 楼中楼回复 | `/moment-comment/v1/create-child` | POST (multipart) | 需登录 Cookie + `x-xsrf-token` |
| **移除（出板块）** | `/moment/v3/unlink-group` | POST (multipart) | 需登录 Cookie + `x-xsrf-token` |
| **游戏评价列表** | `/review/v2/list-by-app` | GET | 匿名 |
| **回一条评价** | `/review-comment/v1/create` | POST (multipart) | 需登录 Cookie + `x-xsrf-token` |
| **评价的全量回复** | `/review-comment/v1/by-review` | GET | 匿名 |

> 📌 **游戏评价（review）的完整手册见 [review-api.md](review-api.md)** ——
> 那里记了实测校准的细节：`contents` 是**纯文本**（不是富文本 JSON）、`by-review` 的
> `order` 必填且 `limit` 上限 10、列表里的 `review_comments` 只是预览子集不能用来校验落库、
> `review/v2/detail` 的 `data.review` 是空壳（真数据在 `data.moment.review`）。

## 3. `/feed/v7/by-group` 参数（最重要）

| 参数 | 说明 |
|---|---|
| `group_id` | 论坛 ID，**≠ app_id**。PVZ2 = `40173`，app_id = `54031` |
| `from` | offset 偏移，步长 = limit |
| `limit` | **最大 10**（15/20 报 `Field validation for 'limit' failed on the 'max' tag`） |
| `sort` | `created`（发布时间降序）/ `commented`（回复时间）/ `default`（默认推荐） |
| `status` | `0` |
| `type` | `feed` |
| `with_hot_comment` | `true` |

### `/moment-comment/v1/by-moment` 参数（读回复）

| 参数 | 说明 |
|---|---|
| `moment_id` | 帖子 ID（19 位字符串，禁止转数字） |
| `from` | offset |
| `limit` | **最大 30**（50 报 `ByMomentRequest.limit failed on the 'max' tag`） |

返回 `{ list, total }`；`list[].child_posts[]` 是楼中楼；`total` 只统计一级回复。

### 排序参数怎么来的

官方页面右上角排序菜单有「默认排序 / 回复时间 / 发布时间」三项，对应 URL query `?sort=`，前端透传给 API：

- `sort=created` → **按发布时间严格降序**（实测 publish_time 1792995053 → 1792974111 完全有序）
- `sort=commented` → 按回复时间
- `sort=default` → 推荐混合序，**不是时间序**（实测 publish_time 明显乱序）

> ⚠️ 用 `sort=default` 拿到的数据不是按发布时间排的。想要「最新 N 条」必须用 `sort=created`。

### 排序选项不在接口返回里

`/feed/v7/by-group` 的响应 `data` 只有 `list / total / next_page` 三个字段，**不含排序选项**。排序参数是前端硬编码的，查接口返回是找不到的。

## 4. 帖子对象结构

```
item.moment.id_str          帖子ID（19位字符串，禁止转数字，会丢精度）
item.moment.topic.title     标题（长贴有；图文动态为 null）
item.moment.topic.summary   正文摘要
item.moment.topic.type      1=长贴  2=图文动态
item.moment.publish_time    发布时间（Unix 秒）
item.moment.commented_time  最后回复时间（Unix 秒）
item.moment.created_time    创建时间
item.moment.stat.comments     回复数（★ 顶层 item.comment_count 不存在，别用那个）
item.moment.stat.pv_total / ups / play_total
item.moment.author.user.name / id / is_moderator
item.moment.group_label     子版块（可能为 null）
```

回复对象：

```
comment.id_str / created_time
comment.author.id / name
comment.contents.json        富文本数组，需自己摊平
comment.child_posts[]        楼中楼，含 parent_post_id
comment.reply_to_user        被回复者
```

## 5. group_id 怎么找

1. 打开 `https://www.taptap.cn/app/<appId>/topic`，页面 SSR 里有帖子列表
2. 在 HTML 的 `__NUXT_DATA__` 附近找 `feed/v7/by-group?...group_id=NNNNN`
3. 或者用浏览器抓一次请求：`opencli browser <session> network`

## 6. WAF（阿里云）

触发条件：短时间请求过密。

返回特征：**HTTP 200，但内容是 HTML**：

```html
<!doctype html><meta name="aliyun_waf_aa" content="ff926c7f07e45e2e487a29c6197d3460">
```

- curl 与 Node fetch **同时被拦** → IP 级封禁
- 实测封禁持续 **>25 分钟**未恢复
- 对策：单次运行 1 个列表请求、间隔 ≥10 分钟、页间 ≥1.5s；命中拦截页时退避 15s/30s/45s 后跳过本轮
- **浏览器（真实 Chrome + 登录 Cookie）不受此 WAF 影响**，可作兜底采集通道

## 7. 官方 CLI 能做什么（2026-11-13 重新核实，**旧结论已过时**）

> ⚠️ 本节旧版写的是「共 8 个方法，**全部只读**」「官方 skill 原文：CLI 不支持写」。
> 那是当时的版本。**2026-11-13 在 taptap-cli 0.2.2-rc.2 上实测：写方法已经出现了。**

`taptap-cli community-management` 现有 **16 个命令**：

```
只读：
  list-community-moments / get-community-moment
  list-community-moment-replies / list-community-moment-child-replies
  list-community-group-labels
  search-community-forums / get-community-forum-publish-options
  get-community-moment-video-upload-token

写（risk=write / high-risk-write）：
  create-community-moment-reply           回复社区帖子（一级回复）
  create-community-moment-reply-child     回复某条一级回复下的子回复（楼中楼）
  create-community-topic-draft            创建帖子草稿
  update-community-topic-draft            更新帖子草稿
  publish-community-topic-draft           发布帖子草稿
  upload-community-moment-image           上传帖子配图
  +upload-image / +upload-video           发帖用图片 / 视频（不建素材库记录）
  complete-community-moment-video-upload  完成帖子视频上传
```

### 7.1 正文节点：`contents` 支持 tap_emoji（关键）

`create-community-moment-reply` 的 `contents` 是 JSON 字符串，**行内支持三种节点**：

| 节点 | 写法 | 说明 |
|---|---|---|
| 纯文字 | `{"text":"..."}` | ≤20000 字符 |
| mention | `{"type":"mention","info":{"id":"...","name":"..."}}` | @某人 |
| **tap_emoji** | `{"type":"tap_emoji","info":{"id":71}}` | **表情，id 取自 `data/emoji-map.json`** |

不支持：粗体/斜体/下划线/删除线/行内代码/高亮/颜色/段落对齐/引用块/嵌套片段/**link**/hashtag/list-item。
顶层只支持 `paragraph` / `image`（图片 ≤9 张）。

> 💡 **这意味着表情不必再驱动浏览器去点表情面板** —— 直接构造 tap_emoji 节点即可。
> ⚠️ 但**不支持 link 节点** → 撮合通知里的链接只能当**纯文字 URL** 塞进 text（是否渲染成可点链接**待实测**）。

### 7.2 前提：必须有开发者 scope（**当前账号没有**）

所有 community-management 命令都要求 `--dev-id` + `--app-id`（调用 scope）；跨论坛查目标 App 还要 `forum_app_id`，但调用 scope 仍用已授权的 developer/app。

**2026-11-13 实测（大哥已 `taptap-cli auth login`）：**

```
taptap-cli overview        → developers.count = 0，developer +list 为空
taptap-cli community-management list-community-moments
  → validation / failed_precondition
    "no TapTap developer accounts are visible to the current credentials"
```

→ **连只读列表都调不动。** 写权限还要「论坛版主/主管理员」身份。

### 7.3 结论与路线

- ❗「回复只能靠 opencli 驱动浏览器」这个**结论仍然成立**，但**理由变了**：
  不是「官方无写接口」，而是「**当前账号没有开发者 scope**」。
- 拿到开发者账号后，API 直发是**更稳的方向**：
  不受匿名接口 WAF 限流影响、不依赖浏览器窗口状态、能精确带 tap_emoji。
- 切换前需要实测：① 楼中楼 `parent_reply_id` / `reply_to_reply_id` 语义；② mention 的 `info.id`/`info.name` 来源；
  ③ 纯文字 URL 是否被渲染成可点链接；④ 与现有 `post_event` 幂等凭据如何对齐。
- 现有 opencli 通道**保持不变**，API 直发作为**可选增强**，不替换。

拿到开发者权限后，读接口可以换成 CLI，识别质量会明显提升。

## 8. 写接口（2026-10-30 实测可用）

> 实现见 `scripts/lib/taptap-api.mjs`。**所有写操作走这条，点 UI 只作兜底。**

### 8.1 怎么带鉴权（关键）

写接口要登录 Cookie，其中 `TAPTAP_SESSION` 是 **HttpOnly**（`document.cookie` 读不到、Node 也拿不到）。
所以**不在 Node 里发请求**，而是在**已登录的页面上下文里 `fetch`** —— 浏览器自动带上全部 Cookie：

```js
// 在 opencli browser <session> eval 里执行
const fd = new FormData();
fd.append('moment_id', '...');
fd.append('contents', '[...]');
await fetch('/webapiv2/moment-comment/v1/create?X-UA=' + encodeURIComponent(XUA), {
  method: 'POST',
  credentials: 'include',                       // ← 带 Cookie 的关键
  headers: { 'x-xsrf-token': XSRF,              // ← 从 document.cookie 读 XSRF-TOKEN
             'x-requested-with': 'XMLHttpRequest',
             'x-tap-webapp-next-runtime-env': 'release-gray' },
  body: fd,                                     // 不要手写 Content-Type，让 fetch 自己定 boundary
});
```

好处：**零凭据落盘**（不需要把 Cookie 存成文件/塞进 git），而且和真人操作同一条通道。

`X-UA` 里的 `UID`/`VID` 取 Cookie 的 `web_app_uuid` / `ACCOUNTS_USER_ID`：

```
V=1&PN=WebApp&LANG=zh_CN&VN_CODE=100000000&LOC=CN&PLT=PC&DS=Android&UID=<web_app_uuid>&OS=Windows&OSV=10&DT=PC&VID=<uid>
```

### 8.2 发回复

```
POST /webapiv2/moment-comment/v1/create?X-UA=<urlencoded>
form: moment_id=<19位字符串>
      contents=<JSON 字符串>
```

`contents` 是**富文本节点数组的 JSON 字符串**：

```json
[{"type":"paragraph","children":[{"text":"正文第一行"}]},
 {"type":"paragraph","children":[{"text":"「版主助手-小鲸鱼」"}]}]
```

⚠️ **换行必须靠多个 paragraph 节点**：一个节点里的 `\n` 在时间线上不换行（`buildContents()` 已按行拆分）。

### 8.2b 楼中楼（回复某条评论）—— 2026-11-03 用真实 cURL 校准 ✅

```
POST /webapiv2/moment-comment/v1/create-child?X-UA=<urlencoded>
form: moment_id=<19位字符串>          帖子 id
      parent_id=<被回复的一级评论 id>   ← 不是 parent_post_id！
      reply_to_id=<被回复的那条评论 id> 「在回谁」——可任意层级，需同帖
      contents=<JSON 字符串>           富文本节点数组，和一级评论同格式
```

⚠️ **`reply_to_id` 不是废字段**（2026-12-15 更正）：它就是平台「回复 @某人」的归属。
传空串 = 不指定人 —— 界面上不显示 @、对方也收不到「回复了你」的通知。
实测帖 `881881558045165473` 的子回复列表：

```
408324045 玩家 → reply_to = { name: '枫之谷_XZo' }   ← 玩家在页面上点了「回复」
408323848 我们 → reply_to = null                     ← 我们传了空串
```

所以**同层楼中楼必须把被回的那条评论 id 填进去**（`replyToComment({ replyToId })`）。
正文里**不需要**再写 `@名字`：玩家自己的回复正文也没有 @，归属全在这个字段。
官方 CLI 对应参数叫 `reply_to_reply_id`（`parent_reply_id` 仍必须是**一级回复**）。

真实 cURL 的表单部分（**凭据已脱敏**，实际由页面 Cookie 提供）：

```bash
curl --location 'https://www.taptap.cn/webapiv2/moment-comment/v1/create-child?X-UA=...' \
  --header 'x-xsrf-token: <取自 document.cookie>' \
  --header 'Cookie: <浏览器会话自带 TAPTAP_SESSION>' \
  --form 'moment_id="866690162791288619"' \
  --form 'parent_id="404297404"' \
  --form 'reply_to_id=""' \
  --form 'contents="[{\"type\":\"paragraph\",\"children\":[{\"text\":\"至少可自己想想\"}]}]"'
```

⚠️ **参数名是 `parent_id`** —— 之前猜的 `parent_post_id` 是错的。
服务端会**忽略未知参数**：用错名字时回复会**变成顶层评论**（玩家可见、还能被回复），
所以在拿到真实 cURL 之前一直没敢用接口，一直走 UI 点选。

**实测结论**（2026-11-03，两个帖子各验一次）：

| 检查项 | 结果 |
|---|---|
| 接口返回 | `ok=true`，`emojiHit=1`（表情节点被接受） |
| 落点 | 在**楼中楼**（`child_posts` 里能看到），**没有**变成顶层评论 |
| 一级评论数 | 发完后不变（顶层还是原来那几条） |

已把 `reply.nestedVia` 设为 `api`（原来默认 `ui`）。UI 流程仍保留为兜底：
接口失败时自动退回点 UI。

### 8.3 表情节点

文本里写 `[表情_开心]` 是**无效**的（只会变成纯文本）。要真表情必须发节点：

```json
{"type":"tap_emoji","children":[{"text":"[表情_开心]"}],"info":{"id":71,"url":"https://..."}}
```

`info.id` 只能从表情面板 DOM 里读（`<img data-tap-editor-emoji-id alt="开心">`），
所以先用 `node scripts/emoji-map.mjs` 采集一次 → 存 `data/emoji-map.json`（实测 61 个表情）。
表里没有的表情会被丢掉；带表情发送失败会自动退回纯文本重发。

### 8.4 移除（不是删帖）

```
POST /webapiv2/moment/v3/unlink-group?X-UA=<urlencoded>
form: id=<moment_id>
      group_id=<论坛 group_id，PVZ2 = 40173>
```

- 「论坛管理 → 移除」就是它：**只是解除与板块的关联**，帖子详情页仍可访问。
- 成功后**板块列表有几秒缓存**：紧接着查还能查到，等 2s 再查就没了 → 校验要重试一次，别急着判失败。
- 老帖校验别只翻前 3 页：要翻到**比目标帖发布时间更早**的帖子，才能确定它真的不在列表里（`feedHas({untilTs})`）。

### 8.7 通知：回复和@我收到的（2026-11-04 实测）

```
GET /webapiv2/notification/v2/by-me?type=7&X-UA=<urlencoded>
referer: https://www.taptap.cn/notifications?show_type=7&reply_type=gets
```

⚠️ **这个接口要鉴权** —— 和 feed/评论不一样，那些是公开接口，`lib/http.mjs` 的 `ttGet`
（裸 fetch，不带 Cookie）能调通；通知接口用裸 fetch 会返回「**未认证**」。

**必须走页面上下文**（`lib/taptap-api.mjs` 的 `api.notifications({type:7})`，
页面内 `fetch(..., {credentials:'include'})`）。

返回（实测）：

```jsonc
{
  "id": 92716301981,
  "action": "comment",                     // 评论/回复类
  "sender": { "type": "user", "user": { "id": 791105472, "name": "萝卜" } },
  "data": {
    "title": "回复了你的评论",              // 或「@了你」
    "content": "@枫******Zo: 给你看看我的",   // ← 昵称已脱敏（真实昵称不进仓库）
    "uri": "https://www.taptap.cn/moment/866300950728409356#comment-id=404364961"
  },
  "extend": { "contents": { "content": "被回复的那条（我们的评论原文）" } },
  "created_time": 1793766294
}
```

**为什么它重要**：冷帖唤醒要判断「有没有人回复我 / @我」。
靠「评论数变了 → 去读评论 → 猜」既慢又不准（还得逐条读评论）；
通知接口**一次请求**就给出：谁、在哪个帖子的哪条评论下、说了什么、@没@我。

- `data.uri` → 正则 `/moment/(\d+)` 取帖子 id、`comment-id=(\d+)` 取评论 id
- `data.title` → 「回复了你的评论」「@了你」= 值得唤醒；「赞了你的帖子」= 不用回，排除
- `extend.contents.content` → 被回复的那条（我们的评论原文），带签名就能确认「回的是我」

### 8.8 错误语义

| 现象 | 含义 |
|---|---|
| `404` + `{"data":{"code":-1,"error":"not_found"}}` | 鉴权**已通过**，是业务对象不存在（拿假 id 探测连通性就看这个） |
| `200` + HTML（`aliyun_waf_aa`） | 被 WAF 拦了，退避重试 |
| 其它 4xx/5xx | 看 `data.msg` |

### 8.6 节奏

接口之间保持 **1s 间隔**（管理任务）；答疑/夸奖保持原有 6s 间隔。节流在 `makeTapApi({intervalMs})` 里做。
