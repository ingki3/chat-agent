import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { knownSecrets, scanStats } from "../src/secrets/known.js";
import { FileTools } from "../src/files/text.js";
import { REPORT_PAGE12 } from "../src/runtime/fake-files.js";
import { closers, fake, start } from "./helpers/file-tools-app.js";
import { xlsxOf } from "./helpers/xlsx.js";

/**
 * #769: reading a file of very many short lines looks for the known values a few times, not once for each place of each
 * line — and gives exactly what looking one by one gives. `how.plain`: the same app, the same stored text, with the
 * one-by-one function (`scrubOneByOne`) in the place of the product's. Made-up values only.
 */
const how = vi.hoisted(() => ({ plain: false, used: 0 }));
vi.mock("../src/secrets/known.js", async (original) => {
  const real = await original<typeof import("../src/secrets/known.js")>();
  const { scrubOneByOne } = await import("./helpers/scrub-one-by-one.js");
  const scrubKnownDeep: typeof real.scrubKnownDeep = (value, opts) => {
    if (!how.plain) return real.scrubKnownDeep(value, opts);
    how.used++;
    return scrubOneByOne(value, opts);
  };
  return { ...real, scrubKnownDeep };
});
beforeEach(() => {
  how.plain = false;
});

const add = (value: string, opts: { fresh?: boolean } = {}) => {
  knownSecrets.add(value, opts);
  closers.push(() => knownSecrets.remove(value));
  return value;
};
/** The scrubbed text kept in memory is no longer current: the next read makes it again. */
const forget = () => add(`made-up-run-${crypto.randomBytes(9).toString("hex")}`, { fresh: true });

/** An app with these files extracted and sent with a message, and the tools of a run that may read them. */
async function reading(files: [name: string, body?: Buffer][]) {
  const h = await start(fake());
  const owner = h.f.users.owner.id;
  const c = h.app.conversations!.create(owner);
  const ids: string[] = [];
  for (const [name, body] of files) ids.push((await h.upload(h.f.cookies.owner, c.id, name, body)).id);
  await h.app.fileExtracts!.idle();
  const msg = h.app.conversations!.append(c.id, { role: "user", parts: [{ type: "text", text: "x" }] });
  h.app.files!.attach(c.id, msg.id, ids);
  const tools = new FileTools(h.app.files!, h.app.fileExtracts!, h.app.conversations!);
  const scope = { userId: owner, conversationId: c.id, runId: crypto.randomUUID() };
  return { ...h, ids, tools, scope };
}
type Read = { ok: true; output: { content: string; next: { cursor: string } | null; items: unknown[] } };

const txt = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => `가${i % 10}`).join("\n"));
const xlsx = (n: number) => xlsxOf([["예산 표", Array.from({ length: n }, () => ["가", "나"])]]);

describe("[C2] the number of times the known values are looked for does not grow with the lines", () => {
  it.each([
    ["txt", txt],
    ["xlsx", xlsx],
  ] as const)("%s: 400 and 4,000 — a read, and the stored text made ready", async (kind, make) => {
    add("made-up-value-77");
    const h = await reading([
      [`few.${kind}`, make(400)],
      [`many.${kind}`, make(4000)],
    ]);
    const spy = vi.spyOn(knownSecrets, "matcher");
    closers.push(() => spy.mockRestore());
    const loads: number[] = [];
    const reads: number[] = [];
    const looked: number[] = [];
    for (const id of h.ids) {
      forget();
      spy.mockClear();
      h.app.fileExtracts!.segments(id);
      loads.push(spy.mock.calls.length);
      spy.mockClear();
      const before = scanStats.chars;
      const r = (await h.tools.read(h.scope, { fileId: id })) as Read;
      reads.push(spy.mock.calls.length);
      expect(r.output.items.length).toBeGreaterThanOrEqual(400);
      looked.push((scanStats.chars - before) / r.output.content.length);
    }
    expect(loads[1]).toBe(loads[0]);
    expect(reads[1]).toBe(reads[0]);
    for (const n of [...loads, ...reads]) {
      expect(n).toBeGreaterThan(0);
      expect(n).toBeLessThanOrEqual(10);
    }
    // From the text in memory: the characters looked at go by those given.
    for (const times of looked) expect(times).toBeLessThanOrEqual(3);
  });
});

describe("[C3, C4] exactly what looking one by one gives, from the same stored text", () => {
  /** Everything a reader gets of the files: the tools, a discussion, the viewer and the extract API. */
  async function everything(h: Awaited<ReturnType<typeof reading>>) {
    const out: [string, unknown][] = [["list", h.tools.list(h.scope)]];
    for (const q of ["가", "50% ok", "waste", "제출"])
      out.push([`search ${q}`, await h.tools.search(h.scope, { query: q })]);
    for (const [k, fileId] of h.ids.entries()) {
      let cursor: string | undefined;
      do {
        const r = (await h.tools.read(h.scope, { fileId, ...(cursor ? { cursor } : {}) })) as Read;
        out.push([`read ${k} ${cursor}`, r]);
        cursor = r.output.next?.cursor;
      } while (cursor && out.length < 60);
      out.push([`range ${k}`, await h.tools.read(h.scope, { fileId, from: 2, to: 30 })]);
      out.push([`sheet ${k}`, await h.tools.read(h.scope, { fileId, sheet: "sheet-2" })]);
      out.push([`discussion ${k}`, h.tools.textNow(h.scope, fileId)]);
      out.push([`stored ${k}`, h.app.fileExtracts!.segments(fileId)]);
      for (const path of ["view?limit=50", "extract?limit=50"]) {
        const r = await h.get(h.f.cookies.owner, `/api/files/${fileId}/${path}`);
        expect(r.statusCode).toBe(200);
        out.push([`${path} ${k}`, r.json()]);
      }
    }
    return out;
  }

  const [late, sheetName, number] = ["made-up-late-value-93", "예산비밀시트 가나다", "73510046"] as const;
  const words = ["가", "나 다", "50% ok", "a+b", "😀", "\\n x", late, late.slice(0, 9), number, "⟦B2⟧"];
  words.push(Buffer.from(late).toString("base64"), encodeURIComponent(`${late} 가`));
  const line = (i: number) => `${words[i % words.length]} ${words[(i * 7 + 3) % words.length]}`;
  const rows = (n: number) => Array.from({ length: n }, (_, i) => [line(i), line(i + 5)]);
  const book = (): [string, string[][]][] => [
    ["예산 표", rows(40)],
    [sheetName, rows(40)],
    ["50% + 😀", rows(20)],
  ];

  it.each<[what: string, name: string, body: (() => Buffer) | undefined, cut: boolean]>([
    // Long enough to go on in a second read.
    ["text", "a.txt", () => Buffer.from(rows(170).join(`${"다".repeat(190)}\n`)), false],
    ["a workbook", "b.xlsx", () => xlsxOf(book()), false],
    ["a PDF", "report.pdf", undefined, false],
    ["a document", "sample.docx", undefined, false],
    [
      "a unit cut for display",
      "cut.txt",
      () => Buffer.from(`${"Z".repeat(200_050)}\n${late}\n그다음 줄\n`),
      true,
    ],
  ])("%s: before and after values are registered", async (_what, name, body, cut) => {
    const h = await reading([body ? [name, body()] : [name]]);
    const values = [late, sheetName, number, REPORT_PAGE12.summary.slice(0, 30), "11월 30일입니다"];
    for (const registered of [false, true]) {
      // As any value is registered: a file with a unit cut for display is extracted again.
      for (const v of registered ? values : ["made-up-value-in-no-file"]) add(v);
      await h.app.fileExtracts!.idle();
      forget();
      how.plain = true;
      how.used = 0;
      const want = await everything(h);
      expect(how.used).toBeGreaterThan(5);
      how.plain = false;
      forget();
      const got = await everything(h);
      expect(got.length).toBe(want.length);
      if (name === "a.txt")
        expect(got.filter(([label]) => label.startsWith("read")).length).toBeGreaterThan(1);
      for (const [i, [label, value]] of want.entries()) expect(got[i], label).toStrictEqual([label, value]);
      const all = JSON.stringify(got);
      expect(values.some((v) => all.includes(v))).toBe(!registered);
      expect(all.includes("[숨김]")).toBe(registered);
    }
    expect(h.app.fileExtracts!.segments(h.ids[0]!).some((s) => s.cut)).toBe(cut);
  });
});
