import { cleanup, configure, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminMe, BILLING_PATHS, pricesRoutes, supportMe, TICKET } from "./billing-test-support.js";
import {
  BILLING_DIALOG_PASSKEY_LABEL,
  BILLING_DIALOG_REVIEW_LABEL,
  BILLING_ERROR_MESSAGES,
  PRICES_HEADING,
  RUNS_CANCEL_LABEL,
  RUNS_CONTINUE_LABEL,
  RUNS_DONE_MESSAGE,
  RUNS_HEADING,
  RUNS_NOTHING_TO_MOVE,
  RUNS_PREVIEW_LABEL,
  RUNS_RESUME_LABEL,
  RUNS_REVIEW_TITLE,
  RUNS_START_DIALOG_TITLE,
  RUNS_START_LABEL,
  RUNS_STOPPED_MESSAGE,
  TICKET_LABEL,
} from "./messages.js";
import { renderAt, stubDeps, type StubRoutes } from "./test-support.js";

configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

const RUN_ID = "33333333-3333-4333-8333-333333333333";
const OLD_RUN_ID = "44444444-4444-4444-8444-444444444444";
type Deps = ReturnType<typeof stubDeps>;

const progress = (over: Partial<Record<string, number | boolean>> = {}) => ({
  total: 60,
  moved: 0,
  skipped: 0,
  failed: 0,
  cancelled: 0,
  remaining: 60,
  done: false,
  ...over,
});

const previewAnswer = {
  planKey: "starter",
  targetAmountMinor: 24_000,
  toMove: 50,
  skipped: {
    specialPricing: 3,
    invoiced: 2,
    openChange: 0,
    noSubscription: 4,
    alreadyCurrent: 1,
    priceUnknown: 0,
  },
};

const oldRun = {
  id: OLD_RUN_ID,
  planKey: "growth",
  toAmountMinor: 55_000,
  createdAt: "2026-12-10T01:00:00.000Z",
  finishedAt: null,
  progress: progress({ total: 30, moved: 25, remaining: 5 }),
};

function routes(me: StubRoutes[string], extra: StubRoutes = {}): StubRoutes {
  return pricesRoutes(me, undefined, undefined, extra);
}

async function openRuns(deps: Deps): Promise<HTMLElement> {
  renderAt("#/billing/prices", deps);
  await screen.findByRole("heading", { level: 1, name: PRICES_HEADING });
  const heading = await screen.findByRole("heading", { level: 2, name: RUNS_HEADING });
  return heading.closest("section")!;
}

const callsTo = (deps: Deps, path: string) => deps.calls.filter((c) => c.path === path);
const fillTicket = () =>
  fireEvent.change(screen.getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
const clickIn = (root: HTMLElement, name: string) =>
  fireEvent.click(within(root).getByRole("button", { name }));

afterEach(() => {
  history.replaceState(null, "", "#/");
  vi.restoreAllMocks();
});

describe("Move clients to the current price", () => {
  it("previews the counts and what is left alone, and writes nothing", async () => {
    const deps = stubDeps(
      routes(adminMe, {
        [`POST ${BILLING_PATHS.movesPreview}`]: { status: 200, body: previewAnswer },
      }),
    );
    const section = within(await openRuns(deps));
    fireEvent.click(section.getByRole("button", { name: RUNS_PREVIEW_LABEL }));
    await section.findByText("50 clients on Starter will move to AUD 240.00 a month, plus GST.");
    expect(section.getByText("3 have special pricing")).not.toBeNull();
    expect(section.getByText("2 are invoiced")).not.toBeNull();
    expect(section.getByText("4 have no live subscription")).not.toBeNull();
    expect(section.getByText("1 is already on the current price")).not.toBeNull();
    expect(section.queryByText(/have another open change/)).toBeNull();
    expect(callsTo(deps, BILLING_PATHS.movesPreview)[0]!.body).toEqual({ planKey: "starter" });
    expect(deps.credentials.get).not.toHaveBeenCalled();
  });

  it("uses the singular verb for a count of one and the plural for the rest, for every reason", async () => {
    const answer = (n: number) => ({
      ...previewAnswer,
      skipped: {
        specialPricing: n,
        invoiced: n,
        openChange: n,
        noSubscription: n,
        alreadyCurrent: n,
        priceUnknown: n,
      },
    });
    for (const [n, words] of [
      [
        1,
        [
          "has special pricing",
          "is invoiced",
          "has another open change",
          "has no live subscription",
          "is already on the current price",
          "is on a price Community Hub has not recorded",
        ],
      ],
      [
        2,
        [
          "have special pricing",
          "are invoiced",
          "have another open change",
          "have no live subscription",
          "are already on the current price",
          "are on a price Community Hub has not recorded",
        ],
      ],
    ] as const) {
      const deps = stubDeps(
        routes(adminMe, {
          [`POST ${BILLING_PATHS.movesPreview}`]: { status: 200, body: answer(n) },
        }),
      );
      const section = within(await openRuns(deps));
      fireEvent.click(section.getByRole("button", { name: RUNS_PREVIEW_LABEL }));
      await section.findByText(/clients on Starter will move/);
      for (const word of words) {
        expect(section.getByText(`${n} ${word}`)).not.toBeNull();
      }
      cleanup();
    }
  });

  it("says when nobody is out of date, and offers no start", async () => {
    const deps = stubDeps(
      routes(adminMe, {
        [`POST ${BILLING_PATHS.movesPreview}`]: {
          status: 200,
          body: { ...previewAnswer, toMove: 0 },
        },
      }),
    );
    const section = within(await openRuns(deps));
    fireEvent.click(section.getByRole("button", { name: RUNS_PREVIEW_LABEL }));
    await section.findByText(RUNS_NOTHING_TO_MOVE);
    expect(section.queryByRole("button", { name: RUNS_START_LABEL })).toBeNull();
  });

  it("starts a run with the passkey, then continues with no passkey until it is done, with a progress bar", async () => {
    const answers = [
      progress({ moved: 25, remaining: 35 }),
      progress({ moved: 50, remaining: 10 }),
      progress({ moved: 60, remaining: 0, done: true }),
    ].map((p, i) => ({
      status: 200,
      body: { runId: RUN_ID, processed: i < 2 ? 25 : 10, stopped: false, progress: p },
    }));
    let call = 0;
    const deps = stubDeps(
      routes(adminMe, {
        [`POST ${BILLING_PATHS.movesPreview}`]: { status: 200, body: previewAnswer },
        [`POST ${BILLING_PATHS.movesRun}`]: async (req: Request) => {
          const body = (await req.clone().json()) as { action: string };
          if (body.action === "start") {
            return Response.json({
              runId: RUN_ID,
              processed: 0,
              stopped: false,
              progress: progress(),
            });
          }
          const next = answers[call++]!;
          return Response.json(next.body, { status: next.status });
        },
      }),
    );
    const section = within(await openRuns(deps));
    fireEvent.click(section.getByRole("button", { name: RUNS_PREVIEW_LABEL }));
    fireEvent.click(await section.findByRole("button", { name: RUNS_START_LABEL }));
    const dialog = await screen.findByRole("dialog", { name: RUNS_START_DIALOG_TITLE });
    fillTicket();
    clickIn(dialog, BILLING_DIALOG_REVIEW_LABEL);
    const review = await screen.findByRole("dialog", { name: RUNS_REVIEW_TITLE });
    expect(
      within(review).getByText("50 clients on Starter move to AUD 240.00 a month, plus GST."),
    ).not.toBeNull();
    expect(within(review).getByText("In words: two hundred and forty dollars.")).not.toBeNull();
    expect(deps.credentials.get).not.toHaveBeenCalled();
    clickIn(review, BILLING_DIALOG_PASSKEY_LABEL);

    await screen.findByText(RUNS_DONE_MESSAGE);
    const sent = callsTo(deps, BILLING_PATHS.movesRun);
    expect(sent.map((c) => (c.body as { action: string }).action)).toEqual([
      "start",
      "continue",
      "continue",
      "continue",
    ]);
    // The start carries the ticket and the assertion; each continue carries only the run.
    expect(Object.keys(sent[0]!.body as object).sort()).toEqual([
      "action",
      "assertion",
      "planKey",
      "ticketReference",
    ]);
    for (const c of sent.slice(1)) {
      expect(c.body).toEqual({ action: "continue", runId: RUN_ID });
    }
    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
  });

  it("stops and says so when a continue handles nothing, and offers Continue run", async () => {
    const deps = stubDeps(
      routes(adminMe, {
        [`POST ${BILLING_PATHS.movesRuns}`]: {
          status: 200,
          body: { runs: [oldRun] },
        },
        [`POST ${BILLING_PATHS.movesRun}`]: {
          status: 200,
          body: {
            runId: OLD_RUN_ID,
            processed: 0,
            stopped: true,
            progress: oldRun.progress,
          },
        },
      }),
    );
    const section = within(await openRuns(deps));
    fireEvent.click(await section.findByRole("button", { name: new RegExp(RUNS_CONTINUE_LABEL) }));
    await screen.findByText(RUNS_STOPPED_MESSAGE);
    expect(callsTo(deps, BILLING_PATHS.movesRun)).toHaveLength(1);
    expect(deps.credentials.get).not.toHaveBeenCalled();
    expect(section.getByRole("button", { name: new RegExp(RUNS_CONTINUE_LABEL) })).not.toBeNull();
  });

  it("another operator's run answers not_run_operator in words", async () => {
    const deps = stubDeps(
      routes(adminMe, {
        [`POST ${BILLING_PATHS.movesRuns}`]: { status: 200, body: { runs: [oldRun] } },
        [`POST ${BILLING_PATHS.movesRun}`]: { status: 403, body: { error: "not_run_operator" } },
      }),
    );
    const section = within(await openRuns(deps));
    fireEvent.click(await section.findByRole("button", { name: new RegExp(RUNS_CONTINUE_LABEL) }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      BILLING_ERROR_MESSAGES.not_run_operator,
    );
  });

  it("lists the runs with their progress, and resume needs the ticket and the passkey", async () => {
    const deps = stubDeps(
      routes(adminMe, {
        [`POST ${BILLING_PATHS.movesRuns}`]: { status: 200, body: { runs: [oldRun] } },
        [`POST ${BILLING_PATHS.movesRun}`]: (req: Request) =>
          req
            .clone()
            .json()
            .then((body: { action: string }) =>
              Response.json({
                runId: OLD_RUN_ID,
                processed: body.action === "resume" ? 5 : 0,
                stopped: false,
                progress: progress({ total: 30, moved: 30, remaining: 0, done: true }),
              }),
            ),
      }),
    );
    const section = within(await openRuns(deps));
    const bar = await section.findByRole("progressbar", { name: /Growth to AUD 550\.00/ });
    expect(bar.getAttribute("value")).toBe("25");
    expect(bar.getAttribute("max")).toBe("30");
    expect(section.getByText(/25 of 30 handled\. 25 moved, 0 left alone/)).not.toBeNull();

    fireEvent.click(section.getByRole("button", { name: new RegExp(RUNS_RESUME_LABEL) }));
    const dialog = await screen.findByRole("dialog", { name: "Resume this run?" });
    expect(deps.credentials.get).not.toHaveBeenCalled();
    fillTicket();
    clickIn(dialog, BILLING_DIALOG_PASSKEY_LABEL);
    await screen.findByText(RUNS_DONE_MESSAGE);
    const sent = callsTo(deps, BILLING_PATHS.movesRun);
    expect(sent[0]!.body).toMatchObject({
      action: "resume",
      runId: OLD_RUN_ID,
      ticketReference: TICKET,
    });
    expect(Object.keys(sent[0]!.body as object)).toContain("assertion");
    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
  });

  it("cancels a run with the ticket and the passkey", async () => {
    const deps = stubDeps(
      routes(adminMe, {
        [`POST ${BILLING_PATHS.movesRuns}`]: { status: 200, body: { runs: [oldRun] } },
        [`POST ${BILLING_PATHS.movesCancelRun}`]: {
          status: 200,
          body: {
            runId: OLD_RUN_ID,
            cancelled: 5,
            remaining: 0,
            progress: progress({ total: 30, cancelled: 30, remaining: 0, done: true }),
          },
        },
      }),
    );
    const section = within(await openRuns(deps));
    fireEvent.click(await section.findByRole("button", { name: new RegExp(RUNS_CANCEL_LABEL) }));
    const dialog = await screen.findByRole("dialog", { name: "Cancel this run?" });
    fillTicket();
    clickIn(dialog, BILLING_DIALOG_PASSKEY_LABEL);
    await screen.findByText("Done. The run is cancelled.");
    expect(callsTo(deps, BILLING_PATHS.movesCancelRun)[0]!.body).toMatchObject({
      runId: OLD_RUN_ID,
      ticketReference: TICKET,
    });
  });

  it("shows platform_support the runs and no control", async () => {
    const deps = stubDeps(
      routes(supportMe, {
        [`POST ${BILLING_PATHS.movesRuns}`]: { status: 200, body: { runs: [oldRun] } },
      }),
    );
    const section = within(await openRuns(deps));
    await section.findByRole("progressbar");
    for (const name of [RUNS_PREVIEW_LABEL, RUNS_START_LABEL]) {
      expect(section.queryByRole("button", { name })).toBeNull();
    }
    expect(section.queryByRole("button", { name: new RegExp(RUNS_CONTINUE_LABEL) })).toBeNull();
    expect(section.queryByRole("button", { name: new RegExp(RUNS_RESUME_LABEL) })).toBeNull();
    expect(section.queryByRole("button", { name: new RegExp(RUNS_CANCEL_LABEL) })).toBeNull();
  });

  it("passes axe with a preview, a run list and the start dialog", async () => {
    const options = { rules: { "color-contrast": { enabled: false } } };
    const deps = stubDeps(
      routes(adminMe, {
        [`POST ${BILLING_PATHS.movesPreview}`]: { status: 200, body: previewAnswer },
        [`POST ${BILLING_PATHS.movesRuns}`]: { status: 200, body: { runs: [oldRun] } },
      }),
    );
    const section = within(await openRuns(deps));
    await section.findByRole("progressbar");
    fireEvent.click(section.getByRole("button", { name: RUNS_PREVIEW_LABEL }));
    fireEvent.click(await section.findByRole("button", { name: RUNS_START_LABEL }));
    await screen.findByRole("dialog", { name: RUNS_START_DIALOG_TITLE });
    await waitFor(async () =>
      expect((await axe.run(document.body, options)).violations).toEqual([]),
    );
  }, 30_000);
});
