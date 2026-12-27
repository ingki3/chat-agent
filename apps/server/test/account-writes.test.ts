import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCOUNT_HEADER, CSRF_HEADER } from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE } from "../src/auth/plugin.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { createFamily, fastifyRoutes, type Family } from "./helpers/permission-matrix.js";

/**
 * #510: the page says with its writes whose they are, and the server refuses them in another account's session. That
 * holds only while no write of the server is left out — so the routes are read from the app itself: a new one is in
 * here the day it is added, and one that answers anything else fails.
 */

/** The only writes that work without an app login. A new one has to be added here on purpose. */
const BEFORE_LOGIN = [
  "POST /api/access/admin-email/confirm",
  "POST /api/auth/access-login",
  "POST /api/auth/login",
  "POST /api/auth/logout",
  "POST /api/auth/setup",
];
/** The answer to an address that is no route (`/api`, `/api*`): nothing there to refuse. */
const NO_ROUTE = / \/api\*?$/;
/** Writes no screen makes: read from the app like the others. */
const NO_SCREEN = [
  "PATCH /api/admin/connections/:id",
  "PATCH /api/connections/:id",
  "PUT /api/admin/users/:id/skills",
];

describe.each([
  { server: "as in use", env: {} },
  { server: "with the scripted runtime", env: { FAKE_RUNTIME: "1" } },
])("every write of the server, $server (#510)", ({ env }) => {
  const db = createTestDb();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-account-writes-"));
  let f: Family;
  let writes: string[];
  let guarded: string[];

  beforeAll(async () => {
    const config = loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir, PUBLIC_LINKS_ENABLED: "1", ...env });
    f = await createFamily(await buildApp(config, { db, logger: false }));
    writes = fastifyRoutes(f.app).filter((r) => !/^(GET|HEAD|OPTIONS) /.test(r) && !NO_ROUTE.test(r));
    guarded = writes.filter((r) => !BEFORE_LOGIN.includes(r));
  });
  afterAll(async () => {
    await f?.app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  /** The routes by their answer to a request made for `claimed` in the session of `cookie`, and what they wrote. */
  async function answers(cookie: string | undefined, claimed: string) {
    const changes = () => db.$client.prepare("SELECT total_changes() AS n").get();
    const before = changes();
    const by: Record<string, string[]> = {};
    for (const route of guarded) {
      const [method, pattern] = route.split(" ") as ["POST", string];
      const res = await f.app.inject({
        method,
        url: pattern.replace(/:[A-Za-z]+/g, "some-id").replace("*", "some-id"),
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
          [CSRF_HEADER]: "1",
          [ACCOUNT_HEADER]: claimed,
          ...(cookie ? { cookie } : {}),
        },
      });
      (by[`${res.statusCode} ${res.body}`] ??= []).push(route);
    }
    expect(changes()).toEqual(before);
    return by;
  }

  it("the list is whole: the writes before a login, and those no screen makes, are in it", () => {
    expect(writes.length).toBeGreaterThan(100);
    expect(writes).toEqual(expect.arrayContaining([...BEFORE_LOGIN, ...NO_SCREEN]));
  });

  it.each(["admin", "stranger"] as const)(
    "made for another account in the session of %s: 409 account_mismatch, nothing written",
    async (who) => {
      expect(await answers(f.cookies[who], f.users.owner.id)).toEqual({
        '409 {"error":"account_mismatch"}': guarded,
      });
    },
  );

  it("without a login: 401 first, nothing written", async () => {
    expect(await answers(undefined, f.users.owner.id)).toEqual({
      '401 {"error":"unauthenticated"}': guarded,
    });
  });

  it("in a session with a temporary password: 403 first, nothing written", async () => {
    f.app.users!.setPassword(f.users.shared.id, "synthetic-hash", { mustChange: true });
    const cookie = `${SESSION_COOKIE}=${f.app.users!.createSession(f.users.shared.id)}`;
    const change = "POST /api/auth/password";
    expect(await answers(cookie, f.users.owner.id)).toEqual({
      '403 {"error":"password_change_required"}': guarded.filter((r) => r !== change),
      '409 {"error":"account_mismatch"}': [change],
    });
  });
});
