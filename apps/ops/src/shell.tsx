import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  createHashRouter,
  Link,
  Navigate,
  Outlet,
  RouterProvider,
  useLocation,
  useParams,
} from "react-router";
import {
  ClipboardList,
  CircleHelp,
  Columns3,
  Folder,
  KeyRound,
  LayoutTemplate,
  Lock,
  LogOut,
  Menu,
  Receipt,
  Shield,
  Smartphone,
  Tag,
} from "lucide-react";
import {
  Alert,
  AppShell,
  AppSidebar,
  Button,
  Drawer,
  StatusBadge,
  type SidebarItem,
} from "@community-hub/ui";

import { createApi } from "./api.js";
import {
  AuthProvider,
  useAuthState,
  type AuthContextValue,
  type AuthStatus,
  type BillingCaps,
  type CommunityCaps,
  type OperatorCaps,
} from "./auth-state.js";
import type { OpsDeps } from "./deps.js";
import {
  AUDIT_HEADING,
  CHECKING_SESSION_MESSAGE,
  COMMUNITY_TYPES_HEADING,
  GENERIC_ERROR_MESSAGE,
  MENU_BUTTON_LABEL,
  APPS_NAV_LABEL,
  NAV_DIRECTORY_LABEL,
  OPERATORS_HEADING,
  OPERATORS_ROLE_NAMES,
  ROLE_BADGE_PREFIX,
  GIVING_RECEIPT_NAV_LABEL,
  PRICES_HEADING,
  RESET_HEADING,
  SESSION_ENDED_MESSAGE,
  SIDEBAR_LABEL,
  SIDEBAR_SITE_TITLE,
  SIGNED_OUT_SITE_TITLE,
  SUPPORT_NAV_LABEL,
  SETUP_HEADING,
  TEMPLATES_HEADING,
  SIGN_OUT_BUTTON_LABEL,
  SIGN_OUT_NETWORK_ERROR_MESSAGE,
  TRY_AGAIN_BUTTON_LABEL,
  UNSUPPORTED_BROWSER_MESSAGE,
} from "./messages.js";
import { createSessionClient } from "./session.js";
import { SignIn } from "./sign-in.js";
import { Enrol } from "./enrol.js";
import { Directory } from "./directory.js";
import { SecondFactorReset } from "./second-factor-reset.js";
import { SetupCode } from "./setup-code.js";
import { NewCommunity } from "./new-community.js";
import { Organisation } from "./organisation.js";
import { CommunityTypes } from "./community-types.js";
import { MobileApp } from "./mobile-app.js";
import { MobileApps, NewApp } from "./mobile-apps.js";
import { Operators } from "./operators.js";
import { Audit } from "./audit.js";
import { GivingReceiptWording } from "./giving-receipt-wording.js";
import { PlansAndPrices } from "./plans-and-prices.js";
import { SupportInbox } from "./support-inbox.js";
import { SupportRequest } from "./support-request.js";
import { WebsiteTemplates } from "./website-templates.js";
import { PageTitleProvider } from "./page-title.js";

function DirectoryRoute() {
  const { status } = useAuthState();

  if (status === "signed-out") {
    return <Navigate to="/sign-in" replace />;
  }

  return <Directory />;
}

// The reset permission. The server's answer to `GET /v1/ops/me` lists the operator's platform
// roles; the reset belongs to `platform_security` only (the API maps that role to this permission).
// A list of permission keys is read as well. Anything else grants nothing.
const RESET_PERMISSION = "ops.second_factor.reset";
const RESET_ROLE = "platform_security";

// Issuing a set-up code belongs to `platform_security` as well, under its own permission.
const SETUP_CODE_PERMISSION = "ops.second_factor.setup_code";

function grants(body: unknown, role: string, permission: string): boolean {
  if (typeof body !== "object" || body === null) {
    return false;
  }
  const { roles, roleKeys } = body as { roles?: unknown; roleKeys?: unknown };
  return (
    (Array.isArray(roles) && roles.includes(role)) ||
    (Array.isArray(roleKeys) && roleKeys.includes(permission))
  );
}

function grantsReset(body: unknown): boolean {
  return grants(body, RESET_ROLE, RESET_PERMISSION);
}

function grantsSetupCode(body: unknown): boolean {
  return grants(body, RESET_ROLE, SETUP_CODE_PERMISSION);
}

// The community permissions. `GET /v1/ops/me` lists the operator's platform roles, and every write
// below belongs to `platform_admin` alone. A list of permission keys is read as well.
const ADMIN_ROLE = "platform_admin";

function communityCapsFrom(body: unknown): CommunityCaps {
  return {
    create: grants(body, ADMIN_ROLE, "ops.communities.create"),
    edit: grants(body, ADMIN_ROLE, "ops.communities.edit"),
    manageTypes: grants(body, ADMIN_ROLE, "ops.community_types.manage"),
    lifecycle: grants(body, ADMIN_ROLE, "ops.communities.lifecycle"),
  };
}

// Seeing, granting and revoking operators belong to `platform_admin` and `platform_security`;
// recovering one belongs to `platform_security` alone.
const SECURITY_ROLE = "platform_security";
const SUPPORT_ROLE = "platform_support";

function operatorCapsFrom(body: unknown): OperatorCaps {
  const either = (permission: string) =>
    grants(body, ADMIN_ROLE, permission) || grants(body, SECURITY_ROLE, permission);
  return {
    view: either("ops.operators.view"),
    manage: either("ops.operators.manage"),
    recover: grants(body, SECURITY_ROLE, "ops.operators.recover"),
    audit: either("ops.audit.view") || grants(body, SUPPORT_ROLE, "ops.audit.view"),
  };
}

const NO_OPERATOR_CAPS: OperatorCaps = {
  view: false,
  manage: false,
  recover: false,
  audit: false,
};

// Seeing prices, GST settings and an organisation's billing belongs to `platform_admin` and
// `platform_support`; changing any of it belongs to `platform_admin` alone.
function billingCapsFrom(body: unknown): BillingCaps {
  return {
    view:
      grants(body, ADMIN_ROLE, "ops.billing.view") ||
      grants(body, SUPPORT_ROLE, "ops.billing.view"),
    edit: grants(body, ADMIN_ROLE, "ops.billing.edit"),
  };
}

const NO_BILLING: BillingCaps = { view: false, edit: false };

// Giving: the default receipt wording is read by `platform_admin` and `platform_support`, and
// changed, like the Stripe-emails step, by `platform_admin` alone.
type GivingCaps = { viewReceipt: boolean; editReceipt: boolean; stripeEmailsOff: boolean };

const NO_GIVING: GivingCaps = { viewReceipt: false, editReceipt: false, stripeEmailsOff: false };

function givingCapsFrom(body: unknown): GivingCaps {
  return {
    viewReceipt:
      grants(body, ADMIN_ROLE, "ops.giving.receipt_default.view") ||
      grants(body, SUPPORT_ROLE, "ops.giving.receipt_default.view"),
    editReceipt: grants(body, ADMIN_ROLE, "ops.giving.receipt_default.edit"),
    stripeEmailsOff: grants(body, ADMIN_ROLE, "ops.giving.stripe_emails_off"),
  };
}

// Modules per community: the Modules panel is read by `platform_admin` and `platform_support` and
// changed by `platform_admin` alone.
type ModulesCaps = { view: boolean; edit: boolean };

const NO_MODULES: ModulesCaps = { view: false, edit: false };

function modulesCapsFrom(body: unknown): ModulesCaps {
  return {
    view:
      grants(body, ADMIN_ROLE, "ops.entitlements.view") ||
      grants(body, SUPPORT_ROLE, "ops.entitlements.view"),
    edit: grants(body, ADMIN_ROLE, "ops.entitlements.manage"),
  };
}

// The App Registry: apps and listings are read by `platform_admin` and `platform_support`, and
// changed by `platform_admin` alone.
type AppsCaps = { view: boolean; manage: boolean };

const NO_APPS: AppsCaps = { view: false, manage: false };

function appsCapsFrom(body: unknown): AppsCaps {
  return {
    view: grants(body, ADMIN_ROLE, "ops.apps.view") || grants(body, SUPPORT_ROLE, "ops.apps.view"),
    manage: grants(body, ADMIN_ROLE, "ops.apps.manage"),
  };
}

// Opening a community's admin as support is held by all three platform roles.
function canOpenAdminFrom(body: unknown): boolean {
  return (
    grants(body, ADMIN_ROLE, "ops.admin_sessions.open") ||
    grants(body, SUPPORT_ROLE, "ops.admin_sessions.open") ||
    grants(body, SECURITY_ROLE, "ops.admin_sessions.open")
  );
}

// Support requests belong to `platform_admin` and `platform_support`, and only while the switch is
// on: `GET /v1/ops/me` carries `supportRequests`, and anything but `true` hides them.
function canViewSupportFrom(body: unknown): boolean {
  const switchedOn =
    typeof body === "object" &&
    body !== null &&
    (body as { supportRequests?: unknown }).supportRequests === true;
  return (
    switchedOn &&
    (grants(body, ADMIN_ROLE, "ops.support.view") || grants(body, SUPPORT_ROLE, "ops.support.view"))
  );
}

// The operator's platform roles, as `GET /v1/ops/me` lists them. Anything that is not a list of
// strings reads as no roles.
function rolesFrom(body: unknown): string[] {
  if (typeof body !== "object" || body === null) {
    return [];
  }
  const { roles } = body as { roles?: unknown };
  return Array.isArray(roles) ? roles.filter((r): r is string => typeof r === "string") : [];
}

const ROLE_ORDER = ["platform_admin", "platform_support", "platform_security"];

// The roles in the header badge, in one fixed order. The first is named in full and the rest drop the
// shared "Platform" word: "Platform admin, support, security". One role shows its full name.
function roleNames(roles: readonly string[]): string {
  const known = ROLE_ORDER.filter((role) => roles.includes(role));
  const unknown = roles.filter((role) => !ROLE_ORDER.includes(role));
  return [...known, ...unknown]
    .map((role, index) => {
      const name = OPERATORS_ROLE_NAMES[role] ?? role;
      return index > 0 && name.startsWith(ROLE_BADGE_PREFIX)
        ? name.slice(ROLE_BADGE_PREFIX.length)
        : name;
    })
    .join(", ");
}

// The item that is current for a path: a screen reached from a list keeps that list's item.
function activeIdFor(pathname: string): string | undefined {
  const table: Array<[string, string]> = [
    ["/community-types", "community-types"],
    ["/apps", "apps"],
    ["/website-templates", "website-templates"],
    ["/billing/prices", "prices"],
    ["/giving/receipt-wording", "giving-receipt"],
    ["/support", "support"],
    ["/second-factor-reset", "reset"],
    ["/second-factor-setup-code", "setup-code"],
    ["/operators", "operators"],
    ["/audit", "audit"],
    ["/organisations", "directory"],
    ["/communities", "directory"],
  ];
  if (pathname === "/") {
    return "directory";
  }
  return table.find(([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`))?.[1];
}

function NewCommunityRoute({ deps }: { deps: OpsDeps }) {
  const { status, communityCaps } = useAuthState();

  if (status === "signed-out") {
    return <Navigate to="/sign-in" replace />;
  }
  // An operator without the permission never sees the form; they land on the directory.
  if (communityCaps === undefined) {
    return null;
  }
  if (!communityCaps.create) {
    return <Navigate to="/" replace />;
  }

  return <NewCommunity deps={deps} />;
}

function OrganisationRoute({ deps }: { deps: OpsDeps }) {
  const { status } = useAuthState();

  if (status === "signed-out") {
    return <Navigate to="/sign-in" replace />;
  }

  return <Organisation deps={deps} />;
}

function AppsRoute() {
  const { status, canViewApps } = useAuthState();

  if (status === "signed-out") {
    return <Navigate to="/sign-in" replace />;
  }
  if (canViewApps === undefined) {
    return null;
  }
  return canViewApps ? <MobileApps /> : <Navigate to="/" replace />;
}

// Website templates have the App Registry's rule: `platform_admin` changes, `platform_support` reads.
function WebsiteTemplatesRoute() {
  const { status, canViewApps } = useAuthState();

  if (status === "signed-out") {
    return <Navigate to="/sign-in" replace />;
  }
  if (canViewApps === undefined) {
    return null;
  }
  return canViewApps ? <WebsiteTemplates /> : <Navigate to="/" replace />;
}

function AppNewRoute() {
  const { status, canManageApps } = useAuthState();

  if (status === "signed-out") {
    return <Navigate to="/sign-in" replace />;
  }
  if (canManageApps === undefined) {
    return null;
  }
  return canManageApps ? <NewApp /> : <Navigate to="/apps" replace />;
}

function AppRoute() {
  const { status, canViewApps } = useAuthState();

  if (status === "signed-out") {
    return <Navigate to="/sign-in" replace />;
  }
  if (canViewApps === undefined) {
    return null;
  }
  return canViewApps ? <MobileApp /> : <Navigate to="/" replace />;
}

function CommunityTypesRoute() {
  const { status } = useAuthState();

  if (status === "signed-out") {
    return <Navigate to="/sign-in" replace />;
  }

  return <CommunityTypes />;
}

function SecondFactorResetRoute({ deps }: { deps: OpsDeps }) {
  const { status, canResetSecondFactor } = useAuthState();

  if (status === "signed-out") {
    return <Navigate to="/sign-in" replace />;
  }
  // An operator without the permission never sees the screen; they land on the directory.
  if (canResetSecondFactor === false) {
    return <Navigate to="/" replace />;
  }
  if (canResetSecondFactor === undefined) {
    return null;
  }

  return <SecondFactorReset deps={deps} />;
}

function SetupCodeRoute({ deps }: { deps: OpsDeps }) {
  const { status, canIssueSetupCode } = useAuthState();

  if (status === "signed-out") {
    return <Navigate to="/sign-in" replace />;
  }
  // An operator without the permission never sees the screen; they land on the directory.
  if (canIssueSetupCode === false) {
    return <Navigate to="/" replace />;
  }
  if (canIssueSetupCode === undefined) {
    return null;
  }

  return <SetupCode deps={deps} />;
}

function OperatorsRoute({ deps }: { deps: OpsDeps }) {
  const { status, operatorCaps } = useAuthState();

  if (status === "signed-out") {
    return <Navigate to="/sign-in" replace />;
  }
  // An operator without the permission never sees the screen; they land on the directory.
  if (operatorCaps === undefined) {
    return null;
  }
  if (!operatorCaps.view) {
    return <Navigate to="/" replace />;
  }

  return <Operators deps={deps} />;
}

function AuditRoute() {
  const { status, operatorCaps } = useAuthState();

  if (status === "signed-out") {
    return <Navigate to="/sign-in" replace />;
  }
  // An operator without the permission never sees the page; they land on the directory.
  if (operatorCaps === undefined) {
    return null;
  }
  if (!operatorCaps.audit) {
    return <Navigate to="/" replace />;
  }

  return <Audit />;
}

function GivingReceiptRoute({ deps }: { deps: OpsDeps }) {
  const { status, canViewGivingReceipt } = useAuthState();

  if (status === "signed-out") {
    return <Navigate to="/sign-in" replace />;
  }
  // An operator without the permission never sees the screen; they land on the directory.
  if (canViewGivingReceipt === undefined) {
    return null;
  }
  if (!canViewGivingReceipt) {
    return <Navigate to="/" replace />;
  }

  return <GivingReceiptWording deps={deps} />;
}

function PricesRoute({ deps }: { deps: OpsDeps }) {
  const { status, canViewBilling } = useAuthState();

  if (status === "signed-out") {
    return <Navigate to="/sign-in" replace />;
  }
  // An operator without the permission never sees the screen; they land on the directory.
  if (canViewBilling === undefined) {
    return null;
  }
  if (!canViewBilling) {
    return <Navigate to="/" replace />;
  }

  return <PlansAndPrices deps={deps} />;
}

function SupportRoute({ children }: { children: ReactNode }) {
  const { status, canViewSupport } = useAuthState();

  if (status === "signed-out") {
    return <Navigate to="/sign-in" replace />;
  }
  // An operator without the permission, or with the switch off, never sees the screen; they land on
  // the directory.
  if (canViewSupport === undefined) {
    return null;
  }
  if (!canViewSupport) {
    return <Navigate to="/" replace />;
  }

  return children;
}

// Each request gets its own instance, so the text opened for one is gone when another is opened.
function SupportRequestRoute({ deps }: { deps: OpsDeps }) {
  const { orgId, requestId } = useParams();
  return (
    <SupportRoute>
      <SupportRequest key={`${orgId}/${requestId}`} deps={deps} />
    </SupportRoute>
  );
}

function SignInRoute({ deps }: { deps: OpsDeps }) {
  const { status } = useAuthState();

  if (status === "signed-in") {
    return <Navigate to="/" replace />;
  }

  return <SignIn deps={deps} />;
}

function EnrolRoute({ deps }: { deps: OpsDeps }) {
  return <Enrol deps={deps} />;
}

// The sign-in, enrolment and support screens are single forms; the community screens are tables.
const NARROW_PATHS = new Set([
  "/sign-in",
  "/enrol",
  "/second-factor-reset",
  "/second-factor-setup-code",
]);

function ShellLayout({ deps }: { deps: OpsDeps }) {
  const [status, setStatus] = useState<AuthStatus>("unknown");
  const [message, setMessage] = useState<string | undefined>(undefined);
  const [canResetSecondFactor, setCanResetSecondFactor] = useState<boolean | undefined>(undefined);
  const [canIssueSetupCode, setCanIssueSetupCode] = useState<boolean | undefined>(undefined);
  const [communityCaps, setCommunityCaps] = useState<CommunityCaps | undefined>(undefined);
  const [operatorCaps, setOperatorCaps] = useState<OperatorCaps | undefined>(undefined);
  const [billingCaps, setBillingCaps] = useState<BillingCaps | undefined>(undefined);
  const [givingCaps, setGivingCaps] = useState<GivingCaps | undefined>(undefined);
  const [modulesCaps, setModulesCaps] = useState<ModulesCaps | undefined>(undefined);
  const [appsCaps, setAppsCaps] = useState<AppsCaps | undefined>(undefined);
  const [canViewSupport, setCanViewSupport] = useState<boolean | undefined>(undefined);
  const [canOpenAdmin, setCanOpenAdmin] = useState<boolean | undefined>(undefined);
  const [roles, setRoles] = useState<string[] | undefined>(undefined);
  const [pageTitle, setPageTitle] = useState<string | undefined>(undefined);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [isSignOutPending, setIsSignOutPending] = useState(false);
  const location = useLocation();

  const sessionClient = useMemo(
    () => createSessionClient({ api: createApi(deps.fetch), locks: deps.locks! }),
    [deps],
  );

  const runProbe = useCallback(async () => {
    setStatus("checking");
    setMessage(undefined);
    const res = await sessionClient.authedGet("/v1/ops/me");
    if (res.kind === "response" && res.status === 200) {
      setCanResetSecondFactor(grantsReset(res.body));
      setCanIssueSetupCode(grantsSetupCode(res.body));
      setCommunityCaps(communityCapsFrom(res.body));
      setOperatorCaps(operatorCapsFrom(res.body));
      setBillingCaps(billingCapsFrom(res.body));
      setGivingCaps(givingCapsFrom(res.body));
      setModulesCaps(modulesCapsFrom(res.body));
      setAppsCaps(appsCapsFrom(res.body));
      setCanViewSupport(canViewSupportFrom(res.body));
      setCanOpenAdmin(canOpenAdminFrom(res.body));
      setRoles(rolesFrom(res.body));
      setStatus("signed-in");
    } else if (res.kind === "ended" || (res.kind === "response" && res.status === 401)) {
      setStatus("signed-out");
    } else {
      setStatus("failed");
    }
  }, [sessionClient]);

  useEffect(() => {
    if (status === "unknown" && location.pathname !== "/enrol") {
      void runProbe();
    }
  }, [status, location.pathname, runProbe]);

  const signedIn = useCallback(() => {
    setStatus("signed-in");
    setMessage(undefined);
  }, []);

  const signedOut = useCallback((msg?: string) => {
    setStatus("signed-out");
    setMessage(msg);
    setCanResetSecondFactor(undefined);
    setCanIssueSetupCode(undefined);
    setCommunityCaps(undefined);
    setOperatorCaps(undefined);
    setBillingCaps(undefined);
    setGivingCaps(undefined);
    setModulesCaps(undefined);
    setAppsCaps(undefined);
    setCanViewSupport(undefined);
    setCanOpenAdmin(undefined);
    setRoles(undefined);
    setDrawerOpen(false);
  }, []);

  // The drawer also closes on any route change that is not a click in it (back, forward, a typed
  // address, a link in the screen).
  useEffect(() => {
    setDrawerOpen(false);
  }, [location.pathname]);

  // After a sign-in the roles are not known yet: read them once. If they cannot be read, the reset
  // stays hidden.
  useEffect(() => {
    if (
      status !== "signed-in" ||
      (canResetSecondFactor !== undefined &&
        canIssueSetupCode !== undefined &&
        communityCaps !== undefined &&
        operatorCaps !== undefined &&
        billingCaps !== undefined &&
        givingCaps !== undefined &&
        modulesCaps !== undefined &&
        appsCaps !== undefined &&
        canViewSupport !== undefined &&
        canOpenAdmin !== undefined &&
        roles !== undefined)
    ) {
      return;
    }
    let current = true;
    void sessionClient.authedGet("/v1/ops/me").then((res) => {
      if (current) {
        const ok = res.kind === "response" && res.status === 200;
        setCanResetSecondFactor(ok && grantsReset(res.body));
        setCanIssueSetupCode(ok && grantsSetupCode(res.body));
        setCommunityCaps(ok ? communityCapsFrom(res.body) : communityCapsFrom(undefined));
        setOperatorCaps(ok ? operatorCapsFrom(res.body) : NO_OPERATOR_CAPS);
        setBillingCaps(ok ? billingCapsFrom(res.body) : NO_BILLING);
        setGivingCaps(ok ? givingCapsFrom(res.body) : NO_GIVING);
        setModulesCaps(ok ? modulesCapsFrom(res.body) : NO_MODULES);
        setAppsCaps(ok ? appsCapsFrom(res.body) : NO_APPS);
        setCanViewSupport(ok && canViewSupportFrom(res.body));
        setCanOpenAdmin(ok && canOpenAdminFrom(res.body));
        setRoles(ok ? rolesFrom(res.body) : []);
      }
    });
    return () => {
      current = false;
    };
  }, [
    status,
    canResetSecondFactor,
    canIssueSetupCode,
    communityCaps,
    operatorCaps,
    billingCaps,
    givingCaps,
    modulesCaps,
    appsCaps,
    canViewSupport,
    canOpenAdmin,
    roles,
    sessionClient,
  ]);

  const ended = useCallback(() => {
    signedOut(SESSION_ENDED_MESSAGE);
  }, [signedOut]);

  const retry = useCallback(() => {
    void runProbe();
  }, [runProbe]);

  const handleSignOut = async () => {
    if (isSignOutPending) {
      return;
    }
    setIsSignOutPending(true);
    try {
      const res = await sessionClient.signOut();
      const isSuccessOr401 =
        res.kind === "response" && ((res.status >= 200 && res.status < 300) || res.status === 401);
      if (!isSuccessOr401) {
        signedOut(SIGN_OUT_NETWORK_ERROR_MESSAGE);
      } else {
        signedOut();
      }
    } finally {
      setIsSignOutPending(false);
    }
  };

  const authValue = useMemo<AuthContextValue>(
    () => ({
      status,
      message,
      signedIn,
      signedOut,
      ended,
      retry,
      sessionClient,
      canResetSecondFactor,
      canIssueSetupCode,
      communityCaps,
      operatorCaps,
      canViewBilling: billingCaps?.view,
      canEditBilling: billingCaps?.edit,
      canViewGivingReceipt: givingCaps?.viewReceipt,
      canEditGivingReceipt: givingCaps?.editReceipt,
      canConfirmStripeEmailsOff: givingCaps?.stripeEmailsOff,
      canViewModules: modulesCaps?.view,
      canEditModules: modulesCaps?.edit,
      canViewApps: appsCaps?.view,
      canManageApps: appsCaps?.manage,
      canViewSupport,
      canOpenAdmin,
    }),
    [
      status,
      message,
      signedIn,
      signedOut,
      ended,
      retry,
      sessionClient,
      canResetSecondFactor,
      canIssueSetupCode,
      communityCaps,
      operatorCaps,
      billingCaps,
      givingCaps,
      modulesCaps,
      appsCaps,
      canViewSupport,
      canOpenAdmin,
    ],
  );

  const pageTitleValue = useMemo(() => ({ title: pageTitle, setTitle: setPageTitle }), [pageTitle]);

  const checking =
    (status === "unknown" || status === "checking") && location.pathname !== "/enrol";
  const showOutlet =
    (status !== "unknown" && status !== "checking" && status !== "failed") ||
    location.pathname === "/enrol";

  const items: SidebarItem[] = [
    {
      id: "directory",
      label: NAV_DIRECTORY_LABEL,
      href: "/",
      heading: "Communities",
      icon: <Folder className="size-4 shrink-0" aria-hidden="true" />,
    },
    {
      id: "community-types",
      label: COMMUNITY_TYPES_HEADING,
      href: "/community-types",
      heading: "Communities",
      icon: <Columns3 className="size-4 shrink-0" aria-hidden="true" />,
    },
    ...(appsCaps?.view === true
      ? [
          {
            id: "apps",
            label: APPS_NAV_LABEL,
            href: "/apps",
            heading: "Communities" as const,
            icon: <Smartphone className="size-4 shrink-0" aria-hidden="true" />,
          },
          {
            id: "website-templates",
            label: TEMPLATES_HEADING,
            href: "/website-templates",
            heading: "Communities" as const,
            icon: <LayoutTemplate className="size-4 shrink-0" aria-hidden="true" />,
          },
        ]
      : []),
    ...(billingCaps?.view === true
      ? [
          {
            id: "prices",
            label: PRICES_HEADING,
            href: "/billing/prices",
            heading: "Communities" as const,
            icon: <Tag className="size-4 shrink-0" aria-hidden="true" />,
          },
        ]
      : []),
    ...(givingCaps?.viewReceipt === true
      ? [
          {
            id: "giving-receipt",
            label: GIVING_RECEIPT_NAV_LABEL,
            href: "/giving/receipt-wording",
            heading: "Communities" as const,
            icon: <Receipt className="size-4 shrink-0" aria-hidden="true" />,
          },
        ]
      : []),
    ...(canViewSupport === true
      ? [
          {
            id: "support",
            label: SUPPORT_NAV_LABEL,
            href: "/support",
            heading: "Support" as const,
            icon: <CircleHelp className="size-4 shrink-0" aria-hidden="true" />,
          },
        ]
      : []),
    ...(canResetSecondFactor === true
      ? [
          {
            id: "reset",
            label: RESET_HEADING,
            href: "/second-factor-reset",
            heading: "Support" as const,
            icon: <KeyRound className="size-4 shrink-0" aria-hidden="true" />,
          },
        ]
      : []),
    ...(canIssueSetupCode === true
      ? [
          {
            id: "setup-code",
            label: SETUP_HEADING,
            href: "/second-factor-setup-code",
            heading: "Support" as const,
            icon: <Lock className="size-4 shrink-0" aria-hidden="true" />,
          },
        ]
      : []),
    ...(operatorCaps?.view === true
      ? [
          {
            id: "operators",
            label: OPERATORS_HEADING,
            href: "/operators",
            heading: "Access" as const,
            icon: <Shield className="size-4 shrink-0" aria-hidden="true" />,
          },
        ]
      : []),
    ...(operatorCaps?.audit === true
      ? [
          {
            id: "audit",
            label: AUDIT_HEADING,
            href: "/audit",
            heading: "Access" as const,
            icon: <ClipboardList className="size-4 shrink-0" aria-hidden="true" />,
          },
        ]
      : []),
  ];
  const activeId = activeIdFor(location.pathname);

  const sidebar = (inDrawer: boolean) => (
    <AppSidebar
      items={items}
      footer={[]}
      {...(activeId !== undefined ? { activeId } : {})}
      siteTitle={SIDEBAR_SITE_TITLE}
      label={SIDEBAR_LABEL}
      showGroupHeadings
      sentenceCaseHeadings
      wrapSiteTitle
      renderLink={(item, props) => (
        <Link
          to={item.href!}
          {...props}
          {...(inDrawer ? { onClick: () => setDrawerOpen(false) } : {})}
        >
          {item.icon}
          {item.label}
        </Link>
      )}
    />
  );

  const roleText = roles !== undefined && roles.length > 0 ? roleNames(roles) : "";

  const topBar = (
    <header className="flex min-h-(--ch-size-top-bar) flex-wrap items-center gap-3 border-b border-border bg-card px-6 py-2">
      <Button
        type="button"
        variant="outline"
        size="icon"
        className="lg:hidden"
        aria-label={MENU_BUTTON_LABEL}
        aria-expanded={drawerOpen}
        onClick={() => setDrawerOpen(true)}
      >
        <Menu aria-hidden="true" />
      </Button>
      <div className="min-w-0 flex-1">
        {pageTitle !== undefined && (
          <h1
            key={location.pathname}
            tabIndex={-1}
            className="m-0 truncate text-xl font-bold tracking-tight text-foreground outline-none"
          >
            {pageTitle}
          </h1>
        )}
      </div>
      {roleText !== "" && (
        <StatusBadge tone="info" className="max-sm:hidden">
          <Shield className="size-3.5 shrink-0" aria-hidden="true" />
          {roleText}
        </StatusBadge>
      )}
      <Button
        type="button"
        variant="outline"
        className="max-sm:w-(--ch-size-control) max-sm:px-0"
        aria-label={SIGN_OUT_BUTTON_LABEL}
        disabled={isSignOutPending}
        onClick={handleSignOut}
      >
        <LogOut aria-hidden="true" />
        <span className="max-sm:hidden">{SIGN_OUT_BUTTON_LABEL}</span>
      </Button>
    </header>
  );

  const drawer = (
    <Drawer
      open={drawerOpen}
      onOpenChange={setDrawerOpen}
      label={MENU_BUTTON_LABEL}
      finalFocus={() => document.querySelector<HTMLElement>("h1") ?? true}
    >
      {roleText !== "" && (
        <div data-slot="drawer-roles" className="px-4 pb-3 sm:hidden">
          <StatusBadge tone="info">
            <Shield className="size-3.5 shrink-0" aria-hidden="true" />
            {roleText}
          </StatusBadge>
        </div>
      )}
      {sidebar(true)}
    </Drawer>
  );

  if (status === "signed-in") {
    return (
      <AuthProvider value={authValue}>
        <PageTitleProvider value={pageTitleValue}>
          <AppShell
            sidebar={sidebar(false)}
            topBar={topBar}
            drawer={drawer}
            mainClassName="px-6 pt-5 pb-8 lg:px-6 lg:pt-5 lg:pb-8"
          >
            <Outlet />
          </AppShell>
        </PageTitleProvider>
      </AuthProvider>
    );
  }

  return (
    <AuthProvider value={authValue}>
      <div className="min-h-screen bg-background text-foreground">
        <header className="flex min-h-14 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border px-4 py-2">
          <span className="font-semibold text-foreground">{SIGNED_OUT_SITE_TITLE}</span>
        </header>
        <main
          className={`mx-auto p-6 ${NARROW_PATHS.has(location.pathname) ? "max-w-lg" : "max-w-5xl"}`}
        >
          {checking && (
            <p role="status" className="text-sm text-muted-foreground">
              {CHECKING_SESSION_MESSAGE}
            </p>
          )}
          {status === "failed" && (
            <div className="flex flex-col gap-4">
              <Alert role="alert" variant="destructive">
                {GENERIC_ERROR_MESSAGE}
              </Alert>
              <div>
                <Button type="button" onClick={retry}>
                  {TRY_AGAIN_BUTTON_LABEL}
                </Button>
              </div>
            </div>
          )}
          {showOutlet && <Outlet />}
        </main>
      </div>
    </AuthProvider>
  );
}

export function createOpsRouter(deps: OpsDeps) {
  return createHashRouter([
    {
      element: <ShellLayout deps={deps} />,
      children: [
        {
          path: "/",
          element: <DirectoryRoute />,
        },
        {
          path: "/communities/new",
          element: <NewCommunityRoute deps={deps} />,
        },
        {
          path: "/organisations/:organisationId",
          element: <OrganisationRoute deps={deps} />,
        },
        {
          path: "/apps",
          element: <AppsRoute />,
        },
        {
          path: "/apps/new",
          element: <AppNewRoute />,
        },
        {
          path: "/apps/:appId",
          element: <AppRoute />,
        },
        {
          path: "/website-templates",
          element: <WebsiteTemplatesRoute />,
        },
        {
          path: "/community-types",
          element: <CommunityTypesRoute />,
        },
        {
          path: "/support",
          element: (
            <SupportRoute>
              <SupportInbox />
            </SupportRoute>
          ),
        },
        {
          path: "/support/:orgId/:requestId",
          element: <SupportRequestRoute deps={deps} />,
        },
        {
          path: "/operators",
          element: <OperatorsRoute deps={deps} />,
        },
        {
          path: "/audit",
          element: <AuditRoute />,
        },
        {
          path: "/giving/receipt-wording",
          element: <GivingReceiptRoute deps={deps} />,
        },
        {
          path: "/billing/prices",
          element: <PricesRoute deps={deps} />,
        },
        {
          path: "/second-factor-reset",
          element: <SecondFactorResetRoute deps={deps} />,
        },
        {
          path: "/second-factor-setup-code",
          element: <SetupCodeRoute deps={deps} />,
        },
        {
          path: "/sign-in",
          element: <SignInRoute deps={deps} />,
        },
        {
          path: "/enrol",
          element: <EnrolRoute deps={deps} />,
        },
      ],
    },
  ]);
}

function SupportedShell({ deps }: { deps: OpsDeps }): ReactNode {
  const router = useMemo(() => createOpsRouter(deps), [deps]);
  return <RouterProvider router={router} />;
}

export type ShellProps = {
  deps: OpsDeps;
};

export function Shell({ deps }: ShellProps): ReactNode {
  if (!deps.locks || !deps.credentials || !deps.publicKeyCredentialSupported) {
    return <h1>{UNSUPPORTED_BROWSER_MESSAGE}</h1>;
  }

  return <SupportedShell deps={deps} />;
}
