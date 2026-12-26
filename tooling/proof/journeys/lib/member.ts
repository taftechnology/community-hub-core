import { readMessage } from "../../src/inbox.js";
import type { JourneyContext } from "../../src/journey.js";
import type { SendRequest } from "../../src/target.js";

// A parishioner using the app: the app's own routes on the parish's own address
// (apps/api/src/compat). The session goes straight into the secret store, which teaches it to the
// output filter. Answers are returned, not thrown, so a journey can see a refusal.

/** One DNS label, so a parish address is always one name under the run's zone. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export class OutsideTheZone extends Error {
  constructor() {
    super("refused: that address is outside the run's zone");
    this.name = "OutsideTheZone";
  }
}

/** A sign-in step the product refused. Carries the step and the status, never a value. */
export class MemberSignInRefused extends Error {
  constructor(step: "send-otp" | "verify", status: number) {
    super(`member sign-in: ${step} answered ${status}`);
    this.name = "MemberSignInRefused";
  }
}

export interface MemberAnswer {
  status: number;
  /** The parsed JSON, or undefined when the answer had none. Never print it. */
  body: unknown;
}

export interface MemberClient {
  /** `https://<parish>.<zone>`. */
  readonly origin: string;
  signedIn(): boolean;
  /** Calls one of the app's routes, with the member's session unless `anonymous`. */
  call(
    method: SendRequest["method"],
    path: string,
    body?: unknown,
    options?: { anonymous?: boolean },
  ): Promise<MemberAnswer>;
  /** The app's register call. It sends no email. */
  register(name: string): Promise<MemberAnswer>;
  /** Asks for a code, reads it from the inbox and verifies it. One email-code start. */
  signIn(): Promise<void>;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * `parish` is the community's slug. The session is kept by the member's address, not by parish, so
 * a second client for the same address presents the first parish's session to the second parish.
 */
export function memberClient(
  ctx: JourneyContext,
  { parish, email }: { parish: string; email: string },
): MemberClient {
  if (!LABEL.test(parish)) {
    throw new OutsideTheZone();
  }
  if (!email.endsWith(`@inbox.${ctx.zone}`)) {
    throw new Error("a member's address must be on the run's proof inbox");
  }
  const origin = `https://${parish}.${ctx.zone}`;

  const call: MemberClient["call"] = async (method, path, body, options = {}) => {
    if (!path.startsWith("/api/")) {
      throw new OutsideTheZone();
    }
    const url = new URL(path, origin);
    if (url.origin !== origin) {
      throw new OutsideTheZone();
    }
    const token =
      options.anonymous === true ? undefined : ctx.store.getSecret(email, "memberSession");
    const answer = await ctx.target.send({
      url: url.href,
      method,
      headers: {
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: answer.status, body: parsed(answer.text) };
  };

  return {
    origin,
    signedIn: () => ctx.store.getSecret(email, "memberSession") !== undefined,
    call,
    register: (name) =>
      call("POST", "/api/mobile-app/register", { name, email }, { anonymous: true }),
    async signIn() {
      ctx.startEmailCode(email);
      const sent = await call("POST", "/api/mobile/auth/send-otp", { email }, { anonymous: true });
      if (sent.status !== 200) {
        throw new MemberSignInRefused("send-otp", sent.status);
      }
      const code = await readMessage(ctx.inbox, { recipient: email, kind: "member-sign-in" });
      const verified = await call(
        "POST",
        "/api/mobile/auth/verify-otp",
        { email, code },
        { anonymous: true },
      );
      const token = (verified.body as { token?: unknown } | undefined)?.token;
      if (verified.status !== 200 || typeof token !== "string" || token === "") {
        throw new MemberSignInRefused("verify", verified.status);
      }
      ctx.store.setSecret(email, "memberSession", token);
    },
  };
}
