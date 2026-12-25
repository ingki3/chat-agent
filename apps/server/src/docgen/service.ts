import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { SkillResult, ToolScope } from "@agentlee/mcp-tools";
import { DOC_CREATE_TOOL, XLSX_FILL_TOOL } from "@agentlee/mcp-tools/docgen";
import {
  DOC_HWP_HINT,
  DOC_TOO_MANY_FILES_HINT,
  DOC_UNSUPPORTED_TEXT_HINT,
  DOC_KINDS,
  DOC_LIMITS,
  DocContent,
  FILE_KINDS,
  XLSX_FILL_HINTS,
  XLSX_FILL_LIMITS,
  XLSX_SKIP_REASONS,
  XlsxValue,
  cellRef,
  docInputProblem,
  expandXlsxFill,
  fileKindOf,
  frameExternal,
  type DocCode,
  type DocKind,
  type XlsxFillSheet,
  type XlsxSkipReason,
  type XlsxTarget,
} from "@agentlee/shared";
import type { Db } from "../db/client.js";
import { conversations, messages, runs } from "../db/schema.js";
import { contentMatches } from "../files/detect.js";
import {
  cleanName,
  FileAddCancelledError,
  FileLimitError,
  type FileRow,
  type FileStore,
} from "../files/store.js";
import { fragmentCheck } from "../references/docx-check.js";
import { knownSecrets, scrubKnown, scrubKnownDeep } from "../secrets/known.js";
import {
  DOC_WORKER_DIR,
  type DocCreateJob,
  type DocRunner,
  type XlsxFillJob,
  type XlsxFillReport,
} from "./runner.js";
import { DocSlots } from "./slots.js";

/**
 * `doc_create` (#49, PRD FR-4.4·4.7·5.6): checks the request, gathers its pictures, has the document made by the
 * sandboxed worker (runner.ts), checks the file again and stores it as a file of the conversation (#22), linked to
 * the reply of the run that made it.
 *
 * - Scope: the run's token (user, conversation, run) — the user must own the conversation, and the run must be that
 *   conversation's with its reply message still there (the file is linked to that message).
 * - Known secrets (round 26) are taken out of every string of the request before anything is made: no generated
 *   file holds a secret the server knows at that moment (see docs/ops.md §29 for the limits of this).
 * - Pictures are files of the same conversation and user only — PNG or JPG that went with a message still in the
 *   conversation's history — read through the store's checked open (no links, the size the row says) and checked
 *   against their stored hash. Never a URL: nothing is fetched.
 * - The result is re-opened twice: by the worker (the parts and the title are there) and here (the type detection
 *   uploads go through, `contentMatches`), and it must fit `DOC_LIMITS.outputBytes`. It counts against the
 *   conversation's file limit like an upload.
 */
export class DocError extends Error {
  constructor(
    readonly code: DocCode,
    readonly hint?: string,
  ) {
    super(code);
  }
}

const PICTURE_KINDS: ReadonlySet<string> = new Set(["png", "jpg"]);

export type DocGenOptions = {
  db: Db;
  /** The conversation file store (#22); undefined while the app is starting (refused as unavailable). */
  files: () => FileStore | undefined;
  runner: DocRunner;
  /** The server's document worker slots (shared with the reference export, #26); default: this service's own. */
  slots?: DocSlots;
  /**
   * The file tools' one scope rule (#48 `FileTools.fileFor`: the token user's conversation, their file in it, sent with
   * a message still in the history, not a web picture) — the workbook `xlsx_fill` reads (#329). Without it the tool
   * answers `doc_unavailable`.
   */
  fileFor?: (scope: Pick<ToolScope, "conversationId" | "userId">, fileId: string) => FileRow | undefined;
};

export type DocCreated = {
  fileId: string;
  name: string;
  kind: DocKind;
  mediaType: string;
  bytes: number;
  url: string;
  document: { fileId: string; name: string; mimeType: string };
  checks: Record<string, number>;
};

export class DocGenService {
  private readonly slots: DocSlots;
  constructor(private readonly opts: DocGenOptions) {
    this.slots = opts.slots ?? new DocSlots(opts.runner);
  }

  /** The reply message of the scope's run, if the user owns the conversation and the run is that conversation's. */
  private replyOf(scope: ToolScope): string | undefined {
    const r = this.opts.db
      .select({ ownerId: conversations.ownerId, messageId: runs.assistantMessageId })
      .from(runs)
      .innerJoin(conversations, eq(conversations.id, runs.conversationId))
      .innerJoin(messages, eq(messages.id, runs.assistantMessageId))
      .where(and(eq(runs.id, scope.runId), eq(runs.conversationId, scope.conversationId)))
      .get();
    return r && r.ownerId === scope.userId ? r.messageId : undefined;
  }

  /** One picture of the document: a PNG/JPG of this user and conversation, sent with a message in the history. */
  private picture(store: FileStore, scope: ToolScope, fileId: string): FileRow {
    const f = store.get(fileId);
    // Another user's or conversation's file, an unsent one, one of a message no longer in the history: the same
    // answer as a file that does not exist (nothing is said about files outside the scope).
    if (!f || f.userId !== scope.userId || f.conversationId !== scope.conversationId || !f.messageId)
      throw new DocError("doc_image_not_found");
    const m = this.opts.db
      .select({ active: messages.active })
      .from(messages)
      .where(and(eq(messages.id, f.messageId), eq(messages.conversationId, scope.conversationId)))
      .get();
    if (!m?.active) throw new DocError("doc_image_not_found");
    if (!PICTURE_KINDS.has(f.kind)) throw new DocError("doc_image_unsupported");
    // A web picture's copy (#307, `web_images`): never put into a generated document — that file would carry it
    // past the web mark (a youth viewer of a share, 확정 3; a reference input, 확정 4).
    if (this.opts.db.$client.prepare("SELECT 1 FROM web_images WHERE file_id = ?").get(f.id))
      throw new DocError("doc_image_unsupported");
    if (f.bytes > DOC_LIMITS.imageBytes) throw new DocError("doc_image_too_large");
    return f;
  }

  /**
   * The bytes of a picture or a workbook, read through the store's checked open, and matching the hash stored with it
   * (`missing`: the code when they cannot be read).
   */
  private read(store: FileStore, f: FileRow, missing: DocCode = "doc_image_not_found"): Buffer {
    const fd = store.open(f);
    if (fd === undefined) throw new DocError(missing);
    try {
      const buf = Buffer.alloc(f.bytes);
      let at = 0;
      while (at < buf.length) {
        const n = fs.readSync(fd, buf, at, buf.length - at, at);
        if (n <= 0) break;
        at += n;
      }
      if (at !== f.bytes || crypto.createHash("sha256").update(buf).digest("hex") !== f.sha256)
        throw new DocError(missing);
      return buf;
    } finally {
      fs.closeSync(fd);
    }
  }

  async create(scope: ToolScope, input: Record<string, unknown>): Promise<SkillResult> {
    try {
      return { ok: true, output: await this.make(scope, input) };
    } catch (e) {
      if (e instanceof DocError) return { ok: false, code: e.code, ...(e.hint ? { hint: e.hint } : {}) };
      throw e;
    }
  }

  private async make(scope: ToolScope, raw: Record<string, unknown>): Promise<DocCreated> {
    const parsed = z.strictObject(DOC_CREATE_TOOL.input).safeParse(raw);
    if (!parsed.success)
      throw new DocError(
        parsed.error.issues.some((i) => i.code === "too_big") ? "doc_too_large" : "doc_bad_input",
      );
    const req = parsed.data as {
      kind: DocKind | "hwp" | "hwpx";
      title: string;
      subtitle?: string;
      author?: string;
      fileName?: string;
      blocks: unknown[];
    };
    // FR-4.4: no HWP output in v1 — said in fixed words, with what to ask for instead.
    if (!(DOC_KINDS as readonly string[]).includes(req.kind))
      throw new DocError("doc_hwp_unsupported", DOC_HWP_HINT);
    const kind = req.kind as DocKind;
    const store = this.opts.files();
    if (!store) throw new DocError("doc_unavailable");
    const messageId = this.replyOf(scope);
    if (!messageId) throw new DocError("doc_not_allowed");

    // Known secrets out of every string (a number that spells one becomes the marker text), then checked again:
    // the marker can change a length or a cell's type.
    const scrubbed = scrubKnownDeep({
      title: req.title,
      ...(req.subtitle !== undefined ? { subtitle: req.subtitle } : {}),
      ...(req.author !== undefined ? { author: req.author } : {}),
      blocks: req.blocks,
    });
    const content = DocContent.safeParse(scrubbed);
    if (!content.success) throw new DocError("doc_bad_input");
    const doc = content.data;
    const problem = docInputProblem(doc);
    if (problem) throw new DocError(problem);

    const images: DocCreateJob["images"] = {};
    let total = 0;
    for (const b of doc.blocks) {
      if (b.type !== "image" || images[b.fileId]) continue;
      const f = this.picture(store, scope, b.fileId);
      total += f.bytes;
      if (total > DOC_LIMITS.imagesTotalBytes) throw new DocError("doc_image_too_large");
      images[b.fileId] = { kind: f.kind as "png" | "jpg", data: this.read(store, f).toString("base64") };
    }

    // One of the server's worker slots (2 at once, 1 per user — `DOC_SLOTS`), else busy.
    const made = await this.slots.run(scope.userId, { kind, doc, images });
    if (!made) throw new DocError("doc_busy");
    if (!made.ok) {
      const code = isDocCode(made.code) ? made.code : "doc_failed";
      throw new DocError(code, code === "doc_unsupported_text" ? DOC_UNSUPPORTED_TEXT_HINT : undefined);
    }
    const row = await this.storeGenerated(
      store,
      scope,
      messageId,
      { raw: req.fileName ?? req.title, shape: (n) => fileNameOf(n, kind) },
      kind,
      made.data,
    );
    return {
      fileId: row.id,
      name: row.name,
      kind,
      mediaType: row.mediaType,
      bytes: row.bytes,
      url: `/api/files/${row.id}/content`,
      document: { fileId: row.id, name: row.name, mimeType: row.mediaType },
      checks: made.checks,
    };
  }

  /**
   * A made file stored as a file of the conversation, linked to the run's reply (#49): within the output limit, not
   * empty, re-opened the way an upload is checked (`contentMatches`), one of the conversation's places. `guard`: asked
   * inside the file-write lock right before the insert (`addGenerated`) — false stores nothing (`doc_failed`).
   * `name`: the name it is made from as it came, and what this service makes of it — the store masks around both (#406).
   */
  private async storeGenerated(
    store: FileStore,
    scope: ToolScope,
    messageId: string,
    name: { raw: string; shape: (masked: string) => string },
    kind: DocKind,
    data: Buffer,
    guard?: () => boolean,
  ): Promise<FileRow> {
    if (data.length > DOC_LIMITS.outputBytes) throw new DocError("doc_output_too_large");
    if (!data.length) throw new DocError("doc_invalid");
    const tmp = store.tempFile();
    try {
      fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
      const fd = fs.openSync(tmp, "r");
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      // Re-opened the way an upload is checked: a ZIP with the format's main part, or a PDF header.
      if (!contentMatches(tmp, kind)) throw new DocError("doc_invalid");
      try {
        return await store.addGenerated({
          userId: scope.userId,
          conversationId: scope.conversationId,
          messageId,
          name: name.raw,
          shape: name.shape,
          kind,
          bytes: data.length,
          sha256: crypto.createHash("sha256").update(data).digest("hex"),
          tmp,
          ...(guard ? { guard } : {}),
        });
      } catch (e) {
        // Made files take places like uploads: fixed words on what to tell the user (#340).
        if (e instanceof FileLimitError) throw new DocError("doc_too_many_files", DOC_TOO_MANY_FILES_HINT);
        if (e instanceof FileAddCancelledError) throw new DocError("doc_failed");
        // The reply or the conversation went while the file was being made (their foreign keys).
        if ((e as { code?: unknown }).code === "SQLITE_CONSTRAINT_FOREIGNKEY")
          throw new DocError("doc_not_allowed");
        throw e;
      }
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  /** `xlsx_fill` (#329): see `filled`. */
  async fill(scope: ToolScope, input: Record<string, unknown>): Promise<SkillResult> {
    try {
      // What the model gets, through the secrets known now (the new file's name is file text, framed).
      return { ok: true, output: scrubKnownDeep(await this.filled(scope, input), { tail: false }) };
    } catch (e) {
      if (e instanceof DocError) return { ok: false, code: e.code, ...(e.hint ? { hint: e.hint } : {}) };
      throw e;
    }
  }

  /**
   * Chosen cells of a workbook of the conversation filled, as a NEW file of the conversation (#329):
   * - the cells: a list, blocks or both, expanded into one list (`expandXlsxFill`, C13) — the same checks follow;
   * - known secrets out of every value first (C8, as `doc_create` — a number that spells one becomes the marker text),
   *   then the values checked again;
   * - the workbook: a file the run may read (`fileFor`, the file tools' rule — C7), an .xlsx within the size limit,
   *   read through the store's checked open and its hash;
   * - written by the sandboxed worker (`xlsx_fill` job, apps/server/docgen/xlsx-fill.mjs), which reports each cell
   *   written (with its XML) or left as it was (with why);
   * - right before storing, against the registry as it is then: the values and the XML written for them. A secret
   *   registered meanwhile, or one the XML form makes (`&` → `&amp;`, `_x…_` → `_x005F_x…_`): the values are masked and
   *   the file made once more; a hit again (or one masking cannot explain) is `doc_failed`, no file. Only what this
   *   tool wrote is checked — the rest of the workbook is the user's own file, kept as it was uploaded.
   * - stored like `doc_create`'s files (one of the conversation's 20 places, linked to the reply); any other failure
   *   to store is `doc_failed` and leaves no file. No cell written: no file.
   */
  private async filled(scope: ToolScope, raw: Record<string, unknown>): Promise<XlsxFilled> {
    const parsed = z.strictObject(XLSX_FILL_TOOL.input).safeParse(raw);
    if (!parsed.success)
      throw new DocError(
        parsed.error.issues.some((i) => i.code === "too_big") ? "doc_too_large" : "doc_bad_input",
      );
    const req = parsed.data as { fileId: string; sheets: XlsxFillSheet[]; overwrite?: boolean };
    const expanded = expandXlsxFill(req.sheets);
    if ("problem" in expanded) throw new DocError(expanded.problem);
    const targets = expanded.targets;
    let values = scrubValues(targets.map((t) => t.value));

    const store = this.opts.files();
    const fileFor = this.opts.fileFor;
    if (!store || !fileFor) throw new DocError("doc_unavailable");
    const messageId = this.replyOf(scope);
    if (!messageId) throw new DocError("doc_not_allowed");
    // Another user's or conversation's file, an unsent one, one of a message no longer in the history: the same answer
    // as a file that does not exist.
    const f = fileFor(scope, req.fileId);
    if (!f) throw new DocError("doc_file_not_found");
    if (f.kind !== "xlsx") throw fileRefusal("doc_file_unsupported");
    if (f.bytes > XLSX_FILL_LIMITS.fileBytes) throw fileRefusal("doc_file_too_large");
    const file = this.read(store, f, "doc_file_not_found").toString("base64");
    const overwrite = req.overwrite === true;
    // The written cells' XML is checked as a reference export's parts are (one check, C8).
    const xmlHoldsSecret = await fragmentCheck();

    for (let attempt = 0; ; attempt++) {
      const job: XlsxFillJob = {
        kind: "xlsx_fill",
        fill: { file, overwrite, sheets: jobSheets(targets, values) },
      };
      const made = await this.slots.run(scope.userId, job);
      if (!made) throw new DocError("doc_busy");
      if (!made.ok) throw fileRefusal(isDocCode(made.code) ? made.code : "doc_failed");
      const report = checkedReport(made.report, targets.length);
      // C8 — right before storing, against the registry as it is now (`state`): the values and their written XML.
      const state = knownSecrets.matcher();
      const clean = () =>
        scrubKnownDeep(values, { tail: false }) === values &&
        !report.written.some(([, xml]) => xmlHoldsSecret(xml));
      if (clean()) {
        const output = {
          kind: "xlsx" as const,
          written: report.written.length,
          skipped: skippedList(report, targets),
          manualCalc: report.manualCalc,
        };
        if (!report.written.length) return output;
        let row: FileRow;
        try {
          row = await this.storeGenerated(
            store,
            scope,
            messageId,
            { raw: f.name, shape: fillNameOf },
            "xlsx",
            made.data,
            () => {
              // Registered while the file was being stored: checked once more, inside the lock, right before the insert.
              if (knownSecrets.matcher() === state) return true;
              return clean();
            },
          );
        } catch (e) {
          // DB or file write failures: no file, one fixed code (the store removes what it began).
          if (e instanceof DocError) throw e;
          throw new DocError("doc_failed");
        }
        return {
          fileId: row.id,
          mediaType: row.mediaType,
          bytes: row.bytes,
          url: `/api/files/${row.id}/content`,
          ...output,
          content: frameExternal({ source: "files", content: row.name }),
        };
      }
      if (attempt >= 1) throw new DocError("doc_failed");
      const rescrubbed = scrubValues(values, { tail: false });
      const next = rescrubbed !== values ? rescrubbed : await maskWritten(values);
      if (next === values) throw new DocError("doc_failed");
      values = next;
    }
  }
}

/** What `xlsx_fill` answers: the new file (when a cell was written), the counts and every cell left as it was. */
export type XlsxFilled = {
  fileId?: string;
  kind: "xlsx";
  mediaType?: string;
  bytes?: number;
  url?: string;
  written: number;
  skipped: { sheet: string; reason: XlsxSkipReason; cells: string[] }[];
  manualCalc: boolean;
  content?: string;
};

/** A refusal of the input workbook with its fixed guidance (C7). */
const fileRefusal = (code: DocCode) => new DocError(code, XLSX_FILL_HINTS[code]);

/**
 * The values with known secrets masked and checked again (the marker can make a number text or a text longer): the
 * same array when nothing was masked.
 */
function scrubValues(values: XlsxValue[], opts: { tail?: boolean } = {}): XlsxValue[] {
  const out = scrubKnownDeep(values, opts);
  if (out === values) return values;
  let chars = 0;
  for (const v of out) {
    if (!XlsxValue.safeParse(v).success) throw new DocError("doc_bad_input");
    if (typeof v === "string") chars += v.length;
  }
  if (chars > XLSX_FILL_LIMITS.totalChars) throw new DocError("doc_too_large");
  return out;
}

type Codec = { escapeCellText(s: string): string; unescapeCellText(s: string): string };
let codec: Promise<Codec> | undefined;
/** The worker's own text writing (xlsx-fill.mjs), so the server masks exactly the form the file holds. */
const cellCodec = () =>
  (codec ??= import(pathToFileURL(path.join(DOC_WORKER_DIR, "xlsx-fill.mjs")).href) as Promise<Codec>);

/**
 * Each text value whose written form (Excel's `_x…_` and XML escapes) holds a known secret, masked there and turned
 * back into text — the values the file is made again from; the same array when no written form holds one.
 */
async function maskWritten(values: XlsxValue[]): Promise<XlsxValue[]> {
  const { escapeCellText, unescapeCellText } = await cellCodec();
  let changed = false;
  const out = values.map((v) => {
    if (typeof v !== "string") return v;
    const esc = escapeCellText(v);
    const masked = scrubKnown(esc, { tail: false });
    if (masked === esc) return v;
    changed = true;
    return unescapeCellText(masked);
  });
  if (!changed) return values;
  for (const v of out) if (!XlsxValue.safeParse(v).success) throw new DocError("doc_failed");
  return out;
}

/** The job's sheets: the targets by sheet (in the order first named), each with its number in the call. */
function jobSheets(
  targets: readonly XlsxTarget[],
  values: readonly XlsxValue[],
): XlsxFillJob["fill"]["sheets"] {
  const bySheet = new Map<number, XlsxFillJob["fill"]["sheets"][number]["cells"]>();
  targets.forEach((t, i) => {
    const cells = bySheet.get(t.sheetNo) ?? [];
    cells.push({ i, row: t.row, col: t.col, value: values[i]! });
    bySheet.set(t.sheetNo, cells);
  });
  return [...bySheet].map(([sheet, cells]) => ({ sheet, cells }));
}

/** The worker's report, accounted for: every cell asked for exactly once, written or left with a known reason. */
function checkedReport(report: XlsxFillReport | undefined, n: number): XlsxFillReport {
  if (!report) throw new DocError("doc_failed");
  const seen = new Set<number>();
  for (const [i] of [...report.written, ...report.skipped]) {
    if (i >= n || seen.has(i)) throw new DocError("doc_failed");
    seen.add(i);
  }
  if (seen.size !== n || report.skipped.some(([, r]) => r >= XLSX_SKIP_REASONS.length))
    throw new DocError("doc_failed");
  return report;
}

/** The cells left as they were, by sheet (`sheet-<n>`) and reason, in sheet order then row and column. */
function skippedList(report: XlsxFillReport, targets: readonly XlsxTarget[]): XlsxFilled["skipped"] {
  const groups = new Map<string, { sheetNo: number; reason: number; cells: XlsxTarget[] }>();
  for (const [i, reason] of report.skipped) {
    const t = targets[i]!;
    const key = `${t.sheetNo}:${reason}`;
    const g = groups.get(key) ?? { sheetNo: t.sheetNo, reason, cells: [] };
    g.cells.push(t);
    groups.set(key, g);
  }
  return [...groups.values()]
    .sort((a, b) => a.sheetNo - b.sheetNo || a.reason - b.reason)
    .map((g) => ({
      sheet: `sheet-${g.sheetNo}`,
      reason: XLSX_SKIP_REASONS[g.reason]!,
      cells: g.cells.sort((a, b) => a.row - b.row || a.col - b.col).map((t) => cellRef(t.row, t.col)),
    }));
}

/** The filled copy's name: `<the workbook's name> (채움).xlsx` — the name cut first, so the suffix always stays. */
export function fillNameOf(original: string): string {
  const suffix = " (채움)";
  let base = original;
  if (fileKindOf(base)) base = base.slice(0, base.lastIndexOf("."));
  base = Array.from(base)
    .slice(0, DOC_LIMITS.fileName - Array.from(suffix).length)
    .join("");
  return fileNameOf(`${base}${suffix}`, "xlsx");
}

export const WORKER_CODES: ReadonlySet<string> = new Set<DocCode>([
  "doc_bad_input",
  "doc_too_large",
  "doc_unsupported_text",
  "doc_image_not_found",
  "doc_image_unsupported",
  "doc_image_too_large",
  "doc_invalid",
  "doc_failed",
  "doc_timeout",
  "doc_limit",
  "doc_unavailable",
  // xlsx_fill (#329): the input workbook.
  "doc_file_unsupported",
  "doc_file_encrypted",
  "doc_file_invalid",
  "doc_file_too_large",
  "doc_sheet_not_found",
]);
/**
 * Codes the worker or the runner may give (anything else from it is `doc_failed`): the worker's refusals
 * (`apps/server/docgen/*.mjs` — input, pictures, layout and size, its own re-open) and the runner's (time, memory,
 * no sandbox). A test keeps this list equal to every code the worker files contain.
 */
const isDocCode = (c: string): c is DocCode => WORKER_CODES.has(c);

/**
 * The stored name: the given name (or the title) as a file name — the last path segment, no control characters,
 * cut — with an extension the user might have typed taken off and the kind's own put on.
 */
export function fileNameOf(want: string, kind: DocKind): string {
  const ext = FILE_KINDS[kind].exts[0];
  let base = cleanName(want.replace(/[\\/:*?"<>|]+/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  if (fileKindOf(base)) base = base.slice(0, base.lastIndexOf("."));
  base =
    Array.from(base)
      .slice(0, DOC_LIMITS.fileName)
      .join("")
      .replace(/[.\s]+$/, "") || "document";
  return `${base}.${ext}`;
}
