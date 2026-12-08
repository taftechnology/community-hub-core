import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";

/**
 * Fails the run when the tests leave a proof temp folder behind. It lists the folders in the
 * system temp folder whose names a proof test or the proof code makes, before and after the run.
 * Folders from earlier runs are not touched, only counted by name, so growth is what fails.
 */
const PREFIXES = ["proof-", "ch-proof-", "ch-static-test-", "ch-rehearse-"];

function proofFolders(): Set<string> {
  return new Set(readdirSync(tmpdir()).filter((name) => PREFIXES.some((p) => name.startsWith(p))));
}

let before = new Set<string>();

export function setup(): void {
  before = proofFolders();
}

export function teardown(): void {
  const leaked = [...proofFolders()].filter((name) => !before.has(name));
  if (leaked.length > 0) {
    const prefixes = [...new Set(leaked.map((name) => name.replace(/[A-Za-z0-9]{6}$/, "")))];
    throw new Error(
      `the proof tests left ${leaked.length} temp folder(s) behind: ${prefixes.join(", ")}`,
    );
  }
}
