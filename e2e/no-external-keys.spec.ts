import { expect, test } from "@playwright/test";
import { EXTERNAL_KEY_NAMES } from "../apps/server/src/config.js";

/**
 * #312 (principle S3): the e2e run holds no external key. The workers start without them (playwright.config.ts empties
 * them as it loads), and the server refuses to start with one (`loadConfig`) — so every test of this run talks to a
 * server that got none. Names only, never a value.
 */
test("this worker holds none of the external keys (#312)", () => {
  expect(test.info().config.webServer?.env?.FAKE_RUNTIME_IN_PRODUCTION).toBe("e2e");
  expect(EXTERNAL_KEY_NAMES.filter((name) => !!process.env[name])).toEqual([]);
});
