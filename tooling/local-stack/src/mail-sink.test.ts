import { describe, expect, it } from "vitest";

import { createMailSink } from "./mail-sink.js";

describe("mail sink", () => {
  const fixed = new Date("2026-12-07T00:00:00Z");

  it("records a sign-in code and finds the newest for an address", async () => {
    const sink = createMailSink({ now: () => fixed });
    await sink.otp.send({ to: "Ada@Example.test", code: "111111", purpose: "sign_in" });
    await sink.otp.send({ to: "ada@example.test", code: "222222", purpose: "sign_in" });
    await sink.otp.send({ to: "other@example.test", code: "333333", purpose: "sign_in" });
    expect(sink.newestCode("ADA@example.test")).toBe("222222");
    expect(sink.records()[0]).toEqual({
      kind: "otp",
      to: "Ada@Example.test",
      code: "111111",
      at: fixed,
    });
  });

  it("records an invitation link", async () => {
    const sink = createMailSink({ now: () => fixed });
    const expiresAt = new Date("2026-12-14T00:00:00Z");
    await sink.invitations.send({
      to: "new@example.test",
      communitySlug: "st-test",
      link: "https://admin.localhost/accept#abc",
      expiresAt,
    });
    expect(sink.newestLink("new@example.test")).toBe("https://admin.localhost/accept#abc");
    expect(sink.records()[0]).toMatchObject({ kind: "invitation", to: "new@example.test" });
    expect(sink.newestCode("new@example.test")).toBeUndefined();
  });

  it("records a second-factor notice by kind", async () => {
    const sink = createMailSink({ now: () => fixed });
    await sink.notices.send({ to: "ada@example.test", kind: "setup_code_issued" });
    expect(sink.records()[0]).toEqual({
      kind: "notice",
      to: "ada@example.test",
      noticeKind: "setup_code_issued",
      at: fixed,
    });
  });

  it("records the two form mails and finds the newest for an address", async () => {
    const sink = createMailSink({ now: () => fixed });
    await sink.formNotice.sendNotice({
      to: "Staff@Example.test",
      formTitle: "Contact Us",
      communityId: "c1",
    });
    await sink.formNotice.sendNotice({
      to: "staff@example.test",
      formTitle: "Prayer",
      communityId: "c1",
    });
    await sink.formConfirmation.sendConfirmation({
      to: "visitor@example.test",
      communityName: "St Test",
      communityId: "c1",
    });
    expect(sink.newestFormNotice("STAFF@example.test")).toEqual({ formTitle: "Prayer" });
    expect(sink.newestFormConfirmation("visitor@example.test")).toEqual({
      communityName: "St Test",
    });
    expect(sink.newestFormConfirmation("staff@example.test")).toBeUndefined();
    expect(sink.records()[0]).toEqual({
      kind: "form_notice",
      to: "Staff@Example.test",
      formTitle: "Contact Us",
      at: fixed,
    });
  });

  it("returns copies, so a caller cannot rewrite the record", async () => {
    const sink = createMailSink();
    await sink.otp.send({ to: "a@example.test", code: "1", purpose: "sign_in" });
    sink.records().pop();
    expect(sink.records()).toHaveLength(1);
  });

  it("clears", async () => {
    const sink = createMailSink();
    await sink.otp.send({ to: "a@example.test", code: "1", purpose: "sign_in" });
    sink.clear();
    expect(sink.records()).toHaveLength(0);
  });
});
