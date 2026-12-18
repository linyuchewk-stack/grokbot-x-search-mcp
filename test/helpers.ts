import { env } from "cloudflare:test";
import { vi } from "vitest";
import worker from "../src/index";

export const MCP_KEY = "test-mcp-key";
export const BASE = "https://mcp.test";

/** 默认测试环境：调高限流，避免各个用例之间互相影响（仍满足“低于 Grok Bot 上限”的校验）。 */
export function testEnv(overrides: Partial<Env> = {}): Env {
  return { ...env, RATE_LIMIT_PER_MINUTE: "150", RATE_LIMIT_PER_DAY: "199", ...overrides } as Env;
}

export async function mcpRequest(body: unknown, opts: { auth?: string | null; e?: Env } = {}): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  const auth = opts.auth === undefined ? `Bearer ${MCP_KEY}` : opts.auth;
  if (auth !== null) headers.Authorization = auth;
  return worker.fetch(new Request(`${BASE}/mcp`, { method: "POST", headers, body: JSON.stringify(body) }), opts.e ?? testEnv());
}

export interface ToolResult {
  content: { type: string; text: string }[];
  structuredContent?: { job_id: string | null; status: string; result: string | null; error: string | null };
  isError?: boolean;
}

let rpcId = 0;
export async function callTool(name: string, args: Record<string, unknown> = {}, e?: Env): Promise<ToolResult> {
  const res = await mcpRequest({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }, { e });
  if (res.status !== 200) throw new Error(`unexpected HTTP ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as { result?: ToolResult; error?: unknown };
  if (!body.result) throw new Error(`JSON-RPC error: ${JSON.stringify(body.error)}`);
  return body.result;
}

export async function postCallback(path: string, body: unknown, e?: Env): Promise<Response> {
  const url = path.startsWith("http") ? path : `${BASE}${path}`;
  return worker.fetch(
    new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    e ?? testEnv(),
  );
}

export interface WebhookCall {
  url: string;
  authorization: string | null;
  body: { job_id: string; query: string; callback_url: string };
}

/** 模拟 Grok Bot webhook：拦截 Worker 发出的 fetch，记录请求并返回指定状态码。 */
export function mockWebhook(status: number | (() => Promise<Response>)) {
  const calls: WebhookCall[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    calls.push({
      url: req.url,
      authorization: req.headers.get("Authorization"),
      body: (await req.json()) as WebhookCall["body"],
    });
    if (typeof status === "function") return status();
    return new Response(status === 200 ? "ok" : "error", { status });
  });
  return { calls, spy };
}

export function jobStub(jobId: string) {
  return env.JOBS.get(env.JOBS.idFromName(jobId));
}
