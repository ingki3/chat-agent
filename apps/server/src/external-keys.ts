/**
 * Every external provider key (#312, principle S3) — the one list the test runs empty and the e2e run refuses: the
 * runtime credentials and the skills' secrets this server's config reads (`config.ts`, `SKILL_SECRET_NAMES`), and the
 * keys the runtime SDKs read from the environment by themselves. Free of imports on purpose: both test configs load it
 * as source, before anything is built. `apps/server/test/no-external-keys.test.ts` checks it equals what the config
 * reads — a secret added to a skill, or a key added to the config, fails it until it is listed here.
 */
export const EXTERNAL_KEY_NAMES: readonly string[] = [
  // The runtime credentials (config.ts: the one-time import, docs/ops.md §11).
  "CLAUDE_API_KEY",
  "CLAUDE_OAUTH_TOKEN",
  "CODEX_API_KEY",
  // The skills' secrets (`SKILL_SECRET_NAMES`).
  "ALPHAVANTAGE_API_KEY",
  "GEMINI_API_KEY",
  "NAVER_CLIENT_ID",
  "NAVER_CLIENT_SECRET",
  "OPENDART_API_KEY",
  "OPENROUTER_API_KEY",
  "SEC_USER_AGENT",
  "SERPER_API_KEY",
  // The answer map's browser key (#362, config.ts): seen by the browser by design, still a provider's key — empty in
  // every test run like the rest.
  "NCP_MAPS_CLIENT_ID",
  // Read by the runtime SDKs on their own.
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
];
