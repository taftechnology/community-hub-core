import {
  givingJarProvider,
  parseGivingSecret,
  PaymentError,
  type GivingSecretValues,
  type PaymentProvider,
} from "@community-hub/payments";

import type { SecretReader } from "./checkout.js";

const CACHE_MS = 5 * 60_000;

/**
 * The GivingJar provider, with its secret read on use and kept for five minutes. A missing
 * GIVING_SECRET_ARN gives a provider whose every call answers `provider_unavailable`, so a
 * deployment without the secret fails closed and never reaches the network.
 */
export function lazyGivingProvider(options: {
  readSecret: SecretReader;
  secretArn: string | undefined;
  environment: "staging" | "prod";
  now: () => Date;
  fetch?: typeof fetch;
}): PaymentProvider {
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

  return givingJarProvider({
    credentials,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
}
