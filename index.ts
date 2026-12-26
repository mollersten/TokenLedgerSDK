/**
 * StrictLedger TypeScript SDK.
 *
 * Most apps need only these, one call each:
 *
 *   addCredits(tenantId, credits)                     → new balance
 *   charge(tenantId, credits)                         → { balance, chargeId }
 *   getBalance(tenantId)                              → balance
 *   meter(tenantId, maxCredits, work)                 → what `work` returns
 *   chargeOnce(tenantId, itemKey, credits, produce)   → what `produce` returns
 *   importCustomers(customers)                        → { imported, failed, … }
 *   refund(tenantId, chargeId)                        → new balance
 *
 * When a customer asks what is stored about them, or to be deleted:
 *
 *   getCustomerData(tenantId)                         → everything stored
 *   deleteCustomer(tenantId)                          → { deletedAt, … }
 *
 * A test key (`sl_test_…`) reaches the account's test data instead of the
 * real customers: same code, separate balances, never billed.
 *
 * Zero runtime dependencies: uses the platform's `fetch`, `AbortController`
 * and `crypto.randomUUID` (Node 20+, Deno, Bun). Server-side only: the API key
 * is a secret.
 *
 * Every mutating call sends an `Idempotency-Key`. Network failures and 5xx
 * responses are retried with the *same* key, so a retry can never charge a
 * tenant twice: the server replays the original response instead.
 *
 * That covers retries inside one call. To charge for a *thing* once, even
 * when the tenant's code crashes after getting it and asks again from a new
 * process, use `chargeOnce` with an `itemKey`.
 */

export type Metadata = Record<string, unknown>;

export type LedgerEntryType =
  | "GRANT"
  | "RESERVE"
  | "COMMIT"
  | "REFUND_UNUSED"
  | "OVERAGE_DEDUCT"
  | "RELEASE"
  | "EXPIRE"
  /** Credits left in a bucket when it expired (or returned to it after). */
  | "CREDIT_EXPIRE"
  /** Credits given back for a committed charge (see `refund`). */
  | "REFUND"
  /** Unspent credits taken back from a grant (see `revokeGrant`). */
  | "REVOKE";

export type ReservationStatus = "PENDING" | "COMMITTED" | "RELEASED" | "EXPIRED";

// ---------------------------------------------------------------------------
// Options & params
// ---------------------------------------------------------------------------

/** The hosted StrictLedger API, used when `baseUrl` is not given. */
export const DEFAULT_BASE_URL = "https://api.strictledger.com";

/**
 * The feature used when a call doesn't name one. Features label what a charge
 * was for; for `chargeOnce` the feature is also part of the item, so imported
 * purchases and charges that both leave it out match up.
 */
export const DEFAULT_FEATURE = "default";

export interface StrictLedgerClientOptions {
  /**
   * Where requests are sent. Defaults to {@link DEFAULT_BASE_URL}, the hosted
   * API. Set it only to go through a proxy of your own, or to reach a fake
   * server in your tests.
   */
  baseUrl?: string;
  /**
   * Secret API key. Keep it server-side; never ship it to browsers. A live
   * key (`sl_live_…`) reaches the real customers; a test key (`sl_test_…`)
   * reaches the account's separate test data, never billed, with fixed
   * limits.
   */
  apiKey: string;
  /**
   * Called when a response carries an upgrade notice (the account outgrew
   * its plan, a trial is running, or a payment is due) and it differs from
   * the last one this client passed on (responses without a notice don't
   * count, so a notice that comes and goes is reported once). Tell whoever runs the app (log it,
   * alert, show it in an admin page), never end users. It runs after the
   * response is handled; what it throws or rejects with is ignored. Each
   * client remembers only its own last notice, so several servers may each
   * report the same one once.
   */
  onUpgrade?: (notice: UpgradeNotice) => void | Promise<void>;
  /** Extra headers sent with every request. */
  headers?: Record<string, string>;
  /** Custom fetch implementation. Defaults to `globalThis.fetch`. */
  fetch?: typeof fetch;
  /** Per-attempt timeout. Default 10 000 ms. */
  timeoutMs?: number;
  /** Retries for network errors, 5xx responses and `rate_limited` 429s. Default 2. */
  maxRetries?: number;
  /** Base delay for exponential backoff between retries. Default 200 ms. */
  retryDelayMs?: number;
}

export interface RequestOptions {
  /**
   * Supply your own key to make a call idempotent across process restarts.
   * A key replays the first answer it got, except a `reserve` refused for
   * too few credits: that wrote nothing, so the same call goes through after
   * a top-up.
   * Keys are remembered for 7 days; `chargeOnce` doesn't rely on them (an
   * owned item stays owned).
   */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface GrantParams {
  tenantId: string;
  amount: number;
  reason?: string;
  metadata?: Metadata;
  /**
   * Make these credits expire (e.g. the end of the billing period for a
   * monthly allowance). Expiring credits are spent before permanent ones,
   * soonest expiry first; whatever is left at `expiresAt` is removed.
   * Omit for credits that never expire, such as purchased top-ups.
   */
  expiresAt?: Date | string;
}

export interface ReserveParams {
  tenantId: string;
  /** What the hold is for, e.g. `"report"`. Default {@link DEFAULT_FEATURE}. */
  feature?: string;
  estimateCredits: number;
  /**
   * How long the hold lives before the server returns it, in seconds: 1 to
   * 2,592,000 (30 days). Default 60. Hold for days while an order waits for
   * a review; keep it short for work your process does itself.
   */
  ttlSeconds?: number;
  metadata?: Metadata;
  /**
   * With your own `idempotencyKey`: if the hold that key made was released or
   * expired without charging, make a new one instead of answering with the
   * ended one. A hold that is pending or was charged is still returned as it
   * is, so nothing is charged twice. Default false for `reserve`: a repeated
   * request (a redelivered webhook, say) then never holds credits again for
   * something you released. `charge`, `meter` and `withCreditHold` turn it on
   * when you give them a key.
   */
  retryEndedHold?: boolean;
}

export interface CommitParams {
  tenantId: string;
  reservationId: string;
  actualCreditsUsed: number;
  metadata?: Metadata;
}

export interface ReleaseParams {
  tenantId: string;
  reservationId: string;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export interface GrantResult {
  tenantId: string;
  availableCredits: number;
  reservedCredits: number;
  /** The part of `availableCredits` that will expire. */
  expiringCredits: number;
  grantedCredits: number;
  ledgerEntryId: string;
  updatedAt: string;
  /** Set when the grant had `expiresAt`. */
  bucketId?: string;
  expiresAt?: string;
}

export interface ReserveAllowed {
  allowed: true;
  reservationId: string;
  remainingAvailable: number;
  reservedBalance: number;
  expiresAt: string;
}

export interface ReserveDenied {
  allowed: false;
  error: "insufficient_credits";
  availableCredits: number;
  requestedCredits: number;
  /** The upgrade notice that came with the refusal, if any. */
  upgrade?: UpgradeNotice;
}

export type ReserveResult = ReserveAllowed | ReserveDenied;

export interface CommitResult {
  reservationId: string;
  status: "COMMITTED";
  reservedAmount: number;
  committedAmount: number;
  refundedCredits: number;
  overageCredits: number;
  /** Unused credits whose bucket expired while they were held. */
  expiredCredits: number;
  availableCredits: number;
  reservedCredits: number;
  expiringCredits: number;
}

export interface ReleaseResult {
  reservationId: string;
  status: "RELEASED";
  releasedCredits: number;
  /** Released credits whose bucket expired while they were held. */
  expiredCredits: number;
  availableCredits: number;
  reservedCredits: number;
  expiringCredits: number;
}

export interface LedgerEntry {
  id: string;
  tenantId: string;
  reservationId: string | null;
  /** The credit bucket a GRANT created or a CREDIT_EXPIRE emptied. */
  bucketId: string | null;
  entryType: LedgerEntryType;
  deltaAvailable: number;
  deltaReserved: number;
  balanceAvailableAfter: number;
  balanceReservedAfter: number;
  /**
   * What this event recorded beyond the amounts: a grant's reason, who
   * expired it, and under `metadata` what you gave with the call. For a
   * charge (`COMMIT`, `OVERAGE_DEDUCT`) that is the metadata of the hold and
   * of its commit together. (Entries written before the ledger was
   * normalized may also carry `feature` and `buckets` here.)
   */
  metadata: Metadata;
  /** The feature of the reservation this entry belongs to, if any. */
  feature: string | null;
  /** The expiring-credit buckets the credits moved from or to. */
  buckets: { bucketId: string; amount: number }[];
  /** For a REVOKE: the grant it took credits back from (that GRANT entry's `id`). */
  grantEntryId: string | null;
  /**
   * The idempotency key of the call that wrote it. `null` for entries the
   * clock wrote (`EXPIRE`, `CREDIT_EXPIRE`) and for entries written before
   * keys were kept (December 2026).
   */
  idempotencyKey: string | null;
  createdAt: string;
}

/** Credits from one grant with an expiry. */
export interface CreditBucket {
  id: string;
  granted: number;
  remaining: number;
  expiresAt: string;
  reason: string | null;
  createdAt: string;
}

export interface Wallet {
  tenantId: string;
  /** Everything spendable: permanent + expiring. */
  availableCredits: number;
  reservedCredits: number;
  /** Spendable credits that will expire (sum of `creditBuckets`). */
  expiringCredits: number;
  /** Credits that never expire. */
  permanentCredits: number;
  nextExpiryAt: string | null;
  /** Buckets with credits left, soonest expiry first. */
  creditBuckets: CreditBucket[];
  updatedAt: string;
  recentLedger: LedgerEntry[];
}

/** Which ledger entries `listLedger` and `exportLedger` return. */
export interface ListLedgerParams {
  /**
   * Continue after the entries a page returned: its `nextCursor`. Store it
   * to pick up only new entries next time.
   */
  cursor?: string;
  /** Only entries written at or after this time. */
  since?: Date | string;
  /** Only this customer's entries. Default: every customer's. */
  tenantId?: string;
  /**
   * Only the entries written by the call with this idempotency key, such as
   * the grant keyed on a Stripe payment. Works for as long as the ledger is
   * kept, not only the 7 days a key replays. Keys are per customer, so
   * without `tenantId` every customer's entries with this key come back.
   */
  idempotencyKey?: string;
  /** Entries a page, 1 to 1000. Default 100. */
  limit?: number;
}

export interface LedgerPage {
  entries: LedgerEntry[];
  /**
   * Where the next page starts. When a page is empty this is the cursor you
   * sent, so you can keep calling with it to get new entries as they come.
   * `null` only when nothing was ever returned and no cursor was sent.
   */
  nextCursor: string | null;
  /** More entries are ready now: ask again with `nextCursor`. */
  hasMore: boolean;
}

/** A customer's balances, as `listBalances` returns them. */
export interface TenantBalance {
  tenantId: string;
  /** Everything spendable: permanent + expiring. */
  availableCredits: number;
  reservedCredits: number;
  expiringCredits: number;
  permanentCredits: number;
  nextExpiryAt: string | null;
  updatedAt: string;
}

export interface ListBalancesParams {
  /** Continue after the customers a page returned: its `nextCursor`. */
  cursor?: string;
  /** Customers a page, 1 to 1000. Default 100. */
  limit?: number;
}

export interface BalancePage {
  /** In `tenantId` order. */
  tenants: TenantBalance[];
  nextCursor: string | null;
  /** More customers follow: ask again with `nextCursor`. */
  hasMore: boolean;
}

// ---------------------------------------------------------------------------
// withCreditHold
// ---------------------------------------------------------------------------

/** Everything stored about one customer, as `getCustomerData` returns it. */
export interface CustomerData {
  tenantId: string;
  availableCredits: number;
  reservedCredits: number;
  expiringCredits: number;
  permanentCredits: number;
  updatedAt: string;
  /** When the customer was moved over from another system, if they were. */
  imported: { firstImportedAt: string; creditsImportedAt: string | null; creditsImportKey: string | null } | null;
  /** Every change of the balance, oldest first. */
  ledger: LedgerEntry[];
  /** Every charge, and every hold that never became one, oldest first. */
  charges: CustomerCharge[];
  /** Every grant of credits that expire, also the ones that are used up. */
  expiringCreditGrants: CustomerExpiringCredits[];
  /** The items they own (`chargeOnce`). */
  items: CustomerItem[];
  /** The last days' requests, and the answers kept to replay if they're sent again. */
  requests: CustomerRequest[];
}

export interface CustomerCharge {
  reservationId: string;
  status: ReservationStatus;
  feature: string;
  itemKey: string | null;
  reservedCredits: number;
  /** Null until (and unless) the hold is charged. */
  chargedCredits: number | null;
  refundedCredits: number;
  metadata: Metadata;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerExpiringCredits {
  bucketId: string;
  grantedCredits: number;
  remainingCredits: number;
  reason: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface CustomerItem {
  feature: string;
  itemKey: string;
  creditsPaid: number;
  /** Null when the purchase was imported from another system. */
  reservationId: string | null;
  purchasedAt: string;
}

export interface CustomerRequest {
  idempotencyKey: string;
  endpoint: string;
  responseStatus: number;
  responseBody: unknown;
  createdAt: string;
}

export interface DeleteCustomerResult {
  tenantId: string;
  deletedAt: string;
  /** Until then the id can't be used again (`tenant_deleted`). */
  idBlockedUntil: string;
}

export interface CreditHoldOptions extends Omit<ReserveParams, "retryEndedHold"> {
  /**
   * Base idempotency key; `:reserve` is appended for the reservation call.
   * The same key charges once, and after an attempt that charged nothing it
   * can be used again. It doesn't stop the callback from running again: a
   * repeat after a successful charge runs it, charges nothing more, and
   * throws `idempotency_key_mismatch` if it reports another cost. To run the
   * work only once, use `chargeOnce` or check your own records first.
   */
  idempotencyKey?: string;
  /** Reason recorded when the hold is released because the callback threw. */
  releaseReason?: string;
}

export interface CreditHold {
  reservationId: string;
  /** The id to pass to `refund` once the charge is committed (the same as `reservationId`). */
  chargeId: string;
  tenantId: string;
  feature: string;
  estimateCredits: number;
  expiresAt: Date;
  /** Aborted when the hold's TTL elapses; pass it to your upstream calls. */
  signal: AbortSignal;
}

/** Return the credits actually used, or an object carrying a result too. */
export type HoldOutcome<T> = number | { cost: number; result?: T; metadata?: Metadata };

export interface CreditHoldResult<T> {
  result: T | undefined;
  /** What the callback reported using. */
  cost: number;
  /**
   * Usage that could not be charged: the cost went over the hold and the
   * tenant's balance could not cover the difference, so only the hold was
   * charged. 0 normally.
   */
  uncoveredCredits: number;
  reservation: ReserveAllowed;
  commit: CommitResult;
}

// ---------------------------------------------------------------------------
// chargeOnce
// ---------------------------------------------------------------------------

export interface ChargeOnceOptions {
  tenantId: string;
  /**
   * Names exactly one thing the tenant buys, e.g. `email:${personId}`.
   * Together with `feature` it is the item: the same key under another
   * feature is a different item, bought separately. Once paid, the tenant
   * owns it (for good, or for the account's `itemRetentionDays`); it never
   * unlocks anything for another tenant. Make it as narrow as what you
   * deliver (a key per company would sell every person there for the price
   * of one), and add a version if the item can change and should be paid for
   * again (`report:${id}:v2`).
   */
  itemKey: string;
  /** Default {@link DEFAULT_FEATURE}. Part of the item (see `itemKey`). */
  feature?: string;
  /** What the item costs. Charged in full once it is delivered. */
  credits: number;
  /**
   * How long the hold lives while `callback` runs. Default 60. Keep it
   * short: if your process dies mid-callback, the item can't be charged
   * again until the hold runs out.
   */
  ttlSeconds?: number;
  metadata?: Metadata;
  /** How long to wait while another request is charging the same item. Default 10 000 ms. */
  waitMs?: number;
  /** Reason recorded when the hold is released because the callback threw. */
  releaseReason?: string;
}

export interface ChargeOnceItem {
  tenantId: string;
  itemKey: string;
  feature: string;
  /**
   * The tenant has paid for this item before. Deliver it again without
   * charging (from your cache, if you keep one).
   */
  alreadyCharged: boolean;
  /**
   * The new hold, or the earlier reservation that paid for the item (`null`
   * when the purchase was imported from another system).
   */
  reservationId: string | null;
  /**
   * The id to pass to `refund`: of this charge, or of the earlier one that
   * paid for the item (`null` when the purchase was imported).
   */
  chargeId: string | null;
  /** Aborted when the hold's TTL elapses; pass it to your upstream calls. */
  signal: AbortSignal;
}

/** Returned from a `chargeOnce` callback via `noCharge()`: deliver, but don't bill. */
export class NoCharge<T> {
  readonly result: T;

  constructor(result: T) {
    this.result = result;
  }
}

/**
 * Return `noCharge(result)` from a `chargeOnce` callback when there is
 * nothing to bill for, e.g. a lookup that found nothing. The hold is
 * released, nothing is charged, and the item stays unpaid, so it is charged
 * the next time it is actually delivered.
 */
export function noCharge<T>(result: T): NoCharge<T> {
  return new NoCharge(result);
}

export interface ChargeOnceResult<T> {
  result: T;
  /** This call charged the tenant `creditsCharged` credits. */
  charged: boolean;
  /** The tenant had already paid for the item; nothing was charged now. */
  alreadyCharged: boolean;
  creditsCharged: number;
  /** `null` when the item was owned through an imported purchase. */
  reservationId: string | null;
  /** Set when this call charged. */
  commit?: CommitResult;
}

// ---------------------------------------------------------------------------
// importTenants (optional: moving customers over from another system)
// ---------------------------------------------------------------------------

/** Part of a customer's starting balance. */
export interface ImportCredit {
  amount: number;
  /** For credits that lapse (a monthly allowance). Must be in the future. */
  expiresAt?: Date | string;
  reason?: string;
}

/** Something the customer bought in the old system. `chargeOnce` treats it as paid. */
export interface ImportPurchase {
  itemKey: string;
  /**
   * The feature `chargeOnce` will use for this item (default
   * {@link DEFAULT_FEATURE}). It is part of the item: under a different
   * feature the same key is a different item, not covered by this purchase.
   */
  feature?: string;
  /** What they paid for it (at least 1). */
  credits: number;
  purchasedAt?: Date | string;
}

export interface ImportTenant {
  tenantId: string;
  /** Their balance in the old system. A tenant's balance can be imported once. */
  credits?: ImportCredit[];
  /**
   * What they already bought. Leave it out if `chargeOnce` should charge
   * for those items again; it can also be imported later on its own.
   */
  purchases?: ImportPurchase[];
}

export interface ImportOptions {
  /**
   * Names this import, e.g. `"from-stripe-2026-11"`. Run it again with the
   * same id and the same data (after a crash, say) and every customer already
   * imported is skipped. Use a new id for a later, different import.
   */
  importId: string;
  /** Called after each request, e.g. to log progress. */
  onProgress?: (progress: { tenantsDone: number; tenantsTotal: number }) => void;
  signal?: AbortSignal;
}

export interface ImportTenantResult {
  tenantId: string;
  /** `replayed`: imported by an earlier run with the same `importId`. */
  status: "imported" | "replayed" | "failed";
  grantedCredits: number;
  purchasesImported: number;
  /** Items the tenant had already paid for. */
  purchasesSkipped: number;
  skippedItemKeys: string[];
  /** The balance right after the import (a replay shows it as of then). */
  availableCredits?: number;
  /**
   * Set when `status` is `failed`, e.g. `credits_already_imported`,
   * `tenant_limit_reached`, `invalid_import`, or `item_charge_in_progress`
   * (one of its items was being charged; rerun once it settles).
   */
  error?: string;
  message?: string;
}

export interface ImportResult {
  imported: number;
  replayed: number;
  failed: number;
  /** One per tenant, in the order given. */
  tenants: ImportTenantResult[];
}

/** Server limits per import request; `importTenants` splits to stay under them. */
const IMPORT_TENANTS_PER_CALL = 100;
const IMPORT_PURCHASES_PER_CALL = 5_000;

// ---------------------------------------------------------------------------
// Account settings
// ---------------------------------------------------------------------------

/**
 * What a paid plan does with traffic above its limits:
 * - `flex` (the default): spikes are absorbed up to the plan's Flex ceiling
 *   instead of refused. An account above its plan's hourly line in 10 hours
 *   of a billing period moves up a plan, after a 72-hour notice its owner
 *   can decline (the next billing period then runs in `hard_cap`).
 * - `hard_cap`: actions above the plan's rate get a 429 `rate_limited` (with
 *   `Retry-After`), and the plan never changes on its own.
 */
export type PlanMode = "flex" | "hard_cap";

export interface AccountSettings {
  /**
   * How many days a tenant owns an item it bought through `chargeOnce` (or
   * that was imported). After that the item is charged again the next time.
   * The record is deleted 7 days later, so a value set by mistake can be
   * raised (or cleared) in that time and the items are owned again.
   * `null`: owned for good (the default).
   */
  itemRetentionDays: number | null;
  /**
   * The plan's mode (see `PlanMode`). The free plan is always `hard_cap`
   * (except during its grace period); `null` with a test key or on a custom
   * plan, which have fixed limits.
   */
  mode: PlanMode | null;
}

/** The settings to change; the ones left out stay as they are. */
export interface SettingsUpdate {
  itemRetentionDays?: number | null;
  /** Only on the Basic, Startup and Scale plans, and not with a test key. */
  mode?: PlanMode;
}

// ---------------------------------------------------------------------------
// Rate limits
// ---------------------------------------------------------------------------

/**
 * Where the account stands against an hourly limit on actions, which only
 * test keys (1,000 an hour) and some custom plans have; the standard plans
 * have per-minute limits instead (a 429 `rate_limited` with `Retry-After`).
 * An action is a call that adds or takes credits: each `addCredits`,
 * `charge`, `meter`, `chargeOnce`, `grant` and `reserve` counts once. Reads,
 * settings, imports, and the commit or release that finishes a charge don't
 * count. Actions over the limit fail with `hourly_limit_exceeded` until the
 * next hour (a custom plan may have a one-time grace period first, with a
 * higher limit until `graceEndsAt`).
 */
export interface RateLimitInfo {
  /** Actions allowed this hour (the grace limit while the grace period runs). */
  limit: number;
  remaining: number;
  /** When this hour's count resets. */
  resetAt: Date;
  /** Set while the grace period runs: upgrade before then. */
  graceEndsAt?: Date;
}

/**
 * Where the account's plan is heading, for whoever runs the account. Sent:
 * - when a free account has outgrown its plan: while its one-time grace
 *   period runs, and with refusals by its limits;
 * - on every response during the free trial;
 * - while a plan change is scheduled (`changeAt`): an upgrade after its
 *   72-hour notice, or a drop to a lower plan at the renewal;
 * - on refusals by a paid plan's limits in Hard Cap mode;
 * - on every response while a payment is due.
 * Test keys never get one.
 */
export interface UpgradeNotice {
  /**
   * The plan to move to:
   * - from free: `trial` (the 7-day free trial of Scale), or `basic` once the
   *   account has had its trial;
   * - during the trial: `basic`, `startup` or `scale`, the plan the traffic
   *   fits (frozen 2 days before the trial ends, when the owner is emailed the
   *   quote). The account moves to it, and is billed for it with the card it
   *   gave to start the trial, when the trial ends (`trialEndsAt`). (A trial
   *   that was cancelled says `free`.)
   * - a scheduled change (`changeAt`): the plan the account moves to then;
   * - when a paid plan is outgrown: `startup` (from basic), `scale` (from
   *   startup) or `paid` (a custom plan, from scale);
   * - while a payment is due (`paymentDueBy`): the plan being paid for.
   */
  plan: string;
  /** Set while a free account's grace period runs: upgrade before then. */
  graceEndsAt?: Date;
  /**
   * A web page where the account's owner gives a card:
   * - from free with `plan` `trial`: to start the 7-day free trial (nothing is
   *   charged until it ends);
   * - from free with `plan` `basic`: the account has had its trial, so the
   *   card moves it to the plan its last 7 days of traffic fit, billed at once;
   * - while a payment is due: to pay with a working card.
   */
  cardUrl?: string;
  /** During the trial: when it ends and the account moves to `plan`. */
  trialEndsAt?: Date;
  /**
   * When a scheduled change moves the account to `plan`: an upgrade 72
   * hours after its owner was emailed (they can decline it until then), or
   * a drop to a lower plan at the next renewal.
   */
  changeAt?: Date;
  /**
   * A payment failed: give a working card at `cardUrl` before then, or the
   * account moves to the free plan.
   */
  paymentDueBy?: Date;
}

function unixDate(headers: Headers, name: string): Date | undefined {
  const value = headers.get(name);
  return value === null ? undefined : new Date(Number(value) * 1000);
}

function parseUpgrade(headers: Headers): UpgradeNotice | undefined {
  const plan = headers.get("x-upgrade-to");
  if (plan === null) return undefined;
  const notice: UpgradeNotice = { plan };
  const graceEndsAt = unixDate(headers, "x-ratelimit-grace-ends");
  if (graceEndsAt) notice.graceEndsAt = graceEndsAt;
  const cardUrl = headers.get("x-card-url");
  if (cardUrl !== null) notice.cardUrl = cardUrl;
  const trialEndsAt = unixDate(headers, "x-trial-ends");
  if (trialEndsAt) notice.trialEndsAt = trialEndsAt;
  const paymentDueBy = unixDate(headers, "x-payment-due-by");
  if (paymentDueBy) notice.paymentDueBy = paymentDueBy;
  const changeAt = unixDate(headers, "x-plan-change-at");
  if (changeAt) notice.changeAt = changeAt;
  return notice;
}

function parseRateLimit(headers: Headers): RateLimitInfo | undefined {
  const limit = headers.get("x-ratelimit-limit");
  const remaining = headers.get("x-ratelimit-remaining");
  const reset = headers.get("x-ratelimit-reset");
  if (limit === null || remaining === null || reset === null) return undefined;
  const graceEnds = headers.get("x-ratelimit-grace-ends");
  return {
    limit: Number(limit),
    remaining: Number(remaining),
    resetAt: new Date(Number(reset) * 1000),
    ...(graceEnds !== null ? { graceEndsAt: new Date(Number(graceEnds) * 1000) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * The API answered with an error status. Notable codes: `invalid_api_key`
 * (401), `account_suspended` / `tenant_limit_reached` (403),
 * `item_charge_in_progress` / `import_in_progress` (409), `wallet_busy` /
 * `service_busy` (503, retried automatically),
 * `rate_limited` / `hourly_limit_exceeded` / `monthly_quota_exceeded` (429).
 */
export class StrictLedgerApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;
  /** From the `Retry-After` header on 429 responses. */
  readonly retryAfterSeconds: number | undefined;
  /** The account's hourly limit, if it has one. */
  readonly rateLimit: RateLimitInfo | undefined;
  /** Set when the account's plan is too small for what it's doing: the plan to move to. */
  readonly upgrade: UpgradeNotice | undefined;

  constructor(
    status: number,
    body: unknown,
    retryAfterSeconds?: number,
    rateLimit?: RateLimitInfo,
    upgrade?: UpgradeNotice,
  ) {
    const record = isRecord(body) ? body : {};
    const code = typeof record.error === "string" ? record.error : `http_${status}`;
    const detail = typeof record.message === "string" ? `: ${record.message}` : "";
    super(`StrictLedger API ${status} ${code}${detail}`);
    this.name = "StrictLedgerApiError";
    this.status = status;
    this.code = code;
    this.body = body;
    this.retryAfterSeconds = retryAfterSeconds;
    this.rateLimit = rateLimit;
    this.upgrade = upgrade;
  }
}

/** The tenant cannot cover the requested credits (HTTP 402). */
export class InsufficientCreditsError extends StrictLedgerApiError {
  readonly availableCredits: number;

  constructor(body: unknown, upgrade?: UpgradeNotice) {
    super(402, body, undefined, undefined, upgrade);
    this.name = "InsufficientCreditsError";
    const record = isRecord(body) ? body : {};
    this.availableCredits = typeof record.available_credits === "number" ? record.available_credits : 0;
  }
}

/** The request never produced an HTTP response (after all retries). */
export class StrictLedgerNetworkError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StrictLedgerNetworkError";
  }
}

// ---------------------------------------------------------------------------
// The simple functions: options and results
// ---------------------------------------------------------------------------

/** Makes `chargeOnce`'s item (see `ChargeOnceOptions`). */
export type ChargeOnceCallback<T> = (item: ChargeOnceItem) => Promise<T | NoCharge<T>> | T | NoCharge<T>;

export interface AddCreditsOptions {
  /** Make these credits expire then, e.g. at the end of a monthly allowance. */
  expiresAt?: Date | string;
  reason?: string;
  metadata?: Metadata;
  /**
   * Makes the call safe to repeat, even from another process: the same key
   * adds the credits once. Use something that names the top-up, such as an
   * invoice id.
   */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface ChargeResult {
  /** The customer's balance after the charge. */
  balance: number;
  /** Pass it to `refund` to give the charge back. Store it with the order. */
  chargeId: string;
}

export interface RefundOptions {
  /** How much to give back. Default: everything not refunded yet. */
  credits?: number;
  /** Also take back the item a `chargeOnce` charge paid for. */
  revokeItem?: boolean;
  reason?: string;
  metadata?: Metadata;
  /** Makes the refund safe to repeat, e.g. `refund:${orderId}`. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface RevokeGrantOptions {
  /** How much to take back. Default: everything of the grant that is unspent. */
  credits?: number;
  reason?: string;
  metadata?: Metadata;
  /** Makes the call safe to repeat, e.g. `revoke:${stripeRefundId}`. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface RevokeGrantResult {
  /** The customer's balance after it. */
  balance: number;
  /** Taken back by this call. */
  revokedCredits: number;
  /** Taken back from this grant so far, this call included. */
  totalRevokedCredits: number;
  /** What the grant gave. */
  grantedCredits: number;
  /** The REVOKE entry this call wrote. */
  ledgerEntryId: string;
}

export interface ChargeOptions {
  /** What the charge is for, e.g. `"report"`. Default {@link DEFAULT_FEATURE}. */
  feature?: string;
  metadata?: Metadata;
  /**
   * Makes the call safe to repeat, e.g. an order id: the same key charges
   * once. After an attempt that charged nothing (too few credits, a crash
   * halfway) the same key can be used to try again.
   */
  idempotencyKey?: string;
}

export interface MeterOptions {
  /** What the work is, e.g. `"report"`. Default {@link DEFAULT_FEATURE}. */
  feature?: string;
  /**
   * How long the work may take. Default 60. If it takes longer, nothing is
   * charged and `meter` throws, so set this above your slowest run.
   */
  ttlSeconds?: number;
  metadata?: Metadata;
  /**
   * The same key charges once, but `work` runs on every call: see
   * `CreditHoldOptions.idempotencyKey`. Usually best left out.
   */
  idempotencyKey?: string;
}

export interface SimpleChargeOnceOptions {
  /** Default {@link DEFAULT_FEATURE}. Part of the item: see `ChargeOnceOptions.itemKey`. */
  feature?: string;
  /** How long `produce` may take. Default 60. */
  ttlSeconds?: number;
  metadata?: Metadata;
  /** How long to wait while another request charges the same item. Default 10 000 ms. */
  waitMs?: number;
  releaseReason?: string;
}

/** One customer for `importCustomers`. */
export interface ImportCustomer {
  /** Your id for the customer: the `tenantId` you use in every other call. */
  id: string;
  /** Their balance in the old system. Imported once; later runs don't change it. */
  credits?: number;
  /**
   * Items they already bought, so `chargeOnce` won't charge them again. A
   * string is an item key under the default feature; use the object form
   * if you pass a `feature` to `chargeOnce`.
   */
  owns?: (string | { itemKey: string; feature?: string; credits?: number; purchasedAt?: Date | string })[];
}

export interface ImportCustomersOptions {
  /**
   * Leave it out: the default is the same on every run, so running an import
   * again only adds what's new. Set your own only to import different data
   * for customers imported in the last 7 days.
   */
  importId?: string;
  onProgress?: (progress: { tenantsDone: number; tenantsTotal: number }) => void;
  signal?: AbortSignal;
}

export interface ImportCustomersResult {
  /** Customers imported by this call. */
  imported: number;
  /** Customers an earlier run already imported (nothing changed for them). */
  alreadyImported: number;
  /** Customers with no credits and nothing owned: nothing to send. */
  skipped: number;
  /** Customers that could not be imported, and why. Fix them and run again. */
  failed: { id: string; error: string; message: string }[];
}

/** The `importId` `importCustomers` uses unless given one. */
const DEFAULT_IMPORT_ID = "strictledger-sdk-import";

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

interface RawResponse {
  status: number;
  body: Json;
  /** The upgrade notice of this response (not the client's latest). */
  upgrade: UpgradeNotice | undefined;
}

export class StrictLedgerClient {
  readonly #baseUrl: string;
  readonly #headers: Record<string, string>;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #retryDelayMs: number;
  #rateLimit: RateLimitInfo | undefined;
  #upgrade: UpgradeNotice | undefined;
  readonly #onUpgrade: ((notice: UpgradeNotice) => void | Promise<void>) | undefined;
  #lastUpgrade: string | undefined;
  readonly #testMode: boolean;

  constructor(options: StrictLedgerClientOptions) {
    // An empty string is a mistake (say, an unset env var), not a request for
    // the default: refuse it rather than quietly reach the hosted API.
    const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    if (!baseUrl) throw new TypeError("StrictLedgerClient: baseUrl is empty; omit it to use the hosted API");
    if (!options.apiKey) throw new TypeError("StrictLedgerClient: apiKey is required");
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new TypeError("StrictLedgerClient: no fetch implementation available; pass options.fetch");
    }
    this.#baseUrl = baseUrl.replace(/\/+$/, "");
    this.#headers = { ...options.headers, authorization: `Bearer ${options.apiKey}` };
    this.#fetch = fetchImpl;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.#retryDelayMs = options.retryDelayMs ?? 200;
    this.#onUpgrade = options.onUpgrade;
    // `tl_test_`: a test key from before the rename to StrictLedger.
    this.#testMode = options.apiKey.startsWith("sl_test_") || options.apiKey.startsWith("tl_test_");
  }

  /** True with a test key (`sl_test_…`): calls reach the account's test data. */
  get testMode(): boolean {
    return this.#testMode;
  }

  /**
   * Pass a new upgrade notice to `onUpgrade`, once per distinct notice. A
   * response without one doesn't reset this, so a notice that comes and goes
   * (on refusals only, say) is reported once, not each time it reappears.
   */
  #noteUpgrade(notice: UpgradeNotice | undefined): void {
    const onUpgrade = this.#onUpgrade;
    if (!notice || !onUpgrade) return;
    const fingerprint = JSON.stringify(notice);
    if (fingerprint === this.#lastUpgrade) return;
    this.#lastUpgrade = fingerprint;
    // After the current response is handled, and never into the caller's way.
    queueMicrotask(() => {
      try {
        Promise.resolve(onUpgrade(notice)).catch(() => {});
      } catch {
        // ignored: see `onUpgrade`
      }
    });
  }

  // -------------------------------------------------------------------------
  // The simple functions: one call each, and you get back what you need.
  // Everything below them is the full API, for more control.
  // -------------------------------------------------------------------------

  /**
   * Give a customer credits. Returns their new balance.
   *
   * @example
   * await ledger.addCredits("cus_123", 1000); // → 1000
   */
  async addCredits(tenantId: string, credits: number, options: AddCreditsOptions = {}): Promise<number> {
    if (!Number.isSafeInteger(credits) || credits <= 0) {
      throw new TypeError(`addCredits: credits must be a positive whole number, got ${String(credits)}`);
    }
    const { idempotencyKey, signal, ...grant } = options;
    const result = await this.grant({ tenantId, amount: credits, ...grant }, { idempotencyKey, signal });
    return result.availableCredits;
  }

  /**
   * Take credits from a customer's balance. Returns their new balance and
   * the charge's id, which `refund` takes to give it back.
   *
   * @example
   * const { balance, chargeId } = await ledger.charge("cus_123", 5); // balance → 995
   * @throws InsufficientCreditsError when the balance is too low; nothing is charged.
   */
  async charge(tenantId: string, credits: number, options: ChargeOptions = {}): Promise<ChargeResult> {
    if (!Number.isSafeInteger(credits) || credits <= 0) {
      throw new TypeError(`charge: credits must be a positive whole number, got ${String(credits)}`);
    }
    const { feature, metadata, idempotencyKey } = options;
    const hold = await this.reserve(
      { tenantId, feature, estimateCredits: credits, retryEndedHold: idempotencyKey === undefined ? undefined : true },
      { idempotencyKey: idempotencyKey === undefined ? undefined : `${idempotencyKey}:reserve` },
    );
    if (!hold.allowed) throw insufficientCredits(hold);
    const commit = await this.commit(
      { tenantId, reservationId: hold.reservationId, actualCreditsUsed: credits, metadata },
      { idempotencyKey: `${hold.reservationId}:commit` },
    );
    return { balance: commit.availableCredits, chargeId: hold.reservationId };
  }

  /**
   * Give back all or part of an earlier charge: the `chargeId` from `charge`,
   * or from the `hold` of `meter` or the item of `chargeOnce`. Returns the new
   * balance. The credits come back as permanent credits, and never more than
   * the charge took in total. Pass `revokeItem: true` to also take back the
   * item a `chargeOnce` charge paid for, so asking for it again charges again.
   * Safe to repeat with the same `idempotencyKey` (default: a new one per
   * call, reused by the client's own retries).
   *
   * @example
   * const { chargeId } = await ledger.charge("cus_123", 30);
   * await ledger.refund("cus_123", chargeId); // → the balance before the charge
   * @throws StrictLedgerApiError `refund_exceeds_charge` (422) when more is asked
   *   than is left to refund, `charge_not_refundable` (409) when the charge
   *   isn't committed, `reservation_not_found` (404) for another customer's id.
   */
  async refund(tenantId: string, chargeId: string, options: RefundOptions = {}): Promise<number> {
    const { credits, revokeItem, reason, metadata, idempotencyKey, signal } = options;
    if (credits !== undefined && (!Number.isSafeInteger(credits) || credits <= 0)) {
      throw new TypeError(`refund: credits must be a positive whole number, got ${String(credits)}`);
    }
    const { body } = await this.#post(
      "/v1/credits/refund",
      stripUndefined({
        tenant_id: tenantId,
        reservation_id: chargeId,
        credits,
        revoke_item: revokeItem,
        reason,
        metadata,
      }),
      { idempotencyKey, signal },
    );
    return num(body.available_credits);
  }

  /**
   * Take back what is still unspent of a grant, for example when the payment
   * that bought the credits is refunded or disputed. `grantId` is the
   * `ledgerEntryId` that `grant` returned (store it with the payment), or the
   * `id` of the GRANT entry in `getWallet` or `exportLedger`.
   *
   * Only unspent credits come back, and never more than the grant gave in
   * total. For credits that expire, that is what is left of the grant's own
   * credits (nothing once they have expired). For credits that never expire,
   * which are pooled, it is what is left of the grant, up to the customer's
   * permanent credits. Credits held by a pending charge become revocable once
   * it finishes. Returns the new balance and how much was taken back.
   *
   * @example
   * const { ledgerEntryId } = await ledger.grant({ tenantId: "cus_123", amount: 1000 });
   * // ... the payment is refunded later:
   * await ledger.revokeGrant("cus_123", ledgerEntryId, { reason: "payment refunded" });
   * @throws StrictLedgerApiError `revoke_exceeds_unspent` (422) when nothing,
   *   or less than `credits`, is unspent (see `error.body.revocable_credits`);
   *   `grant_not_found` (404) for an id that is not this customer's grant;
   *   `wallet_not_found` (404) for a customer never given credits.
   */
  async revokeGrant(tenantId: string, grantId: string, options: RevokeGrantOptions = {}): Promise<RevokeGrantResult> {
    const { credits, reason, metadata, idempotencyKey, signal } = options;
    if (credits !== undefined && (!Number.isSafeInteger(credits) || credits <= 0)) {
      throw new TypeError(`revokeGrant: credits must be a positive whole number, got ${String(credits)}`);
    }
    const { body } = await this.#post(
      "/v1/credits/revoke",
      { tenant_id: tenantId, grant_id: grantId, credits, reason, metadata },
      { idempotencyKey, signal },
    );
    return {
      balance: num(body.available_credits),
      revokedCredits: num(body.revoked_credits),
      totalRevokedCredits: num(body.total_revoked_credits),
      grantedCredits: num(body.granted_credits),
      ledgerEntryId: str(body.ledger_entry_id),
    };
  }

  /**
   * A customer's spendable credits: 0 for a customer who has never been given
   * any.
   *
   * @example
   * await ledger.getBalance("cus_123"); // → 995
   */
  async getBalance(tenantId: string, options: Pick<RequestOptions, "signal"> = {}): Promise<number> {
    try {
      return (await this.getWallet(tenantId, options)).availableCredits;
    } catch (error) {
      if (error instanceof StrictLedgerApiError && error.code === "wallet_not_found") return 0;
      throw error;
    }
  }

  /**
   * Run work whose cost you only know afterwards, and charge what it used.
   * `maxCredits` is held while it runs, so the customer can't overspend.
   * Report usage with `use(credits)`; calls add up. If `work` never calls
   * `use`, the full `maxCredits` is charged. If `work` throws, nothing is
   * charged and the error is rethrown. Returns what `work` returns.
   *
   * Usage above `maxCredits` is taken from the balance when it can cover it.
   *
   * @example
   * const report = await ledger.meter("cus_123", 50, async (use) => {
   *   const r = await generateReport();
   *   use(r.creditsUsed);
   *   return r;
   * });
   * @throws InsufficientCreditsError when the customer can't cover `maxCredits`; `work` doesn't run.
   */
  async meter<T>(
    tenantId: string,
    maxCredits: number,
    work: (use: (credits: number) => void, hold: CreditHold) => Promise<T> | T,
    options: MeterOptions = {},
  ): Promise<T> {
    if (!Number.isSafeInteger(maxCredits) || maxCredits <= 0) {
      throw new TypeError(`meter: maxCredits must be a positive whole number, got ${String(maxCredits)}`);
    }
    let used: number | undefined;
    const use = (credits: number): void => {
      if (!Number.isSafeInteger(credits) || credits < 0) {
        throw new TypeError(`meter: use() takes a whole number of credits, 0 or more, got ${String(credits)}`);
      }
      used = (used ?? 0) + credits;
    };
    const { feature, ttlSeconds, metadata, idempotencyKey } = options;
    const { result } = await this.withCreditHold<T>(
      { tenantId, feature, estimateCredits: maxCredits, ttlSeconds, metadata, idempotencyKey },
      async (hold) => {
        const result = await work(use, hold);
        return { cost: used ?? maxCredits, result };
      },
    );
    return result as T;
  }

  /**
   * Move customers over from another billing system: their balance, and what
   * they already bought so `chargeOnce` doesn't charge for it again.
   * Optional: nothing else needs it. Pass any number of customers. It's safe
   * to run again: customers already imported are never added twice.
   *
   * @example
   * const { imported, failed } = await ledger.importCustomers([
   *   { id: "cus_123", credits: 520, owns: ["email:p_981"] },
   *   { id: "cus_456", credits: 100 },
   * ]);
   */
  async importCustomers(
    customers: ImportCustomer[],
    options: ImportCustomersOptions = {},
  ): Promise<ImportCustomersResult> {
    const tenants: ImportTenant[] = [];
    for (const customer of customers) {
      const { id, credits } = customer;
      if (credits !== undefined && (!Number.isSafeInteger(credits) || credits < 0)) {
        throw new TypeError(`importCustomers: customer ${id} has credits that are not a whole number, 0 or more`);
      }
      const purchases: ImportPurchase[] = (customer.owns ?? []).map((item) =>
        typeof item === "string"
          ? { itemKey: item, credits: 1 }
          : { itemKey: item.itemKey, feature: item.feature, credits: item.credits ?? 1, purchasedAt: item.purchasedAt },
      );
      if (!credits && purchases.length === 0) continue; // nothing to import
      tenants.push({
        tenantId: id,
        ...(credits ? { credits: [{ amount: credits }] } : {}),
        ...(purchases.length ? { purchases } : {}),
      });
    }
    const skipped = customers.length - tenants.length;
    if (tenants.length === 0) return { imported: 0, alreadyImported: 0, skipped, failed: [] };

    const report = await this.importTenants(tenants, {
      importId: options.importId ?? DEFAULT_IMPORT_ID,
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return {
      imported: report.imported,
      alreadyImported: report.replayed,
      skipped,
      failed: report.tenants
        .filter((t) => t.status === "failed")
        .map((t) => ({ id: t.tenantId, error: t.error ?? "unknown_error", message: t.message ?? "" })),
    };
  }

  // -------------------------------------------------------------------------
  // The full API
  // -------------------------------------------------------------------------

  /**
   * Add credits to a tenant's wallet (creates the wallet if needed). Pass
   * `expiresAt` for credits that lapse, such as a monthly allowance.
   */
  async grant(params: GrantParams, options: RequestOptions = {}): Promise<GrantResult> {
    const { body } = await this.#post(
      "/v1/credits/grant",
      {
        tenant_id: params.tenantId,
        amount: params.amount,
        reason: params.reason,
        metadata: params.metadata,
        expires_at: params.expiresAt instanceof Date ? params.expiresAt.toISOString() : params.expiresAt,
      },
      options,
    );
    return {
      tenantId: str(body.tenant_id),
      availableCredits: num(body.available_credits),
      reservedCredits: num(body.reserved_credits),
      expiringCredits: num(body.expiring_credits),
      grantedCredits: num(body.granted_credits),
      ledgerEntryId: str(body.ledger_entry_id),
      updatedAt: str(body.updated_at),
      ...(typeof body.bucket_id === "string" ? { bucketId: body.bucket_id, expiresAt: str(body.expires_at) } : {}),
    };
  }

  /**
   * Place a hold on credits before doing metered work. Resolves with
   * `{ allowed: false }` (instead of throwing) when the balance is too low.
   */
  async reserve(params: ReserveParams, options: RequestOptions = {}): Promise<ReserveResult> {
    const { status, body, upgrade } = await this.#post(
      "/v1/credits/reserve",
      {
        tenant_id: params.tenantId,
        feature: params.feature ?? DEFAULT_FEATURE,
        estimate_credits: params.estimateCredits,
        ttl_seconds: params.ttlSeconds,
        metadata: params.metadata ?? {},
        // Only when on, so a server that predates it still takes the rest.
        retry_ended_hold: params.retryEndedHold || undefined,
      },
      options,
      [402],
    );
    if (status === 402) {
      return {
        allowed: false,
        error: "insufficient_credits",
        availableCredits: num(body.available_credits),
        requestedCredits: num(body.requested_credits),
        ...(upgrade ? { upgrade } : {}),
      };
    }
    return {
      allowed: true,
      reservationId: str(body.reservation_id),
      remainingAvailable: num(body.remaining_available),
      reservedBalance: num(body.reserved_balance),
      expiresAt: str(body.expires_at),
    };
  }

  /**
   * Settle a reservation with the credits actually used. Unused credits are
   * refunded; usage above the hold is deducted from the available balance
   * (throws `InsufficientCreditsError` if that is not possible).
   */
  async commit(params: CommitParams, options: RequestOptions = {}): Promise<CommitResult> {
    const { body } = await this.#post(
      "/v1/credits/commit",
      {
        tenant_id: params.tenantId,
        reservation_id: params.reservationId,
        actual_credits_used: params.actualCreditsUsed,
        metadata: params.metadata ?? {},
      },
      options,
    );
    return {
      reservationId: str(body.reservation_id),
      status: "COMMITTED",
      reservedAmount: num(body.reserved_amount),
      committedAmount: num(body.committed_amount),
      refundedCredits: num(body.refunded_credits),
      overageCredits: num(body.overage_credits),
      expiredCredits: num(body.expired_credits ?? 0),
      availableCredits: num(body.available_credits),
      reservedCredits: num(body.reserved_credits),
      expiringCredits: num(body.expiring_credits ?? 0),
    };
  }

  /** Cancel a reservation and return the whole hold to the available balance. */
  async release(params: ReleaseParams, options: RequestOptions = {}): Promise<ReleaseResult> {
    const { body } = await this.#post(
      "/v1/credits/release",
      { tenant_id: params.tenantId, reservation_id: params.reservationId, reason: params.reason },
      options,
    );
    return {
      reservationId: str(body.reservation_id),
      status: "RELEASED",
      releasedCredits: num(body.released_credits),
      expiredCredits: num(body.expired_credits ?? 0),
      availableCredits: num(body.available_credits),
      reservedCredits: num(body.reserved_credits),
      expiringCredits: num(body.expiring_credits ?? 0),
    };
  }

  /** Current balances plus the 20 most recent ledger entries. */
  async getWallet(tenantId: string, options: Pick<RequestOptions, "signal"> = {}): Promise<Wallet> {
    const { body } = await this.#request(
      "GET",
      `/v1/tenants/${encodeURIComponent(tenantId)}/wallet`,
      undefined,
      undefined,
      options.signal,
      [],
    );
    const ledger = Array.isArray(body.recent_ledger) ? body.recent_ledger : [];
    const buckets = Array.isArray(body.credit_buckets) ? body.credit_buckets : [];
    return {
      tenantId: str(body.tenant_id),
      availableCredits: num(body.available_credits),
      reservedCredits: num(body.reserved_credits),
      expiringCredits: num(body.expiring_credits ?? 0),
      permanentCredits: num(body.permanent_credits ?? body.available_credits),
      nextExpiryAt: typeof body.next_expiry_at === "string" ? body.next_expiry_at : null,
      creditBuckets: buckets.filter(isRecord).map(toCreditBucket),
      updatedAt: str(body.updated_at),
      recentLedger: ledger.filter(isRecord).map(toLedgerEntry),
    };
  }

  /**
   * One page of the account's ledger: every customer's entries, or one
   * customer's with `tenantId`. Use `exportLedger` to get every page.
   *
   * Entries come in about the order they were written; sort by `createdAt`
   * for the exact order. An entry shows up once the requests that were in
   * flight when it was written have finished (usually well under a second),
   * so paging by cursor never skips one. For incremental sync, use the
   * cursor, not `since`. A page costs one of the plan's reads per 100 rows
   * of `limit`.
   *
   * @throws StrictLedgerApiError `invalid_cursor` (400) for a cursor from
   *   before a database move: export again without one.
   */
  async listLedger(params: ListLedgerParams = {}, options: Pick<RequestOptions, "signal"> = {}): Promise<LedgerPage> {
    const query = queryString({
      cursor: params.cursor,
      since: toIso(params.since),
      tenant_id: params.tenantId,
      idempotency_key: params.idempotencyKey,
      limit: params.limit,
    });
    const { body } = await this.#request("GET", `/v1/ledger${query}`, undefined, undefined, options.signal, []);
    return {
      entries: (Array.isArray(body.entries) ? body.entries : []).filter(isRecord).map(toLedgerEntry),
      nextCursor: typeof body.next_cursor === "string" ? body.next_cursor : null,
      hasMore: body.has_more === true,
    };
  }

  /**
   * Every page of the ledger from `cursor` (or `since`, or the start), until
   * there are no more for now. Store the last page's `nextCursor` to continue
   * from there next time; the last page can be empty.
   *
   * @example
   * let cursor = await loadCursor(); // undefined the first time
   * for await (const page of ledger.exportLedger({ cursor })) {
   *   await saveEntries(page.entries);
   *   if (page.nextCursor) await saveCursor(page.nextCursor);
   * }
   */
  async *exportLedger(params: ListLedgerParams = {}, options: Pick<RequestOptions, "signal"> = {}): AsyncGenerator<LedgerPage> {
    let page = await this.listLedger(params, options);
    yield page;
    while (page.hasMore && page.nextCursor !== null) {
      page = await this.listLedger({ ...params, cursor: page.nextCursor }, options);
      yield page;
    }
  }

  /** One page of the account's customers and their balances, in `tenantId` order. */
  async listBalances(params: ListBalancesParams = {}, options: Pick<RequestOptions, "signal"> = {}): Promise<BalancePage> {
    const query = queryString({ cursor: params.cursor, limit: params.limit });
    const { body } = await this.#request("GET", `/v1/tenants${query}`, undefined, undefined, options.signal, []);
    return {
      tenants: (Array.isArray(body.tenants) ? body.tenants : []).filter(isRecord).map(toTenantBalance),
      nextCursor: typeof body.next_cursor === "string" ? body.next_cursor : null,
      hasMore: body.has_more === true,
    };
  }

  /**
   * Every customer and their balances, a page at a time.
   *
   * @example
   * for await (const page of ledger.exportBalances()) {
   *   for (const t of page.tenants) console.log(t.tenantId, t.availableCredits);
   * }
   */
  async *exportBalances(params: ListBalancesParams = {}, options: Pick<RequestOptions, "signal"> = {}): AsyncGenerator<BalancePage> {
    let page = await this.listBalances(params, options);
    yield page;
    while (page.hasMore && page.nextCursor !== null) {
      page = await this.listBalances({ ...params, cursor: page.nextCursor }, options);
      yield page;
    }
  }

  /**
   * Everything stored about one customer: balances, ledger, charges, expiring
   * credits, items and recent requests. For when they ask you what you have
   * about them (GDPR), or want a copy: the result is plain data, ready for
   * `JSON.stringify`.
   *
   * It reads every page and holds it all in memory. A page of 1,000 records
   * costs 10 of the plan's reads.
   *
   * @throws StrictLedgerApiError `wallet_not_found` (404) if there is no such
   *   customer.
   */
  async getCustomerData(tenantId: string, options: Pick<RequestOptions, "signal"> = {}): Promise<CustomerData> {
    const path = `/v1/tenants/${encodeURIComponent(tenantId)}/data`;
    const records: Json[] = [];
    let cursor: string | undefined;
    for (;;) {
      const query = queryString({ cursor, limit: 1000 });
      const { body } = await this.#request("GET", `${path}${query}`, undefined, undefined, options.signal, []);
      if (Array.isArray(body.records)) records.push(...body.records.filter(isRecord));
      if (body.has_more === true && typeof body.next_cursor === "string") {
        cursor = body.next_cursor;
        continue;
      }
      const of = (type: string) => records.filter((r) => r.type === type);
      const imported = isRecord(body.imported) ? body.imported : null;
      return {
        tenantId: str(body.tenant_id),
        availableCredits: num(body.available_credits),
        reservedCredits: num(body.reserved_credits),
        expiringCredits: num(body.expiring_credits),
        permanentCredits: num(body.permanent_credits),
        updatedAt: str(body.updated_at),
        imported: imported && {
          firstImportedAt: str(imported.first_imported_at),
          creditsImportedAt: strOrNull(imported.credits_imported_at),
          creditsImportKey: strOrNull(imported.credits_import_key),
        },
        ledger: of("ledger_entry").map(toLedgerEntry),
        charges: of("charge").map((r) => ({
          reservationId: str(r.reservation_id),
          status: str(r.status) as ReservationStatus,
          feature: str(r.feature),
          itemKey: strOrNull(r.item_key),
          reservedCredits: num(r.reserved_credits),
          chargedCredits: typeof r.charged_credits === "number" ? r.charged_credits : null,
          refundedCredits: num(r.refunded_credits),
          metadata: isRecord(r.metadata) ? r.metadata : {},
          expiresAt: str(r.expires_at),
          createdAt: str(r.created_at),
          updatedAt: str(r.updated_at),
        })),
        expiringCreditGrants: of("expiring_credits").map((r) => ({
          bucketId: str(r.bucket_id),
          grantedCredits: num(r.granted_credits),
          remainingCredits: num(r.remaining_credits),
          reason: strOrNull(r.reason),
          expiresAt: str(r.expires_at),
          createdAt: str(r.created_at),
        })),
        items: of("item").map((r) => ({
          feature: str(r.feature),
          itemKey: str(r.item_key),
          creditsPaid: num(r.credits_paid),
          reservationId: strOrNull(r.reservation_id),
          purchasedAt: str(r.purchased_at),
        })),
        requests: of("request").map((r) => ({
          idempotencyKey: str(r.idempotency_key),
          endpoint: str(r.endpoint),
          responseStatus: num(r.response_status),
          responseBody: r.response_body,
          createdAt: str(r.created_at),
        })),
      };
    }
  }

  /**
   * Delete a customer and everything stored about them, for good: balance,
   * credits, ledger, charges, items and requests. For when they ask to be
   * erased (GDPR). **This can't be undone**, so save what you need first
   * (`getCustomerData`), such as records your bookkeeping has to keep.
   *
   * Credits they have left are lost. Work under way for them can't be charged
   * any more: `commit` answers `wallet_not_found`.
   *
   * A webhook that is delivered late can't bring them back: for 30 days the
   * id gets no new balance, and `addCredits` or `grant` for it throws
   * `tenant_deleted` (410). Only a hash of the id is kept for that. Safe to
   * call again in that time: it answers the same.
   *
   * It waits up to 5 minutes for a customer with a very long history. If it
   * throws anyway (a timeout, `wallet_busy`), the deletion may still finish:
   * call it again until it answers.
   *
   * @throws StrictLedgerApiError `wallet_not_found` (404) if there is no such
   *   customer, so a mistyped id is noticed. Such an id isn't blocked: a first
   *   payment that arrives later still gives it credits.
   */
  async deleteCustomer(tenantId: string, options: Pick<RequestOptions, "signal"> = {}): Promise<DeleteCustomerResult> {
    // An empty id would be another address, not a customer.
    if (!tenantId) throw new TypeError("deleteCustomer: tenantId is empty");
    const path = `/v1/tenants/${encodeURIComponent(tenantId)}`;
    // A long history takes a while, and a retry would only wait behind it.
    const { body } = await this.#request("DELETE", path, undefined, undefined, options.signal, [], 300_000);
    return {
      tenantId: str(body.tenant_id),
      deletedAt: str(body.deleted_at),
      idBlockedUntil: str(body.id_blocked_until),
    };
  }

  /**
   * Reserve credits, run `callback`, then commit what it reports using. If the
   * callback throws, the hold is released and the original error is rethrown.
   *
   * If the process dies mid-callback, the hold is returned by itself after
   * `ttlSeconds`, so credits are never stranded.
   *
   * If the cost goes over the hold and the balance cannot cover the rest, the
   * hold itself is charged and the shortfall is in `uncoveredCredits`. If the
   * callback outlives `ttlSeconds`, the hold is gone and the commit throws
   * (`reservation_not_pending`): nothing was charged, so don't deliver.
   *
   * @throws InsufficientCreditsError when the reservation is denied.
   */
  async withCreditHold<T = undefined>(
    options: CreditHoldOptions,
    callback: (hold: CreditHold) => Promise<HoldOutcome<T>> | HoldOutcome<T>,
  ): Promise<CreditHoldResult<T>> {
    const { idempotencyKey, releaseReason, ...reserveParams } = options;
    const reservation = await this.reserve(
      // The callback runs before the commit, so it must not start on a hold
      // that an earlier attempt under this key released or let expire.
      { ...reserveParams, retryEndedHold: idempotencyKey ? true : undefined },
      { idempotencyKey: idempotencyKey ? `${idempotencyKey}:reserve` : undefined },
    );
    if (!reservation.allowed) throw insufficientCredits(reservation);

    const { reservationId } = reservation;
    const expiresAt = new Date(reservation.expiresAt);
    const expiry = holdExpiry(reservationId, expiresAt);

    let outcome: HoldOutcome<T>;
    try {
      outcome = await callback({
        reservationId,
        chargeId: reservationId,
        tenantId: options.tenantId,
        feature: options.feature ?? DEFAULT_FEATURE,
        estimateCredits: options.estimateCredits,
        expiresAt,
        signal: expiry.signal,
      });
    } catch (error) {
      expiry.clear();
      await this.#releaseQuietly(options.tenantId, reservationId, releaseReason ?? errorReason(error));
      throw error;
    }
    expiry.clear();

    const normalized = typeof outcome === "number" ? { cost: outcome } : outcome;
    const cost = normalized?.cost;
    if (typeof cost !== "number" || !Number.isSafeInteger(cost) || cost < 0) {
      await this.#releaseQuietly(options.tenantId, reservationId, "invalid_cost_reported");
      throw new TypeError(
        `withCreditHold: callback must return a non-negative integer cost, got ${String(cost)}`,
      );
    }

    const metadata = typeof outcome === "number" ? undefined : outcome.metadata;
    let commit: CommitResult;
    let uncoveredCredits = 0;
    try {
      commit = await this.commit(
        { tenantId: options.tenantId, reservationId, actualCreditsUsed: cost, metadata },
        { idempotencyKey: `${reservationId}:commit` },
      );
    } catch (error) {
      // The work is done but the balance cannot cover what it used beyond
      // the hold. Charging nothing would hand it out free, so charge the
      // hold (always covered) and report the rest.
      if (!(error instanceof InsufficientCreditsError) || cost <= options.estimateCredits) throw error;
      commit = await this.commit(
        { tenantId: options.tenantId, reservationId, actualCreditsUsed: options.estimateCredits, metadata },
        { idempotencyKey: `${reservationId}:commit-held` },
      );
      uncoveredCredits = cost - options.estimateCredits;
    }
    return {
      result: typeof outcome === "number" ? undefined : outcome.result,
      cost,
      uncoveredCredits,
      reservation,
      commit,
    };
  }

  /**
   * Charge a tenant for one item once, however many times it is asked for:
   * reserve `credits`, run `callback` to produce the item, then commit. If
   * the tenant has paid for `itemKey` before, `callback` runs with
   * `alreadyCharged: true` and nothing is charged, so a customer whose own
   * code crashed after getting the item can fetch it again for free.
   *
   * None of this lets an end user get an item without paying:
   * - It counts as paid only once the commit succeeds. If `callback` throws,
   *   returns `noCharge(...)`, or outlives the hold's TTL, nothing is paid and
   *   the next request charges again.
   * - Requests racing for the same item cannot all get it free or all pay:
   *   one holds the charge and the others wait for it (up to `waitMs`), then
   *   get the item as already paid, or charge it themselves if that attempt
   *   failed. After `waitMs` this throws `StrictLedgerApiError` with code
   *   `item_charge_in_progress`.
   * - Owned items are per tenant. An item is (feature, itemKey): the same key
   *   under another feature is a different item and is charged separately.
   *
   * Owned items last forever unless the account sets `itemRetentionDays`
   * (see `updateSettings`); after that many days the item is charged again.
   *
   * Hand the result to your user only after this resolves, not from inside
   * `callback`: if the commit fails, this throws and nothing was paid.
   *
   * Items bought before you moved to StrictLedger are charged again, unless
   * you import them with `importTenants` (optional).
   *
   * @throws InsufficientCreditsError when the tenant cannot cover `credits`.
   */
  chargeOnce<T>(options: ChargeOnceOptions, callback: ChargeOnceCallback<T>): Promise<ChargeOnceResult<T>>;
  /**
   * Charge a tenant `credits` for an item the first time they get it; every
   * time after that it's free. `produce` makes the item; you get back what it
   * returns. Return `noCharge(value)` from it to deliver without billing.
   *
   * @example
   * const email = await ledger.chargeOnce("cus_123", `email:${personId}`, 1, () => lookUpEmail(personId));
   * @throws InsufficientCreditsError when the tenant cannot pay for it.
   */
  chargeOnce<T>(
    tenantId: string,
    itemKey: string,
    credits: number,
    produce: ChargeOnceCallback<T>,
    options?: SimpleChargeOnceOptions,
  ): Promise<T>;
  async chargeOnce<T>(
    first: string | ChargeOnceOptions,
    second: string | ChargeOnceCallback<T>,
    credits?: number,
    produce?: ChargeOnceCallback<T>,
    options: SimpleChargeOnceOptions = {},
  ): Promise<T | ChargeOnceResult<T>> {
    if (typeof first === "string") {
      if (typeof second !== "string" || typeof credits !== "number" || typeof produce !== "function") {
        throw new TypeError("chargeOnce: call it as chargeOnce(tenantId, itemKey, credits, produce)");
      }
      const { result } = await this.#chargeOnce({ ...options, tenantId: first, itemKey: second, credits }, produce);
      return result;
    }
    if (typeof second !== "function") throw new TypeError("chargeOnce: the second argument must be a function");
    return this.#chargeOnce(first, second);
  }

  async #chargeOnce<T>(options: ChargeOnceOptions, callback: ChargeOnceCallback<T>): Promise<ChargeOnceResult<T>> {
    const { tenantId, itemKey, credits } = options;
    const feature = options.feature ?? DEFAULT_FEATURE;
    if (!Number.isSafeInteger(credits) || credits <= 0) {
      throw new TypeError(`chargeOnce: credits must be a positive integer, got ${String(credits)}`);
    }
    const reservation = await this.#reserveItem({ ...options, feature });
    const { reservationId } = reservation;

    if (reservation.alreadyCharged) {
      const outcome = await callback({
        tenantId,
        itemKey,
        feature,
        alreadyCharged: true,
        reservationId,
        chargeId: reservationId,
        signal: new AbortController().signal,
      });
      return {
        result: outcome instanceof NoCharge ? outcome.result : outcome,
        charged: false,
        alreadyCharged: true,
        creditsCharged: 0,
        reservationId,
      };
    }

    if (reservationId === null) throw new StrictLedgerApiError(200, { error: "unexpected_response", message: "no reservation id for a new hold" });
    const expiry = holdExpiry(reservationId, new Date(reservation.expiresAt));
    let outcome: T | NoCharge<T>;
    try {
      outcome = await callback({
        tenantId,
        itemKey,
        feature,
        alreadyCharged: false,
        reservationId,
        chargeId: reservationId,
        signal: expiry.signal,
      });
    } catch (error) {
      expiry.clear();
      await this.#releaseQuietly(tenantId, reservationId, options.releaseReason ?? errorReason(error));
      throw error;
    }
    expiry.clear();

    if (outcome instanceof NoCharge) {
      await this.#releaseQuietly(tenantId, reservationId, "not_charged");
      return { result: outcome.result, charged: false, alreadyCharged: false, creditsCharged: 0, reservationId };
    }
    const commit = await this.commit(
      { tenantId, reservationId, actualCreditsUsed: credits },
      { idempotencyKey: `${reservationId}:commit` },
    );
    return { result: outcome, charged: true, alreadyCharged: false, creditsCharged: credits, reservationId, commit };
  }

  /**
   * Optional: move customers over from another billing system. Nothing else
   * in the SDK needs it; `chargeOnce` works the same with or without an
   * import. Per customer, import their balance, what they already bought, or
   * both.
   *
   * Any number of customers can be passed. They are sent 100 per request
   * (and at most 5 000 purchases per request; a customer with more is spread
   * over follow-up requests). Imports do not count toward the account's
   * limits.
   *
   * Safe to rerun, at any time: with the same `importId` and data, customers
   * already imported are skipped (`replayed`), so a crash halfway costs
   * nothing.
   * A customer whose data changed since is refused (`idempotency_key_mismatch`)
   * rather than imported twice. Customers that fail are reported, not thrown,
   * and do not stop the rest; fix them and rerun with the same `importId`.
   *
   * Switch a customer over only after they are imported, and stop spending in
   * the old system first, or their credits could be spent in both.
   */
  async importTenants(tenants: ImportTenant[], options: ImportOptions): Promise<ImportResult> {
    const { importId } = options;
    if (!importId || !/^[\x21-\x7e]{1,200}$/.test(importId)) {
      throw new TypeError("importTenants: importId must be 1-200 visible ASCII characters");
    }
    const seen = new Set<string>();
    for (const t of tenants) {
      if (!t.tenantId) throw new TypeError("importTenants: every tenant needs a tenantId");
      if (seen.has(t.tenantId)) throw new TypeError(`importTenants: tenant ${t.tenantId} appears twice`);
      seen.add(t.tenantId);
      if (!t.credits?.length && !t.purchases?.length) {
        throw new TypeError(`importTenants: tenant ${t.tenantId} has neither credits nor purchases`);
      }
      // Checked up front so a bad row fails before anything is sent, not halfway.
      for (const c of t.credits ?? []) {
        if (!Number.isSafeInteger(c.amount) || c.amount <= 0) {
          throw new TypeError(`importTenants: tenant ${t.tenantId} has a credit amount that is not a positive integer`);
        }
      }
      const items = new Set<string>();
      for (const p of t.purchases ?? []) {
        if (!p.itemKey || p.feature === "" || !Number.isSafeInteger(p.credits) || p.credits <= 0) {
          throw new TypeError(`importTenants: tenant ${t.tenantId} has a purchase without itemKey or positive credits, or with an empty feature`);
        }
        const feature = p.feature ?? DEFAULT_FEATURE;
        const item = JSON.stringify([feature, p.itemKey]);
        if (items.has(item)) throw new TypeError(`importTenants: tenant ${t.tenantId} has item ${p.itemKey} (${feature}) twice`);
        items.add(item);
      }
    }

    // Each tenant becomes one or more parts: part 0 carries its credits and
    // first purchases, further parts the rest. Parts depend only on the
    // tenant's own data, and part n is always sent under the same key, so a
    // rerun with the same input replays instead of importing again.
    const parts: Json[][] = [];
    tenants.forEach((t) => {
      const purchases = (t.purchases ?? []).map((p) => ({
        item_key: p.itemKey,
        feature: p.feature ?? DEFAULT_FEATURE,
        credits: p.credits,
        purchased_at: toIso(p.purchasedAt),
      }));
      const chunks: (typeof purchases)[] = [];
      for (let i = 0; i < purchases.length; i += IMPORT_PURCHASES_PER_CALL) {
        chunks.push(purchases.slice(i, i + IMPORT_PURCHASES_PER_CALL));
      }
      const credits = (t.credits ?? []).map((c) => ({ amount: c.amount, expires_at: toIso(c.expiresAt), reason: c.reason }));
      const count = Math.max(1, chunks.length);
      for (let n = 0; n < count; n++) {
        const entry: Json = { tenant_id: t.tenantId };
        if (n === 0 && credits.length) entry.credits = credits.map(stripUndefined);
        if (chunks[n]?.length) entry.purchases = chunks[n]!.map(stripUndefined);
        (parts[n] ??= []).push(entry);
      }
    });

    const results = new Map<string, ImportTenantResult>();
    let done = 0;
    for (const [n, entries] of parts.entries()) {
      const key = n === 0 ? importId : `${importId}:part${n + 1}`;
      // A tenant whose earlier part failed is not continued.
      const pending = entries.filter((e) => results.get(str(e.tenant_id))?.status !== "failed");
      for (const batch of batches(pending)) {
        let list: Json[];
        try {
          const { body } = await this.#request("POST", "/v1/import", { tenants: batch }, key, options.signal, [], 300_000);
          list = Array.isArray(body.results) ? body.results.filter(isRecord) : [];
        } catch (error) {
          if (options.signal?.aborted) throw error;
          // Retries are already spent. Report this request's tenants as
          // failed and carry on; a rerun with the same importId replays what
          // went through and retries the rest.
          const code = error instanceof StrictLedgerApiError ? error.code : "network_error";
          const message = error instanceof Error ? error.message : String(error);
          list = batch.map((e) => ({ tenant_id: e.tenant_id, status: "failed", error: code, message }));
        }
        for (const raw of list) mergeImportResult(results, raw);
        if (n === 0) {
          done += batch.length;
          options.onProgress?.({ tenantsDone: done, tenantsTotal: tenants.length });
        }
      }
    }

    const ordered = tenants.map(
      (t) =>
        results.get(t.tenantId) ?? {
          tenantId: t.tenantId,
          status: "failed" as const,
          grantedCredits: 0,
          purchasesImported: 0,
          purchasesSkipped: 0,
          skippedItemKeys: [],
          error: "no_result",
          message: "the server returned no result for this tenant",
        },
    );
    return {
      imported: ordered.filter((r) => r.status === "imported").length,
      replayed: ordered.filter((r) => r.status === "replayed").length,
      failed: ordered.filter((r) => r.status === "failed").length,
      tenants: ordered,
    };
  }

  /** The account's settings (see `updateSettings`). */
  async getSettings(options: Pick<RequestOptions, "signal"> = {}): Promise<AccountSettings> {
    const { body } = await this.#request("GET", "/v1/settings", undefined, undefined, options.signal, []);
    return toSettings(body);
  }

  /**
   * Change the account's settings; the ones left out stay as they are.
   * - `{ itemRetentionDays: 90 }` makes owned items expire 90 days after they
   *   were bought, so a tenant pays again for an item after that (for data
   *   that goes stale, say); `null` keeps them owned for good.
   * - `{ mode: "hard_cap" }` or `{ mode: "flex" }` switches a Basic, Startup
   *   or Scale plan's mode (see `PlanMode`). Refused with
   *   `not_available_in_test_mode` (422) for a test key, and with
   *   `mode_not_available` (422) on the free and custom plans, and for
   *   `flex` for a billing period after an upgrade was declined.
   * Takes effect at once for every tenant of the account. (A `mode: null`
   * from `getSettings` is left out, so its result can be passed back.)
   */
  async updateSettings(
    settings: SettingsUpdate | AccountSettings,
    options: Pick<RequestOptions, "signal"> = {},
  ): Promise<AccountSettings> {
    const body: Json = {};
    if (settings.itemRetentionDays !== undefined) {
      const days = settings.itemRetentionDays;
      if (days !== null && (!Number.isSafeInteger(days) || days < 1)) {
        throw new TypeError("updateSettings: itemRetentionDays must be a positive whole number of days, or null");
      }
      body.item_retention_days = days;
    }
    if (settings.mode !== undefined && settings.mode !== null) {
      if (settings.mode !== "flex" && settings.mode !== "hard_cap") {
        throw new TypeError('updateSettings: mode must be "flex" or "hard_cap"');
      }
      body.mode = settings.mode;
    }
    if (Object.keys(body).length === 0) {
      throw new TypeError("updateSettings: give itemRetentionDays and/or mode");
    }
    const { body: answer } = await this.#request("PATCH", "/v1/settings", body, undefined, options.signal, []);
    return toSettings(answer);
  }

  /**
   * The hourly limit as of the most recent response, or `undefined` if the
   * account has no hourly limit (or no request has completed yet). Check
   * `graceEndsAt` to warn before the grace period runs out.
   */
  get rateLimit(): RateLimitInfo | undefined {
    return this.#rateLimit;
  }

  /**
   * Set when the most recent response said where the account's plan is
   * heading (see `UpgradeNotice`): it has outgrown its plan, it is on the
   * free trial, a plan change is scheduled, or a payment is due. `cardUrl`
   * is where its owner gives a card. Tell whoever runs the account (log it,
   * alert, show it in your admin page), not your end users.
   */
  get upgrade(): UpgradeNotice | undefined {
    return this.#upgrade;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  async #releaseQuietly(tenantId: string, reservationId: string, reason: string): Promise<void> {
    try {
      await this.release(
        { tenantId, reservationId, reason },
        { idempotencyKey: `${reservationId}:release` },
      );
    } catch {
      // Best effort: the caller's original error matters more, and the
      // server's TTL reaper returns the hold if this release never lands.
    }
  }

  /**
   * Reserve for an item, waiting while another request is charging it. One
   * idempotency key covers every attempt: `item_charge_in_progress` is not
   * stored for replay, so each retry is decided afresh, and if a response is
   * lost after the server made the hold, the retry gets that same hold back.
   */
  async #reserveItem(
    options: ChargeOnceOptions,
  ): Promise<{ alreadyCharged: boolean; reservationId: string | null; expiresAt: string }> {
    const idempotencyKey = globalThis.crypto.randomUUID();
    const deadline = Date.now() + (options.waitMs ?? 10_000);
    const payload = {
      tenant_id: options.tenantId,
      feature: options.feature ?? DEFAULT_FEATURE,
      estimate_credits: options.credits,
      ttl_seconds: options.ttlSeconds,
      metadata: options.metadata ?? {},
      item_key: options.itemKey,
    };
    for (let attempt = 0; ; attempt++) {
      try {
        const { status, body, upgrade } = await this.#post("/v1/credits/reserve", payload, { idempotencyKey }, [402]);
        if (status === 402) throw new InsufficientCreditsError(body, upgrade);
        // A server without item charges would ignore item_key and charge
        // every time; refuse rather than double-charge silently.
        if (body.item_key !== options.itemKey || typeof body.already_charged !== "boolean") {
          throw new StrictLedgerApiError(status, {
            error: "item_charges_unsupported",
            message: "the server did not confirm the item charge; it may predate chargeOnce",
          });
        }
        return {
          alreadyCharged: body.already_charged,
          reservationId: typeof body.reservation_id === "string" ? body.reservation_id : null,
          expiresAt: str(body.expires_at),
        };
      } catch (error) {
        if (!(error instanceof StrictLedgerApiError) || error.code !== "item_charge_in_progress") throw error;
        const wait = Math.min(250 * 2 ** attempt, 2_000, deadline - Date.now());
        if (wait <= 0) throw error;
        await this.#sleep(wait, undefined);
      }
    }
  }

  #post(path: string, payload: Json, options: RequestOptions, accept: number[] = []): Promise<RawResponse> {
    const key = options.idempotencyKey ?? globalThis.crypto.randomUUID();
    return this.#request("POST", path, stripUndefined(payload), key, options.signal, accept);
  }

  async #request(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    payload: Json | undefined,
    idempotencyKey: string | undefined,
    signal: AbortSignal | undefined,
    accept: number[],
    timeoutMs: number = this.#timeoutMs,
  ): Promise<RawResponse> {
    const headers: Record<string, string> = { accept: "application/json", ...this.#headers };
    if (payload !== undefined) headers["content-type"] = "application/json";
    if (idempotencyKey !== undefined) headers["idempotency-key"] = idempotencyKey;
    const body = payload === undefined ? undefined : JSON.stringify(payload);

    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(new Error("request timed out")), Math.max(timeoutMs, this.#timeoutMs));
      const onAbort = () => timeout.abort(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });

      // The timeout covers the whole exchange, reading the body included: a
      // server that sends headers and then stalls must not hang the caller.
      let response: Response;
      let text: string;
      try {
        response = await this.#fetch(`${this.#baseUrl}${path}`, {
          method,
          headers,
          body,
          signal: timeout.signal,
        });
        if (response.status >= 500 && attempt < this.#maxRetries) {
          await response.body?.cancel();
          await this.#backoff(attempt, signal);
          continue;
        }
        text = await response.text();
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        // Safe to retry even if the server acted on it: the same
        // Idempotency-Key replays the stored answer.
        if (attempt < this.#maxRetries) {
          await this.#backoff(attempt, signal);
          continue;
        }
        throw new StrictLedgerNetworkError(`StrictLedger request failed: ${method} ${path}`, { cause: error });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }

      const rateLimit = parseRateLimit(response.headers);
      this.#rateLimit = rateLimit;
      const upgrade = parseUpgrade(response.headers);
      this.#upgrade = upgrade;
      this.#noteUpgrade(upgrade);
      let parsed: unknown = {};
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { error: `http_${response.status}`, message: text.slice(0, 200) };
        }
      }
      const json: Json = isRecord(parsed) ? parsed : {};
      if (response.ok || accept.includes(response.status)) {
        return { status: response.status, body: json, upgrade };
      }
      const retryAfter = Number(response.headers.get("retry-after")) || undefined;
      // Per-second rate limits clear quickly; hourly and monthly limits do not.
      if (response.status === 429 && json.error === "rate_limited" && attempt < this.#maxRetries) {
        await this.#sleep(Math.min((retryAfter ?? 1) * 1000, 30_000), signal);
        continue;
      }
      if (response.status === 402) throw new InsufficientCreditsError(json, upgrade);
      throw new StrictLedgerApiError(response.status, json, retryAfter, rateLimit, upgrade);
    }
  }

  #backoff(attempt: number, signal: AbortSignal | undefined): Promise<void> {
    return this.#sleep(this.#retryDelayMs * 2 ** attempt * (0.5 + Math.random()), signal);
  }

  #sleep(delay: number, signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, delay);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function insufficientCredits(denied: ReserveDenied): InsufficientCreditsError {
  return new InsufficientCreditsError({
    error: denied.error,
    message: `tenant has ${denied.availableCredits} credits, ${denied.requestedCredits} requested`,
    available_credits: denied.availableCredits,
    requested_credits: denied.requestedCredits,
  }, denied.upgrade);
}

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripUndefined(payload: Json): Json {
  return Object.fromEntries(Object.entries(payload).filter(([, v]) => v !== undefined));
}

function num(value: unknown): number {
  return typeof value === "number" ? value : Number(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function toSettings(body: Json): AccountSettings {
  return {
    itemRetentionDays: typeof body.item_retention_days === "number" ? body.item_retention_days : null,
    mode: body.mode === "flex" || body.mode === "hard_cap" ? body.mode : null,
  };
}

function toIso(value: Date | string | undefined): string | undefined {
  return value instanceof Date ? value.toISOString() : value;
}

/** `?a=1&b=2` from the parameters that are set, or `""`. */
function queryString(params: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) query.set(name, String(value));
  }
  const text = query.toString();
  return text === "" ? "" : `?${text}`;
}

/** Pack import entries into requests of at most 100 tenants and 5 000 purchases. */
function batches(entries: Json[]): Json[][] {
  const out: Json[][] = [];
  let current: Json[] = [];
  let purchases = 0;
  for (const entry of entries) {
    const n = Array.isArray(entry.purchases) ? entry.purchases.length : 0;
    if (current.length && (current.length >= IMPORT_TENANTS_PER_CALL || purchases + n > IMPORT_PURCHASES_PER_CALL)) {
      out.push(current);
      current = [];
      purchases = 0;
    }
    current.push(entry);
    purchases += n;
  }
  if (current.length) out.push(current);
  return out;
}

/** Fold one part's server result into the tenant's overall result. */
function mergeImportResult(results: Map<string, ImportTenantResult>, raw: Json): void {
  const tenantId = str(raw.tenant_id);
  const status = raw.status === "failed" ? "failed" : raw.status === "replayed" ? "replayed" : "imported";
  const prev = results.get(tenantId);
  const skipped = Array.isArray(raw.skipped_item_keys) ? raw.skipped_item_keys.map(str) : [];
  const merged: ImportTenantResult = {
    tenantId,
    // Failed beats imported beats replayed: "replayed" only if every part was.
    status:
      prev?.status === "failed" || status === "failed"
        ? "failed"
        : prev?.status === "imported" || status === "imported"
          ? "imported"
          : "replayed",
    grantedCredits: (prev?.grantedCredits ?? 0) + num(raw.granted_credits ?? 0),
    purchasesImported: (prev?.purchasesImported ?? 0) + num(raw.purchases_imported ?? 0),
    purchasesSkipped: (prev?.purchasesSkipped ?? 0) + num(raw.purchases_skipped ?? 0),
    skippedItemKeys: [...(prev?.skippedItemKeys ?? []), ...skipped],
  };
  const available = typeof raw.available_credits === "number" ? raw.available_credits : prev?.availableCredits;
  if (available !== undefined) merged.availableCredits = available;
  const error = typeof raw.error === "string" ? raw.error : prev?.error;
  if (error !== undefined) merged.error = error;
  const message = typeof raw.message === "string" ? raw.message : prev?.message;
  if (message !== undefined) merged.message = message;
  results.set(tenantId, merged);
}

/** The longest delay `setTimeout` takes: about 24.8 days. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** An AbortSignal that fires when a hold's TTL elapses. */
function holdExpiry(reservationId: string, expiresAt: Date): { signal: AbortSignal; clear: () => void } {
  const expiry = new AbortController();
  // Not unref'd on purpose: it only lives while the callback runs, and a
  // callback that is just waiting on the signal must still see the abort.
  let timer: ReturnType<typeof setTimeout>;
  const wait = (): void => {
    const left = Math.max(0, expiresAt.getTime() - Date.now());
    // A longer timeout than this fires at once, and a hold can last 30 days.
    timer = left > MAX_TIMEOUT_MS
      ? setTimeout(wait, MAX_TIMEOUT_MS)
      : setTimeout(() => expiry.abort(new Error(`credit hold ${reservationId} expired`)), left);
  };
  wait();
  return { signal: expiry.signal, clear: () => clearTimeout(timer) };
}

function errorReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `callback_failed: ${message}`.slice(0, 1_000);
}

function toLedgerEntry(raw: Json): LedgerEntry {
  return {
    id: str(raw.id),
    tenantId: str(raw.tenant_id),
    reservationId: typeof raw.reservation_id === "string" ? raw.reservation_id : null,
    bucketId: typeof raw.bucket_id === "string" ? raw.bucket_id : null,
    entryType: str(raw.entry_type) as LedgerEntryType,
    deltaAvailable: num(raw.delta_available),
    deltaReserved: num(raw.delta_reserved),
    balanceAvailableAfter: num(raw.balance_available_after),
    balanceReservedAfter: num(raw.balance_reserved_after),
    metadata: isRecord(raw.metadata) ? raw.metadata : {},
    feature: typeof raw.feature === "string" ? raw.feature : null,
    buckets: (Array.isArray(raw.buckets) ? raw.buckets : [])
      .filter(isRecord)
      .map((b) => ({ bucketId: str(b.bucket_id), amount: num(b.amount) })),
    grantEntryId: typeof raw.grant_entry_id === "string" ? raw.grant_entry_id : null,
    idempotencyKey: typeof raw.idempotency_key === "string" ? raw.idempotency_key : null,
    createdAt: str(raw.created_at),
  };
}

function toTenantBalance(raw: Json): TenantBalance {
  return {
    tenantId: str(raw.tenant_id),
    availableCredits: num(raw.available_credits),
    reservedCredits: num(raw.reserved_credits),
    expiringCredits: num(raw.expiring_credits),
    permanentCredits: num(raw.permanent_credits),
    nextExpiryAt: typeof raw.next_expiry_at === "string" ? raw.next_expiry_at : null,
    updatedAt: str(raw.updated_at),
  };
}

function toCreditBucket(raw: Json): CreditBucket {
  return {
    id: str(raw.id),
    granted: num(raw.granted),
    remaining: num(raw.remaining),
    expiresAt: str(raw.expires_at),
    reason: typeof raw.reason === "string" ? raw.reason : null,
    createdAt: str(raw.created_at),
  };
}

// ---------------------------------------------------------------------------
// Old names, kept so existing code keeps working
// ---------------------------------------------------------------------------

/** @deprecated Renamed to `StrictLedgerClient` (TokenLedger is now StrictLedger). */
export const TokenLedgerClient = StrictLedgerClient;
/** @deprecated Renamed to `StrictLedgerClient`. */
export type TokenLedgerClient = StrictLedgerClient;
/** @deprecated Renamed to `StrictLedgerClientOptions`. */
export type TokenLedgerClientOptions = StrictLedgerClientOptions;
/** @deprecated Renamed to `StrictLedgerApiError`. */
export const TokenLedgerApiError = StrictLedgerApiError;
/** @deprecated Renamed to `StrictLedgerApiError`. */
export type TokenLedgerApiError = StrictLedgerApiError;
/** @deprecated Renamed to `StrictLedgerNetworkError`. */
export const TokenLedgerNetworkError = StrictLedgerNetworkError;
/** @deprecated Renamed to `StrictLedgerNetworkError`. */
export type TokenLedgerNetworkError = StrictLedgerNetworkError;

/** @deprecated Renamed to `StrictLedgerClient`. */
export const VaultClient = StrictLedgerClient;
/** @deprecated Renamed to `StrictLedgerClient`. */
export type VaultClient = StrictLedgerClient;
/** @deprecated Renamed to `StrictLedgerClientOptions`. */
export type VaultClientOptions = StrictLedgerClientOptions;
/** @deprecated Renamed to `StrictLedgerApiError`. */
export const VaultApiError = StrictLedgerApiError;
/** @deprecated Renamed to `StrictLedgerApiError`. */
export type VaultApiError = StrictLedgerApiError;
/** @deprecated Renamed to `StrictLedgerNetworkError`. */
export const VaultNetworkError = StrictLedgerNetworkError;
/** @deprecated Renamed to `StrictLedgerNetworkError`. */
export type VaultNetworkError = StrictLedgerNetworkError;
