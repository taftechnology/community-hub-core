// What the forms journey types and sends. Every person is made up; the addresses are on reserved or
// proof-inbox names. Names carry the try id, so a re-run never meets an earlier try's rows.

import { bulletinFile, minorNames } from "./synthetic.js";

/** Cloudflare's published test response: staging's test secret accepts it. */
export const TURNSTILE_TEST_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";

export function formData(tryId: string) {
  const child = minorNames(tryId);
  return {
    title: `Proof form ${tryId}`,
    nameLabel: "Proof visitor name",
    choiceLabel: "Proof choice",
    detailLabel: "Proof detail",
    fileLabel: "Proof attachment",
    visitorName: `Proof Visitor ${tryId}`,
    visitorDetail: `Proof detail ${tryId}.`,
    childName: `${child.given} ${child.family}`,
    childDetail: `Proof child detail ${tryId}.`,
    file: {
      name: "proof-attachment.pdf",
      type: "application/pdf",
      bytes: bulletinFile(tryId).bytes,
    },
    rsvp: {
      name: `Proofvisitor Proof${tryId.charAt(0).toUpperCase()}${tryId.slice(1)}`,
      email: `proof-rsvp-${tryId}@example.com`,
    },
    /** A custom role for a staff user who reads enquiries and is not a Community Admin. */
    reader: {
      key: `enquiry_reader_${tryId}`,
      name: `Proof enquiry reader ${tryId}`,
      description: "Reads enquiries. Not a Community Admin.",
      permissions: [
        "access.users.view",
        "access.roles.view",
        "entitlements.view",
        "enquiries.view",
      ],
    },
  };
}

export type FormData_ = ReturnType<typeof formData>;

/** The second address of the journey's identity: the staff user who is not a Community Admin. */
export function readerAddress(email: string): string {
  return email.replace("@", "-reader@");
}
