import type { OpsDeps } from "./deps.js";
import type { SessionClient } from "./session.js";
import { assertionBody, isAuthenticateOptions, toRequestOptions } from "./webauthn.js";

// The passkey step of an ops write: a challenge made for this operator, then the operator's own
// passkey. The caller sends the assertion with its write.
export type PasskeyAssertion = ReturnType<typeof assertionBody>;

export type PasskeyStep =
  | { kind: "ok"; assertion: PasskeyAssertion }
  | { kind: "ended" }
  | { kind: "forbidden" }
  | { kind: "failed" }
  | { kind: "passkey" };

export async function runPasskeyStep(
  sessionClient: SessionClient,
  deps: Pick<OpsDeps, "credentials">,
  optionsPath: string,
  // What the challenge is made for. Empty for a write that binds the challenge to nothing.
  optionsBody: unknown = {},
): Promise<PasskeyStep> {
  const optionsRes = await sessionClient.authedPost(optionsPath, optionsBody);
  if (optionsRes.kind === "ended") {
    return { kind: "ended" };
  }
  if (optionsRes.kind === "response" && optionsRes.status === 403) {
    return { kind: "forbidden" };
  }
  if (
    optionsRes.kind !== "response" ||
    optionsRes.status !== 200 ||
    !isAuthenticateOptions(optionsRes.body)
  ) {
    return { kind: "failed" };
  }
  try {
    if (!deps.credentials) {
      throw new Error("no credentials");
    }
    const credential = (await deps.credentials.get({
      publicKey: toRequestOptions(optionsRes.body),
    })) as PublicKeyCredential | null;
    if (!credential) {
      throw new Error("no credential");
    }
    return { kind: "ok", assertion: assertionBody(credential) };
  } catch {
    return { kind: "passkey" };
  }
}
