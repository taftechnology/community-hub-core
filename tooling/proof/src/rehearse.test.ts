import { afterEach, describe, expect, it } from "vitest";
import { LocalStackError } from "@community-hub/local-stack/errors";
import { LOCAL_PROOF_INBOX_DOMAIN, LOCAL_PROOF_ZONE } from "@community-hub/local-stack/server";

import type { BrowserHandle } from "./cli.js";
import { reportMarkdown } from "./evidence.js";
import { clearKnownValues, refusedKinds } from "./filter.js";
import { LOCAL_ZONE } from "./local-names.js";
import type { Out } from "./out.js";
import {
  createCleanup,
  rehearseCommand,
  type RehearsalStack,
  type RehearseDeps,
  type RehearseRun,
} from "./rehearse.js";
import { createLocalTarget } from "./target.js";

afterEach(() => {
  clearKnownValues();
});

function recordingOut() {
  const lines: string[] = [];
  const out: Out = {
    log: (line) => void lines.push(line),
    error: (error, step) => void lines.push(`error at ${step}: ${String(error)}`),
    json: (value) => JSON.stringify(value),
  };
  return { out, lines };
}

function fakeProc() {
  const listeners = new Map<string, () => void>();
  const exits: number[] = [];
  return {
    proc: {
      once: (event: string, listener: () => void) => void listeners.set(event, listener),
      off: (event: string) => void listeners.delete(event),
      exit: (code: number) => void exits.push(code),
    },
    fire: (event: string) => listeners.get(event)?.(),
    exits,
  };
}

function world(
  script: {
    start?: () => Promise<void>;
    provisionWord?: string;
    modeWord?: string;
    firstCode?: number;
    resumeCode?: number;
    hasState?: boolean;
    emails?: number;
    resumeEmails?: number;
    invitations?: number;
    resumeInvitations?: number;
    /** The sign-in codes sent by the end of these journeys, each told as it ends. */
    byJourney?: Readonly<Record<string, number>>;
  } = {},
) {
  const calls: string[] = [];
  const runs: RehearseRun[] = [];
  let atThatMoment: number | undefined;
  const target = createLocalTarget({ sink: { records: () => [] } });
  const stack: RehearsalStack = {
    target,
    inputs: {
      accountId: "",
      zone: LOCAL_ZONE,
      apiUrl: "https://api.localhost",
      adminUrl: "https://admin.localhost",
      inboxBucket: "",
    },
    async provision() {
      calls.push("provision");
      return script.provisionWord ?? "created";
    },
    async setSelfServe() {
      calls.push("mode");
      return script.modeWord ?? "none";
    },
    async addSecondParish(_organisation, slug) {
      calls.push("second-parish");
      expect(slug).toMatch(/^proof-[0-9a-f]{8}-two$/);
    },
    giving: {
      recordStripeEmailsOff: async () => undefined,
      refundInStripe: async () => undefined,
    },
    emailCounts: (): Record<string, number> =>
      atThatMoment === undefined
        ? {
            otp:
              (script.emails ?? 20) +
              (runs.some((run) => run.resume !== undefined) ? (script.resumeEmails ?? 0) : 0),
            giving_receipt: 4,
            ...(script.invitations === undefined
              ? {}
              : {
                  invitation:
                    script.invitations +
                    (runs.some((run) => run.resume !== undefined)
                      ? (script.resumeInvitations ?? 0)
                      : 0),
                }),
          }
        : { otp: atThatMoment },
  };
  const browser: BrowserHandle = {
    close: async () => void calls.push("browser-closed"),
  };
  const proc = fakeProc();
  const deps: RehearseDeps = {
    async startStack(cleanup) {
      calls.push("start");
      cleanup.add(async () => void calls.push("stopped"));
      await script.start?.();
      return stack;
    },
    async launchBrowser(given) {
      calls.push(`browser:${given.name}`);
      return browser;
    },
    async runJourneys(run) {
      runs.push(run);
      calls.push(run.resume === undefined ? "journeys" : "resume");
      if (run.resume === undefined) {
        await run.pause("step");
      }
      for (const [name, sent] of Object.entries(script.byJourney ?? {})) {
        // The resume's own journeys must not move the figure.
        atThatMoment = sent;
        run.journeyEnded?.(name);
        atThatMoment = undefined;
      }
      return run.resume === undefined ? (script.firstCode ?? 0) : (script.resumeCode ?? 0);
    },
    loadResume: (dir, from) =>
      script.hasState === false
        ? undefined
        : ({ dir, from, state: {}, plan: {} } as unknown as NonNullable<
            ReturnType<RehearseDeps["loadResume"]>
          >),
    env: {},
    proc: proc.proc,
  };
  return { deps, calls, runs, proc };
}

describe("rehearse: tools that are missing or busy", () => {
  it("prints docker when Docker is down, and stops what it started", async () => {
    const { out, lines } = recordingOut();
    const w = world({
      start: async () => {
        throw new LocalStackError("docker", "docker is not installed or not running");
      },
    });
    expect(await rehearseCommand({ keep: false }, w.deps, out)).toBe(1);
    expect(lines).toEqual(["docker"]);
    expect(w.calls).toEqual(["start", "stopped"]);
  });

  it("prints port-busy and the port", async () => {
    const { out, lines } = recordingOut();
    const w = world({
      start: async () => {
        throw new LocalStackError("port-busy", "port 8443 is already in use", 8443);
      },
    });
    expect(await rehearseCommand({ keep: false }, w.deps, out)).toBe(1);
    expect(lines).toEqual(["port-busy 8443"]);
  });

  it("prints openssl when the openssl CLI is missing", async () => {
    const { out, lines } = recordingOut();
    const w = world({
      start: async () => {
        throw new LocalStackError("openssl", "openssl is not installed or not on PATH");
      },
    });
    expect(await rehearseCommand({ keep: false }, w.deps, out)).toBe(1);
    expect(lines).toEqual(["openssl"]);
  });
});

describe("rehearse: a full run", () => {
  it("starts, provisions, runs on the local target, checks resume, then stops", async () => {
    const { out, lines } = recordingOut();
    const w = world();
    expect(await rehearseCommand({ keep: false }, w.deps, out)).toBe(0);
    expect(w.calls).toEqual([
      "start",
      "provision",
      "browser:local",
      "journeys",
      "mode",
      "resume",
      "browser-closed",
      "stopped",
    ]);
    expect(lines).toContain("provision: created");
    expect(lines).toContain("mode: none");
    expect(w.runs.map((run) => run.target.name)).toEqual(["local", "local"]);
    expect(w.runs[1]?.resume?.from).toBe("engagement-public");
    // The set-up code is spent in the first pass and is not given to the resume.
    expect(w.runs[0]?.setupCode).toBeDefined();
    expect(w.runs[1]?.setupCode).toBeUndefined();
  });

  it("counts the emails of the last 24 hours in its own mail sink, also on the resume", async () => {
    const { out } = recordingOut();
    const w = world();
    await rehearseCommand({ keep: false }, w.deps, out);
    expect(w.runs).toHaveLength(2);
    for (const run of w.runs) {
      // 20 codes and 4 receipts, whatever their kind.
      expect(await run.emailsSentInLastDay()).toBe(24);
    }
  });

  it("adds the second parish itself and does giving's two parts, never waiting", async () => {
    const { out } = recordingOut();
    const w = world();
    await rehearseCommand({ keep: false }, w.deps, out);
    for (const run of w.runs) {
      expect(run.secondParish?.slug).toBe(`${run.communitySlug}-two`);
      expect(run.giving).toBeDefined();
      expect(run).not.toHaveProperty("owner");
    }
  });

  it("adds the second parish only when asked, and only once across the resume", async () => {
    const { out } = recordingOut();
    const w = world();
    await rehearseCommand({ keep: false }, w.deps, out);
    expect(w.calls).not.toContain("second-parish");
    for (const run of w.runs) {
      await run.secondParish?.add();
      await run.secondParish?.add();
    }
    expect(w.calls.filter((call) => call === "second-parish")).toHaveLength(1);
  });

  it("prints the emails by kind, and passes at 140 in a full run", async () => {
    const { out, lines } = recordingOut();
    expect(await rehearseCommand({ keep: false }, world({ emails: 136 }).deps, out)).toBe(0);
    expect(lines).toContain("emails: 140 (giving_receipt 4, otp 136)");
  });

  it("fails above 140 emails in a full run", async () => {
    const { out, lines } = recordingOut();
    expect(await rehearseCommand({ keep: false }, world({ emails: 137 }).deps, out)).toBe(1);
    expect(lines).toContain("emails: over the limit of 140");
  });

  it("passes at 80 emails by the end of giving, and fails above", async () => {
    const at = recordingOut();
    const passing = world({ byJourney: { giving: 80 } });
    expect(await rehearseCommand({ keep: false }, passing.deps, at.out)).toBe(0);
    expect(at.lines).toContain("emails by the end of giving: 80 (otp 80)");

    const above = recordingOut();
    const failing = world({ byJourney: { giving: 81 } });
    expect(await rehearseCommand({ keep: false }, failing.deps, above.out)).toBe(1);
    expect(above.lines).toContain("emails by the end of giving: 81 (otp 81)");
    expect(above.lines).toContain("emails by the end of giving: over the limit of 80");
  });

  it("counts to the end of payments once there is such a journey", async () => {
    const at = recordingOut();
    const passing = world({ byJourney: { giving: 70, payments: 80 } });
    expect(await rehearseCommand({ keep: false }, passing.deps, at.out)).toBe(0);
    expect(at.lines).toContain("emails by the end of payments: 80 (otp 80)");

    const above = recordingOut();
    const failing = world({ byJourney: { giving: 70, payments: 81 } });
    expect(await rehearseCommand({ keep: false }, failing.deps, above.out)).toBe(1);
    expect(above.lines).toContain("emails by the end of payments: over the limit of 80");
  });

  it("counts the full run and the resume apart, and limits the full run only", async () => {
    const { out, lines } = recordingOut();
    const w = world({ emails: 30, resumeEmails: 200 });
    expect(await rehearseCommand({ keep: false }, w.deps, out)).toBe(0);
    expect(lines).toContain("emails: 34 (giving_receipt 4, otp 30)");
    expect(lines).toContain("emails in the resume check: 200 (otp 200)");
  });

  it("counts invitations over the full run and the resume check together, up to 20", async () => {
    const at = recordingOut();
    const passing = world({ invitations: 17, resumeInvitations: 3 });
    expect(await rehearseCommand({ keep: false }, passing.deps, at.out)).toBe(0);
    expect(at.lines).toContain("invitations: 20");

    const above = recordingOut();
    const failing = world({ invitations: 17, resumeInvitations: 4 });
    expect(await rehearseCommand({ keep: false }, failing.deps, above.out)).toBe(1);
    expect(above.lines).toContain("invitations: 21");
    expect(above.lines).toContain("invitations: over the limit of 20");
  });

  it("never prints the set-up code, the owner address or a slug", async () => {
    const { out, lines } = recordingOut();
    const w = world();
    await rehearseCommand({ keep: false }, w.deps, out);
    const run = w.runs[0] as RehearseRun;
    for (const secret of [
      run.setupCode ?? "",
      run.ownerEmail,
      run.organisationSlug,
      run.communitySlug,
    ]) {
      expect(lines.join("\n")).not.toContain(secret);
    }
    expect(refusedKinds(run.setupCode ?? "")).toContain("secret-value");
    expect(run.ownerEmail).toMatch(/^proof-owner-[a-z]{8}@inbox\.proof\.localhost$/);
  });

  it("uses the zone the local stack's proof inbox domain is made from", () => {
    expect(LOCAL_ZONE).toBe(LOCAL_PROOF_ZONE);
    expect(LOCAL_PROOF_INBOX_DOMAIN).toBe(`inbox.${LOCAL_ZONE}`);
  });

  it("makes an owner address that provision-owner's anchored check accepts on the stack's domain", async () => {
    const { out } = recordingOut();
    const w = world();
    await rehearseCommand({ keep: false }, w.deps, out);
    const run = w.runs[0] as RehearseRun;
    const escaped = LOCAL_PROOF_INBOX_DOMAIN.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
    expect(new RegExp(`^proof-owner-[a-z]{4,20}@${escaped}$`).test(run.ownerEmail)).toBe(true);
  });

  it("stops without opening a browser when provisioning does not say created", async () => {
    const { out, lines } = recordingOut();
    const w = world({ provisionWord: "proof" });
    expect(await rehearseCommand({ keep: false }, w.deps, out)).toBe(1);
    expect(lines).toContain("provision-failed proof");
    expect(w.calls).toEqual(["start", "provision", "stopped"]);
  });

  it("requires the billing state none at the pause, as go does on staging", async () => {
    const { out, lines } = recordingOut();
    const w = world({ modeWord: "ok" });
    let thrown = false;
    w.deps.runJourneys = async (run) => {
      try {
        await run.pause("step");
      } catch {
        thrown = true;
      }
      return 1;
    };
    expect(await rehearseCommand({ keep: false }, w.deps, out)).toBe(1);
    expect(thrown).toBe(true);
    expect(lines).toContain("mode-failed ok");
  });

  it("fails a full rehearsal that left no state to resume", async () => {
    const { out, lines } = recordingOut();
    const w = world({ hasState: false });
    expect(await rehearseCommand({ keep: false }, w.deps, out)).toBe(1);
    expect(w.calls).not.toContain("resume");
    expect(lines).toContain("resume check: missing");
  });

  it("skips the resume check for one journey that left no state", async () => {
    const { out, lines } = recordingOut();
    const w = world({ hasState: false });
    expect(await rehearseCommand({ only: "auth-owner", keep: false }, w.deps, out)).toBe(0);
    expect(w.calls).not.toContain("resume");
    expect(lines).toContain("resume check: skipped");
  });

  it("fails when the resume check fails, and passes --only and --keep on", async () => {
    const { out } = recordingOut();
    const w = world({ resumeCode: 1 });
    expect(await rehearseCommand({ keep: true, only: "people-family" }, w.deps, out)).toBe(1);
    expect(w.runs[0]?.only).toBe("people-family");
    expect(w.runs[0]?.keep).toBe(true);
  });

  it("stops the stack on Ctrl-C and on a terminate signal, and exits with the shell's codes", async () => {
    const { out } = recordingOut();
    const w = world();
    let fired = false;
    w.deps.runJourneys = async () => {
      if (!fired) {
        fired = true;
        w.proc.fire("SIGINT");
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      return 1;
    };
    await rehearseCommand({ keep: false }, w.deps, out);
    expect(w.calls.filter((call) => call === "stopped")).toEqual(["stopped"]);
    expect(w.proc.exits).toEqual([130]);
  });
});

describe("the cleanup list", () => {
  it("runs the last added first, once, and survives a failing step", async () => {
    const order: string[] = [];
    const cleanup = createCleanup();
    cleanup.add(() => void order.push("first"));
    cleanup.add(() => {
      throw new Error("boom");
    });
    cleanup.add(async () => void order.push("third"));
    await cleanup.run();
    await cleanup.run();
    expect(order).toEqual(["third", "first"]);
  });

  it("runs a step added after the stop began, at once and once, and a later run waits for it", async () => {
    const order: string[] = [];
    const cleanup = createCleanup();
    cleanup.add(() => void order.push("first"));
    const stopping = cleanup.run();
    let finished = false;
    cleanup.add(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push("late");
      finished = true;
    });
    await stopping;
    await cleanup.run();
    expect(finished).toBe(true);
    await cleanup.run();
    expect(order).toEqual(["first", "late"]);
  });
});

describe("the report", () => {
  it("says target: local for a local run", () => {
    const text = reportMarkdown({ run: "abcdefgh", target: "local", journeys: [] });
    expect(text).toContain("target: local");
  });

  it("is unchanged for a run that names no target", () => {
    expect(reportMarkdown({ run: "abcdefgh", journeys: [] })).not.toContain("target:");
  });
});
