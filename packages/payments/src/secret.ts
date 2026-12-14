import util from "node:util";

import { PaymentError } from "./errors.js";

/**
 * The `${name}-giving` secret is JSON:
 *
 *   {
 *     "base_url": "https://<GivingJar hostname>",   // https origin, no path
 *     "api_key": "gj_test_<43 characters>",         // gj_test_ on staging, gj_live_ on prod
 *     "webhook_secret": "whsec_..."                  // the Connect endpoint's signing secret
 *   }
 */
export type GivingSecretValues = {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly webhookSecret: string;
};

const API_KEY = /^gj_(test|live)_[A-Za-z0-9_-]{8,}$/;

function origin(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.pathname !== "/" ||
    url.port !== ""
  ) {
    return undefined;
  }
  return url.origin;
}

/**
 * Parses the secret's JSON. Staging takes a test key and production a live key, so a wrong secret
 * stops here and not at the first checkout. The values print as redacted text.
 */
export function parseGivingSecret(
  raw: string,
  environment: "staging" | "prod",
): GivingSecretValues {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PaymentError("provider_unavailable");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new PaymentError("provider_unavailable");
  }
  const rec = parsed as Record<string, unknown>;
  const { base_url: baseUrl, api_key: apiKey, webhook_secret: webhookSecret } = rec;
  if (
    typeof baseUrl !== "string" ||
    typeof apiKey !== "string" ||
    typeof webhookSecret !== "string"
  ) {
    throw new PaymentError("provider_unavailable");
  }
  const cleanOrigin = origin(baseUrl);
  const keyMatch = API_KEY.exec(apiKey);
  if (
    cleanOrigin === undefined ||
    keyMatch === null ||
    !webhookSecret.startsWith("whsec_") ||
    webhookSecret.length <= "whsec_".length
  ) {
    throw new PaymentError("provider_unavailable");
  }
  const wanted = environment === "prod" ? "live" : "test";
  if (keyMatch[1] !== wanted) {
    throw new PaymentError("key_mode_mismatch");
  }
  return Object.defineProperties(
    {
      toJSON() {
        return { baseUrl: "[REDACTED]", apiKey: "[REDACTED]", webhookSecret: "[REDACTED]" };
      },
      [util.inspect.custom]() {
        return "[GivingSecretValues <redacted>]";
      },
    } as unknown as GivingSecretValues,
    {
      baseUrl: { value: cleanOrigin, enumerable: false, writable: false },
      apiKey: { value: apiKey, enumerable: false, writable: false },
      webhookSecret: { value: webhookSecret, enumerable: false, writable: false },
    },
  );
}
