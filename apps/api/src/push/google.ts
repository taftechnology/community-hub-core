import {
  googlePayload,
  type PushOutcome,
  type PushProvider,
  type PushSend,
} from "@community-hub/communications";

import { signedToken } from "./jwt.js";
import type { PushKeys } from "./push-settings.js";

// Google's push service (FCM). The addresses are fixed here and never read from the key. A request
// holds the phone's token, so nothing about a request or an answer is logged or thrown.

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SEND_ORIGIN = "https://fcm.googleapis.com";
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
// Longer than the 10 seconds Node's fetch allows for opening a connection, so that one which never
// opened is reported as that, and as nothing sent. A token and a send stay well inside the lease.
const ANSWER_MS = 15_000;
const TOKEN_SECONDS = 3600;
// Renewed a little before Google stops taking it.
const TOKEN_MS = 55 * 60_000;
const KEY_WAIT: PushOutcome = { kind: "key_refused" };
const WAIT_MIN_MS = 60_000;
const WAIT_MAX_MS = 60 * 60_000;
// Failures that mean the connection never opened, so nothing was sent.
const NOT_CONNECTED = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function neverConnected(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  return typeof cause?.code === "string" && NOT_CONNECTED.has(cause.code);
}

// How long Google asks us to wait, between a minute and an hour.
function waitMs(retryAfter: string | null, now: Date): number {
  let ms = 0;
  if (retryAfter !== null) {
    ms = /^[0-9]+$/.test(retryAfter)
      ? Number(retryAfter) * 1000
      : Date.parse(retryAfter) - now.getTime();
  }
  return Math.min(WAIT_MAX_MS, Math.max(WAIT_MIN_MS, Number.isNaN(ms) ? 0 : ms));
}

async function errorCodeOf(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as {
      error?: { status?: unknown; details?: { errorCode?: unknown }[] };
    };
    const code = body.error?.details?.find((detail) => typeof detail.errorCode === "string");
    const found = code?.errorCode ?? body.error?.status;
    return typeof found === "string" ? found : null;
  } catch {
    return null;
  }
}

// Reads an answer whose words aren't needed: Node's fetch can't use the connection again until it
// has. The status already says what happened, so a failure here changes nothing.
async function discard(response: Response): Promise<void> {
  await response.arrayBuffer().catch(() => undefined);
}

async function answerOf(response: Response, now: Date): Promise<PushOutcome> {
  const { status } = response;
  if (status === 200) {
    await discard(response);
    return { kind: "sent" };
  }
  if (status === 429 || status >= 500) {
    await discard(response);
    return { kind: "platform_wait", ms: waitMs(response.headers.get("retry-after"), now) };
  }
  const code = await errorCodeOf(response);
  if (status === 404 && code === "UNREGISTERED") {
    return { kind: "gone", at: null };
  }
  if (code === "SENDER_ID_MISMATCH" || code === "INVALID_ARGUMENT") {
    return { kind: "bad_token" };
  }
  return status === 401 || status === 403 ? KEY_WAIT : { kind: "rejected" };
}

export function createGoogleProvider(options: {
  readonly keys: PushKeys["google"];
  readonly now: () => Date;
  /** For tests. Never set from the environment or the keys. */
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}): PushProvider {
  const { keys, now } = options;
  const call = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? ANSWER_MS;
  let token: { value: string; madeAt: number } | null = null;
  let asking: Promise<string | PushOutcome> | null = null;

  const post = (url: string, headers: Record<string, string>, body: string) =>
    call(url, {
      method: "POST",
      headers,
      body,
      // The key and the token go nowhere else.
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });

  // Our access token, or why there is none. Nothing is sent to a phone without one.
  async function askToken(): Promise<string | PushOutcome> {
    const at = now().getTime();
    const iat = Math.floor(at / 1000);
    const assertion = signedToken(
      { alg: "RS256" },
      {
        iss: keys.clientEmail,
        scope: SCOPE,
        aud: TOKEN_URL,
        iat,
        exp: iat + TOKEN_SECONDS,
      },
      keys.key,
    );
    try {
      const response = await post(
        TOKEN_URL,
        { "content-type": "application/x-www-form-urlencoded" },
        new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion,
        }).toString(),
      );
      if (response.status !== 200) {
        await discard(response);
      }
      if (response.status === 429 || response.status >= 500) {
        return { kind: "platform_wait", ms: waitMs(response.headers.get("retry-after"), now()) };
      }
      if (response.status !== 200) {
        return KEY_WAIT;
      }
      const { access_token: value } = (await response.json()) as { access_token?: unknown };
      if (typeof value !== "string" || value === "") {
        return KEY_WAIT;
      }
      token = { value, madeAt: at };
      return value;
    } catch {
      return { kind: "not_sent" };
    }
  }

  // The requests of one batch share one call for the token.
  function accessToken(): Promise<string | PushOutcome> {
    if (token !== null && now().getTime() - token.madeAt < TOKEN_MS) {
      return Promise.resolve(token.value);
    }
    asking ??= askToken().finally(() => {
      asking = null;
    });
    return asking;
  }

  return {
    async send(push: PushSend) {
      const access = await accessToken();
      if (typeof access !== "string") {
        return access;
      }
      const message = googlePayload(push);
      const ttl = Math.max(0, Math.floor((push.expiresAt.getTime() - now().getTime()) / 1000));
      let response: Response;
      try {
        response = await post(
          `${SEND_ORIGIN}/v1/projects/${keys.projectId}/messages:send`,
          { authorization: `Bearer ${access}`, "content-type": "application/json" },
          JSON.stringify({
            message: {
              token: push.token,
              ...message,
              android: {
                ttl: `${String(ttl)}s`,
                notification: { ...message.android.notification, tag: push.collapseId },
              },
            },
          }),
        );
      } catch (error) {
        return { kind: neverConnected(error) ? "not_sent" : "unsure" };
      }
      if (response.status === 401) {
        token = null;
      }
      return answerOf(response, now());
    },
  };
}
