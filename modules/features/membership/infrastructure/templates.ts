import type { AppTransaction } from "@community-hub/db";

import { DEFAULT_TEMPLATES, parseTemplate, type EmailWords } from "../domain/emails.js";
import { MembershipError } from "../domain/error.js";
import { EMAIL_KINDS, type EmailKind } from "../domain/values.js";
import { MEMBERSHIP_AUDIT } from "./audit.js";
import { lockSettings } from "./counters.js";
import { audit } from "./record.js";

// The three texts, kept on the community's settings row. A null subject or text is the original.

export interface EmailTemplate extends EmailWords {
  readonly kind: EmailKind;
  readonly enabled: boolean;
}

type SettingsRow = Record<`${EmailKind}_enabled`, boolean> &
  Record<`${EmailKind}_subject` | `${EmailKind}_body`, string | null>;

/** All three, in the order the screen lists them. A community that never saved has the originals. */
export async function listTemplatesIn(tx: AppTransaction): Promise<EmailTemplate[]> {
  const [row] = await tx<SettingsRow[]>`
    select welcome_enabled, welcome_subject, welcome_body, renewal_enabled, renewal_subject,
      renewal_body, expired_enabled, expired_subject, expired_body
    from app.membership_settings
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  return EMAIL_KINDS.map((kind) => ({
    kind,
    enabled: row?.[`${kind}_enabled`] ?? true,
    subject: row?.[`${kind}_subject`] ?? DEFAULT_TEMPLATES[kind].subject,
    body: row?.[`${kind}_body`] ?? DEFAULT_TEMPLATES[kind].body,
  }));
}

export async function readTemplateIn(tx: AppTransaction, kind: EmailKind): Promise<EmailTemplate> {
  const found = (await listTemplatesIn(tx)).find((template) => template.kind === kind);
  if (found === undefined) {
    throw new MembershipError("invalid_input");
  }
  return found;
}

/** Saves one email's switch and words. Words that are the originals are not stored. */
export async function saveTemplateIn(
  tx: AppTransaction,
  input: {
    readonly actorUserId: string;
    readonly communityId: string;
    readonly kind: EmailKind;
    readonly enabled: boolean;
    readonly subject: string;
    readonly body: string;
  },
): Promise<void> {
  if (!EMAIL_KINDS.includes(input.kind)) {
    throw new MembershipError("invalid_input");
  }
  const words = parseTemplate(input);
  const original = DEFAULT_TEMPLATES[input.kind];
  await lockSettings(tx);
  await tx`
    update app.membership_settings
    set ${tx({
      [`${input.kind}_enabled`]: input.enabled,
      [`${input.kind}_subject`]: words.subject === original.subject ? null : words.subject,
      [`${input.kind}_body`]: words.body === original.body ? null : words.body,
    })}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  await audit(tx, input.actorUserId, MEMBERSHIP_AUDIT.templateSaved, [input.communityId]);
}
