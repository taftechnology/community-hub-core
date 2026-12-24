import { sign, type KeyObject } from "node:crypto";

// A signed token, as Apple (ES256) and Google (RS256) ask for.
export function signedToken(
  header: { readonly alg: "ES256" | "RS256"; readonly kid?: string },
  claims: Record<string, unknown>,
  key: KeyObject,
): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signed = `${encode({ ...header, typ: "JWT" })}.${encode(claims)}`;
  // JOSE wants an elliptic curve signature as the two numbers, not as DER.
  const signature = sign("sha256", Buffer.from(signed), {
    key,
    ...(header.alg === "ES256" ? { dsaEncoding: "ieee-p1363" as const } : {}),
  });
  return `${signed}.${signature.toString("base64url")}`;
}
