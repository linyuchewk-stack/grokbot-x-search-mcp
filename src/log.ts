/**
 * 结构化日志。只记录事件名、job_id、状态码这类信息；
 * 不记录任何密钥、完整的回传地址或 webhook 地址，也不记录搜索问题和结果正文。
 */
export function log(event: string, fields: Record<string, string | number | boolean | null>): void {
  console.log(JSON.stringify({ event, ...fields }));
}
