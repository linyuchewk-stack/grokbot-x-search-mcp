import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // 测试用的假密钥，只在本地测试中使用。
        bindings: {
          MCP_API_KEY: "test-mcp-key",
          GROKBOT_WEBHOOK_URL: "https://grokbot.test/routines/webhook",
          GROKBOT_WEBHOOK_KEY: "test-webhook-key",
          CALLBACK_SIGNING_SECRET: "test-signing-secret",
          PUBLIC_BASE_URL: "https://mcp.test",
        },
      },
    }),
  ],
  test: {
    testTimeout: 30_000,
  },
});
