import { afterEach, describe, expect, it } from "vitest";

import { runCommand } from "./cli.js";
import { clearKnownValues } from "./filter.js";
import { createOut } from "./out.js";
import {
  PreflightFailure,
  preflight,
  type PreflightDeps,
  type ProofInputs,
  type PreflightReason,
} from "./preflight.js";

const PROD = "prod.example.invalid";
const STAGING = "staging.example.invalid";
const ACCOUNT = "111111111111";
const PROD_ACCOUNT = "222222222222";
const RUN_START = new Date("2026-12-06T10:00:00Z");

const GOOD_INPUTS: ProofInputs = {
  accountId: ACCOUNT,
  zone: STAGING,
  apiUrl: `https://api.${STAGING}`,
  adminUrl: `https://admin.${STAGING}`,
  inboxBucket: "ch-staging-proof-inbox-20261206abc",
};

function makeDeps(overrides: Partial<PreflightDeps> = {}) {
  const calls: string[] = [];
  const deps: PreflightDeps = {
    zones: { prod: PROD, staging: STAGING },
    accounts: { prod: PROD_ACCOUNT, staging: ACCOUNT },
    now: () => RUN_START,
    callerAccount: async () => {
      calls.push("sts");
      return ACCOUNT;
    },
    describeCluster: async (name) => {
      calls.push(`ecs:${name}`);
      return { status: "ACTIVE", runningTasks: 1 };
    },
    activeRuleSet: async () => {
      calls.push("ses");
      return { name: "ch-staging-proof", recipientSets: [[`inbox.${STAGING}`]] };
    },
    listInbox: async () => {
      calls.push("s3:list");
      return [];
    },
    deleteInbox: async () => {
      calls.push("s3:delete");
    },
    confirmClear: async () => false,
    ...overrides,
  };
  return { deps, calls };
}

function silentOut() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out = createOut({
    stdout: { write: (text) => stdout.push(text) },
    stderr: { write: (text) => stderr.push(text) },
  });
  return { out, stdout, stderr };
}

async function reasonOf(inputs: ProofInputs, deps: PreflightDeps): Promise<PreflightReason> {
  const { out } = silentOut();
  try {
    await preflight(inputs, deps, out);
  } catch (error) {
    expect(error).toBeInstanceOf(PreflightFailure);
    return (error as PreflightFailure).reason;
  }
  throw new Error("preflight did not fail");
}

afterEach(() => {
  clearKnownValues();
});

describe("preflight", () => {
  it("passes the happy path and makes every AWS call once, in order", async () => {
    const { deps, calls } = makeDeps();
    const { out } = silentOut();
    const result = await preflight(GOOD_INPUTS, deps, out);
    expect(result.runStart).toEqual(RUN_START);
    expect(calls).toEqual(["sts", "ecs:ch-staging", "ses", "s3:list"]);
  });

  it("refuses the production zone, with no AWS call", async () => {
    const { deps, calls } = makeDeps();
    const reason = await reasonOf(
      {
        ...GOOD_INPUTS,
        zone: PROD,
        apiUrl: `https://api.${PROD}`,
        adminUrl: `https://admin.${PROD}`,
      },
      deps,
    );
    expect(reason).toBe("zone-is-production");
    expect(calls).toEqual([]);
  });

  it("refuses a zone that is not the staging zone, with no AWS call", async () => {
    const { deps, calls } = makeDeps();
    const other = "other.example.invalid";
    const reason = await reasonOf(
      {
        ...GOOD_INPUTS,
        zone: other,
        apiUrl: `https://api.${other}`,
        adminUrl: `https://admin.${other}`,
      },
      deps,
    );
    expect(reason).toBe("zone-not-staging");
    expect(calls).toEqual([]);
  });

  it("refuses an http URL, with no AWS call", async () => {
    const { deps, calls } = makeDeps();
    const reason = await reasonOf({ ...GOOD_INPUTS, apiUrl: `http://api.${STAGING}` }, deps);
    expect(reason).toBe("url-not-https");
    expect(calls).toEqual([]);
  });

  it("refuses an inbox bucket that is not the proof inbox's generated name, with no AWS call", async () => {
    for (const inboxBucket of [
      "ch-staging-proof-inbox",
      "ch-prod-media",
      "",
      "ch-staging-proof-inbox-X",
    ]) {
      const { deps, calls } = makeDeps();
      expect(await reasonOf({ ...GOOD_INPUTS, inboxBucket }, deps)).toBe("inbox-bucket-invalid");
      expect(calls).toEqual([]);
    }
  });

  it("refuses a URL outside the zone, with no AWS call", async () => {
    const { deps, calls } = makeDeps();
    const reason = await reasonOf(
      { ...GOOD_INPUTS, adminUrl: "https://admin.other.example.invalid" },
      deps,
    );
    expect(reason).toBe("url-outside-zone");
    expect(calls).toEqual([]);
  });

  it("refuses a host that merely ends with the zone text", async () => {
    const { deps } = makeDeps();
    const reason = await reasonOf({ ...GOOD_INPUTS, adminUrl: `https://evil-${STAGING}` }, deps);
    expect(reason).toBe("url-outside-zone");
  });

  it("refuses an unparseable URL", async () => {
    const { deps } = makeDeps();
    const reason = await reasonOf({ ...GOOD_INPUTS, apiUrl: "not a url" }, deps);
    expect(reason).toBe("url-not-https");
  });

  it("refuses a different account, and stops after the STS call", async () => {
    const { deps, calls } = makeDeps({
      callerAccount: async () => {
        calls.push("sts");
        return "222222222222";
      },
    });
    const reason = await reasonOf(GOOD_INPUTS, deps);
    expect(reason).toBe("account-mismatch");
    expect(calls).toEqual(["sts"]);
  });

  it("refuses a caller that is not the committed staging account, even when PROOF_ACCOUNT_ID matches it", async () => {
    const other = "333333333333";
    const { deps, calls } = makeDeps({ callerAccount: async () => other });
    expect(await reasonOf({ ...GOOD_INPUTS, accountId: other }, deps)).toBe("account-mismatch");
    expect(calls).toEqual([]);
  });

  it("refuses the production account, even when the committed staging literal is wrong", async () => {
    const { deps } = makeDeps({
      callerAccount: async () => PROD_ACCOUNT,
      accounts: { prod: PROD_ACCOUNT, staging: PROD_ACCOUNT },
    });
    expect(await reasonOf({ ...GOOD_INPUTS, accountId: PROD_ACCOUNT }, deps)).toBe(
      "account-mismatch",
    );
  });

  it("refuses when the committed staging and production literals are the same", async () => {
    const { deps } = makeDeps({ accounts: { prod: ACCOUNT, staging: ACCOUNT } });
    expect(await reasonOf(GOOD_INPUTS, deps)).toBe("account-mismatch");
  });

  it("refuses a malformed committed staging literal", async () => {
    const { deps } = makeDeps({ accounts: { prod: PROD_ACCOUNT, staging: "12345" } });
    expect(await reasonOf(GOOD_INPUTS, deps)).toBe("account-mismatch");
  });

  it("still refuses when the caller is staging but PROOF_ACCOUNT_ID is not", async () => {
    const { deps } = makeDeps();
    expect(await reasonOf({ ...GOOD_INPUTS, accountId: "333333333333" }, deps)).toBe(
      "account-mismatch",
    );
  });

  it("refuses when STS returns no account", async () => {
    const { deps } = makeDeps({ callerAccount: async () => undefined });
    expect(await reasonOf(GOOD_INPUTS, deps)).toBe("account-mismatch");
  });

  it("asks only for the cluster ch-staging, and refuses a missing or inactive one", async () => {
    const asked: string[] = [];
    const { deps, calls } = makeDeps({
      describeCluster: async (name) => {
        asked.push(name);
        return { status: "INACTIVE", runningTasks: 0 };
      },
    });
    expect(await reasonOf(GOOD_INPUTS, deps)).toBe("cluster-not-active");
    expect(asked).toEqual(["ch-staging"]);
    expect(calls).toEqual(["sts"]);
  });

  it("refuses a cluster that does not exist", async () => {
    const { deps } = makeDeps({ describeCluster: async () => undefined });
    expect(await reasonOf(GOOD_INPUTS, deps)).toBe("cluster-not-active");
  });

  it("refuses ch-staging with no running task, and stops before SES", async () => {
    const { deps, calls } = makeDeps({
      describeCluster: async (name) => {
        calls.push(`ecs:${name}`);
        return { status: "ACTIVE", runningTasks: 0 };
      },
    });
    expect(await reasonOf(GOOD_INPUTS, deps)).toBe("cluster-no-running-task");
    expect(calls).toEqual(["sts", "ecs:ch-staging"]);
  });

  it("refuses when no receipt rule set is active", async () => {
    const { deps, calls } = makeDeps({
      activeRuleSet: async () => {
        calls.push("ses");
        return undefined;
      },
    });
    expect(await reasonOf(GOOD_INPUTS, deps)).toBe("receipt-rule-not-active");
    expect(calls).toEqual(["sts", "ecs:ch-staging", "ses"]);
  });

  it("refuses an active rule set with another name", async () => {
    const { deps } = makeDeps({
      activeRuleSet: async () => ({ name: "other", recipientSets: [[`inbox.${STAGING}`]] }),
    });
    expect(await reasonOf(GOOD_INPUTS, deps)).toBe("receipt-rule-not-active");
  });

  it.each([
    ["the whole zone", [[STAGING]]],
    ["an extra recipient", [[`inbox.${STAGING}`, STAGING]]],
    ["no rule", []],
    ["a different subdomain", [[`mail.${STAGING}`]]],
  ])("refuses a receipt rule with %s as recipients", async (_label, recipientSets) => {
    const { deps, calls } = makeDeps({
      activeRuleSet: async () => ({ name: "ch-staging-proof", recipientSets }),
    });
    expect(await reasonOf(GOOD_INPUTS, deps)).toBe("receipt-recipients-mismatch");
    expect(calls).not.toContain("s3:list");
  });

  it("refuses an inbox holding an older message unless the owner confirms clearing it", async () => {
    const old = { key: "mail/old", lastModified: new Date("2026-12-06T09:00:00Z") };
    const { deps, calls } = makeDeps({
      listInbox: async () => [old],
    });
    expect(await reasonOf(GOOD_INPUTS, deps)).toBe("inbox-not-empty");
    expect(calls).not.toContain("s3:delete");
  });

  it("clears an older message when the owner confirms, and ignores SES's set-up object", async () => {
    const deleted: string[][] = [];
    const { deps } = makeDeps({
      listInbox: async () => [
        {
          key: "mail/AMAZON_SES_SETUP_NOTIFICATION",
          lastModified: new Date("2026-12-05T00:00:00Z"),
        },
        { key: "mail/old", lastModified: new Date("2026-12-06T09:00:00Z") },
      ],
      confirmClear: async () => true,
      deleteInbox: async (keys) => {
        deleted.push(keys);
      },
    });
    const { out } = silentOut();
    await preflight(GOOD_INPUTS, deps, out);
    expect(deleted).toEqual([["mail/old"]]);
  });

  it("ignores only the SES set-up object", async () => {
    const { deps } = makeDeps({
      listInbox: async () => [
        {
          key: "mail/AMAZON_SES_SETUP_NOTIFICATION",
          lastModified: new Date("2026-12-05T00:00:00Z"),
        },
      ],
    });
    const { out } = silentOut();
    await expect(preflight(GOOD_INPUTS, deps, out)).resolves.toBeDefined();
  });

  it("prints only lengths and booleans", async () => {
    const { deps } = makeDeps();
    const { out, stdout, stderr } = silentOut();
    await preflight(GOOD_INPUTS, deps, out);
    const text = stdout.join("") + stderr.join("");
    expect(text.length).toBeGreaterThan(0);
    for (const secret of [STAGING, PROD, ACCOUNT, "https", "ch-staging"]) {
      expect(text).not.toContain(secret);
    }
    for (const line of text.trim().split("\n")) {
      expect(line).toMatch(/^[a-z][a-z0-9 ():,=-]*$/);
    }
  });
});

describe("run", () => {
  function runDeps(over: Partial<PreflightDeps> = {}) {
    const { deps } = makeDeps(over);
    const launches: string[] = [];
    return {
      deps,
      launches,
      cliDeps: {
        preflight: deps,
        launchBrowser: async () => {
          launches.push("launch");
          return {
            close: async () => {
              launches.push("close");
            },
          };
        },
        runJourneys: async () => {
          launches.push("journeys");
        },
      },
    };
  }

  it("starts no browser when a check fails", async () => {
    const { cliDeps, launches } = runDeps({ callerAccount: async () => "222222222222" });
    const { out } = silentOut();
    await expect(runCommand(GOOD_INPUTS, cliDeps, out)).rejects.toBeInstanceOf(PreflightFailure);
    expect(launches).toEqual([]);
  });

  it("starts the browser, runs, and closes it when every check passes", async () => {
    const { cliDeps, launches } = runDeps();
    const { out } = silentOut();
    await runCommand(GOOD_INPUTS, cliDeps, out);
    expect(launches).toEqual(["launch", "journeys", "close"]);
  });
});
