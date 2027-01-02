import crypto from "node:crypto";
import { and, asc, count, desc, eq, lt, max, or, sql } from "drizzle-orm";
import {
  ARTIFACT_LIMITS,
  ChartSpec,
  chartShapeOk,
  CodeLanguage,
  DeckStyle,
  DocumentRef,
  FinanceChartSpec,
  TableData,
  type Artifact,
  type ArtifactKind,
  type ArtifactVersionInfo,
} from "@agentlee/shared";
import type { Db } from "../db/client.js";
import {
  artifacts,
  artifactVersions,
  conversations,
  financeChartPairs,
  messages,
  runs,
} from "../db/schema.js";
import {
  isRedactedContent,
  REDACTED_CONTENT,
  scrubContent,
  scrubKnown,
  scrubKnownDeep,
} from "../secrets/known.js";
import { finalHits } from "../secrets/serialized.js";
import { readHtml, type HtmlSink } from "../public-links/html-links.js";
import { deckHtml } from "./deck.js";
import { DECK_START, isDeck, startsDeck } from "./deck-fit.js";
import { MOTION_HEAD, motionSeconds } from "./motion.js";
import { motionOk } from "./serve.js";
import { showsKnown, slidesShowKnown, versionShowsKnown } from "./shown.js";

/**
 * A version as read (round 26): its content scrubbed by kind — canonical JSON value by value, so it stays valid —
 * and its size and hash following the scrubbed content.
 */
function scrubVersion(v: ArtifactVersionRow, kind: ArtifactKind | undefined): ArtifactVersionRow {
  const { content, ...rest } = v;
  const scrubbed = scrubStored(kind, content);
  const out = { ...scrubKnownDeep(rest), content: scrubbed };
  if (scrubbed === content) return out.title === v.title && out.language === v.language ? v : out;
  return { ...out, bytes: Buffer.byteLength(scrubbed, "utf8"), contentHash: sha256(scrubbed) };
}

/** A stored row as read: scrubbed, and whether its page would still show a known value (#423, `showsKnown`). */
type ReadVersion = { version: ArtifactVersionRow; shows: boolean };
function readVersion(row: ArtifactVersionRow, kind: ArtifactKind | undefined): ReadVersion {
  const version = scrubVersion(row, kind);
  return { version, shows: versionShowsKnown(kind, version) };
}

/** What is given out of it: a version that would show one is unreadable, on the way out only — its row stays. */
function givenOut({ version, shows }: ReadVersion): ArtifactVersionRow {
  if (!shows) return version;
  const content = REDACTED_CONTENT;
  return { ...version, content, bytes: Buffer.byteLength(content, "utf8"), contentHash: sha256(content) };
}

const lengthMark = (motion: number | undefined) => (motion === undefined ? {} : { motion });

export type ArtifactRow = typeof artifacts.$inferSelect;
export type ArtifactVersionRow = typeof artifactVersions.$inferSelect;

/** Who an artifact is for — the run's MCP token scope (checked again against the conversation's owner). */
export type ArtifactScope = { userId: string; conversationId: string; runId: string };

/** The kind-specific field of a tool call; exactly the one of the artifact's kind is given. */
export type ArtifactBody = {
  content?: string | undefined;
  /** `html` only, instead of `content` (#478): a deck, one Markdown text a slide — stored as the page `deckHtml` makes. */
  slides?: readonly string[] | undefined;
  /** With `slides` only (#591). */
  style?: DeckStyle | undefined;
  language?: string | undefined;
  chart?: unknown;
  table?: unknown;
  document?: unknown;
};

/** Outcome codes of the artifact tools (logged as `artifactCode`, shown to the model as `{ error }`). */
export const ARTIFACT_CODES = [
  "artifact_bad_input",
  "artifact_too_large",
  "artifact_not_found",
  "artifact_not_allowed",
  "artifact_limit",
  /** The version's content is unreadable: a known secret spans its JSON (#53 review, `REDACTED_CONTENT`). */
  "artifact_redacted",
  /** The deck style's own file is wrong (#591, `StyleError`): what asks for that style fails, nothing else. */
  "artifact_style_unavailable",
  /** Marked as a moving picture (#758) and not made as one: nothing is stored. */
  "artifact_bad_motion",
] as const;
export type ArtifactCode = (typeof ARTIFACT_CODES)[number];

export class ArtifactError extends Error {
  constructor(readonly code: ArtifactCode) {
    super(code);
  }
}

const TEXT_KINDS = new Set<ArtifactKind>(["html", "svg", "markdown", "code"]);
const FIELDS = ["content", "chart", "table", "document"] as const;
const fieldOf = (kind: ArtifactKind): (typeof FIELDS)[number] =>
  TEXT_KINDS.has(kind) ? "content" : (kind as "chart" | "table" | "document");

const sha256 = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
// eslint-disable-next-line no-control-regex -- refusing control characters is the point
const TITLE = /^[^\0-\x1f\x7f]+$/u;

export function cleanTitle(t: unknown): string {
  if (typeof t !== "string") throw new ArtifactError("artifact_bad_input");
  const s = t.trim();
  if (!s || s.length > ARTIFACT_LIMITS.title || !TITLE.test(s)) throw new ArtifactError("artifact_bad_input");
  return s;
}

/**
 * The stored text of one version: the given text (html, svg, markdown, code) or canonical JSON of the validated
 * data (chart, table, document). Exactly the field of the kind must be present; the byte limit is on the result.
 * `chartSpec`: what a chart may be — a model's has no panels (#402), `finance_chart`'s own may.
 */
export function encodeBody(
  kind: ArtifactKind,
  body: ArtifactBody,
  chartSpec: typeof ChartSpec | typeof FinanceChartSpec = ChartSpec,
): { content: string; language: string | null } {
  const field = fieldOf(kind);
  for (const f of FIELDS)
    if (f !== field && body[f] !== undefined) throw new ArtifactError("artifact_bad_input");
  if (body.language !== undefined && kind !== "code") throw new ArtifactError("artifact_bad_input");
  let content: string;
  let language: string | null = null;
  if (field === "content") {
    if (typeof body.content !== "string" || !body.content.trim())
      throw new ArtifactError("artifact_bad_input");
    content = body.content;
    if (kind === "svg" && !/<svg[\s>]/i.test(content)) throw new ArtifactError("artifact_bad_input");
    if (kind === "code" && body.language !== undefined) {
      const l = CodeLanguage.safeParse(body.language);
      if (!l.success) throw new ArtifactError("artifact_bad_input");
      language = l.data;
    }
  } else if (field === "chart") {
    const c = chartSpec.safeParse(body.chart);
    if (!c.success || !chartShapeOk(c.data)) throw new ArtifactError("artifact_bad_input");
    content = JSON.stringify(c.data);
  } else if (field === "table") {
    const t = TableData.safeParse(body.table);
    if (!t.success || t.data.rows.some((r) => r.length !== t.data.columns.length))
      throw new ArtifactError("artifact_bad_input");
    content = JSON.stringify(t.data);
  } else {
    const d = DocumentRef.safeParse(body.document);
    if (!d.success) throw new ArtifactError("artifact_bad_input");
    content = JSON.stringify(d.data);
  }
  if (Buffer.byteLength(content, "utf8") > ARTIFACT_LIMITS.contentBytes)
    throw new ArtifactError("artifact_too_large");
  return { content, language };
}

/**
 * Chart, table and document data whose scrub just changed it, checked against the kind's schema again (#53 review): a
 * masked value that leaves invalid data (a candle's OHLC price) makes the version unreadable (`REDACTED_CONTENT`, 409)
 * rather than served wrong (a price drawn as 0). Text kinds and an unknown kind are returned as they are. Also used
 * by the background rescrub, which writes the result. A finance chart's panels (#402) were checked when it was made.
 */
export function checkStructured(kind: ArtifactKind | undefined, scrubbed: string): string {
  if (isRedactedContent(scrubbed) || !kind || TEXT_KINDS.has(kind)) return scrubbed;
  try {
    encodeBody(kind, { [fieldOf(kind)]: JSON.parse(scrubbed) as unknown }, FinanceChartSpec);
    return scrubbed;
  } catch {
    return REDACTED_CONTENT;
  }
}

/**
 * An artifact version's stored text through the secrets known now, by its kind (#53 review): `scrubContent`, and only
 * when that changed it, `checkStructured`. Unchanged content is never parsed here (a list read stays cheap; what was
 * stored was checked when it was written, or by the rescrub that changed it). Every write, read and fork copy.
 */
export function scrubStored(kind: ArtifactKind | undefined, content: string): string {
  const scrubbed = scrubContent(content);
  return scrubbed === content ? content : checkStructured(kind, scrubbed);
}

/**
 * The body a version is made from: a deck's slides (#478) as the page they are stored as, any other body as it is. The
 * slides go through the secrets known now before the page is made of them — it writes `&` and `<` as references — and
 * the page is then judged like any HTML (`showsKnown`). Nothing is saved when it is refused. `before`: the version it
 * changes, whose style goes on when none is given (#591). Answers the style it was made in, too.
 */
function pageOf(
  kind: ArtifactKind,
  title: string,
  raw: ArtifactBody,
  before?: ArtifactVersionRow,
): { body: ArtifactBody; style?: DeckStyle } {
  const { slides, style: asked, ...body } = raw;
  if (slides === undefined) {
    if (asked !== undefined) throw new ArtifactError("artifact_bad_input");
    return { body };
  }
  if (kind !== "html" || body.content !== undefined) throw new ArtifactError("artifact_bad_input");
  const style = asked ?? styleOf(before?.content ?? "");
  const content = deckHtml(title, scrubKnownDeep(slides), style);
  if (showsKnown("html", content)) throw new ArtifactError("artifact_redacted");
  return { body: { ...body, content }, style };
}

/**
 * The style a page says it was made in (#591): the `data-style` of its first `main`, when it is a style's name to the
 * letter; anything else is the default — a page of one's own, a deck of before, one unreadable, one whose `main` lies
 * past the parser's `limit`. It proves nothing of who wrote it, and decides only how the next version looks.
 */
export function styleOf(content: string, limit?: number): DeckStyle {
  let mark: string | undefined;
  const element: HtmlSink["element"] = (name, attrs) => {
    if (name === "main") mark ??= attrs.find((a) => a.name === "data-style")?.value ?? "";
  };
  if (/data-style/i.test(content)) readHtml(content, { attribute: () => {}, text: () => {}, element }, limit);
  return DeckStyle.safeParse(mark).data ?? "basic";
}

/** A title as given, through the secrets known now (anything else is refused by `cleanTitle`). */
const scrubTitle = (t: unknown): unknown => (typeof t === "string" ? scrubKnown(t) : t);

/**
 * The stored text of a version written now (#53 review): the body encoded from what was given, then through
 * `scrubContent` — the one decision every read, fork copy and the background rescrub make too. JSON is scrubbed value
 * by value (a masked number becomes null); a secret spanning its structure makes the version unreadable
 * (`REDACTED_CONTENT`) instead of storing JSON broken by a mask; any other text is scrubbed as text.
 */
export function encodeScrubbed(
  kind: ArtifactKind,
  body: ArtifactBody,
  chartSpec?: typeof FinanceChartSpec,
): { content: string; language: string | null } {
  const enc = encodeBody(kind, body, chartSpec);
  const content = scrubStored(kind, enc.content);
  if (kind === "html" && !motionOk(content)) throw new ArtifactError("artifact_bad_motion");
  return {
    content,
    language: enc.language === null ? null : scrubKnown(enc.language),
  };
}

export function toArtifact(r: ArtifactRow): Artifact {
  return {
    id: r.id,
    conversationId: r.conversationId,
    messageId: r.messageId ?? null,
    runId: r.runId ?? null,
    kind: r.kind,
    title: r.title,
    language: r.language ?? null,
    latestVersion: r.latestVersion,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export function toVersionInfo(v: ArtifactVersionRow): ArtifactVersionInfo {
  return {
    version: v.version,
    contentHash: v.contentHash,
    bytes: v.bytes,
    title: v.title,
    language: v.language ?? null,
    runId: v.runId ?? null,
    revertedFrom: v.revertedFrom ?? null,
    createdAt: v.createdAt,
    // Unreadable content (#53 review): the viewer shows a notice instead of loading it.
    ...(isRedactedContent(v.content) ? { redacted: true as const } : {}),
  };
}

/**
 * Artifacts of conversations (#27). Written only for the run's own user and conversation, and only if that user
 * owns the conversation (the scope comes from the run-scoped token; this is the second check). Versions are
 * never changed: an update or a revert inserts the next one (the database refuses updates of version rows).
 */
export class ArtifactStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  private owns(scope: ArtifactScope): boolean {
    const c = this.db
      .select({ ownerId: conversations.ownerId })
      .from(conversations)
      .where(eq(conversations.id, scope.conversationId))
      .get();
    return c?.ownerId === scope.userId;
  }

  /** The assistant message of the scope's run, if that run belongs to the conversation and the message exists. */
  private messageOf(scope: ArtifactScope): string | null {
    const r = this.db
      .select({ messageId: runs.assistantMessageId })
      .from(runs)
      .innerJoin(messages, eq(messages.id, runs.assistantMessageId))
      .where(and(eq(runs.id, scope.runId), eq(runs.conversationId, scope.conversationId)))
      .get();
    return r?.messageId ?? null;
  }

  /**
   * Whether a document tool's call (scrubbed: `scrubKnownDeep`) carries a document that would show a known value (#423,
   * `showsKnown`), by the kind it gives, or for an update the kind (it never changes) of the scope's own artifact —
   * another's is not judged: not found, as before. Asked by the tool, which then saves nothing; the record of the call is
   * judged by `callShown` (#533, #543) — neither relying on the other or on which comes first.
   */
  callShowsKnown(
    scope: Pick<ArtifactScope, "userId" | "conversationId">,
    call: { kind?: unknown; artifactId?: unknown; content?: unknown; slides?: unknown },
  ): boolean {
    const slides = [call.slides].flat().filter((s) => typeof s === "string");
    if (slides.join("").length <= ARTIFACT_LIMITS.contentBytes && slidesShowKnown(slides)) return true;
    // Longer than any version may be: the tool refuses it unread.
    if (typeof call.content !== "string" || call.content.length > ARTIFACT_LIMITS.contentBytes) return false;
    const a = typeof call.artifactId === "string" ? this.get(call.artifactId) : undefined;
    const own = a?.conversationId === scope.conversationId && a.userId === scope.userId ? a.kind : undefined;
    return showsKnown((call.kind as ArtifactKind | undefined) ?? own, call.content);
  }

  create(
    scope: ArtifactScope,
    raw: { kind: ArtifactKind; title: unknown } & ArtifactBody,
    chartSpec?: typeof FinanceChartSpec,
  ): { artifact: ArtifactRow; version: ArtifactVersionRow; style?: DeckStyle | undefined } {
    if (!this.owns(scope)) throw new ArtifactError("artifact_not_allowed");
    // A runtime's artifact never stores a known secret (review round 23) — by the same decision as every read.
    const title = cleanTitle(scrubTitle(raw.title));
    const { body, style } = pageOf(raw.kind, title, raw);
    const { content, language } = encodeScrubbed(raw.kind, body, chartSpec);
    return this.db.transaction((tx) => {
      const n = tx
        .select({ n: count() })
        .from(artifacts)
        .where(eq(artifacts.conversationId, scope.conversationId))
        .get()!.n;
      if (n >= ARTIFACT_LIMITS.artifactsPerConversation) throw new ArtifactError("artifact_limit");
      const at = this.now();
      const artifact = tx
        .insert(artifacts)
        .values({
          id: crypto.randomUUID(),
          userId: scope.userId,
          conversationId: scope.conversationId,
          messageId: this.messageOf(scope),
          runId: scope.runId,
          kind: raw.kind,
          title,
          language,
          latestVersion: 1,
          createdAt: at,
          updatedAt: at,
        })
        .returning()
        .get();
      const version = this.insertVersion(tx, artifact.id, 1, {
        title,
        content,
        language,
        runId: scope.runId,
        at,
      });
      return { artifact, version, style };
    });
  }

  /**
   * A new version of an artifact of the scope's conversation. An id from another conversation (or user) is not
   * found. The same content, title and language as the latest version adds nothing (a repeated call returns
   * it). A code artifact keeps the latest version's language unless the call gives one.
   */
  update(
    scope: ArtifactScope,
    artifactId: string,
    raw: { title?: unknown } & ArtifactBody,
  ): { artifact: ArtifactRow; version: ArtifactVersionRow; style?: DeckStyle | undefined } {
    if (!this.owns(scope)) throw new ArtifactError("artifact_not_allowed");
    const a = this.get(artifactId);
    if (!a || a.conversationId !== scope.conversationId || a.userId !== scope.userId)
      throw new ArtifactError("artifact_not_found");
    const title = raw.title === undefined ? a.title : cleanTitle(scrubTitle(raw.title));
    const latest = this.version(a.id, a.latestVersion);
    const { body, style } = pageOf(a.kind, title, raw, latest);
    const enc = encodeScrubbed(a.kind, body);
    const language =
      a.kind === "code" && raw.language === undefined ? (latest?.language ?? null) : enc.language;
    const made = this.append(a.id, {
      title,
      content: enc.content,
      language,
      runId: scope.runId,
      revertedFrom: null,
    });
    return { ...made, style };
  }

  /**
   * One version (default the latest) of an artifact of the scope's conversation, for `artifact_read` (#53): the
   * same checks as `update` — an id from another conversation (or user) is not found. Scrubbed like every read. One
   * that `shows` a known value (#423) is given with that said: a new version without it is written from this text.
   */
  readFor(
    scope: ArtifactScope,
    artifactId: string,
    version?: number,
  ): { artifact: ArtifactRow } & ReadVersion {
    if (!this.owns(scope)) throw new ArtifactError("artifact_not_allowed");
    const a = this.get(artifactId);
    if (!a || a.conversationId !== scope.conversationId || a.userId !== scope.userId)
      throw new ArtifactError("artifact_not_found");
    const r = this.read(a.id, version ?? a.latestVersion);
    if (!r) throw new ArtifactError("artifact_not_found");
    if (isRedactedContent(r.version.content)) throw new ArtifactError("artifact_redacted");
    return { artifact: a, ...r };
  }

  /** Restores version `version` by copying it (title, content, language) as the newest version. */
  revert(artifactId: string, version: number): { artifact: ArtifactRow; version: ArtifactVersionRow } {
    const old = this.version(artifactId, version);
    const a = this.get(artifactId);
    if (!old || !a) throw new ArtifactError("artifact_not_found");
    // An unreadable version is not made the newest by copying it (#53 review).
    if (isRedactedContent(old.content)) throw new ArtifactError("artifact_redacted");
    return this.append(a.id, {
      title: old.title,
      content: old.content,
      language: old.language ?? null,
      runId: null,
      revertedFrom: old.version,
    });
  }

  private append(
    id: string,
    v: {
      title: string;
      content: string;
      language: string | null;
      runId: string | null;
      revertedFrom: number | null;
    },
  ): { artifact: ArtifactRow; version: ArtifactVersionRow } {
    return this.db.transaction((tx) => {
      const a = tx.select().from(artifacts).where(eq(artifacts.id, id)).get();
      if (!a) throw new ArtifactError("artifact_not_found");
      const latest = tx
        .select()
        .from(artifactVersions)
        .where(and(eq(artifactVersions.artifactId, id), eq(artifactVersions.version, a.latestVersion)))
        .get()!;
      if (
        v.revertedFrom === null &&
        latest.contentHash === sha256(v.content) &&
        latest.title === v.title &&
        (latest.language ?? null) === v.language
      )
        return { artifact: a, version: latest };
      if (a.latestVersion >= ARTIFACT_LIMITS.versionsPerArtifact) throw new ArtifactError("artifact_limit");
      const at = this.now();
      const next = a.latestVersion + 1;
      const version = this.insertVersion(tx, id, next, { ...v, at });
      const artifact = tx
        .update(artifacts)
        .set({ latestVersion: next, title: v.title, language: v.language, updatedAt: at })
        .where(eq(artifacts.id, id))
        .returning()
        .get();
      return { artifact, version };
    });
  }

  private insertVersion(
    tx: Pick<Db, "insert">,
    artifactId: string,
    version: number,
    v: {
      title: string;
      content: string;
      language: string | null;
      runId: string | null;
      revertedFrom?: number | null;
      at: number;
    },
  ): ArtifactVersionRow {
    // #297 (PR #346 r6): what is really stored — after the kind's check (`scrubStored`, its unreadable state included)
    // — checked once more: a version that would store a known value (even the fixed unreadable text, registered) is
    // not written.
    if ([v.title, v.content, v.language ?? ""].some((x) => finalHits(x).length > 0))
      throw new ArtifactError("artifact_redacted");
    return tx
      .insert(artifactVersions)
      .values({
        artifactId,
        version,
        title: v.title,
        content: v.content,
        language: v.language,
        contentHash: sha256(v.content),
        bytes: Buffer.byteLength(v.content, "utf8"),
        runId: v.runId,
        revertedFrom: v.revertedFrom ?? null,
        createdAt: v.at,
      })
      .returning()
      .get();
  }

  /**
   * A fork's copy of an artifact (#52, "이어서 대화하기"): a new artifact of `to` (the forker's conversation, which they
   * own) holding the given versions — the ones the share showed — numbered 1…n, oldest first. Scrubbed like every
   * write; no run made it (`runId` null), its message is linked by the fork once that is copied (`linkMessage`).
   */
  copyInto(
    to: { userId: string; conversationId: string },
    src: { kind: ArtifactKind },
    versions: readonly { title: string; language: string | null; content: string }[],
  ): ArtifactRow {
    if (!this.owns({ ...to, runId: "" })) throw new ArtifactError("artifact_not_allowed");
    if (!versions.length || versions.length > ARTIFACT_LIMITS.versionsPerArtifact)
      throw new ArtifactError("artifact_bad_input");
    return this.db.transaction((tx) => {
      const n = tx
        .select({ n: count() })
        .from(artifacts)
        .where(eq(artifacts.conversationId, to.conversationId))
        .get()!.n;
      if (n >= ARTIFACT_LIMITS.artifactsPerConversation) throw new ArtifactError("artifact_limit");
      const at = this.now();
      const clean = versions.map((v) => ({
        title: scrubKnown(v.title),
        language: v.language === null ? null : scrubKnown(v.language),
        content: scrubStored(src.kind, v.content),
      }));
      const last = clean.at(-1)!;
      const artifact = tx
        .insert(artifacts)
        .values({
          id: crypto.randomUUID(),
          userId: to.userId,
          conversationId: to.conversationId,
          messageId: null,
          runId: null,
          kind: src.kind,
          title: last.title,
          language: last.language,
          latestVersion: clean.length,
          createdAt: at,
          updatedAt: at,
        })
        .returning()
        .get();
      clean.forEach((v, i) => this.insertVersion(tx, artifact.id, i + 1, { ...v, runId: null, at }));
      return artifact;
    });
  }

  /** The fork's copied message an artifact copy came with (#52). */
  linkMessage(id: string, messageId: string): void {
    this.db.update(artifacts).set({ messageId }).where(eq(artifacts.id, id)).run();
  }

  // Reads are scrubbed too (round 24): a secret registered after an artifact was stored never comes back in the
  // API, the raw page, a download or an export.
  get(id: string): ArtifactRow | undefined {
    return scrubKnownDeep(this.db.select().from(artifacts).where(eq(artifacts.id, id)).get());
  }

  /** A conversation's artifacts, newest first. */
  list(conversationId: string): ArtifactRow[] {
    return this.db
      .select()
      .from(artifacts)
      .where(eq(artifacts.conversationId, conversationId))
      .orderBy(desc(artifacts.createdAt), desc(sql`rowid`))
      .all()
      .map((r) => scrubKnownDeep(r));
  }

  /**
   * The caller's own artifacts across conversations (#28 "내가 만든 것"), most recently changed first, each with
   * its conversation's title. Only artifacts the user made in a conversation the user owns. Keyset paged by
   * `(updatedAt, id)`; `cursor` is the last item of the previous page.
   */
  listByUser(
    userId: string,
    limit: number,
    cursor?: { updatedAt: number; id: string },
  ): {
    items: (ArtifactRow & { conversationTitle: string })[];
    next: { updatedAt: number; id: string } | null;
  } {
    const rows = this.db
      .select({ a: artifacts, conversationTitle: conversations.title })
      .from(artifacts)
      .innerJoin(conversations, eq(conversations.id, artifacts.conversationId))
      .where(
        and(
          eq(artifacts.userId, userId),
          eq(conversations.ownerId, userId),
          cursor
            ? or(
                lt(artifacts.updatedAt, cursor.updatedAt),
                and(eq(artifacts.updatedAt, cursor.updatedAt), lt(artifacts.id, cursor.id)),
              )
            : undefined,
        ),
      )
      .orderBy(desc(artifacts.updatedAt), desc(artifacts.id))
      .limit(limit + 1)
      .all();
    const items = rows
      .slice(0, limit)
      .map((r) => scrubKnownDeep({ ...r.a, conversationTitle: r.conversationTitle }));
    const last = rows.length > limit ? rows[limit - 1]!.a : undefined;
    return { items, next: last ? { updatedAt: last.updatedAt, id: last.id } : null };
  }

  /**
   * What one run made or changed in its conversation (#28: the artifact cards of its reply): each artifact once,
   * with the newest version that run wrote, in the order the run first touched them. Read from the stored versions
   * — never from what the runtime reported.
   */
  /**
   * `finance_chart` (#306): its `table` and `chart` artifacts and the record of their pair, in **one** SQLite
   * transaction — the artifact limit, or any failing write, leaves none of the three (no lone table card, no pair
   * without its artifacts). `inlineChart`: the answer draws the chart above the table (price lines, comparisons,
   * candles; financials bars stay cards only). The record also marks both cards as the finance tool's.
   */
  createFinanceSet(
    scope: ArtifactScope,
    table: { title: string; table: unknown },
    chart: { title: string; chart: unknown },
    inlineChart: boolean,
  ): {
    table: { artifact: ArtifactRow; version: ArtifactVersionRow };
    chart: { artifact: ArtifactRow; version: ArtifactVersionRow };
  } {
    return this.db.transaction(() => {
      const t = this.create(scope, { kind: "table", ...table });
      const c = this.create(scope, { kind: "chart", ...chart }, FinanceChartSpec);
      this.recordFinancePair(
        scope.runId,
        { artifactId: t.artifact.id, version: t.version.version },
        { artifactId: c.artifact.id, version: c.version.version },
        inlineChart,
      );
      return { table: t, chart: c };
    });
  }

  /** The record of one `finance_chart` pair (#306) — only inside `createFinanceSet`'s transaction. */
  recordFinancePair(
    runId: string,
    table: { artifactId: string; version: number },
    chart: { artifactId: string; version: number },
    inlineChart: boolean,
  ): void {
    this.db
      .insert(financeChartPairs)
      .values({
        runId,
        tableId: table.artifactId,
        tableVersion: table.version,
        chartId: chart.artifactId,
        chartVersion: chart.version,
        inlineChart,
        createdAt: Date.now(),
      })
      .run();
  }

  /** The pairs `finance_chart` stored for this run (#306), in the order it stored them. */
  financePairs(runId: string): {
    tableId: string;
    tableVersion: number;
    chartId: string;
    chartVersion: number;
    inlineChart: boolean;
  }[] {
    return this.db
      .select({
        tableId: financeChartPairs.tableId,
        tableVersion: financeChartPairs.tableVersion,
        chartId: financeChartPairs.chartId,
        chartVersion: financeChartPairs.chartVersion,
        inlineChart: financeChartPairs.inlineChart,
      })
      .from(financeChartPairs)
      .where(eq(financeChartPairs.runId, runId))
      .orderBy(asc(sql`rowid`))
      .all();
  }

  refsOfRun(conversationId: string, runId: string): { artifactId: string; version: number }[] {
    return this.db
      .select({
        artifactId: artifactVersions.artifactId,
        version: max(artifactVersions.version),
      })
      .from(artifactVersions)
      .innerJoin(artifacts, eq(artifacts.id, artifactVersions.artifactId))
      .where(and(eq(artifacts.conversationId, conversationId), eq(artifactVersions.runId, runId)))
      .groupBy(artifactVersions.artifactId)
      .orderBy(asc(sql`min(${artifactVersions}.rowid)`))
      .all()
      .flatMap((r) => (r.version === null ? [] : [{ artifactId: r.artifactId, version: r.version }]));
  }

  /** Versions of one artifact, oldest first (API responses leave the content out: `toVersionInfo`). */
  versions(id: string): ArtifactVersionRow[] {
    return this.readAll(id).map(givenOut);
  }

  /** The numbers of its versions, oldest first — no text is read. */
  versionNumbers(id: string): number[] {
    return this.db
      .select({ version: artifactVersions.version })
      .from(artifactVersions)
      .where(eq(artifactVersions.artifactId, id))
      .orderBy(asc(artifactVersions.version))
      .all()
      .map((v) => v.version);
  }

  private readAll(id: string): ReadVersion[] {
    const kind = this.kindOf(id);
    return this.db
      .select()
      .from(artifactVersions)
      .where(eq(artifactVersions.artifactId, id))
      .orderBy(asc(artifactVersions.version))
      .all()
      .map((v) => readVersion(v, kind));
  }

  /**
   * The versions as the API lists them (no content), a report's marked (`isReport`), a deck's too (`isDeck`, #738), a moving
   * picture's with its length (#758, none that cannot be read) — for their `owner`, also the ones a new version can be
   * written from (`rewritable`, #423).
   */
  versionInfos(id: string, owner = false): ArtifactVersionInfo[] {
    const html = this.kindOf(id) === "html";
    return this.readAll(id).map((r) => ({
      ...toVersionInfo(givenOut(r)),
      ...(html && lengthMark(motionSeconds(givenOut(r).content))),
      ...(owner && r.shows ? { rewritable: true as const } : {}),
      ...(this.isReport(id, r.version.version) ? { report: true as const } : {}),
      ...(html && isDeck(r.version.content) ? { deck: true as const } : {}),
    }));
  }

  /**
   * Whether a version is a 깊이 조사 report as the server wrote it (#386): made by a research job's end
   * (`research:<job>` — never a step's `research:<job>:<step>`), or a copy of such a version (a revert names an
   * earlier one, so this ends). A version a model wrote is not one, nor is a fork's copy, nor a text that only looks
   * like one. For its name and frame only (`REPORT_STYLE`) — never for access or trust.
   */
  isReport(id: string, version: number): boolean {
    const v = this.db
      .select({ runId: artifactVersions.runId, revertedFrom: artifactVersions.revertedFrom })
      .from(artifactVersions)
      .where(and(eq(artifactVersions.artifactId, id), eq(artifactVersions.version, version)))
      .get();
    if (!v) return false;
    if (v.runId !== null) return /^research:[^:]+$/.test(v.runId);
    return v.revertedFrom !== null && this.isReport(id, v.revertedFrom);
  }

  /**
   * Whether its newest version is a deck (#738), for a list: of each page only the few characters that tell leave the
   * database. By its text, so a restored deck and a fork's copy are ones too. For its name only, like `isReport`.
   */
  newestIsDeck(a: Pick<ArtifactRow, "id" | "kind" | "latestVersion">): boolean {
    if (a.kind !== "html") return false;
    const { content } = artifactVersions;
    const v = this.db
      .select({ main: sql<string>`substr(${content}, instr(${content}, '<main'), ${DECK_START})` })
      .from(artifactVersions)
      .where(and(eq(artifactVersions.artifactId, a.id), eq(artifactVersions.version, a.latestVersion)))
      .get();
    return !!v && startsDeck(v.main);
  }

  /** A version's mark and length as a moving picture (#758), by the few characters that tell. */
  motionOf(id: string, version: number): { motion?: number } {
    if (this.kindOf(id) !== "html") return {};
    const v = this.db
      .select({ head: sql<string>`substr(${artifactVersions.content}, 1, ${MOTION_HEAD})` })
      .from(artifactVersions)
      .where(and(eq(artifactVersions.artifactId, id), eq(artifactVersions.version, version)))
      .get();
    return lengthMark(v && motionSeconds(v.head));
  }

  /**
   * Whether a version is the table or the chart one `finance_chart` call stored (#306), or a copy of such a version (a
   * revert names an earlier one, so this ends): its numbers are the server's own. By the record that call wrote with
   * them, never by how the content looks — a version a model wrote is not one, nor is a fork's copy (#524).
   */
  isFinance(id: string, version: number): boolean {
    const v = this.db
      .select({ runId: artifactVersions.runId, revertedFrom: artifactVersions.revertedFrom })
      .from(artifactVersions)
      .where(and(eq(artifactVersions.artifactId, id), eq(artifactVersions.version, version)))
      .get();
    if (!v) return false;
    if (v.runId === null) return v.revertedFrom !== null && this.isFinance(id, v.revertedFrom);
    return this.financePairs(v.runId).some(
      (p) =>
        (p.chartId === id && p.chartVersion === version) || (p.tableId === id && p.tableVersion === version),
    );
  }

  private kindOf(id: string): ArtifactKind | undefined {
    return this.db.select({ kind: artifacts.kind }).from(artifacts).where(eq(artifacts.id, id)).get()?.kind;
  }

  version(id: string, version: number): ArtifactVersionRow | undefined {
    const r = this.read(id, version);
    return r && givenOut(r);
  }

  private read(id: string, version: number): ReadVersion | undefined {
    const v = this.db
      .select()
      .from(artifactVersions)
      .where(and(eq(artifactVersions.artifactId, id), eq(artifactVersions.version, version)))
      .get();
    return v && readVersion(v, this.kindOf(id));
  }
}
