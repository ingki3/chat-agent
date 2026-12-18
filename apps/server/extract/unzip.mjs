// Zip receiver (#372): unpacks one uploaded zip. It runs in the sandbox (#42) — it may read the one zip and its own
// folder, and write only the job's out folder; it starts no process, has no network and gets no environment but what
// the server passes. The archive is read by the extractor's checked ZIP reader (`openZip`, D1): sizes, ratios and the
// entry count before anything is inflated, an inflater that stops at the declared size, CRC, the names' paths.
//
// An entry the app takes is written to `<out>/<its place in the zip>` — never under its own name, so no name can
// point anywhere — and listed with its name as a person reads it (zip-names.mjs) and its kind. Entries left out say
// why; the ones an OS adds, and folder entries, are not listed at all. An entry left out is never inflated: its checks
// are the central directory's (sizes, method, flags, place). Whatever refuses the archive refuses all of it.
//
// stdin: one JSON job `{ path, out, bytes, kinds, entryBytes }` — `kinds` maps an extension to the kind it stores
// as, `entryBytes` is the largest file the app takes.
// stdout: `{ ok: true, entries: [{ i, name, kind, bytes } | { i, name, skip }] }` or `{ ok: false, code, reason }`.
import fs from "node:fs";
import path from "node:path";
import { ExtractError } from "./errors.mjs";
import { openZip } from "./zip.mjs";
import { entryName, isQuietEntry } from "./zip-names.mjs";

/** The reader's limits for a zip: its own entries are files of `entryBytes` at most — larger ones are left out. */
export const UNZIP_LIMITS = {
  maxEntries: 5000,
  maxEntryBytes: 256 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  maxRatio: 400,
};
/** Largest zip read (the upload limit, FILE_LIMITS.bytes). */
const MAX_BYTES = 50 * 1024 * 1024;

/** Lower-cased extension of a path's last segment, or "". */
function extensionOf(name) {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** Runs one job in this process. Exported for tests (the server always runs it sandboxed). */
export async function run(job, deps = {}) {
  const buf = deps.buffer ?? fs.readFileSync(job.path);
  if (buf.length > MAX_BYTES || (job.bytes !== undefined && buf.length !== job.bytes))
    throw new ExtractError("extract_changed");
  const zip = openZip(buf, UNZIP_LIMITS, { shown: entryName });
  const entries = [];
  zip.entries.forEach((e, i) => {
    if (e.dir || isQuietEntry(e.name)) return;
    const name = entryName(e.raw, e.utf8, i);
    const ext = extensionOf(name);
    const kind = Object.hasOwn(job.kinds, ext) ? job.kinds[ext] : undefined;
    if (ext === "zip") return void entries.push({ i, name, skip: "nested" });
    if (!kind) return void entries.push({ i, name, skip: "unsupported" });
    if (e.usize === 0) return void entries.push({ i, name, skip: "empty" });
    if (e.usize > job.entryBytes) return void entries.push({ i, name, skip: "too_large" });
    const data = zip.read(e.name);
    fs.writeFileSync(path.join(job.out, String(i)), data, { flag: "wx", mode: 0o600 });
    entries.push({ i, name, kind, bytes: data.length });
  });
  return { ok: true, entries };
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
