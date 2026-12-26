import { describe, expect, it } from "vitest";
import { knownSecrets } from "../src/secrets/known.js";
import { callsScript, closers, fake, outputs, start } from "./helpers/file-tools-app.js";

// A file of its own: near the end of `file-tools.test.ts`, the values its apps had registered slowed this test (#407).
describe("HWP·HWPX text left out (review #120): a secret's beginning before a left-out part is masked", () => {
  it("cut.hwp / cut.hwpx: the first 40 characters of a known secret's base64 never reach the DB, the API or file_read", async () => {
    // The synthetic value of make-hwp-fixtures.py `CUT_SECRET`; the rest of its base64 is inside headers,
    // footers, hidden comments and alternative content.
    const secret = "sk-fixture-hwp-cut-0123456789abcdefABCDEF";
    const head = Buffer.from(secret).toString("base64").slice(0, 40);
    knownSecrets.add(secret);
    closers.push(() => knownSecrets.remove(secret));
    const { app, db, f, upload, get, send } = await start(
      fake(callsScript((id) => [{ call: "file_read", input: { fileId: id } }])),
    );
    const c = app.conversations!.create(f.users.owner.id);
    for (const name of ["cut.hwp", "cut.hwpx"]) {
      const up = await upload(f.cookies.owner, c.id, name);
      await app.fileExtracts!.idle();
      const stored = db.$client
        .prepare(
          "SELECT group_concat(text, '|') AS t, sum(ends_early) AS e FROM file_segments WHERE file_id = ?",
        )
        .get(up.id) as { t: string; e: number };
      expect(stored.t, name).toContain("앞 문장 ");
      expect(stored.t, name).toContain("다음 문장.");
      expect(stored.t, name).not.toContain(head.slice(0, 16));
      // Nothing is cut off (`endsEarly` is for size limits); the kept units next to hidden text have a gap.
      expect(stored.e, name).toBe(0);
      expect(stored.t, name).not.toContain(Buffer.from(secret).toString("base64").slice(40));
      const api = await get(f.cookies.owner, `/api/files/${up.id}/extract`);
      expect(api.body, name).not.toContain(head.slice(0, 16));
      const r = await send(f.cookies.owner, c.id, `/calls ${up.id}`, undefined, [up.id]);
      const read = JSON.stringify(outputs(r)[0]);
      expect(read, name).toContain("다음 문장.");
      expect(read, name).not.toContain(head.slice(0, 16));
    }
  });
});
