import { createPrivateKey, type KeyObject } from "node:crypto";

import { listPushApps } from "@community-hub/tenancy";

import type { Checkout } from "../checkout.js";

// The push keys, from Secrets Manager as `PUSH_KEYS`, and whether push can be sent now (spec
// docs/specs/2026-12-24-push-and-inbox.md, "Settings"). The value is one JSON object:
//   { "apple":  { "team_id", "key_id", "private_key" },
//     "google": { "project_id", "client_email", "private_key" } }
// Both are needed. Anything else in it, such as a service account's token address, is ignored.
// Nothing here logs, and no error carries any of the value.

export interface PushKeys {
  readonly apple: { readonly teamId: string; readonly keyId: string; readonly key: KeyObject };
  readonly google: {
    readonly projectId: string;
    readonly clientEmail: string;
    readonly key: KeyObject;
  };
}

export type PushKeysRead =
  { readonly state: "ok"; readonly keys: PushKeys } | { readonly state: "missing" | "invalid" };

const APPLE_ID = /^[A-Z0-9]{10}$/;
// It is put into the address of each request.
const PROJECT_ID = /^[a-z][a-z0-9-]{4,62}$/;
const CLIENT_EMAIL = /^[^\s@]+@[^\s@]+$/;

function part(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    throw new Error("invalid");
  }
  return value as Record<string, unknown>;
}

function matching(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new Error("invalid");
  }
  return value;
}

function signingKey(value: unknown, type: "ec" | "rsa"): KeyObject {
  const key = createPrivateKey(String(value));
  if (
    key.asymmetricKeyType !== type ||
    (type === "ec" && key.asymmetricKeyDetails?.namedCurve !== "prime256v1")
  ) {
    throw new Error("invalid");
  }
  return key;
}

export function readPushKeys(value: string | undefined): PushKeysRead {
  if (value === undefined || value === "") {
    return { state: "missing" };
  }
  try {
    const whole = part(JSON.parse(value));
    const apple = part(whole.apple);
    const google = part(whole.google);
    return {
      state: "ok",
      keys: {
        apple: {
          teamId: matching(apple.team_id, APPLE_ID),
          keyId: matching(apple.key_id, APPLE_ID),
          key: signingKey(apple.private_key, "ec"),
        },
        google: {
          projectId: matching(google.project_id, PROJECT_ID),
          clientEmail: matching(google.client_email, CLIENT_EMAIL),
          key: signingKey(google.private_key, "rsa"),
        },
      },
    };
  } catch {
    // The parser's own message quotes the value, so it goes no further.
    return { state: "invalid" };
  }
}

type PlatformSql = Parameters<typeof listPushApps>[0];

export interface PushSettings {
  /** Whether the keys are for the app with this push app id. */
  readyForApp(pushAppId: string | null): boolean;
  /** The apps listing this community that the keys can reach. Read from the registry each time. */
  apps(communityId: string): Promise<{ key: string; iosBundleId: string | null }[]>;
  /** Whether push can be sent now for this community. It throws when it can't tell. */
  canSend(scope: { communityId: string }): Promise<boolean>;
}

export function createPushSettings(options: {
  readonly keys: PushKeys | null;
  readonly checkout: Checkout<unknown>;
}): PushSettings {
  const projectId = options.keys?.google.projectId ?? null;
  const apps: PushSettings["apps"] = async (communityId) =>
    projectId === null
      ? []
      : options.checkout("platform", (sql) =>
          listPushApps(sql as PlatformSql, { pushAppId: projectId, communityId }),
        );
  return {
    readyForApp: (pushAppId) => projectId !== null && pushAppId === projectId,
    apps,
    canSend: async (scope) => (await apps(scope.communityId)).length > 0,
  };
}
