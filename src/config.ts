/** Grok Bot 文档：单个例行任务每小时最多运行 200 次（所有例行任务合计 300 次）。 */
export const GROKBOT_ROUTINE_HOURLY_LIMIT = 200;

export interface RateLimits {
  perMinute: number;
  perDay: number;
}

export interface SearchConfig {
  baseUrl: string;
  webhookUrl: string;
  webhookKey: string;
  callbackSecret: string;
  limits: RateLimits;
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

function parsePositiveInt(raw: unknown): number | null {
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

export function parseRateLimits(env: Env): Result<RateLimits> {
  const perMinute = parsePositiveInt(env.RATE_LIMIT_PER_MINUTE);
  const perDay = parsePositiveInt(env.RATE_LIMIT_PER_DAY);
  if (perMinute === null || perDay === null) {
    return { ok: false, error: "调用次数上限配置无效：RATE_LIMIT_PER_MINUTE 和 RATE_LIMIT_PER_DAY 必须是正整数。" };
  }
  if (perMinute > perDay) {
    return { ok: false, error: "调用次数上限配置无效：每分钟上限不能大于每天上限。" };
  }
  // 一小时内最多可能发起的次数，必须低于 Grok Bot 单个例行任务的每小时上限。
  if (Math.min(perMinute * 60, perDay) >= GROKBOT_ROUTINE_HOURLY_LIMIT) {
    return {
      ok: false,
      error: `调用次数上限配置无效：一小时内可能发起的次数必须低于 Grok Bot 例行任务的上限 ${GROKBOT_ROUTINE_HOURLY_LIMIT} 次。`,
    };
  }
  return { ok: true, value: { perMinute, perDay } };
}

function parseHttpsUrl(raw: unknown): URL | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** search_x 需要的全部配置。任何一项无效都拒绝请求，不在没有限制或缺少密钥的情况下运行。 */
export function loadSearchConfig(env: Env): Result<SearchConfig> {
  const limits = parseRateLimits(env);
  if (!limits.ok) return limits;

  const base = parseHttpsUrl(env.PUBLIC_BASE_URL);
  if (!base) {
    return { ok: false, error: "PUBLIC_BASE_URL 未配置或不是 https 地址。" };
  }
  const webhook = parseHttpsUrl(env.GROKBOT_WEBHOOK_URL);
  if (!webhook) return { ok: false, error: "GROKBOT_WEBHOOK_URL 未配置或不是 https 地址。" };
  if (!env.GROKBOT_WEBHOOK_KEY) return { ok: false, error: "GROKBOT_WEBHOOK_KEY 未配置。" };
  if (!env.CALLBACK_SIGNING_SECRET) return { ok: false, error: "CALLBACK_SIGNING_SECRET 未配置。" };

  return {
    ok: true,
    value: {
      baseUrl: base.origin,
      webhookUrl: webhook.toString(),
      webhookKey: env.GROKBOT_WEBHOOK_KEY,
      callbackSecret: env.CALLBACK_SIGNING_SECRET,
      limits: limits.value,
    },
  };
}
