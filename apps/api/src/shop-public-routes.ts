import { assertWritable, BillingReadOnly } from "@community-hub/billing";
import {
  CommerceError,
  parseBuyer,
  readPublicShopIn,
  readReturnOrderIn,
  returnState,
  type BuyerDetails,
  type PublicCatalogue,
  type PublicProduct,
  type RawBuyerDetails,
} from "@community-hub/commerce";
import { givingCheckoutSessionId } from "@community-hub/contracts/giving";
import {
  publicShopCheckoutBody,
  publicShopQuery,
  type PublicShopOrderResponse,
  type PublicShopProductResponse,
  type PublicShopProductsResponse,
} from "@community-hub/contracts/shop";
import { withAppTransaction, type AppTransaction } from "@community-hub/db";
import { isAllowedOriginIn } from "@community-hub/forms";
import { paymentsReadyIn, readOrderPaymentBySessionIn } from "@community-hub/giving";
import { getRequestContext } from "@community-hub/kernel";

import type { Checkout } from "./checkout.js";
import { PUBLIC_RATE_LIMIT_KEY_MIN_BYTES } from "./env.js";
import {
  PUBLIC_SHOP_CHECKOUT,
  PUBLIC_SHOP_ORDER,
  PUBLIC_SHOP_PRODUCT,
  PUBLIC_SHOP_PRODUCTS,
  type GateRoute,
} from "./gate.js";
import {
  bare,
  checkConfig,
  CLIENT_IP_HEADER,
  isJsonRequest,
  jsonAnswer,
  limiterHash,
  notFound,
  onApiHostname,
  publicCors,
  rateLimited,
  readJsonBody,
  readOrigin,
  resolvePublicTarget,
  turnstileRefusal,
  unavailable,
  type PublicConfig,
  type PublicScope,
  type TargetTracer,
} from "./public-submit-kit.js";
import {
  buyFromShop,
  shopAccount,
  SHOP_LIMITS,
  type BuyDeps,
  type BuyResult,
} from "./shop-checkout.js";
import type { TurnstileVerifier } from "./turnstile.js";

const SHOP_ENTITLEMENT = "module.commerce" as const;

export type ShopPublicDeps = BuyDeps & {
  readonly apiHostname: string;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
  readonly tracer?: TargetTracer;
  readonly config: PublicConfig;
  readonly verifyTurnstile: TurnstileVerifier;
  /** Where the public copies of pictures are served; empty without it, and no picture is shown. */
  readonly publicBaseUrl: string;
};

function invalidFields(fields: readonly string[], origin: string): Response {
  return jsonAnswer(422, { error: "invalid_answers", fields: [...fields] }, publicCors(origin));
}

function answerTo(result: BuyResult, origin: string): Response {
  const cors = publicCors(origin);
  switch (result.kind) {
    case "pay":
      return jsonAnswer(201, { url: result.url }, cors);
    case "not_taking_orders":
      return jsonAnswer(409, { error: result.kind }, cors);
    case "basket_changed":
      return jsonAnswer(
        409,
        { error: result.kind, items: result.items, totalCents: result.totalCents },
        cors,
      );
    case "too_much":
      return invalidFields(["items"], origin);
    case "provider_unavailable":
      return jsonAnswer(502, { error: result.kind }, cors);
  }
}

// Values the rules accept, to ask them about one typed field at a time.
const ACCEPTED: RawBuyerDetails = { name: "Given Family", email: "a@example.org" };

function accepted(input: RawBuyerDetails): BuyerDetails | null {
  try {
    return parseBuyer(input);
  } catch (error) {
    if (error instanceof CommerceError) {
      return null;
    }
    throw error;
  }
}

/** The details as they are kept, or the names of the fields the rules refuse. Never a value. */
function judgeBuyer(
  input: RawBuyerDetails,
): { ok: true; buyer: BuyerDetails } | { ok: false; fields: string[] } {
  const buyer = accepted(input);
  if (buyer !== null) {
    return { ok: true, buyer };
  }
  const fields = (["name", "email", "phone", "note"] as const).filter(
    (field) => accepted({ ...ACCEPTED, [field]: input[field] }) === null,
  );
  return { ok: false, fields };
}

/**
 * Buying on the parish's website: its products, the checkout, and the order as the page a buyer
 * comes back to shows it. They share the public form's target steps and limiter. Only Stripe's
 * signed event places an order.
 */
export function shopPublicRoutes(deps: ShopPublicDeps): GateRoute[] {
  const targetDeps = {
    checkout: deps.checkout as Checkout<unknown>,
    now: deps.now,
    guardLog: deps.guardLog,
    ...(deps.tracer === undefined ? {} : { tracer: deps.tracer }),
  };

  function finish(pattern: string, response: Response): Response {
    // The pattern, never the path or the query: a community id and a session id stay out of logs.
    deps.log("request", {
      path: pattern,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  const within = (
    scope: PublicScope,
    rule: (typeof SHOP_LIMITS)[keyof typeof SHOP_LIMITS],
    hash: Uint8Array,
  ) => deps.checkout("app", (sql) => deps.limiter(sql).hit(scope, rule, hash));

  /**
   * A read for the parish's website, with the access rules of the public campaign list: a read-only
   * community still answers, a suspended one does not. A browser names its page's origin, which
   * must be one of the parish's websites. `build` runs only for an answer that will be given.
   */
  async function read<T, R = T>(
    request: Request,
    communityId: string,
    work: (tx: AppTransaction, scope: PublicScope) => Promise<T | null>,
    build: (found: T, scope: PublicScope) => Promise<R> | R,
  ): Promise<Response> {
    const key = deps.config.limiterKey;
    const address = request.headers.get(CLIENT_IP_HEADER)?.trim();
    if (
      key === undefined ||
      key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES ||
      address === undefined ||
      address.length === 0 ||
      address.length > 64
    ) {
      return unavailable();
    }
    const header = readOrigin(request);
    if (header.kind === "malformed") {
      return notFound();
    }
    const origin = header.kind === "present" ? header.origin : undefined;
    try {
      const target = await resolvePublicTarget<T>(targetDeps, {
        communityId,
        origin: undefined,
        entitlement: SHOP_ENTITLEMENT,
        mode: "read",
        find: async (tx, scope) =>
          origin !== undefined && !(await isAllowedOriginIn(tx, origin)) ? null : work(tx, scope),
      });
      if (
        target.scope !== null &&
        !(await within(target.scope, SHOP_LIMITS.read, limiterHash(key, communityId, address)))
      ) {
        return rateLimited();
      }
      return target.ok
        ? jsonAnswer(200, await build(target.target, target.scope), publicCors(origin))
        : notFound();
    } catch {
      return bare(500);
    }
  }

  /** Whether an order could be paid for now. Only yes or no ever leaves. */
  async function buying(scope: PublicScope, catalogue: PublicCatalogue): Promise<boolean> {
    if (catalogue.pickupText === null) {
      return false;
    }
    const account = await shopAccount(deps, scope.communityId);
    if (account === null) {
      return false;
    }
    try {
      await deps.checkout("platform", (sql) =>
        assertWritable(sql as never, scope.orgId, deps.now()),
      );
    } catch (error) {
      if (error instanceof BillingReadOnly) {
        return false;
      }
      throw error;
    }
    return deps.checkout("app", (sql) =>
      withAppTransaction(sql as never, scope, (tx) =>
        paymentsReadyIn(tx, scope, account.stripeEmailsOffConfirmedAt !== null),
      ),
    );
  }

  const pictureBase = deps.publicBaseUrl.startsWith("https://")
    ? deps.publicBaseUrl.replace(/\/+$/, "")
    : null;
  const shown = (product: PublicProduct) => ({
    id: product.id,
    categoryId: product.categoryId,
    name: product.name,
    description: product.description,
    priceCents: product.priceCents,
    featured: product.featured,
    soldOut: product.soldOut,
    pictures:
      pictureBase === null
        ? []
        : product.pictures.map((picture) => ({
            url: `${pictureBase}/${picture.key}`,
            alt: picture.alt,
          })),
  });
  const shop = async (scope: PublicScope, catalogue: PublicCatalogue) => ({
    categories: catalogue.categories,
    pickupText: catalogue.pickupText,
    buying: await buying(scope, catalogue),
  });

  /** The query and hostname every read starts with. */
  const readQuery = (request: Request) => {
    if (!onApiHostname(request, deps.apiHostname)) {
      return { refused: bare(404) };
    }
    const url = new URL(request.url);
    const query = publicShopQuery.safeParse(Object.fromEntries(url.searchParams));
    return query.success
      ? { refused: null, url, community: query.data.community }
      : { refused: bare(400) };
  };

  /** The last part of the path, or "" when it can't be decoded. */
  const tail = (url: URL, prefix: string): string => {
    try {
      return decodeURIComponent(url.pathname.slice(prefix.length + 1));
    } catch {
      return "";
    }
  };

  const products: GateRoute["handle"] = async (request) => {
    const done = (response: Response) => finish(PUBLIC_SHOP_PRODUCTS, response);
    const asked = readQuery(request);
    if (asked.refused !== null) {
      return done(asked.refused);
    }
    return done(
      await read<PublicCatalogue, PublicShopProductsResponse>(
        request,
        asked.community,
        (tx) => readPublicShopIn(tx),
        async (catalogue, scope) => ({
          products: catalogue.products.map(shown),
          ...(await shop(scope, catalogue)),
        }),
      ),
    );
  };

  const product: GateRoute["handle"] = async (request) => {
    const done = (response: Response) => finish(PUBLIC_SHOP_PRODUCT, response);
    const asked = readQuery(request);
    if (asked.refused !== null) {
      return done(asked.refused);
    }
    const productId = tail(asked.url, PUBLIC_SHOP_PRODUCTS);
    return done(
      await read<PublicCatalogue, PublicShopProductResponse>(
        request,
        asked.community,
        (tx) => readPublicShopIn(tx, { productId }),
        async (catalogue, scope) => ({
          product: shown(catalogue.products[0]!),
          ...(await shop(scope, catalogue)),
        }),
      ),
    );
  };

  const order: GateRoute["handle"] = async (request) => {
    const done = (response: Response) => finish(PUBLIC_SHOP_ORDER, response);
    const asked = readQuery(request);
    if (asked.refused !== null) {
      // A query that doesn't name one community finds no order.
      return done(asked.refused.status === 400 ? notFound() : asked.refused);
    }
    const session = givingCheckoutSessionId.safeParse(
      tail(asked.url, PUBLIC_SHOP_ORDER.replace("/{session_id}", "")),
    );
    if (!session.success) {
      return done(notFound());
    }
    return done(
      await read<PublicShopOrderResponse>(
        request,
        asked.community,
        async (tx, scope) => {
          // The ledger's own copy, found by session id inside this community. No provider call,
          // and nothing is written: the page a buyer comes back to confirms nothing.
          const payment = await readOrderPaymentBySessionIn(tx, scope, session.data);
          if (payment === null) {
            return null;
          }
          const found = await readReturnOrderIn(tx, scope, payment.orderId);
          return found === null
            ? null
            : {
                number: found.number,
                items: found.items,
                totalCents: found.totalCents,
                pickupText: found.pickupText,
                state: returnState(found.state, payment.status),
              };
        },
        (found) => found,
      ),
    );
  };

  const checkout: GateRoute["handle"] = async (request) => {
    const done = (response: Response) => finish(PUBLIC_SHOP_CHECKOUT, response);
    // The membership join's order: hostname, media type, body, secrets and address, origin's shape,
    // Turnstile, the community, the limit, the listed website, the typed fields.
    if (!onApiHostname(request, deps.apiHostname)) {
      return done(bare(404));
    }
    if (!isJsonRequest(request)) {
      return done(bare(415));
    }
    const raw = await readJsonBody(request);
    if (!raw.ok) {
      return done(bare(400));
    }
    const parsed = publicShopCheckoutBody.safeParse(raw.value);
    if (!parsed.success) {
      return done(bare(400));
    }
    const body = parsed.data;
    const config = checkConfig(deps.config, request);
    if (!config.ok) {
      return done(config.response);
    }
    const header = readOrigin(request);
    if (header.kind === "malformed") {
      return done(notFound());
    }
    const origin = header.kind === "present" ? header.origin : undefined;
    try {
      const refusal = turnstileRefusal(await deps.verifyTurnstile(body.turnstile_token));
      if (refusal !== null) {
        return done(refusal);
      }
      const target = await resolvePublicTarget<true>(targetDeps, {
        communityId: body.community,
        origin,
        entitlement: SHOP_ENTITLEMENT,
        // The community itself is the target: what is in the basket is judged under the lock.
        find: async () => true,
      });
      if (
        target.scope !== null &&
        !(await within(
          target.scope,
          SHOP_LIMITS.checkout,
          limiterHash(config.key, body.community, config.address),
        ))
      ) {
        return done(rateLimited());
      }
      // The app has no such form, so a request without an Origin is refused like an unlisted one.
      if (!target.ok || origin === undefined) {
        return done(notFound());
      }
      const judged = judgeBuyer(body);
      if (!judged.ok) {
        return done(invalidFields(judged.fields, origin));
      }
      const result = await buyFromShop(deps, target.scope, {
        lines: body.items,
        expectedTotalCents: body.expectedTotalCents,
        buyer: judged.buyer,
        returnPath: body.return_path,
      });
      return done(answerTo(result, origin));
    } catch {
      return done(bare(500));
    }
  };

  const route = { surface: "tenant", billing: "exempt" } as const;
  return [
    { ...route, method: "GET", pattern: PUBLIC_SHOP_PRODUCTS, handle: products },
    { ...route, method: "GET", pattern: PUBLIC_SHOP_PRODUCT, handle: product },
    {
      ...route,
      method: "POST",
      pattern: PUBLIC_SHOP_CHECKOUT,
      largeBody: "forms",
      handle: checkout,
    },
    { ...route, method: "GET", pattern: PUBLIC_SHOP_ORDER, handle: order },
  ];
}
