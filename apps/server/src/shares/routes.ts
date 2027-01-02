import type { FastifyInstance, FastifyReply } from "fastify";
import {
  CreateArtifactShareRequest,
  CreateConversationShareRequest,
  IncomingSharesQuery,
  SharedByMeQuery,
  ShareSubscriptionRequest,
  UpdateShareRequest,
  type ForkResponse,
  type IncomingSharesResponse,
  type Share,
  type ShareAudience,
  type SharedByMeResponse,
  type SharedView,
  type SharesResponse,
  type ShareTargetsResponse,
  RESEARCH_ENDED,
  type MessagePart,
} from "@agentlee/shared";
import type { z } from "zod";
import { watchAccess } from "../authz/resources.js";
import { deny } from "../auth/plugin.js";
import type { UserStore } from "../auth/users.js";
import { openSse } from "../sse.js";
import { scrubKnown } from "../secrets/known.js";
import { toConversation } from "../conversations/store.js";
import { ForkRefused, type ForkService, type ForkStart } from "./fork.js";
import type { Projection, SharePolicy } from "./projection.js";
import { ShareError, type ShareRow } from "./store.js";
import { meetingPrivate } from "../meetings/private.js";

/** Resource kind of one share: its owner manages it (`share`), the accounts it reaches read it (`read`). */
export const SHARE_KIND = "share";
/** How many of my shares one answer of `GET /api/shared-by-me` holds. */
const MINE_PAGE = 50;

const STATUS: Record<ShareError["code"], number> = {
  invalid_share_target: 400,
  share_boundary_not_found: 400,
  share_run_in_progress: 409,
  share_revoked: 409,
};

function parse<T extends z.ZodType>(schema: T, value: unknown, reply: FastifyReply): z.infer<T> | undefined {
  const r = schema.safeParse(value);
  if (!r.success) {
    void deny(reply, 400, "invalid_request");
    return undefined;
  }
  return r.data;
}

/** A refusal with this API's own code (not an auth error). */
const fail = (reply: FastifyReply, status: number, error: string) =>
  reply.code(status).header("Cache-Control", "no-store").send({ error });

/**
 * Family sharing API (#29, #52):
 * - `POST /api/conversations/:id/shares` · `POST /api/artifacts/:id/shares` — share (owner only, `share` action)
 * - `GET  /api/conversations/:id/shares` · `GET /api/artifacts/:id/shares` — the item's shares (owner only)
 * - `GET /api/shares/:id` (owner) · `PATCH` (change who, owner) · `DELETE` (revoke, owner)
 * - `GET /api/shares/:id/view` — the shared item through the projection (owner: the preview; viewer: read-only)
 * - `GET /api/shares/:id/events` — SSE kept open while the share reaches the caller; closed the moment it stops
 * - `GET /api/shared-with-me?q=` — what is shared with the caller (search: titles and projected text only)
 * - `GET /api/shared-by-me?cursor=` — the shares the caller made, newest first, 50 at a time (#738)
 * - `GET /api/share-targets` — family accounts to share with (ids and names: there is no email anywhere here)
 * - `POST /api/shares/:id/fork` — "이어서 대화하기" (#52): the caller's projection copied into a conversation of theirs
 * - `PUT /api/shares/:id/subscription` — a viewer's "새 결과 알림 받기" for a shared schedule-result conversation (#52)
 *
 * A viewer opening the view is recorded (`share_views`, #52): the owner's `Share.views` says who opened it and when.
 */
export function registerShareRoutes(
  app: FastifyInstance,
  sharing: SharePolicy,
  users: UserStore,
  opts: {
    heartbeatMs?: number;
    /** Forks (#52); without it the fork route answers 503. */
    fork?: ForkService;
    /** The forker's start settings (their own defaults, FR-12.6 fallback). */
    start?: (userId: string) => ForkStart | null;
  } = {},
): void {
  const store = sharing.store;
  app.resources.register(SHARE_KIND, (id) => {
    const s = store.get(id);
    return s
      ? {
          kind: SHARE_KIND,
          id: s.id,
          ownerId: s.ownerId,
          sharedWith: sharing.targets(s),
          scope: s.conversationId,
        }
      : undefined;
  });

  /** Every stream on this conversation re-checks its access now (watchAccess), so a revoke closes them. */
  const changed = (s: ShareRow) =>
    app.appEvents.emit("resource-access-changed", { kind: SHARE_KIND, id: s.id, scope: s.conversationId });

  /** "가족이 공유했어요" (FR-14.5, #34) to the accounts newly reached — who and what only, never content. */
  const notify = (s: ShareRow, before: readonly string[] = []) => {
    const from = users.byId(s.ownerId)?.name ?? "";
    const itemTitle = sharing.incoming(s).title;
    for (const id of sharing.targets(s))
      if (!before.includes(id))
        app.notifications?.publish(id, {
          kind: "share_received",
          fromName: from,
          itemTitle,
          url: `/shared/${s.id}`,
          ref: { kind: SHARE_KIND, id: s.id },
        });
  };

  const toShare = (s: ShareRow): Share => ({
    id: s.id,
    itemKind: s.itemKind,
    itemId: s.itemId,
    mode: s.mode,
    audience: s.audience,
    targets: (s.revokedAt !== null && s.audience === "users"
      ? store.chosen(s.id)
      : sharing.targets(s)
    ).flatMap((id) => {
      const u = users.byId(id);
      return u ? [{ id: u.id, name: scrubKnown(u.name) }] : [];
    }),
    boundaryMessageId: s.boundaryMessageId,
    views: store.views(s.id).flatMap((v) => {
      const u = users.byId(v.userId);
      return u
        ? [
            {
              id: u.id,
              name: scrubKnown(u.name),
              firstViewedAt: v.firstViewedAt,
              lastViewedAt: v.lastViewedAt,
            },
          ]
        : [];
    }),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    revokedAt: s.revokedAt,
  });

  /** Family accounts only (FR-14.7): active accounts of this server, never the owner. */
  const checkTarget = (ownerId: string, t: ShareAudience) => {
    if (t.audience === "family") return;
    for (const id of t.userIds) {
      const u = users.byId(id);
      if (!u || !u.active || u.id === ownerId) throw new ShareError("invalid_share_target");
    }
  };
  const refused = (reply: FastifyReply, e: unknown) => {
    if (!(e instanceof ShareError)) throw e;
    return reply.code(STATUS[e.code]).header("Cache-Control", "no-store").send({ error: e.code });
  };

  app.post<{ Params: { id: string } }>(
    "/api/conversations/:id/shares",
    { config: { resource: { kind: "conversation", action: "share" } } },
    async (req, reply) => {
      const body = parse(CreateConversationShareRequest, req.body, reply);
      if (!body) return reply;
      if (meetingPrivate(app, req.params.id)) return fail(reply, 409, "meeting_private");
      const owner = req.ctx.user!.id;
      try {
        checkTarget(owner, body.target);
        let snapshot: ReturnType<SharePolicy["compute"]> = [];
        // Computed and stored in one immediate transaction: nothing can be added between the list and its rows.
        const row = store.atomically(() => {
          if (body.mode === "snapshot") {
            const b = app.conversations!.message(req.params.id, body.boundaryMessageId!);
            if (!b || !b.active) throw new ShareError("share_boundary_not_found");
            snapshot = sharing.compute(req.params.id, { live: false, boundarySeq: b.seq });
            // A reply still being written would change after the list is frozen: share once it is done.
            const busy = snapshot.some((i) => {
              if (i.itemType !== "message") return false;
              const m = app.conversations!.message(req.params.id, i.itemId);
              if (m?.status === "pending" || m?.status === "streaming") return true;
              // A 깊이 조사 card (#211) that has not ended yet changes too (its plan, progress, report): the same.
              return (m?.parts as MessagePart[] | undefined)?.some(
                (p) =>
                  p.type === "research" && !RESEARCH_ENDED.has(app.research?.get(p.jobId)?.status ?? "done"),
              );
            });
            if (busy) throw new ShareError("share_run_in_progress");
          }
          return store.create({
            ownerId: owner,
            itemKind: "conversation",
            itemId: req.params.id,
            conversationId: req.params.id,
            target: body.target,
            mode: body.mode,
            boundaryMessageId: body.boundaryMessageId ?? null,
            snapshot,
          });
        });
        changed(row);
        notify(row);
        return reply.code(201).header("Cache-Control", "no-store").send(toShare(row));
      } catch (e) {
        return refused(reply, e);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/artifacts/:id/shares",
    { config: { resource: { kind: "artifact", action: "share" } } },
    async (req, reply) => {
      const body = parse(CreateArtifactShareRequest, req.body, reply);
      if (!body) return reply;
      const owner = req.ctx.user!.id;
      const a = app.artifacts!.get(req.params.id)!;
      if (meetingPrivate(app, a.conversationId, a.id)) return fail(reply, 409, "meeting_private");
      try {
        checkTarget(owner, body.target);
        const row = store.atomically(() =>
          store.create({
            ownerId: owner,
            itemKind: "artifact",
            itemId: a.id,
            conversationId: a.conversationId,
            target: body.target,
            mode: body.mode,
            boundaryMessageId: null,
            snapshot: body.mode === "snapshot" ? sharing.artifactSnapshot(a.id, a.conversationId) : [],
          }),
        );
        changed(row);
        notify(row);
        return reply.code(201).header("Cache-Control", "no-store").send(toShare(row));
      } catch (e) {
        return refused(reply, e);
      }
    },
  );

  for (const kind of ["conversation", "artifact"] as const)
    app.get<{ Params: { id: string } }>(
      `/api/${kind}s/:id/shares`,
      { config: { resource: { kind, action: "share" } } },
      async (req, reply) =>
        reply
          .header("Cache-Control", "no-store")
          .send({ items: store.ofItem(kind, req.params.id).map(toShare) } satisfies SharesResponse),
    );

  const own = { resource: { kind: SHARE_KIND, action: "share" as const } };
  app.get<{ Params: { id: string } }>("/api/shares/:id", { config: own }, async (req, reply) =>
    reply.header("Cache-Control", "no-store").send(toShare(store.get(req.params.id)!)),
  );

  app.patch<{ Params: { id: string } }>("/api/shares/:id", { config: own }, async (req, reply) => {
    const body = parse(UpdateShareRequest, req.body, reply);
    if (!body) return reply;
    try {
      checkTarget(req.ctx.user!.id, body.target);
      const before = sharing.targets(store.get(req.params.id)!);
      const row = store.setTarget(req.params.id, body.target);
      changed(row);
      notify(row, before);
      return reply.header("Cache-Control", "no-store").send(toShare(row));
    } catch (e) {
      return refused(reply, e);
    }
  });

  app.delete<{ Params: { id: string } }>("/api/shares/:id", { config: own }, async (req, reply) => {
    const row = store.revoke(req.params.id);
    changed(row);
    return reply.header("Cache-Control", "no-store").send(toShare(row));
  });

  const read = { resource: { kind: SHARE_KIND, action: "read" as const } };
  app.get<{ Params: { id: string } }>("/api/shares/:id/view", { config: { ...read } }, async (req, reply) => {
    const s = store.get(req.params.id)!;
    const user = req.ctx.user!;
    // The owner previews what the share shows; anyone else gets exactly their projection.
    const p =
      s.ownerId === user.id
        ? s.revokedAt === null
          ? // The owner's own preview, as the owner may see it now (#307: a youth account's has no web picture).
            sharing.restrict(sharing.contents(s), user)
          : null
        : sharing.project(s, user.id);
    if (!p) return deny(reply, 403, "forbidden");
    const viewer = s.ownerId !== user.id;
    // A viewer's look is a read receipt (FR-14.6) — the owner's own preview is not.
    if (viewer) store.markViewed(s.id, user.id);
    return reply.header("Cache-Control", "no-store").send({
      share: sharing.incoming(s, user.id),
      ...sharing.bundle(s, p),
      viewer: viewer && scheduleResult(s) ? { notifyResults: store.notifyResults(s.id, user.id) } : null,
      own: !viewer,
    } satisfies SharedView);
  });

  /** A share of a schedule's result conversation (FR-8.8): its viewers may choose to be told of new results. */
  const scheduleResult = (s: ShareRow) =>
    s.itemKind === "conversation" && app.conversations?.get(s.conversationId)?.kind === "schedule";

  app.put<{ Params: { id: string } }>(
    "/api/shares/:id/subscription",
    // The viewer's own choice about their notifications — nothing of the shared item changes (read access suffices).
    { config: read },
    async (req, reply) => {
      const body = parse(ShareSubscriptionRequest, req.body, reply);
      if (!body) return reply;
      const s = store.get(req.params.id)!;
      const user = req.ctx.user!;
      // The owner is notified of their own schedule by the schedule itself.
      if (s.ownerId === user.id) return fail(reply, 400, "share_own_item");
      if (!sharing.project(s, user.id)) return deny(reply, 403, "forbidden");
      if (!scheduleResult(s)) return fail(reply, 400, "share_not_schedule_result");
      store.setNotifyResults(s.id, user.id, body.notifyResults);
      return reply.header("Cache-Control", "no-store").send({ notifyResults: body.notifyResults });
    },
  );

  // "이어서 대화하기" (#52): the caller's projection — nothing else — copied into a new conversation of theirs.
  app.post<{ Params: { id: string } }>("/api/shares/:id/fork", { config: read }, async (req, reply) => {
    const user = req.ctx.user!;
    const first = store.get(req.params.id)!;
    if (first.ownerId === user.id) return fail(reply, 400, "share_own_item");
    if (!opts.fork) return fail(reply, 503, "fork_unavailable");
    // A meeting's conversation is never copied (확정 사항 7) — nor its recording, its session or its live transcript.
    if (meetingPrivate(app, first.conversationId, first.itemKind === "artifact" ? first.itemId : undefined))
      return fail(reply, 409, "meeting_private");
    const start = opts.start?.(user.id) ?? null;
    try {
      const c = await opts.fork.fork({
        forkerId: user.id,
        start,
        // Read again inside the lock and the transaction: a revoke while waiting is seen.
        read: () => {
          const s = store.get(req.params.id);
          // …and whether it is a meeting's, asked again as it is stored (#724).
          const own =
            !s || meetingPrivate(app, s.conversationId, s.itemKind === "artifact" ? s.itemId : undefined);
          const p: Projection | null = own ? null : sharing.project(s, user.id);
          return s && p ? { share: s, source: sharing.forkSource(s, p) } : null;
        },
      });
      return reply
        .code(201)
        .header("Cache-Control", "no-store")
        .send({ conversation: toConversation(c) } satisfies ForkResponse);
    } catch (e) {
      if (e instanceof ForkRefused) return deny(reply, 403, "forbidden");
      throw e;
    }
  });

  // Open while the share reaches the caller; closed (after a `revoked` event) the moment it no longer does —
  // revoke, a change of who it is for, the item deleted, the account deactivated or logged out.
  app.get<{ Params: { id: string } }>("/api/shares/:id/events", { config: read }, async (req, reply) => {
    const stream = openSse(reply, opts.heartbeatMs === undefined ? {} : { heartbeatMs: opts.heartbeatMs });
    const end = () => {
      if (stream.closed) return;
      stream.send("revoked", {});
      stream.close();
    };
    // Viewers: closed when access goes (watchAccess). Everyone, the owner too: closed when the share is off.
    const stop = watchAccess(app, req, end);
    // The share off? Read for this stream only: once it is closed nothing is read, and a read that fails closes this
    // stream (fails closed) without throwing into the other listeners of the same change (#273 review r2).
    const shareOff = () => {
      if (stream.closed) return;
      try {
        if (store.get(req.params.id)?.revokedAt !== null) end();
      } catch {
        end();
      }
    };
    const off = (e: { kind: string; id: string }) => {
      if (e.kind === SHARE_KIND && e.id === req.params.id) shareOff();
    };
    app.appEvents.on("resource-access-changed", off);
    stream.onClose(() => {
      stop();
      app.appEvents.off("resource-access-changed", off);
    });
    shareOff();
    if (!stream.closed) stream.send("ready", {});
  });

  // Any screen showing an artifact (the `/a/:id` page, the panel) follows this: for the owner it ends at once (`owner`
  // — nothing to lose); for a shared viewer it stays open and sends `revoked` the moment the projection no longer
  // holds the artifact (revoke, change of who, owner deactivated, item gone), so the open screen closes (#29).
  //
  // `?version=n`: the version on screen. It is re-checked on every access change in the conversation: when the
  // projection still shows the artifact but no longer that version (one of several shares went, review #117), the
  // stream sends `scope` with the versions still allowed and ends — the screen drops that version and reloads.
  app.get<{ Params: { id: string }; Querystring: { version?: string } }>(
    "/api/artifacts/:id/access",
    { config: { resource: { kind: "artifact", action: "read" } } },
    async (req, reply) => {
      const stream = openSse(reply, opts.heartbeatMs === undefined ? {} : { heartbeatMs: opts.heartbeatMs });
      const user = req.ctx.user!;
      if (req.resource?.ownerId === user.id) {
        stream.send("owner", {});
        stream.close();
        return;
      }
      const end = (event: string, data: unknown) => {
        if (stream.closed) return;
        stream.send(event, data);
        stream.close();
      };
      // The whole artifact: closed by the common check (watchAccess) when the projection no longer holds it.
      const stop = watchAccess(app, req, () => end("revoked", {}));
      const shown = /^[1-9][0-9]{0,5}$/.test(req.query.version ?? "") ? Number(req.query.version) : undefined;
      const scope = req.resource?.scope;
      const checkVersion = () => {
        if (shown === undefined || stream.closed) return;
        // A read that fails closes this stream only (fails closed, never thrown into other listeners — #273 r2).
        let allowed: number[];
        try {
          const a = app.artifacts?.get(req.params.id);
          const p = a && sharing.artifactView(a, user.id);
          if (!p) return end("revoked", {});
          allowed = [...(p.versions.get(req.params.id) ?? [])].sort((x, y) => x - y);
        } catch {
          return end("revoked", {});
        }
        if (!allowed.includes(shown)) end("scope", { versions: allowed });
      };
      const onChange = (e: { scope?: string }) => {
        if (scope && e.scope === scope) checkVersion();
      };
      app.appEvents.on("resource-access-changed", onChange);
      stream.onClose(() => {
        stop();
        app.appEvents.off("resource-access-changed", onChange);
      });
      // A version that went between the request and now.
      checkVersion();
      if (!stream.closed) stream.send("ready", {});
    },
  );

  app.get(
    "/api/shared-with-me",
    { config: { noResource: "lists the shares that reach the caller (through the projection)" } },
    async (req, reply) => {
      const q = parse(IncomingSharesQuery, req.query, reply);
      if (!q) return reply;
      const items = sharing
        .search(req.ctx.user!.id, q.q || undefined)
        .map((s) => sharing.incoming(s, req.ctx.user!.id));
      return reply.header("Cache-Control", "no-store").send({ items } satisfies IncomingSharesResponse);
    },
  );

  app.get(
    "/api/shared-by-me",
    { config: { noResource: "lists only the shares the caller made (no id: only the session's user)" } },
    async (req, reply) => {
      const q = parse(SharedByMeQuery, req.query, reply);
      if (!q) return reply;
      const [at, id] = q.cursor ? (q.cursor.split(":") as [string, string]) : [];
      const after = at !== undefined && id !== undefined ? { createdAt: Number(at), id } : undefined;
      const rows = store.madeBy(req.ctx.user!.id, MINE_PAGE + 1, after);
      const items = rows.slice(0, MINE_PAGE);
      const last = rows.length > MINE_PAGE ? items.at(-1) : undefined;
      return reply.header("Cache-Control", "no-store").send({
        items: items.map((s) => ({ ...toShare(s), title: sharing.incoming(s).title })),
        nextCursor: last ? `${last.createdAt}:${last.id}` : null,
      } satisfies SharedByMeResponse);
    },
  );

  app.get(
    "/api/share-targets",
    { config: { noResource: "the family accounts (ids and names only) the caller can share with" } },
    async (req, reply) =>
      reply.header("Cache-Control", "no-store").send({
        items: users
          .list()
          .filter((u) => u.active && u.id !== req.ctx.user!.id)
          .map((u) => ({ id: u.id, name: scrubKnown(u.name) })),
      } satisfies ShareTargetsResponse),
  );
}
