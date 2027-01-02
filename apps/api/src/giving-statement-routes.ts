// A year's statements to all donors: the list, starting and stopping a run, deciding about one
// donor, and printing (spec 2027-01-02-statements-for-all-donors, ADR 0057). Every route takes
// giving.manage and people.view, because they name contacts. None is on the support list. Audit
// rows hold ids only.
import {
  givingStatementsListBody,
  givingStatementsPrintBody,
  givingStatementsSettleBody,
  givingStatementsStartBody,
  givingStatementsStopBody,
  type GivingStatementsListResponse,
  type GivingStatementsPrintResponse,
  type GivingStatementsSettleResponse,
  type GivingStatementsStartResponse,
  type GivingStatementsStopResponse,
} from "@community-hub/contracts/giving";
import type { StatementsRepository } from "@community-hub/giving";

import type { GateRoute, RouteContext } from "./gate.js";
import {
  failure,
  givingKit,
  type GivingRouteDeps,
  type Schema,
  type Scope,
} from "./giving-route-kit.js";

const MANAGE = "giving.manage";
const PEOPLE = "people.view";
const BASE = "/v1/giving/statements";

const LISTED = "giving.statements.listed";
const STARTED = "giving.statements.started";
const STOPPED = "giving.statements.stopped";
const MARKED_SENT = "giving.statements.marked_sent";
const PRINTED = "giving.statements.printed";
const SENT = "giving.statement.sent";

const NO_STORE = { headers: { "cache-control": "private, no-store" } };

/** What these routes need from a request's database connection. Built per request. */
export type GivingStatementPorts = {
  statements: Pick<
    StatementsRepository,
    "readStatementScreen" | "printStatements" | "startRun" | "stopRun" | "resolveStatement"
  >;
};

export type GivingStatementRouteDeps = GivingRouteDeps<GivingStatementPorts> & {
  /** Whether statement mail is configured here. Without it no run is sent. */
  statementMail: boolean;
  /** Whether the daily email limit is holding list email back (ADR 0047). */
  sendHeld: () => Promise<boolean>;
};

type Work<T> = (input: {
  body: T;
  userId: string;
  scope: Scope;
  ports: GivingStatementPorts;
  audit: Parameters<Parameters<ReturnType<typeof givingKit>["handle"]>[4]>[0]["audit"];
}) => Promise<Response>;

export function givingStatementRoutes(deps: GivingStatementRouteDeps): GateRoute[] {
  const { handle } = givingKit(deps);

  function route<T extends { communitySlug: string }>(
    name: string,
    billing: "read" | "write",
    schema: Schema<T>,
    work: Work<T>,
  ): GateRoute {
    return {
      method: "POST",
      pattern: `${BASE}/${name}`,
      surface: "tenant",
      billing,
      handle: (request: Request, context: RouteContext) =>
        handle(
          request,
          context,
          schema,
          MANAGE,
          async (input) => {
            const refused = await input.require(PEOPLE);
            return refused ?? work(input);
          },
          { alsoEntitled: "people.directory" },
        ),
    };
  }

  /** A question that fails must not take the list with it. */
  const held = async (): Promise<boolean> => {
    try {
      return await deps.sendHeld();
    } catch {
      return false;
    }
  };

  const noMail = () => failure(502, "provider_unavailable");

  return [
    route("list", "read", givingStatementsListBody, async ({ body, scope, ports, audit }) => {
      const read = await ports.statements.readStatementScreen(scope, {
        financialYear: body.financialYear,
        state: body.state,
        after: body.cursor,
        progressOnly: body.progressOnly,
        onRead: (tx, page) =>
          audit(
            tx,
            LISTED,
            page.donors.map((donor) => donor.key),
          ),
      });
      const { run } = read;
      const answer: GivingStatementsListResponse = {
        financialYear: read.financialYear,
        years: [...read.years],
        legalNameMissing: read.legalNameMissing,
        counts: { ...read.counts, states: { ...read.counts.states } },
        donors: read.donors.map((each) => ({
          key: each.key,
          personId: "personId" in each.donor ? each.donor.personId : null,
          donationId: "donationId" in each.donor ? each.donor.donationId : null,
          name: each.name,
          gifts: each.gifts,
          totalCents: each.totalCents,
          state: each.state,
          sentOn: each.sentOn,
        })),
        nextCursor: read.next,
        run:
          run === null
            ? null
            : {
                ...run,
                startedAt: run.startedAt.toISOString(),
                endedAt: run.endedAt?.toISOString() ?? null,
                held: run.endedAt === null && (await held()),
              },
      };
      return Response.json(answer, NO_STORE);
    }),

    route(
      "start",
      "write",
      givingStatementsStartBody,
      async ({ body, userId, scope, ports, audit }) => {
        // Refused, so that no run is left standing that nothing sends.
        if (!deps.statementMail) {
          return noMail();
        }
        const run = await ports.statements.startRun(scope, body.financialYear, {
          actorUserId: userId,
          includeChanged: body.includeChanged,
          onStarted: (tx, started) => audit(tx, STARTED, [started.runId]),
        });
        const answer: GivingStatementsStartResponse = { queued: run.queued };
        return Response.json(answer, NO_STORE);
      },
    ),

    // A change, so a community that is read-only or suspended can't: its run waits, and ends.
    route("stop", "write", givingStatementsStopBody, async ({ userId, scope, ports, audit }) => {
      const stopped = await ports.statements.stopRun(scope, {
        actorUserId: userId,
        onStopped: (tx, run) => audit(tx, STOPPED, [run.runId]),
      });
      const answer: GivingStatementsStopResponse = { stopped };
      return Response.json(answer, NO_STORE);
    }),

    route(
      "settle",
      "write",
      givingStatementsSettleBody,
      async ({ body, userId, scope, ports, audit }) => {
        if (body.action !== "mark_sent" && !deps.statementMail) {
          return noMail();
        }
        const outcome = await ports.statements.resolveStatement(
          scope,
          body.personId !== undefined
            ? { personId: body.personId }
            : { donationId: body.donationId as string },
          body.financialYear,
          body.action,
          {
            mayReadContacts: true,
            actorUserId: userId,
            onSent: (tx, ids) => audit(tx, SENT, [ids.personId ?? (ids.donationId as string)]),
            onMarked: (tx, ids) =>
              audit(tx, MARKED_SENT, [ids.personId ?? (ids.donationId as string)]),
          },
        );
        const answer: GivingStatementsSettleResponse = { outcome };
        return Response.json(answer, NO_STORE);
      },
    ),

    route("print", "read", givingStatementsPrintBody, async ({ body, scope, ports, audit }) => {
      const printed = await ports.statements.printStatements(scope, body.financialYear, {
        after: body.cursor,
        onPrinted: (tx, keys) => audit(tx, PRINTED, keys),
      });
      const answer: GivingStatementsPrintResponse = {
        statements: printed.statements,
        nextCursor: printed.next,
      };
      return Response.json(answer, NO_STORE);
    }),
  ];
}
