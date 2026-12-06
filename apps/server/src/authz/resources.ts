import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { deny, passwordChangePending } from "../auth/plugin.js";
import type { UserStore } from "../auth/users.js";
import { isApiPath } from "../paths.js";
import { can, type Action, type ResourceRef } from "./policy.js";

export type ResourceLoader = (id: string) => ResourceRef | undefined;

/**
 * Route declaration: which resource the request names and what the route does with it.
 * The id is read from `from` (default the path params) under `param` (default "id"; "*" for a wildcard).
 */
export type ResourceRule = {
  kind: string;
  action: Action;
  param?: string;
  from?: "params" | "query" | "body";
};

declare module "fastify" {
  interface FastifyContextConfig {
    /**
     * Every API route, and every route with a path parameter or wildcard, must declare either `resource` or
     * `noResource` (the reason it does not touch a user-owned resource). Checked at registration.
     */
    resource?: ResourceRule;
    noResource?: string;
    /**
     * App pages that address a resource (`/a/:id`): a refusal of the resource check (401 / 403 / 404) keeps its
     * status but answers with this page (the SPA shell, which shows the login screen or the error) instead of JSON.
     */
    deniedPage?: (reply: FastifyReply, status: 401 | 403 | 404) => unknown;
  }
  interface FastifyRequest {
    /** The resource loaded and checked for this request (routes with `config.resource`). */
    resource?: ResourceRef;
  }
  interface FastifyInstance {
    resources: ResourceRegistry;
  }
}

export type RouteEntry = { method: string; url: string; mirror: boolean };

export class ResourceRegistry {
  private readonly loaders = new Map<string, ResourceLoader>();
  /** Every route declared with `config.resource` — the permission matrix test needs a row for each. */
  readonly routes: { method: string; url: string; rule: ResourceRule }[] = [];
  /**
   * Every admin-only route (`config.auth: "admin"`), Fastify's automatic HEAD mirrors included (`mirror: true`) —
   * the permission matrix test refuses each to non-admins.
   */
  readonly adminRoutes: RouteEntry[] = [];
  /**
   * Every route registered, whatever its config — explicit HEAD routes and Fastify's automatic HEAD mirrors of GET
   * (`mirror: true`) included — so the permission test can find an `/api/admin/…` route that forgot `auth: "admin"`.
   */
  readonly allRoutes: RouteEntry[] = [];

  register(kind: string, loader: ResourceLoader): void {
    if (this.loaders.has(kind)) throw new Error(`resource kind "${kind}" registered twice`);
    this.loaders.set(kind, loader);
  }

  load(kind: string, id: string): ResourceRef | undefined {
    const loader = this.loaders.get(kind);
    if (!loader) throw new Error(`no loader for resource kind "${kind}"`);
    return loader(id);
  }
}

/** Routes that must carry a permission declaration: all of /api, and anything taking an id from the path. */
export const needsDeclaration = (url: string) => isApiPath(url) || url.includes(":") || url.includes("*");

/**
 * Registration rule. Installed first in buildApp, before any route exists: registering a route without a
 * declaration throws, so the server refuses to start.
 */
export function installRouteRules(app: FastifyInstance): ResourceRegistry {
  const registry = new ResourceRegistry();
  app.decorate("resources", registry);
  app.decorateRequest("resource", undefined);

  /**
   * Fastify's automatic HEAD route for a GET is registered right after it with the GET's own handler and config
   * objects. A HEAD with its own handler or config is a route of its own and is checked like any other.
   */
  const gets = new Map<string, { handler: unknown; config: unknown }>();
  app.addHook("onRoute", (route) => {
    const cfg = route.config ?? {};
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    const get = gets.get(route.url);
    const mirror =
      route.method === "HEAD" && !!get && get.handler === route.handler && get.config === route.config;
    if (methods.includes("GET")) gets.set(route.url, { handler: route.handler, config: route.config });
    for (const method of methods) {
      const entry = { method, url: route.url, mirror: method === "HEAD" && mirror };
      registry.allRoutes.push(entry);
      if (cfg.auth === "admin") registry.adminRoutes.push(entry);
    }
    // A declared resource is validated and listed wherever it appears, even on a route that needs no declaration.
    if (!cfg.resource && !needsDeclaration(route.url)) return;
    if (cfg.resource && cfg.noResource)
      throw new Error(`${route.url}: declare resource or noResource, not both`);
    if (!cfg.resource && !cfg.noResource?.trim())
      throw new Error(`${route.url}: route must declare config.resource or config.noResource (#10)`);
    if (!cfg.resource) return;
    const param = cfg.resource.param ?? "id";
    const from = cfg.resource.from ?? "params";
    if (from === "params" && !(param === "*" ? route.url.includes("*") : route.url.includes(`:${param}`)))
      throw new Error(`${route.url}: resource param ":${param}" not in path`);
    if (cfg.auth === "public") throw new Error(`${route.url}: a resource route cannot be public`);
    // Fastify's automatic HEAD mirror of a GET has the same config and check: list the GET only. An explicit HEAD
    // route is listed (and so needs its own matrix row).
    for (const method of methods)
      if (!(method === "HEAD" && mirror))
        registry.routes.push({ method, url: route.url, rule: cfg.resource });
  });
  return registry;
}

function resourceId(req: FastifyRequest, rule: ResourceRule): string {
  const source = (rule.from === "query" ? req.query : rule.from === "body" ? req.body : req.params) as
    Record<string, unknown> | undefined;
  const v = source?.[rule.param ?? "id"];
  return typeof v === "string" ? v : "";
}

/** Per request, after the login check: load the resource — missing → 404, not allowed → 403. */
export function registerResourceCheck(app: FastifyInstance): void {
  app.addHook("preHandler", async (req, reply) => {
    const rule = req.routeOptions.config?.resource;
    if (!rule) return;
    const page = req.routeOptions.config?.deniedPage;
    const refuse = (status: 401 | 403, error: Parameters<typeof deny>[2]) =>
      page ? page(reply.header("Cache-Control", "no-store"), status) : deny(reply, status, error);
    // Non-API resource routes (e.g. /a/:id) are not covered by the API login rule, so check login here too.
    if (req.ctx.emailMismatch) return refuse(403, "access_email_mismatch");
    const user = req.ctx.user;
    if (!user) return refuse(401, "unauthenticated");
    if (passwordChangePending(req, user)) return refuse(403, "password_change_required");
    const resource = app.resources.load(rule.kind, resourceId(req, rule));
    if (!resource) {
      reply.header("Cache-Control", "no-store");
      return page ? page(reply, 404) : reply.code(404).send({ error: "not_found" });
    }
    if (!can(user, rule.action, resource)) return refuse(403, "forbidden");
    req.resource = resource;
  });
}

/**
 * The conditions a request passed, read again now (exported for #286's live frames, checked right before a body is
 * used): the session still exists (not logged out or revoked by a password change), the account is active and needs
 * no password change, the route's role rule, then the resource. May throw (a read that failed).
 */
export function requestStillAllowed(
  app: FastifyInstance,
  req: FastifyRequest,
  users: UserStore | undefined = app.users,
): boolean {
  const userId = req.ctx.user?.id;
  const token = req.ctx.sessionToken;
  const cfg = req.routeOptions.config ?? {};
  const rule = cfg.resource;
  const ref = req.resource;
  const user = token ? users?.sessionUser(token) : undefined;
  if (!user || user.id !== userId || !user.active || passwordChangePending(req, user)) return false;
  if (cfg.auth === "admin" && user.role !== "admin") return false;
  if (!rule || !ref) return true;
  const fresh = app.resources.load(ref.kind, ref.id);
  return !!fresh && can(user, rule.action, fresh);
}

/**
 * Re-checks a long-lived request (SSE stream, running job) whenever access may have changed: the user was
 * deactivated or changed role, or the resource's sharing changed. `onRevoke` runs once when access is gone —
 * possibly right away, if access was lost between the request's check and this call. A check that cannot be made (the
 * database refused a read — at the start, on a change, at the session's expiry) counts as access gone: it fails closed,
 * the listeners and the timer are dropped and `onRevoke` runs (#273 stage ③ review r1 P1). Never throws.
 * Returns an unsubscribe function; call it when the stream ends.
 */
export function watchAccess(
  app: FastifyInstance,
  req: FastifyRequest,
  onRevoke: () => void,
  users: UserStore | undefined = app.users,
): () => void {
  const userId = req.ctx.user?.id;
  const token = req.ctx.sessionToken;
  const ref = req.resource;
  let done = false;
  // The same conditions the request passed, read again.
  const stillAllowed = () => requestStillAllowed(app, req, users);
  const onUser = (e: { userId: string }) => {
    if (e.userId === userId) check();
  };
  const onResource = (e: { kind: string; id: string; scope?: string }) => {
    if (ref && ((e.kind === ref.kind && e.id === ref.id) || (!!e.scope && e.scope === ref.scope))) check();
  };
  // Sessions also end by time: re-check when this one expires (in steps — setTimeout caps near 24.8 days).
  let expiryTimer: NodeJS.Timeout | undefined;
  const scheduleExpiry = () => {
    let expiresAt: number | undefined;
    try {
      expiresAt = token ? users?.sessionExpiresAt(token) : undefined;
    } catch {
      return revoke();
    }
    if (expiresAt === undefined) return;
    const wait = Math.min(Math.max(expiresAt - Date.now(), 0) + 50, 24 * 3600_000);
    expiryTimer = setTimeout(() => {
      check();
      if (!done) scheduleExpiry();
    }, wait);
    expiryTimer.unref();
  };
  const unsubscribe = () => {
    app.appEvents.off("user-access-changed", onUser);
    app.appEvents.off("resource-access-changed", onResource);
    clearTimeout(expiryTimer);
  };
  function revoke() {
    if (done) return;
    done = true;
    unsubscribe();
    onRevoke();
  }
  function check() {
    if (done) return;
    let allowed: boolean;
    try {
      allowed = stillAllowed();
    } catch {
      allowed = false;
    }
    if (!allowed) revoke();
  }
  app.appEvents.on("user-access-changed", onUser);
  app.appEvents.on("resource-access-changed", onResource);
  check();
  if (!done) scheduleExpiry();
  return unsubscribe;
}
