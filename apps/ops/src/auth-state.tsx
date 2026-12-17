import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";

import { SESSION_ENDED_MESSAGE } from "./messages.js";
import type { SessionClient } from "./session.js";

export type AuthStatus = "unknown" | "checking" | "signed-in" | "signed-out" | "failed";

// What the operator may do with communities, read from `GET /v1/ops/me`. The API enforces every
// one of these again on each request: this only decides which controls are shown.
export type CommunityCaps = {
  create: boolean;
  edit: boolean;
  manageTypes: boolean;
  lifecycle: boolean;
};

export const NO_COMMUNITY_CAPS: CommunityCaps = {
  create: false,
  edit: false,
  manageTypes: false,
  lifecycle: false,
};

// What the operator may do with other operators, read from `GET /v1/ops/me`. The API enforces each
// again on every request: this only decides which controls are shown.
export type OperatorCaps = {
  view: boolean;
  manage: boolean;
  recover: boolean;
  // Reading the operator audit record. All three platform roles may.
  audit: boolean;
};

// What the operator may do with plan prices and billing, read from `GET /v1/ops/me`. The API
// enforces each again on every request: this only decides which controls are shown.
export type BillingCaps = {
  view: boolean;
  edit: boolean;
};

export const NO_BILLING_CAPS: BillingCaps = { view: false, edit: false };

export type AuthContextValue = {
  status: AuthStatus;
  message?: string | undefined;
  signedIn: () => void;
  signedOut: (message?: string) => void;
  ended: () => void;
  retry: () => void;
  sessionClient?: SessionClient | undefined;
  // Whether `GET /v1/ops/me` grants the second-factor reset. Undefined until it has been read.
  canResetSecondFactor?: boolean | undefined;
  // Whether it grants issuing a set-up code. Undefined until it has been read.
  canIssueSetupCode?: boolean | undefined;
  // What it grants for communities. Undefined until it has been read; nothing is shown until then.
  communityCaps?: CommunityCaps | undefined;
  // What it grants for operators. Undefined until it has been read; nothing is shown until then.
  operatorCaps?: OperatorCaps | undefined;
  // What it grants for plan prices and billing. Undefined until it has been read; nothing is shown
  // until then.
  canViewBilling?: boolean | undefined;
  canEditBilling?: boolean | undefined;
  // What it grants for Giving: reading and changing the default receipt wording, and confirming
  // that Stripe's emails are off. Undefined until read; nothing is shown until then.
  canViewGivingReceipt?: boolean | undefined;
  canEditGivingReceipt?: boolean | undefined;
  canConfirmStripeEmailsOff?: boolean | undefined;
  // What it grants for the Modules panel on an organisation: reading it, and changing it.
  canViewModules?: boolean | undefined;
  canEditModules?: boolean | undefined;
  // Whether the operator may see support requests AND the switch is on (`supportRequests` in
  // `GET /v1/ops/me`). Undefined until it has been read; the link and the screens wait for true.
  canViewSupport?: boolean | undefined;
  // Whether it grants opening a community's admin as support (`ops.admin_sessions.open`, held by
  // all three platform roles). Undefined until read; the button waits for true.
  canOpenAdmin?: boolean | undefined;
  // What it grants for the App Registry: reading apps and listings, and changing them.
  canViewApps?: boolean | undefined;
  canManageApps?: boolean | undefined;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuthState(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuthState must be used within an AuthProvider");
  }
  return context;
}

export type AuthProviderProps = {
  children: ReactNode;
  value?: AuthContextValue;
  onRetry?: () => void;
  initialStatus?: AuthStatus;
  initialMessage?: string;
  sessionClient?: SessionClient | undefined;
};

export function AuthProvider({
  children,
  value,
  onRetry,
  initialStatus = "unknown",
  initialMessage,
  sessionClient,
}: AuthProviderProps) {
  const [status, setStatus] = useState<AuthStatus>(initialStatus);
  const [message, setMessage] = useState<string | undefined>(initialMessage);

  const signedIn = useCallback(() => {
    setStatus("signed-in");
    setMessage(undefined);
  }, []);

  const signedOut = useCallback((msg?: string) => {
    setStatus("signed-out");
    setMessage(msg);
  }, []);

  const ended = useCallback(() => {
    signedOut(SESSION_ENDED_MESSAGE);
  }, [signedOut]);

  const retry = useCallback(() => {
    if (onRetry) {
      onRetry();
    }
  }, [onRetry]);

  const contextValue = useMemo<AuthContextValue>(() => {
    if (value) {
      return value;
    }
    return {
      status,
      message,
      signedIn,
      signedOut,
      ended,
      retry,
      sessionClient,
    };
  }, [value, status, message, signedIn, signedOut, ended, retry, sessionClient]);

  return <AuthContext.Provider value={contextValue}>{children}</AuthContext.Provider>;
}
