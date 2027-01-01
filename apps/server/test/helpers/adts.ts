/**
 * Bytes shaped like an `.aac` recording (#702): ADTS frames and an ID3v2 tag, made by hand — enough for the upload's
 * content check, never a real sound (the tests that decode make theirs with ffmpeg).
 */

/**
 * One ADTS frame (AAC-LC, 44.1 kHz, mono) of `len` bytes in all, its payload two fixed bytes (one a NUL: no text). `declared`: a header that
 * says another length; `crc`: with the checksum, a 9-byte header; `rate`: the sample rate's index (13–15: none).
 */
export function adtsFrame(
  len = 100,
  o: { declared?: number; crc?: boolean; mpeg2?: boolean; rate?: number } = {},
): Buffer {
  const b = Buffer.alloc(len, Buffer.from([0x21, 0x00]));
  const n = o.declared ?? len;
  Buffer.from([
    0xff,
    0xf0 | (o.mpeg2 ? 8 : 0) | (o.crc ? 0 : 1),
    (1 << 6) | ((o.rate ?? 4) << 2),
    (1 << 6) | (n >> 11),
    (n >> 3) & 0xff,
    ((n & 7) << 5) | 0x1f,
    0xfc,
  ]).copy(b);
  return b;
}

/** Frames one after another, `bytes` in all (the last one as long as is left). */
export function adts(bytes = 1000): Buffer {
  const out: Buffer[] = [];
  for (let left = bytes; left > 0;) {
    const n = left >= 200 ? 100 : left;
    out.push(adtsFrame(n));
    left -= n;
  }
  return Buffer.concat(out);
}

/** An ID3v2.4 tag with `size` bytes after its header; `footer`: ten more bytes at its end, not counted in its size. */
export function id3(size: number, o: { footer?: boolean } = {}): Buffer {
  const sync = [(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f];
  const head = (mark: string) => Buffer.from([...Buffer.from(mark), 4, 0, o.footer ? 0x10 : 0, ...sync]);
  return Buffer.concat([head("ID3"), Buffer.alloc(size), ...(o.footer ? [head("3DI")] : [])]);
}
