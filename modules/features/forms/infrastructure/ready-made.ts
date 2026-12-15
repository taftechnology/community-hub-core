import type { FormDefinition, FormField, FormSettings } from "../domain/field-types.js";

export interface ReadyMadeForm {
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly definition: FormDefinition;
  readonly settings: FormSettings;
}

const CONFIRMATION = "Thank you. We have received your message.";

/**
 * The two ready-made forms (spec: The two ready-made forms). Plain data, made with fresh field keys
 * from `newKey` so a test can pass its own. Each is installed `inactive` with a published version.
 */
export function readyMadeForms(newKey: () => string): ReadyMadeForm[] {
  const nameKey = newKey();
  const emailKey = newKey();
  const phoneKey = newKey();
  const contactFields: FormField[] = [
    { key: nameKey, type: "name", label: "Full name", required: true, width: "full" },
    { key: emailKey, type: "email", label: "Email", mapping: "email", required: true },
    { key: phoneKey, type: "phone", label: "Phone", mapping: "phone" },
    { key: newKey(), type: "text", label: "Subject" },
    { key: newKey(), type: "textarea", label: "Message", required: true },
  ];

  const prayerName = newKey();
  const prayerEmail = newKey();
  const prayerFields: FormField[] = [
    {
      key: newKey(),
      type: "radio",
      label: "Request type",
      required: true,
      options: [
        { value: "prayer", label: "Prayer request" },
        { value: "mass", label: "Mass intention" },
      ],
    },
    {
      key: prayerName,
      type: "text",
      label: "Your name",
      mapping: "full_name",
      required: true,
    },
    { key: prayerEmail, type: "email", label: "Your email", mapping: "email", required: true },
    { key: newKey(), type: "phone", label: "Your phone", mapping: "phone", required: true },
    { key: newKey(), type: "text", label: "Who is this for", required: true },
    { key: newKey(), type: "textarea", label: "Details", required: true },
  ];

  return [
    {
      slug: "contact",
      title: "Contact Us",
      description: "Send a message to the parish office.",
      definition: { fields: contactFields, confirmationMessage: CONFIRMATION },
      settings: { saveContacts: true, confirmationFieldKey: emailKey },
    },
    {
      slug: "prayer-mass-request",
      title: "Prayer and Mass request",
      description: "Ask for a prayer or a Mass intention.",
      definition: { fields: prayerFields, confirmationMessage: CONFIRMATION },
      settings: { saveContacts: true, confirmationFieldKey: prayerEmail },
    },
  ];
}
