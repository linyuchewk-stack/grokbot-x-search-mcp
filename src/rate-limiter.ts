import { DurableObject } from "cloudflare:workers";
import type { RateLimits } from "./config";

interface RateState {
  minuteKey: number;
  minuteCount: number;
  dayKey: number;
  dayCount: number;
}

export type TakeResult = { ok: true } | { ok: false; scope: "minute" | "day"; retryAfterSeconds: number };

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** 全局唯一的限流计数器（按 UTC 自然分钟和 UTC 自然日计数）。只有放行的调用才计数。 */
export class RateLimiterDO extends DurableObject<Env> {
  async take(limits: RateLimits): Promise<TakeResult> {
    const now = Date.now();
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
    if (state.dayCount >= limits.perDay) {
      return { ok: false, scope: "day", retryAfterSeconds: Math.ceil(((dayKey + 1) * DAY_MS - now) / 1000) };
    }
    if (state.minuteCount >= limits.perMinute) {
      return { ok: false, scope: "minute", retryAfterSeconds: Math.ceil(((minuteKey + 1) * MINUTE_MS - now) / 1000) };
    }
    state.minuteCount += 1;
    state.dayCount += 1;
    await this.ctx.storage.put("state", state);
    return { ok: true };
  }
}
