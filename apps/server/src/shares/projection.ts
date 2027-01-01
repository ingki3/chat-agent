import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  MessagePart,
  type Artifact,
  type IncomingShare,
  type Message,
  type SharedView,
} from "@agentlee/shared";
import type { UserStore } from "../auth/users.js";
import type { Db } from "../db/client.js";
import type { ConversationStore, MessageRow } from "../conversations/store.js";
import {
  scrubStored,
  toArtifact,
  type ArtifactRow,
  type ArtifactStore,
  type ArtifactVersionRow,
} from "../artifacts/store.js";
import { toUploadedFile, type FileRow, type FileStore } from "../files/store.js";
import { toSource, type SourceStore } from "../web/sources.js";
import { scrubKnown } from "../secrets/known.js";
import type { ShareRow, ShareStore, SnapshotItem } from "./store.js";
import { projectPart } from "./views.js";

/**
 * What one share lets one viewer see (#29). Everything a shared viewer is served — conversation, messages, files,
 * artifact versions, sources, run events, search hits, and later forks (#52), exports and references (#26) — is
 * cut to this, and nothing else decides it.
 */
export type Projection = {
  /** The conversation the shared item belongs to. */
  conversationId: string;
  /** The shares it was made from (one, or several of the same conversation for the same viewer). */
  shareIds: string[];
  /** Messages by id. Live: the active history now; snapshot: the frozen list (now edited away or not). */
  messages: Set<string>;
  files: Set<string>;
  /** Artifact id → its visible versions. */
  versions: Map<string, Set<number>>;
  citations: Set<string>;
  sources: Set<string>;
  /**
   * 답변 안 출처 이미지 (#307 확정 3): the viewer is a youth account — the web pictures' files are not in `files` (no
   * view, no download, no fork copy); their answers keep the caption and the source link (`withheld`).
   */
  webImagesWithheld?: boolean;
};

const empty = (conversationId: string, shareIds: string[]): Projection => ({
  conversationId,
  shareIds,
  messages: new Set(),
  files: new Set(),
  versions: new Map(),
  citations: new Set(),
  sources: new Set(),
});

/** The union of several projections of the same conversation (a viewer may be reached by more than one share). */
export function unionOf(ps: Projection[]): Projection | null {
  if (!ps.length) return null;
  const out = empty(ps[0]!.conversationId, []);
  for (const p of ps) {
    out.shareIds.push(...p.shareIds);
    for (const k of ["messages", "files", "citations", "sources"] as const)
      for (const v of p[k]) out[k].add(v);
    if (p.webImagesWithheld) out.webImagesWithheld = true;
    for (const [a, vs] of p.versions) {
      const set = out.versions.get(a) ?? new Set<number>();
      for (const v of vs) set.add(v);
      out.versions.set(a, set);
    }
  }
  return out;
}

const sha = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const json = (xs: Iterable<string>) => JSON.stringify([...xs]);

// The views of a message's parts and events (#362 round 4: in a module of their own, so the place-list judgement
// reads every view without importing the share policy).
export { projectEvent, projectPart, withholdWebEvent, withholdWebFigures } from "./views.js";

/**
 * The share policy (#29, PRD FR-14, decision #3). `project(share, viewer)` is THE projection function: every read a
 * shared viewer makes goes through it (directly, or through `conversationView` / `artifactView` / `viewers`, which
 * only combine its results). See docs/decisions/sharing.md for the list of paths and the rule for new ones.
 */
export class SharePolicy {
  constructor(
    private readonly db: Db,
    readonly store: ShareStore,
    private readonly users: UserStore,
    private readonly conversations: ConversationStore,
    private readonly artifacts: ArtifactStore,
    private readonly files: FileStore,
    private readonly sources: SourceStore,
  ) {}

  private get sql() {
    return this.db.$client;
  }

  // ---- who ----

  /** The family accounts the share reaches right now: active, not the owner, and chosen (or the whole family). */
  targets(share: ShareRow): string[] {
    if (share.revokedAt !== null) return [];
    // A deactivated owner's shares reach no one (they are inactive, not revoked: reactivating restores them).
    if (!this.users.byId(share.ownerId)?.active) return [];
    const chosen = share.audience === "users" ? new Set(this.store.chosen(share.id)) : undefined;
    return this.users
      .list()
      .filter((u) => u.active && u.id !== share.ownerId && (!chosen || chosen.has(u.id)))
      .map((u) => u.id);
  }

  // ---- what ----

  /**
   * THE projection: what `viewerId` may see through `share` — null when the share is off, or does not reach them.
   * Live: computed now from the conversation (new messages included). Snapshot: the list frozen when it was made.
   */
  project(share: ShareRow, viewerId: string, memo?: Map<string, Projection>): Projection | null {
    if (share.revokedAt !== null) return null;
    if (!this.targets(share).includes(viewerId)) return null;
    let p = memo?.get(share.id);
    if (!p) {
      p = this.contents(share);
      memo?.set(share.id, p);
    }
    return this.restrict(p, this.users.byId(viewerId));
  }

  /**
   * A projection as `viewer` (the account as it is now) may see it (#307 확정 3): a youth account's has no web
   * picture's file. The viewers' projections (`project`) and the owner's own preview both go through it.
   */
  restrict(p: Projection, viewer: { youth?: unknown } | undefined): Projection {
    return viewer?.youth === true ? this.withoutWebImages(p) : p;
  }

  /**
   * A youth viewer's projection (#307 확정 3): the web pictures' files left out — no view, no download, no copy in a
   * fork; their answers show the caption and the source link only (`webImagesWithheld`).
   */
  private withoutWebImages(p: Projection): Projection {
    const web = new Set(
      (
        this.sql
          .prepare("select file_id as id from web_images where file_id in (select value from json_each(?))")
          .all(json(p.files)) as { id: string }[]
      ).map((r) => r.id),
    );
    return {
      ...p,
      shareIds: [...p.shareIds],
      files: new Set([...p.files].filter((id) => !web.has(id))),
      webImagesWithheld: true,
    };
  }

  /** The share's contents, whoever looks (the owner's preview; viewers get it through `project`). */
  contents(share: ShareRow): Projection {
    if (share.mode === "snapshot") return this.fromSnapshot(share, this.store.snapshot(share.id));
    if (share.itemKind === "artifact")
      return this.fromSnapshot(share, this.artifactSnapshot(share.itemId, share.conversationId));
    return this.fromSnapshot(share, this.compute(share.conversationId, { live: true }));
  }

  private fromSnapshot(share: ShareRow, items: SnapshotItem[]): Projection {
    const p = empty(share.conversationId, [share.id]);
    for (const i of items) {
      if (i.itemType === "message") p.messages.add(i.itemId);
      else if (i.itemType === "file") p.files.add(i.itemId);
      else if (i.itemType === "citation") p.citations.add(i.itemId);
      else if (i.itemType === "source") p.sources.add(i.itemId);
      else {
        const set = p.versions.get(i.itemId) ?? new Set<number>();
        set.add(i.revision);
        p.versions.set(i.itemId, set);
      }
    }
    return p;
  }

  /**
   * The list rule (#3): the messages of the history (up to and including the boundary message), and only what those
   * messages brought — the files sent with or made by them, the artifact versions their runs wrote, the citations of
   * their runs and the sources those cite. Material of later messages is left out even if it existed already.
   * A fork's copied versions have no run (#360): each is in when a message of the list names it by number, live and
   * snapshot alike, and out otherwise (#439). Live adds the versions the owner restored, of the artifacts an answer of
   * the list wrote a version of. A fork's copied files may be with a message they did not come with (`ForkService`), so
   * attached is not enough for the ones that could be a held-back document's: those need a file chip of the list, or
   * a listed document version that can be read, to name them.
   */
  compute(
    conversationId: string,
    opts: { live: true } | { live: false; boundarySeq: number },
  ): SnapshotItem[] {
    const msgs = this.sql
      .prepare(
        `select id, revision from messages where conversation_id = ? and active = 1 ${opts.live ? "" : "and seq <= ?"}
         order by seq`,
      )
      .all(...(opts.live ? [conversationId] : [conversationId, opts.boundarySeq])) as {
      id: string;
      revision: number;
    }[];
    const ids = json(msgs.map((m) => m.id));
    const runIds = new Set(
      (
        this.sql
          .prepare(
            `select id from runs where conversation_id = ? and assistant_message_id in (select value from json_each(?))`,
          )
          .all(conversationId, ids) as { id: string }[]
      ).map((r) => r.id),
    );
    // 깊이 조사 cards (#211) in the list: their job's report versions (made under `research:<job>`) go with them, and
    // its steps' citations — as a run's do with its reply.
    for (const j of this.sql
      .prepare(
        `select id from research_jobs where conversation_id = ? and message_id in (select value from json_each(?))`,
      )
      .all(conversationId, ids) as { id: string }[]) {
      runIds.add(`research:${j.id}`);
      runIds.add(`discussion:${j.id}`); // a 토론's record document (#665)
      for (const c of this.sql
        .prepare(`select distinct run_id as r from citations where conversation_id = ? and run_id like ?`)
        .all(conversationId, `research:${j.id}:%`) as { r: string }[])
        runIds.add(c.r);
    }
    const sent = this.sql
      .prepare(
        `select id, sha256, media_type as type from files
           where conversation_id = ? and message_id in (select value from json_each(?))`,
      )
      .all(conversationId, ids) as { id: string; sha256: string; type: string }[];
    // The files a fork copied into this conversation → what was forked (none in any other conversation).
    const copied = new Map(
      (
        this.sql
          .prepare(
            `select i.copy_id as id, k.source_item_kind as kind from forks k join fork_items i on i.fork_id = k.id
               where k.conversation_id = ? and i.item_type = 'file'`,
          )
          .all(conversationId) as { id: string; kind: string }[]
      ).map((f) => [f.id, f.kind]),
    );
    // What the messages' parts name — a fork's copied rows belong to no run of it: citations in the notes (#186 review
    // 3차), artifact versions in the cards, the tables and their charts (#439; a card without a number names none), files
    // in the chips (#360).
    const noted = new Set<string>();
    const chips = new Set<unknown>();
    const shown = new Set<string>();
    const show = (a: unknown, v: unknown) => {
      if (typeof a === "string" && typeof v === "number") shown.add(`${a}:${v}`);
    };
    for (const m of this.sql
      .prepare(`select parts from messages where id in (select value from json_each(?))`)
      .all(ids) as { parts: string }[])
      for (const p of (safeParts(m.parts) ?? []) as (NamingPart | null)[])
        if (p?.type === "citation_note" && Array.isArray(p.citations)) {
          for (const c of p.citations as { citationId?: unknown }[])
            if (typeof c?.citationId === "string") noted.add(c.citationId);
        } else if (p?.type === "file_ref") chips.add(p.fileId);
        else if (p?.type === "artifact_ref") show(p.artifactId, p.version);
        else if (p?.type === "table") {
          show(p.artifactId, p.artifactVersion);
          show(p.chart?.artifactId, p.chart?.version);
        }
    const versions = this.sql
      .prepare(
        `select v.artifact_id as a, v.version as v, v.run_id as r, v.reverted_from as f from artifact_versions v
           join artifacts x on x.id = v.artifact_id where x.conversation_id = ? order by v.artifact_id, v.version`,
      )
      .all(conversationId) as { a: string; v: number; r: string | null; f: number | null }[];
    const wrote = (v: (typeof versions)[number]) => v.r !== null && runIds.has(v.r);
    const written = new Set(versions.filter(wrote).map((v) => v.a));
    // No run and `reverted_from`: restored by the owner. No run and none: a fork's copy (`ArtifactStore.copyInto`).
    const isCopy = (v: (typeof versions)[number]) => v.r === null && v.f === null;
    const named = (v: (typeof versions)[number]) => shown.has(`${v.a}:${v.v}`);
    const kept = versions.filter((v) =>
      isCopy(v) ? named(v) : wrote(v) || (opts.live && v.r === null && written.has(v.a)),
    );
    // Which attached files need a chip or a kept version to name them (#360, the user's decision): the ones a
    // held-back copy names, and a fork's copied files that may be such a document's — all of them when one artifact was
    // forked (it copied that artifact's files only) or when a copied document cannot be read any more (which file it
    // named is not known), else the ones of a document's type (an answer's always has its chip; a video may have none).
    const names = this.documentNames(conversationId);
    const fileOf = (v: VersionKey) => names.get(`${v.a}:${v.v}`);
    const heldBack = new Set(versions.filter((v) => isCopy(v) && !named(v)).map(fileOf));
    const unreadable = versions.some((v) => isCopy(v) && fileOf(v) === null);
    const needsName = (f: (typeof sent)[number]) =>
      heldBack.has(f.id) ||
      (copied.has(f.id) &&
        (copied.get(f.id) === "artifact" || unreadable || !/^(image|audio|video)\//.test(f.type)));
    const brought = sent.filter((f) => chips.has(f.id) || !needsName(f));
    // The files the kept `document` versions name (a restored version's file came with an answer now cut, review
    // #117) — of those versions only, never of every past version.
    const listed = new Set(brought.map((f) => f.id));
    const files = [
      ...brought,
      ...this.filesOf(conversationId, kept.map(fileOf)).filter((f) => !listed.has(f.id)),
    ];
    const cites = this.sql
      .prepare(
        `select c.id, c.source_id as s, c.quote, c.snippet, src.body_hash as h from citations c
           left join sources src on src.id = c.source_id and src.conversation_id = c.conversation_id
           where c.conversation_id = ? and (c.run_id in (select value from json_each(?))
             or c.id in (select value from json_each(?)))`,
      )
      .all(conversationId, json(runIds), json(noted)) as {
      id: string;
      s: string | null;
      quote: string | null;
      snippet: string;
      h: string | null;
    }[];
    const out: SnapshotItem[] = [
      ...msgs.map((m) => ({
        itemType: "message" as const,
        itemId: m.id,
        revision: m.revision,
        digest: null,
      })),
      ...files.map((f) => ({ itemType: "file" as const, itemId: f.id, revision: 0, digest: f.sha256 })),
      ...kept.map((v) => ({
        itemType: "artifact_version" as const,
        itemId: v.a,
        revision: v.v,
        digest: null,
      })),
      ...cites.map((c) => ({
        itemType: "citation" as const,
        itemId: c.id,
        revision: 0,
        digest: sha(c.quote ?? c.snippet),
      })),
    ];
    const seen = new Set<string>();
    for (const c of cites)
      if (c.s && !seen.has(c.s)) {
        seen.add(c.s);
        out.push({ itemType: "source", itemId: c.s, revision: 0, digest: c.h });
      }
    return out;
  }

  /** The frozen list of an artifact snapshot: the versions that exist now. */
  /**
   * An artifact share's list: its versions (all of them now — live computes this each time, a snapshot stores it),
   * and for a `document` artifact exactly the generated files those versions name (in the artifact's conversation),
   * so the document can be downloaded — no other file of the conversation.
   */
  artifactSnapshot(artifactId: string, conversationId: string): SnapshotItem[] {
    const out: SnapshotItem[] = this.artifacts.versionNumbers(artifactId).map((version) => ({
      itemType: "artifact_version" as const,
      itemId: artifactId,
      revision: version,
      digest: null,
    }));
    // Made at every read of a shared artifact: only a document's texts are read, as they name its files.
    const isDocument = this.artifacts.get(artifactId)?.kind === "document";
    const named = isDocument ? this.artifacts.versions(artifactId).map((v) => fileNamed(v.content)) : [];
    for (const f of this.filesOf(conversationId, named))
      out.push({ itemType: "file", itemId: f.id, revision: 0, digest: f.sha256 });
    return out;
  }

  /** The files of the conversation among these ids. */
  private filesOf(conversationId: string, named: readonly (string | null | undefined)[]) {
    const idsNamed = new Set(named.filter((id) => typeof id === "string"));
    if (!idsNamed.size) return [];
    return this.sql
      .prepare(
        "select id, sha256 from files where conversation_id = ? and id in (select value from json_each(?))",
      )
      .all(conversationId, json(idsNamed)) as { id: string; sha256: string }[];
  }

  /**
   * The file each `document` version of the conversation names (`artifact:version` → file id; other kinds are left
   * out), or null: it cannot be read. Judged as `ArtifactStore.version` serves it (`scrubStored`): a value registered
   * since the row was stored counts at once, before the rescrub masks the row.
   */
  private documentNames(conversationId: string): Map<string, string | null> {
    const rows = this.sql
      .prepare(
        `select v.artifact_id as a, v.version as v, v.content as c from artifact_versions v
           join artifacts x on x.id = v.artifact_id where x.conversation_id = ? and x.kind = 'document'`,
      )
      .all(conversationId) as (VersionKey & { c: string })[];
    return new Map(rows.map((r) => [`${r.a}:${r.v}`, fileNamed(scrubStored("document", r.c))]));
  }

  // ---- combined views (each made of `project` results only) ----

  /** What `viewerId` sees of a conversation through its conversation shares, or null (not shared with them). */
  conversationView(conversationId: string, viewerId: string): Projection | null {
    const memo = new Map<string, Projection>();
    return unionOf(
      this.store
        .activeInConversation(conversationId)
        .filter((s) => s.itemKind === "conversation")
        .flatMap((s) => this.project(s, viewerId, memo) ?? []),
    );
  }

  /**
   * The files `viewerId` may open in a conversation: through its conversation shares, and the document files of
   * artifact shares in it.
   */
  fileView(conversationId: string, viewerId: string): Projection | null {
    const memo = new Map<string, Projection>();
    return unionOf(
      this.store.activeInConversation(conversationId).flatMap((s) => this.project(s, viewerId, memo) ?? []),
    );
  }

  /** What `viewerId` sees of an artifact: through shares of its conversation or of the artifact itself. */
  artifactView(artifact: Pick<ArtifactRow, "id" | "conversationId">, viewerId: string): Projection | null {
    const memo = new Map<string, Projection>();
    const p = unionOf(
      this.store
        .activeInConversation(artifact.conversationId)
        .filter((s) => s.itemKind === "conversation" || s.itemId === artifact.id)
        .flatMap((s) => this.project(s, viewerId, memo) ?? []),
    );
    return p && p.versions.get(artifact.id)?.size ? p : null;
  }

  /**
   * The accounts `test` holds for (the resource checks' `sharedWith`): every target of every share on in the
   * conversation whose projection passes. `conversationOnly`: artifact shares do not count (they never open the
   * conversation, its messages, files or runs).
   */
  viewers(conversationId: string, conversationOnly: boolean, test: (p: Projection) => boolean): string[] {
    const out = new Set<string>();
    const memo = new Map<string, Projection>();
    for (const s of this.store.activeInConversation(conversationId)) {
      if (conversationOnly && s.itemKind !== "conversation") continue;
      for (const v of this.targets(s)) {
        if (out.has(v)) continue;
        const p = this.project(s, v, memo);
        if (p && test(p)) out.add(v);
      }
    }
    return [...out];
  }

  // ---- shaping what a viewer is sent ----

  /** A message as a shared viewer gets it (`projectPart`); links to versions outside the projection are cut. */
  message(row: MessageRow, p: Projection): Message {
    const m = this.conversations.read(row);
    // A web picture outside the viewer's files (a youth viewer, #307 확정 3; or not in the snapshot) is withheld.
    const parts = MessagePart.array()
      .parse(m.parts)
      .flatMap((x) => projectPart(x, (id) => !!p.webImagesWithheld || !p.files.has(id)) ?? []);
    return { ...m, parts, replaces: m.replaces && p.messages.has(m.replaces) ? m.replaces : null };
  }

  /** The projection's messages in history order, `before`/`limit` paged like the owner's history. */
  messagePage(p: Projection, opts: { before?: number | undefined; limit: number }) {
    const rows = this.messageRows(p).filter((m) => opts.before === undefined || m.seq < opts.before);
    const items = rows.slice(-opts.limit);
    return { items: items.map((m) => this.message(m, p)), hasMore: rows.length > items.length };
  }

  messageRows(p: Projection): MessageRow[] {
    const rows: MessageRow[] = [];
    for (const id of p.messages) {
      const m = this.conversations.message(p.conversationId, id);
      if (m) rows.push(m);
    }
    return rows.sort((a, b) => a.seq - b.seq);
  }

  file(f: FileRow, p: Projection) {
    const out = toUploadedFile(f);
    return {
      ...out,
      uploadId: null,
      messageId: out.messageId && p.messages.has(out.messageId) ? out.messageId : null,
    };
  }

  /** An artifact as a viewer gets it: its newest *visible* version stands for "latest". */
  artifact(a: ArtifactRow, p: Projection): (Artifact & { versions: number[] }) | null {
    const vs = [...(p.versions.get(a.id) ?? [])].sort((x, y) => x - y);
    const last = vs.at(-1);
    if (last === undefined) return null;
    const v = this.artifacts.version(a.id, last);
    return {
      ...toArtifact(a),
      messageId: a.messageId && p.messages.has(a.messageId) ? a.messageId : null,
      title: v?.title ?? a.title,
      language: v?.language ?? null,
      latestVersion: last,
      versions: vs,
    };
  }

  /**
   * Everything a share shows, as one bundle: the shared view's API answer and the one input for anything that
   * copies a shared item out (fork #52, conversation export, references #26) — none of those may read the stores.
   */
  bundle(share: ShareRow, p: Projection): SharedBundle {
    if (share.itemKind === "artifact") {
      const a = this.artifacts.get(share.itemId);
      const view = a && this.artifact(a, p);
      // A document artifact's own file (its versions name it), nothing else of the conversation.
      const docs = this.files
        .list(p.conversationId)
        .filter((f) => p.files.has(f.id))
        .map((f) => this.file(f, p));
      return { conversation: null, messages: [], files: docs, artifacts: view ? [view] : [], sources: [] };
    }
    const c = this.conversations.get(p.conversationId);
    return {
      conversation: c ? { id: c.id, title: scrubKnown(c.title) } : null,
      messages: this.messageRows(p).map((m) => this.message(m, p)),
      files: this.files
        .list(p.conversationId)
        .filter((f) => p.files.has(f.id))
        .map((f) => this.file(f, p)),
      artifacts: this.artifacts.list(p.conversationId).flatMap((a) => this.artifact(a, p) ?? []),
      // Only the visible rows are read (#234: a page may have many stored versions).
      sources: this.sources.listByIds(p.conversationId, p.sources).map(toSource),
    };
  }

  /**
   * What a fork (#52) copies: the bundle, and for its artifacts the content of exactly the visible versions, and the
   * rows of exactly the projection's files (for their bytes). Nothing the bundle does not name.
   */
  forkSource(share: ShareRow, p: Projection): ForkSource {
    const bundle = this.bundle(share, p);
    const versions = new Map<string, ArtifactVersionRow[]>();
    for (const a of bundle.artifacts)
      versions.set(
        a.id,
        a.versions.flatMap((n) => this.artifacts.version(a.id, n) ?? []),
      );
    const named = new Set(bundle.files.map((f) => f.id));
    const files = this.files.list(p.conversationId).filter((f) => named.has(f.id) && p.files.has(f.id));
    return { bundle, versions, files, citations: p.citations };
  }

  /** Who shared what, when (FR-14.6), for the person it is shared with (`viewerId`: their first look, if any). */
  incoming(share: ShareRow, viewerId?: string): IncomingShare {
    const owner = this.users.byId(share.ownerId);
    const artifact = share.itemKind === "artifact" ? this.artifacts.get(share.itemId) : undefined;
    const title =
      share.itemKind === "conversation"
        ? (this.conversations.get(share.itemId)?.title ?? "")
        : ((artifact && this.artifact(artifact, this.contents(share))?.title) ?? "");
    return {
      id: share.id,
      itemKind: share.itemKind,
      itemId: share.itemId,
      mode: share.mode,
      title: scrubKnown(title),
      ownerName: scrubKnown(owner?.name ?? ""),
      createdAt: share.createdAt,
      viewedAt: viewerId ? this.store.viewedAt(share.id, viewerId) : null,
    };
  }

  /** Search over what is shared with `viewerId` (FR-2.1 for the "가족 공유" list): titles and projected text only. */
  search(viewerId: string, q: string | undefined): ShareRow[] {
    const all = this.store.activeReaching(viewerId).filter((s) => this.project(s, viewerId) !== null);
    if (!q) return all;
    const needle = q.toLowerCase();
    return all.filter((s) => {
      const p = this.project(s, viewerId)!;
      if (this.incoming(s).title.toLowerCase().includes(needle)) return true;
      return this.messageRows(p).some((m) => m.searchText.toLowerCase().includes(needle));
    });
  }
}

/** One share's contents as served (`GET /api/shares/:id/view` without the caller's own parts). */
export type SharedBundle = Omit<SharedView, "share" | "viewer" | "own">;
export type ForkSource = {
  bundle: SharedBundle;
  /** The citation rows the viewer may see (#186: the ones a copied note names are copied). */
  citations: ReadonlySet<string>;
  /** Artifact id → its visible versions (scrubbed rows), oldest first. */
  versions: Map<string, ArtifactVersionRow[]>;
  files: FileRow[];
};

declare module "fastify" {
  interface FastifyInstance {
    sharing: SharePolicy | undefined;
  }
}

/**
 * For a resource route: the caller's projection when they are a shared viewer (not the owner) — undefined for the
 * owner, null when the share went in the meantime (answer 403). `artifact`: the artifact the route serves.
 */
export function viewOf(
  app: FastifyInstance,
  req: FastifyRequest,
  scope:
    | { conversationId: string }
    | { artifact: Pick<ArtifactRow, "id" | "conversationId"> }
    /** One file of the conversation: conversation shares and artifact shares' document files. */
    | { fileIn: string },
): Projection | null | undefined {
  const user = req.ctx.user;
  if (!user || req.resource?.ownerId === user.id) return undefined;
  if (!app.sharing) return null;
  if ("fileIn" in scope) return app.sharing.fileView(scope.fileIn, user.id);
  return "artifact" in scope
    ? app.sharing.artifactView(scope.artifact, user.id)
    : app.sharing.conversationView(scope.conversationId, user.id);
}

/** `sharedWith` for a loader: the accounts whose projection passes `test` (none when sharing is not set up). */
export function sharedWith(
  app: FastifyInstance,
  conversationId: string,
  test: (p: Projection) => boolean = () => true,
  conversationOnly = true,
): string[] {
  return app.sharing ? app.sharing.viewers(conversationId, conversationOnly, test) : [];
}

/** One artifact version: the artifact's id and the version's number. */
type VersionKey = { a: string; v: number };

/** The fields of a stored part that name a citation row, a file or an artifact version. */
type NamingPart = {
  type?: unknown;
  citations?: unknown;
  fileId?: unknown;
  artifactId?: unknown;
  version?: unknown;
  artifactVersion?: unknown;
  chart?: { artifactId?: unknown; version?: unknown } | null;
};

/** The file id a `document` version's content names, as it is read — null: it cannot be read. */
function fileNamed(content: string): string | null {
  try {
    const id = (JSON.parse(content) as { fileId?: unknown } | null)?.fileId;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

/** A stored `parts` column, parsed (null when it is not JSON). */
function safeParts(raw: string): unknown[] | null {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
