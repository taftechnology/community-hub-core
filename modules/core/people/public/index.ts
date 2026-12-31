import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("people.household.created");
defineAuditPurpose("people.household.created");
defineAuditAction("people.household.read");
defineAuditPurpose("people.household.read");
defineAuditAction("people.household.listed");
defineAuditPurpose("people.household.listed");
defineAuditAction("people.household.updated");
defineAuditPurpose("people.household.updated");
defineAuditAction("people.person.household_moved");
defineAuditPurpose("people.person.household_moved");
defineAuditAction("people.guardian.linked");
defineAuditPurpose("people.guardian.linked");
defineAuditAction("people.guardian.unlinked");
defineAuditPurpose("people.guardian.unlinked");
defineAuditAction("people.person.created");
defineAuditPurpose("people.person.created");
defineAuditAction("people.person.read");
defineAuditPurpose("people.person.read");
defineAuditAction("people.person.listed");
defineAuditPurpose("people.person.listed");
defineAuditAction("people.person.listed_minors");
defineAuditPurpose("people.person.listed_minors");
defineAuditAction("people.person.updated");
defineAuditPurpose("people.person.updated");
defineAuditAction("people.person.status_changed");
defineAuditPurpose("people.person.status_changed");
defineAuditAction("people.permission.denied");
defineAuditPurpose("people.permission.denied");
defineAuditPurpose("people.person.manage");
defineAuditAction("people.life_event.listed");
defineAuditPurpose("people.life_event.listed");
defineAuditAction("people.life_event.created");
defineAuditPurpose("people.life_event.created");
defineAuditAction("people.life_event.updated");
defineAuditPurpose("people.life_event.updated");
defineAuditAction("people.life_event.deleted");
defineAuditPurpose("people.life_event.deleted");
defineAuditAction("people.life_event.restored");
defineAuditPurpose("people.life_event.restored");
defineAuditAction("people.life_event.purged");
defineAuditPurpose("people.life_event.purged");
defineAuditAction("people.life_event.photos_confirmed");
defineAuditPurpose("people.life_event.photos_confirmed");
defineAuditAction("people.life_event.photos_viewed");
defineAuditPurpose("people.life_event.photos_viewed");
defineAuditAction("people.person.purged");
defineAuditPurpose("people.person.purged");
defineAuditAction("people.household.purged");
defineAuditPurpose("people.household.purged");
defineAuditAction("people.household.deleted");
defineAuditPurpose("people.household.deleted");
defineAuditAction("people.household.restored");
defineAuditPurpose("people.household.restored");
defineAuditAction("people.household.status_changed");
defineAuditPurpose("people.household.status_changed");
defineAuditAction("people.household.listed_deleted");
defineAuditPurpose("people.household.listed_deleted");
defineAuditAction("people.household.emergency_contacts_read");
defineAuditPurpose("people.household.emergency_contacts_read");
defineAuditAction("people.household.emergency_contacts_updated");
defineAuditPurpose("people.household.emergency_contacts_updated");
defineAuditAction("people.person.deleted");
defineAuditPurpose("people.person.deleted");
defineAuditAction("people.person.restored");
defineAuditPurpose("people.person.restored");
defineAuditAction("people.person.listed_deleted");
defineAuditPurpose("people.person.listed_deleted");
defineAuditAction("people.minor.updated");
defineAuditPurpose("people.minor.updated");
defineAuditAction("people.minor.moved");
defineAuditPurpose("people.minor.moved");
defineAuditAction("people.minor.deleted");
defineAuditPurpose("people.minor.deleted");
defineAuditAction("people.minor.restored");
defineAuditPurpose("people.minor.restored");
defineAuditAction("people.minor.guardian_viewed");
defineAuditPurpose("people.minor.guardian_viewed");
defineAuditPurpose("people.minor.guardian_removed");
defineAuditPurpose("people.pastoral_note.access");
defineAuditAction("people.pastoral_note.listed");
defineAuditPurpose("people.pastoral_note.listed");
defineAuditAction("people.pastoral_note.created");
defineAuditPurpose("people.pastoral_note.created");
defineAuditAction("people.pastoral_note.updated");
defineAuditPurpose("people.pastoral_note.updated");
defineAuditAction("people.pastoral_note.deleted");
defineAuditPurpose("people.pastoral_note.deleted");
defineAuditAction("people.family.member_added");
defineAuditPurpose("people.family.member_added");
defineAuditAction("people.family.member_removed");
defineAuditPurpose("people.family.member_removed");

export { PeopleError } from "../domain/error.js";
export { normaliseEmail, normaliseName, normalisePhone } from "../domain/person.js";
export type { ChildView } from "../domain/child-view.js";
export { ensureCommunityKey, ensureOrganisationKey } from "../infrastructure/keys.js";
export {
  createHousehold,
  readHousehold,
  readHouseholdDetail,
  readPersonFamily,
  renameHousehold,
  type HouseholdAdultMember,
  type HouseholdChildren,
  type HouseholdChildRef,
  type HouseholdGuardianLink,
  type ReadHouseholdDetailInput,
  type ReadHouseholdDetailResult,
  type ReadHouseholdInput,
  type ReadHouseholdResult,
  type RenameHouseholdInput,
} from "../infrastructure/household.js";
export {
  listDeletedHouseholds,
  listHouseholds,
  type DeletedHouseholdListItem,
  type HouseholdListItem,
  type ListDeletedHouseholdsInput,
  type ListDeletedHouseholdsResult,
  type ListHouseholdsInput,
  type ListHouseholdsResult,
} from "../infrastructure/household-list.js";
export { createPerson, readPerson } from "../infrastructure/person.js";
// All Contacts' name search as a where clause, for a module's own list that joins app.persons.
export { nameSearchClause as personNameSearch } from "../infrastructure/list-persons.js";
export {
  updateMinor,
  type MinorClearableField,
  type MinorEditFields,
  type UpdateMinorInput,
  type UpdateMinorResult,
} from "../infrastructure/minor-update.js";
export {
  moveMinor,
  type MoveMinorInput,
  type MoveMinorResult,
} from "../infrastructure/minor-move.js";
export {
  hideMinor,
  listDeletedChildren,
  restoreMinor,
  type DeletedChildItem,
  type HideMinorInput,
  type HideMinorResult,
  type RestoreMinorInput,
  type RestoreMinorResult,
} from "../infrastructure/minor-delete.js";
export {
  setPersonStatus,
  type SetPersonStatusInput,
  type SetPersonStatusResult,
} from "../infrastructure/person-status.js";
export {
  summarisePersons,
  type SummarisePersonsInput,
  type SummarisePersonsResult,
} from "../infrastructure/person-summary.js";
export {
  updatePerson,
  type UpdatePersonChanges,
  type UpdatePersonInput,
  type UpdatePersonResult,
} from "../infrastructure/update-person.js";
export {
  listDeletedPersons,
  listPersons,
  type AdultListItem,
  type DeletedPersonListItem,
  type ListAdultsInput,
  type ListAdultsResult,
  type ListDeletedPersonsInput,
  type ListDeletedPersonsResult,
  type ListMinorsInput,
  type ListMinorsResult,
  type ListPersonsInput,
  type ListPersonsResult,
  type MinorListItem,
  type PersonListItem,
} from "../infrastructure/list-persons.js";
export {
  guardianHasMinorLink,
  guardianLinkChildIsMinor,
  hasGuardianView,
  householdHasMinor,
  lifeEventPersonIsMinor,
  personIsMinor,
} from "../infrastructure/access-facts.js";
export {
  addFamilyMemberIn,
  listFamilyIn,
  lockCallerFamilyIn,
  removeFamilyMemberIn,
  type AddFamilyMemberInput,
  type AddFamilyMemberResult,
  type CallerFamily,
  type FamilyListInput,
  type FamilyListMember,
  type FamilyListResult,
  type FamilyRemovalRefusal,
  type RemoveFamilyMemberInput,
  type RemoveFamilyMemberResult,
} from "../infrastructure/member-family.js";
// A guardian's own children (ADR 0045). Only apps/api's member routes may import these two.
export {
  listOwnChildrenIn,
  removeOwnChildIn,
  type ListOwnChildrenInput,
  type ListOwnChildrenResult,
  type OwnChild,
  type RemoveOwnChildInput,
  type RemoveOwnChildResult,
} from "../infrastructure/guardian-children.js";
export {
  decideFamilyMember,
  FAMILY_RELATIONSHIPS,
  type FamilyMemberDecision,
  type FamilyMemberFacts,
  type FamilyMemberRefusal,
  type FamilyRelationship,
} from "../domain/family-member.js";
export {
  moveAdult,
  addMinor,
  addAdult,
  type MoveAdultInput,
  type AddMinorInput,
  type AddAdultInput,
} from "../infrastructure/household-members.js";
export {
  linkGuardian,
  unlinkGuardian,
  type GuardianInput,
  type UnlinkGuardianInput,
} from "../infrastructure/guardian.js";
export {
  listPersonActivity,
  PERSON_ACTIVITY_FIELDS,
  PERSON_ACTIVITY_KINDS,
  recordPersonActivity,
  type ActivityView,
  type PersonActivityDetail,
  type PersonActivityField,
  type PersonActivityKind,
  type RecordPersonActivityInput,
} from "../infrastructure/activity.js";
export { attachTag, createTag, detachTag, listPersonTags } from "../infrastructure/tags.js";
export { openPersonFieldKeys } from "../infrastructure/person-keys.js";
// Seal and open one value of a non-person row (a group's location) under the community key, with
// the same field seal a person's fields use.
export {
  blindCommunityField,
  openCommunityField,
  sealCommunityField,
} from "../infrastructure/community-field.js";
// One open of the community keys per transaction (one KMS Decrypt): seal, open, blind, contact
// indexes and the per-submission key. findAdultByContact matches an adult by index bytes only.
export {
  openCommunityKeySession,
  type CommunityKeySession,
  type SubmissionSeal,
} from "../infrastructure/community-key-session.js";
export { findAdultByContact, type FoundAdult } from "../infrastructure/find-adult.js";
export { readRequesterFamilyIn, type RequesterFamily } from "../infrastructure/requester-family.js";
// A parishioner's sign-in reads a contact by its address index only (ADR 0039): a visible adult,
// never a hidden contact, a minor or a phone match. adultAddressInUse also sees hidden contacts.
export {
  adultAddressInUse,
  findVisibleAdultByEmail,
  findVisibleAdultById,
  type VisibleAdult,
} from "../infrastructure/find-adult-by-email.js";
// The one reader of a child's field. Only the Community Admin's View service imports it (pin 41).
export {
  openMinorField,
  type MinorLifeEventField,
  type MinorName,
  type MinorPersonField,
  type OpenMinorFieldInput,
} from "../infrastructure/minor-field.js";
export { readRosterNames, visiblePersonIds } from "../infrastructure/roster-names.js";
// The email, phone, gender and address of adults for a roster file. A minor is never read.
export {
  readRosterContacts,
  type ReadRosterContactsInput,
  type RosterContact,
} from "../infrastructure/roster-contacts.js";
// The address a broadcast is sent to: an active adult's, and nothing else of theirs.
export { readMailableAddress } from "../infrastructure/mailable-address.js";
export {
  readLinkedContacts,
  type LinkedContact,
  type ReadLinkedContactsInput,
} from "../infrastructure/linked-contacts.js";
export {
  createLifeEvent,
  listFamilyLifeEvents,
  listLifeEvents,
  updateLifeEvent,
  type CreateLifeEventInput,
  type CreateLifeEventResult,
  type FamilyLifeEventItem,
  type LifeEventItem,
  type LifeEventListing,
  type ListFamilyLifeEventsInput,
  type ListFamilyLifeEventsResult,
  type ListLifeEventsInput,
  type ListLifeEventsResult,
  type MinorLifeEventItem,
  type UpdateLifeEventInput,
  type UpdateLifeEventResult,
} from "../infrastructure/life-event.js";
export {
  hideLifeEvent,
  listDeletedLifeEvents,
  restoreLifeEvent,
  type DeletedLifeEventItem,
  type DeletedMinorLifeEventItem,
  type HideLifeEventInput,
  type HideLifeEventResult,
  type ListDeletedLifeEventsInput,
  type ListDeletedLifeEventsResult,
  type RestoreLifeEventInput,
  type RestoreLifeEventResult,
} from "../infrastructure/life-event-delete.js";
export {
  LIFE_EVENT_PHOTO_LIMIT,
  addLifeEventPhotos,
  linkLifeEventPhotos,
  prepareLifeEventPhotos,
  purgeRemovedLifeEventPhotos,
  readLifeEventPhotoFiles,
  type LifeEventCover,
  type LifeEventPhotoFiles,
  type LifeEventPhotoLog,
  type LifeEventPhotos,
  type PrepareLifeEventPhotosInput,
} from "../infrastructure/life-event-photos.js";
export { purgeDeletedLifeEvents } from "../infrastructure/life-event-purge.js";
export { purgeDeletedPersons } from "../infrastructure/purge.js";
export { purgeDeletedHouseholds } from "../infrastructure/household-purge.js";
export {
  hidePerson,
  lockPersonForDelete,
  restorePerson,
  type HidePersonInput,
  type HidePersonResult,
  type LockPersonForDeleteInput,
  type LockPersonForDeleteResult,
  type RestorePersonInput,
  type RestorePersonResult,
} from "../infrastructure/person-delete.js";
export {
  hideHousehold,
  restoreHousehold,
  type HideHouseholdInput,
  type HideHouseholdResult,
  type RestoreHouseholdInput,
  type RestoreHouseholdResult,
} from "../infrastructure/household-delete.js";
export {
  setHouseholdStatus,
  type HouseholdStatus,
  type SetHouseholdStatusInput,
  type SetHouseholdStatusResult,
} from "../infrastructure/household-status.js";
export {
  EMERGENCY_CONTACT_RELATIONSHIPS,
  MAX_EMERGENCY_CONTACTS,
  type EmergencyContact,
  type EmergencyContactRelationship,
} from "../domain/emergency-contact.js";
export {
  readEmergencyContacts,
  saveEmergencyContacts,
  type ReadEmergencyContactsInput,
  type ReadEmergencyContactsResult,
  type SaveEmergencyContactsInput,
  type SaveEmergencyContactsResult,
} from "../infrastructure/emergency-contacts.js";
export {
  createPastoralNote,
  deletePastoralNote,
  listPastoralNotes,
  updatePastoralNote,
  type CreatePastoralNoteInput,
  type DeletePastoralNoteInput,
  type ListPastoralNotesInput,
  type ListPastoralNotesResult,
  type PastoralNote,
  type PastoralNoteOwner,
  type UpdatePastoralNoteInput,
} from "../infrastructure/pastoral-notes.js";
export {
  PASTORAL_NOTE_LIMIT,
  PASTORAL_NOTE_MAX,
  PASTORAL_NOTE_PAGE_SIZE,
} from "../domain/pastoral-note.js";
