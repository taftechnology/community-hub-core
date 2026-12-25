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

function run(extra: Partial<LiveRun> = {}) {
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
    journeys: [journey("app-member", 12), journey("giving", 13)],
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
