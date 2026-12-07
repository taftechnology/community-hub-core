import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { bootstrapOwner, findOwner } from "@community-hub/access";
import type { KmsPort } from "@community-hub/crypto";
import {
  findOrCreateUserByEmail,
  findUserByEmail,
  issueSetupCodeForProvision,
} from "@community-hub/identity";
import {
  createImplicitOrganisation,
  findCommunityBySlug,
  findOrganisationBySlug,
} from "@community-hub/tenancy";

import {
  runProvisionOwner,
  runProvisionOwnerMain,
  type ProvisionOwnerDeps,
  type ProvisionOwnerResult,
} from "./provision-owner.js";

vi.mock("@community-hub/tenancy", () => ({
  findOrganisationBySlug: vi.fn(),
  findCommunityBySlug: vi.fn(),
  createImplicitOrganisation: vi.fn(),
}));
vi.mock("@community-hub/access", () => ({
  findOwner: vi.fn(),
  bootstrapOwner: vi.fn(),
}));
vi.mock("@community-hub/identity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@community-hub/identity")>();
  return {
    // The set-up code format check is the product's own, so it stays real.
    normaliseSetupCode: actual.normaliseSetupCode,
    findUserByEmail: vi.fn(),
    findOrCreateUserByEmail: vi.fn(),
    issueSetupCodeForProvision: vi.fn(),
  };
});
vi.mock("@community-hub/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@community-hub/db")>();
  return {
    ...actual,
    // Run the body against a stand-in transaction; the access/identity calls are mocked.
    withAppTransaction: vi.fn(
      async (_sql: unknown, _scope: unknown, fn: (tx: unknown) => Promise<unknown>) =>
        fn({ tx: "stand-in" }),
    ),
  };
});

const ARN =
  "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:ch-staging-provision-owner-ab12CD";

// Planted markers: none of these may ever appear on either stream.
const ORG_SLUG = "planted-org-slug";
const COMMUNITY_SLUG = "planted-community-slug";
const EMAIL = "planted-person@example.test";
const ORG_ID = "11111111-1111-4111-8111-111111111111";
const COMMUNITY_ID = "22222222-2222-4222-8222-222222222222";
const OWNER_ID = "33333333-3333-4333-8333-333333333333";
const OTHER_ID = "44444444-4444-4444-8444-444444444444";
const PLANTED = [ORG_SLUG, COMMUNITY_SLUG, EMAIL, ORG_ID, COMMUNITY_ID, OWNER_ID, OTHER_ID];

const SECRET = JSON.stringify({
  organisationSlug: ORG_SLUG,
  communitySlug: COMMUNITY_SLUG,
  email: EMAIL,
});

// Each stream, on every path, is empty or one of the fixed lines in the spec's Behaviour tables.
const ALLOWED =
  /^$|^created\n$|^already_bootstrapped\n$|^(env|secret|organisation|owner|in_use|kms|fail)\n$|^connect( [0-9A-Z]{5})?\n$/;

const mFindOrg = vi.mocked(findOrganisationBySlug);
const mFindCommunity = vi.mocked(findCommunityBySlug);
const mCreateImplicit = vi.mocked(createImplicitOrganisation);
const mFindOwner = vi.mocked(findOwner);
const mBootstrap = vi.mocked(bootstrapOwner);
const mFindUser = vi.mocked(findUserByEmail);
const mFindOrCreate = vi.mocked(findOrCreateUserByEmail);
const mIssue = vi.mocked(issueSetupCodeForProvision);

const fakeSql = { tag: "fake" } as unknown as ProvisionOwnerDeps["platform"];
const fakeKms = { tag: "kms" } as unknown as KmsPort;
const KEY_ARN = "arn:aws:kms:ap-southeast-2:123456789012:key/mrk-00000000000000000000000000000000";

type Harness = {
  source: NodeJS.ProcessEnv;
  read: string[];
  readSecret: ReturnType<typeof vi.fn>;
  run: () => Promise<ProvisionOwnerResult>;
};

function harness(
  options: { arn?: string | null; readSecret?: () => Promise<string> } = {},
): Harness {
  const read: string[] = [];
  const base: NodeJS.ProcessEnv = {};
  if (options.arn !== null) {
    base.PROVISION_SECRET_ARN = options.arn ?? ARN;
  }
  const source = new Proxy(base, {
    get(target, prop) {
      if (typeof prop === "string") {
        read.push(prop);
      }
      return target[prop as string];
    },
  });
  const readSecret = vi.fn(options.readSecret ?? (async () => SECRET));
  return {
    source,
    read,
    readSecret,
    async run() {
      const result = await runProvisionOwner({
        source,
        readSecret,
        platform: fakeSql,
        app: fakeSql,
        identity: fakeSql,
        kms: fakeKms,
        keyArn: KEY_ARN,
        now: () => new Date("2026-10-13T00:00:00+11:00"),
      });
      const out = `${result.stdout}${result.stderr}`;
      for (const value of PLANTED) {
        expect(out).not.toContain(value);
      }
      expect(ALLOWED.test(result.stdout), `stdout ${JSON.stringify(result.stdout)}`).toBe(true);
      expect(ALLOWED.test(result.stderr), `stderr ${JSON.stringify(result.stderr)}`).toBe(true);
      expect(result.exitCode).toBe(result.stderr === "" ? 0 : 1);
      if (result.exitCode === 1) {
        expect(result.stdout).toBe("");
      } else {
        expect(result.stderr).toBe("");
      }
      // On every path, not just the happy one: the only environment key this command
      // may ever read is PROVISION_SECRET_ARN. A fallback that reads a second env var
      // (say, an email when the secret is invalid) trips this wherever it is added.
      // Tolerates zero or repeated reads of PROVISION_SECRET_ARN itself.
      expect(
        read.every((key) => key === "PROVISION_SECRET_ARN"),
        `environment keys read: ${JSON.stringify(read)}`,
      ).toBe(true);
      return result;
    },
  };
}

function pgError(code: string): Error {
  const error = new Error("server error with PGHOST and a password in it");
  error.name = "PostgresError";
  return Object.assign(error, { severity: "ERROR", code });
}

const created = (): ProvisionOwnerResult => ({ exitCode: 0, stdout: "created\n", stderr: "" });
const bootstrapped = (): ProvisionOwnerResult => ({
  exitCode: 0,
  stdout: "already_bootstrapped\n",
  stderr: "",
});
const failure = (word: string): ProvisionOwnerResult => ({
  exitCode: 1,
  stdout: "",
  stderr: `${word}\n`,
});

beforeEach(() => {
  vi.clearAllMocks();
  // A fresh tenant with no owner is the default; individual cases override.
  mFindOrg.mockResolvedValue(null);
  mFindCommunity.mockResolvedValue(null);
  mCreateImplicit.mockResolvedValue({ organisationId: ORG_ID, communityId: COMMUNITY_ID });
  mFindOwner.mockResolvedValue(null);
  mFindOrCreate.mockResolvedValue({ userId: OWNER_ID, setupCode: "marked" });
  mBootstrap.mockResolvedValue({
    organisationGrantId: "55555555-5555-4555-8555-555555555555",
    communityGrantId: "66666666-6666-4666-8666-666666666666",
  });
  mFindUser.mockResolvedValue({ userId: OWNER_ID });
  mIssue.mockResolvedValue({ outcome: "issued" });
});

describe("runProvisionOwner env", () => {
  it("refuses when PROVISION_SECRET_ARN is missing", async () => {
    const h = harness({ arn: null });
    expect(await h.run()).toEqual(failure("env"));
    expect(h.readSecret).not.toHaveBeenCalled();
    expect(mFindOrg).not.toHaveBeenCalled();
  });

  it("refuses a malformed ARN", async () => {
    const h = harness({ arn: "not-an-arn" });
    expect(await h.run()).toEqual(failure("env"));
    expect(h.readSecret).not.toHaveBeenCalled();
  });

  it("refuses an ARN that does not name the one fixed provision-owner secret", async () => {
    const h = harness({
      arn: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:ch-staging-identity-ab12CD",
    });
    expect(await h.run()).toEqual(failure("env"));
    expect(h.readSecret).not.toHaveBeenCalled();
  });

  it("reads only PROVISION_SECRET_ARN from the environment", async () => {
    // The shared harness run() now enforces this on every path in the file; this case
    // keeps the intent documented and pins the exact single read on the happy path.
    const h = harness();
    await h.run();
    expect(h.read).toEqual(["PROVISION_SECRET_ARN"]);
  });
});

describe("runProvisionOwner secret", () => {
  it("fails when the secret cannot be read", async () => {
    const h = harness({
      readSecret: async () => {
        throw new Error("secret with an email planted-person@example.test in it");
      },
    });
    expect(await h.run()).toEqual(failure("secret"));
    expect(mFindOrg).not.toHaveBeenCalled();
  });

  it("fails when the secret is not JSON", async () => {
    const h = harness({ readSecret: async () => "not json at all" });
    expect(await h.run()).toEqual(failure("secret"));
  });

  it.each(["organisationSlug", "communitySlug", "email"])(
    "fails when the secret JSON is missing %s",
    async (missing) => {
      const full: Record<string, string> = {
        organisationSlug: ORG_SLUG,
        communitySlug: COMMUNITY_SLUG,
        email: EMAIL,
      };
      delete full[missing];
      const h = harness({ readSecret: async () => JSON.stringify(full) });
      expect(await h.run()).toEqual(failure("secret"));
      expect(mFindOrg).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["null", "null"],
    ["an array", "[]"],
    ["a string", JSON.stringify("text")],
  ])("fails when the secret JSON is %s", async (_, raw) => {
    const h = harness({ readSecret: async () => raw });
    expect(await h.run()).toEqual(failure("secret"));
    expect(mFindOrg).not.toHaveBeenCalled();
  });
});

describe("runProvisionOwner opsOperator refusal", () => {
  it.each([
    [
      "opsOperator alone",
      JSON.stringify({
        opsOperator: { action: "revoke", email: "operator@example.test" },
      }),
    ],
    [
      "valid owner fields plus opsOperator",
      JSON.stringify({
        organisationSlug: ORG_SLUG,
        communitySlug: COMMUNITY_SLUG,
        email: EMAIL,
        opsOperator: { action: "revoke", email: "operator@example.test" },
      }),
    ],
  ])("refuses a payload carrying opsOperator with shape: %s", async (_, payload) => {
    const read: string[] = [];
    const source = new Proxy({ PROVISION_SECRET_ARN: ARN } as NodeJS.ProcessEnv, {
      get(target, prop) {
        if (typeof prop === "string") {
          read.push(prop);
        }
        return target[prop as string];
      },
    });
    const readSecret = vi.fn(async () => payload);

    const result = await runProvisionOwner({
      source,
      readSecret,
      platform: fakeSql,
      app: fakeSql,
      identity: fakeSql,
      kms: fakeKms,
      keyArn: KEY_ARN,
      now: () => new Date("2026-10-13T00:00:00+11:00"),
    });

    expect(result).toEqual({ exitCode: 1, stdout: "", stderr: "shape\n" });
    expect(mFindOrg).not.toHaveBeenCalled();
    expect(mFindCommunity).not.toHaveBeenCalled();
    expect(mCreateImplicit).not.toHaveBeenCalled();
    expect(mFindOrCreate).not.toHaveBeenCalled();
    expect(mFindUser).not.toHaveBeenCalled();
    expect(mBootstrap).not.toHaveBeenCalled();
    expect(
      read.every((key) => key === "PROVISION_SECRET_ARN"),
      `environment keys read: ${JSON.stringify(read)}`,
    ).toBe(true);
  });
});

describe("runProvisionOwner organisation resolution", () => {
  it("refuses when the organisation exists but the community does not", async () => {
    mFindOrg.mockResolvedValue({ id: ORG_ID, slug: ORG_SLUG, region: "au", kind: "implicit" });
    mFindCommunity.mockResolvedValue(null);
    const h = harness();
    expect(await h.run()).toEqual(failure("organisation"));
    expect(mCreateImplicit).not.toHaveBeenCalled();
    expect(mBootstrap).not.toHaveBeenCalled();
  });

  it("refuses when the community exists but the organisation does not", async () => {
    mFindOrg.mockResolvedValue(null);
    mFindCommunity.mockResolvedValue({
      id: COMMUNITY_ID,
      organisationId: ORG_ID,
      slug: COMMUNITY_SLUG,
      region: "au",
    });
    const h = harness();
    expect(await h.run()).toEqual(failure("organisation"));
    expect(mCreateImplicit).not.toHaveBeenCalled();
  });

  it("refuses when the community belongs to a different organisation", async () => {
    mFindOrg.mockResolvedValue({ id: ORG_ID, slug: ORG_SLUG, region: "au", kind: "implicit" });
    mFindCommunity.mockResolvedValue({
      id: COMMUNITY_ID,
      organisationId: OTHER_ID,
      slug: COMMUNITY_SLUG,
      region: "au",
    });
    const h = harness();
    expect(await h.run()).toEqual(failure("organisation"));
    expect(mCreateImplicit).not.toHaveBeenCalled();
    expect(mBootstrap).not.toHaveBeenCalled();
  });

  it("creates the tenant when neither the organisation nor the community exists", async () => {
    const h = harness();
    expect(await h.run()).toEqual(created());
    expect(mCreateImplicit).toHaveBeenCalledWith(fakeSql, {
      organisationSlug: ORG_SLUG,
      communitySlug: COMMUNITY_SLUG,
    });
  });

  it("proceeds without creating when both already exist and match", async () => {
    mFindOrg.mockResolvedValue({ id: ORG_ID, slug: ORG_SLUG, region: "au", kind: "implicit" });
    mFindCommunity.mockResolvedValue({
      id: COMMUNITY_ID,
      organisationId: ORG_ID,
      slug: COMMUNITY_SLUG,
      region: "au",
    });
    const h = harness();
    expect(await h.run()).toEqual(created());
    expect(mCreateImplicit).not.toHaveBeenCalled();
  });
});

describe("runProvisionOwner owner step", () => {
  it("creates the identity user and owner grants when no owner exists", async () => {
    const h = harness();
    expect(await h.run()).toEqual(created());
    expect(mFindOrCreate).toHaveBeenCalledWith(fakeSql, fakeKms, KEY_ARN, {
      email: EMAIL,
      setupCodeRequired: true,
    });
    expect(mBootstrap).toHaveBeenCalledWith(expect.anything(), {
      now: expect.any(Date),
      userId: OWNER_ID,
      actorUserId: OWNER_ID,
    });
  });

  it("refuses with in_use when the email already holds a second factor, bootstrapping nothing", async () => {
    mFindOrCreate.mockResolvedValue({ userId: OWNER_ID, setupCode: "in_use" });
    const h = harness();
    expect(await h.run()).toEqual(failure("in_use"));
    expect(mFindOrCreate).toHaveBeenCalledWith(fakeSql, fakeKms, KEY_ARN, {
      email: EMAIL,
      setupCodeRequired: true,
    });
    expect(mBootstrap).not.toHaveBeenCalled();
  });

  it("reports already_bootstrapped when the owner is the named email, creating nothing", async () => {
    mFindOwner.mockResolvedValue({ userId: OWNER_ID });
    mFindUser.mockResolvedValue({ userId: OWNER_ID });
    const h = harness();
    expect(await h.run()).toEqual(bootstrapped());
    expect(mFindUser).toHaveBeenCalledWith(fakeSql, fakeKms, KEY_ARN, { email: EMAIL });
    // The read-only lookup only — never the create path, and never a grant.
    expect(mFindOrCreate).not.toHaveBeenCalled();
    expect(mBootstrap).not.toHaveBeenCalled();
  });

  it("refuses with owner when an owner exists under a different email, creating nothing", async () => {
    mFindOwner.mockResolvedValue({ userId: OWNER_ID });
    mFindUser.mockResolvedValue({ userId: OTHER_ID });
    const h = harness();
    expect(await h.run()).toEqual(failure("owner"));
    // Regression guard: the different-email path must never reach the create path.
    expect(mFindOrCreate).not.toHaveBeenCalled();
    expect(mBootstrap).not.toHaveBeenCalled();
  });

  it("refuses with owner when an owner exists and the email has no identity user", async () => {
    mFindOwner.mockResolvedValue({ userId: OWNER_ID });
    mFindUser.mockResolvedValue(null);
    const h = harness();
    expect(await h.run()).toEqual(failure("owner"));
    expect(mFindOrCreate).not.toHaveBeenCalled();
    expect(mBootstrap).not.toHaveBeenCalled();
  });
});

describe("runProvisionOwner failure classes", () => {
  it("reports kms when an envelope-key operation fails", async () => {
    mFindOrCreate.mockRejectedValue(new Error("kms_failed"));
    const h = harness();
    expect(await h.run()).toEqual(failure("kms"));
  });

  it("reports connect with the SQLSTATE of a PostgresError", async () => {
    mFindOrg.mockRejectedValue(pgError("28P01"));
    const h = harness();
    expect(await h.run()).toEqual(failure("connect 28P01"));
  });

  it("reports a bare connect for a connection errno", async () => {
    mFindOrg.mockRejectedValue(Object.assign(new Error("socket"), { code: "ECONNREFUSED" }));
    const h = harness();
    expect(await h.run()).toEqual(failure("connect"));
  });

  it("reports fail for anything else", async () => {
    mFindOwner.mockRejectedValue(new Error("something unexpected"));
    const h = harness();
    expect(await h.run()).toEqual(failure("fail"));
  });
});

describe("runProvisionOwnerMain backstop", () => {
  // Deps the backstop forwards unchanged; only the injected `run` matters here.
  const deps = (
    run: (deps: ProvisionOwnerDeps) => Promise<ProvisionOwnerResult>,
  ): ProvisionOwnerDeps & { run: typeof runProvisionOwner } => ({
    source: { PROVISION_SECRET_ARN: ARN },
    readSecret: async () => SECRET,
    platform: fakeSql,
    app: fakeSql,
    identity: fakeSql,
    kms: fakeKms,
    keyArn: KEY_ARN,
    now: () => new Date("2026-10-13T00:00:00+11:00"),
    run,
  });

  it("passes the inner result through unchanged on success", async () => {
    const result = await runProvisionOwnerMain(deps(async () => created()));
    expect(result).toEqual(created());
  });

  it("returns the fixed fail result and leaks nothing when the run throws", async () => {
    const MARKER = `marker-should-never-leak-${Math.random()}`;
    const result = await runProvisionOwnerMain(
      deps(async () => {
        throw new Error(MARKER);
      }),
    );
    expect(result).toEqual(failure("fail"));
    const out = `${result.stdout}${result.stderr}`;
    expect(out).not.toContain(MARKER);
  });
});

/**
 * Isolates the exact `createAwsKmsPort(...)` call argument by balanced-paren scan,
 * so the assertions below read only that construction and not the whole file. The
 * inner `new KMSClient({ ... })` paren is handled by the depth counter.
 */
function kmsPortCall(src: string): string {
  const start = src.indexOf("createAwsKmsPort({");
  if (start < 0) {
    throw new Error("createAwsKmsPort call not found");
  }
  let depth = 0;
  for (let i = src.indexOf("(", start); i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return src.slice(start, i + 1);
      }
    }
  }
  throw new Error("unbalanced createAwsKmsPort call");
}

describe("provision-owner source", () => {
  const DIR = path.dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(path.join(DIR, "provision-owner.ts"), "utf8");

  it("gives the KMS adapter a no-op info logger in the entrypoint", () => {
    // The dispatch IIFE constructs the real KMS port and only runs at module load as
    // the process entrypoint, so a source-text pin is the only practical way to assert
    // its logger. The info field must be the literal no-op `() => undefined`; anything
    // that can write (console.log, a body that calls process.stdout.write) must fail,
    // so no 'kms' line can ever reach stdout. Whitespace variation is tolerated; a
    // non-empty body or a non-empty parameter list is not.
    const call = kmsPortCall(src);
    expect(call).toMatch(/info:\s*\(\)\s*=>\s*undefined/);
    expect(call).not.toMatch(/console\s*\./);
    expect(call).not.toMatch(/process\s*\.\s*stdout/);
  });
});

describe("runProvisionOwner proof path", () => {
  const DOMAIN = "inbox.staging.example.test";
  const PROOF_EMAIL = `proof-owner-abcd@${DOMAIN}`;
  // Planted: neither form of this code may reach a stream.
  const CODE = "ABCD EFGH 2345 67AB";
  const CODE_RAW = "ABCDEFGH234567AB";

  type ProofOptions = {
    environment?: string | undefined;
    domain?: string | undefined;
    email?: string;
    proof?: unknown;
  };

  async function runProof(options: ProofOptions = {}): Promise<ProvisionOwnerResult> {
    const payload = {
      organisationSlug: ORG_SLUG,
      communitySlug: COMMUNITY_SLUG,
      email: options.email ?? PROOF_EMAIL,
      proof: "proof" in options ? options.proof : { setupCode: CODE },
    };
    const result = await runProvisionOwner({
      source: { PROVISION_SECRET_ARN: ARN },
      readSecret: async () => JSON.stringify(payload),
      platform: fakeSql,
      app: fakeSql,
      identity: fakeSql,
      kms: fakeKms,
      keyArn: KEY_ARN,
      now: () => new Date("2026-10-13T00:00:00+11:00"),
      environment: "environment" in options ? options.environment : "staging",
      proofInboxDomain: "domain" in options ? options.domain : DOMAIN,
    });
    const out = `${result.stdout}${result.stderr}`;
    for (const value of [CODE, CODE_RAW, "ABCD", "EFGH", "2345", "67AB"]) {
      expect(out).not.toContain(value);
    }
    return result;
  }

  function expectNoDatabaseWork(): void {
    expect(mFindOrg).not.toHaveBeenCalled();
    expect(mFindCommunity).not.toHaveBeenCalled();
    expect(mCreateImplicit).not.toHaveBeenCalled();
    expect(mFindOwner).not.toHaveBeenCalled();
    expect(mFindOrCreate).not.toHaveBeenCalled();
    expect(mFindUser).not.toHaveBeenCalled();
    expect(mIssue).not.toHaveBeenCalled();
    expect(mBootstrap).not.toHaveBeenCalled();
  }

  it("issues the given code for a proof owner on staging, then bootstraps", async () => {
    expect(await runProof()).toEqual(created());
    expect(mIssue).toHaveBeenCalledTimes(1);
    expect(mIssue).toHaveBeenCalledWith(fakeSql, fakeKms, KEY_ARN, {
      userId: OWNER_ID,
      code: CODE,
      now: new Date("2026-10-13T00:00:00+11:00"),
    });
    expect(mIssue.mock.invocationCallOrder[0]!).toBeGreaterThan(
      mFindOrCreate.mock.invocationCallOrder[0]!,
    );
    expect(mIssue.mock.invocationCallOrder[0]!).toBeLessThan(
      mBootstrap.mock.invocationCallOrder[0]!,
    );
  });

  it.each([
    ["prod", { environment: "prod" }],
    ["no environment", { environment: undefined }],
    ["a missing domain", { domain: undefined }],
    ["a suffix collision without the @", { email: `proof-owner-abcd@evil${DOMAIN}` }],
    ["a suffix collision with a longer local part", { email: `x@evil${DOMAIN}` }],
    ["a subdomain of the domain", { email: `proof-owner-abcd@sub.${DOMAIN}` }],
    ["an unescaped dot", { email: "proof-owner-abcd@inboxXstaging.example.test" }],
    ["an upper-case address", { email: `Proof-Owner-abcd@${DOMAIN}` }],
    ["an upper-case domain", { email: `proof-owner-abcd@${DOMAIN.toUpperCase()}` }],
    ["a non-proof local part", { email: `someone@${DOMAIN}` }],
    ["a too-short proof suffix", { email: `proof-owner-abc@${DOMAIN}` }],
    ["a digit in the proof suffix", { email: `proof-owner-ab1d@${DOMAIN}` }],
    ["a trailing newline", { email: `${PROOF_EMAIL}\n` }],
    ["a malformed code", { proof: { setupCode: "not-a-code" } }],
    ["an empty code", { proof: { setupCode: "" } }],
  ] as [string, ProofOptions][])(
    "refuses with proof for %s and does no database work",
    async (_, options) => {
      expect(await runProof(options)).toEqual(failure("proof"));
      expectNoDatabaseWork();
    },
  );

  it.each([
    ["an extra key", { setupCode: CODE, extra: "x" }],
    ["no code", {}],
    ["a non-string code", { setupCode: 12 }],
    ["an array", [CODE]],
    ["null", null],
    ["a string", CODE],
  ] as [string, unknown][])("refuses with shape for proof holding %s", async (_, proof) => {
    expect(await runProof({ proof })).toEqual(failure("shape"));
    expectNoDatabaseWork();
  });

  it("escapes regex metacharacters in the domain", async () => {
    // A domain with a "+" only matches itself when escaped.
    const domain = "inbox.a+b.example.test";
    expect(await runProof({ domain, email: `proof-owner-abcd@${domain}` })).toEqual(created());
    vi.clearAllMocks();
    expect(await runProof({ domain, email: "proof-owner-abcd@inbox.aab.example.test" })).toEqual(
      failure("proof"),
    );
    expectNoDatabaseWork();
  });

  it("aborts with proof_code when the issue throws, before bootstrapping", async () => {
    mIssue.mockRejectedValue(new Error(`boom ${CODE_RAW}`));
    expect(await runProof()).toEqual(failure("proof_code"));
    expect(mBootstrap).not.toHaveBeenCalled();
  });

  it("aborts with proof_code when the user is not awaiting a set-up code", async () => {
    mIssue.mockResolvedValue({ outcome: "setup_code_not_required" });
    expect(await runProof()).toEqual(failure("proof_code"));
    expect(mBootstrap).not.toHaveBeenCalled();
  });

  it("issues nothing when the owner is already bootstrapped", async () => {
    mFindOwner.mockResolvedValue({ userId: OWNER_ID });
    mFindUser.mockResolvedValue({ userId: OWNER_ID });
    expect(await runProof()).toEqual(bootstrapped());
    expect(mIssue).not.toHaveBeenCalled();
    expect(mFindOrCreate).not.toHaveBeenCalled();
  });

  it("issues nothing when the email is in use", async () => {
    mFindOrCreate.mockResolvedValue({ userId: OWNER_ID, setupCode: "in_use" });
    expect(await runProof()).toEqual(failure("in_use"));
    expect(mIssue).not.toHaveBeenCalled();
  });

  it("without proof, never issues and behaves as before, even with the new deps set", async () => {
    const result = await runProvisionOwner({
      source: { PROVISION_SECRET_ARN: ARN },
      readSecret: async () => SECRET,
      platform: fakeSql,
      app: fakeSql,
      identity: fakeSql,
      kms: fakeKms,
      keyArn: KEY_ARN,
      now: () => new Date("2026-10-13T00:00:00+11:00"),
      environment: "prod",
      proofInboxDomain: undefined,
    });
    expect(result).toEqual(created());
    expect(mIssue).not.toHaveBeenCalled();
  });
});
