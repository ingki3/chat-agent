/**
 * Known secrets (review round 23): every secret value this server holds — connection credentials and refreshed
 * tokens, `.env` keys (skill secrets, legacy runtime keys, the gate code), the master key, per-run MCP tokens,
 * session cookies, and everything that goes through `encrypt`/`decrypt` — is registered here, and everything a run
 * produces (text and reasoning deltas, tool inputs and results, notices, errors, stored messages, titles,
 * artifacts, sources, the history handed to a runtime) is scrubbed against this one registry before it is stored,
 * streamed or sent. A value is found raw and in the encodings it can pass through on the way out:
 *
 * - JSON / JS / Python string escapes, any nesting depth (`\"`, `\\\"`, `A`, `\u{41}`, `\x41`), per char;
 * - percent-encoding (either hex case, `+` for a space), per char — so partly encoded forms match too;
 * - base64 (standard and URL alphabets, any alignment inside a longer encoded string) and hex of its UTF-8 bytes.
 *
 * Streams are scrubbed with a holdback (`StreamScrubber`): text that could still turn into a secret with the next
 * chunk is held until it either does (then it is replaced) or cannot any more, so a secret split across chunks never
 * goes out in pieces. Registered values are never logged. Values shorter than `MIN_KNOWN_LENGTH` are not registered
 * (they would mask ordinary words); key-name heuristics for unknown secrets stay in `@agentlee/shared` redact.
 */

export const KNOWN_PLACEHOLDER = "[숨김]";
export const MIN_KNOWN_LENGTH = 8;
/**
 * The one length cap (UTF-16 units), for registering and for matching alike (round 24): a value up to this long is
 * registered and matched whole; a longer one is registered as consecutive pieces of this length (the last one
 * ending at its end), each matched on its own — so all of it is masked wherever it appears. At most
 * `MAX_PIECES` pieces (1 MiB); nothing the server holds comes close.
 */
export const MAX_KNOWN_LENGTH = 16_384;
const MAX_PIECES = 64;
/** A partial match this long (secret characters) at the very end of a finished text is masked too. */
export const TAIL_MIN = 8;
/** Backslash runs longer than this are not read as one escape (keeps the scan linear). */
const MAX_BACKSLASH_RUN = 16;
/**
 * Extra steps a single start position may take beyond one per character of the secret (backtracking only happens
 * around backslashes): a full-length value always gets the steps it needs.
 */
const STEP_BUDGET = 4096;

/**
 * Keys of a JSON credential whose string values are secrets in their own right — the fallback for a JSON document
 * of no declared format (`CREDENTIAL_FORMATS`). A best-effort guess by name: a field named otherwise
 * (`{"opaque": "…"}`) is not registered on its own unless its format is declared.
 */
const SECRET_KEY = /token|secret|key|password|passwd|auth|credential|cookie|session|endpoint|bearer/i;

/** A path of object keys inside a JSON credential (`["keys", "auth"]`). */
export type CredentialField = readonly string[];

/**
 * The JSON credential formats this server stores (PR #127 review, #98), each recognised by its shape, with every
 * field that is a secret in its own right — registered whatever its name looks like, so each value is a known
 * value (found raw and encoded, alone) and not only the whole document. Fields left out are identifiers or
 * metadata, on purpose. **Rule: a new kind of JSON credential that goes through `encrypt` gets an entry here**
 * (or its caller passes `fields` to `addCredential`); `test/known-secrets.test.ts` checks each entry against the
 * type it stores. Plain-string credentials (API keys, setup tokens, skill secrets, settings) need nothing: the
 * whole value is the secret.
 */
export const CREDENTIAL_FORMATS: readonly {
  kind: string;
  matches: (doc: Record<string, unknown>) => boolean;
  fields: readonly CredentialField[];
}[] = [
  {
    // A Codex ChatGPT login (`connections/chatgpt.ts` `ChatgptCredential`); `accountId` and `planType` are not secret.
    kind: "chatgpt-login",
    matches: (d) => d.v === 1 && typeof d.accessToken === "string" && typeof d.refreshToken === "string",
    fields: [["accessToken"], ["refreshToken"], ["idToken"]],
  },
  {
    // A browser's Web Push subscription (`notifications/service.ts` `PushTarget`): the endpoint is a capability URL.
    kind: "push-target",
    matches: (d) => typeof d.endpoint === "string" && !!d.keys && typeof d.keys === "object",
    fields: [["endpoint"], ["keys", "p256dh"], ["keys", "auth"]],
  },
];

/** The value at `path` in `doc`, if it is a string. */
function fieldAt(doc: unknown, path: CredentialField): string | undefined {
  let v = doc;
  for (const k of path) {
    if (!v || typeof v !== "object" || Array.isArray(v) || !Object.hasOwn(v, k)) return undefined;
    v = (v as Record<string, unknown>)[k];
  }
  return typeof v === "string" ? v : undefined;
}

type Compiled = {
  secrets: {
    cps: number[];
    /** The value itself (raw matches: `indexOf`, and a KMP pass over the text's end for a cut-off one). */
    raw: string;
    /** KMP failure table of `raw` (UTF-16 units; equal to code points when `astral` is false). */
    fail: Int32Array;
    astral: boolean;
  }[];
  /** Secret indexes by the first UTF-16 unit of their raw form. */
  byFirst: Map<number, number[]>;
  /** Secret indexes by their first code point (for encoded first characters). */
  byFirstCp: Map<number, number[]>;
  /** Secrets that start with "+" or a space (its form encoding). */
  plusFirst: number[];
  /** Base64 cores (case-sensitive), found in the text with whitespace and `\n`-style escapes taken out. */
  literals: string[];
  /** Hex of the UTF-8 bytes, lower case, found in the same view lower-cased (any mix of cases). */
  hexes: string[];
  /** KMP failure tables of `literals` and `hexes`. */
  literalFail: Int32Array[];
  hexFail: Int32Array[];
};

export class KnownSecrets {
  private readonly values = new Set<string>();
  /**
   * Each registered value whole (the matcher registers long ones in pieces), and how: `plain` (a secret string) or
   * `document` (a JSON credential registered by `addCredential` — its secret strings are registered on their own).
   * The egress guard's windows are taken from these (#113): across piece boundaries, and never from a document's
   * structure. A value registered plainly at least once is `plain`.
   */
  private readonly originals = new Map<string, "plain" | "document">();
  private compiled: Compiled | undefined;
  private gen = 0;
  /** Like `gen`, for values that may already be stored (not `fresh` ones: a new run token cannot be in a row). */
  private storedGen = 0;
  private readonly listeners: ((values: string[]) => void)[] = [];

  /**
   * Called (synchronously, once per `add` call) when a value that may already be stored somewhere was registered
   * — the background rescrub of stored rows hooks in here (round 25). Not for `fresh` values.
   */
  onRegistered(fn: (values: string[]) => void): () => void {
    this.listeners.push(fn);
    return () => {
      const k = this.listeners.indexOf(fn);
      if (k >= 0) this.listeners.splice(k, 1);
    };
  }

  /**
   * Registers a secret value (idempotent; too short or blank values are ignored). `fresh`: a value just generated
   * here (a run token, a new session) — it cannot be in any stored row yet, so no rescrub is needed.
   */
  add(value: string | undefined | null, opts: { fresh?: boolean } = {}): void {
    this.register(value, opts, "plain");
  }

  private register(value: string | undefined | null, opts: { fresh?: boolean }, kind: "plain" | "document") {
    const ps = pieces(value);
    if (ps.length && typeof value === "string") {
      const was = this.originals.get(value);
      const next = was === "plain" || kind === "plain" ? "plain" : "document";
      if (was !== next) {
        this.originals.set(value, next);
        this.gen++;
      }
    }
    const added: string[] = [];
    for (const v of ps) {
      if (this.values.has(v)) continue;
      this.values.add(v);
      this.compiled = undefined;
      this.gen++;
      added.push(v);
    }
    if (added.length && !opts.fresh) this.storedGen++;
    if (added.length && !opts.fresh)
      for (const fn of [...this.listeners]) {
        try {
          fn(added);
        } catch {
          // a listener never breaks registration
        }
      }
  }

  /** Forgets a value that is no longer valid anywhere (a revoked run token, an ended session). */
  remove(value: string | undefined | null): void {
    if (typeof value === "string" && this.originals.delete(value)) this.gen++;
    for (const v of pieces(value))
      if (this.values.delete(v)) {
        this.compiled = undefined;
        this.gen++;
      }
  }

  /**
   * Registers a stored credential: the whole value, and — for a JSON credential (login tokens, push keys) — each
   * secret field on its own, so one token of it is found by itself: the `fields` given, the fields of every
   * declared format it matches (`CREDENTIAL_FORMATS`), and, as a fallback, every string under a secret-looking key.
   */
  addCredential(plaintext: string, opts: { fields?: readonly CredentialField[] } = {}): void {
    let parsed: unknown;
    if (/^\s*[[{]/.test(plaintext))
      try {
        parsed = JSON.parse(plaintext);
      } catch {
        parsed = undefined;
      }
    // A JSON document (object or array) is a `document`; anything else is a secret string like any other.
    const doc = !!parsed && typeof parsed === "object";
    this.register(plaintext, {}, doc ? "document" : "plain");
    if (!doc) return;
    const fields = [...(opts.fields ?? [])];
    if (!Array.isArray(parsed))
      for (const f of CREDENTIAL_FORMATS)
        if (f.matches(parsed as Record<string, unknown>)) fields.push(...f.fields);
    for (const path of fields) this.add(fieldAt(parsed, path));
    const walk = (v: unknown, secretKey: boolean, depth: number): void => {
      if (depth > 8) return;
      if (typeof v === "string") {
        if (secretKey) this.add(v);
      } else if (Array.isArray(v)) for (const x of v) walk(x, secretKey, depth + 1);
      else if (v && typeof v === "object")
        for (const [k, x] of Object.entries(v)) walk(x, secretKey || SECRET_KEY.test(k), depth + 1);
    };
    walk(parsed, false, 0);
  }

  /** Registers a binary key by its usual text forms (base64, base64url, hex). */
  addKey(key: Buffer): void {
    this.add(key.toString("base64"));
    this.add(key.toString("base64").replace(/=+$/, ""));
    this.add(key.toString("base64url"));
    this.add(key.toString("hex"));
  }

  /** Every registered value whole, except JSON credential documents (the egress guard's windows, #113). */
  windowSources(): string[] {
    return [...this.originals].flatMap(([v, kind]) => (kind === "plain" ? [v] : []));
  }

  /** Every registered value whole, however long and however registered (#423: found as it is, or not at all). */
  wholes(): string[] {
    return [...this.originals.keys()];
  }

  /** The same values in a registry of its own: what a check that takes a while goes by (#238). */
  copy(): KnownSecrets {
    const c = new KnownSecrets();
    for (const [v, kind] of this.originals) c.register(v, { fresh: true }, kind);
    return c;
  }

  /** Every registered value (for the skill and finance output scrubbers, which pull from here too). */
  list(): string[] {
    return [...this.values];
  }

  size(): number {
    return this.values.size;
  }

  /** Test helper: forgets everything. */
  clear(): void {
    this.values.clear();
    this.originals.clear();
    this.compiled = undefined;
    this.gen++;
    this.storedGen++;
  }

  /** Changes whenever a value is added or removed: what a cache of scrubbed text is keyed on (#48). */
  get generation(): number {
    return this.gen;
  }

  /** Changes whenever a value that may already be stored is registered (#48: extractions made before are stale). */
  get storedGeneration(): number {
    return this.storedGen;
  }

  /** The matcher for the current set. */
  matcher(): Compiled | undefined {
    if (!this.values.size) return undefined;
    if (this.compiled) return this.compiled;
    const secrets: Compiled["secrets"] = [];
    const byFirst = new Map<number, number[]>();
    const plusFirst: number[] = [];
    const byFirstCp = new Map<number, number[]>();
    const literals: string[] = [];
    const hexes: string[] = [];
    for (const v of this.values) {
      const i = secrets.length;
      const cps = [...v].map((c) => c.codePointAt(0)!);
      secrets.push({ cps, raw: v, fail: failure(v), astral: cps.length !== v.length });
      const first = v.charCodeAt(0);
      const list = byFirst.get(first) ?? [];
      list.push(i);
      byFirst.set(first, list);
      if (cps[0] === 32 || cps[0] === 43) plusFirst.push(i);
      const cpList = byFirstCp.get(cps[0]!) ?? [];
      cpList.push(i);
      byFirstCp.set(cps[0]!, cpList);
      for (const l of encodedLiterals(v)) literals.push(l);
      hexes.push(Buffer.from(v, "utf8").toString("hex"));
    }
    const uniq = [...new Set(literals)].filter((l) => l.length >= MIN_KNOWN_LENGTH);
    const hexList = [...new Set(hexes)];
    this.compiled = {
      secrets,
      byFirst,
      byFirstCp,
      plusFirst,
      literals: uniq,
      hexes: hexList,
      literalFail: uniq.map(failure),
      hexFail: hexList.map(failure),
    };
    return this.compiled;
  }
}

/** What is registered for a value: itself, or pieces of `MAX_KNOWN_LENGTH` covering all of it. */
function pieces(value: string | undefined | null): string[] {
  if (typeof value !== "string" || value.length < MIN_KNOWN_LENGTH || !/\S/.test(value)) return [];
  if (value.length <= MAX_KNOWN_LENGTH) return [value];
  const out: string[] = [];
  // Never cut a surrogate pair: a piece boundary moves back by one unit before a low surrogate.
  const cut = (k: number) => (k > 0 && k < value.length && /[\uDC00-\uDFFF]/.test(value[k]!) ? k - 1 : k);
  // Full-length pieces from the start; the last one is full-length too, aligned to the end (overlapping the one
  // before), so no piece is ever short (round 25: a 1-character tail piece masked every "a" in "banana").
  for (let at = 0; at + MAX_KNOWN_LENGTH < value.length && out.length < MAX_PIECES - 1;) {
    const end = cut(at + MAX_KNOWN_LENGTH);
    out.push(value.slice(at, end));
    at = end;
  }
  out.push(value.slice(cut(value.length - MAX_KNOWN_LENGTH)));
  return out;
}

/**
 * Every occurrence of `l` in `hay`, overlapping ones too, in one left-to-right KMP pass (`fail`: `l`'s failure
 * table) — linear in `hay` whatever `l` repeats (`knownMasks` with `all`, #273).
 */
function eachOccurrence(hay: string, l: string, fail: Int32Array, at: (start: number) => void): void {
  if (!l) return;
  // Nothing before the first occurrence can be one (the native search skips there; most values are not in a text).
  const first = hay.indexOf(l);
  if (first < 0) return;
  let q = 0;
  for (let k = first; k < hay.length; k++) {
    const ch = hay.charCodeAt(k);
    while (q > 0 && l.charCodeAt(q) !== ch) q = fail[q - 1]!;
    if (l.charCodeAt(q) === ch) q++;
    if (q === l.length) {
      at(k - l.length + 1);
      q = fail[q - 1]!;
    }
  }
}

/** KMP failure function: for each prefix length, the longest proper border. */
function failure(p: string): Int32Array {
  const f = new Int32Array(p.length);
  for (let i = 1, k = 0; i < p.length; i++) {
    while (k > 0 && p.charCodeAt(i) !== p.charCodeAt(k)) k = f[k - 1]!;
    if (p.charCodeAt(i) === p.charCodeAt(k)) k++;
    f[i] = k;
  }
  return f;
}

/** The process-wide registry: every secret source registers here; every run output is scrubbed against it. */
export const knownSecrets = new KnownSecrets();

/** Base64 (both alphabets, every alignment) of a value's UTF-8 bytes, as literal patterns. */
function encodedLiterals(v: string): string[] {
  const bytes = Buffer.from(v, "utf8");
  const out: string[] = [];
  for (let shift = 0; shift < 3; shift++) {
    const b64 = Buffer.concat([Buffer.alloc(shift), bytes]).toString("base64");
    // Only the characters made from the value's own bits: the same whatever comes before or after it.
    const from = Math.ceil((8 * shift) / 6);
    const to = Math.floor((8 * (shift + bytes.length)) / 6);
    const core = b64.slice(from, to);
    out.push(core, core.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  return out;
}

// ---- matching ----

/**
 * Characters handed to the matcher since the process started (every `scan`, views not counted again): what the
 * save budget test (#155) measures — a run's saves must scan in proportion to what the run produced, not to the
 * number of its tool calls times its size. `tail` (the raw text) and `encodedTail` (base64 and hex): character
 * comparisons of the passes that look for a secret the text ends inside (KMP, #213 — what the linearity test
 * counts: linear in the text, never compared from every start).
 */
export const scanStats = { chars: 0, tail: 0, encodedTail: 0 };

const PARTIAL = -2;
const FAIL = -1;

const HEX = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const hexVal = (c: number) => (c <= 57 ? c - 48 : (c | 32) - 87);

/** Simple escapes (`\n`, `\"`, …) → the character they stand for. */
const SIMPLE: Record<number, number> = {
  34: 34, // "
  39: 39, // '
  47: 47, // /
  96: 96, // `
  110: 10, // n
  116: 9, // t
  114: 13, // r
  98: 8, // b
  102: 12, // f
  118: 11, // v
  48: 0, // 0
};

function utf8(cp: number): number[] {
  return [...Buffer.from(String.fromCodePoint(cp), "utf8")];
}

/**
 * Ways code point `cp` can be written at `i`: each entry the end of that form, or PARTIAL when the text ends
 * inside a form that is consistent so far.
 */
function forms(text: string, i: number, cp: number, out: number[]): void {
  const n = text.length;
  if (i >= n) {
    out.push(PARTIAL);
    return;
  }
  const c = text.charCodeAt(i);
  // Raw.
  if (cp > 0xffff) {
    const s = String.fromCodePoint(cp);
    if (c === s.charCodeAt(0))
      out.push(i + 1 >= n ? PARTIAL : text.charCodeAt(i + 1) === s.charCodeAt(1) ? i + 2 : FAIL);
  } else if (c === cp) out.push(i + 1);
  if (cp === 32 && c === 43) out.push(i + 1); // form encoding: "+"
  // Percent-encoding of each UTF-8 byte.
  if (c === 37) {
    let j = i;
    let ok = true;
    for (const b of utf8(cp)) {
      // Each byte: "%", its high digit, its low digit (either case); the text may end anywhere in between.
      const want = [-1, b >> 4, b & 15];
      for (let d = 0; d < 3 && ok; d++) {
        if (j + d >= n) {
          out.push(PARTIAL);
          ok = false;
        } else {
          const h = text.charCodeAt(j + d);
          if (d === 0 ? h !== 37 : !HEX(h) || hexVal(h) !== want[d]) ok = false;
        }
      }
      if (!ok) break;
      j += 3;
    }
    if (ok) out.push(j);
  }
  // Backslash escapes, any nesting depth (a run of backslashes, then the escape).
  if (c === 92) {
    let r = 0;
    while (i + r < n && text.charCodeAt(i + r) === 92 && r <= MAX_BACKSLASH_RUN) r++;
    if (r > MAX_BACKSLASH_RUN) return;
    // An escaped backslash at any depth: 2, 4, 8 or 16 backslashes (the raw one is the literal form above).
    if (cp === 92) for (let k = 2; k <= r; k *= 2) out.push(i + k);
    const j = i + r;
    if (j >= n) {
      out.push(PARTIAL);
      return;
    }
    const x = text.charCodeAt(j);
    if (
      SIMPLE[x] === cp &&
      !(x === 48 && j + 1 < n && text.charCodeAt(j + 1) >= 48 && text.charCodeAt(j + 1) <= 57)
    )
      out.push(j + 1);
    if (x === 120) hexEscape(text, j + 1, 2, cp, out); // \xHH
    if (x === 117) {
      if (j + 1 < n && text.charCodeAt(j + 1) === 123)
        braceEscape(text, j + 2, cp, out); // \u{…}
      else if (cp > 0xffff) {
        // A surrogate pair: 😀 (the low half may have its own backslash run).
        const hi = 0xd800 + ((cp - 0x10000) >> 10);
        const lo = 0xdc00 + ((cp - 0x10000) & 0x3ff);
        const mid: number[] = [];
        hexEscape(text, j + 1, 4, hi, mid);
        for (const e of mid) {
          if (e === PARTIAL) out.push(PARTIAL);
          else if (e >= 0) {
            const tail: number[] = [];
            forms(text, e, lo, tail);
            for (const t of tail) if (t === PARTIAL || t >= 0) out.push(t);
          }
        }
      } else hexEscape(text, j + 1, 4, cp, out); // \uXXXX
    }
    if (x === 85) hexEscape(text, j + 1, 8, cp, out); // Python \UXXXXXXXX
    // Octal of the code point itself (Python str, JS legacy: `\344` is "ä"), 1–3 digits, greedy.
    if (x >= 48 && x <= 55 && cp < 256) {
      let v = 0;
      let k = 0;
      while (k < 3 && j + k < n && text.charCodeAt(j + k) >= 48 && text.charCodeAt(j + k) <= 55)
        v = v * 8 + text.charCodeAt(j + k++) - 48;
      if (k < 3 && j + k >= n) out.push(PARTIAL);
      else if (v === cp) out.push(j + k);
    }
    // Byte escapes of its UTF-8 bytes: octal `\163` (Python, C, Ruby, Bash) or `\xed\x95\x9c` (Python bytes).
    if ((x >= 48 && x <= 55) || (x === 120 && cp > 0x7f)) byteEscapes(text, i, utf8(cp), out);
  }
}

/** `bytes` written as one escape each (`\ooo` with 1–3 octal digits, or `\xHH`), each after a backslash run. */
function byteEscapes(text: string, i: number, bytes: number[], out: number[]): void {
  const n = text.length;
  let j = i;
  for (const b of bytes) {
    if (j >= n) return void out.push(PARTIAL);
    if (text.charCodeAt(j) !== 92) return;
    let r = 0;
    while (j + r < n && text.charCodeAt(j + r) === 92 && r <= MAX_BACKSLASH_RUN) r++;
    if (r > MAX_BACKSLASH_RUN) return;
    j += r;
    if (j >= n) return void out.push(PARTIAL);
    const x = text.charCodeAt(j);
    let v = 0;
    if (x >= 48 && x <= 55) {
      let k = 0;
      while (k < 3 && j + k < n && text.charCodeAt(j + k) >= 48 && text.charCodeAt(j + k) <= 55)
        v = v * 8 + text.charCodeAt(j + k++) - 48;
      if (k < 3 && j + k >= n) return void out.push(PARTIAL); // more digits may follow
      j += k;
    } else if (x === 120) {
      if (j + 2 >= n) return void out.push(PARTIAL);
      const h1 = text.charCodeAt(j + 1);
      const h2 = text.charCodeAt(j + 2);
      if (!HEX(h1) || !HEX(h2)) return;
      v = hexVal(h1) * 16 + hexVal(h2);
      j += 3;
    } else return;
    if (v !== b) return;
  }
  out.push(j);
}

function hexEscape(text: string, at: number, len: number, cp: number, out: number[]): void {
  let v = 0;
  for (let k = 0; k < len; k++) {
    if (at + k >= text.length) {
      // Consistent so far? (the digits seen are the leading digits of cp)
      if (k === 0 || v === cp >>> (4 * (len - k))) out.push(PARTIAL);
      return;
    }
    const h = text.charCodeAt(at + k);
    if (!HEX(h)) return;
    v = v * 16 + hexVal(h);
  }
  if (v === cp) out.push(at + len);
}

function braceEscape(text: string, at: number, cp: number, out: number[]): void {
  let v = 0;
  for (let k = 0; k < 7; k++) {
    if (at + k >= text.length) {
      out.push(PARTIAL);
      return;
    }
    const h = text.charCodeAt(at + k);
    if (h === 125) {
      if (k > 0 && v === cp) out.push(at + k + 1);
      return;
    }
    if (!HEX(h)) return;
    v = v * 16 + hexVal(h);
  }
}

/** The work left for one scan (steps of `matchAt`): linear in the text; when it runs out the scan fails safe. */
type Work = { left: number };
const EXHAUSTED = -3;
/** "%", "\\" and "+": where an encoded form can start (anything else is matched raw, one unit for one unit). */
const isSpecial = (c: number) => c === 37 || c === 92 || c === 43;

type Match = {
  /** End of a complete match, PARTIAL (the text ends inside a consistent match), FAIL, or EXHAUSTED. */
  end: number;
  /** Characters of the secret matched (for PARTIAL: before the text ran out). */
  depth: number;
  /** On FAIL along one path of raw characters only: where it failed, and how many characters it had (KMP). */
  rawFail?: { pos: number; k: number };
  /** The furthest text position a consistent path reached. */
  reach: number;
};

/**
 * Matches secret `cps` at `start` (or resumes at `pos` with `k` characters already matched — a KMP shift).
 * Depth-first over the forms of each character; most characters have exactly one form, so this rarely branches.
 */
function matchAt(text: string, start: number, cps: number[], work: Work, pos0 = start, k0 = 0): Match {
  let steps = 0;
  const budget = cps.length * 2 + STEP_BUDGET;
  let partialDepth = -1;
  let full = FAIL;
  let reach = pos0;
  const buf: number[] = [];
  let seen: Set<number> | undefined;
  // One path of raw characters only, so far (then a failure tells KMP where the next start can be).
  let rawOnly = true;
  let last = { pos: pos0, k: k0 };
  const stack: [number, number][] = [[pos0, k0]];
  while (stack.length && full === FAIL) {
    const [pos, k] = stack.pop()!;
    if (pos > reach) reach = pos;
    if (k === cps.length) {
      full = pos;
      break;
    }
    if (++steps > budget || --work.left < 0) return { end: EXHAUSTED, depth: 0, reach };
    buf.length = 0;
    forms(text, pos, cps[k]!, buf);
    // Two forms ending at the same place (octal of the code point and of its byte) are one state: once the search
    // branches, a state is never explored twice (linear in the secret, not exponential).
    const valid = buf.filter((e) => e >= 0).length;
    if (!seen && valid > 1) seen = new Set();
    if (
      valid > 1 ||
      (valid === 1 && (buf.find((e) => e >= 0) !== pos + 1 || isSpecial(text.charCodeAt(pos))))
    )
      rawOnly = false;
    if (valid === 0 && rawOnly) last = { pos, k };
    for (let b = buf.length - 1; b >= 0; b--) {
      const e = buf[b]!;
      if (e === PARTIAL) partialDepth = Math.max(partialDepth, k);
      else if (e >= 0) {
        if (seen) {
          const key = e * (cps.length + 1) + k + 1;
          if (seen.has(key)) continue;
          seen.add(key);
        }
        stack.push([e, k + 1]);
      }
    }
  }
  if (full !== FAIL) return { end: full, depth: cps.length, reach };
  if (partialDepth >= 0) return { end: PARTIAL, depth: partialDepth, reach };
  return { end: FAIL, depth: 0, reach, ...(rawOnly ? { rawFail: last } : {}) };
}

type Scan = {
  /** Ranges to mask, sorted and merged. */
  ranges: [number, number][];
  /** Earliest start of a match the text ends inside (Infinity when none), and how much of the secret it has. */
  partialAt: number;
  /** Earliest start of such a match that already holds `TAIL_MIN` characters of its secret (Infinity: none). */
  deepPartialAt: number;
  partialDepth: number;
};

/**
 * `stream`: everything from the earliest partial match is held back anyway, so a secret is not tried again after
 * its own partial match; `tail`: the same after a partial match deep enough to be masked; `plain`: never skipped.
 */
type ScanMode = "stream" | "tail" | "plain";

/**
 * The whole search (round 27): every encoding on the text itself, and again on the text with one transport layer
 * decoded — percent-encoding, or JSON/JS string escapes — mapped back (`%5Cu0073…`, `%5C163…`, `%2573…`). An
 * escape the text ends inside (`%5`, `\\u00`) is held like any partial match: the next chunk may complete it.
 */
/** One number per pass of `scan`: the text itself, its percent-decoded view, its escape-decoded view. */
type Passes = { raw: number; pct: number; esc: number };

/**
 * Control and accounting of one `scan` (#155, the incremental scan of a text that only grows): the work each pass
 * may take (default: 64 per character + 65 536, as without it), views to build even when this text has none of
 * their characters (the whole text has), and, out, the work each pass took, each view's length, and whether any
 * pass ran out of work (then its outcome depended on its budget).
 */
type ScanCtl = {
  budget?: Partial<Passes>;
  views?: { pct: boolean; esc: boolean };
  used: Passes;
  vlen: { pct: number; esc: number };
  renewed: boolean;
};

const newCtl = (): ScanCtl => ({
  used: { raw: 0, pct: 0, esc: 0 },
  vlen: { pct: 0, esc: 0 },
  renewed: false,
});

function scan(text: string, m: Compiled, mode: ScanMode = "plain", ctl?: ScanCtl, all = false): Scan {
  scanStats.chars += text.length;
  const core = (t: string, pass: keyof Passes): Scan => {
    if (!ctl) return scanCore(t, m, mode, undefined, all);
    const acc = { used: 0, renewed: false };
    const r = scanCore(t, m, mode, { budget: ctl.budget?.[pass], acc }, all);
    ctl.used[pass] += acc.used;
    if (acc.renewed) ctl.renewed = true;
    return r;
  };
  const out = core(text, "raw");
  const views: [View, "pct" | "esc"][] = [];
  if (ctl?.views?.pct || text.includes("%")) views.push([percentDecoded(text), "pct"]);
  if (ctl?.views?.esc || text.includes("\\")) views.push([escapeDecoded(text), "esc"]);
  if (!views.length) return out;
  const found = [...out.ranges];
  let { partialAt, partialDepth, deepPartialAt } = out;
  const partial = (i: number, depth: number) => {
    if (i < partialAt) {
      partialAt = i;
      partialDepth = depth;
    } else if (i === partialAt) partialDepth = Math.max(partialDepth, depth);
    if (depth >= TAIL_MIN && i < deepPartialAt) deepPartialAt = i;
  };
  for (const [view, pass] of views) {
    const sub = core(view.v, pass);
    const vn = view.v.length;
    if (ctl) ctl.vlen[pass] = vn;
    const at = (k: number) => (k < vn ? view.start[k]! : (view.incompleteAt ?? text.length));
    for (const [a, b] of sub.ranges) found.push([at(a), b > 0 && b <= vn ? view.end[b - 1]! : text.length]);
    if (sub.partialAt !== Infinity) partial(at(sub.partialAt), sub.partialDepth);
    if (sub.deepPartialAt !== Infinity) partial(at(sub.deepPartialAt), TAIL_MIN);
    if (view.incompleteAt !== undefined) partial(view.incompleteAt, 0);
  }
  return { ranges: merge(found), partialAt, partialDepth, deepPartialAt };
}

/** Base64 (both alphabets) and padding characters. */
export const B64_EDGE = /[A-Za-z0-9+/_=-]/;

function merge(found: [number, number][]): [number, number][] {
  found.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const ranges: [number, number][] = [];
  for (const r of found) {
    const last = ranges.at(-1);
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else ranges.push([r[0], r[1]]);
  }
  return ranges;
}

/** Every encoding on one text (no transport layer decoded): the character search, raw matches, base64 and hex. */
function scanCore(
  text: string,
  m: Compiled,
  mode: ScanMode,
  ctl?: { budget?: number | undefined; acc: { used: number; renewed: boolean } },
  /** Every occurrence, overlapping ones too (`knownMasks` with `all`); default: the next search starts after one. */
  all = false,
): Scan {
  let deepPartialAt = Infinity;
  const found: [number, number][] = [];
  let partialAt = Infinity;
  let partialDepth = 0;
  const n = text.length;
  // Total work: linear in the text. Running out never lets a match through: what the search was in the middle of
  // is masked (if it already held enough of a secret), the budget is renewed once; a second time, the rest goes.
  const budget = ctl?.budget ?? 64 * n + 65_536;
  const work: Work = { left: budget };
  let renewed = false;
  // Per secret: no start before `skipUntil` can match (inside a complete match, after a partial one that is held
  // or masked, or skipped by a KMP shift); `resume*` continues a KMP shift's match at its start.
  const skipUntil = new Int32Array(m.secrets.length);
  const resumeAt = new Int32Array(m.secrets.length).fill(-1);
  const resumePos = new Int32Array(m.secrets.length);
  const resumeK = new Int32Array(m.secrets.length);
  // Next "%", "\\" or "+" at or after each position: a start with none within the secret's length can only
  // match raw — `indexOf` and the KMP pass below find those, so the character search never runs there.
  const nextSpecial = new Int32Array(n + 1).fill(n);
  for (let k = n - 1; k >= 0; k--) nextSpecial[k] = isSpecial(text.charCodeAt(k)) ? k : nextSpecial[k + 1]!;
  const buf: number[] = [];
  let exhaustedAt = -1;
  const partial = (i: number, depth: number) => {
    if (i < partialAt) {
      partialAt = i;
      partialDepth = depth;
    } else if (i === partialAt) partialDepth = Math.max(partialDepth, depth);
    if (depth >= TAIL_MIN && i < deepPartialAt) deepPartialAt = i;
  };
  outer: for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    let cand = c === 43 ? m.plusFirst : m.byFirst.get(c);
    if (c === 37 || c === 92) {
      // "%" and "\\" may start an encoded first character: only secrets whose first character this form can
      // spell are tried (one check per distinct first character, not per secret).
      cand = [...(cand ?? [])];
      for (const [cp, list] of m.byFirstCp) {
        buf.length = 0;
        forms(text, i, cp, buf);
        if (buf.some((e) => e >= 0 || e === PARTIAL)) cand.push(...list);
      }
    }
    if (!cand) continue;
    for (const s of cand) {
      if (skipUntil[s]! > i) continue;
      const sec = m.secrets[s]!;
      const resuming = resumeAt[s] === i;
      if (!resuming && !isSpecial(c) && nextSpecial[i]! >= i + sec.raw.length) continue; // raw only: below
      const r = resuming
        ? matchAt(text, i, sec.cps, work, resumePos[s], resumeK[s])
        : matchAt(text, i, sec.cps, work);
      resumeAt[s] = -1;
      if (r.end === EXHAUSTED) {
        if (r.reach - i >= MIN_KNOWN_LENGTH) found.push([i, r.reach]);
        skipUntil[s] = Math.max(r.reach, i + 1);
        if (renewed) {
          exhaustedAt = r.reach;
          break outer;
        }
        renewed = true;
        work.left = budget;
        continue;
      }
      if (r.end >= 0) {
        found.push([i, r.end]);
        skipUntil[s] = all ? i + 1 : r.end;
      } else if (r.end === PARTIAL) {
        partial(i, r.depth);
        // From here on this secret's text is held (stream) or masked (tail, deep enough): not tried again.
        if (mode === "stream" || (mode === "tail" && r.depth >= TAIL_MIN)) skipUntil[s] = n;
      } else if (r.rawFail && r.rawFail.k > 0 && !sec.astral) {
        // A raw path failed after k characters: KMP says where the next possible start is, and with how much of
        // the secret already matched (the scan stays linear on repeated prefixes).
        const border = sec.fail[r.rawFail.k - 1]!;
        const next = i + (r.rawFail.k - border);
        skipUntil[s] = next;
        if (border > 0) {
          resumeAt[s] = next;
          resumePos[s] = r.rawFail.pos;
          resumeK[s] = border;
        }
      }
    }
  }
  if (exhaustedAt >= 0) found.push([exhaustedAt, n]);
  // Raw matches: every complete one, and one the text ends inside (the longest such suffix, by KMP).
  for (const sec of m.secrets) {
    const l = sec.raw;
    if (!all)
      for (let at = text.indexOf(l); at !== -1; at = text.indexOf(l, at + l.length))
        found.push([at, at + l.length]);
    else {
      // Every occurrence, overlapping ones too, in one KMP pass (linear); a run of overlapping ones is one range.
      let from = -1;
      let to = -1;
      eachOccurrence(text, l, sec.fail, (at) => {
        if (from >= 0 && at <= to) to = at + l.length;
        else {
          if (from >= 0) found.push([from, to]);
          from = at;
          to = at + l.length;
        }
      });
      if (from >= 0) found.push([from, to]);
    }
    let q = 0;
    for (let k = Math.max(0, n - l.length + 1); k < n; k++) {
      const ch = text.charCodeAt(k);
      scanStats.tail++;
      while (q > 0 && l.charCodeAt(q) !== ch) {
        scanStats.tail++;
        q = sec.fail[q - 1]!;
      }
      if (l.charCodeAt(q) === ch) q++;
      if (q === l.length) q = sec.fail[q - 1]!;
    }
    if (q > 0) partial(n - q, q);
  }
  // Base64 and hex: in the text with line breaks, spaces and `\n`-style escapes taken out (base64 wrapped at 76
  // columns, PEM/MIME, CRLF or LF, a stringified PEM), hex also in any mix of cases.
  // (One transport layer decoded first: `scan`.)
  {
    const view = stripped(text);
    const lower = view.v.replace(/[A-F]/g, (c) => c.toLowerCase());
    const vn = view.v.length;
    const origin = (k: number) => (k < vn ? view.start[k]! : n);
    const find = (hay: string, l: string, fail: Int32Array, ratio: number) => {
      // Non-overlapping occurrences (one inside another adds nothing: it is masked with it). A match ends where its
      // last character ends (round 27: not at the next one — the line break after a token stays).
      const starts: number[] = [];
      if (!all) for (let at = hay.indexOf(l); at !== -1; at = hay.indexOf(l, at + l.length)) starts.push(at);
      else eachOccurrence(hay, l, fail, (at) => starts.push(at));
      for (const at of starts) {
        // The core plus the few characters around it that mix its bits with its neighbours' (base64 edges,
        // padding): up to 3 on each side, of the encoding's own alphabet.
        let a = at;
        let b = at + l.length;
        // Only characters right next to it in the text itself (not across a space or a line break taken out).
        for (
          let k = 0;
          k < 3 && a > 0 && B64_EDGE.test(hay[a - 1]!) && view.end[a - 1] === view.start[a];
          k++
        )
          a--;
        for (let k = 0; k < 3 && b < vn && B64_EDGE.test(hay[b]!) && view.start[b] === view.end[b - 1]; k++)
          b++;
        found.push([origin(a), view.end[b - 1]!]);
      }
      // The text ends inside this pattern? The longest suffix that is a prefix of it, in one KMP pass (linear).
      let q = 0;
      for (let k = Math.max(0, vn - l.length + 1); k < vn; k++) {
        const c = hay.charCodeAt(k);
        scanStats.encodedTail++;
        while (q > 0 && l.charCodeAt(q) !== c) {
          scanStats.encodedTail++;
          q = fail[q - 1]!;
        }
        if (l.charCodeAt(q) === c) q++;
        if (q === l.length) q = fail[q - 1]!; // a whole occurrence: found above
      }
      if (q === 0) return;
      const i = origin(vn - q);
      const depth = Math.floor(q * ratio);
      if (i < partialAt) {
        partialAt = i;
        partialDepth = depth;
      } else if (i === partialAt) partialDepth = Math.max(partialDepth, depth);
      if (depth >= TAIL_MIN && i < deepPartialAt) deepPartialAt = i;
    };
    m.literals.forEach((l, k) => find(view.v, l, m.literalFail[k]!, 3 / 4));
    m.hexes.forEach((h, k) => find(lower, h, m.hexFail[k]!, 1 / 2));
  }
  if (ctl) {
    ctl.acc.used = (renewed ? budget : 0) + budget - work.left;
    ctl.acc.renewed = renewed;
  }
  return { ranges: merge(found), partialAt, partialDepth, deepPartialAt };
}

/**
 * A decoded or stripped view of a text: for each of its characters, where it starts and ends in the text; and
 * where an escape the text ends inside starts (left out of the view).
 */
type View = { v: string; start: Int32Array; end: Int32Array; incompleteAt?: number };

class ViewBuilder {
  v = "";
  private readonly s: Int32Array;
  private readonly e: Int32Array;
  private n = 0;
  constructor(size: number) {
    this.s = new Int32Array(size);
    this.e = new Int32Array(size);
  }
  /** Appends `chars` standing for text[from, to) (each character gets the whole span). */
  add(chars: string, from: number, to: number): void {
    for (let k = 0; k < chars.length; k++) {
      this.s[this.n] = from;
      this.e[this.n++] = to;
    }
    this.v += chars;
  }
  /** Appends text[from, to) as it is. */
  slice(text: string, from: number, to: number): void {
    if (to <= from) return;
    for (let k = from; k < to; k++) {
      this.s[this.n] = k;
      this.e[this.n++] = k + 1;
    }
    this.v += text.slice(from, to);
  }
  done(incompleteAt?: number): View {
    return {
      v: this.v,
      start: this.s.subarray(0, this.n),
      end: this.e.subarray(0, this.n),
      ...(incompleteAt === undefined ? {} : { incompleteAt }),
    };
  }
}

/** UTF-8 sequence length from its first byte (0: not a valid first byte). */
const utf8Len = (b: number) =>
  b < 0x80 ? 1 : b >= 0xc2 && b <= 0xdf ? 2 : b >= 0xe0 && b <= 0xef ? 3 : b >= 0xf0 && b <= 0xf4 ? 4 : 0;

/** One layer of percent-encoding decoded (UTF-8 sequences whole); everything else as it is. */
function percentDecoded(text: string): View {
  const n = text.length;
  const out = new ViewBuilder(n);
  const byteAt = (k: number) =>
    text.charCodeAt(k) === 37 && HEX(text.charCodeAt(k + 1)) && HEX(text.charCodeAt(k + 2))
      ? hexVal(text.charCodeAt(k + 1)) * 16 + hexVal(text.charCodeAt(k + 2))
      : -1;
  for (let k = 0; k < n;) {
    if (text.charCodeAt(k) === 37) {
      // The text ends inside `%X` (or inside a multi-byte sequence): held, not decoded.
      if (k + 2 >= n && (k + 1 >= n || HEX(text.charCodeAt(k + 1)))) return out.done(k);
      const b = byteAt(k);
      const len = b < 0 ? 0 : utf8Len(b);
      if (len) {
        const bytes = [b];
        let j = k + 3;
        while (bytes.length < len && byteAt(j) >= 0x80 && byteAt(j) < 0xc0) {
          bytes.push(byteAt(j));
          j += 3;
        }
        if (bytes.length < len && j >= n - 2 && (j >= n || text.charCodeAt(j) === 37)) return out.done(k);
        if (bytes.length === len) {
          out.add(Buffer.from(bytes).toString("utf8"), k, j);
          k = j;
          continue;
        }
      }
    }
    out.add(text[k]!, k, k + 1);
    k++;
  }
  return out.done();
}

const JSON_SIMPLE: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  "'": "'",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/** One layer of JSON/JS string escapes decoded (`\uXXXX` with surrogate pairs, `\xHH`, `\"`, `\n`, …). */
function escapeDecoded(text: string): View {
  const n = text.length;
  const out = new ViewBuilder(n);
  const hexRun = (at: number, len: number) => {
    for (let d = 0; d < len; d++) if (!HEX(text.charCodeAt(at + d))) return -1;
    return parseInt(text.slice(at, at + len), 16);
  };
  for (let k = 0; k < n;) {
    if (text.charCodeAt(k) === 92) {
      const x = text[k + 1];
      // The text ends inside an escape (`\`, `\u00`, `\x4`): held, not decoded.
      if (x === undefined) return out.done(k);
      if ((x === "u" && k + 6 > n) || (x === "x" && k + 4 > n)) {
        const digits = text.slice(k + 2);
        if (/^[0-9a-fA-F]*$/.test(digits)) return out.done(k);
      }
      if (x === "u") {
        const v = hexRun(k + 2, 4);
        if (v >= 0) {
          out.add(String.fromCharCode(v), k, k + 6);
          k += 6;
          continue;
        }
      } else if (x === "x") {
        const v = hexRun(k + 2, 2);
        if (v >= 0) {
          out.add(String.fromCharCode(v), k, k + 4);
          k += 4;
          continue;
        }
      } else if (x in JSON_SIMPLE) {
        out.add(JSON_SIMPLE[x]!, k, k + 2);
        k += 2;
        continue;
      }
    }
    out.add(text[k]!, k, k + 1);
    k++;
  }
  return out.done();
}

/** The text without whitespace and `\n` `\r` `\t` escapes (any backslash run), with each character's offset. */
function stripped(text: string): View {
  const out = new ViewBuilder(text.length);
  let from = 0;
  const flush = (to: number) => out.slice(text, from, to);
  for (let k = 0; k < text.length;) {
    const c = text.charCodeAt(k);
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      flush(k);
      from = ++k;
    } else if (c === 92) {
      let e = k;
      while (e < text.length && text.charCodeAt(e) === 92) e++;
      const x = text.charCodeAt(e);
      if (x === 110 || x === 114 || x === 116) {
        flush(k);
        from = k = e + 1;
      } else k = e;
    } else k++;
  }
  flush(text.length);
  return out.done();
}

/**
 * #297 (PR #346 r6): a text as it is really written — SQLite stores, and every UTF-8 output sends, each lone surrogate
 * as U+FFFD (the replacement character). One code unit for one: a range found in it is the same range of the text.
 */
export function wellFormed(text: string): string {
  return /[\uD800-\uDFFF]/.test(text)
    ? text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD")
    : text;
}

/** Ranges sorted and merged (overlapping or touching ones as one). */
export function mergeRanges(ranges: readonly [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function apply(text: string, ranges: [number, number][], upTo: number): string {
  let out = "";
  let at = 0;
  for (const [a, b] of ranges) {
    if (b > upTo) break;
    out += text.slice(at, a) + KNOWN_PLACEHOLDER;
    at = b;
  }
  return out + text.slice(at, upTo);
}

/**
 * #297 ㉯: rounds of masking a masked text again — a mask can complete another known value with what is around it
 * (`a[숨김]b` registered too). It ends when a round changes nothing; past this many, the whole text is the mask.
 */
export const SETTLE_ROUNDS = 16;

/** `text` with `first` (its masks) applied, then masked again while that changes it (`SETTLE_ROUNDS`). */
function settled(text: string, first: [number, number][], opts: { tail?: boolean; registry?: KnownSecrets }) {
  let cur = apply(text, first, text.length);
  for (let round = 0; round < SETTLE_ROUNDS; round++) {
    const r = knownMasks(cur, opts);
    if (!r.length) return cur;
    cur = apply(cur, r, cur.length);
  }
  // PR #346 r6: the cap's own text checked too — none at all when even it would be one.
  if (!knownMasks(cur, opts).length) return cur;
  return knownMasks(KNOWN_PLACEHOLDER, opts).length ? "" : KNOWN_PLACEHOLDER;
}

/**
 * Masks every known secret in a finished text. With `tail` (the default), a match the text ends inside that already
 * holds `TAIL_MIN` characters of a secret is masked too (a cut-off secret is still a leak). The masked text is checked
 * again until no known value is left in it (#297 ㉯).
 */
export function scrubKnown(text: string, opts: { tail?: boolean; registry?: KnownSecrets } = {}): string {
  const wf = wellFormed(text);
  if (wf === text) {
    const r = knownMasks(text, opts);
    return r.length ? settled(text, r, opts) : text;
  }
  // #297 (PR #346 r6): a lone surrogate is written as U+FFFD (`wellFormed`) — the text checked, and masked, in the form
  // it is stored and sent in too (unchanged, it goes as it is: written, it is that form).
  const r = mergeRanges([...knownMasks(text, opts), ...knownMasks(wf, opts)]);
  return r.length ? settled(wf, r, opts) : text;
}

/**
 * `scrubKnown` for a header value or a URL: the marker percent-encoded, so the result stays ASCII — checked again as
 * it is written (the encoded marker is longer: only the round cap ends a text that keeps changing, and then the result
 * is the encoded marker alone — or nothing, when that itself is a known value).
 */
export function scrubKnownAscii(
  text: string,
  opts: { tail?: boolean; registry?: KnownSecrets } = {},
): string {
  const ascii = (t: string) => t.split(KNOWN_PLACEHOLDER).join(encodeURIComponent(KNOWN_PLACEHOLDER));
  let r = knownMasks(text, opts);
  if (!r.length) return text;
  let cur = text;
  for (let round = 0; round <= SETTLE_ROUNDS; round++) {
    cur = ascii(apply(cur, r, cur.length));
    r = knownMasks(cur, opts);
    if (!r.length) return cur;
  }
  // PR #346 r6: the cap (the encoded marker alone) checked as it is written too — "" when even it would be a known
  // value: the caller leaves that output out (a header removed).
  const cap = encodeURIComponent(KNOWN_PLACEHOLDER);
  return knownMasks(cap, opts).length ? "" : cap;
}

/** The ranges `scrubKnown` masks (sorted, merged; a cut-off secret at the end runs to the end). */
export function knownMasks(
  text: string,
  /**
   * `all` (#273, a meeting's words masked window by window): the union of every occurrence, overlapping ones
   * included, instead of each search starting after the occurrence before. A text masked in windows — each overlapping
   * the one before by at least the longest value — is then never less masked than the whole text at once: an
   * occurrence the whole-text scan masks lies whole inside one window, where it is found whatever else is found
   * around it. (`knownMasksFrom`, the incremental scan of a text that only grows, has no such option: it scans the
   * whole text it is given, from its start, so it needs none.)
   */
  opts: { tail?: boolean; registry?: KnownSecrets; all?: boolean } = {},
): [number, number][] {
  const m = (opts.registry ?? knownSecrets).matcher();
  if (!m || !text) return [];
  const tail = opts.tail ?? true;
  return masksOf(scan(text, m, tail ? "tail" : "plain", undefined, opts.all ?? false), tail, text.length);
}

function masksOf(s: Scan, tail: boolean, n: number): [number, number][] {
  if (!s.ranges.length && s.partialAt === Infinity) return [];
  if (tail && s.deepPartialAt !== Infinity) {
    // Everything from the earliest cut-off secret that holds enough of it goes (a complete match it overlaps too).
    let from = s.deepPartialAt;
    for (const [a, b] of s.ranges) if (a < from && b > from) from = a;
    return [...s.ranges.filter(([, b]) => b <= from), [from, n]];
  }
  return s.ranges;
}

/**
 * What an incremental scan keeps of a text it scanned (#155): enough to scan the same text grown at its end by
 * looking only at the new part and a little before it. Only kept for a text where nothing was found (`clean`).
 */
export type ScanState = {
  registry: KnownSecrets;
  gen: number;
  tail: boolean;
  text: string;
  /** Nothing to mask, and no pass ran out of work. */
  clean: boolean;
  /** Earliest start of a match the text ends inside (Infinity: none) — any pass, any encoding. */
  partialAt: number;
  /** Work each pass took over the whole text (an upper bound once grown incrementally). */
  work: Passes;
  /** Length of each view of the whole text (a lower bound once grown incrementally); views it has. */
  vlen: { pct: number; esc: number };
  views: { pct: boolean; esc: boolean };
};

/**
 * How far back from its end a text must hold no backslash and no percent sequence for a scan of it grown to start
 * late: further than any decision of a view looks ahead (a percent-encoded 4-byte character is 12 characters,
 * `\uXXXX` 6, a `\n` strip one past its backslash run). A "%" not followed by two hex digits is decided (it stays
 * a "%"), unless the text ends before they could come.
 */
const UNSTABLE_TAIL = 16;
function stableTail(text: string): boolean {
  const t = text.slice(-UNSTABLE_TAIL);
  return !t.includes("\\") && !/%[0-9A-Fa-f]{2}/.test(t) && !/%[0-9A-Fa-f]?$/.test(t);
}

/** How far back from a held match the scan of a grown text may look for its starting point (else: full scan). */
const RESCAN_BACK = 4096;
const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 13;

/**
 * `knownMasks(text)` for a text that may be `prev.text` grown at its end — the same result, scanning only the new
 * part and what lies just before it (#155: a run's reply grows between saves; scanning it whole at each save is
 * quadratic). Exact, by these facts of the matcher, for a previous text where nothing was found (`clean`) and whose
 * end is stable (`stableTail`):
 *
 * - every view of the previous text (percent- and escape-decoded, and the stripped view base64 and hex are found
 *   in, of the text and of each decoded view) is the start of the same view of the grown text. Only a decision
 *   that looks past the end could change: a backslash run (a `\n` strip, an escape), a `%` sequence, an escape
 *   decoding to a backslash — none is within `UNSTABLE_TAIL` characters of a stable end (#159 review 2: a trailing
 *   "\\\\" became a `\n` strip once "n" came, and a base64 match from before the held point went through it);
 * - every search is forward from its start, in the text and in each view: a start whose search touched the end
 *   reported a match the text ends inside, so every start before `partialAt` failed on what was already there, and
 *   fails the same way now (raw, encoded, base64/hex, KMP shifts);
 * - the rescan starts right after a whitespace character at or before `partialAt` (or at the start): no escape,
 *   percent sequence or `\n` strip spans whitespace, and a base64 match's edge never crosses it, so every view of
 *   the rest is the same as that part of the whole text's view;
 * - the work budget: the rescan gets what the whole scan would have left after the earlier starts (at most the
 *   previous text's work), and must not run out of it — else, and whenever anything above does not hold, the
 *   whole text is scanned as before.
 */
export function knownMasksFrom(
  text: string,
  prev: ScanState | undefined,
  registry: KnownSecrets,
  tail: boolean,
): { masks: [number, number][]; state: ScanState | undefined } {
  const m = registry.matcher();
  if (!m || !text) return { masks: [], state: undefined };
  const mode: ScanMode = tail ? "tail" : "plain";
  const n = text.length;
  const state = (r: Scan, ctl: ScanCtl, masks: [number, number][], extra: Partial<ScanState>): ScanState => ({
    registry,
    gen: registry.generation,
    tail,
    text,
    clean: !masks.length && !r.ranges.length && !ctl.renewed,
    partialAt: r.partialAt,
    work: ctl.used,
    vlen: ctl.vlen,
    views: { pct: text.includes("%"), esc: text.includes("\\") },
    ...extra,
  });
  if (
    prev &&
    prev.clean &&
    prev.registry === registry &&
    prev.gen === registry.generation &&
    prev.tail === tail &&
    n >= prev.text.length &&
    text.startsWith(prev.text)
  ) {
    const old = prev.text.length;
    // The same text: the same (empty) result.
    if (n === old) return { masks: [], state: prev };
    // A stable end only (#159 review 2): no backslash or percent sequence near it (`stableTail`) — else what comes
    // next may still change how the end reads (a backslash run that becomes a `\n` strip, `%5`, `\u00`, a percent
    // sequence decoding to a backslash), and so a view of the earlier text: the whole text is scanned.
    const held = stableTail(prev.text) ? Math.min(prev.partialAt, old) : -1;
    // Right after the last whitespace before the earliest held match (or the very start).
    let w0 = -1;
    for (let k = held - 1; held >= 0 && k >= Math.max(0, held - RESCAN_BACK); k--)
      if (isSpace(text.charCodeAt(k))) {
        w0 = k + 1;
        break;
      }
    if (w0 < 0 && held >= 0 && held <= RESCAN_BACK) w0 = 0;
    if (w0 >= 0) {
      const sub = text.slice(w0);
      const delta = text.slice(old);
      const views = {
        pct: prev.views.pct || delta.includes("%"),
        esc: prev.views.esc || delta.includes("\\"),
      };
      // A view the previous text did not have is its text unchanged there (its work: the raw pass's).
      const before = (pass: "pct" | "esc") =>
        prev.views[pass]
          ? { work: prev.work[pass], len: prev.vlen[pass] }
          : { work: prev.work.raw, len: old };
      // What the whole scan of each pass would have left for the starts from w0 on (a lower bound).
      const left = (pass: "pct" | "esc", subLen: number) => {
        const b = before(pass);
        return 64 * (Math.max(0, b.len - (old - w0)) + subLen) + 65_536 - b.work;
      };
      // View lengths are not known before the views are built: the budget uses the rest's own length (each view
      // character stands for at least one character, so a view is never longer than its text).
      const pctView = views.pct ? percentDecoded(sub).v.length : 0;
      const escView = views.esc ? escapeDecoded(sub).v.length : 0;
      const budget = {
        raw: 64 * n + 65_536 - prev.work.raw,
        pct: left("pct", pctView),
        esc: left("esc", escView),
      };
      if (budget.raw > 0 && (!views.pct || budget.pct > 0) && (!views.esc || budget.esc > 0)) {
        const ctl: ScanCtl = { ...newCtl(), budget, views };
        const r = scan(sub, m, mode, ctl);
        if (!ctl.renewed) {
          const masks = masksOf(r, tail, sub.length).map(([a, b]): [number, number] => [a + w0, b + w0]);
          const grow = (pass: "pct" | "esc") => {
            const b = before(pass);
            return Math.max(0, b.len - (old - w0)) + ctl.vlen[pass];
          };
          return {
            masks,
            state: state(r, ctl, masks, {
              partialAt: r.partialAt === Infinity ? Infinity : r.partialAt + w0,
              work: {
                raw: prev.work.raw + ctl.used.raw,
                pct: (views.pct ? before("pct").work : 0) + ctl.used.pct,
                esc: (views.esc ? before("esc").work : 0) + ctl.used.esc,
              },
              vlen: { pct: views.pct ? grow("pct") : 0, esc: views.esc ? grow("esc") : 0 },
              views,
            }),
          };
        }
      }
    }
  }
  const ctl = newCtl();
  const r = scan(text, m, mode, ctl);
  const masks = masksOf(r, tail, n);
  return { masks, state: state(r, ctl, masks, {}) };
}

/** Each text's piece of `joined` with `masks` applied: the marker where a mask starts, in the piece it starts in. */
function piecesOf(texts: string[], joined: string, masks: [number, number][]): string[] {
  if (!masks.length) return texts;
  const out: string[] = [];
  let o = 0;
  for (const t of texts) {
    const end = o + t.length;
    let piece = "";
    let at = o;
    for (const [a, b] of masks) {
      if (b <= o || a >= end) continue;
      const from = Math.max(a, o);
      piece += joined.slice(at, from) + (a >= o ? KNOWN_PLACEHOLDER : "");
      at = Math.min(b, end);
    }
    out.push(piece + joined.slice(at, end));
    o = end;
  }
  return out;
}

/**
 * #362 C15 (design v5 2.0): texts read one after another with `masks` (of their joined text) applied — then masked
 * again while that changes their joined text, by `settled`'s rule: a mask can complete another value with what is
 * around it, in its piece or across pieces (`a[숨김]b` registered too). Past `SETTLE_ROUNDS` rounds, `settled`'s cap
 * in pieces: the first one the mask (or nothing, when even that is a value), the others empty. So the result, masked
 * again, is itself.
 */
function settledPieces(
  texts: string[],
  joined: string,
  masks: [number, number][],
  opts: { registry?: KnownSecrets },
): string[] {
  if (!masks.length) return texts;
  let cur = piecesOf(texts, joined, masks);
  for (let round = 0; round < SETTLE_ROUNDS; round++) {
    const again = cur.join("");
    const r = knownMasks(again, opts);
    if (!r.length) return cur;
    cur = piecesOf(cur, again, r);
  }
  if (!knownMasks(cur.join(""), opts).length) return cur;
  const cap = knownMasks(KNOWN_PLACEHOLDER, opts).length ? "" : KNOWN_PLACEHOLDER;
  return cur.map((_, k) => (k ? "" : cap));
}

/**
 * Texts that are read one after another (the text parts of a message, around its tool calls) scrubbed as one
 * text (round 26): a secret split across them is found, and masked in each piece it touches — the marker goes
 * where it starts; masked again while that changes them (#362 C15, `settledPieces`).
 */
export function scrubJoined(texts: string[], opts: { registry?: KnownSecrets } = {}): string[] {
  if (texts.length < 2) return texts.map((t) => scrubKnown(t, opts));
  const joined = texts.join("");
  return settledPieces(texts, joined, knownMasks(joined, opts), opts);
}

/**
 * JSON text of a value whose JSON says all a scrub looks at — or undefined (never cached): numbers that are not
 * finite or are -0 (`Infinity` and `null` are both `null`: round 1 of #159), `undefined`, functions, symbols,
 * bigints, objects that are not plain (a `Date`, a class), sparse arrays, cycles and very deep values.
 */
function losslessJson(v: unknown): string | undefined {
  const ok = (x: unknown, depth: number): boolean => {
    if (x === null || typeof x === "string" || typeof x === "boolean") return true;
    if (typeof x === "number") return Number.isFinite(x) && !Object.is(x, -0);
    if (typeof x !== "object" || depth > 64) return false;
    if (Array.isArray(x)) {
      for (let k = 0; k < x.length; k++) if (!(k in x) || !ok(x[k], depth + 1)) return false;
      return Object.keys(x).length === x.length;
    }
    const proto = Object.getPrototypeOf(x) as unknown;
    if (proto !== Object.prototype && proto !== null) return false;
    if (Object.getOwnPropertySymbols(x).length) return false;
    for (const k of Object.keys(x)) if (!ok((x as Record<string, unknown>)[k], depth + 1)) return false;
    return true;
  };
  return ok(v, 0) ? JSON.stringify(v) : undefined;
}

/**
 * What `scrubParts` found for the parts of one message being written again and again (#155: a run saves its reply
 * at every tool event — scrubbing all of it each time made a run with n tool calls cost n² scans). Results are
 * exactly what `scrubParts` gives without it (a random test compares them save after save):
 *
 * - a part whose content was scrubbed before is not scanned again — keyed by its JSON text, only when that text
 *   says everything the scrub looks at (`losslessJson`), never by object identity (the run manager appends to its
 *   last text part in place);
 * - a text or reasoning part that grew at its end, and the joined text of those parts, are scanned only from a
 *   little before where they grew (`knownMasksFrom`);
 * - all of it valid for one registry generation only: once a value is registered or removed, the next save scrubs
 *   everything again, as without a cache.
 *
 * Only what the latest save used is kept (memory: about one copy of the message).
 */
export class PartsScrubCache {
  private registry: KnownSecrets | undefined;
  private gen = -1;
  /** Part JSON → null (scrubbing leaves it as it is) or the scrubbed part's JSON. */
  private parts = new Map<string, string | null>();
  private nextParts = new Map<string, string | null>();
  /** Per part index: the scan state of its text (text and reasoning parts). */
  private textScans = new Map<number, ScanState>();
  /** Per part type: the joined pass's texts, their joined text, and its scan state. */
  private joined = new Map<string, { texts: string[]; joined: string; scan: ScanState | undefined }>();
  /**
   * #297: texts checked whole as they are written (the parts' JSON text, the search text) — per name, a prefix of the
   * last one that ends at a stable point, and its scan state: the next one is scanned from just before where it grew.
   */
  private finals = new Map<string, { text: string; state: ScanState }>();

  /** Whether object keys are scrubbed too (`scrubKnownDeep`'s `keys`) — the parts remembered are for one of the two. */
  private keys = true;

  /** Starts one `scrubParts` call: everything is forgotten when the registry changed since the last one. */
  begin(registry: KnownSecrets, keys = true): void {
    this.reset(registry);
    if (keys !== this.keys) {
      this.keys = keys;
      this.parts.clear();
    }
    this.nextParts = new Map();
  }

  private reset(registry: KnownSecrets): void {
    if (registry !== this.registry || registry.generation !== this.gen) {
      this.registry = registry;
      this.gen = registry.generation;
      this.parts.clear();
      this.textScans.clear();
      this.joined.clear();
      this.finals.clear();
    }
  }

  /**
   * #297: the masks of `text` as `knownMasks(text, { tail })` finds them (the same ranges — `knownMasksFrom`'s
   * contract), scanning only from just before where it grew since the last text checked under `name`. Kept for the next
   * one: the longest prefix of this text whose end is stable (`stableTail`), at most `RESCAN_BACK` before its end — a
   * text written again with its end changed (a JSON text's closing brackets after a grown text part, a part added)
   * still starts with it. Only for a text where nothing was found (the state of one with a hit is not kept).
   * `fixedTail` (#362 design v4 2.4): that many characters at its end are not part of the prefix either — a text that
   * grows before a fixed end (a message as the API sends it: its fields after its parts). 0: none.
   */
  grownMasks(
    name: string,
    text: string,
    registry: KnownSecrets,
    tail: boolean,
    fixedTail = 0,
  ): [number, number][] {
    this.reset(registry);
    const prev = this.finals.get(name);
    // Not the closing brackets and quotes at its end: they move when the text before them grows (a JSON array's `]`
    // becomes `,{…}]`, a grown last string's `"}]` moves on).
    let cut = Math.max(0, text.length - fixedTail);
    while (cut > 0 && /["\]}]/.test(text[cut - 1]!)) cut--;
    const floor = Math.max(0, cut - RESCAN_BACK);
    while (cut > floor && !stableTail(text.slice(0, cut))) cut--;
    let base: ScanState | undefined;
    if (cut > 0 && stableTail(text.slice(0, cut))) {
      const anchor = text.slice(0, cut);
      const r = knownMasksFrom(
        anchor,
        prev && anchor.startsWith(prev.text) ? prev.state : undefined,
        registry,
        tail,
      );
      if (r.masks.length || !r.state) this.finals.delete(name);
      else {
        base = r.state;
        this.finals.set(name, { text: anchor, state: r.state });
      }
    } else this.finals.delete(name);
    return knownMasksFrom(text, base, registry, tail).masks;
  }

  end(): void {
    this.parts = this.nextParts;
    this.nextParts = new Map();
  }

  part<P>(p: P, k: number, scrub: (p: P) => P): P {
    const key = losslessJson(p);
    if (key === undefined) {
      this.textScans.delete(k);
      return scrub(p);
    }
    // (null is a hit too: `has`, not `??`)
    const hit = this.parts.has(key) ? this.parts.get(key) : this.nextParts.get(key);
    if (hit !== undefined) {
      this.nextParts.set(key, hit);
      // A fresh object each time: nothing handed out is shared with a later save.
      return hit === null ? p : (JSON.parse(hit) as P);
    }
    const q = p as { type?: unknown; text?: unknown };
    let r: P;
    if ((q.type === "text" || q.type === "reasoning") && typeof q.text === "string") {
      const { text, ...rest } = q;
      const restOut = scrubKnownDeep(rest, { registry: this.registry!, keys: this.keys });
      const { masks, state } = knownMasksFrom(text, this.textScans.get(k), this.registry!, false);
      if (state) this.textScans.set(k, state);
      else this.textScans.delete(k);
      // Masked again while that changes it (#297 ㉯) — as `scrubKnown` does without the cache.
      const textOut = masks.length ? settled(text, masks, { registry: this.registry!, tail: false }) : text;
      r = restOut === rest && textOut === text ? p : ({ ...restOut, text: textOut } as P);
    } else {
      this.textScans.delete(k);
      r = scrub(p);
    }
    const out = r === p ? null : losslessJson(r);
    if (out !== undefined) this.nextParts.set(key, out);
    return r;
  }

  texts(type: string, texts: string[]): string[] {
    const registry = this.registry!;
    const prev = this.joined.get(type);
    // Grown at its end only (earlier texts the same, the last one longer, more after it): the joined text too.
    let joined: string | undefined;
    if (prev && texts.length >= prev.texts.length && prev.texts.length) {
      const last = prev.texts.length - 1;
      let same = texts[last]!.startsWith(prev.texts[last]!);
      for (let j = 0; same && j < last; j++) same = texts[j] === prev.texts[j];
      if (same)
        joined = prev.joined + texts[last]!.slice(prev.texts[last]!.length) + texts.slice(last + 1).join("");
    }
    joined ??= texts.join("");
    const { masks, state } = knownMasksFrom(
      joined,
      joined.length >= (prev?.joined.length ?? 0) ? prev?.scan : undefined,
      registry,
      true,
    );
    this.joined.set(type, { texts: [...texts], joined, scan: state });
    // Its first round from where it grew; the rounds after it (only when it masked something) whole, as without it.
    return settledPieces(texts, joined, masks, { registry });
  }
}

/**
 * A message's parts: every value scrubbed on its own, then the text parts — and, separately, the reasoning parts —
 * as one text each (`scrubJoined`). With `cache` (a message saved again and again, #155): only what changed since
 * its last save under the same registry generation is scanned.
 */
export function scrubParts<P>(
  parts: P[],
  opts: { registry?: KnownSecrets; cache?: PartsScrubCache; keys?: boolean } = {},
): P[] {
  const { cache, ...rest } = opts;
  if (!cache) return scrubPartsWith(parts, rest);
  cache.begin(rest.registry ?? knownSecrets, rest.keys !== false);
  try {
    return scrubPartsWith(parts, rest, cache);
  } finally {
    cache.end();
  }
}

function scrubPartsWith<P>(
  parts: P[],
  opts: { registry?: KnownSecrets; keys?: boolean },
  cache?: PartsScrubCache,
): P[] {
  if (!(opts.registry ?? knownSecrets).matcher()) return parts;
  // Every value on its own — but a text or reasoning part's text only for complete matches: whether its end is a
  // cut-off secret is judged on the joined text (round 27: a part ending in a secret's first letters stays).
  let changedAny = false;
  const one = (p: P): P => {
    const q = p as { type?: unknown; text?: unknown };
    if ((q.type === "text" || q.type === "reasoning") && typeof q.text === "string") {
      const { text, ...rest } = q;
      const restOut = scrubKnownDeep(rest, opts);
      const textOut = scrubKnown(text, {
        ...(opts.registry ? { registry: opts.registry } : {}),
        tail: false,
      });
      return restOut === rest && textOut === text ? p : ({ ...restOut, text: textOut } as P);
    }
    return scrubKnownDeep(p, opts);
  };
  const deep = parts.map((p, k) => {
    const r = cache ? cache.part(p, k, one) : one(p);
    if (r !== p) changedAny = true;
    return r;
  });
  let out = changedAny ? deep : parts;
  for (const type of ["text", "reasoning"]) {
    const idx = out.flatMap((p, k) =>
      (p as { type?: unknown; text?: unknown }).type === type &&
      typeof (p as { text?: unknown }).text === "string"
        ? [k]
        : [],
    );
    if (!idx.length) continue;
    const texts = idx.map((k) => (out[k] as { text: string }).text);
    const next = cache ? cache.texts(type, texts) : scrubJoined(texts, opts);
    if (next.every((t, j) => t === texts[j])) continue;
    out = out === parts || out === deep ? [...out] : out;
    idx.forEach((k, j) => (out[k] = { ...(out[k] as object), text: next[j] } as P));
  }
  return out;
}

/** Strings up to this long are looked at together (`unmasked`): a longer one costs about its own scan anyway. */
const TOGETHER_CHARS = 256;

/**
 * Whether `text` may be looked at together with others: nothing in it can start an encoded form or a decoded view and
 * no surrogate (`wellFormed`), so a known value is in it only as it is or in base64 or hex — found wherever the text
 * stands — and its own scan could not run out of its budget (`scanCore`: at most `n - i + 1` steps for each value that
 * starts with the character at `i`), which would mask it for that alone.
 */
function together(text: string, m: Compiled): boolean {
  const n = text.length;
  if (n > TOGETHER_CHARS) return false;
  let steps = 0;
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    if (isSpecial(c) || (c >= 0xd800 && c <= 0xdfff)) return false;
    steps += (m.byFirst.get(c)?.length ?? 0) * (n - i + 1);
  }
  return steps <= 65_536;
}

/**
 * The strings of `value` that `scrubKnown` (full matches only, `tail: false`) surely leaves as they are (#769): every
 * different short one in a single scan, NUL between two, instead of a scan each — the places of a file's thousands of
 * lines cost one. Whatever is in one of them is in the whole at the same place, so a string no range touches holds
 * nothing; one a range does touch — also by what only the joining made — is not in the answer and is scrubbed on its own.
 */
function unmasked(value: unknown, m: Compiled, opts: { registry?: KnownSecrets; keys?: boolean }) {
  const texts = new Set<string>();
  const collect = (v: unknown, depth: number): void => {
    if (typeof v === "string") texts.add(v);
    else if (typeof v === "number" || typeof v === "bigint") texts.add(String(v));
    else if (!v || typeof v !== "object" || depth > 64) return;
    else if (Array.isArray(v)) for (const x of v) collect(x, depth + 1);
    else
      for (const [k, x] of Object.entries(v)) {
        if (opts.keys !== false) texts.add(k);
        collect(x, depth + 1);
      }
  };
  collect(value, 0);
  for (const t of texts) if (!together(t, m)) texts.delete(t);
  const ranges = knownMasks([...texts].join("\0"), { ...opts, tail: false });
  const out = new Map<string, string>();
  let at = 0;
  let j = 0;
  for (const t of texts) {
    const end = at + t.length;
    while (j < ranges.length && ranges[j]![1] <= at) j++;
    if (j === ranges.length || ranges[j]![0] >= end) out.set(t, t);
    at = end + 1;
  }
  return out;
}

/**
 * `scrubKnown` on every string (and object key) of a JSON-like value. Returns the same value when nothing changed.
 * `keys: false` (#297, a stored structured column): object keys are left as they are — a key that holds a known value
 * is then found in the value's JSON text, and the value refused (`secrets/serialized.ts`), never stored with a key
 * rewritten.
 */
export function scrubKnownDeep<T>(
  value: T,
  opts: { tail?: boolean; registry?: KnownSecrets; numberMask?: string | null; keys?: boolean } = {},
): T {
  const m = (opts.registry ?? knownSecrets).matcher();
  if (!m) return value;
  // Full matches only: each different string once — the same one is masked the same way wherever it stands.
  const done = opts.tail === false ? unmasked(value, m, opts) : undefined;
  const scrub = (t: string): string => {
    let out = done?.get(t);
    if (out === undefined) {
      out = scrubKnown(t, opts);
      done?.set(t, out);
    }
    return out;
  };
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return scrub(v);
    // A number is compared by its canonical text (round 25: an all-digit secret returned as a JSON number). It
    // becomes the marker — or `numberMask` (null for chart and table data, which treat it as missing).
    if (typeof v === "number" || typeof v === "bigint") {
      const t = String(v);
      return scrub(t) === t ? v : opts.numberMask === undefined ? KNOWN_PLACEHOLDER : opts.numberMask;
    }
    if (!v || typeof v !== "object") return v;
    if (depth > 64) {
      // Too deep to walk: the subtree is scrubbed as its JSON text, and replaced by that text if anything was
      // found — never handed back as it was (round 26).
      let json: string;
      try {
        json = JSON.stringify(v) ?? "";
      } catch {
        return KNOWN_PLACEHOLDER;
      }
      const t = scrubKnown(json, opts);
      return t === json ? v : t;
    }
    if (Array.isArray(v)) {
      let changed = false;
      const out = v.map((x) => {
        const y = walk(x, depth + 1);
        if (y !== x) changed = true;
        return y;
      });
      return changed ? out : v;
    }
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const k2 = opts.keys === false ? k : scrub(k);
      const y = walk(x, depth + 1);
      if (k2 !== k || y !== x) changed = true;
      out[k2] = y;
    }
    return changed ? out : v;
  };
  return walk(value, 0) as T;
}

/**
 * What a stored artifact version's content becomes when a known secret survives the value-by-value scrub of its
 * JSON — one that spans keys, delimiters or several values (#53 review): the version is unreadable. Every read path
 * answers a fixed `artifact_redacted` (409) instead of content; a fork copy keeps this state; the background rescrub
 * writes it in place of the stored content. NUL characters: never the content of a real version a reader expects.
 */
export const REDACTED_CONTENT = "\u0000agentlee:artifact-redacted\u0000";
export const isRedactedContent = (content: string): boolean => content === REDACTED_CONTENT;

/**
 * An artifact version's content (round 26): canonical JSON (chart, table, document) is scrubbed value by value
 * and stays valid JSON (a masked number becomes null); any other content as text. When a secret is still in the
 * serialized result (it spans JSON syntax — #53 review), the content is `REDACTED_CONTENT`: rewriting keys, numbers or
 * tuples to mask it would break the schema the readers rely on. One matcher pass over each text: linear.
 */
export function scrubContent(content: string, opts: { registry?: KnownSecrets } = {}): string {
  if (isRedactedContent(content)) return content;
  const text = scrubKnown(content, opts);
  if (text === content) return content;
  const head = content.trimStart()[0];
  if (head === "{" || head === "[") {
    let json: string | undefined;
    try {
      // A masked number becomes null: charts skip it (the other bars keep their scale), tables show an empty cell.
      json = JSON.stringify(scrubKnownDeep(JSON.parse(content) as unknown, { ...opts, numberMask: null }));
    } catch {
      // not JSON: the text scrub stands
    }
    if (json !== undefined) return scrubKnown(json, opts) === json ? json : REDACTED_CONTENT;
  }
  return text;
}

/**
 * #300: how much of a text that may still grow at its end can go out now — `StreamScrubber`'s own rule, without its
 * `end()`: everything before the earliest start of a match the text ends inside (any depth — a short prefix of 1–7
 * characters too, raw or in any form the scan reads) and before a complete match running past it. What lies before
 * this point never becomes part of a known value, whatever comes after it; what lies after it may. `text.length`:
 * all of it.
 */
export function knownSafeEnd(text: string, registry: KnownSecrets = knownSecrets): number {
  const m = registry.matcher();
  if (!m || !text) return text.length;
  const s = scan(text, m, "stream");
  let cut = s.partialAt === Infinity ? text.length : s.partialAt;
  for (const [a, b] of s.ranges) if (a < cut && b > cut) cut = a;
  return Math.max(0, Math.min(cut, text.length));
}

/**
 * A registered value as `knownPieceAtStart` looks into it — kept while the value is registered (the cache drops only
 * values no longer registered, never a whole full cache: PR #302 r15).
 */
type PieceIndex = {
  cps: number[];
  off: Int32Array;
  at: Map<number, number[]>;
  hex: string;
  cores: string[];
  /** Every 4 characters of `hex` and `cores` hashed into a bit set (built when first needed). */
  grams?: Uint32Array;
};

const gram = (t: string, i: number) =>
  Math.imul(Math.imul(Math.imul(t.charCodeAt(i), 31) + t.charCodeAt(i + 1), 31) + t.charCodeAt(i + 2), 31) +
  t.charCodeAt(i + 3);

/** Whether every 4 characters of `t` may be in the value's hex or base64 (false: none of them holds `t`). */
function gramsMayHold(ix: PieceIndex, t: string): boolean {
  if (!ix.grams) {
    const lits = [ix.hex, ...ix.cores];
    let bits = 1024;
    while (bits < 4 * lits.reduce((a, l) => a + l.length, 0)) bits *= 2;
    const g = new Uint32Array(bits / 32);
    for (const l of lits)
      for (let i = 0; i + 4 <= l.length; i++) {
        const h = gram(l, i) & (bits - 1);
        g[h >>> 5]! |= 1 << (h & 31);
      }
    ix.grams = g;
  }
  const mask = ix.grams.length * 32 - 1;
  for (let i = 0; i + 4 <= t.length; i++) {
    const h = gram(t, i) & mask;
    if (!(ix.grams[h >>> 5]! & (1 << (h & 31)))) return false;
  }
  return true;
}
const pieceIndexes = new Map<string, PieceIndex>();

function pieceIndex(v: string): PieceIndex {
  let ix = pieceIndexes.get(v);
  if (ix) return ix;
  const cps = [...v].map((c) => c.codePointAt(0)!);
  const off = new Int32Array(cps.length + 1);
  const at = new Map<number, number[]>();
  for (const [j, cp] of cps.entries()) {
    off[j + 1] = off[j]! + (cp > 0xffff ? 2 : 1);
    const list = at.get(cp);
    if (list) list.push(j);
    else at.set(cp, [j]);
  }
  ix = { cps, off, at, hex: Buffer.from(v, "utf8").toString("hex"), cores: encodedLiterals(v) };
  pieceIndexes.set(v, ix);
  return ix;
}

/** Drops the indexes of values no longer registered (once the cache holds more than the registry). */
function prunePieceIndexes(values: readonly string[]): void {
  if (pieceIndexes.size <= values.length) return;
  const keep = new Set(values);
  for (const v of pieceIndexes.keys()) if (!keep.has(v)) pieceIndexes.delete(v);
}

/** `unitForms` of a code point with each lower-cased, kept for the code points used most recently (LRU). */
const unitCache = new Map<number, [string, string][]>();
function unitsOf(cp: number, work: Work): [string, string][] {
  let f = unitCache.get(cp);
  if (f) {
    // Least recently used out first: a hit moves to the end.
    unitCache.delete(cp);
    unitCache.set(cp, f);
    return f;
  }
  f = unitForms(cp).map((e) => [e, e.replace(/[A-Z]/g, (c) => c.toLowerCase())]);
  work.left -= 16 * f.length;
  if (unitCache.size >= 4096) unitCache.delete(unitCache.keys().next().value!);
  unitCache.set(cp, f);
  return f;
}

/**
 * Ways one code point is written that a split may fall inside (compared with the text lower-cased), as
 * `forms` reads them: raw (a surrogate pair), JSON's escape, `\uXXXX` (a pair for an astral one), `\u{…}`,
 * `\UXXXXXXXX`, `\xHH` and octal, byte escapes, percent bytes, `+` for a space; and a backslash's run doubled, a
 * percent-encoded backslash or an escaped percent (one transport layer — `scan`).
 */
function unitForms(cp: number): string[] {
  const ch = String.fromCodePoint(cp);
  const hx = (x: number, w: number) => x.toString(16).padStart(w, "0");
  const bytes = utf8(cp);
  const u = cp > 0xffff ? `\\u${hx(ch.charCodeAt(0), 4)}\\u${hx(ch.charCodeAt(1), 4)}` : `\\u${hx(cp, 4)}`;
  const out = [
    ch,
    JSON.stringify(ch).slice(1, -1),
    u,
    `\\u{${hx(cp, 1)}}`,
    `\\U${hx(cp, 8)}`,
    bytes.map((b) => `%${hx(b, 2)}`).join(""),
    bytes.map((b) => `\\x${hx(b, 2)}`).join(""),
    bytes.map((b) => `\\${b.toString(8)}`).join(""),
  ];
  if (cp < 256) out.push(`\\x${hx(cp, 2)}`, `\\${cp.toString(8)}`, `\\${cp.toString(8).padStart(3, "0")}`);
  if (cp === 32) out.push("+");
  const esc = out.filter((e) => e.startsWith("\\"));
  return [
    ...new Set([
      ...out,
      ...esc.flatMap((e) => [`\\${e}`, `%5C${e.slice(1)}`]),
      out[5]!.replace(/%/g, "\\u0025"),
    ]),
  ];
}

/** Characters a split inside one written character may leave at the text's start (`unitForms`, lower-cased). */
const inUnit = (c: number) =>
  c === 92 ||
  c === 37 ||
  c === 43 ||
  c === 123 ||
  c === 125 ||
  (c >= 48 && c <= 57) ||
  (c >= 97 && c <= 102) ||
  c === 117 ||
  c === 120 ||
  (c >= 0xdc00 && c <= 0xdfff) ||
  [110, 116, 114, 118, 34, 39, 47, 96].includes(c);

/** `knownPieceAtStart`: the confirmed masking runs it may take before it counts the text as found. */
const TRIES = 8;
/** `knownPieceAtStart`: how much of the text the matcher reads after a cut inside one written character. */
const WINDOW = 64;

/**
 * #300 (PR #302 r11–r14): whether some text placed right before `text` — a translation not given yet, of a held line
 * — would make the confirmed masking (`knownMasks` with `all` and `tail`, the stored translations' joined masking)
 * hide 8 characters (`TAIL_MIN`) or more of `text`. Decided by that masking itself, run on `before + text` for each
 * `before` that can: the start of a registered value written as the scan reads it, cut anywhere — between two
 * characters, inside one written character (an escape, a percent byte, a surrogate pair — `unitForms`), or inside its
 * hex or base64. The places worth trying are found first with the scan's own matcher (`matchAt`, every form `forms`
 * knows, from the value's j-th character on — no copies) and its indexes, so a plain text costs little; a text that
 * would need too many tries counts as found. Shorter pieces are not looked for (#303).
 */
export function knownPieceAtStart(text: string, registry: KnownSecrets = knownSecrets): boolean {
  const values = registry.list();
  const n = text.length;
  if (!values.length || n < TAIL_MIN) return false;
  prunePieceIndexes(values);
  let tries = 0;
  // A budget per registered value, as much as one scan of the text takes — the matcher's steps, and every place tried
  // and form looked at for that value (PR #302 r15): run out, the text counts as found.
  const work: Work = { left: 0 };
  /** The confirmed masking of `before + text`: a range over `TAIL_MIN` characters of `text` or more. */
  const hides = (before: string) => {
    tries++;
    const k = before.length;
    return knownMasks(before + text, { all: true, tail: true, registry }).some(
      ([a, b]) => Math.min(b, k + n) - Math.max(a, k) >= TAIL_MIN,
    );
  };
  const lower = text.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const buf: number[] = [];
  /** Code points of the value that can be written at `pos` of `w` (in any form). */
  const startsAt = (ix: PieceIndex, w: string, pos: number): number[] => {
    const c = w.charCodeAt(pos);
    if (!isSpecial(c)) {
      const cp = w.codePointAt(pos)!;
      return ix.at.has(cp) ? [cp] : [];
    }
    work.left -= ix.at.size;
    return [...ix.at.keys()].filter((cp) => {
      buf.length = 0;
      forms(w, pos, cp, buf);
      return buf.some((e) => e >= 0 || e === PARTIAL);
    });
  };
  /**
   * The scan's passes over a text: itself, and one transport layer decoded (`scan`) — each with how many characters
   * of the text its first `e` stand for.
   */
  type Pass = { v: string; covers: (e: number) => number };
  const passes = (t: string): Pass[] => {
    const decoded = (w: View): Pass => ({ v: w.v, covers: (e) => (e > 0 ? w.end[e - 1]! : 0) });
    return [
      { v: t, covers: (e) => e },
      ...(t.includes("%") ? [decoded(percentDecoded(t))] : []),
      ...(t.includes("\\") ? [decoded(escapeDecoded(t))] : []),
    ];
  };
  const views = passes(text);
  const view = stripped(text);
  // The same for every value (PR #302 r18: computed once, not per value).
  const lowerView = view.v.replace(/[A-F]/g, (c) => c.toLowerCase());
  let head = -1;
  for (let d = 0; d < view.v.length && head < 0; d++) if (view.end[d]! >= TAIL_MIN) head = d + 1;
  for (const v of values) {
    const ix = pieceIndex(v);
    const { cps, off } = ix;
    work.left = 64 * n + 65_536;
    let exhausted = false;
    /**
     * The matcher on a pass of `cut + text` from the value's j-th character: to the value's end over `TAIL_MIN`
     * characters of `text` or more, or to the text's end (`text` itself is at least that long).
     */
    const goes = (w: Pass, j: number, cut = 0) => {
      // The characters before the first `%`, `\\` or `+` can only be themselves (`forms`): compared first, no matcher.
      // Each character compared is work (PR #302 r16: a long text alike far into the value, at many places).
      for (let p = 0, k = j; p < w.v.length && k < cps.length; k++) {
        if (--work.left < 0) {
          exhausted = true;
          return false;
        }
        if (isSpecial(w.v.charCodeAt(p))) break;
        const cp = w.v.codePointAt(p)!;
        // A lone high surrogate at the end of what is read (the text's end): `matchAt` says how far it goes.
        if (cp >= 0xd800 && cp <= 0xdbff && p + 1 === w.v.length) break;
        if (cp !== cps[k]) return false;
        p += cp > 0xffff ? 2 : 1;
      }
      const r = matchAt(w.v, 0, cps, work, 0, j);
      if (r.end === EXHAUSTED) exhausted = true;
      return r.end === PARTIAL || (r.end >= 0 && w.covers(r.end) - cut >= TAIL_MIN);
    };
    /**
     * `before` (the value up to character j, then `cut`) worth the masking: the matcher goes on through `text` — read
     * on its first `WINDOW` characters (PR #302 r18: not the whole text again for every cut; a text alike to the value
     * that far is worth it, the masking itself deciding), the passes built counted as work.
     */
    // Cut where a character ends (never inside a surrogate pair — PR #302 r19): matched to its end, the matcher says
    // the text ends inside the value (PARTIAL), and the masking itself decides on the whole text.
    const cutAt = n > WINDOW && /[\ud800-\udbff]/.test(text[WINDOW - 1]!) ? WINDOW + 1 : WINDOW;
    const head0 = n > cutAt ? text.slice(0, cutAt) : text;
    const worth = (j: number, cut: string) => {
      const ps = passes(cut + head0);
      work.left -= ps.length * (cut.length + head0.length);
      return ps.some((w) => goes(w, j, cut.length));
    };
    // Between two characters: `text` from the value's j-th one on (j ≥ 1), in each of the scan's passes.
    for (const w of views)
      for (const cp of startsAt(ix, w.v, 0))
        for (const j of ix.at.get(cp)!) {
          if (j > 0 && goes(w, j) && hides(v.slice(0, off[j]))) return true;
          if (exhausted || tries > TRIES || --work.left < 0) return true;
        }
    // Inside one written character (the j-th): `text` begins with the last u characters of a way it is written (u < n,
    // the next character beginning at u), or lies inside one (u = n). The ways that fit, once per code point.
    for (let u = 1; u <= Math.min(n, 48) && inUnit(lower.charCodeAt(u - 1)); u++) {
      const tail = lower.slice(0, u);
      const cuts = new Map<number, string[]>();
      const cutsOf = (cp: number) => {
        let c = cuts.get(cp);
        if (!c) {
          c = [];
          const units = unitsOf(cp, work);
          if ((work.left -= units.length) < 0) exhausted = true;
          for (const [e, el] of units) {
            const t = u < n ? (el.endsWith(tail) ? e.length - u : 0) : el.indexOf(tail, 1);
            if (t >= 1) c.push(e.slice(0, t));
          }
          cuts.set(cp, c);
        }
        return c;
      };
      const tryAt = (j: number) => {
        for (const cut of cutsOf(cps[j]!)) if (worth(j, cut) && hides(v.slice(0, off[j]) + cut)) return true;
        return exhausted || tries > TRIES;
      };
      if (u < n) {
        for (const cp1 of startsAt(ix, text, u))
          for (const j1 of ix.at.get(cp1)!) {
            if (j1 > 0 && cutsOf(cps[j1 - 1]!).length && tryAt(j1 - 1)) return true;
            if (exhausted || --work.left < 0) return true;
          }
      } else
        for (const [cp, list] of ix.at) {
          if (cutsOf(cp).length) for (const j of list) if (tryAt(j)) return true;
          if (exhausted || --work.left < 0) return true;
        }
    }
    // Inside its hex (any case) or its base64: the stripped text's start found in it, on to its end or the text's.
    if (head > 0)
      for (const [lit, hay] of [[ix.hex, lowerView], ...ix.cores.map((c) => [c, view.v] as const)] as const) {
        const want = hay.slice(0, head);
        if (!gramsMayHold(ix, want)) continue;
        for (let k = lit.indexOf(want, 1); k !== -1; k = lit.indexOf(want, k + 1)) {
          // Each character compared is work (PR #302 r17: a long text alike to it at many places).
          let m = head;
          while (k + m < lit.length && m < hay.length && lit[k + m] === hay[m]) {
            m++;
            if (--work.left < 0) return true;
          }
          if ((k + m === lit.length || m === hay.length) && hides(lit.slice(0, k))) return true;
          if (tries > TRIES || --work.left < 0) return true;
        }
      }
    if (exhausted || tries > TRIES || work.left < 0) return true;
  }
  return false;
}

/**
 * Scrubs a stream chunk by chunk. `push` returns what may go out now; text that may still become a secret with
 * the next chunk is held back. `end` returns the rest (a cut-off secret at the very end is masked).
 */
export class StreamScrubber {
  private pending = "";
  constructor(private readonly registry: KnownSecrets = knownSecrets) {}

  push(chunk: string): string {
    const text = this.pending + chunk;
    const m = this.registry.matcher();
    if (!m) {
      this.pending = "";
      return text;
    }
    const s = scan(text, m, "stream");
    let cut = s.partialAt === Infinity ? text.length : s.partialAt;
    // Held text starts at a word: the reader never sees half a word (`단어1` of `단어173`) while the rest waits.
    if (cut < text.length) {
      let w = cut;
      while (w > 0 && w > cut - 256 && !/\s/.test(text[w - 1]!)) w--;
      if (w === 0 || /\s/.test(text[w - 1]!)) cut = w;
    }
    // A complete match that runs past the cut is masked with the held text (next time round).
    for (const [a, b] of s.ranges) if (a < cut && b > cut) cut = a;
    this.pending = text.slice(cut);
    return apply(text, s.ranges, cut);
  }

  /** Whatever is held back, scrubbed as a finished text. */
  end(): string {
    const rest = this.pending;
    this.pending = "";
    return rest ? scrubKnown(rest, { registry: this.registry }) : "";
  }

  held(): number {
    return this.pending.length;
  }
}

/**
 * A run's stored events scrubbed as one stream (round 25): the text deltas go through one `StreamScrubber` in
 * order, so a secret registered after it was streamed in pieces cannot be rebuilt by joining the deltas of a
 * replay; held text moves into a later delta, and what is left at the end goes into the last one. Every other
 * event is scrubbed on its own.
 */
export function scrubEventSequence<E extends { data: unknown }>(
  events: E[],
  registry: KnownSecrets = knownSecrets,
): E[] {
  if (!registry.matcher()) return events;
  // The deltas joined hold no secret (the normal case): each event as it is, scrubbed on its own — a replay then
  // shows exactly what the live stream showed. Only a secret across deltas rewrites the sequence.
  const joined = events
    .map((e) => e.data as { type?: unknown; text?: unknown } | null)
    .map((d) => (d && d.type === "delta" && typeof d.text === "string" ? d.text : ""))
    .join("");
  if (scrubKnown(joined, { tail: false, registry }) === joined)
    return events.map((e) => ({ ...e, data: scrubKnownDeep(e.data, { tail: false, registry }) }));
  const scrubber = new StreamScrubber(registry);
  let lastDelta = -1;
  const out = events.map((e, k) => {
    const d = e.data as { type?: unknown; text?: unknown } | null;
    if (d && d.type === "delta" && typeof d.text === "string") {
      lastDelta = k;
      return { ...e, data: { ...scrubKnownDeep(d, { tail: false, registry }), text: scrubber.push(d.text) } };
    }
    return { ...e, data: scrubKnownDeep(e.data, { tail: false, registry }) };
  });
  const rest = scrubber.end();
  if (rest && lastDelta >= 0) {
    const e = out[lastDelta]!;
    out[lastDelta] = {
      ...e,
      data: { ...(e.data as object), text: (e.data as { text: string }).text + rest },
    };
  }
  return out;
}
