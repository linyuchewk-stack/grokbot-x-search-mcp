// 用 `wrangler secret put` 设置的密钥。wrangler types 只会根据 wrangler.jsonc 生成变量和绑定，
// 这里补上 secret 的类型（全局 Env 和 Cloudflare.Env 都补）。
interface WorkerSecrets {
  MCP_API_KEY: string;
  GROKBOT_WEBHOOK_URL: string;
  GROKBOT_WEBHOOK_KEY: string;
  CALLBACK_SIGNING_SECRET: string;
  PUBLIC_BASE_URL: string;
}
interface Env extends WorkerSecrets {}
declare namespace Cloudflare {
  interface Env extends WorkerSecrets {}
}
