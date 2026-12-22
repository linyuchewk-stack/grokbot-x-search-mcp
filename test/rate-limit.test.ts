import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseRateLimits } from "../src/config";
import { callTool, mockWebhook, testEnv } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("调用次数限制", () => {
  it("超过每天上限时返回错误，不调用 webhook", async () => {
    const { calls } = mockWebhook(200);
    const e = testEnv({ RATE_LIMIT_PER_MINUTE: "2", RATE_LIMIT_PER_DAY: "2" });
    for (let i = 0; i < 2; i++) {
      const ok = await callTool("search_x", { query: `q${i}`, wait_seconds: 0 }, e);
      expect(ok.structuredContent?.status).toBe("pending");
    }
    const blocked = await callTool("search_x", { query: "q3", wait_seconds: 0 }, e);
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]!.text).toContain("调用上限");
    expect(calls).toHaveLength(2);
  });

  it("超过每分钟上限时拒绝", async () => {
    const limiter = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName("minute-test"));
    const limits = { perMinute: 2, perDay: 100 };
    expect((await limiter.admit("a", "q1", limits)).kind).toBe("new");
    expect((await limiter.admit("b", "q2", limits)).kind).toBe("new");
    expect(await limiter.admit("c", "q3", limits)).toMatchObject({ kind: "limited", scope: "minute" });
  });

  it("默认配置（每分钟 5 次、每天 50 次）有效", () => {
    expect(parseRateLimits(env)).toEqual({ ok: true, value: { perMinute: 5, perDay: 50 } });
  });
});
