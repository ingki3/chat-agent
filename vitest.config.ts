import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // No external key reaches a test (#312, S3): emptied before the workers start.
    globalSetup: ["apps/server/test/setup/no-external-keys.ts"],
    setupFiles: ["apps/server/test/setup/renders.ts"],
    include: ["apps/*/test/**/*.test.ts", "packages/*/test/**/*.test.ts", "scripts/test/**/*.test.ts"],
  },
});
