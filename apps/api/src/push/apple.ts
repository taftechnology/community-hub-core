import { connect as http2Connect, constants, type ClientHttp2Session } from "node:http2";

import {
  applePayload,
  type PushOutcome,
  type PushProvider,
  type PushSend,
} from "@community-hub/communications";

import { signedToken } from "./jwt.js";
import type { PushKeys } from "./push-settings.js";

// Apple's push service over HTTP/2, one connection kept open. Each request's address holds the
// phone's token, so nothing about a request or an answer is logged or thrown.

const APPLE_ORIGIN = "https://api.push.apple.com";
// Apple refuses a token over an hour old, and also one renewed more often than every 20 minutes.
const TOKEN_MS = 30 * 60_000;
const ANSWER_MS = 10_000;
// A network can forget a quiet connection without a word, so an older one isn't trusted.
const IDLE_MS = 60_000;
const SERVER_WAIT_MS = 15 * 60_000;

export interface AppleProvider extends PushProvider {
  close(): void;
}

interface Connection {
  readonly session: ClientHttp2Session;
  readonly open: Promise<void>;
  // The last stream Apple said it would take, once it says it is closing.
  lastStream: number;
  inFlight: number;
  usedAt: number;
}

function answerOf(status: number, body: string): PushOutcome {
  let reason: unknown;
  let timestamp: unknown;
  try {
    ({ reason, timestamp } = JSON.parse(body) as { reason?: unknown; timestamp?: unknown });
  } catch {
    // The status alone says enough.
  }
  if (status === 200) {
    return { kind: "sent" };
  }
  if (status === 410) {
    return { kind: "gone", at: typeof timestamp === "number" ? new Date(timestamp) : null };
  }
  if (status === 403) {
    return { kind: "key_refused" };
  }
  if (status === 429) {
    return { kind: "phone_wait" };
  }
  if (status >= 500) {
    return { kind: "platform_wait", ms: SERVER_WAIT_MS };
  }
  return reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"
    ? { kind: "bad_token" }
    : { kind: "rejected" };
}

export function createAppleProvider(options: {
  readonly keys: PushKeys["apple"];
  readonly now: () => Date;
  /** For tests, to a server of their own. Never set from the environment or the keys. */
  readonly connect?: (origin: string) => ClientHttp2Session;
  readonly timeoutMs?: number;
}): AppleProvider {
  const { keys, now } = options;
  const connect = options.connect ?? ((origin: string) => http2Connect(origin));
  const timeoutMs = options.timeoutMs ?? ANSWER_MS;
  let current: Connection | null = null;
  let token: { value: string; madeAt: number } | null = null;

  function bearer(): string {
    const at = now().getTime();
    if (token === null || at - token.madeAt >= TOKEN_MS) {
      token = {
        value: signedToken(
          { alg: "ES256", kid: keys.keyId },
          { iss: keys.teamId, iat: Math.floor(at / 1000) },
          keys.key,
        ),
        madeAt: at,
      };
    }
    return token.value;
  }

  function connection(): Connection {
    const at = now().getTime();
    if (current !== null && !current.session.closed && !current.session.destroyed) {
      if (current.inFlight > 0 || at - current.usedAt <= IDLE_MS) {
        current.usedAt = at;
        return current;
      }
      current.session.destroy();
    }
    const session = connect(APPLE_ORIGIN);
    const open = new Promise<void>((resolve, reject) => {
      const failed = () => reject(new Error("no connection"));
      const timer = setTimeout(() => {
        failed();
        session.destroy();
      }, timeoutMs);
      session.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      session.once("close", () => {
        clearTimeout(timer);
        failed();
      });
    });
    open.catch(() => {});
    const made: Connection = {
      session,
      open,
      lastStream: Number.POSITIVE_INFINITY,
      inFlight: 0,
      usedAt: at,
    };
    const drop = () => {
      if (current === made) {
        current = null;
      }
    };
    // An error also closes the session; without a listener it would end the process.
    session.on("error", drop);
    session.on("close", drop);
    session.on("goaway", (_code, lastStream) => {
      made.lastStream = lastStream ?? 0;
      drop();
    });
    current = made;
    return made;
  }

  function request(on: Connection, push: PushSend): Promise<PushOutcome> {
    return new Promise((resolve) => {
      let stream;
      try {
        stream = on.session.request({
          ":method": "POST",
          ":path": `/3/device/${encodeURIComponent(push.token)}`,
          authorization: `bearer ${bearer()}`,
          "apns-topic": push.topic ?? "",
          "apns-push-type": "alert",
          "apns-expiration": String(Math.floor(push.expiresAt.getTime() / 1000)),
          "apns-collapse-id": push.collapseId,
          "content-type": "application/json",
        });
      } catch {
        // The connection was already closing: nothing left.
        resolve({ kind: "not_sent" });
        return;
      }
      on.inFlight += 1;
      let status: number | null = null;
      let body = "";
      // Never given a number, so never written to the connection.
      let waiting = false;
      const timer = setTimeout(() => {
        waiting = stream.pending;
        stream.close(constants.NGHTTP2_CANCEL);
        // The connection may be dead. It takes nothing new, and closes once the others end.
        if (current === on) {
          current = null;
        }
        on.session.close();
      }, timeoutMs);
      stream.setEncoding("utf8");
      stream.on("response", (headers) => {
        status = Number(headers[":status"]);
      });
      stream.on("data", (chunk: string) => {
        body += chunk;
      });
      stream.on("error", () => {});
      stream.on("close", () => {
        clearTimeout(timer);
        on.inFlight -= 1;
        on.usedAt = now().getTime();
        if (status !== null) {
          resolve(answerOf(status, body));
          return;
        }
        const refused =
          stream.id === undefined ||
          waiting ||
          stream.id > on.lastStream ||
          stream.rstCode === constants.NGHTTP2_REFUSED_STREAM;
        resolve({ kind: refused ? "not_sent" : "unsure" });
      });
      stream.end(JSON.stringify(applePayload(push)));
    });
  }

  return {
    async send(push) {
      let on: Connection;
      try {
        on = connection();
        await on.open;
      } catch {
        return { kind: "not_sent" };
      }
      return request(on, push);
    },
    close() {
      current?.session.destroy();
      current = null;
    },
  };
}
