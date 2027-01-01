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
  | "no_children_confirmation"
  | "photo_unusable"
  | "photo_not_allowed"
  | "subject_hidden"
  | "invalid_life_event"
  | "too_many"
  | "not_note_writer"
  | "linked_user"
  | "pending_invitation"
  | "sole_guardian"
  | "duplicate_deleted"
  | "household_has_children"
  | "label_contains_child_name"
  | "same_household"
  | "duplicate_contact"
  | "version_conflict"
  | "invalid_relationship"
  | "invalid_gender"
  | "invalid_address"
  | "invalid_birth_year"
  | "birth_year_in_future"
  | "birth_year_not_a_child"
  | "date_in_future"
  | "child_date_conflict"
  | "year_needed"
  | "family_deleted"
  | "family_changed"
  | "add_limit_reached";

export class PeopleError extends Error {
  readonly code: PeopleErrorCode;

  constructor(code: PeopleErrorCode) {
    super(code);
    this.name = "PeopleError";
    this.code = code;
  }
}
