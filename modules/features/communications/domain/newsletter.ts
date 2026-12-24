// The website newsletter (spec 2026-12-23-announcement-email, "The newsletter", ADR 0047).

// The words a person agrees to. A change of words needs a new NEWSLETTER_WORDING_VERSION: each
// sign-up stores the version it was made under, and the confirmed row is the consent record.
export const NEWSLETTER_WORDING_VERSION = 1;
export const newsletterConsent = (community: string): string =>
  `Email me news from ${community}. I can unsubscribe at any time.`;

export const NEWSLETTER_CONFIRM_PATH = "/v1/public/newsletter/confirm";

// One address gets one confirmation an hour and three a day; a community takes 200 sign-ups a day.
export const NEWSLETTER_LIMITS = { addressHour: 1, addressDay: 3, communityDay: 200 } as const;

export interface NewsletterMailMessage {
  to: string;
  // The community's name.
  fromName: string;
  replyTo: string | null;
  subject: string;
  text: string;
}

// Hands one confirmation to the mail service. It never throws: the adapter logs what happened.
export interface NewsletterMail {
  send(message: NewsletterMailMessage): Promise<void>;
}

// The confirmation email. It never holds the visitor's typed names, so the form can't be used to
// send somebody else a message.
export function newsletterConfirmation(input: { community: string; url: string }): {
  subject: string;
  text: string;
} {
  const community = input.community.replace(/\s+/g, " ").trim();
  return {
    subject: `Confirm your email for ${community}`,
    text: [
      `Someone, we hope you, asked for news by email from ${community} at this address.`,
      "",
      `"${newsletterConsent(community)}"`,
      "",
      "To agree and confirm, open this link and press the button:",
      input.url,
      "",
      "The link works for 7 days. If you didn't ask for this, ignore this email and nothing will happen.",
    ].join("\n"),
  };
}
