import { handleCallback } from "./callback";
import { timingSafeEqualString } from "./crypto";
import { handleMcp } from "./mcp";

export { JobDO } from "./job-do";
export { RateLimiterDO } from "./rate-limiter";

const CALLBACK_PATH = /^\/callbacks\/([^/]+)\/([^/]+)$/;

async function isAuthorized(request: Request, env: Env): Promise<boolean> {
  const expected = env.MCP_API_KEY;
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  // 即使没配置密钥或请求没带密钥，也走一遍比较，保持时间一致；没配置密钥时一律拒绝。
  const ok = await timingSafeEqualString(match?.[1]?.trim() ?? "", expected ?? "");
  return ok && Boolean(expected) && Boolean(match);
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      if (!(await isAuthorized(request, env))) {
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      return handleMcp(request, env);
    }

    const cb = CALLBACK_PATH.exec(url.pathname);
    if (cb) return handleCallback(request, env, decodeURIComponent(cb[1]!), decodeURIComponent(cb[2]!));

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
