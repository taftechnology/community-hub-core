import { DataTable, type DataTableColumn, EmptyState, Panel, StatCard } from "@community-hub/ui";

import { ScreenTitle } from "../screen-title";
import { type Finance, formatDay, formatMoney, isFinance } from "./api";
import { GivingGate } from "./gate";
import { LoadingBlock, LoadProblem } from "./states";
import { useCall } from "./use-call";

const TITLE = "Finance";

function giftCount(count: number): string {
  return `${String(count)} ${count === 1 ? "gift" : "gifts"}`;
}

export function FinancePage() {
  return (
    <GivingGate title={TITLE} permission="giving.view">
      {(slug) => <FinanceScreen slug={slug} />}
    </GivingGate>
  );
}

type CampaignRow = Finance["campaigns"][number];
type DonorRow = Finance["topDonors"][number];
type ReceiptRow = Finance["receipts"]["recent"][number];

const RECEIPT_LABELS = {
  sent: "Sent",
  not_sent: "Not sent",
  failed: "Failed",
  none: "No receipt",
} as const;

function FinanceScreen({ slug }: { slug: string }) {
  const { state, reload } = useCall("/v1/giving/finance/get", { communitySlug: slug }, isFinance);
  const data = state.kind === "ok" ? state.data : null;

  const campaignColumns: DataTableColumn<CampaignRow>[] = [
    { key: "title", header: "Campaign", primary: true, render: (row) => row.title },
    { key: "raised", header: "Raised", render: (row) => formatMoney(row.raisedCents) },
    {
      key: "goal",
      header: "Goal",
      render: (row) => (row.goalCents === null ? "No goal" : formatMoney(row.goalCents)),
    },
    { key: "gifts", header: "Gifts", render: (row) => String(row.gifts) },
  ];
  const donorColumns: DataTableColumn<DonorRow>[] = [
    { key: "donor", header: "Donor", primary: true, render: (row) => row.donor ?? "Not given" },
    { key: "net", header: "Given", render: (row) => formatMoney(row.netCents) },
    { key: "gifts", header: "Gifts", render: (row) => String(row.gifts) },
  ];
  const receiptColumns: DataTableColumn<ReceiptRow>[] = [
    { key: "number", header: "Receipt", primary: true, render: (row) => row.number },
    { key: "amount", header: "Amount", render: (row) => formatMoney(row.amountCents) },
    { key: "status", header: "Status", render: (row) => RECEIPT_LABELS[row.status] },
    { key: "date", header: "Date", render: (row) => formatDay(row.createdAt) },
  ];

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle>{TITLE}</ScreenTitle>
      <p className="m-0 text-sm text-muted-foreground">
        What your community has given, after refunds
      </p>
      {state.kind === "loading" ? <LoadingBlock label="Loading finance" /> : null}
      <LoadProblem state={state} failedText="Finance could not be loaded" onRetry={reload} />
      {data !== null ? (
        <>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <StatCard label="Net given" value={formatMoney(data.totals.netCents)} />
            <StatCard label="Refunded" value={formatMoney(data.totals.refundedCents)} />
            <StatCard label="Gifts" value={data.totals.gifts} />
            <StatCard label="Donors" value={data.totals.donors} />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <StatCard
              label="One-off gifts"
              value={formatMoney(data.byType.once.netCents)}
              hint={giftCount(data.byType.once.gifts)}
            />
            <StatCard
              label="Recurring gifts"
              value={formatMoney(data.byType.recurring.netCents)}
              hint={giftCount(data.byType.recurring.gifts)}
            />
          </div>
          <Panel title="Campaigns" level={2}>
            {data.campaigns.length === 0 ? (
              <EmptyState message="No gifts yet" />
            ) : (
              <DataTable
                aria-label="Campaigns"
                rows={[...data.campaigns]}
                rowKey={(row) => row.id}
                columns={campaignColumns}
              />
            )}
          </Panel>
          <Panel title="Top donors" level={2}>
            {data.topDonors.length === 0 ? (
              <EmptyState message="No donors yet" />
            ) : (
              <DataTable
                aria-label="Top donors"
                rows={[...data.topDonors]}
                rowKey={(row) => `${row.donor ?? ""}|${String(row.netCents)}|${String(row.gifts)}`}
                columns={donorColumns}
              />
            )}
          </Panel>
          <Panel title="Receipts" level={2}>
            <p className="m-0 text-sm text-foreground">
              {`${String(data.receipts.sent)} sent, ${String(data.receipts.notSent)} not sent, ${String(data.receipts.failed)} failed`}
            </p>
            {data.receipts.recent.length === 0 ? null : (
              <DataTable
                aria-label="Recent receipts"
                rows={[...data.receipts.recent]}
                rowKey={(row) => row.donationId}
                columns={receiptColumns}
              />
            )}
          </Panel>
        </>
      ) : null}
    </div>
  );
}
