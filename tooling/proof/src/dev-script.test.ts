import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// tsx's parent process relays a signal to its child and SIGKILLs the child if it does not confirm
// within 30 ms, which killed the dev stack's clean-up. `dev:local` must be a single process.
describe("the dev:local script", () => {
  it("runs in one process: node with the tsx loader, not the tsx parent", () => {
    const root = fileURLToPath(new URL("../../../package.json", import.meta.url));
    const scripts = (JSON.parse(readFileSync(root, "utf8")) as { scripts: Record<string, string> })
      .scripts;
    expect(scripts["dev:local"]).toMatch(/^node --import tsx tooling\/proof\/src\/cli\.ts dev$/);
  });
});
