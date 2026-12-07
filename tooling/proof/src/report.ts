import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Out } from "./out.js";

/** Prints the report table line by line. Every line passes the output filter through `out`. */
export function printReportTable(markdown: string, out: Out): void {
  for (const line of markdown.split("\n")) {
    if (line.trim() !== "") {
      out.log(line);
    }
  }
}

/** Prints the newest kept `ch-proof-*` run's report table, or says that no kept run exists. */
export function reportFromKeptRun(env: NodeJS.ProcessEnv, out: Out): void {
  const configured = env.PROOF_OUT;
  const base = configured !== undefined && configured !== "" ? configured : tmpdir();
  const runs = existsSync(base)
    ? readdirSync(base)
        .filter((name) => name.startsWith("ch-proof-"))
        .map((name) => join(base, name))
        .filter((dir) => existsSync(join(dir, "proof-report.md")))
        .map((dir) => ({ dir, time: statSync(dir).mtimeMs }))
        .sort((a, b) => b.time - a.time)
    : [];
  const newest = runs[0];
  if (newest === undefined) {
    out.log("report: no kept run exists; run with --keep to keep one");
    return;
  }
  printReportTable(readFileSync(join(newest.dir, "proof-report.md"), "utf8"), out);
}
