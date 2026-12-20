export type PeopleErrorCode =
  | "invalid_date"
  | "invalid_declaration"
  | "invalid_name"
  | "invalid_email"
  | "invalid_phone"
  | "invalid_tag"
  | "invalid_guardian"
  | "household_required"
  | "duplicate_email"
  | "duplicate_phone"
  | "duplicate_tag"
  | "duplicate_guardian_link"
  | "not_found"
  | "invalid_input"
  | "conflict"
  | "last_guardian"
  | "adult_cannot_move_with_links"
  | "minor_not_movable"
  | "life_event_not_found"
  | "invalid_life_event"
  | "too_many"
  | "linked_user"
  | "pending_invitation"
  | "sole_guardian"
  | "duplicate_deleted"
  | "household_has_children"
  | "label_contains_child_name"
  | "same_household"
  | "duplicate_contact"
  | "version_conflict";

export class PeopleError extends Error {
  readonly code: PeopleErrorCode;

  constructor(code: PeopleErrorCode) {
    super(code);
    this.name = "PeopleError";
    this.code = code;
  }
}
