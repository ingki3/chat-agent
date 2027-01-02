import crypto from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { ArtifactKind } from "@agentlee/shared";
import {
  ARTIFACT_CREATE_TOOL,
  ARTIFACT_READ_TOOL,
  ARTIFACT_UPDATE_TOOL,
} from "@agentlee/mcp-tools/artifacts";
import { MEETING_NAMES_TOOL } from "@agentlee/mcp-tools/meeting";
import type { Db } from "../db/client.js";
import { artifacts, conversations } from "../db/schema.js";
import { readHtml, type HtmlSink } from "../public-links/html-links.js";
import { readMarkdown } from "../public-links/markdown-links.js";
import { readSvg } from "../public-links/svg-links.js";
import { OUR_TOOL_PREFIX } from "../runtime/lockdown.js";
import { KNOWN_PLACEHOLDER, knownSecrets } from "../secrets/known.js";
import { motionSeconds } from "./motion.js";

/**
 * Whether a document would show a registered value (#423, #602): the text its own kind's page shows is read. `content`
 * is what the scrub left: a value it does see is masked and the document saved, as before. The text is read by its own
 * kind's one reader, the page's (public-links/), and the answer is yes only when a whole registered value stands,
 * character by character, inside one text or one attribute's value it hands out. No other reading is tried and no two
 * pieces are joined: a document that holds no whole value is never refused. The other kinds are never judged.
 */
export function showsKnown(kind: ArtifactKind | undefined, content: string): boolean {
  if (kind !== "html" && kind !== "svg" && kind !== "markdown") return false;
  if (!knownSecrets.size()) return false;
  // Each piece once: a page repeats some (a Markdown reference's address, an SVG's default attributes).
  const pieces = new Set<string>();
  const take = (piece: string) => void pieces.add(piece);
  const sink: HtmlSink = { attribute: () => {}, value: take, text: take };
  if (kind === "html") readHtml(content, sink);
  else if (kind === "svg") readSvg(content, sink);
  else readMarkdown(content, { link: take, text: take, html: (h) => void readHtml(h, sink) });
  // One look over all of them, then — for a value found there — whether one piece holds it whole.
  const all = [...pieces].join("\n");
  return knownSecrets.wholes().some((v) => all.includes(v) && [...pieces].some((p) => p.includes(v)));
}

/** What `versionShowsKnown` answered since a value was last registered or forgotten, by kind and the text's hash. */
const judged = new Map<string, boolean>();
let judgedAt = -1;

/**
 * `showsKnown` of a stored version (#423), asked at every read of it: remembered, so a text is read by its parser once
 * until the registered values change. In memory only — nothing is stored of it, and a value forgotten opens the version
 * again. `v` is what the scrub left, its hash with it.
 */
export function versionShowsKnown(
  kind: ArtifactKind | undefined,
  v: { content: string; contentHash: string },
): boolean {
  if (judgedAt !== knownSecrets.generation || judged.size > 4096) {
    judged.clear();
    judgedAt = knownSecrets.generation;
  }
  const key = `${kind}:${v.contentHash}`;
  let shows = judged.get(key);
  if (shows === undefined) judged.set(key, (shows = showsKnown(kind, v.content)));
  return shows;
}

/** A deck's slides (#478) are Markdown whatever the call is for, and each is read by itself, as its page is made. */
export const slidesShowKnown = (slides: readonly string[], shows = showsKnown): boolean =>
  slides.some((s) => shows("markdown", s));

/** A document tool's call without its document: the one form a withheld call is recorded and given in. */
const withoutDocument = (input: object): object => ({
  ...input,
  ...("content" in input ? { content: KNOWN_PLACEHOLDER } : {}),
  ...("slides" in input ? { slides: [KNOWN_PLACEHOLDER] } : {}),
});

/** Every text of a value, its keys too, at any depth (a refused call's field may be of any shape). */
function textsOf(v: unknown): string[] {
  const texts: string[] = [];
  const all = [v]; // grows while it is walked: no nesting is too deep for the stack
  for (const x of all)
    if (typeof x === "string") texts.push(x);
    else if (x && typeof x === "object") for (const [k, y] of Object.entries(x)) all.push(k, y);
  return texts;
}

/** `showsKnown` of a call's text, remembered like a version's. */
const textShowsKnown = (kind: ArtifactKind | undefined, content: string): boolean =>
  versionShowsKnown(kind, {
    content,
    contentHash: crypto.createHash("sha256").update(content, "utf8").digest("hex"),
  });

const READ_KINDS: readonly ArtifactKind[] = ["html", "svg", "markdown"];

/** A tool's name without our prefix (a runtime reports it either way). */
const bare = (name: string) => (name.startsWith(OUR_TOOL_PREFIX) ? name.slice(OUR_TOOL_PREFIX.length) : name);

/**
 * `meeting_speaker_names` (#660) is recorded as how many speakers it named, and one fixed line in place of every answer
 * — also of a call refused or in another shape: a name that did not hold, and why it was offered, stay nowhere.
 */
function namesCall(input: unknown): { speakers: number } {
  const given = (input as { speakers?: unknown } | null)?.speakers;
  // (A recorded call, read again: its number.)
  const n = Array.isArray(given) ? given.length : given;
  return { speakers: typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 1000 ? n : 0 };
}
const NAMES_ANSWER = "이름은 대본에서 볼 수 있어요. 이 기록에는 남기지 않아요.";

/** The kind (it never changes) of an artifact of this conversation, its owner's own; of any other id, none (#543). */
export const kindIn =
  (db: Db, conversationId: string) =>
  (artifactId: string): ArtifactKind | undefined =>
    db
      .select({ kind: artifacts.kind })
      .from(artifacts)
      .innerJoin(
        conversations,
        and(eq(conversations.id, artifacts.conversationId), eq(conversations.ownerId, artifacts.userId)),
      )
      .where(and(eq(artifacts.id, artifactId), eq(artifacts.conversationId, conversationId)))
      .get()?.kind;

/**
 * A call that makes or changes a document (#533, #543), as it is recorded, streamed and read — whenever the value was
 * registered; a stored row stays. Its text is judged, however long it is, by the kind a new document's call gives, or
 * by the changed document's own (`kindOf`). Where that kind takes no text or is not known, by every kind that is read:
 * such a call was refused, or is a copied conversation's, whose calls name the original's artifacts. `input`: what the
 * scrub left. `again`: it is read from what is stored, not recorded — then a moving picture's page is left out of it, too
 * (#758): a conversation opened again asks for that page only when its card is pressed.
 */
export function callShown(
  name: string,
  input: unknown,
  kindOf: (artifactId: string) => ArtifactKind | undefined,
  again = false,
): unknown {
  const tool = bare(name);
  if (tool === MEETING_NAMES_TOOL.name) return namesCall(input);
  const makes = tool === ARTIFACT_CREATE_TOOL.name;
  if (!makes && tool !== ARTIFACT_UPDATE_TOOL.name) return input; // these two names, no other tool's
  if (!input || typeof input !== "object") return input;
  const call = input as { kind?: unknown; artifactId?: unknown; content?: unknown; slides?: unknown };
  if (again && typeof call.content === "string" && motionSeconds(call.content)) {
    const of = makes ? call.kind : kindOf(String(call.artifactId));
    if (of === "html" || of === undefined) return withoutDocument(input);
  }
  if (!knownSecrets.size()) return input;
  const texts = textsOf(call.content);
  // A change that gives a kind was refused: its artifact is not asked for.
  const asks = !makes && texts.length > 0 && !("kind" in call) && typeof call.artifactId === "string";
  const kind = makes ? call.kind : asks ? kindOf(call.artifactId as string) : undefined;
  const given = READ_KINDS.filter((k) => k === kind);
  const kinds = given.length ? given : kind === "code" ? [] : READ_KINDS;
  const shows =
    slidesShowKnown(textsOf(call.slides), textShowsKnown) ||
    texts.some((t) => kinds.some((k) => textShowsKnown(k, t)));
  return shows ? withoutDocument(input) : input;
}

/** The call an answer ends, by its id: taken out of the open ones, so no later answer goes by it (#545). */
export function takeCall<T>(open: Map<string, T>, callId: string): T | undefined {
  const call = open.get(callId);
  open.delete(callId);
  return call;
}

/** What an answer of `artifact_read` says of the version it read, or of why it read none: all its fields but the text. */
const READ_FIELDS = new Set(
  "artifactId kind version latestVersion language url chars offset next hint title error".split(" "),
);

/**
 * A tool's answer as it is recorded, streamed and read (#545): one of `artifact_read` never with the document's text,
 * whatever it holds — the version has it, and only the model needs it here (it has the tool's own answer, not this). An
 * answer in another form than the tool gives (a runtime's own text of it) is left out whole, and so is one whose tool is
 * not known (`name` undefined: its call is not on record). A stored row stays.
 */
export function readRecorded(name: string | undefined, output: unknown): unknown {
  if (name === undefined) return null;
  if (bare(name) === MEETING_NAMES_TOOL.name) return NAMES_ANSWER;
  const tool = ARTIFACT_READ_TOOL.name;
  if (name !== tool && name !== `${OUR_TOOL_PREFIX}${tool}`) return output; // these two names, no other tool's
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  return Object.fromEntries(Object.entries(output).filter(([k]) => READ_FIELDS.has(k)));
}
