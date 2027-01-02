import {
  givingDonationsDeleteBody,
  givingDonationsExportBody,
  givingDonationsGetBody,
  givingDonationsListBody,
  givingDonationsRefundBody,
  givingDonationsResendBody,
  givingFinanceBody,
  givingFinanceWeekBody,
  givingRecurringCancelBody,
  type GivingDonationDetail,
  type GivingDonationRow,
  type GivingDonationsExportBody,
  type GivingDonationsListResponse,
  type GivingFinanceResponse,
  type GivingFinanceWeekResponse,
} from "@community-hub/contracts/giving";
import { withAppTransaction } from "@community-hub/db";
import {
  GIVING_TIME_ZONE,
  type DonationDetail,
  type DonationFilters,
  type DonationRow,
  type DonationsRepository,
  type FinanceRead,
  type FinanceRepository,
  type GiftLink,
  type GiftLinksRepository,
} from "@community-hub/giving";

import { storedZone } from "./community-zone.js";
import type { GateRoute } from "./gate.js";
import { givingKit, type GivingRouteDeps } from "./giving-route-kit.js";

const VIEW = "giving.view";
const MANAGE = "giving.manage";
const REFUND = "giving.refund";
const EXPORT = "giving.export";
const DONATIONS = "/v1/giving/donations";

const REFUNDED = "giving.donation.refunded";
const DELETED = "giving.donation.deleted";
const EXPORTED = "giving.donation.exported";
const CANCELLED = "giving.recurring.cancelled";
const RESENT = "giving.receipt.resent";

/** What the donation routes need from a request's database connection. Built per request. */
export type GivingDonationPorts = {
  donations: Pick<
    DonationsRepository,
    | "list"
    | "get"
    | "refund"
    | "cancelRecurring"
    | "remove"
    | "needsFreshToDelete"
    | "exportCsv"
    | "resendReceipt"
  >;
  finance: Pick<FinanceRepository, "read" | "week">;
  links: Pick<GiftLinksRepository, "read">;
};

export type GivingDonationRouteDeps = GivingRouteDeps<GivingDonationPorts>;

function toRow(record: DonationRow): GivingDonationRow {
  return {
    id: record.id,
    donor: record.donor,
    anonymous: record.anonymous,
    campaignId: record.campaignId,
    campaignTitle: record.campaignTitle,
    campaignDeleted: record.campaignDeleted,
    frequency: record.frequency,
    amountCents: record.amountCents,
    refundedCents: record.refundedCents,
    status: record.status,
    createdAt: record.createdAt.toISOString(),
    receiptStatus: record.receiptStatus,
    receiptNumber: record.receiptNumber,
    method: record.method,
  };
}

/** `link` is null for a caller who may not see contacts: its fields are then left out. */
function toDetail(record: DonationDetail, link: GiftLink | null): GivingDonationDetail {
  const refund = (r: { id: string; amountCents: number; status: string; createdAt: Date }) => ({
    id: r.id,
    amountCents: r.amountCents,
    status: r.status as "pending" | "done" | "failed",
    createdAt: r.createdAt.toISOString(),
  });
  return {
    ...toRow(record),
    note: record.note,
    ...(link === null
      ? {}
      : {
          contact: link.contact === null ? null : { ...link.contact },
          sameEmail: { count: link.sameEmail.count, names: [...link.sameEmail.names] },
        }),
    donorName: record.donorName,
    donorEmail: record.donorEmail,
    reference: record.reference,
    splits: record.splits.map((s) => ({ name: s.name, cents: s.cents })),
    receiptSentAt: record.receiptSentAt === null ? null : record.receiptSentAt.toISOString(),
    refunds: record.refunds.map(refund),
    refundableCents: record.refundableCents,
    pendingRefund: record.pendingRefund === null ? null : refund(record.pendingRefund),
    recurring:
      record.recurring === null
        ? null
        : {
            id: record.recurring.id,
            interval: record.recurring.interval,
            amountCents: record.recurring.amountCents,
            status: record.recurring.status,
            nextPaymentAt:
              record.recurring.nextPaymentAt === null
                ? null
                : record.recurring.nextPaymentAt.toISOString(),
            cancelledAt:
              record.recurring.cancelledAt === null
                ? null
                : record.recurring.cancelledAt.toISOString(),
            payments: record.recurring.payments.map((p) => ({
              donationId: p.donationId,
              amountCents: p.amountCents,
              status: p.status,
              createdAt: p.createdAt.toISOString(),
            })),
          },
  };
}

function toFinance(read: FinanceRead): GivingFinanceResponse {
  return {
    totals: { ...read.totals },
    byType: {
      once: { ...read.byType.once },
      recurring: { ...read.byType.recurring },
    },
    campaigns: read.campaigns.map((c) => ({ ...c })),
    topDonors: read.topDonors.map((d) => ({ ...d })),
    receipts: {
      sent: read.receipts.sent,
      notSent: read.receipts.notSent,
      failed: read.receipts.failed,
      recent: read.receipts.recent.map((r) => ({
        donationId: r.donationId,
        number: r.number,
        status: r.status,
        amountCents: r.amountCents,
        createdAt: r.createdAt.toISOString(),
      })),
    },
  };
}

/** The filters a list and an export share, as the repository takes them. */
function filtersOf(body: GivingDonationsExportBody): DonationFilters {
  return {
    ...(body.status === undefined ? {} : { status: body.status }),
    ...(body.campaignId === undefined ? {} : { campaignId: body.campaignId }),
    ...(body.frequency === undefined ? {} : { frequency: body.frequency }),
    ...(body.method === undefined ? {} : { method: body.method }),
    ...(body.from === undefined ? {} : { from: body.from }),
    ...(body.to === undefined ? {} : { to: body.to }),
    ...(body.email === undefined ? {} : { email: body.email }),
  };
}

export function givingDonationRoutes(deps: GivingDonationRouteDeps): GateRoute[] {
  const { handle, record, requireFresh } = givingKit(deps);

  const list: GateRoute["handle"] = (request, context) =>
    handle(request, context, givingDonationsListBody, VIEW, async ({ body, scope, ports }) => {
      const result = await ports.donations.list(scope, {
        ...filtersOf(body),
        ...(body.nobodyInYear === undefined ? {} : { nobodyInYear: body.nobodyInYear }),
        ...(body.page === undefined ? {} : { page: body.page }),
      });
      const answer: GivingDonationsListResponse = {
        donations: result.donations.map(toRow),
        page: result.page,
        pageSize: result.pageSize,
        total: result.total,
      };
      return Response.json(answer);
    });

  const getOne: GateRoute["handle"] = (request, context) =>
    handle(request, context, givingDonationsGetBody, VIEW, async ({ body, scope, ports, may }) => {
      const record = await ports.donations.get(scope, body.id);
      const link = (await may("people.view")) ? await ports.links.read(scope, body.id) : null;
      return Response.json(toDetail(record, link), {
        headers: { "cache-control": "private, no-store" },
      });
    });

  const refund: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingDonationsRefundBody,
      REFUND,
      async ({ body, userId, token, scope, ports }) => {
        // A refund spends the fresh second factor, as removing a member does.
        const refused = await requireFresh(token);
        if (refused !== null) {
          return refused;
        }
        const outcome = await ports.donations.refund(
          scope,
          { donationId: body.id, amountCents: body.amountCents, requestedBy: userId },
          // Ids only: the donation, the payment and the refund row. Never a name or an address.
          {
            onCommitting: (tx, done) =>
              record(tx, userId, REFUNDED, [done.donationId, done.paymentId, done.refundId]),
          },
        );
        return Response.json(outcome);
      },
    );

  const cancel: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingRecurringCancelBody,
      REFUND,
      async ({ body, userId, token, scope, ports }) => {
        const refused = await requireFresh(token);
        if (refused !== null) {
          return refused;
        }
        await ports.donations.cancelRecurring(scope, body.recurringId, {
          onCommitting: (tx, id) => record(tx, userId, CANCELLED, [id]),
        });
        return Response.json({ cancelled: true });
      },
    );

  const resend: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingDonationsResendBody,
      MANAGE,
      async ({ body, userId, scope, sql, ports }) => {
        const outcome = await ports.donations.resendReceipt(scope, body.id);
        await withAppTransaction(sql, scope, (tx) => record(tx, userId, RESENT, [body.id]));
        return Response.json({ outcome });
      },
    );

  const remove: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingDonationsDeleteBody,
      MANAGE,
      async ({ body, userId, token, scope, ports }) => {
        // A failed, expired or review gift needs giving.manage alone. Deleting a paid or partly
        // refunded gift spends the fresh second factor, as a refund does.
        const needsFresh = await ports.donations.needsFreshToDelete(scope, body.ids);
        if (needsFresh) {
          const refused = await requireFresh(token);
          if (refused !== null) {
            return refused;
          }
        }
        // Without the factor, the delete itself still skips any gift that is not failed, expired
        // or review, so a gift that was paid in the meantime is never deleted unchecked.
        const result = await ports.donations.remove(
          scope,
          body.ids,
          userId,
          { onCommitting: (tx, ids) => record(tx, userId, DELETED, ids) },
          { includePaid: needsFresh },
        );
        return Response.json(result);
      },
    );

  const exportCsv: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingDonationsExportBody,
      EXPORT,
      async ({ body, userId, token, scope, ports }) => {
        const refused = await requireFresh(token);
        if (refused !== null) {
          return refused;
        }
        const made = await ports.donations.exportCsv(scope, filtersOf(body), {
          // The audit row names the community only. The filter and the row count go to the log.
          onExporting: async (tx, rows) => {
            await record(tx, userId, EXPORTED, [scope.communityId]);
            deps.log("giving export", { rows });
          },
        });
        return new Response(made.csv, {
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": 'attachment; filename="donations.csv"',
            "cache-control": "no-store",
          },
        });
      },
    );

  const finance: GateRoute["handle"] = (request, context) =>
    handle(request, context, givingFinanceBody, VIEW, async ({ scope, ports }) =>
      Response.json(toFinance(await ports.finance.read(scope))),
    );

  const financeWeek: GateRoute["handle"] = (request, context) =>
    handle(request, context, givingFinanceWeekBody, VIEW, async ({ scope, sql, ports }) => {
      // The community's own zone, or the Giving zone until it saves one.
      const zone = await storedZone(sql, scope);
      const totals = await ports.finance.week(scope, deps.now(), zone ?? GIVING_TIME_ZONE);
      // Exactly the two totals, so nothing else from the read can reach the answer.
      const answer: GivingFinanceWeekResponse = {
        thisWeekCents: totals.thisWeekCents,
        lastWeekCents: totals.lastWeekCents,
      };
      return Response.json(answer);
    });

  return [
    {
      method: "POST",
      pattern: `${DONATIONS}/list`,
      surface: "tenant",
      billing: "read",
      handle: list,
    },
    {
      method: "POST",
      pattern: `${DONATIONS}/get`,
      surface: "tenant",
      billing: "read",
      handle: getOne,
    },
    {
      method: "POST",
      pattern: `${DONATIONS}/refund`,
      surface: "tenant",
      billing: "write",
      handle: refund,
    },
    {
      method: "POST",
      pattern: `${DONATIONS}/resend-receipt`,
      surface: "tenant",
      billing: "write",
      handle: resend,
    },
    {
      method: "POST",
      pattern: `${DONATIONS}/delete`,
      surface: "tenant",
      billing: "write",
      handle: remove,
    },
    {
      method: "POST",
      pattern: `${DONATIONS}/export`,
      surface: "tenant",
      billing: "read",
      handle: exportCsv,
    },
    {
      method: "POST",
      pattern: "/v1/giving/recurring/cancel",
      surface: "tenant",
      billing: "write",
      handle: cancel,
    },
    {
      method: "POST",
      pattern: "/v1/giving/finance/get",
      surface: "tenant",
      billing: "read",
      handle: finance,
    },
    {
      method: "POST",
      pattern: "/v1/giving/finance/week",
      surface: "tenant",
      billing: "read",
      handle: financeWeek,
    },
  ];
}
