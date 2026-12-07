import { inspect } from "node:util";

export type SecretKind = "totpSecret" | "setupCode" | "inviteLink";

const HIDDEN = "[secret store: nothing shown]";

/**
 * In-memory values for one run, keyed by journey identity. Private fields mean it has no own
 * property to list, and every way of turning it into text gives a fixed string. It is never saved.
 */
export class SecretStore {
  readonly #values = new Map<string, string>();
  readonly #backup = new Map<string, string[]>();

  setSecret(identity: string, kind: SecretKind, value: string): void {
    this.#values.set(`${identity}\u0000${kind}`, value);
  }

  getSecret(identity: string, kind: SecretKind): string | undefined {
    return this.#values.get(`${identity}\u0000${kind}`);
  }

  setBackupCodes(identity: string, codes: readonly string[]): void {
    this.#backup.set(identity, [...codes]);
  }

  takeBackupCode(identity: string): string | undefined {
    return this.#backup.get(identity)?.shift();
  }

  backupCodesLeft(identity: string): number {
    return this.#backup.get(identity)?.length ?? 0;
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
