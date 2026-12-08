import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createCollector,
  describeDiagnostics,
  mergeDiagnostics,
  safeCategory,
  safePath,
  safeTarget,
} from "./diagnostics.js";
import { createEvidence } from "./evidence.js";
import { clearKnownValues, setKnownValues } from "./filter.js";
import { createOut } from "./out.js";

const ZONE = "staging.example.test";
const SLUG = "proof-0a1b2c3d";
const ACCOUNT = "123456789012";
const SCREEN_A = `https://admin.${ZONE}/people?tab=1#x`;
const SCREEN_B = `https://admin.${ZONE}/people/0a1b2c3d-1111-2222-3333-444455556666/edit`;

const tempFolders: string[] = [];

beforeEach(() => {
  setKnownValues({ zone: ZONE, accountId: ACCOUNT, communitySlug: SLUG });
});
afterEach(() => {
  clearKnownValues();
  for (const folder of tempFolders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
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

  it("pins the host stripping: an unknown host is replaced, not kept", () => {
    expect(safeCategory("blocked by cdn.thirdparty.example now")).toBe("blocked by (host) now");
  });

  it("cuts at the first quote character and drops what follows", () => {
    expect(safeCategory('Failed to open "Proofadult Proofabc" for edit')).toBe("Failed to open");
    expect(safeCategory("Failed to open 'Proofadult' ok")).toBe("Failed to open");
    expect(safeCategory("No row for \u201cProofadult\u201d")).toBe("No row for");
    expect(safeCategory("Delete `Proofadult` failed")).toBe("Delete");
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
    c.addAxe("color-contrast", "serious", 3, SCREEN_A);
    c.addAxe("color-contrast", "serious", 2, SCREEN_A);
    c.addAxe("Bad Rule!", null, 1, SCREEN_A);
    c.addRequest("get", "https://h.example.test/a", 403, SCREEN_A);
    c.addRequest("GET", "https://h.example.test/a?q=1", 403, SCREEN_A);
    expect(c.snapshot().axe).toEqual([
      { rule: "color-contrast", impact: "serious", count: 5, screen: "/people", targets: [] },
      { rule: "other", impact: "unknown", count: 1, screen: "/people", targets: [] },
    ]);
    expect(c.snapshot().requests).toEqual([
      { method: "OTHER", path: "/a", status: 403, screen: "/people", count: 1 },
      { method: "GET", path: "/a", status: 403, screen: "/people", count: 1 },
    ]);
  });

  it("merges two sets and describes them in one line", () => {
    const a = createCollector();
    a.addAxe("label", "critical", 1, SCREEN_A, ["#name"]);
    const b = createCollector();
    b.addAxe("label", "critical", 1, SCREEN_A, ["#name", "input.big"]);
    b.addRequest("GET", "https://h.example.test/v1/x", 0, SCREEN_A);
    const line = describeDiagnostics(mergeDiagnostics(a.snapshot(), b.snapshot()));
    expect(line).toBe(
      "axe: label critical x2 on /people at #name; requests: GET /v1/x failed x1 on /people",
    );
    expect(mergeDiagnostics(a.snapshot(), b.snapshot()).axe[0]?.targets).toEqual([
      "#name",
      "input.big",
    ]);
  });
});

describe("the kept report", () => {
  it("never holds a hostname, query string, id segment or address, whatever the page sent", () => {
    const base = mkdtempSync(join(tmpdir(), "proof-diagnostics-test-"));
    tempFolders.push(base);
    const out = createOut({
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
    });
    const c = createCollector();
    c.addRequest(
      "POST",
      `https://admin.${ZONE}/v1/access/users/0a1b2c3d-1111-2222-3333-444455556666/reset?email=who@${ZONE}&code=12345678`,
      500,
      SCREEN_A,
    );
    c.addRequest("GET", `https://api.${ZONE}/v1/c/${SLUG}/12345`, 404, SCREEN_A);
    c.addConsole("error", `Failed https://admin.${ZONE}/x?a=1 for who@${ZONE}`, SCREEN_A);
    c.addConsole(
      "error",
      "Failed to load resource: the server responded with a status of 500 ()",
      SCREEN_A,
    );
    c.addAxe("label", "critical", 1, SCREEN_A, ["#email-field"]);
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
    // The problems list names the screen and the element, never a value.
    expect(md).toContain("label critical x1 on /people at #email-field");
  });
});

describe("which screen and which element", () => {
  it("records the same rule on two screens as two entries, with the screen path", () => {
    const c = createCollector();
    c.addAxe("color-contrast", "serious", 1, SCREEN_A);
    c.addAxe("color-contrast", "serious", 1, SCREEN_B);
    c.addAxe("color-contrast", "serious", 1, SCREEN_B);
    c.addRequest("GET", "https://h.example.test/v1/x", 500, SCREEN_A);
    c.addRequest("GET", "https://h.example.test/v1/x", 500, SCREEN_B);
    c.addConsole("error", "Applying inline style violates CSP", SCREEN_A);
    c.addConsole("error", "Applying inline style violates CSP", SCREEN_B);
    const snap = c.snapshot();
    expect(snap.axe.map((e) => [e.screen, e.count])).toEqual([
      ["/people", 1],
      ["/people/:id/edit", 2],
    ]);
    expect(snap.requests.map((e) => e.screen)).toEqual(["/people", "/people/:id/edit"]);
    expect(snap.consoleErrors.map((e) => e.screen)).toEqual(["/people", "/people/:id/edit"]);
    expect(describeDiagnostics(snap)).toContain(
      'console: error "Applying inline style violates CSP" x1 on /people, ',
    );
  });

  it("keeps a screen as a path only: no host, query or hash, and withholds one it cannot read", () => {
    const c = createCollector();
    c.addConsole("error", "boom", `https://admin.${ZONE}/a?who=x@y.test#frag`);
    c.addConsole("error", "boom", "not a url");
    expect(c.snapshot().consoleErrors.map((e) => e.screen)).toEqual(["/a", "(withheld)"]);
  });

  it("merges entries on the same screen and keeps them apart across screens", () => {
    const a = createCollector();
    a.addAxe("label", "critical", 1, SCREEN_A);
    const b = createCollector();
    b.addAxe("label", "critical", 1, SCREEN_A);
    b.addAxe("label", "critical", 1, SCREEN_B);
    expect(mergeDiagnostics(a.snapshot(), b.snapshot()).axe).toHaveLength(2);
  });

  it("masks a uuid and long digit or hex runs in a target", () => {
    expect(safeTarget("#row-0a1b2c3d-1111-2222-3333-444455556666 > td")).toBe("#row-:id > td");
    expect(safeTarget("#user-1234567")).toBe("#user-:id");
    expect(safeTarget("#c-deadbeef01")).toBe("#c-:id");
  });

  it("keeps the attribute name and replaces every quoted value with an ellipsis", () => {
    expect(safeTarget('button[aria-label="Delete Proofadult Proofabc"]')).toBe(
      'button[aria-label="…"]',
    );
    expect(safeTarget('input[name="email"]')).toBe('input[name="…"]');
    expect(safeTarget("a[title='Proofadult Proofabc'][role=button]")).toBe(
      'a[title="…"][role="…"]',
    );
    expect(safeTarget('li[data-x="a"] > b[data-y="b"]')).toBe('li[data-x="…"] > b[data-y="…"]');
  });

  it("replaces a value that holds an escaped quote whole", () => {
    expect(safeTarget('button[aria-label="Delete O\\"Brien Proofabc"]')).toBe(
      'button[aria-label="…"]',
    );
    expect(safeTarget("a[title='It\\'s Proofabc']")).toBe('a[title="…"]');
  });

  it("drops a target with an unterminated quote, so no name is kept", () => {
    expect(safeTarget('button[aria-label="Delete Proofadult Proofabc"')).toBeUndefined();
    expect(safeTarget("a[title='Proofadult")).toBeUndefined();
    expect(safeTarget('li:has-text("Proofadult Proofabc")')).toBeUndefined();
  });

  it("drops a target holding an address, a host, a url or the run's values", () => {
    for (const bad of [
      'a[href="mailto:who@example.test"]',
      "a[href='x.example.com']",
      "img[src*='cdn.example.net']",
      `a[href*="${ZONE}"]`,
      `#c-${SLUG}`,
      `#c-${SLUG.toUpperCase()}`,
      `[data-account="${ACCOUNT}"]`,
      'a[href="https://x.test/"]',
    ]) {
      expect(safeTarget(bad)).toBeUndefined();
    }
  });

  it("strips disallowed characters and caps the length", () => {
    expect(safeTarget("div{x}; a`b`\\#ok")).toBe("divx ab#ok");
    expect(safeTarget("#" + "a".repeat(300))?.length).toBe(120);
  });

  it("never lets the run's zone or slug reach the snapshot or the described line", () => {
    const c = createCollector();
    c.addAxe("link-name", "serious", 1, SCREEN_A, [`a[href*="${ZONE}"]`, `#c-${SLUG}`, "#fine"]);
    const snap = c.snapshot();
    const text = JSON.stringify(snap) + describeDiagnostics(snap);
    for (const never of [ZONE, SLUG, "example.test"]) {
      expect(text).not.toContain(never);
    }
    expect(snap.axe[0]?.targets).toEqual(["#fine"]);
    expect(describeDiagnostics(snap)).toContain("on /people at #fine");
  });

  it("keeps at most three targets", () => {
    const c = createCollector();
    c.addAxe("label", "critical", 5, SCREEN_A, ["#a", "#b", "#c", "#d", "#e"]);
    expect(c.snapshot().axe[0]?.targets).toEqual(["#a", "#b", "#c"]);
  });
});
