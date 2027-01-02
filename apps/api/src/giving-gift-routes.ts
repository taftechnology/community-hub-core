// Gifts added by hand, donors as contacts, and the yearly statement (spec
// 2026-12-31-gifts-by-hand). None of these routes is on the support list, and none builds or calls
// a payment provider. Audit rows hold ids only.
import {
  givingContactBody,
  givingDonationsAddBody,
  givingDonationsLinkBody,
  givingDonationsReceiptPrintBody,
  givingStatementReadBody,
  givingStatementSendBody,
  type GivingContactResponse,
  type GivingDonationsAddResponse,
  type GivingStatementResponse,
} from "@community-hub/contracts/giving";
import {
  donationStatus,
  type DonationsRepository,
  type GiftLinksRepository,
  type ManualGiftsRepository,
  type ReceiptsRepository,
  type StatementSelector,
  type StatementsRepository,
} from "@community-hub/giving";

import type { GateRoute } from "./gate.js";
import { givingKit, type GivingRouteDeps } from "./giving-route-kit.js";

const VIEW = "giving.view";
const MANAGE = "giving.manage";
const PEOPLE = "people.view";
const DONATIONS = "/v1/giving/donations";

const ADDED = "giving.donation.added";
const LINKED = "giving.donation.linked";
const UNLINKED = "giving.donation.unlinked";
const PRINTED = "giving.receipt.printed";
const CONTACT_READ = "giving.contact.read";
const STATEMENT_READ = "giving.statement.read";
const STATEMENT_SENT = "giving.statement.sent";

const NO_STORE = { headers: { "cache-control": "private, no-store" } };

/** What these routes need from a request's database connection. Built per request. */
export type GivingGiftPorts = {
  gifts: Pick<ManualGiftsRepository, "add">;
  links: Pick<GiftLinksRepository, "link">;
  statements: Pick<StatementsRepository, "readContactGiving" | "readStatement" | "sendStatement">;
  receipts: Pick<ReceiptsRepository, "print">;
  donations: Pick<DonationsRepository, "resendReceipt">;
};

export type GivingGiftRouteDeps = GivingRouteDeps<GivingGiftPorts>;

function selectorOf(body: { personId?: string | undefined; donationId?: string | undefined }) {
  const selector: StatementSelector =
    body.personId !== undefined
      ? { personId: body.personId }
      : { donationId: body.donationId as string };
  return selector;
}

export function givingGiftRoutes(deps: GivingGiftRouteDeps): GateRoute[] {
  const { handle } = givingKit(deps);

  const add: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingDonationsAddBody,
      MANAGE,
      async ({ body, userId, scope, ports, audit, require }) => {
        const personId = body.donor.kind === "contact" ? body.donor.personId : null;
        if (personId !== null) {
          const refused = await require(PEOPLE);
          if (refused !== null) {
            return refused;
          }
        }
        const fields = {
          id: body.id,
          campaignId: body.campaignId,
          amountCents: body.amountCents,
          method: body.method,
          receivedOn: body.receivedOn,
          donor: body.donor,
          anonymous: body.anonymous,
          note: body.note,
          emailReceipt: body.emailReceipt,
          confirmDuplicate: body.confirmDuplicate,
        };
        const made = await ports.gifts.add(scope, fields, userId, {
          onCommitting: (tx, done) =>
            audit(tx, ADDED, [
              done.donationId,
              done.paymentId,
              ...(personId === null ? [] : [personId]),
            ]),
        });
        let receipt: GivingDonationsAddResponse["receipt"] = null;
        if (made.receipt !== null) {
          // Sent after the gift is committed. A retry of the form finds it and tries again.
          const status =
            made.receipt.status === "pending"
              ? await ports.donations.resendReceipt(scope, made.donationId)
              : made.receipt.status;
          receipt = {
            number: made.receipt.number,
            status: status === "sent" || status === "failed" ? status : "not_sent",
          };
        }
        const answer: GivingDonationsAddResponse = {
          donationId: made.donationId,
          receipt,
          legalNameMissing: made.legalNameMissing,
          repeated: made.repeated,
        };
        return Response.json(answer, NO_STORE);
      },
    );

  const link: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingDonationsLinkBody,
      MANAGE,
      async ({ body, scope, ports, audit, require }) => {
        const refused = await require(PEOPLE);
        if (refused !== null) {
          return refused;
        }
        const done = await ports.links.link(
          scope,
          {
            donationId: body.id,
            personId: body.personId,
            includeSameEmail: body.includeSameEmail ?? false,
          },
          {
            onCommitting: (tx, change) => {
              const contact = change.personId ?? change.before;
              return audit(tx, change.personId === null ? UNLINKED : LINKED, [
                ...change.donationIds,
                ...(contact === null ? [] : [contact]),
              ]);
            },
          },
        );
        return Response.json(done, NO_STORE);
      },
    );

  const print: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingDonationsReceiptPrintBody,
      VIEW,
      async ({ body, scope, ports, audit }) => {
        const printed = await ports.receipts.print(scope, body.id, {
          onPrinting: (tx, ids) => audit(tx, PRINTED, [ids.donationId, ids.paymentId]),
        });
        return Response.json(
          { number: printed.number, subject: printed.subject, text: printed.text },
          NO_STORE,
        );
      },
    );

  const contact: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingContactBody,
      VIEW,
      async ({ body, scope, ports, audit, require }) => {
        const refused = await require(PEOPLE);
        if (refused !== null) {
          return refused;
        }
        const read = await ports.statements.readContactGiving(scope, body.personId, {
          onRead: (tx) => audit(tx, CONTACT_READ, [body.personId]),
        });
        const answer: GivingContactResponse = {
          financialYear: read.financialYear,
          thisYearCents: read.thisYearCents,
          lastYearCents: read.lastYearCents,
          gifts: read.gifts.map((gift) => ({
            id: gift.id,
            receivedOn: gift.receivedOn,
            campaignTitle: gift.campaignTitle,
            method: gift.method,
            amountCents: gift.amountCents,
            refundedCents: gift.refundedCents,
            status: donationStatus({
              status: gift.paymentStatus,
              amountCents: gift.amountCents,
              refundedCents: gift.refundedCents,
            }),
            receiptNumber: gift.receiptNumber,
          })),
        };
        return Response.json(answer, NO_STORE);
      },
    );

  // A contact's statement needs people.view. One by address does not, so a treasurer can make it:
  // the repository refuses when the gift turns out to be linked.
  const statementRead: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingStatementReadBody,
      MANAGE,
      async ({ body, scope, ports, audit, may, require }) => {
        const mayReadContacts = await may(PEOPLE);
        if (body.personId !== undefined && !mayReadContacts) {
          return (await require(PEOPLE)) as Response;
        }
        const read = await ports.statements.readStatement(
          scope,
          selectorOf(body),
          body.financialYear ?? null,
          {
            mayReadContacts,
            onRead: (tx, ids) =>
              audit(tx, STATEMENT_READ, [ids.personId ?? (ids.donationId as string)]),
          },
        );
        const answer: GivingStatementResponse = {
          financialYear: read.financialYear,
          years: [...read.years],
          madeOn: read.madeOn,
          donorName: read.donorName,
          email: read.email,
          legalName: read.legalName,
          abn: read.abn,
          lines: read.lines.map((line) => ({ ...line })),
          totalCents: read.totalCents,
          subject: read.subject,
          text: read.text,
        };
        return Response.json(answer, NO_STORE);
      },
    );

  const statementSend: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingStatementSendBody,
      MANAGE,
      async ({ body, userId, scope, ports, audit, may, require }) => {
        const mayReadContacts = await may(PEOPLE);
        if (body.personId !== undefined && !mayReadContacts) {
          return (await require(PEOPLE)) as Response;
        }
        const outcome = await ports.statements.sendStatement(
          scope,
          selectorOf(body),
          body.financialYear,
          {
            mayReadContacts,
            actorUserId: userId,
            onSent: (tx, ids) =>
              audit(tx, STATEMENT_SENT, [ids.personId ?? (ids.donationId as string)]),
          },
        );
        return Response.json({ outcome }, NO_STORE);
      },
    );

  const route = (pattern: string, billing: "read" | "write", handler: GateRoute["handle"]) => ({
    method: "POST" as const,
    pattern,
    surface: "tenant" as const,
    billing,
    handle: handler,
  });

  return [
    route(`${DONATIONS}/add`, "write", add),
    route(`${DONATIONS}/link`, "write", link),
    route(`${DONATIONS}/receipt-print`, "read", print),
    route("/v1/giving/contact", "read", contact),
    route("/v1/giving/statement/read", "read", statementRead),
    route("/v1/giving/statement/send", "write", statementSend),
  ];
}
