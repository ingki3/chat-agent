import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";
import {
  VIDEO_ENDED,
  VideoJobActionRequest,
  VideoJobApproveRequest,
  VideoJobLengthRequest,
} from "@agentlee/shared";
import { deny, passwordChangePending } from "../auth/plugin.js";
import { can } from "../authz/policy.js";
import { watchAccess } from "../authz/resources.js";
import type { ConversationStore } from "../conversations/store.js";
import { openSse } from "../sse.js";
import { VideoError, type VideoJobs } from "./video-jobs.js";

const KIND = "video-job";
type IdParams = { id: string };

/**
 * The video cards (#238 stage 3, review item 6). A job belongs to its conversation's owner, who alone reads it, follows
 * it, changes its length (#772) and approves or dismisses it (resource kind "video-job" — no shared viewer: the card
 * names the cost and the prompt). An open stream closes when access ends (a session ended, the account deactivated).
 */
export function registerVideoRoutes(
  app: FastifyInstance,
  jobs: VideoJobs,
  conversations: Pick<ConversationStore, "get">,
  opts: { heartbeatMs?: number } = {},
): void {
  app.resources.register(KIND, (id) => {
    const r = jobs.get(id);
    const c = r && conversations.get(r.conversationId);
    return r && c ? { kind: KIND, id: r.id, ownerId: c.ownerId, scope: c.id } : undefined;
  });
  const read = { config: { resource: { kind: KIND, action: "read" as const } } };
  const write = { config: { resource: { kind: KIND, action: "write" as const } } };
  const gone = (reply: FastifyReply) =>
    reply.code(403).header("Cache-Control", "no-store").send({ error: "forbidden" });
  /** A refusal, whatever it says, only for a caller still allowed to see the card now (`allowed`). */
  const refused = (reply: FastifyReply, e: unknown, allowed?: () => boolean) => {
    if (e instanceof VideoError && allowed && !allowed()) return gone(reply);
    if (e instanceof VideoError)
      return reply
        .code(e.status)
        .header("Cache-Control", "no-store")
        .send({ error: e.code, ...(e.job ? { job: jobs.view(e.job) } : {}) });
    throw e;
  };
  /** The request's session, account and resource check, again (asked inside the approval's reserving step). */
  const stillAllowed = (req: FastifyRequest) => () => {
    const token = req.ctx.sessionToken;
    const u = token ? app.users?.sessionUser(token) : undefined;
    if (!u || u.id !== req.ctx.user?.id || !u.active || passwordChangePending(req, u)) return false;
    const ref = app.resources.load(KIND, (req.params as IdParams).id);
    return !!ref && can(u, "write", ref);
  };
  const parse = <T>(schema: z.ZodType<T>, req: FastifyRequest, reply: FastifyReply): T | undefined => {
    const r = schema.safeParse(req.body ?? {});
    if (r.success) return r.data;
    void deny(reply, 400, "invalid_request");
    return undefined;
  };

  app.get<{ Params: IdParams }>("/api/video-jobs/:id", read, async (req, reply) =>
    reply.header("Cache-Control", "no-store").send(jobs.view(jobs.get(req.params.id)!)),
  );

  /** Live progress: the job after every change, until it has ended. 15 s keep-alive comments. */
  app.get<{ Params: IdParams }>("/api/video-jobs/:id/events", read, async (req, reply) => {
    const stream = openSse(reply, opts.heartbeatMs === undefined ? {} : { heartbeatMs: opts.heartbeatMs });
    const stopWatching = watchAccess(app, req, () => stream.close());
    stream.onClose(stopWatching);
    if (stream.closed) return;
    // An event that cannot be built or sent closes the stream (review r6): the card then reads the job itself (it polls,
    // or opens a new stream) — never an open stream left behind the job.
    const push = () => {
      try {
        const row = jobs.get(req.params.id);
        if (!row) return stream.close();
        stream.send("job", jobs.view(row));
        if (VIDEO_ENDED.has(row.status)) stream.close();
      } catch {
        stream.close();
      }
    };
    const off = jobs.subscribe(req.params.id, push);
    stream.onClose(off);
    stream.onClose(jobs.addStream(() => stream.close()));
    push();
  });

  app.post<{ Params: IdParams }>("/api/video-jobs/:id/approve", write, async (req, reply) => {
    const b = parse(VideoJobApproveRequest, req, reply);
    if (!b) return reply;
    const allowed = stillAllowed(req);
    try {
      const row = await jobs.approve(req.params.id, req.ctx.user!.id, b, allowed);
      // Review r2: the provider's answer took a while — the card goes back only to a caller still allowed to see it
      // (the job itself goes on either way).
      if (!allowed()) return gone(reply);
      if (!row) return reply.code(404).header("Cache-Control", "no-store").send({ error: "not_found" });
      return reply.header("Cache-Control", "no-store").send(jobs.view(row));
    } catch (e) {
      return refused(reply, e, allowed);
    }
  });

  app.post<{ Params: IdParams }>("/api/video-jobs/:id/length", write, async (req, reply) => {
    const b = parse(VideoJobLengthRequest, req, reply);
    if (!b) return reply;
    try {
      return reply
        .header("Cache-Control", "no-store")
        .send(jobs.view(jobs.setLength(req.params.id, req.ctx.user!.id, b.version, b.durationSec)));
    } catch (e) {
      return refused(reply, e);
    }
  });

  app.post<{ Params: IdParams }>("/api/video-jobs/:id/dismiss", write, async (req, reply) => {
    const b = parse(VideoJobActionRequest, req, reply);
    if (!b) return reply;
    try {
      return reply
        .header("Cache-Control", "no-store")
        .send(jobs.view(jobs.dismiss(req.params.id, req.ctx.user!.id, b.version)));
    } catch (e) {
      return refused(reply, e);
    }
  });
}
