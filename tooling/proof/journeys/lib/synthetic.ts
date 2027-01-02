// Made-up people for the journeys. Nothing here is a real person, a real address or a real
// number. Every name carries the run id, or the journey's try id, so a re-run never meets an earlier try's rows.

// A child's made-up given name and date of birth are told to the output filter as they are made,
// so that nothing the harness prints or writes can hold them.

import { crc32, deflateSync } from "node:zlib";

import { MINOR_GIVEN_NAME, registerSecretValue } from "../../src/filter.js";

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function contactNames(runId: string): { given: string; family: string } {
  return { given: "Proofadult", family: `Proof${capital(runId)}` };
}

export function guardianNames(runId: string): { given: string; family: string } {
  return { given: "Proofguardian", family: `Proof${capital(runId)}` };
}

export function volunteerNames(runId: string): { given: string; family: string } {
  return { given: "Proofvolunteer", family: `Proof${capital(runId)}` };
}

export function minorNames(runId: string): { given: string; family: string } {
  const given = MINOR_GIVEN_NAME;
  registerSecretValue(given);
  // The family name is the adults' too, so it is not one of the child's own details.
  return { given, family: `Proof${capital(runId)}` };
}

export function householdLabels(runId: string): { main: string; spare: string } {
  return { main: `Proof household ${runId}`, spare: `Proof spare household ${runId}` };
}

export function massTimesText(runId: string): string {
  return `Proof Mass times ${runId}: Sunday morning`;
}

/** Eight years before `now`, as the date field takes it. Always a valid date under 18. */
export function minorBirthDate(now: Date = new Date()): string {
  const year = now.getFullYear() - 8;
  const month = String(now.getMonth() + 1).padStart(2, "0");
  // The 28th exists in every month, so there is no 29 February to fall off.
  // Typed and shown in this one form (the admin's `dateOfBirthText`).
  const birth = `${String(year)}-${month}-28`;
  registerSecretValue(birth);
  return birth;
}

export interface EmergencyContact {
  name: string;
  relationship: "Friend" | "Neighbour";
  phone: string;
}

/** The numbers are in the range set aside for fiction. */
export function emergencyContacts(): [EmergencyContact, EmergencyContact] {
  return [
    { name: "Proof Friend One", relationship: "Friend", phone: "0491 570 156" },
    { name: "Proof Neighbour Two", relationship: "Neighbour", phone: "0491 570 157" },
  ];
}

/** A notice title holds 30 characters at most. */
export function noticeText(runId: string): { title: string; body: string; rejectReason: string } {
  return {
    title: `Proof notice ${runId}`,
    body: `Proof notice body ${runId}.`,
    rejectReason: "Proof rejection, approved next.",
  };
}

/** A one-page PDF made in memory, and the bulletin it goes up as. */
export function bulletinFile(runId: string): {
  title: string;
  name: string;
  bytes: Buffer;
} {
  const pdf = [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >> endobj",
    "trailer << /Root 1 0 R >>",
    "%%EOF",
  ].join("\n");
  return {
    title: `Proof bulletin ${runId}`,
    name: `proof-${runId}.pdf`,
    bytes: Buffer.from(pdf),
  };
}

/** A made-up one-day event thirty days after `now`, at a made-up place. */
export function eventDetails(runId: string, now: Date = new Date()) {
  const day = new Date(now.getTime() + 30 * 86_400_000).toISOString().slice(0, 10);
  return {
    title: `Proof event ${runId}`,
    description: `Proof event description ${runId}.`,
    category: "Proof",
    date: day,
    startTime: "10:00",
    endTime: "11:00",
    address: "1 Proof Street",
    city: "Proofville",
    state: "NSW",
    postcode: "2000",
  };
}

export function appHomeTitle(runId: string): string {
  return `Proof home ${runId}`;
}

/** The second address of an identity that changes its sign-in email. */
export function newAddress(email: string): string {
  return email.replace("@", "-new@");
}

/** What the settings journey types. The new sign-in address is on the same inbox domain. */
export function settingsDetails(runId: string, email: string) {
  return {
    siteTitle: `Proof parish ${runId}`,
    address: `1 Proof Street, Proofville ${runId}`,
    // Unlikely to be the machine's own zone, so the screens say which zone their times are in.
    timeZone: "Australia/Darwin",
    accountName: `Proof Staff ${capital(runId)}`,
    newEmail: newAddress(email),
  };
}

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, check]);
}

/**
 * A PNG drawn in memory: four blocks of colour taken from the run id and the picture's number, so
 * no two are alike and none shows a person.
 */
export function pictureFile(
  runId: string,
  number: number,
): { name: string; mimeType: "image/png"; buffer: Buffer } {
  const width = 640;
  const height = 360;
  let seed = number + 1;
  for (const char of runId) {
    seed = (seed * 31 + char.charCodeAt(0)) % 16_777_216;
  }
  const colour = (block: number) =>
    [16, 8, 0].map((shift) => ((seed * (block * 2 + 3)) >> shift) & 0xff);
  const rows = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    // The first byte of a row is its filter: none.
    let at = y * (1 + width * 3) + 1;
    for (let x = 0; x < width; x += 1) {
      const block = (x < width / 2 ? 0 : 1) + (y < height / 2 ? 0 : 2);
      for (const value of colour(block)) {
        rows[at] = value;
        at += 1;
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  // Eight bits a channel, red, green and blue.
  header[8] = 8;
  header[9] = 2;
  return {
    name: `proof-${runId}-${String(number)}.png`,
    mimeType: "image/png",
    buffer: Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", header),
      pngChunk("IDAT", deflateSync(rows)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  };
}
