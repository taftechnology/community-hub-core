import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/inbox.js", () => ({ readMessage: async () => "123456" }));
vi.mock("../src/capture.js", () => ({
  captureTotpStart: async (
    _page: unknown,
    _store: unknown,
    _email: string,
    act: () => Promise<void>,
  ) => act(),
}));

import { stagingTarget, type SendRequest, type SendResponse } from "../src/target.js";
import { engagementPublic } from "./engagement-public.js";
import { fakeContext } from "./lib/fake-context.js";
import { INVITATION_CODE, fakePage, type FakeOptions } from "./lib/fake-page.js";

const TITLE = "Proof bulletin abcdefgh";
const PDF_URL = "https://files.example.test/p/00000000-0000-4000-8000-000000000000.pdf";
const BANNER = 'label("Banner title",exact)';
const SAVE_BULLETIN = 'click role(button,"Save",exact)';
const UNPUBLISH = `click role(switch,"Published ${TITLE}",exact)`;
const DELETE = `click role(button,"Delete ${TITLE}",exact)`;
const PASSING: FakeOptions = { values: { [BANNER]: "Proof home abcdefgh" } };

interface Setup {
  /** What each read of the public file answers. Default: there, then refused. */
  file?: (read: number) => number;
  local?: boolean;
  options?: FakeOptions;
}

function setup({ file = (read) => (read === 1 ? 200 : 403), local, options }: Setup = {}) {
  const fake = fakePage({ ...PASSING, ...options });
  const sent: SendRequest[] = [];
  const lines: string[] = [];
  let reads = 0;
  const answer = (status: number, text: string): SendResponse => ({ status, text });
  const ctx = fakeContext({
    target: {
      ...stagingTarget,
      name: local === true ? "local" : "staging",
      send: async (request) => {
        sent.push(request);
        return answer(200, JSON.stringify({ data: [{ title: TITLE, pdf_url: PDF_URL }] }));
      },
      publicFile: async (url) => {
        fake.log.push(`publicFile ${url}`);
        reads += 1;
        const status = file(reads);
        return answer(status, status === 200 ? "%PDF-1.4" : "");
      },
    },
    out: {
      log: (line: string) => void lines.push(line),
    } as unknown as ReturnType<typeof fakeContext>["out"],
  });
  ctx.store.setSecret(ctx.email, "inviteLink", "#invite=abc-DEF_123");
  ctx.store.setSecret(ctx.email, "inviteCode", INVITATION_CODE);
  ctx.store.setSecret(ctx.email, "totpSecret", "FAKESECRET");
  return { ...fake, ctx, sent, lines };
}

/** Each entry is found after the one before it. */
function inOrder(log: readonly string[], entries: readonly string[]): void {
  let from = 0;
  for (const entry of entries) {
    const at = log.indexOf(entry, from);
    expect(at, `${entry} after position ${String(from)}`).toBeGreaterThanOrEqual(0);
    from = at + 1;
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("engagement-public", () => {
  it("is a Community Admin journey that needs the plan", () => {
    expect(engagementPublic).toMatchObject({
      name: "engagement-public",
      role: "community_admin",
      needs: "billing-checkout",
      emailCodeBudget: 1,
    });
  });

  it("approves and pins a notice, publishes and unpublishes a bulletin, adds an RSVP and saves the app home", async () => {
    const { page, log, ctx, sent } = setup();
    await engagementPublic.run(page, ctx);
    inOrder(log, [
      'click role(button,"Create notice",exact)',
      'click role(menuitem,"Reject",exact)',
      'click role(menuitem,"Approve",exact)',
      'click role(menuitem,"Pin",exact)',
      'setInputFiles label("PDF file",exact)',
      SAVE_BULLETIN,
      `publicFile ${PDF_URL}`,
      UNPUBLISH,
      `publicFile ${PDF_URL}`,
      DELETE,
      'click role(button,"Publish event",exact)',
      'click role(dialog) > role(button,"Add RSVP",exact)',
      'click role(button,"Save settings",exact)',
    ]);
    expect(sent).toEqual([
      {
        url: "https://proof-0a1b2c3d.staging.example.test/api/mobile-app/bulletins",
        method: "GET",
        headers: { accept: "application/json" },
      },
    ]);
  });

  it("logs how long the public copy took to be refused, and says locally that it read the stand-in", async () => {
    const { page, ctx, lines } = setup({ local: true });
    await engagementPublic.run(page, ctx);
    expect(lines.join("\n")).toMatch(/refused after \d+ s/);
    expect(lines.join("\n")).toContain("stand-in bucket");
  });

  it("fails when the public copy is still served after unpublishing, and deletes the upload", async () => {
    vi.useFakeTimers();
    const { page, log, ctx } = setup({ file: () => 200 });
    const run = engagementPublic.run(page, ctx);
    const failed = expect(run).rejects.toThrow("still served after unpublishing");
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
    await failed;
    expect(log).toContain(DELETE);
  });

  it("fails when the published copy does not open", async () => {
    const { page, log, ctx } = setup({ file: () => 403 });
    await expect(engagementPublic.run(page, ctx)).rejects.toThrow("did not open");
    expect(log).toContain(DELETE);
  });

  it("deletes the upload when a later bulletin step fails, and keeps that failure", async () => {
    const { page, log, ctx } = setup({
      options: {
        rejectWaitFor: (target) => target === 'role(status) > filter("Bulletin saved")',
      },
    });
    await expect(engagementPublic.run(page, ctx)).rejects.toThrow("timed out");
    expect(log).toContain(DELETE);
  });

  it("fails when the app home does not keep the saved banner title", async () => {
    const { page, ctx } = setup({ options: { values: {} } });
    await expect(engagementPublic.run(page, ctx)).rejects.toThrow("banner title");
  });

  it("names its rows by the try, so a resume never meets what an earlier try left", async () => {
    const id = "abcdefghz9z";
    const fake = setup({ options: { values: { [BANNER]: `Proof home ${id}` } } });
    fake.ctx.tryId = id;
    fake.ctx.target.send = async () => ({
      status: 200,
      text: JSON.stringify({ data: [{ title: `Proof bulletin ${id}`, pdf_url: PDF_URL }] }),
    });
    await engagementPublic.run(fake.page, fake.ctx);
    for (const name of [
      `Published Proof bulletin ${id}`,
      `Delete Proof bulletin ${id}`,
      `Actions for Proof notice ${id}`,
      `View Proofadult ProofAbcdefghz9z`,
      `RSVP report for Proof event ${id}`,
    ]) {
      expect(fake.log.join("\n")).toContain(`"${name}"`);
    }
  });
});
