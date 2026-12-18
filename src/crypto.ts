const encoder = new TextEncoder();

async function sha256(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", encoder.encode(value));
}

/**
 * 固定时间比较两个字符串。先各自做 SHA-256，得到等长的摘要再比较，
 * 这样长度不同也不会提前返回，避免通过响应时间推测密钥。
 */
export async function timingSafeEqualString(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256(a), sha256(b)]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

function base64url(bytes: ArrayBuffer): string {
  let binary = "";
  for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 回传地址中的 token：用 CALLBACK_SIGNING_SECRET 对 job_id 计算 HMAC-SHA256。 */
export async function callbackToken(secret: string, jobId: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return base64url(await crypto.subtle.sign("HMAC", key, encoder.encode(jobId)));
}

export async function verifyCallbackToken(secret: string, jobId: string, token: string): Promise<boolean> {
  if (!secret) return false;
  return timingSafeEqualString(await callbackToken(secret, jobId), token);
}

const JOB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** job_id 使用 crypto.randomUUID()（122 位随机数），不可预测。 */
export function newJobId(): string {
  return crypto.randomUUID();
}

export function isValidJobId(value: string): boolean {
  return JOB_ID_RE.test(value);
}
