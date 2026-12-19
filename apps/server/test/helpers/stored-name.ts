import crypto from "node:crypto";
import { expect, vi } from "vitest";
import type { FileWriteLock } from "../../src/backup/lock.js";
import type { Db } from "../../src/db/client.js";
import type { FileRow, FileStore } from "../../src/files/store.js";
import { KNOWN_PLACEHOLDER } from "../../src/secrets/known.js";

/**
 * A file's name where it is kept (#376 U1) — never only what the answers and the list say: they go through
 * `toUploadedFile`, which masks the name again on the way out, so they cannot show what was stored.
 */

/** Copies of the rows `FileStore.add` really returned, in order — taken as each came back. `restore` ends it. */
export function addedRows(store: FileStore): { rows: FileRow[]; restore: () => void } {
  const add = store.add.bind(store);
  const rows: FileRow[] = [];
  const spy = vi.spyOn(store, "add").mockImplementation(async (input) => {
    const row = await add(input);
    rows.push({ ...row });
    return row;
  });
  return { rows, restore: () => spy.mockRestore() };
}

/** `files.name` as stored: read straight from the table. */
export const storedName = (db: Db, id: string): string | undefined =>
  (db.$client.prepare("SELECT name FROM files WHERE id = ?").get(id) as { name: string } | undefined)?.name;

/** Writers waiting for the file-write lock: the lock's own list, read only (as file-slots.test.ts reads it). */
export const lockWaiters = (lock: FileWriteLock): number =>
  (lock as unknown as { waitingWriters: unknown[] }).waitingWriters.length;

/** A synthetic secret, new at every call: the registry is the process's, so a case never meets another's value. */
export const syntheticSecret = (): string => `u1-synthetic-${crypto.randomBytes(16).toString("hex")}`;

/**
 * `name` holds `secret` masked: not the value, the placeholder where it was. Soft, so a failing case shows every place
 * that kept the value (the row `add` returned, the stored row, …), not only the first.
 */
export function expectMaskedName(name: string | undefined, secret: string, where: string): void {
  expect.soft(name, where).toBeTypeOf("string");
  expect.soft(name ?? "", where).not.toContain(secret);
  expect.soft(name ?? "", where).toContain(KNOWN_PLACEHOLDER);
}
