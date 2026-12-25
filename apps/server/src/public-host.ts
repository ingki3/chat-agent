import fs from "node:fs";
import dotenv from "dotenv";
import { LABEL } from "./isolation/egress.js";

/**
 * The rules of the public address (`PUBLIC_HOST`), one place for the config loader (config.ts) and the uptime check
 * (scripts/uptime.ts) (#401): the example values the code falls back to, and what counts as an example.
 */
export const EXAMPLE_PUBLIC_HOST = "chat.example.com";
export const EXAMPLE_ADMIN_EMAIL = "admin@example.com";

/** A lower-case hostname without scheme or port: the characters only, which is all the server asks for. */
export const HOST_SHAPE = /^[a-z0-9.-]+$/;

/** A domain reserved for documentation (RFC 2606): example.com/.net/.org, `.example`, and anything below them. */
export const isExampleDomain = (domain: string): boolean =>
  /(^|\.)example(\.(com|net|org))?\.*$/i.test(domain);

/** A name DNS can hold: labels of 1–63 characters, no hyphen at either end, one final dot allowed. */
const isDomainName = (host: string): boolean => {
  const name = host.replace(/\.$/, "");
  return name.length <= 253 && name.split(".").every((label) => LABEL.test(label));
};

/**
 * `PUBLIC_HOST` for the uptime check, from the `.env` file only — never the shell's environment, and no other name of
 * the file is taken out. Throws, naming the setting and not its value, unless it is a real address: the check sends the
 * Access service token there. Stricter than the server, which takes `.test` (the e2e run is a production one) and looks
 * at the characters only: here the labels must be right, and the URL parser must take the address the check asks and
 * keep it as written (it knows the rest, such as international names, and turns `1.2.3` into another address).
 */
export function readPublicHost(envFile: string): string {
  let host = "";
  try {
    host = dotenv.parse(fs.readFileSync(envFile)).PUBLIC_HOST ?? "";
  } catch {
    // no readable file: not set
  }
  const url = `https://${host}/api/health`;
  const asked = URL.canParse(url) ? new URL(url).hostname : undefined;
  if (!isDomainName(host) || asked !== host || isExampleDomain(host) || /(^|\.)test\.*$/.test(host))
    throw new Error(
      "PUBLIC_HOST 설정 오류 — .env에 실제 공개 주소가 있어야 측정해요 (지금은 없거나, 예시·시험용 주소이거나, 모양이 틀려요. docs/ops.md §9.3)",
    );
  return host;
}
