import type { Page } from "@playwright/test";
import { describe, expect, it } from "vitest";

import { createLimiter } from "./limits.js";
import { createOut } from "./out.js";
import { SecretStore } from "./secrets.js";
import type { Journey, JourneyContext } from "./journey.js";
import { createJourneyContext } from "./journey.js";
import { runJourneys, selectJourneys, type RunnerDeps } from "./runner.js";
import { JOURNEYS } from "../journeys/index.js";

function silent() {
  const lines: string[] = [];
  const out = createOut({
    stdout: { write: (text) => lines.push(text) },
    stderr: { write: (text) => lines.push(text) },
  });
  return { out, lines };
}

function journey(name: string, order: number, run: Journey["run"], limit = 5_000): Journey {
  return {
    name,
    order,
    identity: name,
    role: "staff",
    emailCodeBudget: 1,
    allow: { console: [], requests: [] },
    timeLimitMs: limit,
    run,
  };
}

function makeDeps() {
  const calls: string[] = [];
  const { out, lines } = silent();
  const deps: RunnerDeps = {
    out,
    now: () => Date.now(),
    async openPage(j) {
      calls.push(`open:${j.name}`);
      return {
        page: {} as Page,
        counts: () => ({ console: 0, requests: 0 }),
        async close() {
          calls.push(`close:${j.name}`);
        },
      };
    },
    async screenshot(_page, j) {
      calls.push(`shot:${j.name}`);
    },
    makeContext(j) {
      return { journey: j, checks: {} } as unknown as JourneyContext;
    },
  };
  return { deps, calls, lines };
}

describe("runJourneys", () => {
  it("records a throwing journey as failed, takes a screenshot, and runs the next one", async () => {
    const { deps, calls } = makeDeps();
    const ran: string[] = [];
    const journeys = [
      journey("one", 1, async () => {
        throw new Error("boom");
      }),
      journey("two", 2, async () => {
        ran.push("two");
      }),
    ];
    const { results } = await runJourneys(journeys, deps);
    expect(results.map((r) => [r.name, r.status])).toEqual([
      ["one", "failed"],
      ["two", "passed"],
    ]);
    expect(calls).toContain("shot:one");
    expect(calls).not.toContain("shot:two");
    expect(ran).toEqual(["two"]);
  });

  it("gives a non-zero exit code when any journey failed, and zero when none did", async () => {
    const failing = await runJourneys(
      [
        journey("one", 1, async () => {
          throw new Error("boom");
        }),
      ],
      makeDeps().deps,
    );
    expect(failing.exitCode).not.toBe(0);
    const passing = await runJourneys([journey("one", 1, async () => undefined)], makeDeps().deps);
    expect(passing.exitCode).toBe(0);
  });

  it("stops a hanging journey at its time limit and moves on", async () => {
    const { deps, calls } = makeDeps();
    const journeys = [
      journey("hang", 1, () => new Promise<void>(() => undefined), 30),
      journey("after", 2, async () => undefined),
    ];
    const { results, exitCode } = await runJourneys(journeys, deps);
    expect(results.map((r) => r.status)).toEqual(["failed", "passed"]);
    expect(exitCode).not.toBe(0);
    expect(calls).toContain("shot:hang");
    expect(calls).toContain("close:hang");
  });

  it("fails a journey whose screen checks found problems", async () => {
    const { deps } = makeDeps();
    deps.makeContext = (j) =>
      ({ journey: j, checks: { screens: 2, axe: 1 } }) as unknown as JourneyContext;
    const { results } = await runJourneys([journey("one", 1, async () => undefined)], deps);
    expect(results[0]?.status).toBe("failed");
    expect(results[0]?.checks).toMatchObject({ screens: 2, axe: 1 });
  });

  it("prints nothing the output filter would refuse, even for an error with an address in it", async () => {
    const { deps, lines } = makeDeps();
    await runJourneys(
      [
        journey("one", 1, async () => {
          throw new Error("locator for someone@example.invalid timed out");
        }),
      ],
      deps,
    );
    expect(lines.join("")).not.toContain("@");
    expect(lines.join("")).toContain("Error at one");
  });
});

describe("selectJourneys", () => {
  it("returns every journey that is not opt-in with no --only", () => {
    expect(selectJourneys(JOURNEYS).map((j) => j.name)).toEqual(
      JOURNEYS.filter((j) => j.optIn !== true).map((j) => j.name),
    );
  });

  it("returns an opt-in journey, with the owner's, only when it is named", () => {
    expect(selectJourneys(JOURNEYS, "billing-readonly").map((j) => j.name)).toEqual([
      "auth-owner",
      "billing-readonly",
    ]);
  });

  it("returns the owner journey plus the named one", () => {
    expect(selectJourneys(JOURNEYS, "auth-backup").map((j) => j.name)).toEqual([
      "auth-owner",
      "auth-backup",
    ]);
  });

  it("returns only the owner journey for --only auth-owner", () => {
    expect(selectJourneys(JOURNEYS, "auth-owner").map((j) => j.name)).toEqual(["auth-owner"]);
  });

  it("refuses an unknown name", () => {
    expect(() => selectJourneys(JOURNEYS, "nope")).toThrow();
  });
});

describe("createJourneyContext", () => {
  function base() {
    return {
      runId: "abcdefgh",
      zone: "staging.example.invalid",
      adminUrl: "https://admin.staging.example.invalid",
      ownerEmail: "proof-owner-abcdefgh@inbox.staging.example.invalid",
      communitySlug: "proof-0a1b2c3d",
      invitees: [],
      store: new SecretStore(),
      inbox: {} as never,
      totp: {} as never,
      limiter: createLimiter(),
      out: silent().out,
    };
  }

  it("stops a journey that starts more email codes than it declared", () => {
    const j = journey("one", 1, async () => undefined);
    const ctx = createJourneyContext(base(), j, "x@y.invalid");
    ctx.startEmailCode();
    expect(() => ctx.startEmailCode()).toThrow();
  });

  it("counts every start against the hourly limiter for the address", () => {
    const j = { ...journey("one", 1, async () => undefined), emailCodeBudget: 4 };
    const shared = base();
    const ctx = createJourneyContext(shared, j, "x@y.invalid");
    for (let i = 0; i < 4; i += 1) {
      ctx.startEmailCode();
    }
    const again = createJourneyContext(shared, j, "x@y.invalid");
    expect(() => again.startEmailCode()).toThrow();
  });
});
