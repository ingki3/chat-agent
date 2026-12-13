import type { FastifyInstance } from "fastify";
import { logEvent } from "../logging.js";
import { knownSecrets, scrubKnown, scrubKnownAscii, scrubKnownDeep } from "./known.js";
import {
  blockedBody,
  ERROR_ANSWER,
  finalHits,
  isErrorAnswer,
  jsonHolds,
  SECRET_BLOCKED,
  scrubForJson,
  storedJson,
} from "./serialized.js";

/** Content types whose bodies are text (scrubbed); anything else (PNG, PDF, fonts) is binary and left alone. */
const TEXTUAL = /json|^text\/|svg|xml|javascript|ecmascript|csv|markdown|x-www-form-urlencoded/i;

/**
 * Headers that can carry data reflected from a request or a stored value: `Location` and our own `x-*` ones.
 * Protocol and security headers (Content-Type, Content-Length, Cache-Control, CSP, CORP, Referrer-Policy, …,
 * Set-Cookie) are left as they are (round 27): scrubbing them changes what they mean, and they never carry
 * content. `Content-Disposition` is built from an already scrubbed title.
 */
const REFLECTING = (name: string) => name === "location" || name.startsWith("x-");

/**
 * The safety net under every HTTP response (review round 25): known-value scrubbing over each JSON and text body
 * — API answers, artifact raw and download, error bodies, the inbox, admin screens — whatever route produced it,
 * and over the headers that can reflect data. Routes keep their own scrubbing; this catches the one that forgot.
 * A JSON body with a hit is parsed, scrubbed value by value (a numeric secret becomes a string) and serialised
 * again, so it stays valid JSON. Streams (SSE, files) pass: SSE frames are scrubbed where they are made, binary
 * exports are made from scrubbed inputs.
 */
export function registerResponseScrub(app: FastifyInstance): void {
  app.addHook("onSend", async (_req, reply, payload) => {
    if (!knownSecrets.matcher()) return payload;
    // Whether the body is text is decided by the type the route set — read before anything else is touched.
    const type = String(reply.getHeader("content-type") ?? "");
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (!REFLECTING(name.toLowerCase()) || value === undefined) continue;
      if (Array.isArray(value)) {
        const next = value.map((x) => scrubKnownAscii(String(x), { tail: false }));
        if (next.some((x, k) => x !== String(value[k]))) reply.header(name, next);
      } else if (typeof value === "string") {
        const next = scrubKnownAscii(value, { tail: false });
        if (next !== value) reply.header(name, next);
      }
    }
    let body: string;
    let buffer = false;
    if (typeof payload === "string") {
      if (type && !TEXTUAL.test(type)) return payload;
      body = payload;
    } else if (Buffer.isBuffer(payload)) {
      if (!TEXTUAL.test(type)) return payload;
      body = payload.toString("utf8");
      buffer = true;
    } else return payload;
    const text = scrubKnown(body, { tail: false });
    if (text === body) return payload;
    let out = text;
    let json = false;
    if (/json/i.test(type))
      try {
        // #297: re-serialized, then checked as it goes — a value only its JSON text holds masked field by field. An
        // error answer's code is the server's fixed code (PR #346 r5): never masked — a value that would change it
        // refuses the answer instead (`ERROR_ANSWER`).
        const parsed = JSON.parse(body) as unknown;
        const checked =
          reply.statusCode >= 400 && isErrorAnswer(parsed)
            ? storedJson(parsed, { spec: ERROR_ANSWER, tail: false })
            : scrubForJson(scrubKnownDeep(parsed, { tail: false }));
        json = true;
        if (checked.ok) out = JSON.stringify(checked.value);
        else {
          logEvent(reply.log, "warn", "secrets.payload_blocked", { errorCode: SECRET_BLOCKED });
          reply.code(500);
          // The one maker of it (a route's refusal too): the fixed body, or nothing when it holds a value itself.
          out = blockedBody();
        }
      } catch {
        // not JSON after all: the text scrub stands
      }
    // The body as it goes, once more (the fixed error body too): anything still there — nothing at all.
    if (json ? jsonHolds(out) : finalHits(out).length > 0) out = "";
    if (reply.hasHeader("content-length")) reply.header("content-length", Buffer.byteLength(out, "utf8"));
    return buffer ? Buffer.from(out, "utf8") : out;
  });
}
