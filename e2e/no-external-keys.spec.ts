import { expect, test } from "@playwright/test";
import { assertNoExternalKeys } from "../apps/server/test/setup/no-external-keys.js";

/**
 * #312 (principle S3): the e2e run holds no external key. The workers start without them (playwright.config.ts empties
 * them as it loads, dotenv told not to override), and the server refuses to start with one (`loadConfig`) — so every
 * test of this run talks to a server that got none. Names only, never a value.
 */
test("this worker holds none of the external keys, and the server is given them empty (#312)", () => {
  assertNoExternalKeys(process.env, "this e2e worker");
  const server = test.info().config.webServer?.env ?? {};
  expect(server.FAKE_RUNTIME_IN_PRODUCTION).toBe("e2e");
  assertNoExternalKeys(server, "the e2e server's environment");
});
