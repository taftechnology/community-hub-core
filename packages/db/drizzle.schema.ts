import { accessTables, rememberPersonKey } from "../../modules/core/access/db/schema.js";
import { billingTables } from "../../modules/core/billing/db/schema.js";
import {
  entitlementTables,
  rememberPlatformTables,
} from "../../modules/core/entitlements/db/schema.js";
import { filesTables } from "../../modules/core/files/db/schema.js";
import { identityTables } from "../../modules/core/identity/db/schema.js";
import { lifeEventPhotoTables, peopleTables } from "../../modules/core/people/db/schema.js";
import { platformTables } from "../../modules/core/tenancy/db/schema.js";
import { usageTables } from "../../modules/core/usage/db/schema.js";
import { communicationsTables } from "../../modules/features/communications/db/schema.js";
import { commerceTables } from "../../modules/features/commerce/db/schema.js";
import { websiteTables } from "../../modules/features/website/db/schema.js";
import { communityInfoTables } from "../../modules/features/community-info/db/schema.js";
import { engagementTables } from "../../modules/features/engagement/db/schema.js";
import { formsTables } from "../../modules/features/forms/db/schema.js";
import { givingTables } from "../../modules/features/giving/db/schema.js";
import { groupsTables } from "../../modules/features/groups/db/schema.js";
import { membershipTables } from "../../modules/features/membership/db/schema.js";
import { mobileHomeTables } from "../../modules/features/mobile-home/db/schema.js";
import { recordsTables } from "../../modules/features/records/db/schema.js";
import { supportTables } from "../../modules/features/support/db/schema.js";
import { volunteersTables } from "../../modules/features/volunteers/db/schema.js";
import { blindIndexColumn, encryptedColumn } from "./src/columns.js";
import { app as appNamespace, identity, platform } from "./src/namespaces.js";

export { auditEvents, app, identity, platform, outbox } from "./src/schema.js";

const platformRows = platformTables(platform);

export const organisations = platformRows.organisations;
export const communities = platformRows.communities;
export const communityTypes = platformRows.communityTypes;
export const communitySuspensionEvents = platformRows.communitySuspensionEvents;
export const givingAccounts = platformRows.givingAccounts;
export const givingReceiptDefault = platformRows.givingReceiptDefault;
export const mobileApps = platformRows.mobileApps;
export const appListings = platformRows.appListings;
export const websiteTemplates = platformRows.websiteTemplates;
export const websiteTemplatePieces = platformRows.websiteTemplatePieces;

rememberPlatformTables({
  organisationId: organisations.id,
  communityId: communities.id,
});
const entitlementRows = entitlementTables(platform);

export const plans = entitlementRows.plans;
export const planEntitlements = entitlementRows.planEntitlements;
export const addOns = entitlementRows.addOns;
export const addOnEntitlements = entitlementRows.addOnEntitlements;
export const organisationPlans = entitlementRows.organisationPlans;
export const organisationAddOns = entitlementRows.organisationAddOns;
export const communityAllocations = entitlementRows.communityAllocations;
export const communityToggles = entitlementRows.communityToggles;
export const entitlementOverrides = entitlementRows.entitlementOverrides;
export const featureFlags = entitlementRows.featureFlags;

const billingRows = billingTables(platform, { organisationId: organisations.id });

export const billingAccounts = billingRows.billingAccounts;
export const billingSettings = billingRows.billingSettings;
export const billingStripeEvents = billingRows.billingStripeEvents;
export const planPrices = billingRows.planPrices;
export const stripeProducts = billingRows.stripeProducts;
export const specialPrices = billingRows.specialPrices;
export const priceMoves = billingRows.priceMoves;
export const priceMoveRuns = billingRows.priceMoveRuns;

const identityRows = identityTables(identity);

export const identityUsers = identityRows.users;
export const identityKeys = identityRows.identityKeys;
export const otpChallenges = identityRows.otpChallenges;
export const passkeyCredentials = identityRows.passkeyCredentials;
export const passkeyChallenges = identityRows.passkeyChallenges;
export const identitySessions = identityRows.sessions;
export const operatorGrants = identityRows.operatorGrants;
export const operatorEvents = identityRows.operatorEvents;
export const invitationEmails = identityRows.invitationEmails;
export const totpCredentials = identityRows.totpCredentials;
export const backupCodes = identityRows.backupCodes;
export const secondFactorEvents = identityRows.secondFactorEvents;
export const supportResetRecords = identityRows.supportResetRecords;
export const setupCodes = identityRows.setupCodes;
export const supportHandoffs = identityRows.supportHandoffs;
export const sessionEvents = identityRows.sessionEvents;
export const emailChanges = identityRows.emailChanges;
export const reviewAccounts = identityRows.reviewAccounts;

const peopleRows = peopleTables(appNamespace, { encryptedColumn, blindIndexColumn });

export const organisationKeys = peopleRows.organisationKeys;
export const communityKeys = peopleRows.communityKeys;
export const householdKeys = peopleRows.householdKeys;
export const households = peopleRows.households;
export const persons = peopleRows.persons;
export const guardianLinks = peopleRows.guardianLinks;
export const personTags = peopleRows.personTags;
export const personTagLinks = peopleRows.personTagLinks;
export const personActivity = peopleRows.personActivity;
export const lifeEvents = peopleRows.lifeEvents;
export const pastoralNotes = peopleRows.pastoralNotes;

rememberPersonKey(persons);
const accessRows = accessTables(appNamespace);

export const organisationRoleGrants = accessRows.organisationRoleGrants;
export const communityRoleGrants = accessRows.communityRoleGrants;
export const customRoles = accessRows.customRoles;
export const customRolePermissions = accessRows.customRolePermissions;
export const userLinks = accessRows.userLinks;
export const organisationMembers = accessRows.organisationMembers;
export const invitations = accessRows.invitations;

const usageRows = usageTables(appNamespace);

export const usageFactsDaily = usageRows.usageFactsDaily;

const groupRows = groupsTables(appNamespace, { persons, encryptedColumn });

export const groups = groupRows.groups;
export const groupMembers = groupRows.groupMembers;

const fileRows = filesTables(appNamespace);

export const files = fileRows.files;
export const publicFileRemovals = fileRows.publicFileRemovals;

export const lifeEventPhotos = lifeEventPhotoTables(appNamespace, {
  lifeEvents,
  files,
}).lifeEventPhotos;

const engagementRows = engagementTables(appNamespace, { files, persons });

export const serviceTimes = engagementRows.serviceTimes;
export const bulletins = engagementRows.bulletins;
export const notices = engagementRows.notices;
export const events = engagementRows.events;
export const eventRsvps = engagementRows.eventRsvps;
export const eventPictures = engagementRows.eventPictures;

const supportRows = supportTables(appNamespace, { encryptedColumn });

export const supportRequests = supportRows.supportRequests;
export const supportRequestMessages = supportRows.supportRequestMessages;

const givingRows = givingTables(appNamespace, { encryptedColumn, blindIndexColumn });

export const givingCampaigns = givingRows.givingCampaigns;
export const payments = givingRows.payments;
export const paymentRefunds = givingRows.paymentRefunds;
export const paymentEvents = givingRows.paymentEvents;
export const givingRecurring = givingRows.givingRecurring;
export const donations = givingRows.donations;
export const givingReceipts = givingRows.givingReceipts;
export const givingSettings = givingRows.givingSettings;
export const givingRateLimits = givingRows.givingRateLimits;

const formsRows = formsTables(appNamespace, { persons, files });

export const forms = formsRows.forms;
export const formVersions = formsRows.formVersions;
export const formSubmissions = formsRows.formSubmissions;
export const formSubmissionKeys = formsRows.formSubmissionKeys;
export const formSubmissionFiles = formsRows.formSubmissionFiles;
export const formRecipients = formsRows.formRecipients;
export const publicSiteOrigins = formsRows.publicSiteOrigins;
export const publicRateLimits = formsRows.publicRateLimits;

const communityInfoRows = communityInfoTables(appNamespace, { files });

export const communityProfiles = communityInfoRows.communityProfiles;

const mobileHomeRows = mobileHomeTables(appNamespace, { files });

export const mobileHome = mobileHomeRows.mobileHome;
export const mobileHomePosts = mobileHomeRows.mobileHomePosts;

const recordsRows = recordsTables(appNamespace, { persons, files });

export const certificateRequests = recordsRows.certificateRequests;
export const certificateRequestKeys = recordsRows.certificateRequestKeys;
export const records = recordsRows.records;
export const recordDocuments = recordsRows.recordDocuments;

const volunteersRows = volunteersTables(appNamespace, { persons, files });

export const volunteers = volunteersRows.volunteers;
export const volunteerChecks = volunteersRows.volunteerChecks;
export const volunteerDocuments = volunteersRows.volunteerDocuments;

const membershipRows = membershipTables(appNamespace, { persons, payments, encryptedColumn });

export const membershipPlans = membershipRows.membershipPlans;
export const memberships = membershipRows.memberships;
export const membershipTerms = membershipRows.membershipTerms;
export const membershipEmails = membershipRows.membershipEmails;
export const membershipSettings = membershipRows.membershipSettings;
export const membershipSubscriptions = membershipRows.membershipSubscriptions;
export const membershipPayments = membershipRows.membershipPayments;

const commerceRows = commerceTables(appNamespace, {
  persons,
  files,
  payments,
  encryptedColumn,
  blindIndexColumn,
});

export const shopCategories = commerceRows.shopCategories;
export const shopProducts = commerceRows.shopProducts;
export const shopProductPictures = commerceRows.shopProductPictures;
export const shopSettings = commerceRows.shopSettings;
export const shopOrders = commerceRows.shopOrders;
export const shopOrderItems = commerceRows.shopOrderItems;
export const shopOrderChanges = commerceRows.shopOrderChanges;
export const shopOrderAlerts = commerceRows.shopOrderAlerts;

const communicationsRows = communicationsTables(appNamespace, {
  encryptedColumn,
  blindIndexColumn,
});

export const broadcasts = communicationsRows.broadcasts;
export const broadcastRecipients = communicationsRows.broadcastRecipients;
export const emailUnsubscribes = communicationsRows.emailUnsubscribes;
export const announcements = communicationsRows.announcements;
export const newsletterSignUps = communicationsRows.newsletterSignUps;
export const pushDevices = communicationsRows.pushDevices;
export const pushRecipients = communicationsRows.pushRecipients;

export const websites = websiteTables(appNamespace).websites;
