import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DB_FILE } from "../src/backup/backup.js";
import { createMasterKey } from "../src/crypto/secrets.js";
import { backupNow, DAY, layout, send, start } from "./helpers/backup-app.js";
import { createFamily } from "./helpers/permission-matrix.js";

// A file of its own: near the end of `backup.test.ts`, the values its apps had registered slowed these tests (#407).
describe("retention when backups keep failing (#37 review P2)", () => {
  it("30 days of failures: the deleted conversation leaves every backup, the admins are told each time", async () => {
    const L = layout();
    createMasterKey(L.keyPath);
    let clock = Date.UTC(2026, 10, 11, 18, 30);
    let failing = false;
    const one = await start({
      ...L,
      backup: {
        now: () => clock,
        afterDbSnapshot: async () => {
          if (failing) throw new Error("disk");
        },
      },
    });
    const f = await createFamily(one.app);
    const conv = one.app.conversations!.create(f.users.owner.id);
    one.app.conversations!.append(conv.id, {
      role: "user",
      parts: [{ type: "text", text: "GONE-IN-7-DAYS-37" }],
    });
    await backupNow(one.app, f.cookies.admin);
    await send(one.app, f.cookies.owner, "DELETE", `/api/conversations/${conv.id}`);
    failing = true;
    const holders = () =>
      fs
        .readdirSync(L.backupDir)
        .filter((id) => fs.readFileSync(path.join(L.backupDir, id, DB_FILE)).includes("GONE-IN-7-DAYS-37"));
    for (let day = 1; day <= 30; day++) {
      clock += DAY;
      expect((await one.app.backups!.run("scheduled")).ok).toBe(false);
      expect(holders().length, `day ${day}`).toBe(day < 7 ? 1 : 0);
    }
    expect(fs.readdirSync(L.backupDir)).toEqual([]);
    const warnings = (userId: string) =>
      one.storage.db.$client
        .prepare("SELECT body, url FROM notifications WHERE user_id = ? AND kind = 'system_warning'")
        .all(userId) as { body: string; url: string }[];
    const mine = warnings(f.users.admin.id);
    expect(mine.filter((n) => n.body.includes("백업에 실패했어요"))).toHaveLength(30);
    expect(mine.filter((n) => n.body.includes("백업이 하나도 남지 않았어요")).length).toBe(30 - 6);
    expect(new Set(mine.map((n) => n.url))).toEqual(new Set(["/admin?tab=backup"]));
    // Members are not told.
    const member = warnings(f.users.owner.id).map((n) => ({ kind: "system_warning", ...n }));
    expect(member.filter((n) => n.kind === "system_warning")).toEqual([]);
  });

  it("a server that was off: expired backups go at start, before any new backup", async () => {
    const L = layout();
    createMasterKey(L.keyPath);
    let clock = Date.UTC(2026, 10, 11, 18, 30);
    const one = await start({ ...L, backup: { now: () => clock } });
    const f = await createFamily(one.app);
    await backupNow(one.app, f.cookies.admin);
    await one.close();
    clock += 10 * DAY;
    const two = await start({ ...L, backup: { now: () => clock, schedule: true, catchUpMs: DAY } });
    await two.app.ready();
    expect(fs.readdirSync(L.backupDir)).toEqual([]);
  });
});
