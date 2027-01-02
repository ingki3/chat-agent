import { createContext } from "react";
import type { Message, MessagePart, PublicPart } from "@agentlee/shared";
import type { Outbox } from "./outbox.js";

/**
 * The one moving picture whose frame is up in a conversation (#758), held by its screen (`ChatPage`) and by nobody else:
 * playing, paused or over alike. `over`: its frame went down for a newer version, and the answer under way is not over.
 */
export type Playing = { artifactId: string; version: number; over?: true };

/** For the cards of that screen; none (a shared conversation): a moving picture's card is a link like any other. */
export const MotionPlay = createContext<{
  playing: Playing | null;
  play: (p: Playing | null) => void;
} | null>(null);

/**
 * The answers asked for on this very screen, gone with it: a run it started (an edit, an answer made again), and what its
 * composer sent, by the run that send started once it is known. Not what was on its way or held here when the screen came —
 * but for a new chat's first words, whose screen this is (`moved`).
 */
export function askedHere(outbox: Pick<Outbox, "snapshot" | "runOf">, id: string, moved: boolean) {
  const before = outbox.snapshot().filter((e) => e.target === id);
  const held = new Set(before.flatMap((e) => (e.state === "held" ? [e.key] : [])));
  const keys = new Set(moved ? before.map((e) => e.key) : []);
  const runs = new Set<string>();
  return {
    started: (runId: string) => void runs.add(runId),
    sent: (key: string) => void (held.has(key) || keys.add(key)),
    has: (runId: string) => runs.has(runId) || [...keys].some((k) => outbox.runOf.get(k) === runId),
  };
}

/**
 * The frame that is up once an answer has ended: the one that was, or the last moving picture of an answer asked for on
 * this screen, which then plays by itself.
 */
export function playingAfter(o: {
  asked: Pick<ReadonlySet<string>, "has">;
  runId: string | null;
  message: Pick<Message, "status" | "parts"> | undefined;
  open: Playing | null;
  /** The window out of sight, or less motion asked for. */
  still: boolean;
}): Playing | null {
  if (o.open || o.still) return o.open;
  if (o.runId === null || !o.asked.has(o.runId) || o.message?.status !== "complete") return null;
  const last = o.message.parts.findLast(
    (p): p is Extract<MessagePart, { type: "artifact_ref" }> => p.type === "artifact_ref" && !!p.motion,
  );
  return last?.version ? { artifactId: last.artifactId, version: last.version } : null;
}

/** Whether its card, or one of a newer version of it, is among an answer's parts. */
export const hasCard = (p: Playing, parts: readonly (MessagePart | PublicPart)[]) =>
  parts.some(
    (x) => x.type === "artifact_ref" && x.artifactId === p.artifactId && (x.version ?? Infinity) >= p.version,
  );

const isGuide = (name: string) => name === "motion_guide" || name.endsWith("__motion_guide");
/** An answer being written that read how a moving picture is made, and has made none yet. */
export const makesMotion = (parts: readonly PublicPart[]) =>
  parts.some((p) => p.type === "tool_call" && isGuide(p.name)) &&
  !parts.some((p) => p.type === "artifact_ref" && p.motion);
