import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CLEANUP_CAP_MS } from "./evidence.js";
import { clearKnownValues, refusedKinds } from "./filter.js";
import {
  GoFailure,
  generateRunIdentity,
  goCommand,
  type GoAws,
  type GoDeps,
  type GoRun,
} from "./go.js";
import { createLimiter } from "./limits.js";
import { createCollector } from "./diagnostics.js";
import { runJourneys } from "./runner.js";
import { runIdFromOwner } from "./live.js";
import type { Out } from "./out.js";
import type { PreflightDeps } from "./preflight.js";
import { SecretStore } from "./secrets.js";
import { buildState, writeState } from "./state.js";

const PROD = "prod.example.invalid";
const STAGING = "staging.example.invalid";
const ACCOUNT = "111111111111";
const BUCKET = "ch-staging-proof-inbox-20261206abc";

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

interface Script {
  buckets?: string[];
  hasDomain?: boolean;
  /** How many describe calls still find the secret, after the delete. */
  goneAfter?: number;
  busyForever?: boolean;
  provisionWord?: string | undefined;
  modeWord?: string | undefined;
  waitStopped?: (taskId: string, which: string) => Promise<void>;
  deleteSecret?: () => Promise<void>;
  /** Runs inside the create call, before the secret exists. It may hold or reject. */
  createSecret?: () => Promise<void>;
  inboxOlder?: number;
}

function makeWorld(script: Script = {}) {
  const calls: string[] = [];
  let now = 0;
  const secrets = new Set<string>();
  let afterDelete = 0;
  let deleted = false;
  const state: { secretValue: string; secretName: string; kms: string } = {
    secretValue: "",
    secretName: "",
    kms: "",
  };
  const taskKinds = new Map<string, string>();
  let taskCount = 0;

  const aws: GoAws = {
    async callerAccount() {
      calls.push("sts");
      return ACCOUNT;
    },
    async listInboxBuckets() {
      calls.push("buckets");
      return script.buckets ?? [BUCKET];
    },
    async emailsSentInLastDay() {
      return 12;
    },
    async serviceHasInboxDomain() {
      calls.push("task-definition");
      return script.hasDomain ?? true;
    },
    async secretExists(name) {
      calls.push("exists");
      if (script.busyForever === true) {
        return true;
      }
      if (deleted) {
        afterDelete += 1;
        return afterDelete <= (script.goneAfter ?? 0);
      }
      return secrets.has(name);
    },
    async createProvisionSecret(name, value) {
      calls.push("create");
      await script.createSecret?.();
      state.secretName = name;
      state.secretValue = value;
      secrets.add(name);
      return "arn:aws:secretsmanager:ap-southeast-2:111111111111:secret:synthetic";
    },
    async deleteSecret(name) {
      calls.push("delete");
      await script.deleteSecret?.();
      secrets.delete(name);
      deleted = true;
    },
    async runOneOff(oneOff) {
      const kind = oneOff.command.some((part) => part.endsWith("provision-owner.js"))
        ? "provision"
        : "mode";
      calls.push(`run:${kind}`);
      if (kind === "provision") {
        expect(oneOff.env?.PROVISION_SECRET_ARN).toBeDefined();
      } else {
        state.kms = oneOff.command.join(" ");
      }
      taskCount += 1;
      const id = `task${taskCount}`;
      taskKinds.set(id, kind);
      return id;
    },
    async waitStopped(taskId) {
      const kind = taskKinds.get(taskId) ?? "?";
      calls.push(`wait:${kind}`);
      await script.waitStopped?.(taskId, kind);
    },
    async firstLogWord(taskId) {
      const kind = taskKinds.get(taskId) ?? "?";
      calls.push(`log:${kind}`);
      return kind === "provision"
        ? "provisionWord" in script
          ? script.provisionWord
          : "created"
        : "modeWord" in script
          ? script.modeWord
          : "none";
    },
  };

  const preflightDeps: PreflightDeps = {
    zones: { prod: PROD, staging: STAGING },
    now: () => new Date("2026-12-07T10:00:00Z"),
    callerAccount: async () => {
      calls.push("pf:sts");
      return ACCOUNT;
    },
    hostedZone: async () => {
      calls.push("pf:route53");
      return { name: `${STAGING}.`, isPrivate: false };
    },
    describeCluster: async () => {
      calls.push("pf:ecs");
      return { status: "ACTIVE", runningTasks: 1 };
    },
    activeRuleSet: async () => {
      calls.push("pf:ses");
      return { name: "ch-staging-proof", recipientSets: [[`inbox.${STAGING}`]] };
    },
    listInbox: async () => {
      calls.push("pf:list");
      return Array.from({ length: script.inboxOlder ?? 0 }, (_unused, i) => ({
        key: `mail/${i}`,
        lastModified: new Date("2026-12-06T10:00:00Z"),
      }));
    },
    deleteInbox: async () => {
      calls.push("pf:delete-inbox");
    },
    confirmClear: async () => false,
  };

  const listeners = new Map<string, () => void>();
  const exits: number[] = [];
  const removed: string[] = [];
  const proc = {
    once: (event: string, listener: () => void) => void listeners.set(event, listener),
    off: (event: string) => void removed.push(event),
    exit: (code: number) => void exits.push(code),
  };

  const runs: GoRun[] = [];
  const deps: GoDeps = {
    aws,
    zones: { prod: PROD, staging: STAGING },
    preflightDeps(_bucket, _account, confirmClear) {
      return { ...preflightDeps, confirmClear };
    },
    clock: {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
    proc,
    async launchBrowser() {
      calls.push("browser");
      return { close: async () => void calls.push("browser:close") };
    },
    async runJourneys(run) {
      runs.push(run);
      calls.push("journeys");
      await run.pause("self-serve step");
      calls.push("billing");
      return 0;
    },
  };
  return { deps, calls, state, runs, listeners, exits, removed };
}

describe("pnpm proof go", () => {
  it("runs in order: preflight, task definition, name free, create, run, wait, read, delete, gone, journeys, mode before billing", async () => {
    const world = makeWorld();
    const { out, lines } = recordingOut();
    const exit = await goCommand({ keep: false }, world.deps, out);
    expect(exit).toBe(0);
    const order = world.calls.filter((call) => !call.startsWith("pf:"));
    expect(order).toEqual([
      "sts",
      "buckets",
      "task-definition",
      "exists", // the name is free
      "create",
      "run:provision",
      "wait:provision",
      "log:provision",
      "delete",
      "exists", // and it is gone
      "browser",
      "journeys",
      "run:mode",
      "wait:mode",
      "log:mode",
      "billing",
      "browser:close",
    ]);
    // Preflight ran in full before anything of the provisioning.
    expect(world.calls.indexOf("pf:list")).toBeLessThan(world.calls.indexOf("task-definition"));
    expect(world.state.kms).toContain("billing-admin.js mode");
    expect(world.state.kms.endsWith(" self_serve")).toBe(true);
    expect(lines).toContain("provision: created");
    expect(lines).toContain("secret deleted=true");
    expect(lines).toContain("mode: none");
    expect(world.removed.sort()).toEqual(["SIGHUP", "SIGINT", "SIGTERM"]);
  });

  it("puts the generated values in the secret and hands the journeys the same ones", async () => {
    const world = makeWorld();
    const { out } = recordingOut();
    await goCommand({ keep: true, only: "auth-owner" }, world.deps, out);
    const secret = JSON.parse(world.state.secretValue) as {
      organisationSlug: string;
      communitySlug: string;
      email: string;
      proof: { setupCode: string };
    };
    expect(Object.keys(secret).sort()).toEqual([
      "communitySlug",
      "email",
      "organisationSlug",
      "proof",
    ]);
    expect(Object.keys(secret.proof)).toEqual(["setupCode"]);
    expect(world.state.secretName).toBe("ch-staging-provision-owner");
    const [run] = world.runs;
    expect(run?.ownerEmail).toBe(secret.email);
    expect(run?.communitySlug).toBe(secret.communitySlug);
    expect(run?.setupCode).toBe(secret.proof.setupCode);
    expect(run?.only).toBe("auth-owner");
    expect(run?.keep).toBe(true);
    expect(run?.inputs.zone).toBe(STAGING);
    expect(run?.inputs.apiUrl).toBe(`https://au.api.${STAGING}`);
    expect(run?.inputs.adminUrl).toBe(`https://admin.${STAGING}`);
    expect(run?.inputs.inboxBucket).toBe(BUCKET);
    expect(run?.inputs.accountId).toBe(ACCOUNT);
    expect(secret.organisationSlug).not.toBe(secret.communitySlug);
    expect(world.state.kms).toContain(secret.organisationSlug);
  });

  it("registers the code and the address with the output filter", async () => {
    const world = makeWorld();
    const { out } = recordingOut();
    await goCommand({ keep: false }, world.deps, out);
    const secret = JSON.parse(world.state.secretValue) as {
      email: string;
      proof: { setupCode: string };
    };
    expect(refusedKinds(`value ${secret.proof.setupCode.toLowerCase()}`)).toContain("secret-value");
    expect(refusedKinds(secret.email)).toContain("secret-value");
  });

  it("deletes older inbox mail without asking, and says how many", async () => {
    const world = makeWorld({ inboxOlder: 3 });
    const { out, lines } = recordingOut();
    expect(await goCommand({ keep: false }, world.deps, out)).toBe(0);
    expect(world.calls).toContain("pf:delete-inbox");
    expect(lines.some((line) => /\b3\b/.test(line) && line.startsWith("inbox"))).toBe(true);
  });

  it("stops when the one-off prints proof, and still deletes the secret", async () => {
    const world = makeWorld({ provisionWord: "proof" });
    const { out, lines } = recordingOut();
    expect(await goCommand({ keep: false }, world.deps, out)).toBe(1);
    expect(lines).toContain("proof");
    expect(lines).toContain("secret deleted=true");
    expect(world.calls).toContain("delete");
    expect(world.calls).not.toContain("journeys");
    expect(world.calls).not.toContain("browser");
  });

  it("prints provision-failed with the first word, for any other result", async () => {
    const world = makeWorld({ provisionWord: "organisation" });
    const { out, lines } = recordingOut();
    expect(await goCommand({ keep: false }, world.deps, out)).toBe(1);
    expect(lines).toContain("provision-failed organisation");
    expect(world.calls).toContain("delete");
    expect(world.calls).not.toContain("journeys");
  });

  it("prints provision-failed silent when the task wrote nothing", async () => {
    const world = makeWorld({ provisionWord: undefined });
    const { out, lines } = recordingOut();
    expect(await goCommand({ keep: false }, world.deps, out)).toBe(1);
    expect(lines).toContain("provision-failed silent");
  });

  it("prints proof_code as it is", async () => {
    const world = makeWorld({ provisionWord: "proof_code" });
    const { out, lines } = recordingOut();
    expect(await goCommand({ keep: false }, world.deps, out)).toBe(1);
    expect(lines).toContain("proof_code");
  });

  it("never prints a result word that is not a plain word", async () => {
    const world = makeWorld({ provisionWord: "ARN:secret/x@y.z" });
    const { out, lines } = recordingOut();
    expect(await goCommand({ keep: false }, world.deps, out)).toBe(1);
    expect(lines).toContain("provision-failed unreadable");
  });

  it("deletes the secret when the wait throws", async () => {
    const world = makeWorld({
      waitStopped: async () => {
        throw new Error("the wait failed");
      },
    });
    const { out } = recordingOut();
    await expect(goCommand({ keep: false }, world.deps, out)).rejects.toThrow();
    expect(world.calls).toContain("delete");
    expect(world.calls.filter((call) => call === "exists").length).toBeGreaterThanOrEqual(2);
    expect(world.calls).not.toContain("journeys");
  });

  it("awaits the secret delete before it exits when a signal comes during the wait", async () => {
    let finishDelete: () => void = () => undefined;
    const world = makeWorld({
      waitStopped: () => new Promise<void>(() => undefined),
      deleteSecret: () =>
        new Promise<void>((resolve) => {
          finishDelete = resolve;
        }),
    });
    const { out } = recordingOut();
    void goCommand({ keep: false }, world.deps, out).catch(() => undefined);
    await vi.waitFor(() => {
      expect(world.calls).toContain("wait:provision");
    });
    world.listeners.get("SIGINT")?.();
    await vi.waitFor(() => {
      expect(world.calls).toContain("delete");
    });
    // The delete has not finished, so the process must not have exited.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(world.exits).toEqual([]);
    finishDelete();
    await vi.waitFor(() => {
      expect(world.exits).toEqual([130]);
    });
    expect(world.calls.filter((call) => call === "delete")).toHaveLength(1);
  });

  it("never deletes when the create is refused, because the name is not this run's", async () => {
    const world = makeWorld({
      createSecret: async () => {
        throw new Error("the name was taken meanwhile");
      },
    });
    const { out } = recordingOut();
    await expect(goCommand({ keep: false }, world.deps, out)).rejects.toThrow();
    expect(world.calls).toContain("create");
    expect(world.calls).not.toContain("delete");
    expect(world.calls).not.toContain("run:provision");
  });

  it("waits for a create that is in flight when a signal comes, then deletes", async () => {
    let finishCreate: () => void = () => undefined;
    const world = makeWorld({
      createSecret: () =>
        new Promise<void>((resolve) => {
          finishCreate = resolve;
        }),
    });
    const { out } = recordingOut();
    void goCommand({ keep: false }, world.deps, out).catch(() => undefined);
    await vi.waitFor(() => {
      expect(world.calls).toContain("create");
    });
    world.listeners.get("SIGINT")?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The create has not landed: nothing is deleted yet and the process has not exited.
    expect(world.calls).not.toContain("delete");
    expect(world.exits).toEqual([]);
    finishCreate();
    await vi.waitFor(() => {
      expect(world.exits).toEqual([130]);
    });
    expect(world.calls.filter((call) => call === "delete")).toHaveLength(1);
    expect(world.calls.lastIndexOf("exists")).toBeGreaterThan(world.calls.indexOf("delete"));
  });

  it("does not delete a secret it did not create when a signal comes while waiting for the name", async () => {
    const world = makeWorld({ busyForever: true });
    const { out } = recordingOut();
    void goCommand({ keep: false }, world.deps, out).catch(() => undefined);
    await vi.waitFor(() => {
      expect(world.listeners.get("SIGINT")).toBeDefined();
    });
    world.listeners.get("SIGINT")?.();
    await vi.waitFor(() => {
      expect(world.exits).toEqual([130]);
    });
    expect(world.calls).not.toContain("delete");
  });

  it("prints secret-not-deleted when the delete is never confirmed", async () => {
    const world = makeWorld({ goneAfter: 10_000 });
    const { out, lines } = recordingOut();
    expect(await goCommand({ keep: false }, world.deps, out)).toBe(1);
    expect(lines).toContain("secret-not-deleted");
    expect(lines).not.toContain("secret deleted=true");
    expect(world.calls).not.toContain("journeys");
  });

  it("prints secret-not-deleted when a signal's delete is not confirmed within the cap", async () => {
    vi.useFakeTimers();
    try {
      const world = makeWorld({ deleteSecret: () => new Promise<void>(() => undefined) });
      const { out, lines } = recordingOut();
      void goCommand({ keep: false }, world.deps, out).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(world.calls).toContain("wait:provision");
      world.listeners.get("SIGINT")?.();
      await vi.advanceTimersByTimeAsync(CLEANUP_CAP_MS);
      expect(world.exits).toEqual([130]);
      expect(lines).toContain("secret-not-deleted");
      expect(lines).not.toContain("secret deleted=true");
    } finally {
      vi.useRealTimers();
    }
  });

  it("prints secret-name-busy when the name stays taken, and creates and deletes nothing", async () => {
    const world = makeWorld({ busyForever: true });
    const { out, lines } = recordingOut();
    expect(await goCommand({ keep: false }, world.deps, out)).toBe(1);
    expect(lines).toContain("secret-name-busy");
    expect(world.calls).not.toContain("create");
    expect(world.calls).not.toContain("delete");
    expect(world.calls).not.toContain("run:provision");
  });

  it("prints bucket-not-unique for two inbox buckets, and for none", async () => {
    for (const buckets of [[BUCKET, `${BUCKET}x`], []]) {
      const world = makeWorld({ buckets });
      const { out, lines } = recordingOut();
      expect(await goCommand({ keep: false }, world.deps, out)).toBe(1);
      expect(lines).toContain("bucket-not-unique");
      expect(world.calls).not.toContain("create");
      expect(world.calls.some((call) => call.startsWith("pf:"))).toBe(false);
    }
  });

  it("prints inbox-domain-not-configured when the task definition has no inbox domain", async () => {
    const world = makeWorld({ hasDomain: false });
    const { out, lines } = recordingOut();
    expect(await goCommand({ keep: false }, world.deps, out)).toBe(1);
    expect(lines).toContain("inbox-domain-not-configured");
    expect(world.calls).not.toContain("create");
    expect(world.calls).not.toContain("run:provision");
  });

  it("prints mode-failed and skips the billing step when the mode is not none", async () => {
    const world = makeWorld({ modeWord: "invoiced" });
    const { out, lines } = recordingOut();
    let failed = false;
    world.deps.runJourneys = async (run) => {
      world.calls.push("journeys");
      try {
        await run.pause("self-serve step");
        world.calls.push("billing");
      } catch {
        failed = true;
      }
      return 1;
    };
    expect(await goCommand({ keep: false }, world.deps, out)).toBe(1);
    expect(lines).toContain("mode-failed invoiced");
    expect(lines).not.toContain("mode: none");
    expect(failed).toBe(true);
    expect(world.calls).not.toContain("billing");
  });

  it("prints mode-failed silent when the mode task wrote nothing", async () => {
    const world = makeWorld({ modeWord: undefined });
    const { out, lines } = recordingOut();
    world.deps.runJourneys = async (run) => {
      await run.pause("self-serve step").catch(() => undefined);
      return 1;
    };
    await goCommand({ keep: false }, world.deps, out);
    expect(lines).toContain("mode-failed silent");
  });

  it("prints no line that holds the code, the zone, the account or an address", async () => {
    const scripts: Script[] = [
      {},
      { provisionWord: "proof" },
      { provisionWord: "organisation" },
      { goneAfter: 10_000 },
      { busyForever: true },
      { hasDomain: false },
      { buckets: [] },
      { inboxOlder: 2 },
    ];
    for (const script of scripts) {
      const world = makeWorld(script);
      const { out, lines } = recordingOut();
      await goCommand({ keep: false }, world.deps, out).catch(() => undefined);
      const secret =
        world.state.secretValue === ""
          ? undefined
          : (JSON.parse(world.state.secretValue) as {
              email: string;
              organisationSlug: string;
              communitySlug: string;
              proof: { setupCode: string };
            });
      const text = lines.join("\n").toLowerCase();
      expect(text).not.toContain(STAGING);
      expect(text).not.toContain(ACCOUNT);
      expect(text).not.toContain("@");
      expect(text).not.toContain("arn:");
      expect(text).not.toContain(BUCKET);
      if (secret !== undefined) {
        expect(text).not.toContain(secret.proof.setupCode.toLowerCase());
        expect(text).not.toContain(secret.email);
        expect(text).not.toContain(secret.organisationSlug);
        expect(text).not.toContain(secret.communitySlug);
      }
      expect(lines.every((line) => !/\bhttps?:\/\//.test(line))).toBe(true);
    }
  });

  it("gives a failure the word it prints", () => {
    expect(new GoFailure("secret-name-busy").word).toBe("secret-name-busy");
  });
});

describe("generateRunIdentity", () => {
  it("makes an owner address, slugs and a code in the product's formats", async () => {
    const zone = "staging.example.invalid";
    const identity = generateRunIdentity(zone);
    expect(identity.ownerEmail).toMatch(/^proof-owner-[a-z]{8}@inbox\.staging\.example\.invalid$/);
    expect(runIdFromOwner(identity.ownerEmail, zone)).toHaveLength(8);
    expect(identity.organisationSlug).toMatch(/^proof-[0-9a-f]{8}$/);
    expect(identity.communitySlug).toMatch(/^proof-[0-9a-f]{8}$/);
    expect(identity.organisationSlug).not.toBe(identity.communitySlug);
    expect(identity.setupCode).toMatch(/^[A-Z2-7]{16}$/);
    // The product's own normaliser accepts it as it is.
    // Loaded by path, not imported: the harness has no dependency on the identity module, and this
    // file is plain domain code with no imports of its own beyond node:crypto.
    const domain = new URL("../../../modules/core/identity/domain/setup-code.ts", import.meta.url);
    const product = (await import(/* @vite-ignore */ domain.href)) as {
      normaliseSetupCode(input: string): string | null;
    };
    expect(product.normaliseSetupCode(identity.setupCode)).toBe(identity.setupCode);
  });

  it("makes a different one each time", () => {
    const a = generateRunIdentity("staging.example.invalid");
    const b = generateRunIdentity("staging.example.invalid");
    expect(a.setupCode).not.toBe(b.setupCode);
    expect(a.ownerEmail).not.toBe(b.ownerEmail);
  });
});

describe("pnpm proof go --resume", () => {
  const OWNER = `proof-owner-abcdefgh@inbox.${STAGING}`;
  const TOTP = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  let base: string | undefined;
  const made: string[] = [];

  afterEach(() => {
    for (const folder of made.splice(0)) {
      rmSync(folder, { recursive: true, force: true });
    }
    base = undefined;
  });

  function saved(zone = STAGING, names: string[] = ["auth-owner"]): string {
    base = mkdtempSync(join(tmpdir(), "proof-go-resume-"));
    made.push(base);
    const dir = join(base, "ch-proof-abcdefgh");
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    const store = new SecretStore();
    store.setSecret(OWNER, "totpSecret", TOTP);
    const limiter = createLimiter();
    limiter.recordStart(OWNER);
    writeState(
      dir,
      buildState({
        target: "staging",
        zone,
        runId: "abcdefgh",
        ownerEmail: OWNER,
        organisationSlug: "proof-11112222",
        communitySlug: "proof-33334444",
        store,
        limiter,
        journeys: names.map((name) => ({ name, status: "passed", finished: true })),
      }),
    );
    return dir;
  }

  it("refuses the owner journey with resume-owner before it touches AWS or the folder", async () => {
    const world = makeWorld();
    const { out, lines } = recordingOut();
    const exit = await goCommand(
      { keep: false, resume: "auth-owner", out: "/nowhere" },
      world.deps,
      out,
    );
    expect(exit).toBe(1);
    expect(lines).toEqual(["resume-owner"]);
    expect(world.calls).toEqual([]);
  });

  it("refuses --only together with --resume", async () => {
    const world = makeWorld();
    const { out, lines } = recordingOut();
    const exit = await goCommand(
      { keep: false, only: "auth-backup", resume: "people-family", out: "/nowhere" },
      world.deps,
      out,
    );
    expect(exit).toBe(1);
    expect(lines).toEqual(["resume-only"]);
  });

  it("prints the refusal word for a missing state, with nothing else", async () => {
    const world = makeWorld();
    const { out, lines } = recordingOut();
    base = mkdtempSync(join(tmpdir(), "proof-go-resume-"));
    made.push(base);
    const empty = join(base, "ch-proof-abcdefgh");
    mkdirSync(empty, { mode: 0o700 });
    const exit = await goCommand(
      { keep: false, resume: "people-family", out: empty },
      world.deps,
      out,
    );
    expect(exit).toBe(1);
    expect(lines).toEqual(["state-missing"]);
    expect(world.calls).not.toContain("create");
  });

  it("refuses a state written for another zone", async () => {
    const world = makeWorld();
    const { out, lines } = recordingOut();
    const dir = saved("other.example.invalid");
    const exit = await goCommand(
      { keep: false, resume: "people-family", out: dir },
      world.deps,
      out,
    );
    expect(exit).toBe(1);
    expect(lines).toEqual(["state-zone"]);
  });

  it("registers the saved owner address and organisation slug with the output filter", async () => {
    const world = makeWorld();
    const { out } = recordingOut();
    const dir = saved(STAGING, ["auth-owner", "billing-checkout"]);
    clearKnownValues();
    expect(refusedKinds(`${OWNER} proof-11112222`)).not.toContain("secret-value");
    expect(
      await goCommand({ keep: false, resume: "people-family", out: dir }, world.deps, out),
    ).toBe(0);
    expect(refusedKinds(`mail to ${OWNER}`)).toContain("secret-value");
    expect(refusedKinds("slug proof-11112222")).toContain("secret-value");
    expect(refusedKinds("community proof-33334444")).toContain("community-slug");
  });

  it("resumes without a new owner: preflight runs, no secret is made, the saved identities are handed on", async () => {
    const world = makeWorld();
    const { out, lines } = recordingOut();
    const dir = saved(STAGING, ["auth-owner", "billing-checkout"]);
    const exit = await goCommand(
      { keep: false, resume: "people-family", out: dir },
      world.deps,
      out,
    );
    expect(exit).toBe(0);
    const names = world.calls.filter((call) => !call.startsWith("pf:"));
    expect(names).toContain("sts");
    expect(names).toContain("task-definition");
    for (const never of ["create", "run:provision", "delete", "wait:provision"]) {
      expect(names).not.toContain(never);
    }
    const [run] = world.runs;
    expect(run?.ownerEmail).toBe(OWNER);
    expect(run?.communitySlug).toBe("proof-33334444");
    expect(run?.organisationSlug).toBe("proof-11112222");
    expect(run?.setupCode).toBeUndefined();
    expect(run?.resume?.from).toBe("people-family");
    // Payments prints AWS's own figure, on a resume too.
    expect(await run?.emailsSentInLastDay()).toBe(12);
    expect(run?.resume?.dir).toBe(dir);
    expect(run?.resume?.plan.skipSelfServe).toBe(true);
    expect(run?.resume?.plan.priorFinished).toContain("billing-checkout");
    // The mode step on a resume uses the saved organisation, and still requires none.
    expect(world.state.kms).toContain("proof-11112222");
    const text = lines.join("\n").toLowerCase();
    expect(text).not.toContain("@");
    expect(text).not.toContain(TOTP.toLowerCase());
    expect(refusedKinds(TOTP)).toContain("secret-value");
  });
});

describe("go: giving left out, or a part still missing, is never reported as passed", () => {
  const passes = async () => undefined;
  const giving = {
    name: "giving",
    order: 13,
    identity: "giving",
    role: "community_admin" as const,
    emailCodeBudget: 2,
    allow: { console: [], requests: [] },
    timeLimitMs: 5_000,
    run: passes,
  };

  async function goWith(without: "giving" | undefined, missing: "giving set-up" | undefined) {
    const world = makeWorld();
    const { out, lines } = recordingOut();
    const statuses: string[] = [];
    world.deps.runJourneys = async (run) => {
      const { results, exitCode } = await runJourneys(
        [giving],
        {
          out: run.out,
          now: () => 0,
          openPage: async () => ({
            page: {} as never,
            counts: () => ({ console: 0, requests: 0 }),
            close: passes,
          }),
          screenshot: passes,
          makeContext: () => ({ checks: {}, diagnostics: createCollector() }) as never,
          pause: passes,
          ownerPause: async () => (missing === undefined ? [] : [missing]),
        },
        { without: run.without },
      );
      statuses.push(...results.map((result) => result.status));
      return exitCode;
    };
    const code = await goCommand({ keep: false, without }, world.deps, out);
    return { code, statuses, text: lines.join("\n") };
  }

  it.each([
    ["left out", "giving" as const, undefined, 0],
    ["needs set-up", undefined, "giving set-up" as const, 1],
  ])("says %s", async (status, without, missing, code) => {
    const ran = await goWith(without, missing);
    expect(ran.statuses).toEqual([status]);
    expect(ran.code).toBe(code);
    expect(ran.text).not.toContain("giving: passed");
  });
});
