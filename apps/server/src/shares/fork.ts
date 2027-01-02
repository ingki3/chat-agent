import crypto from "node:crypto";
import fs from "node:fs";
import {
  DocumentRef,
  MessagePart,
  type ChatSettings,
  type FileLocator,
  type Message,
} from "@agentlee/shared";
import type { ArtifactStore, ArtifactRow } from "../artifacts/store.js";
import type { FileWriteLock } from "../backup/lock.js";
import type { ConversationRow, ConversationStore } from "../conversations/store.js";
import type { Db } from "../db/client.js";
import type { FileRow, FileStore } from "../files/store.js";
import { writeInputCopy } from "../python/service.js";
import { isRedactedContent, scrubKnown } from "../secrets/known.js";
import { storedOrReplaced } from "../secrets/serialized.js";
import { snippetKey } from "../citations/store.js";
import type { SourceStore } from "../web/sources.js";
import { WebImageStore } from "../web/images.js";
import type { ForkSource } from "./projection.js";
import type { ShareRow } from "./store.js";

/** What the fork starts on: the forker's own defaults (FR-12.6 fallback applied), or none usable yet. */
export type ForkStart = {
  settings: ChatSettings | null;
  fallback: boolean;
  limitedUntil?: number | undefined;
};

/** Ids of the original → ids of the copy, per kind (also the provenance rows, `fork_items`). */
type IdMap = {
  message: Map<string, string>;
  file: Map<string, string>;
  artifact: Map<string, { id: string; versions: Map<number, number> }>;
  source: Map<string, string>;
  /** Citation rows the copied notes stand for (#186 review 2차), copied into the fork; absent → none. */
  citation?: Map<string, string>;
};

/** Messages still being written are not copied: they would stay "streaming" in the copy forever. */
const UNFINISHED = new Set<Message["status"]>(["pending", "streaming"]);

/**
 * A message's (already projected) parts with every id moved to the copy's: files, artifacts and their versions, cited
 * sources. A reference to something the copy does not have is dropped (a card, a chip) or cut (a note's source), never
 * left pointing at the original. `citation_ref` parts point at citation rows of the original's runs: dropped.
 */
/** A locator without its range and box: the unit it names only. */
function unitOnly(l: FileLocator): FileLocator {
  const { charRange: _r, bbox: _b, ...rest } = l;
  void _r;
  void _b;
  return rest;
}

export function remapParts(parts: readonly MessagePart[], ids: IdMap): MessagePart[] {
  const version = (artifactId: string, v: number | undefined) => {
    const a = ids.artifact.get(artifactId);
    if (!a) return undefined;
    if (v === undefined) return { id: a.id, version: undefined };
    const n = a.versions.get(v);
    return n === undefined ? undefined : { id: a.id, version: n };
  };
  return parts.flatMap((p): MessagePart[] => {
    switch (p.type) {
      // A 깊이 조사 card (#211) is the original's job: the copy keeps its summary and report artifact, not the job.
      case "research":
      case "reasoning":
      case "citation_ref":
        return [];
      case "tool_result":
        // Already projected (no output); kept so tool calls still pair up.
        return [
          { type: "tool_result", callId: p.callId, output: null, ...(p.isError ? { isError: true } : {}) },
        ];
      case "file_ref": {
        const id = ids.file.get(p.fileId);
        if (id) return [{ ...p, fileId: id }];
        // A web picture not copied (a youth forker, #307 확정 3): its caption and source link stay, no file.
        return p.figure ? [{ ...p, fileId: "", figure: { ...p.figure, withheld: true } }] : [];
      }
      case "artifact_ref": {
        const to = version(p.artifactId, p.version);
        if (!to) return [];
        return [{ type: "artifact_ref", artifactId: to.id, ...(to.version ? { version: to.version } : {}) }];
      }
      case "table": {
        const { artifactId, artifactVersion, chart, ...rest } = p;
        const to = artifactId ? version(artifactId, artifactVersion) : undefined;
        // The chart drawn with it (#306): the copy's chart version while the copy has the table's too (the pair), or
        // none — never the original's id.
        const drawn = chart && to?.version ? version(chart.artifactId, chart.version) : undefined;
        return [
          {
            ...rest,
            ...(to ? { artifactId: to.id, ...(to.version ? { artifactVersion: to.version } : {}) } : {}),
            ...(drawn?.version ? { chart: { artifactId: drawn.id, version: drawn.version } } : {}),
          },
        ];
      }
      case "citation_note":
        return [
          {
            ...p,
            citations: p.citations.map((c) => {
              const { locator, fileId: cited, citationId: row, ...rest } = c;
              const fileId = locator ? ids.file.get(locator.fileId) : undefined;
              // The cited file's copy (#186: what a follow-up in the copy carries over); none in the copy → cut.
              const copy = cited ? ids.file.get(cited) : undefined;
              // The copied citation row (the whole passage a follow-up in the copy checks again); none → cut.
              const rowCopy = row ? ids.citation?.get(row) : undefined;
              return {
                ...rest,
                sourceId: c.sourceId ? (ids.source.get(c.sourceId) ?? null) : null,
                // Without its row in the copy the place is a unit only (review #186 6차): no range to stand behind.
                ...(locator && fileId
                  ? { locator: rowCopy ? { ...locator, fileId } : unitOnly({ ...locator, fileId }) }
                  : {}),
                ...(copy ? { fileId: copy } : {}),
                ...(rowCopy ? { citationId: rowCopy } : {}),
              };
            }),
          },
        ];
      default:
        return [p];
    }
  });
}

export type ForkDeps = {
  db: Db;
  lock: FileWriteLock;
  conversations: ConversationStore;
  files: FileStore;
  artifacts: ArtifactStore;
  sources: SourceStore;
  /** Queues a copied file for text extraction (#48): the copy is extracted from its own bytes. */
  extract?: (fileId: string) => void;
  now?: () => number;
};

type ForkInput = {
  read: () => { share: ShareRow; source: ForkSource } | null;
  forkerId: string;
  start: ForkStart | null;
};

/**
 * "이어서 대화하기" (#52, PRD FR-14.3·14.4, docs/decisions/sharing.md): copies a share's projection — `forkSource`, i.e.
 * `bundle(share, p)` and nothing else — into a new conversation of the forker (`kind = fork`, `forkedFrom` = the
 * share), on the forker's own defaults. Every copy is a new row owned by the forker: messages (projected parts only),
 * files (their bytes copied, never linked), the visible artifact versions (numbered 1…n), the cited sources (what the
 * view showed, never the page text). Nothing of the original's runtime sessions, runs, connections or secrets
 * comes along. Each copied item is recorded in `fork_items` (original id → copy id): the provenance #54's delete
 * cascade relies on to leave fork copies alone.
 *
 * The files' bytes are copied first, to temporary files, off the event loop and outside the lock (#382): other requests
 * and a backup go on meanwhile. Then all of it is one transaction inside the file-write lock: the fork exists whole or
 * not at all (a copy's bytes are removed again when the transaction does not commit). That step reads the share again
 * and is synchronous to its end: no revoke, edit or new secret can come between that read and what is stored.
 */
export class ForkService {
  private readonly now: () => number;

  constructor(private readonly deps: ForkDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * `read` gives the share and its projection's fork source *now* — called inside the lock and the transaction, so
   * a revoke while the files were copied or the fork waited for the lock is seen (null: refused, `ForkRefused`).
   * Every round copies the files that read named and no round had tried (one sent meanwhile too); each file is tried
   * once, so the rounds end. Only the bytes come from an earlier read — what is stored is the last one's.
   */
  async fork(input: ForkInput): Promise<ConversationRow> {
    // Original file id → its checked temporary copy (undefined: it could not be read), and every file made here.
    const copies = new Map<string, string | undefined>();
    const temps: string[] = [];
    try {
      for (;;) {
        const r = await this.commit(input, copies);
        if (!Array.isArray(r)) return r;
        for (const f of r) copies.set(f.id, await this.copyToTemp(f, temps));
      }
    } finally {
      for (const t of temps)
        try {
          fs.rmSync(t, { force: true }); // the ones the fork took are gone already
        } catch {
          // left for the next start's sweep
        }
    }
  }

  /**
   * A stored file's bytes in a temporary file, checked against its row; undefined when they cannot be read or are not
   * what it says. `temps` gets the file only once it was made here: one that could not be opened is not this fork's to
   * remove.
   */
  private async copyToTemp(f: FileRow, temps: string[]): Promise<string | undefined> {
    const fd = this.deps.files.open(f);
    if (fd === undefined) return undefined;
    try {
      const tmp = this.deps.files.tempFile();
      try {
        const same = await writeInputCopy(fd, tmp, f.bytes, f.sha256);
        temps.push(tmp);
        return same ? tmp : undefined;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).syscall !== "open") temps.push(tmp);
        throw e;
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * The whole fork, stored in one step from the share as it is now — or, nothing stored, its files not copied yet.
   * Nothing in the lock's callback may wait: what it read is what it stores.
   */
  private async commit(
    input: ForkInput,
    copies: ReadonlyMap<string, string | undefined>,
  ): Promise<ConversationRow | FileRow[]> {
    const { db, conversations, files, artifacts, sources } = this.deps;
    const { forkerId } = input;
    const made: FileRow[] = [];
    const forkId = crypto.randomUUID();
    const conv = await this.deps.lock.write(() => {
      try {
        return db.$client.transaction(() => {
          const now = input.read();
          if (!now) throw new ForkRefused();
          const { share, source } = now;
          const missing = source.files.filter((f) => !copies.has(f.id));
          if (missing.length) return missing;
          const b = source.bundle;
          const title =
            share.itemKind === "artifact"
              ? (b.artifacts[0]?.title ?? "공유받은 아티팩트")
              : b.conversation?.title || "공유받은 대화";
          const c = conversations.create(forkerId, {
            title: scrubKnown(title).slice(0, 200) || "공유받은 대화",
            kind: "fork",
            forkedFrom: share.id,
            settings: input.start?.settings ?? null,
            fallback: input.start?.fallback ?? false,
            limitedUntil: input.start?.limitedUntil,
          });
          const ids: IdMap = {
            message: new Map(),
            file: new Map(),
            artifact: new Map(),
            source: new Map(),
            citation: new Map(),
          };
          const to = { userId: forkerId, conversationId: c.id };
          // Files first (the messages' parts name them), without a message until those exist.
          const webImages = new WebImageStore(db);
          for (const f of source.files) {
            const tmp = copies.get(f.id);
            if (!tmp) continue;
            const copy = files.addCopy(f, to, tmp);
            made.push(copy);
            ids.file.set(f.id, copy.id);
            // A web picture's copy keeps its mark, figure and source (#307 확정 4).
            webImages.copy(f.id, copy.id);
          }
          // Artifacts: the visible versions only; a document version whose file is not in the copy is left out.
          const artifactMessage = new Map<string, string>();
          for (const a of b.artifacts) {
            const kept: { n: number; title: string; language: string | null; content: string }[] = [];
            for (const v of source.versions.get(a.id) ?? []) {
              let content = v.content;
              // An unreadable version (#53 review) is copied as it is: unreadable in the fork too.
              if (a.kind === "document" && !isRedactedContent(content)) {
                const ref = DocumentRef.safeParse(safeJson(v.content));
                const fileId = ref.success ? ids.file.get(ref.data.fileId) : undefined;
                if (!ref.success || !fileId) continue;
                content = JSON.stringify({ ...ref.data, fileId });
              }
              kept.push({ n: v.version, title: v.title, language: v.language ?? null, content });
            }
            if (!kept.length) continue;
            const copy: ArtifactRow = artifacts.copyInto(to, { kind: a.kind }, kept);
            ids.artifact.set(a.id, { id: copy.id, versions: new Map(kept.map((v, i) => [v.n, i + 1])) });
            if (a.messageId) artifactMessage.set(copy.id, a.messageId);
          }
          for (const s of b.sources) ids.source.set(s.id, sources.copyInto({ ...to, forkId }, s).id);
          copyCitationRows(db, share.conversationId, b.messages, source.citations, ids, to);
          // Messages, in history order, finished ones only — their parts moved to the copies' ids.
          let last: string | undefined;
          for (const m of b.messages) {
            if (UNFINISHED.has(m.status)) continue;
            const row = conversations.append(c.id, {
              role: m.role,
              parts: remapParts(MessagePart.array().parse(m.parts), ids),
              runtime: m.runtime,
              model: m.model,
              effort: m.effort,
              status: m.status,
            });
            ids.message.set(m.id, row.id);
            last = row.id;
          }
          // An artifact share has no messages: one note says what was copied and shows the card.
          if (share.itemKind === "artifact") {
            const a = [...ids.artifact.values()][0];
            // A moving picture's card (#758) names its version: only the newest one's plays, once the copy is changed.
            const named = a &&
              artifacts.motionOf(a.id, a.versions.size).motion && { version: a.versions.size };
            const name = b.artifacts[0]?.title ?? "";
            last = conversations.append(c.id, {
              role: "assistant",
              parts: [
                {
                  type: "text",
                  text: `공유받은 「${name}」을(를) 내 대화로 복사했어요. 고칠 내용을 말해 주세요.`,
                },
                ...(a ? [{ type: "artifact_ref" as const, artifactId: a.id, ...named }] : []),
              ],
            }).id;
            for (const copy of ids.artifact.values()) artifacts.linkMessage(copy.id, last);
          } else
            for (const [copyId, from] of artifactMessage) {
              const m = ids.message.get(from);
              if (m) artifacts.linkMessage(copyId, m);
            }
          // Each file goes with its copied message; one whose message is not in the copy (a restored document's file)
          // with the last message — never left without one (that is an unsent composer file).
          const byCopy = new Map(source.files.map((f) => [ids.file.get(f.id), f]));
          for (const copy of made) {
            const from = byCopy.get(copy.id)?.messageId;
            const m = (from && ids.message.get(from)) || last;
            if (m) files.linkCopy(copy.id, m);
          }
          db.$client
            .prepare(
              `insert into forks (id, user_id, conversation_id, share_id, source_conversation_id, source_item_kind,
                 source_item_id, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              forkId,
              forkerId,
              c.id,
              share.id,
              share.conversationId,
              share.itemKind,
              share.itemId,
              this.now(),
            );
          const item = db.$client.prepare(
            "insert into fork_items (fork_id, item_type, source_id, copy_id) values (?, ?, ?, ?)",
          );
          for (const [k, map] of [
            ["message", ids.message],
            ["file", ids.file],
            ["source", ids.source],
          ] as const)
            for (const [from, copy] of map) item.run(forkId, k, from, copy);
          for (const [from, copy] of ids.artifact) item.run(forkId, "artifact", from, copy.id);
          return conversations.get(c.id)!;
        })();
      } catch (e) {
        for (const f of made) files.discard(f);
        throw e;
      }
    });
    // Committed: the fork is made. A copy whose extraction cannot be queued has no extraction row, and the next start
    // queues it (`FileExtracts.resume`).
    for (const f of made)
      try {
        this.deps.extract?.(f.id);
      } catch {
        // queued at the next start
      }
    return conv;
  }
}

/** The share no longer reaches the forker (revoked, retargeted, owner deactivated, item gone): 403. */
export class ForkRefused extends Error {
  constructor() {
    super("fork_refused");
  }
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/**
 * The citation rows the copied messages' notes stand for (#186 review 2·3차), when the share lets the viewer see them
 * (`allowed`, the projection's citations): each copied into the fork — through the secrets known now (snippet,
 * quote, locator; the key recomputed from the masked snippet), its source and file moved to the copies (a row whose
 * source or file the copy lacks is not copied: that entry carries nothing there), the forker's own, a run of its own
 * (`fork:<id>`, no run is copied), its unit hash as it was (the copy is extracted from the same bytes). Complete rows
 * only. What a follow-up in the copy checks a carried number
 * against: the whole passage, kept server-side. Entries without a row id (stored before) are not copied.
 */
function copyCitationRows(
  db: Db,
  fromConversation: string,
  messages: readonly { parts: unknown }[],
  allowed: ReadonlySet<string>,
  ids: IdMap,
  to: { userId: string; conversationId: string },
): void {
  const want = new Set<string>();
  for (const m of messages)
    for (const p of (m.parts as MessagePart[] | null) ?? [])
      if (p?.type === "citation_note")
        for (const c of p.citations) if (c.citationId && allowed.has(c.citationId)) want.add(c.citationId);
  // Complete rows only (review #186 4차): a row that may hold a cut passage carries nothing anywhere.
  const read = db.$client.prepare(
    "select * from citations where id = ? and conversation_id = ? and complete = 1",
  );
  const insert = db.$client.prepare(
    `insert into citations (id, run_id, conversation_id, user_id, n, source_id, status, snippet, snippet_key, quote,
       file_id, locator, unit_hash, complete) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const id of want) {
    const r = read.get(id, fromConversation) as
      | {
          n: number;
          source_id: string | null;
          file_id: string | null;
          status: string;
          snippet: string;
          quote: string | null;
          locator: string | null;
          unit_hash: string | null;
          complete: number;
        }
      | undefined;
    if (!r) continue;
    const sourceId = r.source_id ? ids.source.get(r.source_id) : null;
    const fileId = r.file_id ? ids.file.get(r.file_id) : null;
    if (sourceId === undefined || fileId === undefined) continue;
    let locator: string | null = null;
    if (r.locator && fileId) {
      const parsed = safeJson(r.locator);
      if (parsed && typeof parsed === "object")
        locator = storedOrReplaced("citations.locator", { ...(parsed as Record<string, unknown>), fileId });
    }
    const snippet = scrubKnown(r.snippet);
    const copy = crypto.randomUUID();
    insert.run(
      copy,
      `fork:${copy}`,
      to.conversationId,
      to.userId,
      r.n,
      sourceId,
      r.status,
      snippet,
      snippetKey(snippet),
      r.quote === null ? null : scrubKnown(r.quote),
      fileId,
      locator,
      r.unit_hash,
      r.complete,
    );
    ids.citation!.set(id, copy);
  }
}
