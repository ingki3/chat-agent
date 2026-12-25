import { configDefaults, defineConfig } from "vitest/config";
import { NoExternalKeys, noExternalKeys } from "./apps/server/test/setup/no-external-keys.js";

// No external key reaches a test (#312, S3): emptied as this config loads — before the reporters, any setup and the
// workers, which all start from this environment — and checked again at the reporters' first step.
noExternalKeys();

// Vitest's own reporters for where it runs (`github-actions` too, on GitHub Actions). On GitHub its annotations stay,
// its job summary does not: the run summary's one table is CI's own (#377, scripts/ci/timing.mjs).
const onGitHub = configDefaults.reporters.includes("github-actions");
type GitHubActions = ["github-actions", { jobSummary: { enabled: boolean } }];
type Json = ["json", { outputFile: string }];

export default defineConfig({
  test: {
    reporters: [
      ...configDefaults.reporters.filter((reporter) => reporter !== "github-actions"),
      ...(onGitHub ? [["github-actions", { jobSummary: { enabled: false } }] satisfies GitHubActions] : []),
      new NoExternalKeys(),
      // Every test's time, for the run summary and the shard's log (#377, principle T6) — in CI only.
      ...(process.env.CI ? [["json", { outputFile: "vitest-results.json" }] satisfies Json] : []),
    ],
    // Principle T7 (#377): no test is retried by itself — a failure shows.
    retry: 0,
    // Where a test runs in CI (#377): untagged tests in the untagged shards, these in the tagged ones. An unknown tag fails.
    tags: [
      {
        name: "slow",
        description: "Over 20 s (principle T6): runs in CI's tagged shards, with a time limit of its own.",
      },
      {
        name: "browser",
        description: "Needs the real Chrome Headless Shell: runs in CI's tagged shard, which installs it.",
      },
    ],
    setupFiles: ["apps/server/test/setup/renders.ts"],
    include: ["apps/*/test/**/*.test.ts", "packages/*/test/**/*.test.ts", "scripts/test/**/*.test.ts"],
  },
});
