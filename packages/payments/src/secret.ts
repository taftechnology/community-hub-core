import util from "node:util";

import { PaymentError } from "./errors.js";

/**
 * The `${name}-giving` secret is JSON:
 *
 *   {
 *     "base_url": "https://<GivingJar hostname>",   // https origin, no path
 *     "api_key": "gj_test_<43 characters>",         // gj_test_ on staging, gj_live_ on prod
 *     "webhook_secret": "whsec_...",                 // the Connect endpoint's signing secret
 *     "return_origin": "https://<donor site>",      // https origin donors come back to, no path
 *     "rate_limit_key": "<base64, 32 bytes or more>" // keys the public checkout's address hash
 *   }
 */
export type GivingSecretValues = {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly webhookSecret: string;
  readonly returnOrigin: string;
  readonly rateLimitKey: Uint8Array;
};

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MIN_RATE_LIMIT_KEY_BYTES = 32;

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
  const {
    base_url: baseUrl,
    api_key: apiKey,
    webhook_secret: webhookSecret,
    return_origin: returnOrigin,
    rate_limit_key: rateLimitKey,
  } = rec;
  if (
    typeof baseUrl !== "string" ||
    typeof apiKey !== "string" ||
    typeof webhookSecret !== "string" ||
    typeof returnOrigin !== "string" ||
    typeof rateLimitKey !== "string"
  ) {
    throw new PaymentError("provider_unavailable");
  }
  const cleanOrigin = origin(baseUrl);
  const cleanReturn = origin(returnOrigin);
  const keyBytes = BASE64.test(rateLimitKey) ? Buffer.from(rateLimitKey, "base64") : undefined;
  const keyMatch = API_KEY.exec(apiKey);
  if (
    cleanOrigin === undefined ||
    cleanReturn === undefined ||
    keyBytes === undefined ||
    keyBytes.length < MIN_RATE_LIMIT_KEY_BYTES ||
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
        return {
          baseUrl: "[REDACTED]",
          apiKey: "[REDACTED]",
          webhookSecret: "[REDACTED]",
          returnOrigin: "[REDACTED]",
          rateLimitKey: "[REDACTED]",
        };
      },
      [util.inspect.custom]() {
        return "[GivingSecretValues <redacted>]";
      },
    } as unknown as GivingSecretValues,
    {
      baseUrl: { value: cleanOrigin, enumerable: false, writable: false },
      apiKey: { value: apiKey, enumerable: false, writable: false },
      webhookSecret: { value: webhookSecret, enumerable: false, writable: false },
      returnOrigin: { value: cleanReturn, enumerable: false, writable: false },
      rateLimitKey: { value: new Uint8Array(keyBytes), enumerable: false, writable: false },
    },
  );
}
