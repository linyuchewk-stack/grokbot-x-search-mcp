import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callbackToken } from "../src/crypto";
import type { JobRecord } from "../src/job-do";
import { BASE, callTool, jobStub, mcpRequest, mockOembed, mockWebhook, postCallback, testEnv, uniqueQuery } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

/** 发起一次搜索（webhook 返回 200，不等待），返回 job_id 和回传地址。 */
async function startSearch(query = uniqueQuery("TikTok Shop AI")) {
  const { calls } = mockWebhook(200);
  const res = await callTool("search_x", { query, wait_seconds: 0 });
  expect(res.structuredContent?.status).toBe("pending");
  expect(calls).toHaveLength(1);
  vi.restoreAllMocks();
  return { jobId: res.structuredContent!.job_id!, callbackUrl: calls[0]!.body.callback_url };
}

describe("认证", () => {
  const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

  it("没有密钥返回 401", async () => {
    const res = await mcpRequest(listTools, { auth: null });
    expect(res.status).toBe(401);
  });

  it("密钥错误返回 401", async () => {
    expect((await mcpRequest(listTools, { auth: "Bearer wrong-key" })).status).toBe(401);
    expect((await mcpRequest(listTools, { auth: "Basic dGVzdC1tY3Ata2V5" })).status).toBe(401);
  });

  it("服务端没配置 MCP_API_KEY 时一律拒绝", async () => {
    const res = await mcpRequest(listTools, { auth: "Bearer ", e: testEnv({ MCP_API_KEY: "" }) });
    expect(res.status).toBe(401);
  });

  it("密钥正确可以列出四个工具", async () => {
    const res = await mcpRequest(listTools);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name).sort()).toEqual(["get_x_search_result", "list_recent_searches", "ping", "search_x"]);
  });
});

describe("MCP 协议", () => {
  it("initialize 握手成功", async () => {
    const res = await mcpRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { serverInfo: { name: string } } };
    expect(body.result.serverInfo.name).toBe("grokbot-x-search");
  });
});

describe("ping", () => {
  it("返回 pong 且不调用 webhook", async () => {
    const { calls } = mockWebhook(200);
    const res = await callTool("ping");
    expect(res.content[0]!.text).toBe("pong");
    expect(calls).toHaveLength(0);
  });
});

describe("search_x", () => {
  it("向 webhook 发送任务编号、搜索问题和回传地址", async () => {
    const { calls } = mockWebhook(200);
    const res = await callTool("search_x", { query: "  TikTok Shop AI  ", wait_seconds: 0 });
    const jobId = res.structuredContent!.job_id!;

    expect(res.structuredContent).toMatchObject({ job_id: jobId, status: "pending", result: null, error: null, posts: [], content_notice: null });
    expect(res.structuredContent!.note).toContain("get_x_search_result");
    expect(res.content[0]!.text).toContain("get_x_search_result");
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("https://grokbot.test/routines/webhook");
    expect(call.authorization).toBe("Bearer test-webhook-key");
    expect(call.body.job_id).toBe(jobId);
    expect(call.body.query).toBe("TikTok Shop AI");
    const token = await callbackToken("test-signing-secret", jobId);
    expect(call.body.callback_url).toBe(`${BASE}/callbacks/${jobId}/${token}`);
  });

  it("webhook 返回 4xx 时任务为 failed，并且没有重发", async () => {
    const { calls } = mockWebhook(401);
    const res = await callTool("search_x", { query: uniqueQuery(), wait_seconds: 5 });
    expect(res.structuredContent?.status).toBe("failed");
    expect(res.structuredContent?.error).toContain("HTTP 401");
    expect(calls).toHaveLength(1);

    const again = await callTool("get_x_search_result", { job_id: res.structuredContent!.job_id, wait_seconds: 0 });
    expect(again.structuredContent?.status).toBe("failed");
    expect(calls).toHaveLength(1);
  });

  it("webhook 返回 5xx 时不重发，任务保持 pending，之后的回传仍然保存", async () => {
    const { calls } = mockWebhook(503);
    const res = await callTool("search_x", { query: uniqueQuery(), wait_seconds: 0 });
    expect(res.structuredContent?.status).toBe("pending");
    expect(res.content[0]!.text).toContain("无法确定搜索是否已启动");
    expect(calls).toHaveLength(1);

    const cb = await postCallback(calls[0]!.body.callback_url, { job_id: res.structuredContent!.job_id, result: "迟到的结果" });
    expect(cb.status).toBe(200);
    const got = await callTool("get_x_search_result", { job_id: res.structuredContent!.job_id, wait_seconds: 0 });
    expect(got.structuredContent?.status).toBe("done");
    expect(calls).toHaveLength(1);
  });

  it("webhook 超时或连接中断时不重发，任务保持 pending", async () => {
    const { calls } = mockWebhook(() => Promise.reject(new TypeError("network down")));
    const res = await callTool("search_x", { query: uniqueQuery(), wait_seconds: 0 });
    expect(res.structuredContent?.status).toBe("pending");
    expect(calls).toHaveLength(1);
  });

  it("等待时间内没有结果时返回 pending 和任务编号", async () => {
    mockWebhook(200);
    const started = Date.now();
    const res = await callTool("search_x", { query: uniqueQuery(), wait_seconds: 1 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(res.structuredContent?.status).toBe("pending");
    expect(res.structuredContent?.job_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("搜索问题过长时被拒绝，不调用 webhook", async () => {
    const { calls } = mockWebhook(200);
    const res = await callTool("search_x", { query: "搜".repeat(4001), wait_seconds: 0 });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("过长");
    expect(calls).toHaveLength(0);

    const ok = await callTool("search_x", { query: "搜".repeat(4000), wait_seconds: 0 });
    expect(ok.structuredContent?.status).toBe("pending");
    expect(calls).toHaveLength(1);
  });

  it("空问题被拒绝，不调用 webhook", async () => {
    const { calls } = mockWebhook(200);
    const res = await callTool("search_x", { query: "   ", wait_seconds: 0 });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("配置无效时拒绝请求，不调用 webhook", async () => {
    const { calls } = mockWebhook(200);
    const bad = [
      testEnv({ RATE_LIMIT_PER_MINUTE: "abc" }),
      testEnv({ RATE_LIMIT_PER_MINUTE: "0" }),
      testEnv({ RATE_LIMIT_PER_DAY: "" }),
      testEnv({ RATE_LIMIT_PER_MINUTE: "5", RATE_LIMIT_PER_DAY: "500" }),
      testEnv({ GROKBOT_WEBHOOK_URL: "" }),
      testEnv({ PUBLIC_BASE_URL: "http://insecure.test" }),
    ];
    for (const e of bad) {
      const res = await callTool("search_x", { query: uniqueQuery(), wait_seconds: 0 }, e);
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toContain("配置无效");
    }
    expect(calls).toHaveLength(0);
  });
});

describe("回传", () => {
  it("token 错误返回 403", async () => {
    const { jobId } = await startSearch();
    const res = await postCallback(`/callbacks/${jobId}/not-the-right-token`, { job_id: jobId, result: "x" });
    expect(res.status).toBe(403);
    const got = await callTool("get_x_search_result", { job_id: jobId, wait_seconds: 0 });
    expect(got.structuredContent?.status).toBe("pending");
  });

  it("有效回传后 get_x_search_result 返回结果", async () => {
    const { jobId, callbackUrl } = await startSearch();
    mockOembed({});
    const res = await postCallback(callbackUrl, { job_id: jobId, result: "结论：……\n1. @someone 2026-12-17 https://x.com/someone/status/1" });
    expect(res.status).toBe(200);

    const got = await callTool("get_x_search_result", { job_id: jobId, wait_seconds: 0 });
    expect(got.structuredContent).toMatchObject({
      job_id: jobId,
      status: "done",
      result: "结论：……\n1. @someone 2026-12-17 https://x.com/someone/status/1",
      error: null,
    });
    expect(got.content[0]!.text).toContain("https://x.com/someone/status/1");
  });

  it("回传错误后任务为 failed", async () => {
    const { jobId, callbackUrl } = await startSearch();
    expect((await postCallback(callbackUrl, { job_id: jobId, error: "X 搜索不可用" })).status).toBe(200);
    const got = await callTool("get_x_search_result", { job_id: jobId, wait_seconds: 0 });
    expect(got.structuredContent?.status).toBe("failed");
    expect(got.structuredContent?.error).toBe("X 搜索不可用");
  });

  it("重复回传不会覆盖第一次保存的结果，并返回成功", async () => {
    const { jobId, callbackUrl } = await startSearch();
    expect((await postCallback(callbackUrl, { job_id: jobId, result: "第一次" })).status).toBe(200);
    const dup = await postCallback(callbackUrl, { job_id: jobId, result: "第二次" });
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual({ ok: true, duplicate: true });
    expect((await postCallback(callbackUrl, { job_id: jobId, error: "后来的错误" })).status).toBe(200);

    const got = await callTool("get_x_search_result", { job_id: jobId, wait_seconds: 0 });
    expect(got.structuredContent?.status).toBe("done");
    expect(got.structuredContent?.result).toBe("第一次");
  });

  it("结果过大时被拒绝", async () => {
    const { jobId, callbackUrl } = await startSearch();
    const tooBig = "a".repeat(64 * 1024 + 1);
    expect((await postCallback(callbackUrl, { job_id: jobId, result: tooBig })).status).toBe(413);
    const tooBigCjk = "字".repeat(22_000); // 66,000 字节
    expect((await postCallback(callbackUrl, { job_id: jobId, result: tooBigCjk })).status).toBe(413);
    const hugeBody = JSON.stringify({ job_id: jobId, result: "a".repeat(300_000) });
    expect((await postCallback(callbackUrl, hugeBody)).status).toBe(413);

    const got = await callTool("get_x_search_result", { job_id: jobId, wait_seconds: 0 });
    expect(got.structuredContent?.status).toBe("pending");

    expect((await postCallback(callbackUrl, { job_id: jobId, result: "a".repeat(64 * 1024) })).status).toBe(200);
  });

  it("请求体格式不对时返回 400", async () => {
    const { jobId, callbackUrl } = await startSearch();
    expect((await postCallback(callbackUrl, "not json")).status).toBe(400);
    expect((await postCallback(callbackUrl, { job_id: "00000000-0000-4000-8000-000000000000", result: "x" })).status).toBe(400);
    expect((await postCallback(callbackUrl, { job_id: jobId })).status).toBe(400);
    expect((await postCallback(callbackUrl, { job_id: jobId, result: "x", error: "y" })).status).toBe(400);
    expect((await postCallback(callbackUrl, { job_id: jobId, result: 123 })).status).toBe(400);
  });

  it("任务不存在时返回 404", async () => {
    const jobId = crypto.randomUUID();
    const token = await callbackToken("test-signing-secret", jobId);
    const res = await postCallback(`/callbacks/${jobId}/${token}`, { job_id: jobId, result: "x" });
    expect(res.status).toBe(404);
  });

  it("回传能唤醒正在等待的 get_x_search_result", async () => {
    const { jobId, callbackUrl } = await startSearch();
    const started = Date.now();
    const waiting = callTool("get_x_search_result", { job_id: jobId, wait_seconds: 20 });
    await new Promise((r) => setTimeout(r, 300));
    expect((await postCallback(callbackUrl, { job_id: jobId, result: "及时的结果" })).status).toBe(200);
    const got = await waiting;
    expect(got.structuredContent?.status).toBe("done");
    expect(got.structuredContent?.result).toBe("及时的结果");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("回传能唤醒正在等待的 search_x", async () => {
    const { calls } = mockWebhook(200);
    const waiting = callTool("search_x", { query: uniqueQuery(), wait_seconds: 20 });
    while (calls.length === 0) await new Promise((r) => setTimeout(r, 20));
    const { job_id, callback_url } = calls[0]!.body;
    await new Promise((r) => setTimeout(r, 200));
    expect((await postCallback(callback_url, { job_id, result: "马上就有结果" })).status).toBe(200);
    const got = await waiting;
    expect(got.structuredContent?.status).toBe("done");
    expect(got.structuredContent?.result).toBe("马上就有结果");
  });
});

describe("get_x_search_result", () => {
  it("任务编号不存在时返回 not_found", async () => {
    const r1 = await callTool("get_x_search_result", { job_id: crypto.randomUUID(), wait_seconds: 0 });
    expect(r1.structuredContent?.status).toBe("not_found");
    const r2 = await callTool("get_x_search_result", { job_id: "../../etc", wait_seconds: 0 });
    expect(r2.structuredContent?.status).toBe("not_found");
  });
});

describe("期限", () => {
  async function backdate(jobId: string, ms: number) {
    await runInDurableObject(jobStub(jobId), async (_instance, state) => {
      const job = (await state.storage.get<JobRecord>("job"))!;
      job.created_at -= ms;
      await state.storage.put("job", job);
    });
  }

  it("超过 30 分钟没有结果时返回 expired", async () => {
    const { jobId } = await startSearch();
    await backdate(jobId, 31 * 60 * 1000);
    const got = await callTool("get_x_search_result", { job_id: jobId, wait_seconds: 0 });
    expect(got.structuredContent?.status).toBe("expired");
    expect(got.structuredContent?.error).toContain("30 分钟");
  });

  it("alarm 触发时把超时任务标为 expired，之后的回传仍会保存", async () => {
    const { jobId, callbackUrl } = await startSearch();
    await backdate(jobId, 31 * 60 * 1000);
    expect(await runDurableObjectAlarm(jobStub(jobId))).toBe(true);
    const job = await runInDurableObject(jobStub(jobId), (_i, state) => state.storage.get<JobRecord>("job"));
    expect(job?.status).toBe("expired");

    expect((await postCallback(callbackUrl, { job_id: jobId, result: "很晚的结果" })).status).toBe(200);
    const got = await callTool("get_x_search_result", { job_id: jobId, wait_seconds: 0 });
    expect(got.structuredContent?.status).toBe("done");
  });

  it("完成 24 小时后删除记录", async () => {
    const { jobId, callbackUrl } = await startSearch();
    await postCallback(callbackUrl, { job_id: jobId, result: "done" });
    await runInDurableObject(jobStub(jobId), async (_i, state) => {
      const job = (await state.storage.get<JobRecord>("job"))!;
      job.completed_at = Date.now() - 25 * 60 * 60 * 1000;
      await state.storage.put("job", job);
    });
    expect(await runDurableObjectAlarm(jobStub(jobId))).toBe(true);
    const got = await callTool("get_x_search_result", { job_id: jobId, wait_seconds: 0 });
    expect(got.structuredContent?.status).toBe("not_found");
  });

  it("任务记录里不保存搜索问题", async () => {
    const { jobId } = await startSearch("一个很特别的问题 ABC123");
    const all = await runInDurableObject(jobStub(jobId), async (_i, state) => [...(await state.storage.list()).values()]);
    expect(JSON.stringify(all)).not.toContain("ABC123");
  });
});
