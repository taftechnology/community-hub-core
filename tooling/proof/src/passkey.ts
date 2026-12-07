import type { Page } from "@playwright/test";

/** One credential as CDP's `WebAuthn.getCredentials` gives it and `WebAuthn.addCredential` takes it. */
export interface PasskeyCredential {
  credentialId: string;
  isResidentCredential: boolean;
  rpId?: string;
  /** Base64 of the private key. A secret: it is registered with the output filter when stored. */
  privateKey: string;
  userHandle?: string;
  signCount: number;
  largeBlob?: string;
}

export interface VirtualPasskey {
  /** The credentials the authenticator holds now, for saving with a run's state. */
  export(): Promise<PasskeyCredential[]>;
  remove(): Promise<void>;
}

/**
 * A CDP virtual authenticator on a page: ctap2, internal, resident keys, user verification on.
 * Credentials from an earlier export are added to it, so a second browser signs in with them.
 */
export async function addVirtualPasskey(
  page: Page,
  credentials: readonly PasskeyCredential[] = [],
): Promise<VirtualPasskey> {
  const session = await page.context().newCDPSession(page);
  await session.send("WebAuthn.enable");
  const added = (await session.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })) as { authenticatorId: string };
  for (const credential of credentials) {
    await session.send("WebAuthn.addCredential", {
      authenticatorId: added.authenticatorId,
      credential,
    });
  }
  return {
    async export() {
      const result = (await session.send("WebAuthn.getCredentials", {
        authenticatorId: added.authenticatorId,
      })) as { credentials: PasskeyCredential[] };
      return result.credentials;
    },
    async remove() {
      await session.send("WebAuthn.removeVirtualAuthenticator", {
        authenticatorId: added.authenticatorId,
      });
      await session.send("WebAuthn.disable");
      await session.detach();
    },
  };
}
