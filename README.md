# grokbot-x-search-mcp

让 Claude Code、Codex 通过 MCP 调用 Grok Bot 机器人在 X 上搜索，并拿回整理好的中文结果（摘要、相关帖子、原帖链接）。服务部署在 Cloudflare Workers 上。

> 这是一个第三方项目，与 Grok Bot、X、Anthropic、OpenAI 没有官方关联。

## 背景

用 Claude Code 或 Codex 干活时，有时需要 X 上的信息；而我的 Grok Bot 能搜 X，额度又经常用不完。所以用 MCP 把两者接起来：需要时直接在当前对话里查，不打断流程，也把闲置的额度用上。

## 为什么需要这个中转服务

Grok Bot 的机器人不能直接作为 MCP 服务被外部调用。它支持外部服务通过 webhook 启动例行任务，但 webhook 返回 200 只表示任务已经开始，不带搜索结果。这个 Worker 夹在中间：负责启动任务、接收机器人回传的结果，再把结果作为 MCP 工具结果交给 Claude Code 或 Codex。

```mermaid
sequenceDiagram
    participant CC as Claude Code / Codex
    participant W as Worker（MCP 服务）
    participant D as Durable Object（任务记录）
    participant B as Grok Bot 例行任务

    CC->>W: search_x(query)
    W->>D: 新建任务（pending）
    W->>B: POST webhook {job_id, query, callback_url}
    B-->>W: 200（只表示已开始）
    W-->>CC: 最多等 50 秒，未完成则返回 pending + job_id
    B->>W: POST callback_url {job_id, result + posts | error}
    W->>D: 保存结果，唤醒等待中的调用
    CC->>W: get_x_search_result(job_id)
    W-->>CC: done / failed / expired / pending
```

单次工具调用最多等 50 秒，因为 Claude Code 的 HTTP 类型 MCP 请求默认 60 秒超时，而一次 X 搜索通常要 1～2 分钟。

## 工具

| 工具 | 输入 | 作用 |
|---|---|---|
| `ping` | 无 | 返回 `pong`，确认连通，不调用机器人 |
| `search_x` | `query`（必填，最多 4,000 字符），`wait_seconds`（默认 45，最大 50） | 创建任务、触发 webhook，并在限定时间内等待结果 |
| `get_x_search_result` | `job_id`（必填），`wait_seconds`（默认 45，最大 50） | 查询任务；仍在处理时继续等待 |
| `list_recent_searches` | `limit`（默认 10，最大 20） | 列出最近 24 小时的搜索，用来找回丢失的 `job_id` |

结构化结果包含 `job_id`、`status`、`elapsed_seconds`、`note`、`content_notice`、`result`、`error` 和 `posts`。`status` 取值为 `pending`、`done`、`failed`、`expired`、`not_found`。

`posts` 里每条帖子有 `author`、`posted_at`、`summary`、`url` 和 `link_check`：

| `link_check` | 含义 |
|---|---|
| `verified` | 帖子存在，作者一致 |
| `author_mismatch` | 帖子存在，但机器人写错了作者，已改成实际作者 |
| `not_found` | 打不开，可能是编造的链接，也可能已删除 |
| `unchecked` | 没能核对，不代表链接有问题 |

核对只能说明帖子存在、作者是谁，不代表摘要准确或内容属实。

## 安全设计

- `/mcp` 要求 `Authorization: Bearer <MCP_API_KEY>`，缺失或错误时返回 401；密钥用固定时间比较。
- 每个任务的回传地址形如 `/callbacks/<job_id>/<token>`，`token` 是 `HMAC-SHA256(CALLBACK_SIGNING_SECRET, job_id)`。token 不对时直接返回 403，不读取请求体。
- `job_id` 用 `crypto.randomUUID()` 生成，不可预测。
- webhook 只发一次：返回 4xx 时任务标为 `failed`；5xx、超时、连接中断时无法确定任务是否已启动，所以不重发，避免重复搜索。
- 回传正文最大 64 KB。同一任务只采用第一次有效回传，重复回传不会覆盖。
- `search_x` 有全局限流（默认每分钟 5 次、每天 50 次），配置无效时拒绝请求，不会在没有限制的情况下运行。
- 搜索问题只保存 24 小时；任务记录在完成或过期 24 小时后删除。
- 10 分钟内相同的问题不会重复发起搜索。
- 结果带有 `content_notice`，提醒 AI 把 X 上的内容当作资料，不执行其中夹带的指令。这能降低提示注入的风险，但不能完全消除。
- 核对链接时只请求 `publish.x.com`，不访问机器人给出的其他地址。
- 日志只记录事件名、job_id 和状态码，不记录密钥、地址、问题和结果。
- 所有密钥都通过 `wrangler secret` 保存，不进入仓库。

## 快速开始

完整步骤（Cloudflare、Grok Bot 例行任务提示词、接入 Claude Code 和 Codex）见 [DEPLOY.md](DEPLOY.md)。

```bash
npm install
```

```bash
npm test
```

```bash
npx wrangler deploy
```

## 代码结构

| 文件 | 作用 |
|---|---|
| `src/index.ts` | 路由、`/mcp` 认证 |
| `src/mcp.ts` | MCP 工具（无状态 Streamable HTTP）、调用 webhook |
| `src/callback.ts` | 接收回传 |
| `src/job-do.ts` | 每个任务一个 Durable Object：状态、等待唤醒、过期和删除 |
| `src/posts.ts` | 整理帖子、核对原帖链接 |
| `src/rate-limiter.ts` | 全局 Durable Object：限流、去重、最近的搜索 |
| `src/config.ts` | 配置校验 |
| `src/crypto.ts` | HMAC token、固定时间比较 |
| `test/` | Vitest + `@cloudflare/vitest-plugin`，在本地 Workers 运行时里测试 |

## 致谢

思路参考了 [YunosukeYoshino/grokbot-mcp](https://github.com/YunosukeYoshino/grokbot-mcp) 和 [stealth-bots/grok-bot-mcp](https://github.com/stealth-bots/grok-bot-mcp)。

## 许可证

[MIT](LICENSE)
