import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  Dialog,
  Field,
  Panel,
  PrintPages,
  Select,
  StatCard,
  StatusBadge,
  type StatusBadgeTone,
} from "@community-hub/ui";
import "@community-hub/ui/print-sheet.css";
import type {
  GivingStatementsListResponse,
  GivingStatementsPrintResponse,
} from "@community-hub/contracts/giving";
import { useEffect, useId, useRef, useState } from "react";

import { usePageHidden } from "../broadcasts";
import { usePeopleAccess } from "../people-access";
import { ScreenTitle } from "../screen-title";
import { useWritesOff } from "../writes-off";
import {
  call,
  failureText,
  financialYearName,
  formatMoney,
  formatPlainDay,
  isStatementSent,
  isStatements,
  isStatementsPrinted,
  isStatementsStarted,
  isStatementsStopped,
  type Failure,
  type Outcome,
} from "./api";
import { holds } from "./gate";
import { LegalNameNotice } from "./legal-name";
import { StatementView } from "./statement";
import { LoadingBlock } from "./states";

// A year's statements to all donors (spec 2027-01-02-statements-for-all-donors). Donations keys
// this by community, so nothing of one community stays on screen for another.

const TITLE = "Yearly statements";
const BASE = "/v1/giving/statements";
const REFRESH_MS = 15_000;
const STARTED = "Sending has started:";

type Data = GivingStatementsListResponse;
type Donor = Data["donors"][number];
type DonorState = Donor["state"];
type Run = NonNullable<Data["run"]>;
type Printed = GivingStatementsPrintResponse["statements"];
type Action = "try_again" | "send_again" | "mark_sent";

const STATE_LABELS: Record<DonorState, string> = {
  to_email: "To email",
  to_print: "To print",
  waiting: "Waiting",
  sent: "Sent",
  changed: "Changed since",
  not_sent: "Not sent",
  unsure: "May have been sent",
};
const STATE_TONES: Record<DonorState, StatusBadgeTone> = {
  to_email: "info",
  to_print: "info",
  waiting: "neutral",
  sent: "success",
  changed: "warning",
  not_sent: "danger",
  unsure: "warning",
};
const STATE_HELP: Partial<Record<DonorState, string>> = {
  changed: "Open the statement to print or email a new one.",
  not_sent: "The mail service refused it. Check the address, then try again.",
  unsure: "Ask the donor. Then mark it as sent, or send it again.",
};
const STATES = Object.keys(STATE_LABELS) as DonorState[];
// Both things "Changed since" holds, said before staff send a new one.
const CHANGED_WHY =
  "Their total has changed since the last one, or one of these gifts was on somebody else's statement.";

const CODE_TEXT: Readonly<Record<string, string>> = {
  run_going: "Statements are already being sent. Wait for that run to finish, or stop it.",
  nobody_to_email: "There is nobody left to email.",
  year_not_ended: "This year hasn't ended yet. Statements can be sent after 30 June.",
  legal_name_required: "Add the legal name in Giving settings first.",
  statement_changed:
    "This donor's statement has changed since you looked. The list has been read again.",
  statement_queued: "This donor is in the run that is going now. Wait for it to finish.",
  no_email: "There is no email address for this donor. Print the statement instead.",
  no_gifts: "This donor has no gifts in this year any more.",
  contact_gone: "This contact has been deleted, so there is no statement.",
  link_first: "This gift is linked to a contact now. The list has been read again.",
  provider_unavailable: "Email isn't available right now. Try again in a moment.",
};

const number = (n: number) => n.toLocaleString("en-AU");
const many = (n: number, one: string, more = `${one}s`) => `${number(n)} ${n === 1 ? one : more}`;
const nameOf = (donor: Donor) => donor.name ?? "Not given";
const selectorOf = (donor: Donor) =>
  donor.personId !== null
    ? { personId: donor.personId }
    : { donationId: donor.donationId as string };

/** What the run that has ended came to. */
function outcomeText(run: Run): string {
  const year = financialYearName(run.financialYear);
  const parts = [
    `${number(run.sent)} sent`,
    ...(run.failed > 0 ? [`${number(run.failed)} not sent`] : []),
    ...(run.unsure > 0 ? [`${number(run.unsure)} may have been sent`] : []),
  ].join(", ");
  if (run.endReason === "stopped") {
    return `The run for ${year} was stopped. ${parts}.`;
  }
  if (run.endReason === "too_old") {
    return `The run for ${year} did not finish in 14 days, so it ended. ${parts}.`;
  }
  return `The run for ${year} finished. ${parts}.`;
}

type Load =
  { kind: "loading" } | { kind: "failed"; failure: Failure } | { kind: "ready"; data: Data };

type Asking =
  | { kind: "send"; toEmail: number; changed: number; year: number }
  | { kind: "stop" }
  | { kind: "again"; donor: Donor };

type Printing =
  | { kind: "loading"; loaded: number; total: number }
  | { kind: "failed"; failure: Failure }
  | { kind: "ready"; statements: Printed };

type FocusOn = "list" | "run" | { readonly row: string };

export function Statements({
  slug,
  initialYear,
  onBack,
  onOpenNobody,
}: {
  slug: string;
  /** The year to start on. Without one, the latest that has ended. */
  initialYear: number | undefined;
  onBack: () => void;
  onOpenNobody: (financialYear: number) => void;
}) {
  const { access } = usePeopleAccess();
  const { writesOff, refused } = useWritesOff();
  const hidden = usePageHidden();
  const changedWhy = useId();

  const [chosen, setChosen] = useState<number | undefined>(initialYear);
  const [years, setYears] = useState<readonly number[]>([]);
  const [filter, setFilter] = useState<DonorState | "">("");
  // The cursor of each page after the first, so Previous page can go back.
  const [cursors, setCursors] = useState<readonly string[]>([]);
  const cursor = cursors.at(-1) ?? null;
  const [tick, setTick] = useState(0);
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [beat, setBeat] = useState(0);
  const [opened, setOpened] = useState<Donor | null>(null);
  const [printing, setPrinting] = useState<Printing | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [includeChanged, setIncludeChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  /** A run that has ended makes this untrue. Other actions' messages stay. */
  const forgetStarted = () => {
    setMessage((current) => (current?.startsWith(STARTED) === true ? null : current));
  };

  const alive = useRef(true);
  const reads = useRef(0);
  // The year last read, which a page or filter change keeps to.
  const shownYear = useRef<number | null>(null);
  const prints = useRef(0);
  // One action and one refresh at a time.
  const acting = useRef(false);
  const refreshing = useRef(false);
  const sawRunning = useRef(false);
  const focusNext = useRef<FocusOn | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const runHeading = useRef<HTMLHeadingElement>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const printButton = useRef<HTMLButtonElement>(null);
  const backFromPrint = useRef(false);
  const printBack = useRef<HTMLButtonElement>(null);
  const lastAnnounced = useRef("");

  useEffect(() => {
    alive.current = true;
    title.current?.focus();
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    const mine = ++reads.current;
    const wanted = chosen ?? shownYear.current;
    const request = {
      communitySlug: slug,
      ...(wanted === null ? {} : { financialYear: wanted }),
      ...(filter === "" ? {} : { state: filter }),
      ...(cursor === null ? {} : { cursor }),
    };
    void call(`${BASE}/list`, request, isStatements, { noStore: true }).then((outcome) => {
      if (reads.current !== mine || !alive.current) {
        return;
      }
      if (outcome.kind !== "ok") {
        setLoad({ kind: "failed", failure: outcome });
        return;
      }
      if (outcome.data.donors.length === 0 && cursor !== null) {
        setCursors((current) => current.slice(0, -1));
        return;
      }
      const read = outcome.data.run;
      if (read !== null && read.endedAt !== null) {
        forgetStarted();
      }
      shownYear.current = outcome.data.financialYear;
      setYears(outcome.data.years);
      setLoad({ kind: "ready", data: outcome.data });
    });
  }, [slug, chosen, filter, cursor, tick]);

  const data = load.kind === "ready" ? load.data : null;
  const run = data?.run ?? null;
  const running = run !== null && run.endedAt === null;
  if (running) {
    sawRunning.current = true;
  }
  const year = data?.financialYear ?? null;

  const reread = () => {
    setTick((value) => value + 1);
  };

  async function refresh(shown: number | null): Promise<void> {
    if (refreshing.current) {
      setBeat((value) => value + 1);
      return;
    }
    refreshing.current = true;
    const mine = reads.current;
    const outcome = await call(
      `${BASE}/list`,
      {
        communitySlug: slug,
        ...(shown === null ? {} : { financialYear: shown }),
        progressOnly: true,
      },
      isStatements,
      { noStore: true },
    );
    refreshing.current = false;
    if (!alive.current) {
      return;
    }
    // A read that started since then has newer news.
    if (reads.current === mine) {
      if (outcome.kind === "ok") {
        const { counts, run: now, years: listed, legalNameMissing } = outcome.data;
        const ended = now === null || now.endedAt !== null;
        if (ended && document.activeElement === stopButton.current) {
          focusNext.current = "run";
        }
        setLoad((current) =>
          current.kind === "ready"
            ? {
                kind: "ready",
                data: { ...current.data, counts, run: now, years: listed, legalNameMissing },
              }
            : current,
        );
        if (ended) {
          forgetStarted();
          reread();
        }
      } else if (outcome.kind === "failed" && (outcome.status === 403 || outcome.status === 404)) {
        reread();
      }
    }
    setBeat((value) => value + 1);
  }

  const watching = running && !hidden && opened === null && printing === null;
  useEffect(() => {
    if (!watching) {
      return;
    }
    const timer = setTimeout(() => void refresh(year), REFRESH_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [watching, beat, year]);

  // After a dialog has closed, so that it does not take the focus back.
  useEffect(() => {
    if (focusNext.current === null || load.kind === "loading") {
      return;
    }
    const target = focusNext.current;
    // Forgotten once done: another answer arriving first starts the wait again.
    const timer = setTimeout(() => {
      focusNext.current = null;
      const row =
        typeof target === "object"
          ? document.querySelector<HTMLElement>(`[data-donor="${target.row}"]`)
          : null;
      const heading = target === "run" ? runHeading.current : null;
      (row ?? heading ?? listHeading.current ?? title.current)?.focus();
    }, 0);
    return () => {
      clearTimeout(timer);
    };
  }, [load]);

  // The button that was pressed is gone, going in and coming out.
  const printKind = printing?.kind;
  useEffect(() => {
    if (printKind === "loading") {
      printBack.current?.focus();
    } else if (printKind === undefined && backFromPrint.current) {
      backFromPrint.current = false;
      printButton.current?.focus();
    }
  }, [printKind]);

  function quiet(): void {
    setMessage(null);
    setProblem(null);
  }

  function refusal(failure: Failure): string {
    const code = failure.kind === "failed" ? failure.error : null;
    return (
      (failure.kind === "failed" ? refused(failure) : null) ??
      (code !== null ? CODE_TEXT[code] : undefined) ??
      failureText(failure, "That did not work. Try again.")
    );
  }

  /** One change at a time, and the list is read again whatever came of it. */
  async function act<T>(
    send: () => Promise<Outcome<T>>,
    done: (answer: T) => void,
    focus: FocusOn,
  ): Promise<void> {
    if (acting.current || writesOff) {
      return;
    }
    acting.current = true;
    setBusy(true);
    quiet();
    const outcome = await send();
    if (!alive.current) {
      return;
    }
    acting.current = false;
    setBusy(false);
    setAsking(null);
    if (outcome.kind === "ok") {
      done(outcome.data);
    } else {
      setProblem(refusal(outcome));
    }
    focusNext.current = focus;
    reread();
  }

  const start = (financialYear: number, changed: boolean) =>
    act(
      () =>
        call(
          `${BASE}/start`,
          { communitySlug: slug, financialYear, includeChanged: changed },
          isStatementsStarted,
        ),
      (answer) => {
        setMessage(`${STARTED} ${many(answer.queued, "statement")}.`);
      },
      "run",
    );

  const stop = () =>
    act(
      () => call(`${BASE}/stop`, { communitySlug: slug }, isStatementsStopped),
      (answer) => {
        setMessage(answer.stopped ? "Sending has been stopped." : "No statements were being sent.");
      },
      "run",
    );

  const settle = (donor: Donor, action: Action, financialYear: number) =>
    act(
      () =>
        call(
          `${BASE}/settle`,
          { communitySlug: slug, financialYear, ...selectorOf(donor), action },
          isStatementSent,
        ),
      ({ outcome }) => {
        if (action === "mark_sent") {
          setMessage(`${nameOf(donor)} is marked as sent.`);
        } else if (outcome === "sent") {
          setMessage(`The statement has been sent to ${nameOf(donor)}.`);
        } else {
          setProblem(
            outcome === "unsure"
              ? "We can't tell whether it was sent. Check before you send it again."
              : "The statement could not be sent. Try again, or print it.",
          );
        }
      },
      { row: donor.key },
    );

  /** Every page, and nothing to print unless all of them arrived. */
  async function print(financialYear: number, total: number): Promise<void> {
    const mine = ++prints.current;
    quiet();
    setPrinting({ kind: "loading", loaded: 0, total });
    const statements: Printed = [];
    let next: string | null = null;
    do {
      const outcome: Outcome<GivingStatementsPrintResponse> = await call(
        `${BASE}/print`,
        { communitySlug: slug, financialYear, ...(next === null ? {} : { cursor: next }) },
        isStatementsPrinted,
        { noStore: true },
      );
      if (!alive.current || prints.current !== mine) {
        return;
      }
      if (outcome.kind !== "ok") {
        setPrinting({ kind: "failed", failure: outcome });
        return;
      }
      statements.push(...outcome.data.statements);
      next = outcome.data.nextCursor;
      if (next !== null) {
        setPrinting({ kind: "loading", loaded: statements.length, total });
      }
    } while (next !== null);
    setPrinting({ kind: "ready", statements });
  }

  function leavePrint(): void {
    prints.current += 1;
    backFromPrint.current = true;
    setPrinting(null);
  }

  if (opened !== null && year !== null) {
    return (
      <>
        <ScreenTitle>{TITLE}</ScreenTitle>
        <StatementView
          slug={slug}
          of={selectorOf(opened)}
          initialYear={year}
          canSend={holds(access, "giving.manage")}
          backLabel="Back to yearly statements"
          onBack={() => {
            focusNext.current = { row: opened.key };
            setOpened(null);
            reread();
          }}
        />
      </>
    );
  }

  if (printing !== null && year !== null) {
    const total = data?.counts.states.to_print ?? 0;
    return (
      <div className="flex min-w-0 flex-col gap-4">
        <ScreenTitle>{TITLE}</ScreenTitle>
        <div className="flex flex-wrap gap-2">
          <Button ref={printBack} type="button" variant="outline" onClick={leavePrint}>
            Back to yearly statements
          </Button>
          {printing.kind === "ready" && printing.statements.length > 0 ? (
            <Button
              type="button"
              autoFocus
              onClick={() => {
                window.print();
              }}
            >
              Print
            </Button>
          ) : null}
        </div>
        {printing.kind === "loading" ? (
          <p role="status" className="m-0 text-sm text-foreground">
            {`Loading statements: ${number(printing.loaded)} of ${number(printing.total)}.`}
          </p>
        ) : null}
        {printing.kind === "failed" ? (
          <div className="flex flex-col items-start gap-3">
            {printing.failure.kind === "failed" &&
            printing.failure.error === "legal_name_required" ? (
              <LegalNameNotice />
            ) : (
              <Alert variant="destructive">
                The statements could not all be loaded, so nothing is ready to print. Try again.
              </Alert>
            )}
            <Button type="button" variant="outline" onClick={() => void print(year, total)}>
              Retry
            </Button>
          </div>
        ) : null}
        {printing.kind === "ready" && printing.statements.length === 0 ? (
          <p role="status" className="m-0 text-sm text-foreground">
            There is nothing to print now.
          </p>
        ) : null}
        {printing.kind === "ready" && printing.statements.length > 0 ? (
          <>
            <div role="status" className="grid gap-1 text-sm text-foreground">
              <p className="m-0 font-medium">
                {printing.statements.length === 1
                  ? "1 statement is ready to print."
                  : `${number(printing.statements.length)} statements are ready to print.`}
              </p>
              <p className="m-0">
                Each donor starts a new page. Choose Print, then a printer or Save as PDF.
              </p>
            </div>
            <PrintPages>
              {printing.statements.map((made) => (
                <p key={made.key}>{made.text}</p>
              ))}
            </PrintPages>
          </>
        ) : null}
      </div>
    );
  }

  const counts = data?.counts ?? null;
  const donors = data?.donors ?? [];
  const usable = data !== null && year !== null && !data.legalNameMissing;
  const maySend = usable && !writesOff;
  const toEmail = counts?.states.to_email ?? 0;
  const changed = counts?.changedToEmail ?? 0;
  const toPrint = counts?.states.to_print ?? 0;
  const empty =
    counts === null ||
    year === null ||
    (STATES.every((state) => counts.states[state] === 0) &&
      counts.nobodyGifts === 0 &&
      counts.deletedContacts === 0);

  const rowButton = (donor: Donor, label: string, onClick: () => void) => (
    <Button
      type="button"
      variant="outline"
      aria-label={`${label}, ${nameOf(donor)}`}
      disabled={busy}
      focusableWhenDisabled
      onClick={onClick}
    >
      {label}
    </Button>
  );

  const columns: DataTableColumn<Donor>[] = [
    {
      key: "donor",
      header: "Donor",
      primary: true,
      render: (donor) => (
        <button
          type="button"
          data-donor={donor.key}
          className="cursor-pointer border-0 bg-transparent p-0 text-left font-semibold text-primary-ink underline [overflow-wrap:anywhere] touch:min-h-(--ch-size-touch)"
          onClick={() => {
            quiet();
            setOpened(donor);
          }}
        >
          {nameOf(donor)}
        </button>
      ),
    },
    { key: "gifts", header: "Gifts", render: (donor) => number(donor.gifts) },
    { key: "total", header: "Total", render: (donor) => formatMoney(donor.totalCents) },
    {
      key: "state",
      header: "State",
      render: (donor) => (
        <div className="flex min-w-0 flex-col items-start gap-1 max-sm:items-end max-sm:text-right">
          <StatusBadge tone={STATE_TONES[donor.state]}>
            {donor.state === "sent" && donor.sentOn !== null
              ? `Sent ${formatPlainDay(donor.sentOn)}`
              : STATE_LABELS[donor.state]}
          </StatusBadge>
          {STATE_HELP[donor.state] !== undefined ? (
            <span className="text-[13px] text-muted-foreground">{STATE_HELP[donor.state]}</span>
          ) : null}
        </div>
      ),
    },
    {
      key: "actions",
      header: "Actions",
      srHeader: true,
      render: (donor) => {
        if (writesOff || year === null) {
          return null;
        }
        if (donor.state === "not_sent") {
          return maySend
            ? rowButton(donor, "Try again", () => void settle(donor, "try_again", year))
            : null;
        }
        if (donor.state === "unsure") {
          return (
            <div className="flex flex-wrap justify-end gap-2">
              {maySend
                ? rowButton(donor, "Send again", () => {
                    quiet();
                    setAsking({ kind: "again", donor });
                  })
                : null}
              {rowButton(donor, "Mark as sent", () => void settle(donor, "mark_sent", year))}
            </div>
          );
        }
        return null;
      },
    },
  ];

  // Kept while a year is loading, so that it is not said a second time.
  let announced = data === null ? lastAnnounced.current : "";
  if (run !== null) {
    if (run.endedAt === null) {
      announced = run.held
        ? "Sending is waiting for the daily email limit."
        : "The statements are being sent.";
    } else if (sawRunning.current) {
      announced = outcomeText(run);
    }
  }

  lastAnnounced.current = announced;

  const total = run === null ? 0 : run.waiting + run.sent + run.failed + run.unsure;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ScreenTitle ref={title}>{TITLE}</ScreenTitle>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={onBack}>
          Back to donations
        </Button>
        {maySend && !running && toEmail > 0 ? (
          <Button
            type="button"
            disabled={busy}
            focusableWhenDisabled
            onClick={() => {
              quiet();
              setIncludeChanged(false);
              setAsking({ kind: "send", toEmail, changed, year });
            }}
          >
            {`Email ${many(toEmail, "statement")}`}
          </Button>
        ) : null}
        {maySend && !running && toEmail === 0 && changed > 0 ? (
          <Button
            type="button"
            disabled={busy}
            focusableWhenDisabled
            onClick={() => {
              quiet();
              setAsking({ kind: "send", toEmail, changed, year });
            }}
          >
            {`Email ${many(changed, "changed statement")}`}
          </Button>
        ) : null}
        {usable && toPrint > 0 ? (
          <Button
            ref={printButton}
            type="button"
            variant="outline"
            onClick={() => void print(year, toPrint)}
          >
            {`Print ${many(toPrint, "statement")}`}
          </Button>
        ) : null}
      </div>
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      <p role="status" data-testid="run-announcement" className="sr-only">
        {announced}
      </p>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      {years.length > 0 ? (
        <div className="max-w-xs">
          <Field label="Financial year">
            <Select
              value={String(chosen ?? year ?? years[0])}
              onChange={(event) => {
                quiet();
                setLoad({ kind: "loading" });
                setCursors([]);
                setChosen(Number(event.target.value));
              }}
            >
              {years.map((each) => (
                <option key={each} value={each}>
                  {financialYearName(each)}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      ) : null}
      {load.kind === "loading" ? <LoadingBlock label="Loading yearly statements" /> : null}
      {load.kind === "failed" ? (
        <div className="flex flex-col items-start gap-3">
          <Alert variant="warning">
            {load.failure.kind === "unavailable" || load.failure.status === 403
              ? failureText(load.failure, "")
              : load.failure.error === "year_not_ended"
                ? CODE_TEXT.year_not_ended
                : "Yearly statements could not be loaded."}
          </Alert>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              title.current?.focus();
              setLoad({ kind: "loading" });
              reread();
            }}
          >
            Retry
          </Button>
        </div>
      ) : null}
      {data?.legalNameMissing === true ? <LegalNameNotice /> : null}
      {data !== null && year !== null && counts !== null ? (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {STATES.map((state) => (
            <StatCard key={state} label={STATE_LABELS[state]} value={counts.states[state]} />
          ))}
        </div>
      ) : null}
      {year !== null && counts !== null && counts.nobodyGifts > 0 ? (
        <div className="flex flex-col items-start gap-2 text-sm text-foreground">
          <p className="m-0">
            {counts.nobodyGifts === 1
              ? "1 gift belongs to nobody: it has only a name or nothing, or its donor was erased. Link it to a contact so it is on a statement."
              : `${number(counts.nobodyGifts)} gifts belong to nobody: they have only a name or nothing, or their donor was erased. Link them to a contact so they are on a statement.`}
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              onOpenNobody(year);
            }}
          >
            Open Donations
          </Button>
        </div>
      ) : null}
      {counts !== null && counts.deletedContacts > 0 ? (
        <p className="m-0 text-sm text-foreground">
          {counts.deletedContacts === 1
            ? "1 deleted contact has gifts this year. They get no statement unless you restore them."
            : `${number(counts.deletedContacts)} deleted contacts have gifts this year. They get no statement unless you restore them.`}
        </p>
      ) : null}
      {counts !== null && counts.mixedAddresses > 0 ? (
        <p className="m-0 text-sm text-foreground">
          {counts.mixedAddresses === 1
            ? "1 address has gifts both linked to a contact and not linked. Link the other gifts first, or these donors get two statements."
            : `${number(counts.mixedAddresses)} addresses have gifts both linked to a contact and not linked. Link the other gifts first, or these donors get two statements.`}
        </p>
      ) : null}
      {run !== null ? (
        <Panel
          title={running ? "Sending" : "Last run"}
          level={2}
          headingRef={runHeading}
          headingTabIndex={-1}
        >
          <div className="flex flex-col items-start gap-2 text-sm text-foreground">
            {running ? (
              <>
                <p className="m-0">
                  {`${number(run.sent)} of ${number(total)} statements for ${financialYearName(run.financialYear)} sent.`}
                </p>
                {run.failed > 0 || run.unsure > 0 ? (
                  <p className="m-0">
                    {[
                      ...(run.failed > 0 ? [`${number(run.failed)} not sent.`] : []),
                      ...(run.unsure > 0 ? [`${number(run.unsure)} may have been sent.`] : []),
                    ].join(" ")}
                  </p>
                ) : null}
                {writesOff ? (
                  <p className="m-0">The run waits while your community can't make changes.</p>
                ) : (
                  <p className="m-0">You can close this page. Sending carries on.</p>
                )}
                {/* The rows aren't read while it goes: that opens names and is audited. */}
                {year === run.financialYear ? (
                  <p className="m-0">The list below is read again when sending ends.</p>
                ) : null}
                {run.held && !writesOff ? (
                  <p className="m-0">
                    Waiting for the daily email limit, so that sign-in codes and receipts still go.
                    A large run can take more than a day.
                  </p>
                ) : null}
                {year !== null && year !== run.financialYear ? (
                  <p className="m-0">
                    {`Only one run goes at a time. You can email ${financialYearName(year)} when this one ends.`}
                  </p>
                ) : null}
                {!writesOff ? (
                  <Button
                    ref={stopButton}
                    type="button"
                    variant="outline"
                    disabled={busy}
                    focusableWhenDisabled
                    onClick={() => {
                      quiet();
                      setAsking({ kind: "stop" });
                    }}
                  >
                    Stop sending
                  </Button>
                ) : null}
              </>
            ) : (
              <>
                <p className="m-0">{outcomeText(run)}</p>
                {run.endReason !== "finished" ? (
                  <p className="m-0">
                    Nobody else was sent one by this run. You can email them again.
                  </p>
                ) : null}
              </>
            )}
          </div>
        </Panel>
      ) : null}
      {data !== null && empty ? (
        <p className="m-0 text-sm text-foreground">No gifts in this year.</p>
      ) : null}
      {data !== null && !empty ? (
        <Panel title="Donors" level={2} headingRef={listHeading} headingTabIndex={-1}>
          <div className="max-w-xs">
            <Field label="Show">
              <Select
                value={filter}
                onChange={(event) => {
                  quiet();
                  setCursors([]);
                  setFilter(event.target.value as DonorState | "");
                }}
              >
                <option value="">All donors</option>
                {STATES.map((state) => (
                  <option key={state} value={state}>
                    {STATE_LABELS[state]}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          {donors.length === 0 ? (
            <p className="m-0 text-sm text-foreground">
              {filter === "" ? "No donors to list." : "No donors in this state."}
            </p>
          ) : (
            <DataTable
              aria-label="Donors"
              rows={[...donors]}
              rowKey={(donor) => donor.key}
              columns={columns}
            />
          )}
          {cursors.length > 0 || data.nextCursor !== null ? (
            <div className="flex flex-wrap justify-end gap-2">
              {cursors.length > 0 ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    quiet();
                    focusNext.current = "list";
                    setCursors((current) => current.slice(0, -1));
                  }}
                >
                  Previous page
                </Button>
              ) : null}
              {data.nextCursor !== null ? (
                <Button
                  type="button"
                  onClick={() => {
                    const next = data.nextCursor as string;
                    quiet();
                    // A second press before the page arrives asks for the same one.
                    if (next !== cursor) {
                      focusNext.current = "list";
                      setCursors((current) => [...current, next]);
                    }
                  }}
                >
                  Next page
                </Button>
              ) : null}
            </div>
          ) : null}
        </Panel>
      ) : null}
      <Dialog
        open={asking?.kind === "send"}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setAsking(null);
          }
        }}
        title={
          asking?.kind === "send"
            ? asking.toEmail > 0
              ? `Email ${many(asking.toEmail, "statement")}?`
              : `Email ${many(asking.changed, "changed statement")}?`
            : ""
        }
        description={
          asking?.kind === "send"
            ? asking.toEmail > 0
              ? `Each donor gets their own statement for ${financialYearName(asking.year)} by email. You can't take an email back.`
              : `Each of these donors gets a new statement for ${financialYearName(asking.year)} by email. ${CHANGED_WHY} You can't take an email back.`
            : ""
        }
        footer={
          asking?.kind === "send" ? (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setAsking(null);
                }}
              >
                Cancel
              </Button>
              <Button
                type="button"
                disabled={busy}
                focusableWhenDisabled
                onClick={() => void start(asking.year, asking.toEmail === 0 || includeChanged)}
              >
                {`Send ${many(
                  asking.toEmail === 0
                    ? asking.changed
                    : asking.toEmail + (includeChanged ? asking.changed : 0),
                  "statement",
                )}`}
              </Button>
            </>
          ) : null
        }
      >
        {asking?.kind === "send" && asking.toEmail > 0 && asking.changed > 0 ? (
          <div className="flex flex-col items-start gap-1">
            <Checkbox
              label={
                asking.changed === 1
                  ? "Also send a new one to the donor marked Changed since."
                  : `Also send a new one to the ${number(asking.changed)} donors marked Changed since.`
              }
              aria-describedby={changedWhy}
              checked={includeChanged}
              onChange={(event) => {
                setIncludeChanged(event.target.checked);
              }}
            />
            <p id={changedWhy} className="m-0 text-sm text-muted-foreground">
              {CHANGED_WHY}
            </p>
          </div>
        ) : null}
      </Dialog>
      <ConfirmDialog
        open={asking?.kind === "stop"}
        onOpenChange={(open) => {
          if (!open) {
            setAsking(null);
          }
        }}
        title="Stop sending?"
        description="Statements that haven't gone are held back. Those already sent stay sent."
        confirmLabel="Stop"
        cancelLabel="Keep sending"
        tone="danger"
        pending={busy}
        onConfirm={() => void stop()}
      />
      <ConfirmDialog
        open={asking?.kind === "again"}
        onOpenChange={(open) => {
          if (!open) {
            setAsking(null);
          }
        }}
        title="Send it again?"
        description={
          asking?.kind === "again"
            ? `${nameOf(asking.donor)} may already have this statement. Sending it again could give them a second one.`
            : ""
        }
        confirmLabel="Send again"
        cancelLabel="Cancel"
        pending={busy}
        onConfirm={() => {
          if (asking?.kind === "again" && year !== null) {
            void settle(asking.donor, "send_again", year);
          }
        }}
      />
    </div>
  );
}
