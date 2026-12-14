import { describe, expect, it, vi } from "vitest";

import { createTurnstileVerifier } from "./turnstile.js";

const SECRET = "ts-secret-sentinel";
const TOKEN = "visitor-token-sentinel";

function answer(body: unknown, status = 200): typeof fetch {
  return vi.fn(
    async () => new Response(JSON.stringify(body), { status }),
  ) as unknown as typeof fetch;
}

describe("Turnstile siteverify", () => {
  it("sends the secret and the token only, to Cloudflare's siteverify", async () => {
    const fake = answer({ success: true });
    expect(await createTurnstileVerifier({ secret: SECRET, fetch: fake })(TOKEN)).toBe("passed");
    const call = vi.mocked(fake).mock.calls[0]!;
    expect(String(call[0])).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    const sent = new URLSearchParams(String(call[1]?.body));
    expect([...sent.keys()].sort()).toEqual(["response", "secret"]);
    expect(sent.get("secret")).toBe(SECRET);
    expect(sent.get("response")).toBe(TOKEN);
  });

  it("fails a token Cloudflare refuses", async () => {
    const verify = createTurnstileVerifier({
      secret: SECRET,
      fetch: answer({ success: false, "error-codes": ["invalid-input-response"] }),
    });
    expect(await verify(TOKEN)).toBe("failed");
  });

  it("is unavailable, never passed, with no secret, a bad status, a bad body or a network error", async () => {
    expect(
      await createTurnstileVerifier({ secret: undefined, fetch: answer({ success: true }) })(TOKEN),
    ).toBe("unavailable");
    expect(await createTurnstileVerifier({ secret: SECRET, fetch: answer({}, 500) })(TOKEN)).toBe(
      "unavailable",
    );
    expect(await createTurnstileVerifier({ secret: SECRET, fetch: answer("nope") })(TOKEN)).toBe(
      "unavailable",
    );
    const down = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await createTurnstileVerifier({ secret: SECRET, fetch: down })(TOKEN)).toBe(
      "unavailable",
    );
  });
});
