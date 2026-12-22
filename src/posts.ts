/**
 * verified：帖子存在，作者一致。
 * author_mismatch：帖子存在，但作者不是机器人写的那个（author 和 url 已改成实际作者）。
 * not_found：打不开，可能是编造的链接，也可能帖子已删除。
 * unchecked：没有核对成功（超时、被限流、受保护账号，或超出核对数量），不代表链接有问题。
 */
export type LinkCheck = "verified" | "author_mismatch" | "not_found" | "unchecked";

export interface Post {
  author: string | null;
  /** 由帖子 ID 推算出的发帖时间（UTC），不采用机器人写的日期。 */
  posted_at: string | null;
  summary: string | null;
  url: string;
  link_check: LinkCheck;
}

export const MAX_POSTS = 50;
/** Workers 免费计划每次调用最多 50 个子请求，留出余量。 */
export const MAX_LINK_CHECKS = 30;
const MAX_SUMMARY_CHARS = 1000;
const CHECK_CONCURRENCY = 6;
const CHECK_TIMEOUT_MS = 4000;
export const VERIFY_BUDGET_MS = 12_000;

const POST_URL = String.raw`https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(i\/web|\w{1,15})\/status\/(\d{5,20})(?!\d)`;
const HANDLE_RE = /^\w{1,15}$/;
const X_EPOCH_MS = 1288834974657n;

function parsePostUrl(value: string): { id: string; handle: string | null } | null {
  const m = new RegExp(`^${POST_URL}`, "i").exec(value.trim());
  if (!m) return null;
  const handle = m[1]!.toLowerCase();
  return { id: m[2]!, handle: handle === "i" || handle === "i/web" ? null : m[1]! };
}

function postUrl(handle: string | null, id: string): string {
  return `https://x.com/${handle ?? "i"}/status/${id}`;
}

/** X 的帖子 ID 高位是毫秒时间戳；早期的短 ID 不适用，返回 null。 */
export function postedAt(id: string): string | null {
  if (id.length < 15) return null;
  const date = new Date(Number((BigInt(id) >> 22n) + X_EPOCH_MS));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return [...value.trim()].slice(0, max).join("");
}

/**
 * 合并机器人给的 posts 和 result 正文里出现的帖子链接，按帖子 ID 去重。
 * posts 是可选的：格式不对的条目直接跳过，不因此拒收整个结果。
 */
export function collectPosts(rawPosts: unknown, result: string): Post[] {
  const byId = new Map<string, Post>();
  const add = (url: string, claimedAuthor: string | null, summary: string | null) => {
    const parsed = parsePostUrl(url);
    if (!parsed || byId.has(parsed.id) || byId.size >= MAX_POSTS) return;
    const claimed = claimedAuthor?.replace(/^@/, "") ?? "";
    const author = HANDLE_RE.test(claimed) ? claimed : parsed.handle;
    byId.set(parsed.id, {
      author,
      posted_at: postedAt(parsed.id),
      summary,
      url: postUrl(parsed.handle ?? author, parsed.id),
      link_check: "unchecked",
    });
  };

  if (Array.isArray(rawPosts)) {
    for (const item of rawPosts) {
      if (typeof item !== "object" || item === null) continue;
      const p = item as Record<string, unknown>;
      if (typeof p.url === "string") add(p.url, text(p.author, 50), text(p.summary, MAX_SUMMARY_CHARS));
    }
  }
  for (const m of result.matchAll(new RegExp(POST_URL, "gi"))) add(m[0], null, null);
  return [...byId.values()];
}

/** 用 X 公开的 oEmbed 接口核对一条帖子。只会请求 publish.x.com，不会访问机器人给的任意地址。 */
async function checkPost(post: Post, deadline: number): Promise<Post> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return post;
  try {
    const target = `https://publish.x.com/oembed?omit_script=1&url=${encodeURIComponent(post.url)}`;
    const res = await fetch(target, { signal: AbortSignal.timeout(Math.min(remaining, CHECK_TIMEOUT_MS)) });
    if (!res.ok) {
      await res.body?.cancel();
      return res.status === 404 ? { ...post, link_check: "not_found" } : post;
    }
    const { author_url } = (await res.json()) as { author_url?: unknown };
    const actual = typeof author_url === "string" ? author_url.split("/").pop() ?? "" : "";
    if (!HANDLE_RE.test(actual)) return post;
    const same = post.author === null || post.author.toLowerCase() === actual.toLowerCase();
    const id = parsePostUrl(post.url)!.id;
    return { ...post, author: actual, url: postUrl(actual, id), link_check: same ? "verified" : "author_mismatch" };
  } catch {
    return post;
  }
}

/** 核对失败不会抛错，对应的帖子保持 unchecked。 */
export async function verifyPosts(posts: Post[]): Promise<Post[]> {
  const deadline = Date.now() + VERIFY_BUDGET_MS - 2000;
  const out = [...posts];
  let next = 0;
  const worker = async () => {
    while (next < Math.min(out.length, MAX_LINK_CHECKS)) {
      const i = next++;
      out[i] = await checkPost(out[i]!, deadline);
    }
  };
  await Promise.all(Array.from({ length: CHECK_CONCURRENCY }, worker));
  return out;
}

export function countChecks(posts: Post[]): Record<LinkCheck, number> {
  const counts = { verified: 0, author_mismatch: 0, not_found: 0, unchecked: 0 };
  for (const p of posts) counts[p.link_check]++;
  return counts;
}
