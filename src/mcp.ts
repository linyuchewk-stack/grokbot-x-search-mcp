import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { loadSearchConfig, type SearchConfig } from "./config";
import { callbackToken, isValidJobId, newJobId } from "./crypto";
import type { JobView } from "./job-do";
import { log } from "./log";

export const MAX_QUERY_CHARS = 4000;
export const DEFAULT_WAIT_SECONDS = 45;
export const MAX_WAIT_SECONDS = 50;
const WEBHOOK_TIMEOUT_MS = 10_000;

const SEARCH_X_DESCRIPTION = [
  "让 Grok Bot 在 X（Twitter）上搜索并整理与问题相关的帖子，返回简体中文的摘要、相关帖子和原帖链接。",
  "X 搜索可能需要几分钟。本工具最多等待 wait_seconds 秒（默认 45，最大 50）；",
  "如果返回 status 为 pending，请使用返回的 job_id 调用 get_x_search_result 继续等待，直到拿到 done、failed 或 expired。",
  "不要为了等待结果而再次调用 search_x，否则会重复启动搜索并消耗调用次数。",
].join("");

const GET_RESULT_DESCRIPTION = [
  "查询 search_x 创建的 X 搜索任务。仍在处理时，最多再等待 wait_seconds 秒（默认 45，最大 50）。",
  "返回 pending 时可以用同一个 job_id 再次调用本工具。",
].join("");

const outputSchema = {
  job_id: z.string().nullable(),
  status: z.enum(["pending", "done", "failed", "expired", "not_found"]),
  result: z.string().nullable(),
  error: z.string().nullable(),
};

export function clampWaitSeconds(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_WAIT_SECONDS;
  return Math.min(MAX_WAIT_SECONDS, Math.max(0, Math.round(value)));
}

function toolError(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function viewText(view: JobView, note?: string): string {
  const id = view.job_id;
  let text: string;
  switch (view.status) {
    case "done":
      text = `X 搜索结果（job_id: ${id}）：\n\n${view.result ?? ""}`;
      break;
    case "pending":
      text =
        `Grok Bot 仍在 X 上搜索，job_id: ${id}。` +
        `请调用 get_x_search_result 并传入这个 job_id 继续等待；不要再次调用 search_x，否则会重复启动搜索。`;
      break;
    case "failed":
      text = `X 搜索失败（job_id: ${id}）：${view.error ?? "未知原因"}`;
      break;
    case "expired":
      text = `任务已过期（job_id: ${id}）：${view.error ?? ""} 如仍需要，可以重新调用 search_x。`;
      break;
    case "not_found":
      text = `找不到任务 ${id}。可能是 job_id 有误，或者记录已超过 24 小时被删除。`;
      break;
  }
  return note ? `${text}\n\n${note}` : text;
}

function toolResult(view: JobView, note?: string): CallToolResult {
  return {
    content: [{ type: "text", text: viewText(view, note) }],
    structuredContent: { job_id: view.job_id, status: view.status, result: view.result, error: view.error },
  };
}

function jobStub(env: Env, jobId: string) {
  return env.JOBS.get(env.JOBS.idFromName(jobId));
}

type WebhookOutcome = { kind: "accepted" } | { kind: "rejected"; status: number } | { kind: "uncertain" };

/** 只发送一次，不自动重发：5xx / 超时 / 连接中断时无法确定任务是否已启动。 */
async function triggerWebhook(
  cfg: SearchConfig,
  payload: { job_id: string; query: string; callback_url: string },
): Promise<WebhookOutcome> {
  try {
    const res = await fetch(cfg.webhookUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.webhookKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    await res.body?.cancel();
    log("webhook_response", { job_id: payload.job_id, status: res.status });
    if (res.status >= 200 && res.status < 300) return { kind: "accepted" };
    if (res.status >= 500) return { kind: "uncertain" };
    return { kind: "rejected", status: res.status };
  } catch (err) {
    log("webhook_error", { job_id: payload.job_id, error: err instanceof Error ? err.name : "unknown" });
    return { kind: "uncertain" };
  }
}

export function createMcpServer(env: Env): McpServer {
  const server = new McpServer(
    { name: "grokbot-x-search", version: "0.1.0" },
    { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );

  server.registerTool(
    "ping",
    { title: "Ping", description: "返回 pong，用来确认能连上服务。不会调用 Grok Bot。", inputSchema: {} },
    async () => ({ content: [{ type: "text", text: "pong" }] }),
  );

  server.registerTool(
    "search_x",
    {
      title: "Search X via Grok Bot",
      description: SEARCH_X_DESCRIPTION,
      inputSchema: {
        query: z.string().describe(`要在 X 上搜索的问题，最多 ${MAX_QUERY_CHARS} 个字符。`),
        wait_seconds: z.number().optional().describe("本次最多等待多少秒，默认 45，最大 50。"),
      },
      outputSchema,
    },
    async ({ query, wait_seconds }) => {
      const q = query.trim();
      if (!q) return toolError("query 不能为空。");
      const length = [...q].length;
      if (length > MAX_QUERY_CHARS) {
        return toolError(`query 过长：${length} 个字符，最多 ${MAX_QUERY_CHARS} 个字符。未启动搜索。`);
      }

      const cfg = loadSearchConfig(env);
      if (!cfg.ok) {
        log("config_invalid", {});
        return toolError(`服务配置无效，已拒绝请求：${cfg.error}`);
      }

      const limiter = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName("global"));
      const rl = await limiter.take(cfg.value.limits);
      if (!rl.ok) {
        log("rate_limited", { scope: rl.scope });
        const scope = rl.scope === "minute" ? `每分钟 ${cfg.value.limits.perMinute}` : `每天 ${cfg.value.limits.perDay}`;
        return toolError(`search_x 已达到调用上限（${scope} 次），请约 ${rl.retryAfterSeconds} 秒后再试。未启动搜索。`);
      }

      const jobId = newJobId();
      const stub = jobStub(env, jobId);
      await stub.create(jobId);
      log("job_created", { job_id: jobId });

      const token = await callbackToken(cfg.value.callbackSecret, jobId);
      const outcome = await triggerWebhook(cfg.value, {
        job_id: jobId,
        query: q,
        callback_url: `${cfg.value.baseUrl}/callbacks/${jobId}/${token}`,
      });

      if (outcome.kind === "rejected") {
        const view = await stub.markFailed(jobId, `Grok Bot webhook 没有接受请求（HTTP ${outcome.status}），搜索未启动。`);
        return toolResult(view);
      }

      const view = await stub.wait(jobId, clampWaitSeconds(wait_seconds) * 1000);
      const note =
        outcome.kind === "uncertain" && view.status === "pending"
          ? "注意：调用 Grok Bot webhook 时出现服务端错误或超时，无法确定搜索是否已启动；如果之后一直没有结果，任务会在 30 分钟后过期。"
          : undefined;
      return toolResult(view, note);
    },
  );

  server.registerTool(
    "get_x_search_result",
    {
      title: "Get X search result",
      description: GET_RESULT_DESCRIPTION,
      inputSchema: {
        job_id: z.string().describe("search_x 返回的 job_id。"),
        wait_seconds: z.number().optional().describe("仍在处理时最多再等待多少秒，默认 45，最大 50。"),
      },
      outputSchema,
    },
    async ({ job_id, wait_seconds }) => {
      const id = job_id.trim();
      if (!isValidJobId(id)) return toolResult({ job_id: id, status: "not_found", result: null, error: null });
      const view = await jobStub(env, id).wait(id, clampWaitSeconds(wait_seconds) * 1000);
      return toolResult(view);
    },
  );

  return server;
}

/** 无状态 Streamable HTTP：每个请求新建 server 和 transport，返回 JSON 响应。 */
export async function handleMcp(request: Request, env: Env): Promise<Response> {
  const server = createMcpServer(env);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}
