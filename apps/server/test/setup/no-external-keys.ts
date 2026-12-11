import type { Reporter } from "vitest/node";
import { EXTERNAL_KEY_NAMES } from "../../src/external-keys.js";

/**
 * What the test runs start every process with (#312, principle S3), set by vitest.config.ts and playwright.config.ts
 * as they load: each external key "" — "not configured" for the server's config, and never filled in from a `.env`
 * (dotenv keeps a variable that is set; deleting it would let it in) — and `DOTENV_OVERRIDE=false`: dotenv takes its
 * override from the environment, so a shell's `true` would let a `.env` refill them in the server and its CLIs.
 * Free of package imports (the list is source too): both configs load it before anything is built.
 */
export const TEST_ENV: Readonly<Record<string, string>> = {
  ...Object.fromEntries(EXTERNAL_KEY_NAMES.map((name) => [name, ""])),
  DOTENV_OVERRIDE: "false",
};

/** Sets `TEST_ENV` in `env` — the runner's own as its config loads, so everything it starts begins from it. */
export function noExternalKeys(env: Record<string, string | undefined> = process.env): void {
  Object.assign(env, TEST_ENV);
}

/** The external keys `env` holds a value for, by name (a value is never read out). */
export const keysIn = (env: Record<string, string | undefined>): string[] =>
  EXTERNAL_KEY_NAMES.filter((name) => !!env[name]);

/** Throws, naming them, when `env` holds an external key or lets dotenv override a set variable. */
export function assertNoExternalKeys(env: Record<string, string | undefined>, where: string): void {
  const held = keysIn(env);
  if (held.length) throw new Error(`external keys in ${where} (#312): ${held.join(", ")}`);
  if (env.DOTENV_OVERRIDE !== "false") throw new Error(`DOTENV_OVERRIDE is not "false" in ${where} (#312)`);
}

/**
 * A vitest reporter checking the runner itself at the earliest point it can be seen — `onInit`, before any setup file,
 * global setup or worker: the config emptied the keys as it loaded. A run where it did not fails at once.
 */
export class NoExternalKeys implements Reporter {
  onInit(): void {
    assertNoExternalKeys(process.env, "the vitest runner");
  }
}
