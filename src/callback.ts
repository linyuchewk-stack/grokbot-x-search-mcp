import { isValidJobId, verifyCallbackToken } from "./crypto";
import { log } from "./log";
import { collectPosts } from "./posts";

/** 结果（或错误）正文最大 64 KB（按 UTF-8 字节计）。 */
export const MAX_RESULT_BYTES = 64 * 1024;
/** 请求体上限：给 JSON 转义（如 \uXXXX）和 posts 留出余量，更大的直接拒绝，不再读取。 */
const MAX_BODY_BYTES = 6 * MAX_RESULT_BYTES;

const encoder = new TextEncoder();

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** 读取请求体，超过上限返回 null。 */
async function readBodyLimited(request: Request, maxBytes: number): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    all.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export async function handleCallback(request: Request, env: Env, jobId: string, token: string): Promise<Response> {
  if (request.method !== "POST") return json(405, { ok: false, error: "method not allowed" });

  // 先校验 token。不正确时直接 403，不读取也不保存请求体。
  if (!isValidJobId(jobId) || !(await verifyCallbackToken(env.CALLBACK_SIGNING_SECRET, jobId, token))) {
    log("callback_forbidden", {});
    return json(403, { ok: false, error: "forbidden" });
  }

  const raw = await readBodyLimited(request, MAX_BODY_BYTES);
  if (raw === null) return json(413, { ok: false, error: "payload too large" });

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, { ok: false, error: "body must be JSON" });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return json(400, { ok: false, error: "body must be a JSON object" });
  }
  const b = body as Record<string, unknown>;
  if (b.job_id !== jobId) return json(400, { ok: false, error: "job_id does not match callback URL" });

  const hasResult = "result" in b && b.result !== undefined && b.result !== null;
  const hasError = "error" in b && b.error !== undefined && b.error !== null;
  if (hasResult === hasError) return json(400, { ok: false, error: "provide exactly one of result or error" });

  const value = hasResult ? b.result : b.error;
  if (typeof value !== "string" || !value.trim()) {
    return json(400, { ok: false, error: `${hasResult ? "result" : "error"} must be a non-empty string` });
  }
  if (encoder.encode(value).byteLength > MAX_RESULT_BYTES) {
    return json(413, { ok: false, error: `${hasResult ? "result" : "error"} exceeds 64 KB` });
  }

  const stub = env.JOBS.get(env.JOBS.idFromName(jobId));
  const { outcome } = await stub.complete(jobId, hasResult ? { result: value, posts: collectPosts(b.posts, value) } : { error: value });
  log("callback_received", { job_id: jobId, outcome, kind: hasResult ? "result" : "error" });

  if (outcome === "not_found") return json(404, { ok: false, error: "job not found" });
  return json(200, { ok: true, duplicate: outcome === "duplicate" });
}
