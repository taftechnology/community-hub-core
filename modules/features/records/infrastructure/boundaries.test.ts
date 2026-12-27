import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { isAuditAction, isAuditPurpose } from "@community-hub/kernel/module";

import "../public/index.js";
import "../child-view/index.js";
import { AUDIT, RECORD_AUDIT } from "./audit.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "test") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      sources(full, out);
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(path.relative(ROOT, full).split(path.sep).join("/"));
    }
  }
  return out.sort();
}

const read = (rel: string): string => readFileSync(path.join(ROOT, rel), "utf8");
/** The code of a file, without its comment lines. */
const code = (rel: string): string =>
  read(rel)
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join("\n");

describe("who may open a request's own key", () => {
  it("pin: the key's opener is called only in child-details.ts, which only member.ts and child-view.ts import", () => {
    const files = sources(ROOT);
    const callers = files.filter(
      (f) => f !== "infrastructure/ports.ts" && code(f).includes("openUnderSubmissionKey("),
    );
    // The port declares it, the key file calls it.
    expect(callers).toEqual(["infrastructure/child-details.ts"]);
    const importers = files.filter((f) => /from "\.\/child-details\.js"/.test(read(f)));
    expect(importers).toEqual(["infrastructure/child-view.ts", "infrastructure/member.ts"]);
    expect(
      files.filter(
        (f) => /openChildDetails\(/.test(read(f)) && f !== "infrastructure/child-details.ts",
      ),
    ).toEqual(["infrastructure/child-view.ts", "infrastructure/member.ts"]);
  });

  it("pin: the staff list and sheet never reach the child's key", () => {
    const staff = code("infrastructure/staff.ts");
    expect(staff).not.toMatch(/child-details|child_details|openChildDetails|readRequestKeyIn/);
    expect(staff).not.toContain("certificate_request_keys");
  });

  it("pin: the public entry exports no View and no child opener", () => {
    const entry = read("public/index.ts");
    expect(entry).not.toMatch(
      /child-view|openChildField|openChildDetails|prepareChildView|openPdfIn/,
    );
  });

  it("pin: the member functions read only by contact_id", () => {
    const member = read("infrastructure/member.ts");
    const reads =
      member.match(/from app\.certificate_requests[\s\S]*?(?:limit|for update|`)/g) ?? [];
    expect(reads.length).toBeGreaterThan(0);
    for (const statement of reads) {
      expect(statement).toContain("contact_id = ${");
    }
  });
});

describe("audit registrations", () => {
  it("registers every action and purpose, and the View's own purpose", () => {
    for (const name of Object.values(AUDIT)) {
      if (name !== AUDIT.childViewPurpose) {
        expect(isAuditAction(name), name).toBe(true);
      }
      expect(isAuditPurpose(name), name).toBe(true);
    }
    expect(Object.values(AUDIT)).toContain("certifications.request.child_field_viewed");
  });

  it("registers every parish record action and purpose", () => {
    for (const name of Object.values(RECORD_AUDIT)) {
      expect(isAuditAction(name), name).toBe(true);
      expect(isAuditPurpose(name), name).toBe(true);
    }
  });
});
