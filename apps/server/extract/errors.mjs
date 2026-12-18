// A refusal of the extractor (#48) with one of the fixed codes of `EXTRACT_CODES` (packages/shared locators.ts).
// The code is all that leaves the sandbox: never a message, a path or file content. `reason` (#372) says which rule
// of the ZIP reader refused, in one fixed word (`ZIP_REASONS` in zip.mjs) — only the zip receiver reads it.
export class ExtractError extends Error {
  constructor(code, reason) {
    super(code);
    this.name = "ExtractError";
    this.code = code;
    if (reason !== undefined) this.reason = reason;
  }
}
