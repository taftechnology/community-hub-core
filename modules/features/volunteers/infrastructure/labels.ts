/** Authenticated-data labels of the sealed values. */
export const SEAL_LABELS = {
  birthDate: "volunteers.birth_date",
  details: "volunteers.details",
  roleTitle: "volunteers.role_title",
  number: "volunteers.check_number",
  checkedPerson: "volunteers.checked_person",
  documentName: "volunteers.document_name",
  // The people module's own labels, under which a contact's columns were sealed.
  contactEmail: "people.email",
  contactPhone: "people.phone",
} as const;
