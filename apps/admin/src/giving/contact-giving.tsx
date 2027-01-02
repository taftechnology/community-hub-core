import { Alert, Button, DataTable, type DataTableColumn, Panel } from "@community-hub/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { usePeopleAccess } from "../people-access";
import {
  financialYearName,
  formatMoney,
  formatPlainDay,
  isContactGiving,
  METHOD_LABELS,
  STATUS_LABELS,
} from "./api";
import { holds } from "./gate";
import { StatementView } from "./statement";
import { LoadingBlock, LoadProblem } from "./states";
import { useCall } from "./use-call";

// Giving on an adult contact's page (spec 2026-12-31-gifts-by-hand, "A contact's giving"). Closed at
// first: nothing is asked until "Show giving". Another contact or community closes and empties it.

const LISTED = 100;

type Gift = Extract<
  ReturnType<typeof useContactGifts>["state"],
  { kind: "ok" }
>["data"]["gifts"][number];

function useContactGifts(slug: string, personId: string) {
  return useCall("/v1/giving/contact", { communitySlug: slug, personId }, isContactGiving);
}

const COLUMNS: DataTableColumn<Gift>[] = [
  { key: "date", header: "Date", primary: true, render: (gift) => formatPlainDay(gift.receivedOn) },
  { key: "campaign", header: "Campaign", render: (gift) => gift.campaignTitle },
  { key: "method", header: "Method", render: (gift) => METHOD_LABELS[gift.method] },
  {
    key: "amount",
    header: "Amount",
    render: (gift) =>
      gift.refundedCents > 0
        ? `${formatMoney(gift.amountCents)} (${formatMoney(gift.refundedCents)} refunded)`
        : formatMoney(gift.amountCents),
  },
  { key: "receipt", header: "Receipt", render: (gift) => gift.receiptNumber ?? "None" },
  { key: "status", header: "Status", render: (gift) => STATUS_LABELS[gift.status] },
];

function GiftList({ slug, personId }: { slug: string; personId: string }) {
  const { state, reload } = useContactGifts(slug, personId);
  if (state.kind === "loading") {
    return <LoadingBlock label="Loading giving" />;
  }
  if (state.kind !== "ok") {
    return <LoadProblem state={state} failedText="Giving could not be loaded" onRetry={reload} />;
  }
  const { financialYear, thisYearCents, lastYearCents, gifts } = state.data;
  return (
    <div className="flex min-w-0 flex-col gap-3 [overflow-wrap:anywhere]">
      <p className="m-0 text-sm text-foreground">
        {`This financial year (${financialYearName(financialYear)}): ${formatMoney(thisYearCents)}`}
      </p>
      <p className="m-0 text-sm text-foreground">
        {`Last financial year (${financialYearName(financialYear - 1)}): ${formatMoney(lastYearCents)}`}
      </p>
      {gifts.length === 0 ? (
        <p className="m-0 text-sm text-foreground">No gifts are linked to this contact.</p>
      ) : (
        <DataTable
          aria-label="Gifts from this contact"
          rows={gifts}
          rowKey={(gift) => gift.id}
          columns={COLUMNS}
        />
      )}
      {gifts.length >= LISTED ? (
        <Alert live="polite">Only the newest 100 gifts are shown.</Alert>
      ) : null}
    </div>
  );
}

/**
 * The panel for a contact's page, and the statement that takes the page's place. `personId` is null
 * while no contact is open; both are null for anyone who may not see giving.
 */
export function useContactGiving({
  slug,
  personId,
  canSend,
}: {
  slug: string | null;
  personId: string | null;
  canSend: boolean;
}): { panel: ReactNode; statement: ReactNode } {
  const { access } = usePeopleAccess();
  const allowed =
    access.supportSession === undefined &&
    access.entitlements["module.giving"] === true &&
    access.permissions["people.view"] === true &&
    access.permissions["giving.view"] === true;
  const owner = allowed && slug !== null && personId !== null ? `${slug}|${personId}` : null;
  const [held, setHeld] = useState({ owner, open: false, statement: false });
  // Reset while rendering, so nothing of the earlier contact is ever drawn.
  if (held.owner !== owner) {
    setHeld({ owner, open: false, statement: false });
  }
  const { open, statement } = held.owner === owner ? held : { open: false, statement: false };
  const statementButton = useRef<HTMLButtonElement>(null);
  const returning = useRef(false);
  useEffect(() => {
    if (!statement && returning.current && statementButton.current !== null) {
      returning.current = false;
      statementButton.current.focus();
    }
  }, [statement]);

  if (owner === null || slug === null || personId === null) {
    return { panel: null, statement: null };
  }
  return {
    panel: (
      <Panel title="Giving" level={2}>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            aria-expanded={open}
            onClick={() => {
              setHeld({ owner, open: !open, statement: false });
            }}
          >
            {open ? "Hide giving" : "Show giving"}
          </Button>
          {open && holds(access, "giving.manage") ? (
            <Button
              ref={statementButton}
              type="button"
              variant="outline"
              onClick={() => {
                setHeld({ owner, open: true, statement: true });
              }}
            >
              Yearly statement
            </Button>
          ) : null}
        </div>
        {open ? <GiftList key={owner} slug={slug} personId={personId} /> : null}
      </Panel>
    ),
    statement: statement ? (
      <StatementView
        key={owner}
        slug={slug}
        of={{ personId }}
        canSend={canSend && holds(access, "giving.manage")}
        backLabel="Back to the contact"
        onBack={() => {
          returning.current = true;
          setHeld({ owner, open: true, statement: false });
        }}
      />
    ) : null,
  };
}
