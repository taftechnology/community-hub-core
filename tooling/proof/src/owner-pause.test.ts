import { describe, expect, it } from "vitest";

import {
  PAUSE_LIMIT_MS,
  PAUSE_POLL_MS,
  secondParishSlug,
  waitForOwner,
  type OwnerPauseDeps,
  type PaymentsState,
} from "./owner-pause.js";

const SLUG = "proof-0a1b2c3d";

interface Script {
  /** When, on the fake clock, the second parish starts to answer. */
  parishAt?: number;
  setUpAt?: number;
  emailsAt?: number;
  /** How many times opening the set-up page fails first. */
  openFails?: number;
  /** When each window that is opened closes again: a return to the admin, or by hand. */
  closesAt?: number[];
  wanted?: { parish?: boolean; giving?: boolean };
  /** Until then, asking whether the second parish answers fails. */
  parishFailsUntil?: number;
}

function world(script: Script = {}) {
  let now = 0;
  let failures = script.openFails ?? 0;
  const calls: string[] = [];
  const logs: string[] = [];
  const told: string[] = [];
  const sleeps: number[] = [];
  const openedAt: number[] = [];
  let windows = 0;
  let mostAtOnce = 0;
  let closesAt = Number.POSITIVE_INFINITY;
  const isOpen = () => {
    if (windows > 0 && now >= closesAt) {
      windows = 0;
    }
    return windows > 0;
  };
  const at = (when: number | undefined) => when !== undefined && now >= when;
  const deps: OwnerPauseDeps = {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    log: (line) => logs.push(line),
    tell: (line) => told.push(line),
    communitySlug: SLUG,
    ...(script.wanted?.parish === false
      ? {}
      : {
          secondParish: {
            answers: async () => {
              if (now < (script.parishFailsUntil ?? 0)) {
                throw new Error("no answer");
              }
              return at(script.parishAt);
            },
          },
        }),
    ...(script.wanted?.giving === false
      ? {}
      : {
          giving: {
            state: async (): Promise<PaymentsState> =>
              !at(script.setUpAt)
                ? "giving set-up"
                : at(script.emailsAt)
                  ? "ready"
                  : "Stripe emails off",
            openSetUp: async () => {
              calls.push("open");
              if (failures > 0) {
                failures -= 1;
                throw new Error("https://connect.stripe.com/secret");
              }
              isOpen();
              windows += 1;
              mostAtOnce = Math.max(mostAtOnce, windows);
              closesAt = script.closesAt?.[openedAt.length] ?? Number.POSITIVE_INFINITY;
              openedAt.push(now);
            },
            isOpen,
            end: async () => void calls.push("end"),
          },
        }),
  };
  return { deps, calls, logs, told, sleeps, now: () => now, openedAt, most: () => mostAtOnce };
}

describe("the owner's pause", () => {
  it("does not wait, or say anything, when everything is already there", async () => {
    const w = world({ parishAt: 0, setUpAt: 0, emailsAt: 0 });
    expect(await waitForOwner(w.deps)).toEqual([]);
    expect(w.sleeps).toEqual([]);
    expect(w.logs).toEqual([]);
    expect(w.told).toEqual([]);
    expect(w.calls).toEqual(["end"]);
  });

  it("goes on as soon as all the parts are there, checking every 15 seconds", async () => {
    const w = world({ parishAt: 30_000, setUpAt: 45_000, emailsAt: 75_000 });
    expect(await waitForOwner(w.deps)).toEqual([]);
    expect(w.sleeps).toEqual([15_000, 15_000, 15_000, 15_000, 15_000]);
    expect(w.logs).toEqual([
      "waiting for the owner: second parish, giving set-up, Stripe emails off",
      "waiting for the owner: giving set-up, Stripe emails off",
      "waiting for the owner: Stripe emails off",
      "owner: everything is there",
    ]);
    // Set-up is opened once, and the window is closed at the end.
    expect(w.calls).toEqual(["open", "end"]);
  });

  it("keeps waiting when asking for the second parish fails, and never counts it as there", async () => {
    const never = world({ parishFailsUntil: Number.POSITIVE_INFINITY, setUpAt: 0, emailsAt: 0 });
    expect(await waitForOwner(never.deps)).toEqual(["second parish"]);
    expect(never.now()).toBe(PAUSE_LIMIT_MS);

    const later = world({ parishFailsUntil: 45_000, parishAt: 0, setUpAt: 0, emailsAt: 0 });
    expect(await waitForOwner(later.deps)).toEqual([]);
    expect(later.now()).toBe(45_000);
  });

  it("tells the owner the exact slug to use, once", async () => {
    const w = world({ parishAt: 15_000, setUpAt: 15_000, emailsAt: 30_000 });
    await waitForOwner(w.deps);
    expect(w.told).toHaveLength(3);
    expect(w.told[0]).toContain(`enter ${SLUG}-two as the Community slug`);
    expect(w.logs.join("\n")).not.toContain(SLUG);
  });

  it.each([
    ["the second parish", { setUpAt: 0, emailsAt: 0 }, ["second parish"]],
    ["giving set-up", { parishAt: 0 }, ["giving set-up", "Stripe emails off"]],
    ["the Stripe record", { parishAt: 0, setUpAt: 0 }, ["Stripe emails off"]],
    ["all of it", {}, ["second parish", "giving set-up", "Stripe emails off"]],
  ])("gives up after 30 minutes without %s, and names it", async (_name, script, missing) => {
    const w = world(script);
    expect(await waitForOwner(w.deps)).toEqual(missing);
    expect(w.now()).toBe(30 * 60 * 1000);
    expect(PAUSE_LIMIT_MS).toBe(30 * 60 * 1000);
    expect(PAUSE_POLL_MS).toBe(15_000);
    expect(w.logs.at(-1)).toBe(
      `the owner's 30 minutes are over, needs set-up: ${missing.join(", ")}`,
    );
    expect(w.calls.at(-1)).toBe("end");
  });

  it("waits only for what the run asked for", async () => {
    const parish = world({ parishAt: 0, wanted: { giving: false } });
    expect(await waitForOwner(parish.deps)).toEqual([]);
    expect(parish.calls).toEqual([]);
    const giving = world({ setUpAt: 0, emailsAt: 0, wanted: { parish: false } });
    expect(await waitForOwner(giving.deps)).toEqual([]);
  });

  it("tries to open the set-up page again, without repeating what failed", async () => {
    const w = world({ parishAt: 0, setUpAt: 30_000, emailsAt: 30_000, openFails: 1 });
    expect(await waitForOwner(w.deps)).toEqual([]);
    expect(w.calls).toEqual(["open", "open", "end"]);
    expect([...w.logs, ...w.told].join("\n")).not.toContain("secret");
  });

  const AGAIN = "giving: the set-up is not finished; opening Stripe's page again";

  it("reopens once, a full check after the window closed with the set-up unfinished", async () => {
    // Back at the admin after 20s, seen at 30s: reopened at 45s, not at 30s.
    const w = world({ parishAt: 0, setUpAt: 60_000, emailsAt: 60_000, closesAt: [20_000] });
    expect(await waitForOwner(w.deps)).toEqual([]);
    expect(w.openedAt).toEqual([0, 45_000]);
    expect(w.logs.filter((line) => line === AGAIN)).toHaveLength(1);
  });

  it("opens again each time it is closed by hand", async () => {
    const w = world({ parishAt: 0, closesAt: [1, 40_000] });
    await waitForOwner(w.deps);
    expect(w.openedAt).toEqual([0, 30_000, 60_000]);
    expect(w.most()).toBe(1);
  });

  it("does not reopen when the result arrives just after the return", async () => {
    const w = world({ parishAt: 0, setUpAt: 45_000, emailsAt: 45_000, closesAt: [20_000] });
    expect(await waitForOwner(w.deps)).toEqual([]);
    expect(w.openedAt).toEqual([0]);
    expect(w.logs).not.toContain(AGAIN);
  });

  it("never has two windows while one is open", async () => {
    const w = world({ parishAt: 0 });
    await waitForOwner(w.deps);
    expect(w.openedAt).toEqual([0]);
    expect(w.most()).toBe(1);
  });

  it.each([
    [PAUSE_LIMIT_MS - 75_000, [0, PAUSE_LIMIT_MS - 60_000]],
    [PAUSE_LIMIT_MS - 60_000, [0]],
  ])("opens nothing with under 60 seconds left (closed at %i)", async (closed, opened) => {
    const w = world({ parishAt: 0, closesAt: [closed] });
    await waitForOwner(w.deps);
    expect(w.openedAt).toEqual(opened);
  });

  it("makes the slug only from a run's own", () => {
    expect(secondParishSlug(SLUG)).toBe(`${SLUG}-two`);
    expect(() => secondParishSlug("st-marys")).toThrow();
  });
});
