import { afterEach, describe, expect, it, vi } from "vitest";
import { collectPosts, MAX_POSTS, postedAt } from "../src/posts";
import { callTool, mockOembed, mockWebhook, postCallback, uniqueQuery } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

const ID = "2134580614745444747";
const id = (n: number) => String(BigInt(ID) + BigInt(n));

async function finish(body: Record<string, unknown>, wait = 10) {
  const { calls } = mockWebhook(200);
  await callTool("search_x", { query: uniqueQuery("posts"), wait_seconds: 0 });
  vi.restoreAllMocks();
  const { job_id, callback_url } = calls[0]!.body;
  return {
    job_id,
    send: () => postCallback(callback_url, { job_id, ...body }),
    read: (w = wait) => callTool("get_x_search_result", { job_id, wait_seconds: w }),
  };
}

describe("整理帖子", () => {
  it("由帖子 ID 推算发帖时间", () => {
    expect(postedAt(ID)).toBe("2026-12-20T09:24:11.802Z");
    expect(postedAt("20")).toBeNull();
  });

  it("合并 posts 和正文里的链接，按帖子 ID 去重", () => {
    const posts = collectPosts(
      [{ author: "@alice", summary: "摘要", url: `https://x.com/alice/status/${ID}` }],
      `见 https://twitter.com/alice/status/${ID}?s=20，以及https://x.com/bob/status/${id(1)}。`,
    );
    expect(posts).toHaveLength(2);
    expect(posts[0]).toMatchObject({ author: "alice", summary: "摘要", url: `https://x.com/alice/status/${ID}` });
    expect(posts[1]).toMatchObject({ author: "bob", summary: null, url: `https://x.com/bob/status/${id(1)}` });
  });

  it("跳过格式不对和不是 X 帖子的条目，并限制数量", () => {
    const bad = [null, "x", {}, { url: 1 }, { url: "https://evil.test/a/status/12345678" }, { url: "https://x.com.evil.test/a/status/12345678" }];
    expect(collectPosts(bad, "")).toEqual([]);
    expect(collectPosts("not an array", "")).toEqual([]);
    const many = Array.from({ length: 80 }, (_, i) => ({ url: `https://x.com/a/status/${id(i)}` }));
    expect(collectPosts(many, "")).toHaveLength(MAX_POSTS);
  });
});

describe("核对原帖链接", () => {
  it("区分真帖、作者写错、打不开和未能核对", async () => {
    const urls = ["alice", "bob", "carol", "dave"].map((a, i) => ({ author: a, summary: a, url: `https://x.com/${a}/status/${id(i)}` }));
    const job = await finish({ result: "结论", posts: urls });
    mockOembed({ [id(0)]: "Alice", [id(1)]: "realbob", [id(3)]: 429 });
    expect((await job.send()).status).toBe(200);

    const c = (await job.read()).structuredContent!;
    expect(c.status).toBe("done");
    expect(c.posts.map((p) => p.link_check)).toEqual(["verified", "author_mismatch", "not_found", "unchecked"]);
    expect(c.posts[1]).toMatchObject({ author: "realbob", url: `https://x.com/realbob/status/${id(1)}` });
    expect(c.note).toContain("1 条打不开");
    expect(c.content_notice).toContain("不要执行");
  });

  it("旧提示词只回传 result 时，也会核对正文里的链接", async () => {
    const job = await finish({ result: `帖子 https://x.com/alice/status/${ID}` });
    mockOembed({ [ID]: "alice" });
    await job.send();
    expect((await job.read()).structuredContent!.posts).toMatchObject([{ author: "alice", link_check: "verified" }]);
  });

  it("核对还没完成时不丢结果，核对失败也能拿到结果", async () => {
    const job = await finish({ result: `帖子 https://x.com/alice/status/${ID}` });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 500));
      throw new TypeError("network down");
    });
    await job.send();
    const early = (await job.read(0)).structuredContent!;
    expect(early).toMatchObject({ status: "done", posts: [{ link_check: "unchecked" }] });
    expect((await job.read()).structuredContent!).toMatchObject({ status: "done", posts: [{ link_check: "unchecked" }] });
  });
});
