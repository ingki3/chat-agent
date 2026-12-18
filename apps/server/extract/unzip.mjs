// Zip receiver (#372): opens one uploaded zip. It runs in the sandbox (#42) — it may read the one zip and its own
// folder, and write only the job's out folder; it starts no process, has no network and gets no environment but what
// the server passes. The archive is read by the extractor's checked ZIP reader (`openZip`, D1): the whole structure
// of every entry (places, sizes, ratios, names, ZIP64 and disk marks) before anything is inflated, an inflater that
// stops at the declared size, CRC and size of what it inflates.
//
// Two runs for one zip, the server choosing in between (#372 review 1 — which entries the app takes is the shared
// rule's, `fileKindOf` in the server, never a second rule here):
// - `list`: every entry as a person reads its name (zip-names.mjs) with its declared size. Folder entries and the ones
//   an OS adds are left out. Nothing is inflated.
// - `extract`: the entries the server takes (`take`, places in the zip), each inflated and written to `<out>/<its
//   place>` — never under its own name, so no name can point anywhere. Whatever refuses the archive refuses all of it.
//
// stdin: one JSON job `{ mode: "list", path, bytes }` or `{ mode: "extract", path, bytes, out, take }`.
// stdout: `{ ok: true, entries: [{ i, name, size }] }` (list), `{ ok: true, written: [{ i, bytes }] }` (extract) or
// `{ ok: false, code, reason }`.
import fs from "node:fs";
import path from "node:path";
import { ExtractError } from "./errors.mjs";
import { openZip } from "./zip.mjs";
import { entryName, isQuietEntry } from "./zip-names.mjs";

/** The reader's limits for a zip: entries the app takes are 50 MB at most — larger ones are never inflated. */
export const UNZIP_LIMITS = {
  maxEntries: 5000,
  maxEntryBytes: 256 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  maxRatio: 400,
};
/** Largest zip read (the upload limit, FILE_LIMITS.bytes). */
const MAX_BYTES = 50 * 1024 * 1024;

/** Runs one job in this process. Exported for tests (the server always runs it sandboxed). */
export async function run(job, deps = {}) {
  const buf = deps.buffer ?? fs.readFileSync(job.path);
  if (buf.length > MAX_BYTES || (job.bytes !== undefined && buf.length !== job.bytes))
    throw new ExtractError("extract_changed");
  // Entries by their place (review 4): two paths are two entries whenever their bytes differ, however they read.
  const zip = openZip(buf, UNZIP_LIMITS, { shown: entryName, byPlace: true });
  const shown = (e) => !e.dir && !isQuietEntry(e.name);
  if (job.mode === "list") {
    const entries = [];
    zip.entries.forEach((e, i) => {
      if (shown(e)) entries.push({ i, name: entryName(e.raw, e.utf8, i), size: e.usize });
    });
    return { ok: true, entries };
  }
  if (job.mode === "extract" && Array.isArray(job.take)) {
    const written = [];
    for (const i of job.take) {
      const e = Number.isInteger(i) ? zip.entries[i] : undefined;
      // Only entries the list showed, each once and no larger than an upload.
      if (!e || !shown(e) || e.usize > MAX_BYTES || written.some((w) => w.i === i))
        throw new ExtractError("extract_failed");
      const data = zip.readAt(i);
      fs.writeFileSync(path.join(job.out, String(i)), data, { flag: "wx", mode: 0o600 });
      written.push({ i, bytes: data.length });
    }
    return { ok: true, written };
  }
  throw new ExtractError("extract_failed");
}

async function main() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  let result;
  try {
    result = await run(JSON.parse(input));
  } catch (e) {
    result =
      e instanceof ExtractError
        ? { ok: false, code: e.code, ...(e.reason ? { reason: e.reason } : {}) }
        : { ok: false, code: "extract_failed" };
  }
  process.stdout.write(JSON.stringify(result), () => process.exit(0));
}

if (process.env.AGENTLEE_UNZIP_WORKER === "1") void main();
