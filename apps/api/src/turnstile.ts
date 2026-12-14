const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TIMEOUT_MS = 5000;

/** `unavailable` means the check could not run, which is not the same as the visitor failing it. */
export type TurnstileResult = "passed" | "failed" | "unavailable";

export type TurnstileVerifier = (token: string) => Promise<TurnstileResult>;

/**
 * Cloudflare Turnstile's server-side check. It sends the secret and the visitor's token and
 * nothing else: no address, no hostname, no community. The token and the secret are never logged.
 */
export function createTurnstileVerifier(options: {
  readonly secret: string | undefined;
  readonly fetch?: typeof fetch;
}): TurnstileVerifier {
  const doFetch = options.fetch ?? fetch;
  return async (token) => {
    if (options.secret === undefined) {
      return "unavailable";
    }
    try {
      const response = await doFetch(SITEVERIFY, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ secret: options.secret, response: token }).toString(),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) {
        return "unavailable";
      }
      const body: unknown = await response.json();
      if (typeof body !== "object" || body === null) {
        return "unavailable";
      }
      return (body as { success?: unknown }).success === true ? "passed" : "failed";
    } catch {
      return "unavailable";
    }
  };
}
