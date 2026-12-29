import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { STARTER_PLAN } from "./seed.js";

const read = (file: string) => readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");

describe("the Starter plan", () => {
  it("is the plan the staging runbook's `plan starter` command makes", () => {
    const commands = [
      ...read("docs/runbooks/apply-staging-au.md").matchAll(
        /`plan starter [^`]*--entitlements ([^`\s]+)`/g,
      ),
    ];
    expect(commands).toHaveLength(1);
    expect(commands[0]?.[1]?.split(",")).toEqual([...STARTER_PLAN.entitlements]);
  });

  it.each([
    ["module.records", "modules/features/records/module.manifest.ts"],
    ["module.volunteers", "modules/features/volunteers/module.manifest.ts"],
    ["module.membership", "modules/features/membership/module.manifest.ts"],
    ["module.commerce", "modules/features/commerce/module.manifest.ts"],
    ["mobile.listing", "modules/features/mobile-home/module.manifest.ts"],
    ["communications.push", "modules/features/communications/module.manifest.ts"],
  ])("holds %s, which a module manifest declares", (key, manifest) => {
    expect(STARTER_PLAN.entitlements).toContain(key);
    expect(read(manifest)).toContain(`"${key}"`);
  });
});
