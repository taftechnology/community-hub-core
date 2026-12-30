import type { Page } from "@playwright/test";
import { describe, expect, it } from "vitest";

import { createCollector } from "./diagnostics.js";
import { createLimiter } from "./limits.js";
import { createOut } from "./out.js";
import { SecretStore } from "./secrets.js";
import type { Journey, JourneyContext } from "./journey.js";
import { createJourneyContext } from "./journey.js";
import { runJourneys, selectFrom, selectJourneys, type RunnerDeps } from "./runner.js";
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
    async pause(message) {
      calls.push("pause");
      lines.push(`${message}\n`);
    },
    makeContext(j) {
      return {
        journey: j,
        checks: {},
        diagnostics: createCollector(),
      } as unknown as JourneyContext;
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
      ({
        journey: j,
        checks: { screens: 2, axe: 1 },
        diagnostics: createCollector(),
      }) as unknown as JourneyContext;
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
  it("returns every journey, in order, with no --only", () => {
    expect(selectJourneys(JOURNEYS).map((j) => j.name)).toEqual(JOURNEYS.map((j) => j.name));
  });

  it("returns the owner journey plus the named one", () => {
    expect(selectJourneys(JOURNEYS, "auth-backup").map((j) => j.name)).toEqual([
      "auth-owner",
      "auth-backup",
    ]);
    expect(selectJourneys(JOURNEYS, "billing-readonly").map((j) => j.name)).toEqual([
      "auth-owner",
      "billing-readonly",
    ]);
  });

  it("adds the journey a named journey needs: billing-checkout for People and Mass Times", () => {
    for (const name of [
      "settings",
      "people-contacts",
      "people-family",
      "engagement-mass-times",
      "engagement-public",
    ]) {
      expect(selectJourneys(JOURNEYS, name).map((j) => j.name)).toEqual([
        "auth-owner",
        "billing-checkout",
        name,
      ]);
    }
  });

  it("returns only the owner journey for --only auth-owner", () => {
    expect(selectJourneys(JOURNEYS, "auth-owner").map((j) => j.name)).toEqual(["auth-owner"]);
  });

  it("refuses an unknown name", () => {
    expect(() => selectJourneys(JOURNEYS, "nope")).toThrow();
  });
});

describe("a journey that needs another", () => {
  it("is skipped, not run, when the journey it needs failed, and says why", async () => {
    const { deps, calls, lines } = makeDeps();
    const ran: string[] = [];
    const journeys = [
      journey("pay", 1, async () => {
        throw new Error("boom");
      }),
      { ...journey("later", 2, async () => void ran.push("later")), needs: "pay" },
      journey("other", 3, async () => void ran.push("other")),
    ];
    const { results, exitCode } = await runJourneys(journeys, deps);
    expect(results.map((r) => [r.name, r.status])).toEqual([
      ["pay", "failed"],
      ["later", "skipped"],
      ["other", "passed"],
    ]);
    expect(results[1]?.note).toBe("needs pay");
    expect(results[1]?.durationMs).toBe(0);
    expect(ran).toEqual(["other"]);
    expect(calls).not.toContain("open:later");
    expect(lines.join("")).toContain("journey later: skipped (needs pay)");
    expect(exitCode).toBe(1);
  });

  it("runs when the journey it needs passed", async () => {
    const { deps } = makeDeps();
    const { results, exitCode } = await runJourneys(
      [
        journey("pay", 1, async () => undefined),
        { ...journey("later", 2, async () => undefined), needs: "pay" },
      ],
      deps,
    );
    expect(results.map((r) => r.status)).toEqual(["passed", "passed"]);
    expect(exitCode).toBe(0);
  });

  it("runs when the journey it needs finished its flow but was marked failed for problems", async () => {
    const { deps } = makeDeps();
    const ran: string[] = [];
    deps.openPage = async (j) => ({
      page: {} as Page,
      counts: () => (j.name === "pay" ? { console: 0, requests: 1 } : { console: 0, requests: 0 }),
      close: async () => undefined,
    });
    const { results, exitCode } = await runJourneys(
      [
        journey("pay", 1, async () => void ran.push("pay")),
        { ...journey("later", 2, async () => void ran.push("later")), needs: "pay" },
      ],
      deps,
    );
    expect(results.map((r) => [r.name, r.status])).toEqual([
      ["pay", "failed"],
      ["later", "passed"],
    ]);
    expect(ran).toEqual(["pay", "later"]);
    expect(exitCode).toBe(1);
  });

  it("is skipped when the journey it needs timed out", async () => {
    const { deps } = makeDeps();
    const { results } = await runJourneys(
      [
        journey("pay", 1, () => new Promise<void>(() => undefined), 20),
        { ...journey("later", 2, async () => undefined), needs: "pay" },
      ],
      deps,
    );
    expect(results.map((r) => [r.name, r.status])).toEqual([
      ["pay", "failed"],
      ["later", "skipped"],
    ]);
  });

  it("is skipped when the journey it needs was itself skipped", async () => {
    const { deps } = makeDeps();
    const { results } = await runJourneys(
      [
        { ...journey("pay", 1, async () => undefined), needs: "missing" },
        { ...journey("later", 2, async () => undefined), needs: "pay" },
      ],
      deps,
    );
    expect(results.map((r) => r.status)).toEqual(["skipped", "skipped"]);
  });

  it("is skipped when the journey it needs was never selected", async () => {
    const { deps } = makeDeps();
    const { results } = await runJourneys(
      [{ ...journey("later", 1, async () => undefined), needs: "pay" }],
      deps,
    );
    expect(results[0]?.status).toBe("skipped");
  });
});

describe("the self-serve step", () => {
  it("waits once, before the first journey that needs it, and not before the ones ahead of it", async () => {
    const { deps, calls } = makeDeps();
    const journeys = [
      journey("invite", 1, async () => undefined),
      { ...journey("a", 2, async () => undefined), needsSelfServe: true },
      { ...journey("b", 3, async () => undefined), needsSelfServe: true },
    ];
    await runJourneys(journeys, deps);
    expect(calls.filter((c) => c === "pause")).toHaveLength(1);
    expect(calls.indexOf("open:invite")).toBeLessThan(calls.indexOf("pause"));
    expect(calls.indexOf("pause")).toBeLessThan(calls.indexOf("open:a"));
  });

  it("does not wait when no journey needs it", async () => {
    const { deps, calls } = makeDeps();
    await runJourneys([journey("invite", 1, async () => undefined)], deps);
    expect(calls).not.toContain("pause");
  });

  it("does not wait for a journey that is skipped", async () => {
    const { deps, calls } = makeDeps();
    await runJourneys(
      [{ ...journey("a", 1, async () => undefined), needs: "missing", needsSelfServe: true }],
      deps,
    );
    expect(calls).not.toContain("pause");
  });
});

describe("a self-serve step that fails", () => {
  it("skips the journeys that need it and their dependants, still runs the rest, and exits 1", async () => {
    const { deps, calls } = makeDeps();
    deps.pause = async () => {
      calls.push("pause");
      throw new Error("mode");
    };
    const journeys = [
      journey("invite", 1, async () => undefined),
      { ...journey("pay", 2, async () => undefined), needsSelfServe: true },
      { ...journey("after-pay", 3, async () => undefined), needs: "pay" },
      journey("other", 4, async () => undefined),
      { ...journey("pay-again", 5, async () => undefined), needsSelfServe: true },
    ];
    const { results, exitCode } = await runJourneys(journeys, deps);
    expect(calls.filter((c) => c === "pause")).toHaveLength(1);
    expect(results.map((r) => [r.name, r.status])).toEqual([
      ["invite", "passed"],
      ["pay", "skipped"],
      ["after-pay", "skipped"],
      ["other", "passed"],
      ["pay-again", "skipped"],
    ]);
    expect(calls).not.toContain("open:pay");
    expect(calls).not.toContain("open:pay-again");
    expect(exitCode).toBe(1);
  });
});

describe("createJourneyContext", () => {
  it("gives each try its own id for row names, short enough for a notice title", () => {
    const j = JOURNEYS[0] as Journey;
    const shared = base();
    const ids = Array.from(
      { length: 40 },
      () => createJourneyContext(shared, j, "x@y.invalid").tryId,
    );
    expect(new Set(ids).size).toBeGreaterThan(35);
    for (const id of ids) {
      // Letters only: All Contacts reads a search holding a digit as a telephone number.
      expect(id).toMatch(/^[a-z]+$/);
      expect(id.startsWith(shared.runId)).toBe(true);
      expect(`Proof notice ${id}`.length).toBeLessThanOrEqual(30);
    }
  });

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

describe("what the report says about a failed journey", () => {
  it("names the axe rule and impact, the request's method, id-free path and status, and the console category", async () => {
    const { deps, lines } = makeDeps();
    const watch = createCollector();
    watch.addRequest(
      "POST",
      "https://admin.example.test/v1/people/12345/view?x=1",
      500,
      "https://admin.example.test/people/12345",
    );
    watch.addConsole(
      "error",
      "Failed to load resource: the server responded with a status of 500 ()",
      "https://admin.example.test/people/12345",
    );
    deps.openPage = async (j) => ({
      page: {} as Page,
      counts: () => ({ console: 1, requests: 1 }),
      details: () => watch.snapshot(),
      close: async () => void j,
    });
    deps.makeContext = (j) => {
      const diagnostics = createCollector();
      diagnostics.addAxe("label", "critical", 2, "https://admin.example.test/", ["#name"]);
      return {
        journey: j,
        checks: { screens: 2, axe: 2 },
        diagnostics,
      } as unknown as JourneyContext;
    };
    const { results } = await runJourneys([journey("one", 1, async () => undefined)], deps);
    const result = results[0];
    expect(result?.status).toBe("failed");
    expect(result?.note).toContain("axe: label critical x2 on / at #name");
    expect(result?.note).toContain("POST /v1/people/:id/view 500 x1 on /people/:id");
    expect(result?.note).toContain("status of 500");
    expect(result?.diagnostics?.axe).toEqual([
      { rule: "label", impact: "critical", count: 2, screen: "/", targets: ["#name"] },
    ]);
    expect(result?.diagnostics?.requests).toEqual([
      {
        method: "POST",
        path: "/v1/people/:id/view",
        status: 500,
        screen: "/people/:id",
        count: 1,
      },
    ]);
    const shown = lines.join("");
    expect(shown).toContain("journey one: failed (problems:");
    for (const never of ["example", "12345", "?x=1", "https"]) {
      expect(shown).not.toContain(never);
      expect(JSON.stringify(result)).not.toContain(never);
    }
  });

  it("keeps the diagnostics out of a passing journey's result", async () => {
    const { deps } = makeDeps();
    const { results } = await runJourneys([journey("one", 1, async () => undefined)], deps);
    expect(results[0]?.diagnostics).toBeUndefined();
  });
});

describe("a resumed run", () => {
  it("counts journeys finished in the saved run for needs, and skips the self-serve step when told", async () => {
    const { deps, calls } = makeDeps();
    const onJourney: [string, boolean][] = [];
    const journeys = [
      { ...journey("family", 8, async () => undefined), needs: "checkout", needsSelfServe: true },
    ];
    const { results, exitCode } = await runJourneys(journeys, deps, {
      priorFinished: ["checkout"],
      skipSelfServe: true,
      onJourney: (result, finished) => void onJourney.push([result.name, finished]),
    });
    expect(results.map((r) => r.status)).toEqual(["passed"]);
    expect(exitCode).toBe(0);
    expect(calls).not.toContain("pause");
    expect(onJourney).toEqual([["family", true]]);
  });

  it("skips a journey whose need was not finished in the saved run", async () => {
    const { deps } = makeDeps();
    const { results } = await runJourneys(
      [{ ...journey("family", 8, async () => undefined), needs: "checkout" }],
      deps,
      { priorFinished: [] },
    );
    expect(results[0]?.status).toBe("skipped");
  });

  it("still runs the self-serve step on a resume that is not told to skip it", async () => {
    const { deps, calls } = makeDeps();
    await runJourneys(
      [{ ...journey("pay", 6, async () => undefined), needsSelfServe: true }],
      deps,
      { priorFinished: [], skipSelfServe: false },
    );
    expect(calls).toContain("pause");
  });

  it("reports each journey to the hook as it ends, finished or not", async () => {
    const { deps } = makeDeps();
    const seen: [string, boolean][] = [];
    await runJourneys(
      [
        journey("a", 1, async () => undefined),
        journey("b", 2, async () => {
          throw new Error("boom");
        }),
      ],
      deps,
      { onJourney: (result, finished) => void seen.push([result.name, finished]) },
    );
    expect(seen).toEqual([
      ["a", true],
      ["b", false],
    ]);
  });
});

describe("selectFrom", () => {
  it("keeps the named journey and every later one, in order", () => {
    expect(selectFrom(JOURNEYS, "people-family").map((j) => j.name)).toEqual([
      "people-family",
      "people-children",
      "pictures",
      "engagement-mass-times",
      "engagement-public",
      "forms-public",
      "app-member",
    ]);
  });
  it("refuses an unknown name", () => {
    expect(() => selectFrom(JOURNEYS, "nope")).toThrow();
  });
});

describe("the owner's pause in a run", () => {
  const passes = async () => undefined;
  const needsParish = async () => {
    const error = new Error("needs set-up: second parish");
    error.name = "NeedsSetUp";
    throw error;
  };
  const both = (member: Journey["run"] = passes, gift: Journey["run"] = passes) => [
    journey("before", 1, passes),
    journey("app-member", 12, member),
    journey("giving", 13, gift),
  ];

  it("comes once, before app-member", async () => {
    const { deps, calls } = makeDeps();
    deps.ownerPause = async (wanted) => {
      calls.push(`owner:${String(wanted.secondParish)}:${String(wanted.giving)}`);
      return [];
    };
    const { exitCode } = await runJourneys(both(), deps);
    expect(exitCode).toBe(0);
    expect(calls.filter((call) => call.startsWith("owner:"))).toEqual(["owner:true:true"]);
    expect(calls.indexOf("owner:true:true")).toBeGreaterThan(calls.indexOf("close:before"));
    expect(calls.indexOf("owner:true:true")).toBeLessThan(calls.indexOf("open:app-member"));
  });

  it("comes before giving in a resume that starts there, for giving only", async () => {
    const { deps, calls } = makeDeps();
    deps.ownerPause = async (wanted) => {
      calls.push(`owner:${String(wanted.secondParish)}:${String(wanted.giving)}`);
      return [];
    };
    await runJourneys(selectFrom(both(), "giving"), deps);
    expect(calls[0]).toBe("owner:false:true");
  });

  it("reports needs set-up as itself, never as passed, and exits non-zero", async () => {
    const { deps, calls } = makeDeps();
    deps.ownerPause = async () => ["second parish", "Stripe emails off"];
    const { results, exitCode } = await runJourneys(both(needsParish), deps);
    expect(results.map((result) => [result.name, result.status])).toEqual([
      ["before", "passed"],
      ["app-member", "needs set-up"],
      ["giving", "needs set-up"],
    ]);
    expect(results[2]?.note).toBe("needs set-up: Stripe emails off");
    expect(calls).not.toContain("open:giving");
    expect(calls).not.toContain("shot:app-member");
    expect(exitCode).toBe(1);
  });

  it("runs giving when only the second parish is missing", async () => {
    const { deps, calls } = makeDeps();
    deps.ownerPause = async () => ["second parish"];
    await runJourneys(both(needsParish), deps);
    expect(calls).toContain("open:giving");
  });

  it("still fails a journey that recorded problems before needing set-up", async () => {
    const { deps } = makeDeps();
    deps.openPage = async () => ({
      page: {} as Page,
      counts: () => ({ console: 1, requests: 0 }),
      close: async () => undefined,
    });
    const { results } = await runJourneys([journey("app-member", 12, needsParish)], deps);
    expect(results[0]?.status).toBe("failed");
    expect(results[0]?.note).toContain("needs set-up: second parish; problems: console");
  });

  it("reports a journey left out in its own words, waits for nothing of it, and passes", async () => {
    const { deps, calls } = makeDeps();
    deps.ownerPause = async (wanted) => {
      calls.push(`owner:${String(wanted.giving)}`);
      return [];
    };
    const { results, exitCode } = await runJourneys(both(), deps, { without: "giving" });
    expect(results.at(-1)).toMatchObject({ name: "giving", status: "left out" });
    expect(calls).toContain("owner:false");
    expect(calls).not.toContain("open:giving");
    expect(exitCode).toBe(0);
  });

  const withPayments = () => [...both(), journey("payments", 14, passes)];

  it("leaves payments out with giving, and reports neither as finished", async () => {
    const { deps, calls } = makeDeps();
    deps.ownerPause = async () => [];
    const ended: [string, string, boolean][] = [];
    const { exitCode } = await runJourneys(withPayments(), deps, {
      without: "giving",
      onJourney: (result, finished) => ended.push([result.name, result.status, finished]),
    });
    expect(ended.slice(2)).toEqual([
      ["giving", "left out", false],
      ["payments", "left out", false],
    ]);
    expect(calls).not.toContain("open:payments");
    expect(exitCode).toBe(0);
  });

  it("does not run payments without the set-up giving needs", async () => {
    const { deps, calls } = makeDeps();
    deps.ownerPause = async () => ["Stripe emails off"];
    const { results, exitCode } = await runJourneys(withPayments(), deps);
    expect(results.at(-1)).toMatchObject({
      name: "payments",
      status: "needs set-up",
      note: "needs set-up: Stripe emails off",
    });
    expect(calls).not.toContain("open:payments");
    expect(exitCode).toBe(1);
  });

  it("comes before payments when that is run without giving's journey", async () => {
    const { deps, calls } = makeDeps();
    deps.ownerPause = async (wanted) => {
      calls.push(`owner:${String(wanted.secondParish)}:${String(wanted.giving)}`);
      return [];
    };
    await runJourneys(selectFrom(withPayments(), "payments"), deps);
    expect(calls[0]).toBe("owner:false:true");
  });

  it("does not pause when the two were skipped", async () => {
    const { deps, calls } = makeDeps();
    deps.ownerPause = async () => {
      calls.push("owner");
      return [];
    };
    const member = { ...journey("app-member", 12, passes), needs: "billing-checkout" };
    await runJourneys([member], deps);
    expect(calls).not.toContain("owner");
  });
});
