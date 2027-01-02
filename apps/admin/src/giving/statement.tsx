import { Alert, Button, ConfirmDialog, Field, Panel, Select } from "@community-hub/ui";
import { useCallback, useEffect, useRef, useState } from "react";

import { useWritesOff } from "../writes-off";
import {
  call,
  failureText,
  financialYearDates,
  isStatement,
  isStatementSent,
  type Outcome,
} from "./api";
import { LegalNameNotice } from "./legal-name";
import { GiftSheet } from "./printing";
import { LoadingBlock } from "./states";

// One donor's yearly statement, from a gift or from a contact's page. It takes the place of the
// screen it was opened from, so that printing gives the sheet and no empty pages behind it.

export type StatementOf = { readonly personId: string } | { readonly donationId: string };

type Failed = Exclude<Outcome<unknown>, { kind: "ok" }>;
type Statement = Extract<Awaited<ReturnType<typeof readStatement>>, { kind: "ok" }>["data"];

const readStatement = (body: Record<string, unknown>) =>
  call("/v1/giving/statement/read", body, isStatement, { noStore: true });

const CODE_TEXT: Readonly<Record<string, string>> = {
  link_first: "Link this gift to a contact first.",
  contact_gone: "This contact has been deleted, so there is no statement.",
  no_gifts: "No gifts in this year.",
  statement_queued: "This donor is in the run that is going now. Print the statement, or wait.",
  no_email: "There is no email address for this donor. Print the statement instead.",
};
const LINKED_TEXT =
  "This gift is linked to a contact. Someone who may see contacts can make the statement.";

const codeOf = (outcome: Failed) => (outcome.kind === "failed" ? outcome.error : null);

export function StatementView({
  slug,
  of,
  canSend,
  backLabel,
  initialYear,
  onBack,
}: {
  slug: string;
  of: StatementOf;
  /** Whether this person may email it now. */
  canSend: boolean;
  backLabel: string;
  /** Left out: the newest year with gifts. */
  initialYear?: number;
  onBack: () => void;
}) {
  const { writesOff, refused } = useWritesOff();
  const [year, setYear] = useState<number | null>(initialYear ?? null);
  const [years, setYears] = useState<readonly number[]>([]);
  const [data, setData] = useState<Statement | null>(null);
  const [failed, setFailed] = useState<Failed | null>(null);
  const [tick, setTick] = useState(0);
  const [asking, setAsking] = useState(false);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const alive = useRef(true);
  const ofKey = JSON.stringify(of);

  useEffect(() => {
    alive.current = true;
    heading.current?.focus();
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    let current = true;
    setData(null);
    setFailed(null);
    void readStatement({
      communitySlug: slug,
      ...of,
      ...(year === null ? {} : { financialYear: year }),
    }).then((outcome) => {
      if (!current) {
        return;
      }
      if (outcome.kind === "ok") {
        setData(outcome.data);
        setYears(outcome.data.years);
      } else {
        setFailed(outcome);
      }
    });
    return () => {
      current = false;
    };
    // `ofKey` stands for `of`.
  }, [slug, ofKey, year, tick]);

  const send = useCallback(
    async (to: string, financialYear: number) => {
      setAsking(false);
      setSending(true);
      setMessage(null);
      setProblem(null);
      const outcome = await call(
        "/v1/giving/statement/send",
        { communitySlug: slug, ...of, financialYear },
        isStatementSent,
      );
      if (!alive.current) {
        return;
      }
      setSending(false);
      if (outcome.kind === "ok" && outcome.data.outcome === "sent") {
        setMessage(`The statement has been sent to ${to}.`);
        return;
      }
      const unsent = "The statement could not be sent. Try again, or print it.";
      setProblem(
        outcome.kind === "ok"
          ? outcome.data.outcome === "unsure"
            ? "We can't tell whether it was sent. Check before you send it again."
            : unsent
          : (refused(outcome) ?? CODE_TEXT[codeOf(outcome) ?? ""] ?? failureText(outcome, unsent)),
      );
    },
    [slug, ofKey, refused],
  );

  const code = failed === null ? null : codeOf(failed);
  const failedText =
    failed === null
      ? null
      : failed.kind === "failed" && failed.status === 403 && "donationId" in of
        ? LINKED_TEXT
        : (CODE_TEXT[code ?? ""] ??
          failureText(failed, "The statement could not be loaded. Try again."));
  const none = data !== null && data.lines.length === 0;
  const email = data?.email ?? null;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={onBack}>
          {backLabel}
        </Button>
        {data !== null && !none ? (
          <Button
            type="button"
            onClick={() => {
              window.print();
            }}
          >
            Print
          </Button>
        ) : null}
        {data !== null && !none && email !== null && canSend && !writesOff ? (
          <Button
            type="button"
            variant="outline"
            disabled={sending}
            focusableWhenDisabled
            onClick={() => {
              setAsking(true);
            }}
          >
            Email statement
          </Button>
        ) : null}
      </div>
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      <Panel title="Yearly statement" level={2} headingRef={heading} headingTabIndex={-1}>
        {years.length > 0 ? (
          <Field label="Financial year">
            <Select
              value={String(year ?? data?.financialYear ?? years[0])}
              onChange={(event) => {
                setMessage(null);
                setProblem(null);
                setYear(Number(event.target.value));
              }}
            >
              {years.map((each) => (
                <option key={each} value={each}>
                  {financialYearDates(each)}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        {data === null && failed === null ? <LoadingBlock label="Loading statement" /> : null}
        {code === "legal_name_required" ? <LegalNameNotice /> : null}
        {failed !== null && code !== "legal_name_required" ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="warning">{failedText}</Alert>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setTick((value) => value + 1);
              }}
            >
              Retry
            </Button>
          </div>
        ) : null}
        {none ? <p className="m-0 text-sm text-foreground">No gifts in this year.</p> : null}
        {data !== null && !none && email === null ? (
          <p className="m-0 text-sm text-foreground">{CODE_TEXT.no_email}</p>
        ) : null}
      </Panel>
      {data !== null && !none ? <GiftSheet text={data.text} /> : null}
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title="Email this statement?"
        description={`It will be sent to ${email ?? ""}.`}
        confirmLabel="Send statement"
        cancelLabel="Cancel"
        onConfirm={() => {
          if (data !== null && email !== null && !writesOff) {
            void send(email, data.financialYear);
          }
        }}
      />
    </div>
  );
}
