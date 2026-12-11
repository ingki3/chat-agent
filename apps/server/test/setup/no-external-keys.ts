import { EXTERNAL_KEY_NAMES } from "../../src/config.js";

/**
 * Every external provider key set to "" (#312, principle S3) — what the test runs start their processes with: "not
 * configured" for the server's config, and never filled in from a `.env` (dotenv keeps a variable that is set, empty
 * too — deleting it would let it in). Used by vitest (below) and by playwright.config.ts.
 */
export const NO_EXTERNAL_KEYS: Readonly<Record<string, string>> = Object.fromEntries(
  EXTERNAL_KEY_NAMES.map((name) => [name, ""]),
);

/**
 * vitest's globalSetup: runs in its main process before any worker starts, and the workers are started with this
 * environment — so every test, and every process a test starts, gets none of the keys.
 */
export default function setup() {
  Object.assign(process.env, NO_EXTERNAL_KEYS);
}
