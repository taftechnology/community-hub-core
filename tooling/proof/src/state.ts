import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { isInsideRepository } from "./evidence.js";
import { registerSecretValue } from "./filter.js";
import type { Journey } from "./journey.js";
import type { Limiter } from "./limits.js";
import { parseCommunitySlug } from "./live.js";
import type { PasskeyCredential } from "./passkey.js";
import { OWNER_JOURNEY, selectFrom } from "./runner.js";
import type { SecretStore } from "./secrets.js";

// The state a run saves so a later `--resume` can pick up where it stopped. It is a 0600 file in
// the run's own 0700 evidence folder, outside the repository. It holds synthetic staging (or
// local) values only, and never the set-up code, which is spent before the file is first written.

export const STATE_FILE = "state.json";
export type Target = "staging" | "local";

/** A refusal with one word to print. Never the value that caused it. */
export class StateRefusal extends Error {
  readonly word: string;
  constructor(word: string) {
    super(word);
    this.name = "StateRefusal";
    this.word = word;
  }
}

export interface JourneyRecord {
  name: string;
  status: "passed" | "failed" | "skipped";
  /** True when the flow ran to its end, whatever problems it recorded. */
  finished: boolean;
}

export interface IdentityState {
  totpSecret?: string;
  /** Backup codes not yet used. */
  backupCodes: string[];
  passkeys: PasskeyCredential[];
  /** The parish app session of a member address. */
  memberSession?: string;
  /** The invitation, while the identity has not set up two-step sign-in with it yet. */
  inviteLink?: string;
  /** The code shown with that invitation. Kept and dropped with the link. */
  inviteCode?: string;
  /** The owner changed this identity's role. Its journey cannot be resumed. */
  roleChanged?: true;
}

export interface RunState {
  version: 1;
  target: Target;
  zone: string;
  runId: string;
  ownerEmail: string;
  organisationSlug: string;
  communitySlug: string;
  identities: Record<string, IdentityState>;
  /** Email-code starts in the last hour, by address, as times in milliseconds. */
  emailStarts: Record<string, number[]>;
  journeys: JourneyRecord[];
}

export function buildState(input: {
  target: Target;
  zone: string;
  runId: string;
  ownerEmail: string;
  organisationSlug: string;
  communitySlug: string;
  store: SecretStore;
  limiter: Limiter;
  journeys: readonly JourneyRecord[];
}): RunState {
  const identities: Record<string, IdentityState> = {};
  const identity = (name: string): IdentityState =>
    (identities[name] ??= { backupCodes: [], passkeys: [] });
  for (const { identity: who, kind, value } of input.store.exportSecrets()) {
    if (kind === "totpSecret") {
      identity(who).totpSecret = value;
    } else if (kind === "inviteLink") {
      identity(who).inviteLink = value;
    } else if (kind === "inviteCode") {
      identity(who).inviteCode = value;
    } else if (kind === "memberSession") {
      identity(who).memberSession = value;
    }
    // Any other kind, the set-up code above all, is not saved.
  }
  for (const [who, codes] of Object.entries(input.store.exportBackupCodes())) {
    identity(who).backupCodes = codes;
  }
  for (const [who, passkeys] of Object.entries(input.store.exportPasskeys())) {
    identity(who).passkeys = passkeys;
  }
  for (const who of input.store.exportRoleChanged()) {
    identity(who).roleChanged = true;
  }
  for (const saved of Object.values(identities)) {
    // An identity with a TOTP secret has used its invitation.
    if (saved.totpSecret !== undefined) {
      delete saved.inviteLink;
      delete saved.inviteCode;
    }
  }
  return {
    version: 1,
    target: input.target,
    zone: input.zone,
    runId: input.runId,
    ownerEmail: input.ownerEmail,
    organisationSlug: input.organisationSlug,
    communitySlug: input.communitySlug,
    identities,
    emailStarts: input.limiter.snapshot(),
    journeys: input.journeys.map((record) => ({ ...record })),
  };
}

/** Writes through a temporary file, so the file is never seen half written, and always 0600. */
export function writeState(dir: string, state: RunState): void {
  const file = join(dir, STATE_FILE);
  const temporary = `${file}.tmp`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, file);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isCommunitySlug(value: string): boolean {
  try {
    parseCommunitySlug(value);
    return true;
  } catch {
    return false;
  }
}

function isRunState(value: unknown): value is RunState {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const v = value as Record<string, unknown>;
  const identities = v.identities as Record<string, Record<string, unknown>> | undefined;
  const starts = v.emailStarts as Record<string, unknown> | undefined;
  return (
    v.version === 1 &&
    (v.target === "staging" || v.target === "local") &&
    typeof v.zone === "string" &&
    typeof v.runId === "string" &&
    typeof v.ownerEmail === "string" &&
    typeof v.organisationSlug === "string" &&
    typeof v.communitySlug === "string" &&
    isCommunitySlug(v.communitySlug) &&
    typeof identities === "object" &&
    identities !== null &&
    Object.values(identities).every(
      (entry) =>
        isStringArray(entry.backupCodes) &&
        Array.isArray(entry.passkeys) &&
        (entry.totpSecret === undefined || typeof entry.totpSecret === "string") &&
        (entry.memberSession === undefined || typeof entry.memberSession === "string") &&
        (entry.inviteLink === undefined || typeof entry.inviteLink === "string") &&
        (entry.inviteCode === undefined || typeof entry.inviteCode === "string") &&
        (entry.roleChanged === undefined || entry.roleChanged === true),
    ) &&
    typeof starts === "object" &&
    starts !== null &&
    Object.values(starts).every(
      (times) => Array.isArray(times) && times.every((time) => typeof time === "number"),
    ) &&
    Array.isArray(v.journeys)
  );
}

/**
 * Reads the saved state of an earlier run. It is refused, with one word, when the file is missing
 * or not a state (`state-missing`), when its folder is not 0700 or is inside the repository
 * (`state-repo`), when the file is not 0600 (`state-mode`), or when it was written for another
 * zone or target (`state-zone`). Every secret in it is registered with the output filter before
 * this returns.
 */
export function loadState(dir: string, expected: { zone: string; target: Target }): RunState {
  const file = join(dir, STATE_FILE);
  if (!existsSync(file)) {
    throw new StateRefusal("state-missing");
  }
  if ((statSync(dir).mode & 0o777) !== 0o700 || isInsideRepository(dir)) {
    throw new StateRefusal("state-repo");
  }
  if ((statSync(file).mode & 0o777) !== 0o600) {
    throw new StateRefusal("state-mode");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new StateRefusal("state-missing");
  }
  if (!isRunState(parsed)) {
    throw new StateRefusal("state-missing");
  }
  const state = parsed;
  if (
    state.zone !== expected.zone ||
    state.target !== expected.target ||
    !state.ownerEmail.endsWith(`@inbox.${expected.zone}`)
  ) {
    throw new StateRefusal("state-zone");
  }
  for (const saved of Object.values(state.identities)) {
    const secrets = [saved.totpSecret, saved.inviteLink, saved.memberSession, ...saved.backupCodes];
    for (const secret of secrets) {
      if (secret !== undefined) {
        registerSecretValue(secret);
        registerSecretValue(secret.replace(/^#invite=/, ""));
      }
    }
    if (saved.inviteCode !== undefined) {
      registerSecretValue(saved.inviteCode);
      registerSecretValue(saved.inviteCode.replaceAll("-", ""));
    }
    for (const passkey of saved.passkeys) {
      registerSecretValue(passkey.privateKey);
    }
  }
  return state;
}

/** Puts the saved secrets and email-code starts back into a fresh run's store and limiter. */
export function restoreState(state: RunState, store: SecretStore, limiter: Limiter): void {
  for (const [who, saved] of Object.entries(state.identities)) {
    if (saved.totpSecret !== undefined) {
      store.setSecret(who, "totpSecret", saved.totpSecret);
    }
    if (saved.inviteLink !== undefined) {
      store.setSecret(who, "inviteLink", saved.inviteLink);
    }
    if (saved.inviteCode !== undefined) {
      store.setSecret(who, "inviteCode", saved.inviteCode);
    }
    if (saved.memberSession !== undefined) {
      store.setSecret(who, "memberSession", saved.memberSession);
    }
    store.setBackupCodes(who, saved.backupCodes);
    store.setPasskeys(who, saved.passkeys);
    if (saved.roleChanged === true) {
      store.markRoleChanged(who);
    }
  }
  limiter.load(state.emailStarts);
}

export interface ResumePlan {
  /** The journeys to run again: the named one and every later one, in order. */
  journeys: Journey[];
  /** Earlier journeys that finished in the saved run. They count for `needs`. */
  priorFinished: string[];
  /** True when `billing-checkout` finished, so the self-serve step is not repeated. */
  skipSelfServe: boolean;
  /** The saved records of the journeys before the resume point. */
  prior: JourneyRecord[];
}

/** The owner journey is never resumed, because a failed one needs a fresh run. */
export function assertResumable(all: readonly Journey[], from: string): Journey[] {
  if (from === OWNER_JOURNEY) {
    throw new StateRefusal("resume-owner");
  }
  try {
    return selectFrom(all, from);
  } catch {
    throw new StateRefusal("resume-unknown");
  }
}

export function planResume(state: RunState, all: readonly Journey[], from: string): ResumePlan {
  const journeys = assertResumable(all, from);
  const later = new Set(journeys.map((journey) => journey.name));
  const prior = state.journeys.filter((record) => !later.has(record.name));
  return {
    journeys,
    priorFinished: prior.filter((record) => record.finished).map((record) => record.name),
    skipSelfServe: state.journeys.some(
      (record) => record.name === "billing-checkout" && record.finished,
    ),
    prior,
  };
}
