import { configDefaults, defineConfig } from "vitest/config";
import { NoExternalKeys, noExternalKeys } from "./apps/server/test/setup/no-external-keys.js";

// No external key reaches a test (#312, S3): emptied as this config loads — before the reporters, any setup and the
// workers, which all start from this environment — and checked again at the reporters' first step.
noExternalKeys();

export default defineConfig({
  test: {
    // Vitest's own reporters for where it runs (`github-actions` too, on GitHub Actions), then the check.
    reporters: [...configDefaults.reporters, new NoExternalKeys()],
    setupFiles: ["apps/server/test/setup/renders.ts"],
    include: ["apps/*/test/**/*.test.ts", "packages/*/test/**/*.test.ts", "scripts/test/**/*.test.ts"],
  },
});
