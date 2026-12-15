import {
  recordPlatformOperatorEvent,
  type PlatformOperatorAction,
  type startOperatorEnrolment,
} from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";

import type { Checkout } from "./checkout.js";
import { readJson } from "./ops-cookies.js";
import {
  empty,
  jsonResponse,
  requireOperator,
  verifyAssertionAndRecheck,
  type OpsAssertion,
  type OpsGuardDeps,
  type OpsOperator,
  type OpsRule,
} from "./ops-guard.js";

type OpsSql = Parameters<typeof startOperatorEnrolment>[0];

export type OpsWriterDeps = {
  checkout: Checkout<OpsSql>;
  now: () => Date;
  log: (message: string) => void;
};

type Schema<B> = { safeParse(data: unknown): { success: true; data: B } | { success: false } };

/**
 * The shared shape of an ops billing write (ADR 0023 point 8, as A6a's `write()`): Origin, operator
 * session and role, body, the operator's fresh passkey with the role read again, then the operator
 * event with its ticket, then the change. The event is written BEFORE the change, in its own
 * identity transaction, so every attempt is on record even when Stripe or the database then fails.
 * When the event cannot be written the answer is 503 `unavailable` and nothing else runs.
 */
export function createOpsWriter(
  deps: OpsWriterDeps,
  guard: OpsGuardDeps,
  rules: { view: OpsRule; edit: OpsRule },
  logPrefix: string,
) {
  const unavailable = (): Response => jsonResponse(503, { error: "unavailable" });

  async function recordEvent(input: {
    operatorUserId: string;
    action: PlatformOperatorAction;
    targetOrganisationId?: string;
    ticketReference: string;
  }): Promise<string | null> {
    try {
      return await deps.checkout("identity", (sql) =>
        recordPlatformOperatorEvent(sql, {
          ...input,
          requestId: getRequestContext().requestId,
          now: deps.now(),
        }),
      );
    } catch {
      deps.log(`${logPrefix}_event_failed:${input.action}`);
      return null;
    }
  }

  async function write<B extends { assertion: OpsAssertion; ticketReference: string }>(
    request: Request,
    schema: Schema<B>,
    action: PlatformOperatorAction,
    options: {
      organisationOf?: (body: B) => string;
      // Runs after the passkey and before the event, for checks that answer without writing.
      prepare?: (body: B) => Promise<Response | null>;
    },
    run: (context: { operator: OpsOperator; body: B }) => Promise<Response>,
  ): Promise<Response> {
    const operator = await requireOperator(guard, request, rules.edit);
    if (operator instanceof Response) {
      return operator;
    }
    const body = await readJson(request, schema);
    if (body === undefined) {
      return empty(400);
    }
    let stage = "passkey";
    try {
      const denied = await verifyAssertionAndRecheck(
        guard,
        operator,
        body.assertion,
        rules.edit,
        (next) => {
          stage = next;
        },
      );
      if (denied !== null) {
        return denied;
      }
      if (options.prepare !== undefined) {
        stage = "read";
        const refused = await options.prepare(body);
        if (refused !== null) {
          return refused;
        }
      }
      stage = "event";
      const organisationId = options.organisationOf?.(body);
      const recorded = await recordEvent({
        operatorUserId: operator.userId,
        action,
        ...(organisationId === undefined ? {} : { targetOrganisationId: organisationId }),
        ticketReference: body.ticketReference,
      });
      if (recorded === null) {
        return unavailable();
      }
      stage = "operation";
      return await run({ operator, body });
    } catch {
      deps.log(`${logPrefix}_failed:${action}:${stage}`);
      return unavailable();
    }
  }

  async function read<B>(
    request: Request,
    schema: Schema<B>,
    rule: OpsRule,
    name: string,
    run: (body: B) => Promise<Response>,
  ): Promise<Response> {
    const operator = await requireOperator(guard, request, rule);
    if (operator instanceof Response) {
      return operator;
    }
    const body = await readJson(request, schema);
    if (body === undefined) {
      return empty(400);
    }
    try {
      return await run(body);
    } catch {
      deps.log(`${logPrefix}_failed:${name}`);
      return unavailable();
    }
  }

  return { recordEvent, write, read, unavailable };
}
