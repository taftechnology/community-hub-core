import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createCollector,
  describeDiagnostics,
  mergeDiagnostics,
  safeCategory,
  safePath,
} from "./diagnostics.js";
import { createEvidence } from "./evidence.js";
import { clearKnownValues, setKnownValues } from "./filter.js";
import { createOut } from "./out.js";

const ZONE = "staging.example.test";
const SLUG = "proof-0a1b2c3d";
const ACCOUNT = "123456789012";

beforeEach(() => {
  setKnownValues({ zone: ZONE, accountId: ACCOUNT, communitySlug: SLUG });
});
afterEach(() => {
  clearKnownValues();
});

describe("safePath", () => {
  it("keeps the path and nothing else: no host, no query, no fragment", () => {
    expect(safePath(`https://admin.${ZONE}/v1/people/list?cursor=abc&x=1#frag`)).toBe(
      "/v1/people/list",
    );
  });

  it("replaces every id-like segment with :id and keeps a version segment", () => {
    expect(
      safePath("https://h.example.test/v1/people/0a1b2c3d-1111-2222-3333-444455556666/view"),
    ).toBe("/v1/people/:id/view");
    expect(safePath("https://h.example.test/v1/org/12345/x")).toBe("/v1/org/:id/x");
    expect(safePath(`https://h.example.test/v1/c/${SLUG}`)).toBe("/v1/c/:id");
    expect(safePath(`https://h.example.test/v1/${"a".repeat(40)}`)).toBe("/v1/:id");
    expect(safePath("https://h.example.test/v1/auth/second-factor/totp/start")).toBe(
      "/v1/auth/second-factor/totp/start",
    );
  });

  it("withholds a path it cannot read", () => {
    expect(safePath("not a url")).toBe("(withheld)");
  });
});

describe("safeCategory", () => {
  it("keeps a plain browser message and cuts it at 80 characters", () => {
    expect(
      safeCategory("Failed to load resource: the server responded with a status of 403 ()"),
    ).toBe("Failed to load resource: the server responded with a status of 403 ()");
    expect(safeCategory("x ".repeat(100)).length).toBeLessThanOrEqual(80);
  });

  it("removes web addresses, host names, query strings and long digit runs", () => {
    const text = safeCategory(
      `Refused to load https://admin.${ZONE}/a?token=abc from admin.${ZONE} id 123456789 ok?x=1`,
    );
    for (const never of [ZONE, "https", "token", "123456789", "?"]) {
      expect(text).not.toContain(never);
    }
  });

  it("withholds a message that still holds an address, a slug or a uuid", () => {
    for (const text of ["user someone@host failed", `community ${SLUG} missing`]) {
      const category = safeCategory(text);
      expect(category.startsWith("(withheld: ")).toBe(true);
      expect(category).not.toContain("someone");
      expect(category).not.toContain(SLUG);
      expect(category).not.toContain("0a1b2c3d");
    }
  });

  it("scrubs a uuid", () => {
    expect(safeCategory("id 0a1b2c3d-1111-2222-3333-444455556666 gone")).toBe("id (id) gone");
  });

  it("scrubs a code or an account id, which are digit runs", () => {
    for (const text of ["code 12345678 rejected", `account ${ACCOUNT} not found`]) {
      expect(safeCategory(text)).not.toMatch(/\d{5}/);
    }
  });
});

describe("collector", () => {
  it("merges repeats and keeps rule ids, impact and counts only", () => {
    const c = createCollector();
    c.addAxe("color-contrast", "serious", 3);
    c.addAxe("color-contrast", "serious", 2);
    c.addAxe("Bad Rule!", null, 1);
    c.addRequest("get", "https://h.example.test/a", 403);
    c.addRequest("GET", "https://h.example.test/a?q=1", 403);
    expect(c.snapshot().axe).toEqual([
      { rule: "color-contrast", impact: "serious", count: 5 },
      { rule: "other", impact: "unknown", count: 1 },
    ]);
    expect(c.snapshot().requests).toEqual([
      { method: "OTHER", path: "/a", status: 403, count: 1 },
      { method: "GET", path: "/a", status: 403, count: 1 },
    ]);
  });

  it("merges two sets and describes them in one line", () => {
    const a = createCollector();
    a.addAxe("label", "critical", 1);
    const b = createCollector();
    b.addAxe("label", "critical", 1);
    b.addRequest("GET", "https://h.example.test/v1/x", 0);
    const line = describeDiagnostics(mergeDiagnostics(a.snapshot(), b.snapshot()));
    expect(line).toBe("axe: label critical x2; requests: GET /v1/x failed x1");
  });
});

describe("the kept report", () => {
  it("never holds a hostname, query string, id segment or address, whatever the page sent", () => {
    const base = mkdtempSync(join(tmpdir(), "proof-diagnostics-test-"));
    const out = createOut({
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
    });
    const c = createCollector();
    c.addRequest(
      "POST",
      `https://admin.${ZONE}/v1/access/users/0a1b2c3d-1111-2222-3333-444455556666/reset?email=who@${ZONE}&code=12345678`,
      500,
    );
    c.addRequest("GET", `https://api.${ZONE}/v1/c/${SLUG}/12345`, 404);
    c.addConsole("error", `Failed https://admin.${ZONE}/x?a=1 for who@${ZONE}`);
    c.addConsole("error", "Failed to load resource: the server responded with a status of 500 ()");
    c.addAxe("label", "critical", 1);
    const evidence = createEvidence({
      runId: "run-diag",
      keep: true,
      env: { PROOF_OUT: base },
      out,
    });
    evidence.writeReport({
      run: "run-diag",
      journeys: [
        {
          name: "x",
          status: "failed",
          durationMs: 1000,
          checks: { screens: 1, axe: 1, console: 2, requests: 2 },
          note: `problems: ${describeDiagnostics(c.snapshot())}`,
          diagnostics: c.snapshot(),
        },
      ],
    });
    const json = readFileSync(join(evidence.dir, "proof-report.json"), "utf8");
    const md = readFileSync(join(evidence.dir, "proof-report.md"), "utf8");
    for (const never of [
      "example.test",
      "admin.",
      "?",
      "0a1b2c3d",
      "12345",
      "@",
      "who",
      SLUG,
      "https",
    ]) {
      expect(json).not.toContain(never);
      expect(md).not.toContain(never);
    }
    expect(json).toContain("/v1/access/users/:id/reset");
    expect(json).toContain("status of 500");
    // The markdown table keeps its counts-only columns.
    expect(md).toContain("| Journey | Result | Time | Checks |");
    expect(md).toContain("screens 1, axe 1, console 2, requests 2");
    expect(md).not.toContain("label");
  });
});
