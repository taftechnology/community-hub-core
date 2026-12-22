import { IdentityError } from "./error.js";

const SHA256_FINGERPRINT = /^[0-9a-f]{2}(?::[0-9a-f]{2}){31}$/i;

/**
 * The origin Android puts in a passkey's client data for an app signed with this certificate:
 * `android:apk-key-hash:` and the fingerprint's bytes in base64url, with no padding.
 */
export function androidApkKeyHashOrigin(fingerprint: string): string {
  if (!SHA256_FINGERPRINT.test(fingerprint)) {
    throw new IdentityError("invalid_input");
  }
  const bytes = Buffer.from(fingerprint.replaceAll(":", ""), "hex");
  return `android:apk-key-hash:${bytes.toString("base64url")}`;
}
