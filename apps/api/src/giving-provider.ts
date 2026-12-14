import { createHmac } from "node:crypto";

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
  /** A 32-byte key for keyed hashes of public callers, derived from the API key. It is never sent anywhere. */
  rateLimitKey: () => Promise<Uint8Array>;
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
    const values = await credentials();
    return createHmac("sha256", values.apiKey)
      .update("community-hub/giving/rate-limit/v1")
      .digest();
  }

  return { credentials, rateLimitKey };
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
