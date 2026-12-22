import { DurableObject } from "cloudflare:workers";
import { log } from "./log";
import { countChecks, VERIFY_BUDGET_MS, verifyPosts, type Post } from "./posts";

/** 创建后 30 分钟仍没有结果，状态变为 expired。 */
export const PENDING_TTL_MS = 30 * 60 * 1000;
/** 完成（或过期）后的记录保留 24 小时，之后删除。 */
export const RETENTION_MS = 24 * 60 * 60 * 1000;
/** 等待期间每隔多久重新读一次存储，作为内存唤醒之外的兜底。 */
const POLL_INTERVAL_MS = 2000;

export type JobStatus = "pending" | "done" | "failed" | "expired";
export type JobViewStatus = JobStatus | "not_found";

/** 只保存这些字段。搜索问题另存在 RateLimiterDO 里，24 小时后删除。 */
export interface JobRecord {
  job_id: string;
  status: JobStatus;
  created_at: number;
  completed_at: number | null;
  expired_at: number | null;
  result: string | null;
  error: string | null;
  posts?: Post[];
  /** 正在核对原帖链接时的截止时间；核对完成后为 null。 */
  verifying_until?: number | null;
}

export interface JobView {
  job_id: string;
  status: JobViewStatus;
  result: string | null;
  error: string | null;
  posts: Post[];
  /** pending：已经等了多久；其他状态：从创建到结束用了多久。 */
  elapsed_seconds: number | null;
}

export type CompleteOutcome = "saved" | "duplicate" | "not_found";

const EXPIRED_ERROR = "超过 30 分钟仍没有收到 Grok Bot 的结果。";

export function notFoundView(jobId: string): JobView {
  return { job_id: jobId, status: "not_found", result: null, error: null, posts: [], elapsed_seconds: null };
}

function isVerifying(job: JobRecord): boolean {
  return job.status === "done" && Date.now() < (job.verifying_until ?? 0);
}

function toView(jobId: string, job: JobRecord | undefined): JobView {
  if (!job) return notFoundView(jobId);
  const end = job.completed_at ?? job.expired_at ?? Date.now();
  return {
    job_id: job.job_id,
    status: job.status,
    result: job.status === "done" ? job.result : null,
    error: job.status === "failed" ? job.error : job.status === "expired" ? EXPIRED_ERROR : null,
    posts: job.status === "done" ? (job.posts ?? []) : [],
    elapsed_seconds: Math.max(0, Math.round((end - job.created_at) / 1000)),
  };
}

/** 每个任务一个 Durable Object，保证状态读写一致。 */
export class JobDO extends DurableObject<Env> {
  private waiters = new Set<() => void>();

  private load(): Promise<JobRecord | undefined> {
    return this.ctx.storage.get<JobRecord>("job");
  }

  private notify(): void {
    for (const wake of [...this.waiters]) wake();
  }

  /** 读取任务；如果已超过 30 分钟仍是 pending，就改为 expired（不依赖 alarm 是否已经触发）。 */
  private async refresh(): Promise<JobRecord | undefined> {
    const job = await this.load();
    if (job && job.status === "pending" && Date.now() >= job.created_at + PENDING_TTL_MS) {
      const now = Date.now();
      job.status = "expired";
      job.expired_at = now;
      await this.ctx.storage.put("job", job);
      await this.ctx.storage.setAlarm(now + RETENTION_MS);
      this.notify();
    }
    return job;
  }

  private async finalize(job: JobRecord, status: "done" | "failed", result: string | null, error: string | null) {
    const now = Date.now();
    job.status = status;
    job.result = result;
    job.error = error;
    job.completed_at = now;
    await this.ctx.storage.put("job", job);
    await this.ctx.storage.setAlarm(now + RETENTION_MS);
    this.notify();
  }

  async create(jobId: string): Promise<void> {
    if (await this.load()) throw new Error("job already exists");
    const now = Date.now();
    const job: JobRecord = {
      job_id: jobId,
      status: "pending",
      created_at: now,
      completed_at: null,
      expired_at: null,
      result: null,
      error: null,
    };
    await this.ctx.storage.put("job", job);
    await this.ctx.storage.setAlarm(now + PENDING_TTL_MS);
  }

  /** webhook 明确拒绝（4xx 等）时把任务标为 failed。 */
  async markFailed(jobId: string, error: string): Promise<JobView> {
    const job = await this.refresh();
    if (job && job.status === "pending") await this.finalize(job, "failed", null, error);
    return toView(jobId, job);
  }

  /**
   * 保存机器人回传。第一次有效回传生效；已经 done/failed 的任务不覆盖，返回 duplicate。
   * 已过期（expired）的任务如果之后收到结果，仍然保存。
   */
  async complete(
    jobId: string,
    payload: { result: string; posts: Post[] } | { error: string },
  ): Promise<{ outcome: CompleteOutcome; view: JobView }> {
    const job = await this.refresh();
    if (!job) return { outcome: "not_found", view: toView(jobId, job) };
    if (job.status === "done" || job.status === "failed") {
      return { outcome: "duplicate", view: toView(jobId, job) };
    }
    if ("result" in payload) {
      // 先把结果存下来再核对链接，核对过程出任何问题都不会丢结果。
      job.posts = payload.posts;
      job.verifying_until = payload.posts.length > 0 ? Date.now() + VERIFY_BUDGET_MS : null;
      await this.finalize(job, "done", payload.result, null);
      if (payload.posts.length > 0) this.ctx.waitUntil(this.verifyLinks(jobId, payload.posts));
    }
    else await this.finalize(job, "failed", null, payload.error);
    return { outcome: "saved", view: toView(jobId, job) };
  }

  private async verifyLinks(jobId: string, posts: Post[]): Promise<void> {
    const checked = await verifyPosts(posts);
    const job = await this.load();
    if (!job || job.status !== "done") return;
    job.posts = checked;
    job.verifying_until = null;
    await this.ctx.storage.put("job", job);
    log("links_checked", { job_id: jobId, ...countChecks(checked) });
    this.notify();
  }

  async get(jobId: string): Promise<JobView> {
    return toView(jobId, await this.refresh());
  }

  /** 最多等待 timeoutMs（包括核对链接的几秒）；收到回传会立即被唤醒，同时每 2 秒重新读一次存储兜底。 */
  async wait(jobId: string, timeoutMs: number): Promise<JobView> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      const job = await this.refresh();
      if (!job || (job.status !== "pending" && !isVerifying(job))) return toView(jobId, job);
      const remaining = deadline - Date.now();
      if (remaining <= 0) return toView(jobId, job);
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, Math.min(remaining, POLL_INTERVAL_MS));
        this.waiters.add(wake);
      });
    }
  }

  async alarm(): Promise<void> {
    const job = await this.refresh();
    if (!job) {
      await this.ctx.storage.deleteAll();
      return;
    }
    if (job.status === "pending") {
      await this.ctx.storage.setAlarm(job.created_at + PENDING_TTL_MS);
      return;
    }
    const finishedAt = job.completed_at ?? job.expired_at ?? job.created_at;
    if (Date.now() >= finishedAt + RETENTION_MS) {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    } else {
      await this.ctx.storage.setAlarm(finishedAt + RETENTION_MS);
    }
  }
}
