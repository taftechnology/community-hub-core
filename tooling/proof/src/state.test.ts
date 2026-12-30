import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { JOURNEYS } from "../journeys/index.js";
import { clearKnownValues, refusedKinds } from "./filter.js";
import { createLimiter } from "./limits.js";
import type { PasskeyCredential } from "./passkey.js";
import { SecretStore } from "./secrets.js";
import {
  STATE_FILE,
  StateRefusal,
  buildState,
  loadState,
  planResume,
  restoreState,
  writeState,
  type RunState,
} from "./state.js";

const ZONE = "staging.example.invalid";
const OWNER = `proof-owner-abcdefgh@inbox.${ZONE}`;
const STAFF = `proof-invite-passkey-abcdefgh@inbox.${ZONE}`;
const SETUP_CODE = "QWERTYUIOPASDFGH";
const TOTP = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const BACKUP = "ABCDEFGHJKLM";
const TOKEN = "tok-9Zx.AbC_defGhi";
const INVITE_CODE = ["ABCD", "EFGH", "JKMN", "PQRS"].join("-");
const PASSKEY: PasskeyCredential = {
  credentialId: "Y3JlZC1pZA==",
  isResidentCredential: true,
  rpId: "admin.example.invalid",
  privateKey: "cHJpdmF0ZS1rZXktYnl0ZXM=",
  userHandle: "dXNlcg==",
  signCount: 2,
};

let base: string;
let dir: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "proof-state-test-"));
  dir = join(base, "ch-proof-abcdefgh");
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
});
afterEach(() => {
  clearKnownValues();
  rmSync(base, { recursive: true, force: true });
});

function fixture(journeys: RunState["journeys"] = []) {
  const store = new SecretStore();
  store.setSecret(OWNER, "setupCode", SETUP_CODE);
  store.setSecret(OWNER, "totpSecret", TOTP);
  store.setBackupCodes(OWNER, [BACKUP, "NOPQRSTUVWXY"]);
  store.setSecret(STAFF, "inviteLink", `#invite=${TOKEN}`);
  store.setSecret(STAFF, "inviteCode", INVITE_CODE);
  store.setPasskeys(STAFF, [PASSKEY]);
  let now = 1_000_000;
  const limiter = createLimiter(() => now);
  limiter.recordStart(OWNER);
  now += 60_000;
  limiter.recordStart(STAFF);
  const state = buildState({
    target: "staging",
    zone: ZONE,
    runId: "abcdefgh",
    ownerEmail: OWNER,
    organisationSlug: "proof-11112222",
    communitySlug: "proof-33334444",
    store,
    limiter,
    journeys,
  });
  return { store, limiter, state };
}

const EXPECT = { zone: ZONE, target: "staging" } as const;

describe("state file", () => {
  it("round-trips through a 0600 file in the evidence folder", () => {
    const { state } = fixture([{ name: "auth-owner", status: "passed", finished: true }]);
    writeState(dir, state);
    const file = join(dir, STATE_FILE);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(loadState(dir, EXPECT)).toEqual(state);
    expect(state.identities[OWNER]?.totpSecret).toBe(TOTP);
    expect(state.identities[OWNER]?.backupCodes).toEqual([BACKUP, "NOPQRSTUVWXY"]);
    expect(state.identities[STAFF]?.passkeys).toEqual([PASSKEY]);
    expect(state.emailStarts[OWNER]).toEqual([1_000_000]);
    expect(state.emailStarts[STAFF]).toEqual([1_060_000]);
  });

  it("is written 0600 even over an older, wider file, and leaves no temp file", () => {
    const file = join(dir, STATE_FILE);
    writeFileSync(file, "old", { mode: 0o644 });
    chmodSync(file, 0o644);
    writeState(dir, fixture().state);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });

  it("never holds the set-up code", () => {
    writeState(dir, fixture().state);
    const text = readFileSync(join(dir, STATE_FILE), "utf8");
    expect(text).not.toContain(SETUP_CODE);
    expect(text.toLowerCase()).not.toContain("setupcode");
  });

  it("carries the new address secret and the role mark to the resumed run", () => {
    const { store, limiter } = fixture();
    const changed = STAFF.replace("@", "-new@");
    store.setSecret(changed, "totpSecret", "NEWADDRESSSECRET");
    store.markRoleChanged(STAFF);
    const state = buildState({
      target: "staging",
      zone: ZONE,
      runId: "abcdefgh",
      ownerEmail: OWNER,
      organisationSlug: "proof-11112222",
      communitySlug: "proof-33334444",
      store,
      limiter,
      journeys: [],
    });
    const next = new SecretStore();
    restoreState(state, next, createLimiter());
    expect(next.getSecret(changed, "totpSecret")).toBe("NEWADDRESSSECRET");
    expect(next.roleChanged(STAFF)).toBe(true);
    expect(next.roleChanged(changed)).toBe(false);
  });

  it("keeps an invitation link for the identity it was sent to, and no other", () => {
    const { store, limiter } = fixture();
    const state = buildState({
      target: "staging",
      zone: ZONE,
      runId: "abcdefgh",
      ownerEmail: OWNER,
      organisationSlug: "proof-11112222",
      communitySlug: "proof-33334444",
      store,
      limiter,
      journeys: [],
    });
    expect(state.identities[STAFF]?.inviteLink).toBe(`#invite=${TOKEN}`);
    expect(state.identities[OWNER]?.inviteLink).toBeUndefined();
  });

  it("keeps an invitation code and link until the invitation is accepted", () => {
    const { store, limiter, state } = fixture();
    expect(state.identities[STAFF]?.inviteCode).toBe(INVITE_CODE);
    const save = () =>
      buildState({
        target: "staging",
        zone: ZONE,
        runId: "abcdefgh",
        ownerEmail: OWNER,
        organisationSlug: "proof-11112222",
        communitySlug: "proof-33334444",
        store,
        limiter,
        journeys: [],
      });
    // Sign-in is set up and the invitation is not accepted yet: a resume needs both.
    store.setSecret(STAFF, "totpSecret", TOTP);
    const waiting = save();
    expect(waiting.identities[STAFF]?.inviteLink).toBe(`#invite=${TOKEN}`);
    expect(waiting.identities[STAFF]?.inviteCode).toBe(INVITE_CODE);

    store.forgetSecret(STAFF, "inviteLink");
    store.forgetSecret(STAFF, "inviteCode");
    const used = save();
    expect(used.identities[STAFF]?.inviteCode).toBeUndefined();
    expect(used.identities[STAFF]?.inviteLink).toBeUndefined();
    expect(JSON.stringify(used)).not.toContain(INVITE_CODE);
  });

  it("restores the store and the limiter from the saved state", () => {
    const { state } = fixture();
    const store = new SecretStore();
    let now = 1_100_000;
    const limiter = createLimiter(() => now);
    restoreState(state, store, limiter);
    expect(store.getSecret(OWNER, "totpSecret")).toBe(TOTP);
    expect(store.getSecret(OWNER, "setupCode")).toBeUndefined();
    expect(store.backupCodesLeft(OWNER)).toBe(2);
    expect(store.takeBackupCode(OWNER)).toBe(BACKUP);
    expect(store.getSecret(STAFF, "inviteLink")).toBe(`#invite=${TOKEN}`);
    expect(store.getSecret(STAFF, "inviteCode")).toBe(INVITE_CODE);
    expect(store.getPasskeys(STAFF)).toEqual([PASSKEY]);
    expect(limiter.snapshot()[STAFF]).toEqual([1_060_000]);
    now += 1;
  });
});

describe("state refusals", () => {
  it("state-missing: no file, or one that is not a state", () => {
    expect(() => loadState(dir, EXPECT)).toThrow(StateRefusal);
    try {
      loadState(dir, EXPECT);
    } catch (error) {
      expect((error as StateRefusal).word).toBe("state-missing");
    }
    const file = join(dir, STATE_FILE);
    writeFileSync(file, "not json", { mode: 0o600 });
    expect(() => loadState(dir, EXPECT)).toThrow(/state-missing/);
  });

  it("state-mode: the file is not 0600", () => {
    writeState(dir, fixture().state);
    chmodSync(join(dir, STATE_FILE), 0o644);
    expect(() => loadState(dir, EXPECT)).toThrow(/state-mode/);
    chmodSync(join(dir, STATE_FILE), 0o640);
    expect(() => loadState(dir, EXPECT)).toThrow(/state-mode/);
  });

  it("state-repo: the folder is not 0700", () => {
    writeState(dir, fixture().state);
    chmodSync(dir, 0o755);
    expect(() => loadState(dir, EXPECT)).toThrow(/state-repo/);
  });

  it("state-repo: the folder is inside the repository, even with the right modes", () => {
    const repo = fileURLToPath(new URL("../../../", import.meta.url));
    const inside = mkdtempSync(join(repo, "tooling", "proof", ".state-repo-test-"));
    try {
      chmodSync(inside, 0o700);
      writeState(inside, fixture().state);
      expect(() => loadState(inside, EXPECT)).toThrow(/state-repo/);
    } finally {
      rmSync(inside, { recursive: true, force: true });
    }
  });

  it("state-zone: written for another zone, another target, or an owner outside the zone", () => {
    writeState(dir, fixture().state);
    expect(() => loadState(dir, { zone: "other.example.invalid", target: "staging" })).toThrow(
      /state-zone/,
    );
    expect(() => loadState(dir, { zone: ZONE, target: "local" })).toThrow(/state-zone/);
    const state = fixture().state;
    state.ownerEmail = "proof-owner-abcdefgh@inbox.other.example.invalid";
    writeState(dir, state);
    expect(() => loadState(dir, EXPECT)).toThrow(/state-zone/);
  });

  it("a refusal prints its word only", () => {
    expect(new StateRefusal("state-mode").message).toBe("state-mode");
  });
});

describe("loaded secrets and the output filter", () => {
  it("refuses the TOTP secret, a backup code and an invitation token once loaded", () => {
    writeState(dir, fixture().state);
    clearKnownValues();
    expect(refusedKinds(`x ${TOKEN} y`)).not.toContain("secret-value");
    loadState(dir, EXPECT);
    expect(refusedKinds(`x ${TOTP.toLowerCase()} y`)).toContain("secret-value");
    expect(refusedKinds(`x ${BACKUP} y`)).toContain("secret-value");
    expect(refusedKinds(`x ${TOKEN} y`)).toContain("secret-value");
    expect(refusedKinds(`x #invite=${TOKEN} y`)).toContain("secret-value");
    expect(refusedKinds(`x ${INVITE_CODE} y`)).toContain("secret-value");
    expect(refusedKinds(`x ${INVITE_CODE.replaceAll("-", "")} y`)).toContain("secret-value");
    expect(refusedKinds(`x ${PASSKEY.privateKey} y`)).toContain("secret-value");
  });
});

describe("the member's session in state.json", () => {
  const MEMBER = `proof-member-abcdefgh@inbox.${ZONE}`;
  const SESSION = "made.up-member~session_1";

  function withSession() {
    const { store, limiter } = fixture();
    store.setSecret(MEMBER, "memberSession", SESSION);
    return buildState({
      target: "staging",
      zone: ZONE,
      runId: "abcdefgh",
      ownerEmail: OWNER,
      organisationSlug: "proof-11112222",
      communitySlug: "proof-33334444",
      store,
      limiter,
      journeys: [],
    });
  }

  it("is saved in a 0600 file, registered again on load, and restored", () => {
    writeState(dir, withSession());
    expect(statSync(join(dir, STATE_FILE)).mode & 0o777).toBe(0o600);
    clearKnownValues();
    expect(refusedKinds(`x ${SESSION} y`)).not.toContain("secret-value");
    const loaded = loadState(dir, EXPECT);
    expect(loaded.identities[MEMBER]?.memberSession).toBe(SESSION);
    expect(refusedKinds(`x ${SESSION} y`)).toContain("secret-value");
    const store = new SecretStore();
    restoreState(loaded, store, createLimiter());
    expect(store.getSecret(MEMBER, "memberSession")).toBe(SESSION);
  });

  it("is not read from a file that is not 0600", () => {
    writeState(dir, withSession());
    chmodSync(join(dir, STATE_FILE), 0o644);
    expect(() => loadState(dir, EXPECT)).toThrow(/state-mode/);
  });

  it("is refused when it is not text", () => {
    const state = withSession();
    (state.identities[MEMBER] as unknown as Record<string, unknown>).memberSession = 7;
    writeState(dir, state);
    expect(() => loadState(dir, EXPECT)).toThrow(/state-missing/);
  });
});

describe("planResume", () => {
  const records = (names: string[]): RunState["journeys"] =>
    names.map((name) => ({ name, status: "passed", finished: true }));
  const upTo = (last: string): string[] => {
    const names = JOURNEYS.map((journey) => journey.name);
    return names.slice(0, names.indexOf(last) + 1);
  };

  it("resumes at people-family: earlier journeys are skipped and billing-checkout counts as finished", () => {
    const { state } = fixture(records(upTo("people-contacts")));
    const plan = planResume(state, JOURNEYS, "people-family");
    expect(plan.journeys.map((journey) => journey.name)).toEqual([
      "people-family",
      "people-children",
      "pictures",
      "engagement-mass-times",
      "engagement-public",
      "forms-public",
      "app-member",
      "giving",
    ]);
    expect(plan.priorFinished).toContain("billing-checkout");
    expect(plan.priorFinished).toContain("auth-owner");
    expect(plan.skipSelfServe).toBe(true);
    expect(plan.prior.map((record) => record.name)).toEqual(upTo("people-contacts"));
  });

  it("does not count a journey that did not finish, and keeps the mode step", () => {
    const names = upTo("billing-readonly");
    const { state } = fixture([
      ...records(names),
      { name: "billing-checkout", status: "failed", finished: false },
    ]);
    const plan = planResume(state, JOURNEYS, "billing-checkout");
    expect(plan.skipSelfServe).toBe(false);
    expect(plan.priorFinished).not.toContain("billing-checkout");
  });

  it("keeps the mode step when billing-checkout did not finish, resuming later", () => {
    const { state } = fixture([
      ...records(upTo("billing-readonly")),
      { name: "billing-checkout", status: "failed", finished: false },
      { name: "people-contacts", status: "skipped", finished: false },
    ]);
    expect(planResume(state, JOURNEYS, "people-contacts").skipSelfServe).toBe(false);
  });

  it("refuses the owner journey with resume-owner, and an unknown name", () => {
    const { state } = fixture();
    expect(() => planResume(state, JOURNEYS, "auth-owner")).toThrow(/resume-owner/);
    expect(() => planResume(state, JOURNEYS, "no-such-journey")).toThrow(/resume-unknown/);
  });
});

describe("a saved parish slug", () => {
  it.each(["", "not a slug", "../x", "proof.example.test", "UPPER"])(
    "is refused when it is %j",
    (communitySlug) => {
      writeState(dir, { ...fixture().state, communitySlug });
      expect(() => loadState(dir, EXPECT)).toThrow(StateRefusal);
    },
  );
});
