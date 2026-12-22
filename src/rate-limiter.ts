import { DurableObject } from "cloudflare:workers";
import type { RateLimits } from "./config";

interface RateState {
  minuteKey: number;
  minuteCount: number;
  dayKey: number;
  dayCount: number;
}

/** 最近的一次搜索。搜索问题只保存在这里，24 小时后删除。 */
export interface RecentSearch {
  job_id: string;
  query: string;
  created_at: number;
}

type Blocked = { kind: "limited"; scope: "minute" | "day"; retryAfterSeconds: number };
export type AdmitResult = { kind: "new" } | { kind: "existing"; job_id: string } | Blocked;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
export const RECENT_RETENTION_MS = DAY_MS;
/** 这段时间内的相同问题直接返回已有任务，不重复发起搜索。 */
export const DEDUPE_WINDOW_MS = 10 * MINUTE_MS;
const PREFIX = "recent:";

function normalizeQuery(query: string): string {
  return query.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * 全局唯一：决定一次 search_x 能否发起。去重、限流、登记在同一个对象里完成，
 * 避免两个同时到达的相同请求都被放行。（类名沿用首次部署时的名字，改名需要迁移。）
 */
export class RateLimiterDO extends DurableObject<Env> {
  /** ignoreJobId：已确认失败或过期的任务，不再当作可复用的结果。 */
  async admit(jobId: string, query: string, limits: RateLimits, ignoreJobId?: string): Promise<AdmitResult> {
    const now = Date.now();
    const normalized = normalizeQuery(query);
    const same = (await this.recent()).find(
      (r) => r.job_id !== ignoreJobId && now - r.created_at < DEDUPE_WINDOW_MS && normalizeQuery(r.query) === normalized,
    );
    if (same) return { kind: "existing", job_id: same.job_id };

    const blocked = await this.take(limits, now);
    if (blocked) return blocked;

    const entry: RecentSearch = { job_id: jobId, query, created_at: now };
    await this.ctx.storage.put(`${PREFIX}${now}:${jobId}`, entry);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + RECENT_RETENTION_MS);
    return { kind: "new" };
  }

  /** 最近 24 小时的搜索，最新的在前。 */
  async recent(): Promise<RecentSearch[]> {
    const cutoff = Date.now() - RECENT_RETENTION_MS;
    const all = await this.ctx.storage.list<RecentSearch>({ prefix: PREFIX });
    return [...all.values()].filter((r) => r.created_at > cutoff).reverse();
  }

  /** 删除超过 24 小时的搜索问题。 */
  async alarm(): Promise<void> {
    const cutoff = Date.now() - RECENT_RETENTION_MS;
    let oldest: number | null = null;
    for (const [key, r] of await this.ctx.storage.list<RecentSearch>({ prefix: PREFIX })) {
      if (r.created_at <= cutoff) await this.ctx.storage.delete(key);
      else oldest = Math.min(oldest ?? r.created_at, r.created_at);
    }
    if (oldest !== null) await this.ctx.storage.setAlarm(oldest + RECENT_RETENTION_MS);
  }

  /** 按 UTC 自然分钟和自然日计数，只有放行的调用才计数。返回 null 表示放行。 */
  private async take(limits: RateLimits, now: number): Promise<Blocked | null> {
    const minuteKey = Math.floor(now / MINUTE_MS);
    const dayKey = Math.floor(now / DAY_MS);
    const state: RateState = (await this.ctx.storage.get<RateState>("state")) ?? {
      minuteKey,
      minuteCount: 0,
      dayKey,
      dayCount: 0,
    };
    if (state.minuteKey !== minuteKey) {
      state.minuteKey = minuteKey;
      state.minuteCount = 0;
    }
    if (state.dayKey !== dayKey) {
      state.dayKey = dayKey;
      state.dayCount = 0;
    }
    const secondsUntil = (t: number) => Math.ceil((t - now) / 1000);
    if (state.dayCount >= limits.perDay) {
      return { kind: "limited", scope: "day", retryAfterSeconds: secondsUntil((dayKey + 1) * DAY_MS) };
    }
    if (state.minuteCount >= limits.perMinute) {
      return { kind: "limited", scope: "minute", retryAfterSeconds: secondsUntil((minuteKey + 1) * MINUTE_MS) };
    }
    state.minuteCount += 1;
    state.dayCount += 1;
    await this.ctx.storage.put("state", state);
    return null;
  }
}
