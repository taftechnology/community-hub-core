import { inspect } from "node:util";

import { registerSecretValue } from "./filter.js";
import type { PasskeyCredential } from "./passkey.js";

export type SecretKind = "totpSecret" | "setupCode" | "inviteLink" | "inviteCode" | "memberSession";

const HIDDEN = "[secret store: nothing shown]";

/**
 * In-memory values for one run, keyed by journey identity. Private fields mean it has no own
 * property to list, and every way of turning it into text gives a fixed string. It is never saved.
 */
export class SecretStore {
  readonly #values = new Map<string, string>();
  readonly #backup = new Map<string, string[]>();
  readonly #passkeys = new Map<string, PasskeyCredential[]>();
  readonly #roleChanged = new Set<string>();

  /** Not a secret: the identity's role was changed in the run, so a resume cannot reuse it. */
  markRoleChanged(identity: string): void {
    this.#roleChanged.add(identity);
  }

  roleChanged(identity: string): boolean {
    return this.#roleChanged.has(identity);
  }

  exportRoleChanged(): string[] {
    return [...this.#roleChanged];
  }

  setSecret(identity: string, kind: SecretKind, value: string): void {
    this.#values.set(`${identity}\u0000${kind}`, value);
    // The output filter learns it now, so no later line or error can carry it out.
    registerSecretValue(value);
    if (kind === "inviteLink") {
      registerSecretValue(value.replace(/^#invite=/, ""));
    }
    // Both codes are shown in groups, and may be typed or echoed without the hyphens.
    if (kind === "inviteCode" || kind === "setupCode") {
      registerSecretValue(value.replaceAll("-", ""));
    }
  }

  /** Drops a value that is spent, so it is not saved. The output filter still knows it. */
  forgetSecret(identity: string, kind: SecretKind): void {
    this.#values.delete(`${identity}\u0000${kind}`);
  }

  getSecret(identity: string, kind: SecretKind): string | undefined {
    return this.#values.get(`${identity}\u0000${kind}`);
  }

  setBackupCodes(identity: string, codes: readonly string[]): void {
    this.#backup.set(identity, [...codes]);
    for (const code of codes) {
      registerSecretValue(code);
    }
  }

  takeBackupCode(identity: string): string | undefined {
    return this.#backup.get(identity)?.shift();
  }

  backupCodesLeft(identity: string): number {
    return this.#backup.get(identity)?.length ?? 0;
  }

  setPasskeys(identity: string, credentials: readonly PasskeyCredential[]): void {
    this.#passkeys.set(
      identity,
      credentials.map((credential) => ({ ...credential })),
    );
    for (const credential of credentials) {
      registerSecretValue(credential.privateKey);
    }
  }

  getPasskeys(identity: string): PasskeyCredential[] {
    return (this.#passkeys.get(identity) ?? []).map((credential) => ({ ...credential }));
  }

  /** Every secret held, of every kind. The caller decides which kinds may be saved. */
  exportSecrets(): { identity: string; kind: SecretKind; value: string }[] {
    return [...this.#values].map(([key, value]) => {
      const [identity = "", kind = ""] = key.split("\u0000");
      return { identity, kind: kind as SecretKind, value };
    });
  }

  exportBackupCodes(): Record<string, string[]> {
    return Object.fromEntries([...this.#backup].map(([identity, codes]) => [identity, [...codes]]));
  }

  exportPasskeys(): Record<string, PasskeyCredential[]> {
    return Object.fromEntries(
      [...this.#passkeys].map(([identity, list]) => [identity, list.map((c) => ({ ...c }))]),
    );
  }

  toJSON(): string {
    return HIDDEN;
  }

  toString(): string {
    return HIDDEN;
  }

  [inspect.custom](): string {
    return HIDDEN;
  }
}
