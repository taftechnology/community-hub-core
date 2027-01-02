import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({
  signIns: 0,
  payments: "ready" as "ready" | "giving set-up",
}));

vi.mock("./owner-steps.js", async (original) => ({
  ...(await original<typeof import("./owner-steps.js")>()),
  secondParishAnswers: async () => true,
  ownerGiving: async (_page: unknown, ctx: { startEmailCode(): void }) => {
    world.signIns += 1;
    ctx.startEmailCode();
    return {
      state: async () => world.payments,
      openSetUp: async () => undefined,
      isOpen: () => false,
      end: async () => undefined,
    };
  },
}));

import { clearKnownValues } from "./filter.js";
import type { Journey, JourneyContext } from "./journey.js";
import { runLive, type LiveRun } from "./live.js";
import { createOut } from "./out.js";
import { stagingTarget } from "./target.js";

const ZONE = "staging.example.invalid";
const folder = mkdtempSync(join(tmpdir(), "live-pause-"));
const before = process.env.PROOF_OUT;
process.env.PROOF_OUT = folder;

afterAll(() => {
  if (before === undefined) {
    delete process.env.PROOF_OUT;
  } else {
    process.env.PROOF_OUT = before;
  }
  rmSync(folder, { recursive: true, force: true });
});

beforeEach(() => {
  clearKnownValues();
  world.signIns = 0;
  world.payments = "ready";
});

function named(name: string, order: number, events: string[]): Journey {
  return {
    name,
    order,
    identity: name.replace("-", ""),
    role: "community_admin",
    emailCodeBudget: 2,
    allow: { console: [], requests: [] },
    timeLimitMs: 5_000,
    run: async (_page, ctx) => {
      const parish = (ctx as { secondParish?: string }).secondParish;
      events.push(name === "app-member" && parish !== undefined ? `${name}:${parish}` : name);
    },
  };
}

function run(extra: Partial<LiveRun> = {}, names = ["app-member", "giving"]) {
  const seen: { name: string; page: unknown; ctx: Record<string, unknown> }[] = [];
  const pages: unknown[] = [];
  let closed = 0;
  let now = 0;
  const journey = (name: string, order: number): Journey => ({
    name,
    order,
    identity: name.replace("-", ""),
    role: "community_admin",
    emailCodeBudget: 2,
    allow: { console: [], requests: [] },
    timeLimitMs: 5_000,
    run: async (page, ctx: JourneyContext) => {
      seen.push({ name, page, ctx: ctx as unknown as Record<string, unknown> });
    },
  });
  const lines: string[] = [];
  const browser = {
    newContext: async () => ({
      newPage: async () => {
        const page = { on: () => undefined };
        pages.push(page);
        return page;
      },
      close: async () => void (closed += 1),
    }),
  };
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const done = runLive({
    target: { ...stagingTarget, inbox: () => ({}) as never },
    inputs: {
      accountId: "",
      zone: ZONE,
      apiUrl: `https://au.api.${ZONE}`,
      adminUrl: `https://admin.${ZONE}`,
      inboxBucket: "",
    },
    browser,
    journeys: names.map((name, at) => journey(name, 12 + at)),
    ownerEmail: `proof-owner-abcdefgh@inbox.${ZONE}`,
    communitySlug: "proof-0a1b2c3d",
    only: undefined,
    keep: true,
    out: createOut({
      stdout: { write: (text) => lines.push(text) },
      stderr: { write: (text) => lines.push(text) },
    }),
    pause: async () => undefined,
    sleep: async (ms) => void (now += ms),
    exitSource: { once: () => undefined, exit: () => undefined },
    owner: {
      openWindow: async () => ({ close: async () => undefined, isOpen: () => false }),
      tell: () => undefined,
    },
    ...extra,
  }).finally(() => vi.restoreAllMocks());
  return { done, seen, pages, lines, closed: () => closed };
}

describe("go's pause, wired into a run", () => {
  it("gives giving the page it signed in on, and app-member the second parish", async () => {
    const w = run();
    expect(await w.done).toBe(0);
    const [member, giving] = w.seen;
    expect(member?.ctx.secondParish).toBe("proof-0a1b2c3d-two");
    expect(member?.ctx.signedIn).toBeUndefined();
    expect(giving?.ctx.signedIn).toBe(true);
    expect(giving?.page).toBe(w.pages[0]);
    expect(world.signIns).toBe(1);
  });

  it("does not run giving without its set-up, and closes the page it held", async () => {
    world.payments = "giving set-up";
    const w = run();
    expect(await w.done).toBe(1);
    expect(w.seen.map((item) => item.name)).toEqual(["app-member"]);
    expect(w.lines.join("")).toContain("result giving: needs set-up");
    expect(w.closed()).toBe(2);
  });

  it("signs nobody in for --without giving, and reports it as left out", async () => {
    const w = run({ without: "giving" });
    expect(await w.done).toBe(0);
    expect(world.signIns).toBe(0);
    expect(w.lines.join("")).toContain("result giving: left out");
    expect(w.lines.join("")).not.toContain("result giving: passed");
  });
});

describe("go and payments", () => {
  it("signs payments in on the page it held, when giving is not run", async () => {
    const w = run({}, ["payments"]);
    expect(await w.done).toBe(0);
    expect(w.seen[0]?.ctx.signedIn).toBe(true);
    expect(w.seen[0]?.page).toBe(w.pages[0]);
  });

  it("leaves payments out with --without giving", async () => {
    const w = run({ without: "giving" }, ["giving", "payments"]);
    expect(await w.done).toBe(0);
    expect(w.seen).toEqual([]);
    expect(w.lines.join("")).toContain("result payments: left out");
    expect(w.lines.join("")).not.toContain("result payments: passed");
  });

  it("prints the emails of the last 24 hours just before payments", async () => {
    const w = run({ emailsSentInLastDay: async () => 37 }, ["giving", "payments"]);
    expect(await w.done).toBe(0);
    const text = w.lines.join("");
    const at = text.indexOf("emails sent in the last 24 hours: 37");
    expect(at).toBeGreaterThan(text.indexOf("journey giving: passed"));
    expect(at).toBeLessThan(text.indexOf("journey payments: passed"));
    expect(text.split("last 24 hours")).toHaveLength(2);
  });

  it("still runs payments when that figure can't be read", async () => {
    const w = run(
      {
        emailsSentInLastDay: async () => {
          throw new Error("quota");
        },
      },
      ["payments"],
    );
    expect(await w.done).toBe(0);
    expect(w.seen.map((item) => item.name)).toEqual(["payments"]);
  });
});

describe("a rehearsal's second parish", () => {
  const parish = (events: string[]) => ({
    slug: "proof-0a1b2c3d-two",
    add: async () => void events.push("add"),
  });

  it("is added after billing-checkout has passed, as go's owner adds it", async () => {
    const events: string[] = [];
    const w = run({
      owner: undefined,
      secondParish: parish(events),
      journeys: [
        named("billing-checkout", 5, events),
        named("settings", 7, events),
        named("app-member", 12, events),
      ],
    });
    await w.done;
    expect(events.slice(0, 3)).toEqual(["billing-checkout", "add", "settings"]);
  });

  it("is added before app-member when billing-checkout is not run", async () => {
    const events: string[] = [];
    const w = run({
      owner: undefined,
      secondParish: parish(events),
      journeys: [named("settings", 7, events), named("app-member", 12, events)],
    });
    await w.done;
    expect(events).toEqual(["settings", "add", "app-member:proof-0a1b2c3d-two"]);
  });
});
