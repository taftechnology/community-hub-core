import {
  givingJarProvider,
  parseGivingSecret,
  PaymentError,
  type GivingSecretValues,
  type PaymentProvider,
} from "@community-hub/payments";

import type { SecretReader } from "./checkout.js";

const CACHE_MS = 5 * 60_000;

export type GivingSecretOptions = {
  readSecret: SecretReader;
  secretArn: string | undefined;
  environment: "staging" | "prod";
  now: () => Date;
};

/**
 * The giving secret, read on use and kept for five minutes. A missing GIVING_SECRET_ARN makes
 * every read fail with `provider_unavailable`, so a deployment without the secret fails closed.
 */
export function lazyGivingSecret(options: GivingSecretOptions): {
  credentials: () => Promise<GivingSecretValues>;
  /** The secret's own `rate_limit_key`, for keyed hashes of public callers. It is never sent anywhere. */
  rateLimitKey: () => Promise<Uint8Array>;
  /** The Connect endpoint's signing secret. Rejects when the giving secret cannot be read. */
  webhookSecret: () => Promise<string>;
  /** The secret's `return_origin`: the https origin donors come back to. */
  returnOrigin: () => Promise<string>;
} {
  let cached: { values: GivingSecretValues; at: number } | undefined;

  async function credentials(): Promise<GivingSecretValues> {
    const nowMs = options.now().getTime();
    if (cached !== undefined && nowMs - cached.at < CACHE_MS) {
      return cached.values;
    }
    if (options.secretArn === undefined) {
      throw new PaymentError("provider_unavailable");
    }
    const raw = await options.readSecret(options.secretArn, "AWSCURRENT");
    cached = { values: parseGivingSecret(raw, options.environment), at: nowMs };
    return cached.values;
  }

  async function rateLimitKey(): Promise<Uint8Array> {
    return (await credentials()).rateLimitKey;
  }

  async function webhookSecret(): Promise<string> {
    return (await credentials()).webhookSecret;
  }

  async function returnOrigin(): Promise<string> {
    return (await credentials()).returnOrigin;
  }

  return { credentials, rateLimitKey, returnOrigin, webhookSecret };
}

/** The GivingJar provider over the lazy secret. */
export function lazyGivingProvider(
  options: GivingSecretOptions & { fetch?: typeof fetch },
): PaymentProvider {
  return givingJarProvider({
    credentials: lazyGivingSecret(options).credentials,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
}
