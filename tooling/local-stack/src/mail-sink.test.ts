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

describe("mail sink, list and account mail", () => {
  const fixed = new Date("2026-12-25T00:00:00Z");
  const list = (to: string, unsubscribeUrl: string) => ({
    to,
    fromName: "St Test",
    replyTo: null,
    subject: "News",
    text: `Hello\n\nUnsubscribe: ${unsubscribeUrl}\n`,
    unsubscribeUrl,
  });

  it("takes a list email and keeps the newest recipient's unsubscribe link", async () => {
    const sink = createMailSink({ now: () => fixed });
    await expect(
      sink.bulk.send(list("A@Example.test", "https://api.localhost/u?t=1")),
    ).resolves.toBe("sent");
    await sink.bulk.send(list("a@example.test", "https://api.localhost/u?t=2"));
    expect(sink.newestListEmail("a@example.test")).toEqual({
      subject: "News",
      unsubscribeUrl: "https://api.localhost/u?t=2",
    });
    expect(sink.newestListEmail("b@example.test")).toBeUndefined();
  });

  it("keeps the newsletter's confirmation link", async () => {
    const sink = createMailSink({ now: () => fixed });
    await sink.newsletter.send({
      to: "new@example.test",
      fromName: "St Test",
      replyTo: null,
      subject: "Confirm your email for St Test",
      text: "Press the button here:\nhttps://api.localhost/v1/public/confirm?t=abc\n\nThank you.\n",
    });
    expect(sink.newestNewsletterLink("new@example.test")).toBe(
      "https://api.localhost/v1/public/confirm?t=abc",
    );
  });

  it("counts every email by kind, and a clear does not take any off the count", async () => {
    const sink = createMailSink({ now: () => fixed });
    await sink.otp.send({ to: "a@example.test", code: "111111", purpose: "sign_in" });
    await sink.bulk.send(list("a@example.test", "https://api.localhost/u?t=1"));
    await sink.memberAccount.sendDeleted({ to: "a@example.test", siteTitle: "St Test" });
    await sink.memberAccount.sendPasskeyAdded({ to: "a@example.test" });
    await sink.memberAccount.sendPasskeyReset({ to: "a@example.test" });
    await sink.givingReceipt.send({ to: "a@example.test", subject: "Receipt", text: "Thank you" });
    await sink.supportReceipt.send({ to: "a@example.test", reference: "R1", kind: "received" });
    sink.clear();
    expect(sink.newestListEmail("a@example.test")).toBeUndefined();
    expect(sink.counts()).toEqual({
      otp: 1,
      list_email: 1,
      member_account: 3,
      giving_receipt: 1,
      support_receipt: 1,
    });
    expect(sink.total()).toBe(7);
  });

  it("finds a giving receipt for an address", async () => {
    const sink = createMailSink({ now: () => fixed });
    await sink.givingReceipt.send({ to: "a@example.test", subject: "Receipt", text: "Thank you" });
    expect(sink.newestGivingReceipt("A@example.test")).toEqual({ subject: "Receipt" });
    await sink.givingReceipt.send({ to: "a@example.test", subject: "Second", text: "Again" });
    expect(sink.givingReceipts("A@example.test")).toEqual([
      { subject: "Receipt", text: "Thank you" },
      { subject: "Second", text: "Again" },
    ]);
    expect(sink.givingReceipts("b@example.test")).toEqual([]);
    const statement = { to: "b@example.test", subject: "Statement", text: "Total" };
    expect(await sink.givingStatement.send(statement)).toBe("sent");
    expect(sink.givingReceipts("b@example.test")).toEqual([
      { subject: "Statement", text: "Total" },
    ]);
  });
});

describe("mail sink, the parish office's email", () => {
  it("counts the reminders and the membership emails, each under its own kind", async () => {
    const sink = createMailSink();
    await sink.recordReminder.send({
      to: "a@example.test",
      title: "Insurance",
      dueDate: "2026-12-29",
      autoRenewal: false,
    });
    await sink.volunteerReminder.send({ to: "a@example.test", count: 1 });
    await sink.membership.send({
      to: "a@example.test",
      fromName: "Synthetic",
      replyTo: null,
      subject: "Welcome",
      text: "Text",
    });
    expect(sink.counts()).toEqual({
      record_reminder: 1,
      volunteer_reminder: 1,
      membership_email: 1,
    });
    expect(sink.total()).toBe(3);
    // Kept apart from the records the proof tool reads.
    expect(sink.records()).toEqual([]);
  });
});

describe("mail sink membership emails", () => {
  it("keeps the subject and text the product hands to SES, newest for the address", async () => {
    const sink = createMailSink();
    const email = { fromName: "Synthetic", replyTo: null };
    await sink.membership.send({ ...email, to: "A@example.test", subject: "One", text: "First" });
    await sink.membership.send({ ...email, to: "a@example.test", subject: "Two", text: "Second" });
    expect(sink.newestMembershipEmail("a@example.test")).toEqual({
      subject: "Two",
      text: "Second",
    });
    expect(sink.newestMembershipEmail("b@example.test")).toBeUndefined();
  });
});

describe("mail sink reminders", () => {
  it("keeps a record reminder's title and the volunteer reminder's words, as SES gets them", async () => {
    const sink = createMailSink();
    await sink.recordReminder.send({
      to: "Staff@Example.test",
      title: "Insurance",
      dueDate: "2026-12-29",
      autoRenewal: false,
    });
    await sink.volunteerReminder.send({ to: "Staff@Example.test", count: 1 });
    expect(sink.newestRecordReminder("staff@example.test")).toEqual({ title: "Insurance" });
    expect(sink.newestVolunteerReminder("staff@example.test")).toEqual({
      subject: "Volunteer checks need attention",
      text: "1 volunteer check needs attention.\n\nSign in to Community Hub to see it.",
    });
    expect(sink.newestRecordReminder("other@example.test")).toBeUndefined();
    expect(sink.newestVolunteerReminder("other@example.test")).toBeUndefined();
    expect(sink.counts()).toEqual({ record_reminder: 1, volunteer_reminder: 1 });
  });
});
