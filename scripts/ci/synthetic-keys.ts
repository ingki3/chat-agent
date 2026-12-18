// CI (#312, #377 — principle S3): every external key name with a synthetic value, one `NAME=value` line each, for
// `$GITHUB_ENV`. Each test run then starts as a shell holding real keys would, and the test configs must blank them all
// before a test starts. The names come from the one list (apps/server/src/external-keys.ts), never a copy of it.
import { EXTERNAL_KEY_NAMES } from "../../apps/server/src/external-keys.js";

for (const name of EXTERNAL_KEY_NAMES) console.log(`${name}=synthetic-ci-not-a-key`);
