import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withAppTransaction } from "@community-hub/db";
import { disableReviewAccount, setReviewAccount } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { CLOCK, KEY_ARN, REQUEST_ID, createCompatHarness } from "../test-support/compat-harness.js";
import { REVIEW_APP_KEY, SEND_OTP_MESSAGE, compatAuthRoutes } from "./auth-routes.js";

// Task 7 of the mobile compatibility router plan: the App Store review account through the real
// routes, over a real database and a local KMS. Everything is synthetic.

const h = createCompatHarness({
  createLocalKmsPort,
  createPlaintextDirectSql,
  createPlaintextAppSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
});

const FIXED = "424242";
type W = Awaited<ReturnType<typeof h.world>>;

describe("review account through the compat router, real database", { timeout: 180_000 }, () => {
  beforeAll(async () => {
    await h.start();
    h.setRoutes(compatAuthRoutes(h.compatDeps, h.handlers));
  });
  afterAll(async () => {
    await h.direct`delete from identity.review_accounts`;
    await h.stop();
  });
  beforeEach(async () => {
    await h.direct`delete from identity.review_accounts`;
    h.sent.length = 0;
    h.deleted.length = 0;
  });

  const bind = (w: Pick<W, "communityId">, email: string) =>
    setReviewAccount(h.identity as never, h.kms, KEY_ARN, {
      appKey: REVIEW_APP_KEY,
      communityId: w.communityId,
      email,
      code: FIXED,
      now: CLOCK,
    });

  const sendOtp = (w: W, email: string) =>
    h.call(w, "POST", "/api/mobile/auth/send-otp", { json: { email } });
  const verify = (w: W, email: string, code: string) =>
    h.call(w, "POST", "/api/mobile/auth/verify-otp", { json: { email, code } });

  async function audits(w: W) {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        h.app,
        w,
        (tx) =>
          tx<{ action: string; actor_id: string | null; target_ids: string[] }[]>`
            select action, actor_id::text as actor_id, target_ids::text[] as target_ids
            from app.audit_events
            where action = 'identity.review_account.used'
            order by seq
          `,
      ),
    );
  }

  it("signs the review address in with the fixed code, sends no email and answers like any address", async () => {
    const w = await h.world("rv");
    const reviewer = h.address();
    await bind(w, reviewer);
    const a = await sendOtp(w, reviewer);
    const b = await sendOtp(w, h.address());
    await h.drain();
    expect(a.status).toBe(200);
    expect(a.json).toEqual({ success: true, message: SEND_OTP_MESSAGE });
    expect(b.text).toBe(a.text);
    // Nothing is sent to the review address; the other address is unknown, so nothing is sent.
    expect(h.sent).toEqual([]);
    const signed = await verify(w, reviewer, FIXED);
    expect(signed.status).toBe(200);
    expect(signed.json).toMatchObject({ success: true, user: { name: "App Reviewer" } });
  });

  it("writes one audit row per start with ids only, and logs no address or code", async () => {
    const w = await h.world("rva");
    const reviewer = h.address();
    await bind(w, reviewer);
    h.logs.length = 0;
    await sendOtp(w, reviewer);
    await h.drain();
    const rows = await audits(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor_id).toBeNull();
    expect(rows[0]?.target_ids[0]).toBe(w.communityId);
    const dump = JSON.stringify([rows, h.logs]);
    expect(dump).not.toContain(reviewer);
    expect(dump).not.toContain(FIXED);
  });

  it("brings the contact back after the account is deleted, and sends no confirmation", async () => {
    const w = await h.world("rvd");
    const reviewer = h.address();
    await bind(w, reviewer);
    await sendOtp(w, reviewer);
    await h.drain();
    const first = await verify(w, reviewer, FIXED);
    expect(first.status).toBe(200);
    const token = (first.json as { token: string }).token;
    const gone = await h.call(w, "DELETE", "/api/mobile/account", {
      headers: { authorization: `Bearer ${token}` },
    });
    await h.drain();
    expect(gone.status).toBe(200);
    expect(h.deleted).toEqual([]);
    // The contact is gone: a fresh start makes it again, and the fixed code works again.
    await sendOtp(w, reviewer);
    await h.drain();
    const again = await verify(w, reviewer, FIXED);
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ user: { name: "App Reviewer" } });
  });

  it("never overwrites a visible adult contact that already holds the review address", async () => {
    const w = await h.world("rvkeep");
    const reviewer = h.address();
    const personId = await h.contact(w, { email: reviewer, name: ["Maria", "Santos"] });
    const snapshot = () =>
      h.direct<{ id: string; row: string }[]>`
        select id::text as id, to_jsonb(p)::text as row from app.persons p
        where community_id = ${w.communityId}::uuid order by id
      `;
    const before = await snapshot();
    expect(before.map((r) => r.id)).toEqual([personId]);
    await bind(w, reviewer);
    await sendOtp(w, reviewer);
    await h.drain();
    // No second contact, and the existing one is byte for byte as it was.
    expect(await snapshot()).toEqual(before);
    const signed = await verify(w, reviewer, FIXED);
    expect(signed.status).toBe(200);
    expect(signed.json).toMatchObject({ success: true, user: { name: "Maria Santos" } });
    expect(await snapshot()).toEqual(before);
    // The audit row names the existing contact, not a new one.
    expect((await audits(w))[0]?.target_ids).toEqual([w.communityId, personId]);
  });

  it("sends a normal deletion confirmation to any other address", async () => {
    const w = await h.world("rvo");
    const other = h.address();
    await h.contact(w, { email: other });
    const code = await h.codeFor(w, other);
    const signed = await verify(w, other, code);
    expect(signed.status).toBe(200);
    const token = (signed.json as { token: string }).token;
    await h.call(w, "DELETE", "/api/mobile/account", {
      headers: { authorization: `Bearer ${token}` },
    });
    await h.drain();
    expect(h.deleted.map((d) => d.to)).toEqual([other]);
  });

  it("is the review address in the demo community only: elsewhere a normal code is sent", async () => {
    const demo = await h.world("rvdemo");
    const parish = await h.world("rvreal");
    const reviewer = h.address();
    await bind(demo, reviewer);
    await h.contact(parish, { email: reviewer });
    await sendOtp(parish, reviewer);
    await h.drain();
    expect(h.sent.map((s) => s.to)).toEqual([reviewer]);
    expect(h.sent[0]?.code).not.toBe(FIXED);
    const wrong = await verify(parish, reviewer, FIXED);
    expect(wrong.status).toBe(422);
    expect(await audits(parish)).toEqual([]);
  });

  it("does nothing once disabled: the normal flow sends a code", async () => {
    const w = await h.world("rvoff");
    const reviewer = h.address();
    await bind(w, reviewer);
    await disableReviewAccount(h.identity as never, { appKey: REVIEW_APP_KEY, now: CLOCK });
    await h.contact(w, { email: reviewer });
    await sendOtp(w, reviewer);
    await h.drain();
    expect(h.sent.map((s) => s.to)).toEqual([reviewer]);
    expect((await verify(w, reviewer, FIXED)).status).toBe(422);
  });

  it("counts wrong codes toward the lockout, so even the fixed code is refused after ten", async () => {
    const w = await h.world("rvlock");
    const reviewer = h.address();
    await bind(w, reviewer);
    for (let round = 0; round < 2; round += 1) {
      await sendOtp(w, reviewer);
      await h.drain();
      for (let i = 0; i < 5; i += 1) {
        expect((await verify(w, reviewer, "111111")).status).toBe(422);
      }
    }
    await sendOtp(w, reviewer);
    await h.drain();
    const refused = await verify(w, reviewer, FIXED);
    expect(refused.status).not.toBe(200);
  });
});
