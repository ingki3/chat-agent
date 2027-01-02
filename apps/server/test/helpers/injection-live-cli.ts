import fs from "node:fs";
import { main } from "../../src/cli/injection-eval.js";
import { spawnTo } from "./injection-live-model.js";

/** #731: the command as a program of its own, its model a local stand-in: `<port> <result folder> <pid file>`. Tests only. */
const [port, outDir, pids] = process.argv.slice(2);
process.exitCode = await main(["--runtime", "claude-code"], {
  outDir: outDir!,
  spawn: spawnTo(Number(port), (pid) => fs.appendFileSync(pids!, `${pid}\n`)),
});
