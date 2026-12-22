import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RecentSearch } from "../src/rate-limiter";
import { callTool, mockWebhook, postCallback, type ToolResult } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

const limiter = () => env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName("global"));

/** 把所有登记过的搜索往前挪，模拟时间过去。 */
async function age(ms: number) {
  await runInDurableObject(limiter(), async (_i, state) => {
    for (const [key, r] of await state.storage.list<RecentSearch>({ prefix: "recent:" })) {
      await state.storage.put(key, { ...r, created_at: r.created_at - ms });
    }
  });
}

type Recent = { searches: { job_id: string; query: string; status: string }[]; total: number };
const listRecent = async (args = {}) => (await callTool("list_recent_searches", args)).structuredContent as unknown as Recent;
const jobId = (r: ToolResult) => r.structuredContent!.job_id!;

describe("相同问题不重复搜索", () => {
  it("10 分钟内返回已有任务，只调用一次 webhook", async () => {
    const { calls } = mockWebhook(200);
    const first = await callTool("search_x", { query: "Gemini  Helium 评价", wait_seconds: 0 });
    const second = await callTool("search_x", { query: " gemini helium 评价 ", wait_seconds: 0 });
    expect(jobId(second)).toBe(jobId(first));
    expect(second.structuredContent!.note).toContain("没有重复发起");
    expect(calls).toHaveLength(1);

    await age(11 * 60 * 1000);
    const later = await callTool("search_x", { query: "Gemini Helium 评价", wait_seconds: 0 });
    expect(jobId(later)).not.toBe(jobId(first));
    expect(calls).toHaveLength(2);
  });

  it("同时到达的相同请求只放行一个", async () => {
    const { calls } = mockWebhook(200);
    const all = await Promise.all([1, 2, 3].map(() => callTool("search_x", { query: "并发", wait_seconds: 0 })));
    expect(new Set(all.map(jobId)).size).toBe(1);
    expect(all.every((r) => r.structuredContent!.status === "pending")).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("上一次失败时允许重新搜索", async () => {
    mockWebhook(401);
    const failed = await callTool("search_x", { query: "会失败", wait_seconds: 0 });
    expect(failed.structuredContent!.status).toBe("failed");
    vi.restoreAllMocks();
    const { calls } = mockWebhook(200);
    const retry = await callTool("search_x", { query: "会失败", wait_seconds: 0 });
    expect(retry.structuredContent!.status).toBe("pending");
    expect(jobId(retry)).not.toBe(jobId(failed));
    expect(calls).toHaveLength(1);
  });
});

describe("list_recent_searches", () => {
  it("列出问题和状态，最新的在前，且不调用 webhook", async () => {
    const { calls } = mockWebhook(200);
    const a = jobId(await callTool("search_x", { query: "较早的问题", wait_seconds: 0 }));
    await postCallback(calls.at(-1)!.body.callback_url, { job_id: a, result: "完成" });
    await new Promise((r) => setTimeout(r, 5));
    const b = jobId(await callTool("search_x", { query: "较新的问题", wait_seconds: 0 }));

    const { searches } = await listRecent({ limit: 2 });
    expect(searches).toMatchObject([
      { job_id: b, query: "较新的问题", status: "pending" },
      { job_id: a, query: "较早的问题", status: "done" },
    ]);
    expect(calls).toHaveLength(2);
  });

  it("24 小时后不再列出，并从存储里删除搜索问题", async () => {
    mockWebhook(200);
    await callTool("search_x", { query: "要被删除的问题", wait_seconds: 0 });
    await age(25 * 60 * 60 * 1000);
    expect(await listRecent()).toEqual({ searches: [], total: 0 });
    expect(await runDurableObjectAlarm(limiter())).toBe(true);
    const left = await runInDurableObject(limiter(), async (_i, state) => (await state.storage.list({ prefix: "recent:" })).size);
    expect(left).toBe(0);
  });
});
