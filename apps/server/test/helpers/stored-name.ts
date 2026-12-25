import crypto from "node:crypto";
import { expect, vi } from "vitest";
import { FILE_LIMITS } from "@agentlee/shared";
import type { FileWriteLock } from "../../src/backup/lock.js";
import type { Db } from "../../src/db/client.js";
import type { FileRow, FileStore } from "../../src/files/store.js";
import { KNOWN_PLACEHOLDER } from "../../src/secrets/known.js";

/**
 * A file's name where it is kept (#376 U1) — never only what the answers and the list say: they go through
 * `toUploadedFile`, which masks the name again on the way out, so they cannot show what was stored.
 */

/**
 * Copies of the rows the store's three ways in (`add`, a zip's `addAll`, `addGenerated`) really returned, in order —
 * taken as each came back. `restore` ends it.
 */
export function addedRows(store: FileStore): { rows: FileRow[]; restore: () => void } {
  const rows: FileRow[] = [];
  const note = <R extends FileRow | FileRow[]>(got: R): R => {
    for (const row of [got].flat() as FileRow[]) rows.push({ ...row });
    return got;
  };
  const add = store.add.bind(store);
  const addAll = store.addAll.bind(store);
  const addGenerated = store.addGenerated.bind(store);
  const spies = [
    vi.spyOn(store, "add").mockImplementation(async (input) => note(await add(input))),
    vi.spyOn(store, "addAll").mockImplementation(async (input) => note(await addAll(input))),
    vi.spyOn(store, "addGenerated").mockImplementation(async (input) => note(await addGenerated(input))),
  ];
  return { rows, restore: () => spies.forEach((s) => s.mockRestore()) };
}

/** `files.name` as stored: read straight from the table. */
export const storedName = (db: Db, id: string): string | undefined =>
  (db.$client.prepare("SELECT name FROM files WHERE id = ?").get(id) as { name: string } | undefined)?.name;

/**
 * Any part of `secret` of six characters or more in `text` (#406) — a name that held the value whole keeps none of it.
 * Asked for as a yes or no, so a failing case never prints a value.
 */
export const holdsPart = (text: string, secret: string): boolean =>
  Array.from({ length: secret.length - 5 }, (_, i) => secret.slice(i, i + 6)).some((p) => text.includes(p));

/** A backup holding the file-write lock until `release`; `waiting(n)`: `n` more writers wait for it than now. */
export function holdFileWrites(lock: FileWriteLock) {
  let release!: () => void;
  const backup = lock.exclusive(() => new Promise<void>((r) => (release = r)));
  const before = lockWaiters(lock);
  return {
    waiting: (n = 1) => vi.waitFor(() => expect(lockWaiters(lock)).toBe(before + n), { timeout: 10_000 }),
    release: async () => {
      release();
      await backup;
    },
  };
}

/** Writers waiting for the file-write lock: the lock's own list, read only (as file-slots.test.ts reads it). */
export const lockWaiters = (lock: FileWriteLock): number =>
  (lock as unknown as { waitingWriters: unknown[] }).waitingWriters.length;

/** A synthetic secret, new at every call: the registry is the process's, so a case never meets another's value. */
export const syntheticSecret = (): string => `u1-synthetic-${crypto.randomBytes(16).toString("hex")}`;

/**
 * A name one character longer than `FILE_LIMITS.nameChars` whose cut falls inside `secret`, right before `ext` (U1
 * review): `가`s, the secret, the extension. Cut first and masked after, it kept the whole secret but its last
 * character (44 of `syntheticSecret`'s 45) — no whole value left to mask, and the extension after it.
 */
export const acrossTheCut = (secret: string, ext: string): string =>
  "가".repeat(FILE_LIMITS.nameChars + 1 - Array.from(secret).length - Array.from(ext).length) + secret + ext;

/**
 * Every `Bidi_Control` character of Unicode: ALM (U+061C), LRM, RLM, LRE to RLO (U+202A–202E), LRI to PDI
 * (U+2066–2069). A name keeps none of them (U1 review: ALM was kept).
 */
export const BIDI_CONTROLS: readonly string[] = [
  0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
].map((c) => String.fromCodePoint(c));

/**
 * `name` holds `secret` masked: not the value, the placeholder where it was. Soft, so a failing case shows every place
 * that kept the value (the row `add` returned, the stored row, …), not only the first.
 */
export function expectMaskedName(name: string | undefined, secret: string, where: string): void {
  expect.soft(name, where).toBeTypeOf("string");
  expect.soft(name ?? "", where).not.toContain(secret);
  expect.soft(name ?? "", where).toContain(KNOWN_PLACEHOLDER);
}
