import { z } from "zod";

import { address, email, personGender, phone } from "./people.js";

const slug = z.string().min(1);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const name = z.string().trim().min(1).max(100);
const cursor = z.string().min(1).max(1024);
const dateOfBirth = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const guardianRightsInput = z
  .object({
    consent: z.boolean(),
    pickup: z.boolean(),
    view: z.boolean(),
    manage: z.boolean(),
  })
  .strict()
  .refine(
    (val) =>
      val.consent === true || val.pickup === true || val.view === true || val.manage === true,
    { message: "At least one right must be true" },
  );

export const HOUSEHOLD_STATUSES = ["active", "inactive"] as const;
export type HouseholdStatus = (typeof HOUSEHOLD_STATUSES)[number];
export const householdStatus = z.enum(HOUSEHOLD_STATUSES);

export const listHouseholdStatus = z.enum([...HOUSEHOLD_STATUSES, "deleted"]);
export type ListHouseholdStatus = z.infer<typeof listHouseholdStatus>;

export const EMERGENCY_CONTACT_RELATIONSHIPS = [
  "spouse",
  "grandparent",
  "relative",
  "neighbour",
  "friend",
  "carer",
  "other",
] as const;
export type EmergencyContactRelationship = (typeof EMERGENCY_CONTACT_RELATIONSHIPS)[number];
export const emergencyContactRelationship = z.enum(EMERGENCY_CONTACT_RELATIONSHIPS);

export const MAX_EMERGENCY_CONTACTS = 5;

export const emergencyContactInput = z
  .object({
    name: name,
    phone: phone,
    relationship: emergencyContactRelationship.nullable().optional(),
  })
  .strict();
export type EmergencyContactInput = z.infer<typeof emergencyContactInput>;

export const emergencyContactResponseItem = z
  .object({
    name: name,
    phone: phone,
    relationship: emergencyContactRelationship.nullable(),
  })
  .strict();
export type EmergencyContactResponseItem = z.infer<typeof emergencyContactResponseItem>;

export const listHouseholdsBody = z
  .object({
    communitySlug: slug,
    cursor: cursor.optional(),
    limit: z.number().int().min(1).max(25).optional(),
    status: listHouseholdStatus.optional(),
  })
  .strict();

export const readHouseholdBody = z
  .object({
    communitySlug: slug,
    householdId: uuid,
  })
  .strict();

export const createHouseholdBody = z
  .object({
    communitySlug: slug,
    label: name.nullable().optional(),
  })
  .strict();

export const renameHouseholdBody = z
  .object({
    communitySlug: slug,
    householdId: uuid,
    version: z.number().int().positive(),
    label: name.nullable(),
  })
  .strict();

export const moveAdultBody = z
  .object({
    communitySlug: slug,
    householdId: uuid.nullable(),
    personId: uuid,
    version: z.number().int().positive(),
  })
  .strict();

export const addMinorBody = z
  .object({
    communitySlug: slug,
    householdId: uuid,
    givenName: name,
    familyName: name,
    dateOfBirth: dateOfBirth,
    guardianId: uuid,
    rights: guardianRightsInput.optional(),
  })
  .strict();

export const addAdultBody = z
  .object({
    communitySlug: slug,
    householdId: uuid,
    givenName: name,
    familyName: name,
    email: email.nullable().optional(),
    phone: phone.nullable().optional(),
    dateOfBirth: dateOfBirth.nullable().optional(),
  })
  .strict();

export const linkGuardianBody = z
  .object({
    communitySlug: slug,
    householdId: uuid,
    guardianId: uuid,
    childId: uuid,
    rights: guardianRightsInput.optional(),
  })
  .strict();

export const unlinkGuardianBody = z
  .object({
    communitySlug: slug,
    householdId: uuid,
    linkId: uuid,
  })
  .strict();

export type GuardianRightsInput = z.infer<typeof guardianRightsInput>;
export type ListHouseholdsBody = z.infer<typeof listHouseholdsBody>;
export type ReadHouseholdBody = z.infer<typeof readHouseholdBody>;
export type CreateHouseholdBody = z.infer<typeof createHouseholdBody>;
export type RenameHouseholdBody = z.infer<typeof renameHouseholdBody>;
export type MoveAdultBody = z.infer<typeof moveAdultBody>;
export type AddMinorBody = z.infer<typeof addMinorBody>;
export type AddAdultBody = z.infer<typeof addAdultBody>;
export type LinkGuardianBody = z.infer<typeof linkGuardianBody>;
export type UnlinkGuardianBody = z.infer<typeof unlinkGuardianBody>;

// Edit, move, delete and restore a child (family records, children). Every body takes the child's
// id and version in the body, never in the URL. A stale version answers version_conflict.

// The fields an edit may set. A blank field keeps its value (spec, Edit).
export const MINOR_EDIT_FIELDS = [
  "givenName",
  "familyName",
  "dateOfBirth",
  "gender",
  "address",
  "email",
  "phone",
] as const;

// Only these four can be cleared on purpose. A name and a date of birth cannot.
export const MINOR_CLEARABLE_FIELDS = ["email", "phone", "gender", "address"] as const;
export type MinorClearableField = (typeof MINOR_CLEARABLE_FIELDS)[number];

export const updateMinorBody = z
  .object({
    communitySlug: slug,
    personId: uuid,
    version: z.number().int().positive(),
    givenName: name.optional(),
    familyName: name.optional(),
    dateOfBirth: dateOfBirth.optional(),
    gender: personGender.optional(),
    address: address.optional(),
    email: email.optional(),
    phone: phone.optional(),
    clear: z.array(z.enum(MINOR_CLEARABLE_FIELDS)).optional(),
  })
  .strict()
  .refine(
    (body) =>
      MINOR_EDIT_FIELDS.some((field) => body[field] !== undefined) ||
      (body.clear !== undefined && body.clear.length > 0),
    { message: "An edit needs at least one field or a clear" },
  )
  .refine((body) => new Set(body.clear ?? []).size === (body.clear ?? []).length, {
    message: "Each field may be cleared once",
  })
  .refine((body) => (body.clear ?? []).every((field) => body[field] === undefined), {
    message: "A field cannot be set and cleared in the same save",
  });
export type UpdateMinorBody = z.infer<typeof updateMinorBody>;

export const moveMinorBody = z
  .object({
    communitySlug: slug,
    personId: uuid,
    version: z.number().int().positive(),
    targetHouseholdId: uuid,
    guardianId: uuid,
  })
  .strict();
export type MoveMinorBody = z.infer<typeof moveMinorBody>;

export const deleteMinorBody = z
  .object({
    communitySlug: slug,
    personId: uuid,
    version: z.number().int().positive(),
  })
  .strict();
export type DeleteMinorBody = z.infer<typeof deleteMinorBody>;

export const restoreMinorBody = z
  .object({
    communitySlug: slug,
    personId: uuid,
    version: z.number().int().positive(),
  })
  .strict();
export type RestoreMinorBody = z.infer<typeof restoreMinorBody>;

// The four child routes answer these codes as a JSON body. The add-minor and link routes keep their
// empty-body mapping, and householdErrorBody is unchanged.
export const MINOR_WRITE_ERROR_CODES = [
  "same_household",
  "invalid_guardian",
  "invalid_date",
  "label_contains_child_name",
  "duplicate_contact",
  "version_conflict",
] as const;
export type MinorWriteErrorCode = (typeof MINOR_WRITE_ERROR_CODES)[number];

export const minorWriteErrorBody = z
  .object({
    code: z.enum(MINOR_WRITE_ERROR_CODES),
  })
  .strict();
export type MinorWriteErrorBody = z.infer<typeof minorWriteErrorBody>;

export const householdStatusBody = z
  .object({
    communitySlug: slug,
    householdId: uuid,
    version: z.number().int().positive(),
    status: householdStatus,
  })
  .strict();
export type HouseholdStatusBody = z.infer<typeof householdStatusBody>;

export const householdStatusResponse = z
  .object({
    householdId: uuid,
    version: z.number().int().positive(),
    status: householdStatus,
  })
  .strict();
export type HouseholdStatusResponse = z.infer<typeof householdStatusResponse>;

export const householdDeleteBody = z
  .object({
    communitySlug: slug,
    householdId: uuid,
    version: z.number().int().positive(),
  })
  .strict();
export type HouseholdDeleteBody = z.infer<typeof householdDeleteBody>;

export const householdDeleteResponse = z
  .object({
    householdId: uuid,
    version: z.number().int().positive(),
    purgeAfter: z.string().datetime({ offset: true }),
  })
  .strict();
export type HouseholdDeleteResponse = z.infer<typeof householdDeleteResponse>;

export const householdRestoreBody = z
  .object({
    communitySlug: slug,
    householdId: uuid,
    version: z.number().int().positive(),
  })
  .strict();
export type HouseholdRestoreBody = z.infer<typeof householdRestoreBody>;

export const householdRestoreResponse = z
  .object({
    householdId: uuid,
    version: z.number().int().positive(),
  })
  .strict();
export type HouseholdRestoreResponse = z.infer<typeof householdRestoreResponse>;

export const readEmergencyContactsBody = z
  .object({
    communitySlug: slug,
    householdId: uuid,
  })
  .strict();
export type ReadEmergencyContactsBody = z.infer<typeof readEmergencyContactsBody>;

export const readEmergencyContactsResponse = z
  .object({
    householdId: uuid,
    version: z.number().int().positive(),
    contacts: z.array(emergencyContactResponseItem).max(MAX_EMERGENCY_CONTACTS),
  })
  .strict();
export type ReadEmergencyContactsResponse = z.infer<typeof readEmergencyContactsResponse>;

export const saveEmergencyContactsBody = z
  .object({
    communitySlug: slug,
    householdId: uuid,
    version: z.number().int().positive(),
    contacts: z.array(emergencyContactInput).max(MAX_EMERGENCY_CONTACTS),
  })
  .strict();
export type SaveEmergencyContactsBody = z.infer<typeof saveEmergencyContactsBody>;

export const saveEmergencyContactsResponse = z
  .object({
    householdId: uuid,
    version: z.number().int().positive(),
  })
  .strict();
export type SaveEmergencyContactsResponse = z.infer<typeof saveEmergencyContactsResponse>;

export const deletedHouseholdListItem = z
  .object({
    householdId: uuid,
    label: name.nullable(),
    adultCount: z.number().int().min(0),
    version: z.number().int().positive(),
    deletedAt: z.string().datetime({ offset: true }),
    purgeAfter: z.string().datetime({ offset: true }),
  })
  .strict();
export type DeletedHouseholdListItem = z.infer<typeof deletedHouseholdListItem>;

export const deletedHouseholdsListResponse = z
  .object({
    items: z.array(deletedHouseholdListItem),
    nextCursor: cursor.nullable(),
  })
  .strict();
export type DeletedHouseholdsListResponse = z.infer<typeof deletedHouseholdsListResponse>;

export const HOUSEHOLD_ERROR_CODES = [
  "household_has_children",
  "duplicate_deleted",
  // 422 from rename and add-minor: the family's label holds a child's given name.
  "label_contains_child_name",
] as const;
export type HouseholdErrorCode = (typeof HOUSEHOLD_ERROR_CODES)[number];

export const householdErrorBody = z
  .object({
    code: z.enum(HOUSEHOLD_ERROR_CODES),
  })
  .strict();
export type HouseholdErrorBody = z.infer<typeof householdErrorBody>;

export const householdListItem = z
  .object({
    householdId: uuid,
    version: z.number().int().positive(),
    label: name.nullable(),
    adultCount: z.number().int().min(0),
    status: householdStatus,
    // Sent only to a caller holding people.restricted.read. A child's events are never counted.
    lifeEventCount: z.number().int().min(0).optional(),
  })
  .strict();
export type HouseholdListItem = z.infer<typeof householdListItem>;

export const listHouseholdsResponse = z
  .object({
    items: z.array(householdListItem),
    nextCursor: cursor.nullable(),
  })
  .strict();
export type ListHouseholdsResponse = z.infer<typeof listHouseholdsResponse>;

export const householdAdultMember = z
  .object({
    // The same id as personId.
    id: uuid,
    personId: uuid,
    givenName: name,
    familyName: name,
    version: z.number().int().positive(),
  })
  .strict();
export type HouseholdAdultMember = z.infer<typeof householdAdultMember>;

// A child as the household read shows one: an id and the display label "Child n", and nothing
// else. A child's name, date of birth, email and phone are read one field at a time through the
// Community Admin's View (ADR 0017).
// `version` is optional here so that a read answer without it still parses; the household read
// adds it per child, and a child's name is never one of these fields.
export const householdChildRef = z
  .object({
    personId: uuid,
    label: z.string().min(1).max(40),
    version: z.number().int().positive().optional(),
  })
  .strict();
export type HouseholdChildRef = z.infer<typeof householdChildRef>;

// How many children a family has, for everyone who may see the family. A Community Admin also gets
// each child as an id and a label.
export const householdChildren = z
  .object({
    childCount: z.number().int().min(0),
    children: z.array(householdChildRef).optional(),
  })
  .strict();
export type HouseholdChildren = z.infer<typeof householdChildren>;

export const householdGuardianRights = z
  .object({
    consent: z.boolean(),
    pickup: z.boolean(),
    view: z.boolean(),
    manage: z.boolean(),
  })
  .strict();
export type HouseholdGuardianRights = z.infer<typeof householdGuardianRights>;

export const householdGuardianLink = z
  .object({
    linkId: uuid,
    // The same id as linkId.
    id: uuid,
    guardianId: uuid,
    childId: uuid,
    // Present only for a Community Admin: the child as an id and a label.
    child: householdChildRef.optional(),
    // Present only for a Community Admin who may read the family's own label, and only for a link
    // to a child who lives in another family that has one: that family's label (an adult-level
    // field). It sits here, not in `child`, which stays an id and a label.
    childFamilyLabel: name.optional(),
    rights: householdGuardianRights,
  })
  .strict();
export type HouseholdGuardianLink = z.infer<typeof householdGuardianLink>;

// A child who is hidden (deleted, inside the 720 hours before the purge). Only a Community Admin is
// sent this list. It carries ids, a version and two dates: never a name, a label or any other field.
export const deletedChildListItem = z
  .object({
    personId: uuid,
    version: z.number().int().positive(),
    deletedAt: z.string().datetime({ offset: true }),
    purgeAfter: z.string().datetime({ offset: true }),
  })
  .strict();
export type DeletedChildListItem = z.infer<typeof deletedChildListItem>;

export const readHouseholdResponse = z
  .object({
    householdId: uuid,
    version: z.number().int().positive(),
    status: householdStatus,
    label: name.nullable(),
    adults: z.array(householdAdultMember),
    minors: householdChildren,
    guardians: z.array(householdGuardianLink),
    deletedChildren: z.array(deletedChildListItem).optional(),
  })
  .strict();
export type ReadHouseholdResponse = z.infer<typeof readHouseholdResponse>;

export type CreateHouseholdResponse = {
  householdId: string;
  version: number;
};

export type RenameHouseholdResponse = {
  version: number;
};

export type MoveAdultResponse = {
  version: number;
};

export type AddMinorResponse = {
  personId: string;
  linkId: string;
};

export type LinkGuardianResponse = {
  linkId: string;
};

export type UnlinkGuardianResponse = Record<string, never>;
