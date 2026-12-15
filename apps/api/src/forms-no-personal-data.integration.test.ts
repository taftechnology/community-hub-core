import { addMember } from "@community-hub/access/testing";
import type { KmsPort } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import type { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { FormsError } from "@community-hub/forms";
import { newId } from "@community-hub/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createFormsMail } from "./forms-mail.js";
import { createSesFormConfirmation } from "./mail/ses-form-confirmation.js";
import { createSesFormNotice, type SesClientLike } from "./mail/ses-form-notice.js";
import {
  createEnquiriesHarness,
  kmsCalls,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import {
  ORIGIN,
  OTHER_ORIGIN,
  type Answer,
  type World,
} from "./test-support/forms-public-harness.js";

const PORT = 18713;

const lib: EnquiriesLib = {
  addMember,
  plaintext: {
    app: createPlaintextAppSql as never,
    direct: createPlaintextDirectSql as never,
    identity: createPlaintextIdentitySql as never,
    platform: createPlaintextPlatformSql as never,
  },
  newKms: () => countingKms(createLocalKmsPort()),
};

/** Counts only the organisation's keys. */
function countingKms(base: KmsPort): KmsPort {
  return {
    generateDataKey: (keyId, context) => {
      if (context.key_kind === "org") {
        kmsCalls.generateDataKey += 1;
      }
      return base.generateDataKey(keyId, context);
    },
    decrypt: (keyId, blob, context) => {
      if (context.key_kind === "org") {
        kmsCalls.decrypt += 1;
      }
      return base.decrypt(keyId, blob, context);
    },
  };
}

// One sentinel set: a name, an email, a phone, an address and a free-text line. Unusual on purpose.
const SENTINEL = {
  first: "Sentinelnamezq",
  last: "Quillbrook",
  email: "sentinel.quillbrook@example.org",
  phone: "0491 570 777",
  address: "77 Sentineladdress Lane",
  text: "Sentinelfreetext-Pomegranate",
};
const FRAGMENTS = [
  SENTINEL.first,
  SENTINEL.last,
  SENTINEL.email,
  SENTINEL.phone,
  "570 777",
  "570777",
  SENTINEL.address,
  SENTINEL.text,
];
const hex = (value: string) => Buffer.from(value).toString("hex");

function leaks(text: string): string[] {
  const lower = text.toLowerCase();
  return FRAGMENTS.filter((f) => lower.includes(f.toLowerCase()) || lower.includes(hex(f)));
}

describe(
  "no personal data leaves a form's routes, logs, audit rows, mail or columns",
  {
    timeout: 300_000,
  },
  () => {
    let t: EnquiriesHarness;
    let w: World;
    let slug: string;
    let admin: Session;
    const commands: SendEmailCommand[] = [];
    const mailLogs: unknown[] = [];
    /** Every response, with whether the route is one that may carry the sentinel (a reader of answers). */
    const responses: { route: string; status: number; text: string; reader: boolean }[] = [];
    let adultId = "";
    let childId = "";

    const record = (route: string, answer: Answer, reader = false): Answer => {
      responses.push({ route, status: answer.status, text: answer.text, reader });
      return answer;
    };

    const staff = async (route: string, body: object, reader = false, token = admin.accessToken) =>
      record(route, await t.post(`/v1/${route}`, { communitySlug: slug, ...body }, token), reader);

    const answersFor = (extra: Record<string, unknown> = {}) => ({
      [w.keys.name]: { first: SENTINEL.first, last: SENTINEL.last },
      [w.keys.email]: SENTINEL.email,
      [w.keys.phone]: SENTINEL.phone,
      [w.keys.note]: SENTINEL.text,
      [w.keys.secret]: SENTINEL.address,
      ...extra,
    });

    beforeAll(async () => {
      t = await createEnquiriesHarness(PORT, lib);
      await t.start();
      w = await t.h.newWorld("sweep");
      slug = await t.slugOf(w.scope);
      admin = await t.owner(w.scope);

      const client: SesClientLike = {
        send: async (command) => {
          commands.push(command as SendEmailCommand);
          return { MessageId: "synthetic" };
        },
      };
      const sesBase = {
        client: () => client,
        from: "no-reply@mail.example.test",
        configurationSet: "set",
      };
      t.h.state.mail = createFormsMail({
        enabled: () => true,
        recipients: { eligibleRecipients: async () => ["staff.one@example.org"] },
        readRecipientIds: async () => [newId()],
        notice: createSesFormNotice({
          ...sesBase,
          adminOrigin: "https://admin.example.test",
          info: (fields) => mailLogs.push(fields),
        }),
        confirmation: createSesFormConfirmation({
          ...sesBase,
          info: (fields) => mailLogs.push(fields),
        }),
        confirmWithin: async () => true,
        limiterKey: () => new Uint8Array(32).fill(9),
        communityName: async () => "Synthetic Community",
        log: (message, fields) => mailLogs.push({ message, fields }),
      });

      // The public routes: the schema read, an adult's submit, a child's submit, a replay.
      record("public/schema", await t.h.get(w.scope.communityId, w.slug, { origin: ORIGIN }));
      // The adult's contact save throws an error whose own message holds the sentinel email.
      const realContact = t.h.state.contact;
      t.h.state.contact = async () => {
        throw new Error(`contact save failed for ${SENTINEL.email}`);
      };
      try {
        const adult = record(
          "public/submit adult",
          await t.h.post(t.h.body(w, { token: newId() }, answersFor()), { origin: ORIGIN }),
        );
        expect(adult.status, adult.text).toBe(201);
        await t.h.settle();
      } finally {
        t.h.state.contact = realContact;
      }
      const childBody = t.h.body(w, { token: newId(), under_18: true }, answersFor());
      const child = record("public/submit child", await t.h.post(childBody, { origin: ORIGIN }));
      expect(child.status, child.text).toBe(201);
      record("public/replay", await t.h.post(childBody, { origin: ORIGIN }));
      await t.h.settle();

      // Refusals that hold the sentinel in what they refuse: a 422, a disallowed origin, a bad body.
      const bad = record(
        "public/422",
        await t.h.post(
          t.h.body(w, { token: newId() }, answersFor({ [w.keys.kind]: SENTINEL.text })),
          { origin: ORIGIN },
        ),
      );
      expect(bad.status).toBe(422);
      record(
        "public/origin",
        await t.h.post(t.h.body(w, { token: newId() }, answersFor()), { origin: OTHER_ORIGIN }),
      );
      record(
        "public/malformed",
        await t.h.post(undefined, { origin: ORIGIN }, `{"answers": {"${SENTINEL.text}": `),
      );
      record(
        "public/unknown key",
        await t.h.post(
          t.h.body(w, { token: newId() }, answersFor({ [SENTINEL.text]: SENTINEL.first })),
          {
            origin: ORIGIN,
          },
        ),
      );

      // A 500: the answer check throws an error that holds the sentinel in its own message.
      const real = t.h.state.validate;
      t.h.state.validate = () => {
        throw new Error(`boom ${SENTINEL.first} ${SENTINEL.email}`);
      };
      const failed = record(
        "public/500",
        await t.h.post(t.h.body(w, { token: newId() }, answersFor()), { origin: ORIGIN }),
      );
      expect(failed.status).toBe(500);
      t.h.state.validate = real;
      await t.h.settle();

      // The staff routes, as a Community Admin who may read answers and as a caller who may not.
      const none = await t.withRole(w.scope, admin, "sweepnone", { permissions: ["people.view"] });
      const listed = await staff("enquiries/list", {}, true);
      const rows = JSON.parse(listed.text).rows as { id: string; isMinor: boolean }[];
      adultId = rows.find((r) => !r.isMinor)!.id;
      childId = rows.find((r) => r.isMinor)!.id;
      await staff("enquiries/summary", {});
      await staff("enquiries/recent", {}, true);
      await staff("enquiries/get", { submissionId: adultId }, true);
      await staff("enquiries/get", { submissionId: childId }, true);
      await staff("enquiries/export", {}, true);
      await staff("enquiries/export", { formId: w.formId }, true);
      await t.setFresh(admin.userId, t.h.now());
      await staff(
        "enquiries/child-field/view",
        { submissionId: childId, fieldKey: w.keys.email },
        true,
      );
      await staff("enquiries/list", {}, false, none.accessToken);
      await staff("enquiries/get", { submissionId: adultId }, false, none.accessToken);
      await staff("enquiries/get", { submissionId: newId() });
      await staff("forms/list", {});
      await staff("forms/get", { formId: w.formId });
      await staff("forms/recipient-candidates", {});
      await staff("forms/origins/get", {});
      await staff("forms/duplicate", { formId: w.formId });
      await staff("forms/delete", { formId: newId() });
      await staff("enquiries/delete", { submissionId: adultId });
    }, 300_000);

    afterAll(async () => {
      await t?.stop();
    });

    it("pin 47: no public route answers, logs or counts a personal value", () => {
      const publicAnswers = responses.filter((r) => r.route.startsWith("public/"));
      expect(publicAnswers.length).toBeGreaterThanOrEqual(8);
      for (const r of publicAnswers) {
        expect(leaks(r.text), r.route).toEqual([]);
      }
      const logs = JSON.stringify([...t.h.logs, ...t.h.deferredLogs]);
      expect(leaks(logs)).toEqual([]);
      expect(logs.length).toBeGreaterThan(2);
      // A request line holds the path, the status and the request id, and the path holds no value.
      for (const line of t.h.logs) {
        expect(JSON.stringify(line)).not.toMatch(/[?&]/);
      }
    });

    it("pin 48: no staff route answers outside the readers of answers, and no log line or audit row, holds a personal value", () => {
      const others = responses.filter((r) => !r.route.startsWith("public/") && !r.reader);
      expect(others.length).toBeGreaterThanOrEqual(10);
      for (const r of others) {
        expect(leaks(r.text), r.route).toEqual([]);
      }
      expect(leaks(JSON.stringify(t.log))).toEqual([]);
      expect(t.log.length).toBeGreaterThan(5);
    });

    it("pin 48: the audit rows of every forms action hold ids only", async () => {
      const all = await t.auditRows(w.scope.orgId);
      expect(all.some((r) => r.action === "forms.submission.read")).toBe(true);
      expect(all.some((r) => r.action === "forms.child_field.viewed")).toBe(true);
      expect(all.some((r) => r.action === "forms.submission.deleted")).toBe(true);
      for (const row of all) {
        expect(leaks(row.text), row.action).toEqual([]);
        for (const id of row.target_ids) {
          expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        }
      }
    });

    it("pin 47: no column of any forms table holds a sentinel in plaintext (the answers are sealed bytes)", async () => {
      const tables = [
        "forms",
        "form_versions",
        "form_submissions",
        "form_submission_keys",
        "form_recipients",
        "public_site_origins",
        "public_rate_limits",
      ];
      let seen = 0;
      for (const table of tables) {
        const found = await t.direct.unsafe<{ text: string }[]>(
          `select to_jsonb(r)::text as text from app.${table} r where r.org_id = '${w.scope.orgId}'::uuid`,
        );
        seen += found.length;
        for (const row of found) {
          expect(leaks(row.text), table).toEqual([]);
        }
      }
      expect(seen).toBeGreaterThan(4);
      // The submissions are there, and the bytes are not the plain answers.
      const stored = await t.direct<{ is_minor: boolean; sealed: boolean }[]>`
      select is_minor, (coalesce(answers, child_answers) is not null) as sealed
      from app.form_submissions where org_id = ${w.scope.orgId}::uuid
    `;
      expect(stored.every((r) => r.sealed)).toBe(true);
      expect(stored.some((r) => r.is_minor)).toBe(true);
    });

    it("pin 47: the contact work was handed the values in memory only, never a log line", () => {
      expect(JSON.stringify(t.h.deferredLogs)).not.toContain(SENTINEL.email);
      expect(leaks(JSON.stringify(mailLogs))).toEqual([]);
    });

    it("pin 50: a 422, a 500 and a thrown error carry codes and field keys, never a value", async () => {
      const r422 = responses.find((r) => r.route === "public/422")!;
      expect(JSON.parse(r422.text)).toEqual({ error: "invalid_answers", fields: [w.keys.kind] });
      const unknownKey = responses.find((r) => r.route === "public/unknown key")!;
      expect(unknownKey.status).toBe(422);
      expect(JSON.parse(unknownKey.text).fields).toEqual([]);
      const r500 = responses.find((r) => r.route === "public/500")!;
      expect(r500.text).toBe("");
      const thrown = new FormsError("invalid_answers", [
        SENTINEL.email,
        SENTINEL.first,
        w.keys.name,
      ]);
      expect(thrown.message).toBe("invalid_answers");
      expect(thrown.fields).toEqual([w.keys.name]);
      expect(
        leaks(JSON.stringify({ m: thrown.message, f: thrown.fields, s: thrown.stack ?? "" })),
      ).toEqual([]);
      // The 500's own error text never reached a log.
      expect(leaks(JSON.stringify(t.h.logs))).toEqual([]);
    });

    it("review fix: a contact save that throws with a personal value in its message is logged by class only", async () => {
      const failed = [...t.h.logs, ...t.h.deferredLogs].filter(
        (l) => l.message === "forms_contact_failed",
      );
      expect(failed).toHaveLength(1);
      expect(JSON.stringify(failed[0]?.fields)).toBe(JSON.stringify({ errorClass: "Error" }));
      const everything = JSON.stringify([
        ...t.h.logs,
        ...t.h.deferredLogs,
        ...t.log,
        ...mailLogs,
        responses.map((r) => (r.reader ? "" : r.text)),
        (await t.auditRows(w.scope.orgId)).map((r) => r.text),
      ]);
      expect(leaks(everything)).toEqual([]);
      expect(everything).not.toContain("contact save failed");
    });

    it("pin 49: the staff notice and the confirmation hold no answer, name, phone or address, and no reply-to", () => {
      expect(commands.length).toBeGreaterThanOrEqual(2);
      const notices = commands.filter(
        (c) => c.input.Destination?.ToAddresses?.[0] === "staff.one@example.org",
      );
      const confirmations = commands.filter(
        (c) => c.input.Destination?.ToAddresses?.[0] === SENTINEL.email,
      );
      // One adult and one child: two notices in the same words; one confirmation, for the adult.
      expect(notices.length).toBe(2);
      expect(confirmations.length).toBe(1);
      const bodies = (list: SendEmailCommand[]) =>
        list.map((c) =>
          JSON.stringify({
            subject: c.input.Content?.Simple?.Subject?.Data,
            body: c.input.Content?.Simple?.Body?.Text?.Data,
            reply: c.input.ReplyToAddresses ?? null,
          }),
        );
      expect(new Set(bodies(notices)).size).toBe(1);
      for (const text of [...bodies(notices), ...bodies(confirmations)]) {
        expect(leaks(text)).toEqual([]);
        expect(text).not.toContain('"reply":[');
      }
      for (const c of commands) {
        expect(c.input.ReplyToAddresses).toBeUndefined();
      }
    });

    it("holds the sentinel only in the answers a reader may see", () => {
      const readers = responses.filter((r) => r.reader && r.route === "enquiries/get");
      expect(readers.some((r) => leaks(r.text).length > 0)).toBe(true);
      const childGet = responses.filter((r) => r.route === "enquiries/get")[1]!;
      expect(leaks(childGet.text)).toEqual([]);
    });
  },
);
