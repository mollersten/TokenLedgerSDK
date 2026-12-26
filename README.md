# StrictLedger TypeScript SDK

The TypeScript client for StrictLedger: usage metering, credit wallets and
entitlements for your customers. Give each customer
credits, put a hold on credits before metered work, charge what the work actually
used, and charge for an item only once, even when a request is retried or a
process crashes.

- One file, no dependencies. Uses the platform's `fetch`.
- Runs on Node 20+, Deno and Bun.
- **Server-side only.** The API key is a secret: never ship it to a browser or
  a mobile app.
- Safe to retry. The client's own retries never charge a customer twice. For
  an event that can reach your code twice, such as a webhook or a double
  click, pass its id as the `idempotencyKey`.
- Refunds: give back all or part of any charge, never more than it took.
- Test mode: a test key (`sl_test_…`) reaches separate test customers, never
  billed, so development and CI never touch real balances.
- Not using JavaScript? Call the [HTTP API](#http-api-any-language) directly
  from Python, Go, Ruby, PHP, Java, .NET or any other backend.
- Using Claude Code or another AI coding assistant? Point it at
  [`llms.txt`](llms.txt). See [Using an AI coding assistant](#using-an-ai-coding-assistant).

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [The seven functions](#the-seven-functions)
  - [`addCredits`](#addcredits): give a customer credits
  - [`charge`](#charge): take credits
  - [`getBalance`](#getbalance): see what a customer has
  - [`meter`](#meter): charge what some work used
  - [`chargeOnce`](#chargeonce): charge for an item only the first time
  - [`importCustomers`](#importcustomers): move customers from another system
  - [`refund`](#refund): give back a charge
- [Test mode](#test-mode)
- [Using an AI coding assistant](#using-an-ai-coding-assistant)
- [More control](#more-control)
- [Concepts](#concepts)
- [Give credits](#give-credits)
- [Meter work: hold, then charge](#meter-work-hold-then-charge)
- [Charge once per item](#charge-once-per-item)
- [Check a balance](#check-a-balance)
- [Take back a grant](#take-back-a-grant)
- [Export the ledger and balances](#export-the-ledger-and-balances)
- [Show or delete a customer's data](#show-or-delete-a-customers-data)
- [Reconcile with Stripe](#reconcile-with-stripe)
- [Move customers from another system](#move-customers-from-another-system)
- [Account settings](#account-settings)
- [Errors](#errors)
- [Retries, timeouts and idempotency](#retries-timeouts-and-idempotency)
- [Rate limits](#rate-limits)
- [Client options](#client-options)
- [Upgrading from `tokenledger-sdk`](#upgrading-from-tokenledger-sdk)
- [Upgrading from 0.8](#upgrading-from-08)
- [Upgrading from 0.7](#upgrading-from-07)
- [Upgrading from 0.6](#upgrading-from-06)
- [Upgrading from 0.5](#upgrading-from-05)
- [Upgrading from 0.4](#upgrading-from-04)
- [Upgrading from 0.3](#upgrading-from-03)
- [Upgrading from 0.2](#upgrading-from-02)
- [Upgrading from `VaultClient`](#upgrading-from-vaultclient)
- [HTTP API (any language)](#http-api-any-language)
- [Performance](#performance)

## Install

```bash
npm install strictledger-sdk
```

The package is ESM with TypeScript types included. With pnpm, Yarn or Bun, use
`pnpm add`, `yarn add` or `bun add`. In Deno, import `npm:strictledger-sdk`.

## Quick start

```ts
import { StrictLedgerClient } from "strictledger-sdk";

const ledger = new StrictLedgerClient({ apiKey: process.env.STRICTLEDGER_API_KEY! });

await ledger.addCredits("cus_123", 1000); // → 1000
await ledger.charge("cus_123", 5);        // → { balance: 995, chargeId: "…" }
await ledger.getBalance("cus_123");       // → 995
```

That's it. `"cus_123"` is your own id for the customer: any string, such as a
user id. The customer's wallet is created the first time you give them credits.

The client talks to the hosted API at `https://api.strictledger.com` unless
you pass a `baseUrl` (see [Client options](#client-options)).

## The seven functions

Most apps need only these. Call the function, pass the arguments, and get back
the value shown.

| Call | Returns |
| --- | --- |
| `addCredits(customerId, credits)` | The new balance |
| `charge(customerId, credits)` | `{ balance, chargeId }` |
| `getBalance(customerId)` | The balance |
| `meter(customerId, maxCredits, work)` | What `work` returns |
| `chargeOnce(customerId, itemKey, credits, produce)` | What `produce` returns |
| `importCustomers(customers)` | `{ imported, alreadyImported, skipped, failed }` |
| `refund(customerId, chargeId)` | The new balance |

Each function also takes an optional last argument with extra settings,
described under each one. When a customer doesn't have enough credits,
`charge`, `meter` and `chargeOnce` throw `InsufficientCreditsError` and charge
nothing:

```ts
import { InsufficientCreditsError } from "strictledger-sdk";

try {
  await ledger.charge("cus_123", 5);
} catch (error) {
  if (error instanceof InsufficientCreditsError) {
    // error.availableCredits: show a "top up" prompt
  } else {
    throw error;
  }
}
```

### `addCredits`

Give a customer credits, such as after they pay or when their monthly
allowance renews.

```ts
const balance = await ledger.addCredits("cus_123", 1000); // → 1000
```

| Argument | |
| --- | --- |
| `customerId` | Your id for the customer |
| `credits` | How many to add: a whole number, at least 1 |

**Returns** the customer's new balance.

**Optional settings:**
- `expiresAt`: make the credits expire then, such as at the end of the month.
  Expiring credits are spent first.
- `idempotencyKey`: a name for this top-up, such as an invoice id. Calling
  again with the same key adds nothing, so a retry after a crash can't give
  credits twice.
- `reason`, `metadata`: stored on the ledger entry.

```ts
await ledger.addCredits("cus_123", 500, {
  expiresAt: new Date("2026-12-31T23:59:59Z"),
  idempotencyKey: `invoice:${invoiceId}`,
});
```

### `charge`

Take credits from a customer, for something with a fixed price.

```ts
const { balance, chargeId } = await ledger.charge("cus_123", 5); // balance → 995
```

| Argument | |
| --- | --- |
| `customerId` | Your id for the customer |
| `credits` | How many to take: a whole number, at least 1 |

**Returns** `{ balance, chargeId }`: the customer's new balance, and the id
to pass to [`refund`](#refund) if you ever give the charge back. Store the id
with the order if you might.

**Throws** `InsufficientCreditsError` when the balance is too low. Nothing is
charged.

**Optional settings:**
- `feature`: what the charge is for, such as `"report"`. It's shown in the
  customer's ledger.
- `idempotencyKey`: a name for this charge, such as an order id. Calling again
  with the same key charges nothing more. If the first call charged nothing
  (too few credits, or a crash halfway), calling again with the same key
  tries again.
- `metadata`: stored on the ledger entry, such as `{ team: "sales" }` (see
  [Usage per team](#usage-per-team)).

### `getBalance`

```ts
const balance = await ledger.getBalance("cus_123"); // → 995
```

**Returns** the credits the customer can spend: 0 for a customer you've never
given credits. For expiring credits and the ledger history, use
[`getWallet`](#check-a-balance).

### `meter`

For work whose cost you only know afterwards, such as tokens used or pages
processed. `meter` sets aside `maxCredits` while the work runs, so the customer
can't spend them twice, then charges what the work reports.

```ts
const report = await ledger.meter("cus_123", 50, async (use) => {
  const r = await generateReport();
  use(r.creditsUsed); // report what it cost
  return r;
});
```

| Argument | |
| --- | --- |
| `customerId` | Your id for the customer |
| `maxCredits` | The most the work may cost. This much is set aside while it runs. |
| `work` | Your function. It gets `use(credits)`, which you call to report usage (several calls add up), and the `hold`, whose `chargeId` is the id for [`refund`](#refund). |

**Returns** whatever `work` returns.

**What gets charged:**
- What you passed to `use`.
- The full `maxCredits` if you never call `use`.
- Nothing if `work` throws; the error is rethrown.
- Usage above `maxCredits` is taken from the balance when it can cover it.

**Throws** `InsufficientCreditsError` when the customer can't cover
`maxCredits`. In that case `work` doesn't run.

**Optional settings:**
- `ttlSeconds`: how long the work may take; the default is 60. If it takes
  longer, nothing is charged and `meter` throws, so set this above your
  slowest run.
- `feature`, `metadata`: stored with the charge, as for `charge`.
- `idempotencyKey`: usually best left out. The same key charges once, but
  `work` runs on every call. A repeat after a successful charge runs it again
  and charges nothing more (or throws `idempotency_key_mismatch` if it
  reports another cost). For work that must run only once, use
  [`chargeOnce`](#chargeonce) or check your own records first.

### `chargeOnce`

For something a customer should pay for once, such as looking up a person's
email address. The first time, they pay. After that it's free for them,
even if their code crashed and asks again.

```ts
const email = await ledger.chargeOnce("cus_123", `email:${personId}`, 1, () => lookUpEmail(personId));
```

| Argument | |
| --- | --- |
| `customerId` | Your id for the customer |
| `itemKey` | Names exactly one thing they buy, such as `email:${personId}` |
| `credits` | What it costs |
| `produce` | Your function that makes the item. It gets `{ alreadyCharged, chargeId }`. `chargeId` is the id for [`refund`](#refund): this charge's, or for an item already owned, the charge that paid for it (`null` if that purchase was imported). |

**Returns** whatever `produce` returns. The customer is charged only once
`produce` succeeds. If it throws, nothing is charged and the error is
rethrown.

**Nothing to deliver:** if the lookup found nothing, return `noCharge(value)`
from `produce`. The customer isn't charged, and the next request charges
again:

```ts
import { noCharge } from "strictledger-sdk";

const email = await ledger.chargeOnce<string | null>("cus_123", `email:${personId}`, 1, async () => {
  const found = await lookUpEmail(personId);
  return found ?? noCharge(null);
});
```

**Throws** `InsufficientCreditsError` when the customer can't pay. In that
case `produce` doesn't run.

**Optional settings:**
- `feature`: put items in groups. The same `itemKey` under another feature is a
  different item.
- `ttlSeconds`: how long `produce` may take; the default is 60.
- `waitMs`.
- `metadata`: stored on the ledger entry, as for `charge`.

See [Charge once per item](#charge-once-per-item) for how racing requests are
handled and how to choose an `itemKey`.

**Repeat requests:** every `chargeOnce` call counts as an action, even for an
item the customer already owns. If you keep your own record of what each
customer unlocked, you can serve repeats from it without calling
`chargeOnce`. Key it like the item (customer, feature, `itemKey`), and delete
an entry before a [`refund`](#refund) that takes the item back. Only do this
while `itemRetentionDays` is unset (see `getSettings`): with it set, call
`chargeOnce` every time.

### `importCustomers`

Optional. If your customers already have credits or purchases in another
system, this moves them over:

```ts
const { imported, failed } = await ledger.importCustomers([
  { id: "cus_123", credits: 520, owns: ["email:p_981", "email:p_982"] },
  { id: "cus_456", credits: 100 },
]);
// imported → 2, failed → []
```

**Each customer has:**
- `id`: your id for the customer.
- `credits`: their balance in the old system.
- `owns`: item keys they already bought, so `chargeOnce` won't charge them
  again. If you pass a `feature` to `chargeOnce`, use
  `{ itemKey, feature }` here.

**Returns**:
- `imported`: customers imported now.
- `alreadyImported`: customers an earlier run imported.
- `skipped`: customers with nothing to import.
- `failed`: a list of `{ id, error, message }`.

**How it behaves:**
- **Any number of customers:** the SDK sends them in batches of 100.
- **Safe to run again:** customers already imported are never added twice,
  and new ones in the list are imported. That makes it safe to rerun after
  a crash, or as new customers move over.
- **Balances are imported once:** later runs don't change a balance. To add
  credits after that, use `addCredits`.
- **Failures:** a customer whose balance changed within 7 days of the last
  run fails with `idempotency_key_mismatch`.

Switch a customer to StrictLedger only after they're imported, and stop
spending in the old system first.

### `refund`

Give back all or part of an earlier charge, such as for a cancelled order or
a mistaken charge.

```ts
const { chargeId } = await ledger.charge("cus_123", 30);
await ledger.refund("cus_123", chargeId);                     // all of it
await ledger.refund("cus_123", chargeId, { credits: 10 });    // or part
```

| Argument | |
| --- | --- |
| `customerId` | Your id for the customer |
| `chargeId` | From `charge`, from `meter`'s `hold.chargeId`, or from `chargeOnce`'s `item.chargeId` |

**Returns** the customer's new balance.

**How it behaves:**
- **Never more than the charge took:** over all its refunds together. Without
  `credits`, it refunds whatever is left.
- **Permanent credits:** refunded credits never expire, even if the charge
  spent expiring ones.
- **Items:** a refunded `chargeOnce` charge leaves the customer owning the
  item, unless you pass `revokeItem: true`. Then asking for it again charges
  again. After a full refund, `refund(customerId, chargeId, { revokeItem: true })`
  with no `credits` takes the item back on its own, or throws
  `item_not_owned` if it's no longer owned through that charge. Give that call
  its own `idempotencyKey` (such as `revoke:${orderId}`). If you keep your own
  list of unlocked items, remove it there too.
- **Safe to repeat** with the same `idempotencyKey`, such as
  `refund:${orderId}` for an order's one full refund, for 7 days. Give each
  partial refund its own key: the same key with another amount throws
  `idempotency_key_mismatch`. Record refunds in your own database too if a
  retry could come later.
- **Not counted** as an action.

**Throws** `StrictLedgerApiError` with:
- `refund_exceeds_charge` (422): less is left to refund than you asked for;
- `item_not_owned` (422): a revoke whose item is no longer owned through that
  charge;
- `charge_not_refundable` (409): a charge that never completed;
- `not_an_item_charge` (422): `revokeItem` on a plain charge;
- `reservation_not_found` (404): another customer's charge id.

**Optional settings:** `credits`, `revokeItem`, `reason`, `metadata`,
`idempotencyKey`.

## Test mode

Every account has two kinds of API key. Both are on your
[dashboard](https://strictledger.com/dashboard) the first time you log in.
They're shown in full only then, as StrictLedger keeps just a hash of each,
so store them right away. You can make new keys and revoke old ones there at
any time:

| Key | Reaches | Billed | Limits |
| --- | --- | --- | --- |
| `sl_live_…` | Your real customers | Yes, by your plan | Your plan's |
| `sl_test_…` | A separate set of test customers | Never | 1,000 actions an hour, 10 actions and 20 reads a second, 1,000 customers |

The code is the same: only the key differs. Use a test key in development,
tests and CI, and the live key only in production. Test customers never see
real balances and real customers never see test ones, even with the same
customer ids. A test key never starts a grace period, gets upgrade notices,
emails or a mode, or moves between plans: its limits stay fixed.
`ledger.testMode` is `true` with a test key.

## Using an AI coding assistant

You can have Claude Code, Cursor, Copilot or another coding assistant add
StrictLedger to your app. Give it a prompt like this, with your own prices:

```text
Add StrictLedger to this app. Read https://github.com/mollersten/TokenLedgerSDK/blob/main/llms.txt first and follow its rules.
New users get 100 credits when they sign up. A report costs 5 credits.
An email lookup costs 1 credit, charged only once per person.
```

[`llms.txt`](llms.txt) is a short guide written for coding assistants. It
tells them to:

- keep the API key on the server, reading it from the environment variable
  `STRICTLEDGER_API_KEY`;
- ask you for prices instead of guessing;
- use the seven functions;
- use a test key outside production;
- make signup bonuses and payments safe to repeat;
- answer "not enough credits" with a clear 402 instead of an error page.

`llms.txt` is also included in the npm package, as
`node_modules/strictledger-sdk/llms.txt`.

Before you start, add your API key to your server's environment as
`STRICTLEDGER_API_KEY`, for example in a `.env` file that git ignores. Give it
a [test key](#test-mode) (`sl_test_…`) while you build, so nothing the
assistant tries touches your real customers, and use the live key only in
production.

## More control

The seven functions cover most apps. The sections below show the full API
behind them:

- [expiring credits per grant](#give-credits);
- [holds you commit or release yourself](#reserve-commit-and-release);
- [detailed results from `chargeOnce`](#charge-once-per-item);
- [taking back a grant](#take-back-a-grant) when its payment is refunded;
- [exporting the ledger and every balance](#export-the-ledger-and-balances),
  for your accounting or data warehouse;
- [imports with expiring balances and purchase prices](#move-customers-from-another-system);
- [settings](#account-settings), [errors](#errors) and
  [retries](#retries-timeouts-and-idempotency).

In the full API, the customer id is called `tenantId`.

## Concepts

| Term | Meaning |
| --- | --- |
| **Tenant** | One of your customers. `tenantId` is your own id for them, such as a user or organisation id. Their wallet is created by the first grant. |
| **Credits** | Whole numbers. A wallet's `availableCredits` are spendable; `reservedCredits` are on hold. |
| **Feature** | A label for what you meter, such as `"report"` or `"email_lookup"`. It's recorded with each charge. Optional everywhere: when left out, `"default"` is used (exported as `DEFAULT_FEATURE`). |
| **Hold** (reservation) | Credits set aside before the work starts. Commit it with what was used, or release it. A hold that's never settled is returned automatically when its TTL runs out. |
| **Item** | One thing a tenant buys, named by `feature` plus `itemKey`. Used by [`chargeOnce`](#charge-once-per-item). |
| **Ledger** | Every change to a wallet is recorded as an entry, with the balance after it. |

## Give credits

```ts
// Credits that never expire, such as a purchased top-up.
await ledger.grant({ tenantId: "cus_123", amount: 5_000, reason: "top-up" });

// Credits that expire, such as a monthly allowance.
await ledger.grant({
  tenantId: "cus_123",
  amount: 500,
  reason: "monthly allowance",
  expiresAt: new Date("2026-12-31T23:59:59Z"),
});
```

Expiring credits are spent before permanent ones, soonest expiry first. What's
left at `expiresAt` is removed.

## Meter work: hold, then charge

Metered work goes through a hold, so a customer can't spend more than they have
while the work runs:

1. Reserve an estimate.
2. Do the work.
3. Commit what it actually used. Any unused part of the hold goes back to the
   customer.

### `withCreditHold` (recommended)

`withCreditHold` does all three steps around your callback:

```ts
const { result, cost, uncoveredCredits } = await ledger.withCreditHold(
  { tenantId: "cus_123", feature: "transcription", estimateCredits: 30, ttlSeconds: 120 },
  async (hold) => {
    const transcript = await transcribe(file, { signal: hold.signal });
    return { cost: transcript.minutes, result: transcript };
  },
);
```

- **Return value:** the callback returns the credits used: either a number, or
  `{ cost, result?, metadata? }`. This `metadata` is added to the one you gave
  with the hold; if both have the same key, this one is kept.
- **Balance too low:** if the customer can't cover `estimateCredits`, it throws
  `InsufficientCreditsError` before your callback runs.
- **Callback throws:** the hold is released, nothing is charged, and your
  error is rethrown.
- **Work costs more than the hold:** the difference is taken from the
  balance. If the balance can't cover it, the hold itself is charged and the
  shortfall is reported in `uncoveredCredits`.
- **Process crash:** the server returns the hold when `ttlSeconds` runs out
  (default 60).
- **Work outlives the hold:** `hold.signal` aborts when the TTL runs out, so
  pass it on to your upstream calls. If the work still finishes after that, the
  commit throws `reservation_not_pending`. Nothing was charged, so don't
  deliver the result.

### `reserve`, `commit` and `release`

For full control, call the three steps yourself:

```ts
const hold = await ledger.reserve({ tenantId: "cus_123", feature: "transcription", estimateCredits: 30 });
if (!hold.allowed) {
  // hold.availableCredits < hold.requestedCredits: ask the customer to top up.
  throw new Error("not enough credits");
}

try {
  const transcript = await transcribe(file);
  await ledger.commit({ tenantId: "cus_123", reservationId: hold.reservationId, actualCreditsUsed: transcript.minutes });
} catch (error) {
  await ledger.release({ tenantId: "cus_123", reservationId: hold.reservationId, reason: "transcription_failed" });
  throw error;
}
```

When the balance is too low, `reserve` resolves with `{ allowed: false }`
instead of throwing. `commit` throws `InsufficientCreditsError` if the work used
more than the hold and the balance can't cover the difference.

### Hold credits until a review

When paying shouldn't unlock something by itself, such as data that needs
a review before delivery, hold the credits when the order comes in and
settle the hold when the review is done, from any process. A hold can last
up to 30 days:

```ts
const hold = await ledger.reserve(
  {
    tenantId: "cus_123",
    feature: "dataset_delivery",
    estimateCredits: 500,
    ttlSeconds: 14 * 86_400, // two weeks to review
  },
  { idempotencyKey: `order:${orderId}` },
);
if (!hold.allowed) throw new Error("not enough credits");
await saveOrder(orderId, { reservationId: hold.reservationId });

// Approved and delivered:
await ledger.commit(
  { tenantId: "cus_123", reservationId, actualCreditsUsed: 500 },
  { idempotencyKey: `approve:${orderId}` },
);
// Or turned down:
await ledger.release(
  { tenantId: "cus_123", reservationId, reason: "review_declined" },
  { idempotencyKey: `decline:${orderId}` },
);
```

- **Can't be spent twice:** held credits show as `reservedCredits` and
  can't pay for anything else while the order waits.
- **Nobody decided in time:** the hold is returned when `ttlSeconds` (1 to
  2,592,000) runs out, and nothing is charged. Set it above your longest
  review. A commit after that is refused.
- **Expiring credits in the hold:** a commit charges them even if they
  passed their expiry while held. A release returns them, and any that
  have expired by then expire right away.
- **Retries:** a repeated key replays for 7 days. Commits and releases
  can't settle a hold twice, whatever the key.

## Charge once per item

Some things should be paid for once. Say a customer pays to look up someone's
email address. If their code crashes after the lookup and asks again, they
shouldn't pay twice. `chargeOnce` charges a tenant for an item the first time
it's delivered. After that, the same item is free for that tenant.

The [short form](#chargeonce), `chargeOnce(customerId, itemKey, credits,
produce)`, returns just your value. The form below takes an options object
and returns the details as well (`charged`, `alreadyCharged`,
`creditsCharged`, `commit`):

```ts
import { noCharge } from "strictledger-sdk";

const { result: email, charged } = await ledger.chargeOnce<string | null>(
  { tenantId: "cus_123", feature: "email_lookup", itemKey: `email:${personId}`, credits: 1 },
  async (item) => {
    // item.alreadyCharged: this tenant has paid for it before, so this call is free.
    const email = await lookUpEmail(personId, { signal: item.signal });
    if (email === null) return noCharge(null); // nothing found: deliver, but don't bill
    return email;
  },
);
```

**What counts as paid:**

- An item counts as paid only once the commit succeeds. If your callback
  throws, returns `noCharge(...)`, or outlives the hold's TTL, nothing is paid
  and the next request charges again.
- Requests racing for the same item can't all get it free, and they can't all
  pay. One of them charges while the others wait (up to `waitMs`, default 10
  seconds). Then the others get the item as already paid. If the charging
  attempt failed, the next one charges instead. After `waitMs`, a waiting
  request throws `StrictLedgerApiError` with code `item_charge_in_progress`.
- Items are owned per tenant. One tenant's purchase never unlocks anything for
  another.
- Deliver the result only after `chargeOnce` resolves, not from inside the
  callback. If the commit fails, `chargeOnce` throws and nothing was paid.

**Choosing an `itemKey`:**

- Make the key as narrow as what you deliver. A key per company would sell
  every person at that company for the price of one.
- The feature is part of the item: the same key under another feature is a
  different item, bought separately.
- Add a version when an item changes and should be paid for again, such as
  `report:${id}:v2`.

By default, an owned item stays owned forever. To charge again after some time,
for data that goes stale, set
[`itemRetentionDays`](#account-settings).

Items your customers bought before they moved to StrictLedger are charged again,
unless you [import those purchases](#move-customers-from-another-system).

## Check a balance

```ts
const wallet = await ledger.getWallet("cus_123");

wallet.availableCredits;  // spendable: permanent + expiring
wallet.reservedCredits;   // on hold
wallet.expiringCredits;   // the part of availableCredits that will expire
wallet.nextExpiryAt;      // when the next credits expire, or null
wallet.creditBuckets;     // expiring credits per grant, soonest first
wallet.recentLedger;      // the 20 most recent ledger entries
```

## Take back a grant

When the payment that bought credits is refunded or disputed, take back what
is still unspent of that grant. Store the grant's id (`ledgerEntryId`) with
the payment:

```ts
const { ledgerEntryId } = await ledger.grant({ tenantId: "cus_123", amount: 1_000, reason: "top-up" });
// store ledgerEntryId with the payment, e.g. on your Stripe payment record

// Later, when that payment is refunded:
const result = await ledger.revokeGrant("cus_123", ledgerEntryId, {
  reason: "payment refunded",
  idempotencyKey: `revoke:${refundId}`,
});
result.revokedCredits;      // taken back by this call
result.totalRevokedCredits; // taken back from this grant so far
result.balance;             // the customer's balance now
```

- **Only unspent credits:** credits already spent stay spent, and the total
  taken back never exceeds what the grant gave. Without `credits`, it takes
  back everything of the grant that is unspent.
- **Expiring grants:** what is left of that grant's own credits. Nothing once
  they have expired.
- **Credits that never expire** are pooled, so it is what is left of the
  grant, up to the customer's permanent credits. For example, after two
  top-ups of 100 credits each and 150 credits spent, 50 are left, so either
  grant can give back at most 50.
- **Held credits:** credits on hold for a pending charge aren't unspent yet.
  They can be taken back once the charge finishes and returns them.
- **Lost the id?** The grant is the `GRANT` entry in `getWallet().recentLedger`
  or in the [export](#export-the-ledger-and-balances); its `id` is the
  grant id.
- **Errors:** `revoke_exceeds_unspent` (422) when nothing, or less than
  `credits`, is unspent (the body has `revocable_credits`), `grant_not_found`
  (404) for an id that isn't this customer's grant, and `wallet_not_found`
  (404) for a customer never given credits.
- **Not an action:** like a refund, it doesn't count toward your plan's
  limits.

## Export the ledger and balances

Every ledger entry of every customer, a page at a time, for your accounting,
your data warehouse or a reconciliation:

```ts
let cursor = await loadCursor(); // undefined the first time
for await (const page of ledger.exportLedger({ cursor })) {
  await saveEntries(page.entries);
  if (page.nextCursor) await saveCursor(page.nextCursor);
}
```

- **Picks up where it stopped:** store the last page's `nextCursor`, and the
  next export returns only the entries written since. It's safe to run on a
  schedule, every minute or every night. Use the cursor for this, not
  `since`: `since` filters on `createdAt`, which can be earlier than the time
  an entry was finished writing.
- **Never skips an entry:** an entry appears once the requests that were in
  flight when it was written have finished, usually well under a second
  later. So an export that runs right after a write may not include it yet,
  but the next run from the stored cursor will: an export never passes over
  an entry that was still being written.
- **`invalid_cursor` after a stored cursor worked before:** we moved the
  database. Export again without a cursor; entries keep their `id`, so skip
  the ones you already have.
- **Order:** about the order they were written. Sort by `createdAt` for the
  exact order.
- **Filters:** `tenantId` for one customer, `since` (a `Date`) for entries
  from a time on, `idempotencyKey` for what one call wrote (see below),
  `limit` for the page size (1 to 1000, default 100). `listLedger` returns
  one page.
- **Find a call by its key:** every entry keeps the idempotency key of the
  call that wrote it (`idempotencyKey`), for as long as the ledger is kept.
  A key replays for 7 days, but the lookup has no limit, so the grant for
  a payment can be found from its key a year later:

  ```ts
  const { entries } = await ledger.listLedger({ tenantId: "cus_123", idempotencyKey: "pi_3PqR8s" });
  const grant = entries.find((e) => e.entryType === "GRANT");
  ```

  Keys are per customer, so without `tenantId` you get every customer's
  entries with that key. Keys are kept for good with the ledger, so don't
  put personal data, such as an email address, in one. Entries the clock wrote (`EXPIRE`,
  `CREDIT_EXPIRE`) have no key, and neither do entries written before keys
  were kept (December 2026).

### Usage per team

When a customer asks which of its teams used the credits, say who each charge
is for in `metadata`. It works the same with `charge`, `meter`, `chargeOnce`
and `withCreditHold`:

```ts
await ledger.charge("cus_123", 5, { metadata: { team: "sales" } });
```

Then add up the entries that charge for work. What you gave is under
`metadata`, inside the entry's own `metadata`:

```ts
const used = new Map<string, number>();
for await (const page of ledger.exportLedger({ tenantId: "cus_123" })) {
  for (const entry of page.entries) {
    // OVERAGE_DEDUCT: what the work used beyond its hold
    if (entry.entryType !== "COMMIT" && entry.entryType !== "OVERAGE_DEDUCT") continue;
    const { team = "unknown" } = (entry.metadata.metadata ?? {}) as { team?: string };
    used.set(team, (used.get(team) ?? 0) - entry.deltaAvailable - entry.deltaReserved);
  }
}
```

- **One month:** compare each entry's `createdAt` with the start and the end
  of the month.
- **Refunds** are entries of their own (`REFUND`), with the same
  `reservationId` as the charge they give back.
- **Personal data:** a team is enough for most statements. If you save a
  person's id, the entry is about that person.

### Every customer's balance

In `tenantId` order:

```ts
for await (const page of ledger.exportBalances()) {
  for (const t of page.tenants) {
    console.log(t.tenantId, t.availableCredits, t.expiringCredits, t.reservedCredits);
  }
}
```

Exports are reads: they don't count toward your plan's action limits. A page
costs one of its reads a second per 100 rows of `limit`, so a page of 1,000
costs 10.

## Show or delete a customer's data

When one of your customers asks what is stored about them, or asks to be
deleted (their rights under the GDPR), these two calls do it:

```ts
const data = await ledger.getCustomerData("cus_123");
await saveFile("cus_123.json", JSON.stringify(data, null, 2));

await ledger.deleteCustomer("cus_123"); // for good
```

- **`getCustomerData`** returns everything: balances, every ledger entry,
  every charge and hold, credits that expire, the items they own, and the
  requests of the last days with their stored answers.
- **`deleteCustomer`** deletes all of that at once. **It can't be undone.**
  Credits they have left are lost, so refund them first if you owe them
  that, and save what your bookkeeping has to keep.
- **They don't come back by accident:** a payment webhook that arrives late
  would otherwise give a deleted customer new credits. For 30 days,
  `addCredits`, `grant` and imports for that id are refused with
  `tenant_deleted` (410). Only a hash of the id is kept for that. For a new
  customer, use a new id.
- **Work that is under way** when you delete can't be charged: `commit`
  throws `wallet_not_found`.
- **Safe to repeat:** for 30 days, deleting again answers the same. An id that
  never existed throws `wallet_not_found`, so you notice a typo. Such an id
  isn't blocked, so in your payment webhook, check that the user still exists
  before you give credits.
- **A very long history** takes a while: the call waits up to 5 minutes. If it
  throws `wallet_busy` or a network error, the deletion may still finish, so
  call it again until it answers.
- **Your own copies are yours to delete:** what you've saved from exports, and
  the link between the id and the person in your own database.

Both work with test keys too, and neither counts as an action.

## Reconcile with Stripe

Three pieces keep your credits in step with Stripe: grant when a payment
succeeds, take back when it's refunded, and check every night that nothing
was missed. They rest on one rule: **key each top-up on its Stripe
PaymentIntent id** (`pi_…`). Both the payment and its refunds carry that
id, and the ledger keeps it for good, so you never need to store a grant
id. The examples use one-off payments through Checkout (`mode: "payment"`),
with your customer id in `client_reference_id`. Mark each top-up, and its
PaymentIntent, when you create the session, so the handlers can tell top-ups
from your other payments and whose they are: `metadata: { top_up: "1" }` and
`payment_intent_data: { metadata: { top_up: "1", customer_id: "cus_123" } }`.
Payments made before you add the marks aren't recognised as top-ups.
Two functions in the examples are yours: `isCustomer(id)` says whether that
customer still exists in your own database, and `paymentOfDeletedCustomer(session)`
tells you about a payment for one that doesn't.

**1. Grant on payment**, from both `checkout.session.completed` and
`checkout.session.async_payment_succeeded` (bank debits such as SEPA, Bacs
and ACH are only paid at the second):

```ts
async function grantTopUp(session: Stripe.Checkout.Session) {
  if (session.metadata?.top_up !== "1" || !session.client_reference_id) return; // not a top-up
  if (session.payment_status !== "paid" || typeof session.payment_intent !== "string") return;
  if (!(await isCustomer(session.client_reference_id))) return paymentOfDeletedCustomer(session); // see "Deleted customers"
  // Granted before, however long ago? (A repeated key only replays for 7 days.)
  const { entries } = await ledger.listLedger({ idempotencyKey: session.payment_intent });
  if (entries.some((e) => e.entryType === "GRANT")) return;
  await ledger.addCredits(session.client_reference_id, creditsFor(session), {
    idempotencyKey: session.payment_intent,
    reason: "top-up",
    metadata: { stripe_amount: session.amount_total },
  });
}
```

`stripe_amount` lets a partial refund take back its share of the credits.
The lookup guards against a webhook you resend weeks later; within 7 days
the key alone stops a second grant, even for two copies at the same moment.

**2. Take back on refund**, from `refund.created` and `refund.updated` (a
webhook endpoint on Stripe API version 2024-10-28 or later sends these):

```ts
const spent = (error: unknown) => error instanceof StrictLedgerApiError && error.code === "revoke_exceeds_unspent";

async function takeBack(refund: Stripe.Refund) {
  if (refund.status !== "succeeded" || typeof refund.payment_intent !== "string") return;
  if (await alreadyFlagged(refund.id)) return; // see "Nothing left to take back"
  const { entries } = await ledger.listLedger({ idempotencyKey: refund.payment_intent });
  const grant = entries.find((e) => e.entryType === "GRANT");
  if (!grant) {
    const payment = await stripe.paymentIntents.retrieve(refund.payment_intent);
    if (payment.metadata.top_up !== "1") return; // not a top-up
    const customer = payment.metadata.customer_id;
    if (customer && !(await isCustomer(customer))) return; // deleted, and their credits with them
    // Its grant isn't there yet: fail, so Stripe sends the refund again later.
    throw new Error(`no grant yet for ${refund.payment_intent}`);
  }
  // Taken back before, however long ago? (A repeated key only replays for 7 days.)
  for (const key of [`revoke:${refund.id}`, `revoke:${refund.id}:rest`]) {
    const { entries: done } = await ledger.listLedger({ tenantId: grant.tenantId, idempotencyKey: key });
    if (done.length > 0) return;
  }
  // A grant's entry keeps your metadata under `metadata`, next to its `reason`.
  const paid = Number((grant.metadata.metadata as { stripe_amount?: number } | undefined)?.stripe_amount);
  const credits = paid > 0 ? Math.floor((grant.deltaAvailable * refund.amount) / paid) : grant.deltaAvailable;
  if (credits === 0) return;
  try {
    await ledger.revokeGrant(grant.tenantId, grant.id, {
      credits,
      reason: "payment refunded",
      idempotencyKey: `revoke:${refund.id}`,
    });
  } catch (error) {
    if (!spent(error)) throw error;
    // The customer already spent some of them: take back what's left, and
    // decide about the rest yourself.
    const left = (error as StrictLedgerApiError & { body: { revocable_credits: number } }).body.revocable_credits;
    let taken = 0;
    if (left > 0) {
      try {
        const rest = await ledger.revokeGrant(grant.tenantId, grant.id, {
          credits: left,
          reason: "payment refunded, partly spent",
          idempotencyKey: `revoke:${refund.id}:rest`,
        });
        taken = rest.revokedCredits;
      } catch (error) {
        if (!spent(error)) throw error; // spent meanwhile too
      }
    }
    await flagForReview(refund.id, credits - taken); // keep it: see "Nothing left" below
  }
}
```

- **Only succeeded refunds** take credits back, so a pending refund takes
  nothing until it goes through. Both events may report the same refund as
  succeeded: within 7 days the `revoke:` keys make the second one change
  nothing, and after that the lookup of those keys does.
- **Nothing left to take back:** when the customer had spent all of it, the
  refund writes no entry, so a run more than 7 days later would try again,
  and could take credits added since. That's why `takeBack` skips the
  refunds `flagForReview` already got: keep them in your own records.
- **A refund before its grant** (the payment's webhook still on its way)
  fails the webhook, and Stripe retries it until the grant is there.
- **A refund that fails after succeeding** (`refund.failed`, or a
  `refund.updated` back to `requires_action` because the bank returned the
  money): if the ledger has an entry keyed `revoke:${refund.id}` or
  `revoke:${refund.id}:rest`, give back what those took with `addCredits`,
  keyed `refund-failed:${refund.id}`. A refund that failed while pending
  took nothing, so there is nothing to give back. If that refund later
  succeeds after all, `takeBack` sees its earlier entries and does nothing:
  take the credits back by hand.
- **Deleted customers:** `deleteCustomer` deletes the ledger entries these
  handlers look for, so they would see an old payment as never granted. The id
  is only blocked for 30 days, so after that a payment run again would give
  the customer their old credits back. That's what the `isCustomer` checks are
  for. A payment that arrives after the deletion isn't granted either:
  `paymentOfDeletedCustomer` should tell you once, so that you can refund it
  in Stripe. The nightly check also passes it payments from before the
  deletion, whose credits the customer did get: leave those alone. (A refund of
  a payment without `customer_id` in its PaymentIntent can't be matched, and
  shows up as a failure in the nightly check.)
- **Rounding:** each refund takes back its share rounded down, so several
  partial refunds can leave a credit or two with the customer.
- **Disputes:** when a dispute withdraws the funds
  (`charge.dispute.funds_withdrawn`), take back the same way, with the
  dispute's `payment_intent`, its `amount` and its id in the key. If you win
  it (`charge.dispute.funds_reinstated`), give back what that took, as for a
  failed refund. A dispute and a refund of the same payment can never take
  back more than the grant gave.

**3. Check every night** that no webhook was missed, by running both
handlers again over recent payments and refunds. Their keys and lookups make
a second run change nothing:

```ts
const since = Math.floor(Date.now() / 1000) - 7 * 86_400; // a week back
const failed: string[] = [];
for await (const session of stripe.checkout.sessions.list({ created: { gte: since }, status: "complete" })) {
  await grantTopUp(session).catch((error) => failed.push(`${session.id}: ${error}`));
}
for await (const refund of stripe.refunds.list({ created: { gte: since } })) {
  await takeBack(refund).catch((error) => failed.push(`${refund.id}: ${error}`));
}
if (failed.length > 0) await reportFailures(failed); // e.g. a refund whose payment was never granted
```

- **Look back far enough:** a week covers a session paid the day after it
  was created and most bank debits. Use longer if your slowest payment
  method takes longer to settle: both handlers check the ledger, your flagged
  refunds and whether the customer still exists before acting, so any lookback
  is safe.
- **A grant found missing** means a payment's webhook never arrived. Run the
  sessions first, as above, so a payment refunded meanwhile is granted and
  then taken back by its refund in the same run; or, to keep it simpler,
  report such sessions to a person instead of granting them.
- **Reads:** each handler call costs a few reads, which don't count as
  actions. At thousands of payments a night, collect the GRANT entries' keys
  from one `exportLedger({ since })` first and look up only the ones missing.

## Move customers from another system

This step is optional. For most imports, [`importCustomers`](#importcustomers)
is enough. Use `importTenants` when you need more control:

- balances made of several parts, some of them expiring;
- the price each purchase was bought for, and when;
- your own `importId` for each run;
- the full result for every customer.

Nothing else needs an import: `chargeOnce` works the same with or without
one.

```ts
const report = await ledger.importTenants(
  [
    {
      tenantId: "cus_123",
      // Their balance in the old system. A tenant's balance can be imported once.
      credits: [
        { amount: 420 },
        { amount: 100, expiresAt: "2026-12-31T23:59:59Z", reason: "december allowance" },
      ],
      // What they already bought: chargeOnce treats these items as paid.
      purchases: [{ itemKey: "email:p_981", feature: "email_lookup", credits: 1, purchasedAt: "2026-10-02" }],
    },
    // ...any number of customers
  ],
  {
    importId: "from-stripe-2026-11",
    onProgress: ({ tenantsDone, tenantsTotal }) => console.log(`${tenantsDone}/${tenantsTotal}`),
  },
);

for (const tenant of report.tenants) {
  if (tenant.status === "failed") console.warn(tenant.tenantId, tenant.error, tenant.message);
}
```

- **Any number of customers:** the SDK sends them 100 per request, and at most
  5,000 purchases per request. A customer with more purchases is spread over
  follow-up requests.
- **Safe to rerun:** run it again with the same `importId` and the same data,
  after a crash for example, and customers already imported come back as
  `replayed`. A customer whose data changed since is refused
  (`idempotency_key_mismatch`) rather than imported twice. Use a new `importId`
  for a later, different import.
- **Failures don't stop the run:** customers that fail are reported in
  `report.tenants`, not thrown. Fix them and rerun with the same `importId`.
  Common errors:
  - `credits_already_imported`;
  - `tenant_limit_reached`;
  - `invalid_import`;
  - `item_charge_in_progress`: one of the customer's items was being charged.
    Rerun once it settles.
- **Limits:** imports don't count toward the account's hourly or monthly
  limits.
- **Daily cap:** each account can import up to 1,000,000 customers and
  50,000,000 purchases per UTC day. Past that, customers are reported as failed
  with `import_limit_reached`. Rerun the same import after midnight UTC to
  carry on.
- **Switching over:** switch a customer to StrictLedger only after they're
  imported, and stop spending in the old system first. Otherwise their credits
  could be spent in both places.

## Account settings

```ts
// Owned items expire 90 days after purchase; after that, chargeOnce charges again.
await ledger.updateSettings({ itemRetentionDays: 90 });

// Owned for good (the default).
await ledger.updateSettings({ itemRetentionDays: null });

// Refuse spikes above the plan's rate with a 429 instead of absorbing them
// (Basic, Startup and Scale; see Rate limits). "flex" switches back.
await ledger.updateSettings({ mode: "hard_cap" });

const { itemRetentionDays, mode } = await ledger.getSettings();
```

A change takes effect at once for every tenant on the account; settings left
out stay as they are. Expired ownership records are deleted 7 days after they
expire. If you set a retention by mistake, raise it or clear it within that
week, and the items are owned again.

`mode` is `null` with a test key and on custom plans (their limits are
fixed), always `hard_cap` on the free plan, and `flex` during the trial.
Those can't be changed: sending the mode they already have changes nothing,
so what `getSettings()` returns can always be passed back to
`updateSettings`. Any other mode throws `not_available_in_test_mode` with a
test key, and `mode_not_available` on the free plan, a trial or a custom
plan (both 422). `mode_not_available` is also the answer to `flex` for a
billing period after the owner declined an upgrade.

## Errors

| Class | Thrown when | Useful fields |
| --- | --- | --- |
| `InsufficientCreditsError` | The tenant can't cover the credits (HTTP 402). Extends `StrictLedgerApiError`, so test for it first. | `availableCredits`, `upgrade` |
| `StrictLedgerApiError` | The API answered with an error status. | `status`, `code`, `body`, `retryAfterSeconds`, `rateLimit`, `upgrade` |
| `StrictLedgerNetworkError` | No HTTP response arrived, after all retries. | `cause` |

`reserve` is the exception: it resolves with `{ allowed: false }` instead of
throwing `InsufficientCreditsError`.

```ts
import { InsufficientCreditsError, StrictLedgerApiError } from "strictledger-sdk";

try {
  await ledger.withCreditHold({ tenantId, feature: "report", estimateCredits: 50 }, runReport);
} catch (error) {
  if (error instanceof InsufficientCreditsError) {
    // Show a top-up prompt: error.availableCredits
  } else if (error instanceof StrictLedgerApiError && error.status === 429) {
    // Over the plan's rate even after the client's own retries:
    // try again after error.retryAfterSeconds
  } else {
    throw error;
  }
}
```

Common codes on `StrictLedgerApiError`:

| Status | Codes |
| --- | --- |
| 400 | A request the server refuses before acting: `invalid_request` (unknown field or wrong type), `invalid_json`, `missing_idempotency_key`, or `invalid_<field>` such as `invalid_amount` |
| 401 | `missing_api_key`, `invalid_api_key` |
| 403 | `account_suspended`, `tenant_limit_reached` |
| 404 | `wallet_not_found` (the tenant has never been granted credits, or was deleted), `reservation_not_found`, `grant_not_found` |
| 409 | `item_charge_in_progress`, `import_in_progress`, `reservation_not_pending`, `charge_not_refundable` |
| 410 | `tenant_deleted`: a grant or an import for a customer you deleted in the last 30 days. Don't retry it |
| 422 | `idempotency_key_mismatch`, `idempotency_key_reused`, `invalid_expires_at`, `balance_overflow`, `refund_exceeds_charge`, `revoke_exceeds_unspent`, `not_an_item_charge`, `item_not_owned`, `mode_not_available`, `not_available_in_test_mode` |
| 429 | `rate_limited` (retried automatically), `hourly_limit_exceeded` (test keys and some custom plans), `monthly_quota_exceeded`, `import_limit_reached` |
| 503 | `wallet_busy`, `service_busy` (retried automatically) |

## Retries, timeouts and idempotency

- **Safe retries:** every grant, reserve, commit, release, refund, revoke and import sends an
  `Idempotency-Key`. The client
  retries on network errors and 5xx responses with exponential backoff, and
  on rate limits (`rate_limited`) after the server's `Retry-After` (at most
  30 seconds), always with the same key. The server answers a repeated key
  with the original response, so a retry never charges twice. Hourly and
  monthly limits aren't retried.
- **Your own keys:** pass `{ idempotencyKey }` as the last argument to make
  a call idempotent across process restarts as well:

  ```ts
  await ledger.addCredits("cus_123", 500, { idempotencyKey: `invoice:${invoiceId}` });
  ```

  A key replays the first answer it got, except a hold or charge refused for
  too few credits: that changed nothing, so the same call goes through after
  a top-up. If the hold behind a `charge`, `meter` or `withCreditHold` ended
  without charging, calling again with the same key makes a new one. A plain
  `reserve` answers with the ended hold unless you pass
  `retryEndedHold: true`. Keys are remembered for 7 days, longer than payment
  providers retry a webhook (Stripe: up to 3 days). After that, a repeated
  key acts again, but the ledger still shows what the first call wrote:
  `listLedger({ idempotencyKey })` finds it at any time.
- **Same key at the same moment:** two calls with the same key and customer
  at once (duplicate webhooks, a double click) are taken one at a time: the
  later one waits for the first and gets its answer. Nothing is applied
  twice. If a customer's wallet stays busy for over 10 seconds, a call can
  still fail with `wallet_busy` (503) after the client's retries; retrying
  with the same key is safe.
- **Timeouts:** `timeoutMs` (default 10 seconds) limits each attempt,
  including reading the response. Import requests get up to 5 minutes.
- **Cancelling:** pass `{ signal }` to cancel a call with an
  `AbortController`.

## Rate limits

Limits depend on your plan, and are counted in **actions** a minute:

| Plan | Price | Rate | Burst | Hourly line | Flex ceiling | Reads |
| --- | --- | --- | --- | --- | --- | --- |
| Free | $0, no card needed | 5 a minute | 20 | 300 | none (60 a minute in its grace period) | 10 a second |
| Basic | $19 a month | 60 a minute | 150 | 3,600 | 300 a minute, bursts of 750 | 50 a second |
| Startup | $79 a month | 300 a minute | 750 | 18,000 | 1,800 a minute, bursts of 4,000 | 250 a second |
| Scale | $349 a month | 1,800 a minute | 4,000 | 108,000 | 3,600 a minute, bursts of 7,500 | 1,000 a second |
| Trial | 7 days free, with a card | as Scale, in Flex mode | | | | |

Larger custom (Enterprise) plans are available.

**What counts as an action:** a call that adds or takes credits.
- `addCredits`, `charge`, `meter` and `chargeOnce` each count once, and so do
  `grant` and `reserve` in the full API.
- Finishing a charge doesn't count again, so a started charge can always
  finish.
- Reading balances, exports, settings, refunds, revokes and imports don't
  count as actions. Reads (and settings changes, refunds and revokes) have a
  per-second limit of their own (the last column). An export page counts as
  one read per 100 rows of its `limit`.

**How the limits work:** each account has a bucket of actions that holds up
to its burst and refills at its rate. Each action takes one; with the bucket
empty, an action gets `rate_limited` (429) with a `Retry-After`, which the
client waits out and retries by itself, twice. So a free account can do 20
actions at once, then one every 12 seconds.

**Flex and Hard Cap mode (paid plans):**
- **Flex** (the default): the bucket refills at the plan's Flex ceiling, so
  spikes are absorbed instead of refused. An account above its plan's hourly
  line in 10 separate clock hours of a billing period moves up a plan: its
  owner is emailed at once, and 72 hours later the next plan's price applies
  from the next invoice (no proration) and its limits at once, unless the
  owner declined. Declining keeps the plan, and the whole next billing period
  runs in Hard Cap mode; until it's over, the owner can't switch back to Flex,
  but can move up a plan on the account page at any time. One step per billing
  period. A period's hours count until 72 hours before its renewal; later ones
  count toward the next period.
- **Hard Cap**: the plan's own rate and burst. Above them, a 429; the plan
  never changes on its own. Switching to it while an upgrade is waiting
  declines the upgrade.
- **Dropping an upgrade before its first bill** ends its limits at once and
  counts as declining it. A plan the owner moved up to on the account page is
  billed once before it can be dropped. After the first bill, a drop keeps the
  limits until the renewal, as they're paid for.
- Switch with `updateSettings({ mode: "hard_cap" })` (see
  [Account settings](#account-settings)), or on the account page the emails
  link to.
- **Quiet months:** at each renewal, a Flex account on Startup or Scale whose
  last period was above the lower plan's hourly line in fewer than 10 hours is
  emailed an offer to drop to it: the lower price from the next invoice, its
  limits from then (this month is already paid for). The offer can be muted
  for 90 days. Basic is never moved to Free.
- **Renewal reminder:** 72 hours before each renewal, the owner is emailed
  its date and the amount to be charged, including a plan change that lands
  before it (and what declining a running upgrade would charge instead).

**The free plan's grace period:** a free account refused when its clock hour
already has 250 actions, or that reaches 300 in an hour, gets a one-time
24-hour grace period at 60 actions a minute instead, and its owner is emailed.
A quick burst test (fewer than 250 actions in the hour) just gets 429s and
doesn't use it up. After it, the free plan's limits apply again.

**From Free to a paid plan:**
1. **Card:** while a free account is in its grace period (and on refusals
   after it), responses carry a card link: a Stripe page where the account's
   owner saves a card. Nothing is charged then.
2. **Trial:** saving the card starts a 7-day free trial on Scale's limits, in
   Flex mode. That's the only way a trial starts, so every trial has a card
   on file. During the trial, every response says when it ends and which
   plan the traffic so far fits.
3. **Quote (day 5):** two days before the trial ends, its plan is picked and
   frozen, and the owner is emailed the quote with a link to the account page
   (the traffic chart, and a choice to cap the account at a lower plan in
   Hard Cap mode). The pick is the 95th percentile of the trial's hourly
   action counts (quiet hours count as 0, so one-off spikes don't decide
   it), matched to the smallest plan whose hourly line covers it, at least
   Basic. A charge is one action. Traffic after the quote never raises it.
4. **Plan (day 7):** the account moves to the quoted plan, and billing
   starts.

   To stop, cancel on your [dashboard](https://strictledger.com/dashboard)
   before then: the trial still runs to its end, nothing is charged, and
   the account moves to the free plan. Meanwhile responses give `free` as the
   plan after the trial.

   Each account gets one trial. A free account that has had one moves to the
   plan its last 7 days of traffic fit once it gives a card, and is billed
   from that day.
- **Cancelling a paid plan** works the same way, on the dashboard: it keeps
  working until the end of the month you've paid for, nothing more is
  charged, and you can undo it until then. After that the account is on the
  free plan, with its customers, balances and history.
- **If a payment fails** (when the trial ends, or a monthly renewal), the
  account keeps its plan for 48 hours. Responses carry the card link and the
  deadline, and a new card is charged straight away. If no working card
  arrives in that time, the account moves to the free plan. It is never
  locked out.

The client tells you all of this. Pass `onUpgrade` when you create it, and
pass each notice on to whoever runs the account (log it, alert, show it in
your admin page), not to your end users. The client calls it once for each
distinct notice, whether the call that brought it succeeded or failed.
`onUpgrade` may be async: the client doesn't wait for it, and ignores what it
throws or rejects with. In serverless functions, work left running after the
response may be cut off, so keep it quick or use the platform's `waitUntil`.
Each client remembers only its own last notice, so with several servers each
may report the same notice once. The dates in a notice are `Date` objects.

```ts
import { StrictLedgerClient, type UpgradeNotice } from "strictledger-sdk";

const ledger = new StrictLedgerClient({
  apiKey: process.env.STRICTLEDGER_API_KEY!,
  onUpgrade: (notice) => describe(notice),
});

function describe(notice: UpgradeNotice) {
  if (notice.paymentDueBy) {
    console.warn(`StrictLedger: a payment failed. Give a working card at ${notice.cardUrl} before ${notice.paymentDueBy.toISOString()}`);
  } else if (notice.changeAt) {
    console.info(`StrictLedger: the account moves to the ${notice.plan} plan on ${notice.changeAt.toISOString()}`);
  } else if (notice.trialEndsAt) {
    console.info(`StrictLedger: the trial ends ${notice.trialEndsAt.toISOString()}; then the ${notice.plan} plan${notice.plan === "free" ? "" : ", billed monthly"}`);
  } else if (notice.cardUrl) {
    const what = notice.plan === "trial" ? "start the 7-day free trial" : "move to a paid plan, billed from today";
    console.warn(`StrictLedger: give a card at ${notice.cardUrl} to ${what}`);
  } else {
    const { plan, graceEndsAt } = notice;
    console.warn(`StrictLedger: move to the ${plan} plan${graceEndsAt ? ` before ${graceEndsAt.toISOString()}` : ""}`);
  }
}
```

`ledger.upgrade` also holds the notice from the client's latest response.

| Field | When |
| --- | --- |
| `plan` | Always: the plan to move to. During the trial, the plan the traffic fits (frozen 2 days before it ends). With `changeAt`, the plan the account moves to then. While a payment is due, the plan being paid for |
| `graceEndsAt` | While a free account's grace period runs |
| `cardUrl` | From free: with `plan` `trial`, saving a card starts the trial and nothing is charged until it ends; with `plan` `basic`, the account has had its trial, so saving a card moves it to the plan its last 7 days fit and bills it at once. And while a payment is due |
| `trialEndsAt` | During the trial |
| `changeAt` | A scheduled plan change: an upgrade 72 hours after its notice (the owner can decline until then), or a drop at the next renewal |
| `paymentDueBy` | While a payment is due |

Errors carry the same notice as `error.upgrade`, `InsufficientCreditsError`
included.
`ledger.rateLimit` shows where an account with an hourly limit (a test key,
or some custom plans) stands against it, as of the last response:

```ts
const limit = ledger.rateLimit; // undefined if the account has no hourly limit
if (limit && limit.remaining < 10) console.warn(`${limit.remaining} actions left until ${limit.resetAt.toISOString()}`);
```

## Client options

```ts
import { StrictLedgerClient } from "strictledger-sdk";

const ledger = new StrictLedgerClient({
  apiKey: process.env.STRICTLEDGER_API_KEY!, // required
  timeoutMs: 10_000,
  maxRetries: 2,
  retryDelayMs: 200,
  onUpgrade: (notice) => console.warn("StrictLedger plan notice", notice),
});
```

| Option | Default | |
| --- | --- | --- |
| `apiKey` | (required) | Your secret API key: `sl_live_…` for real customers, `sl_test_…` for [test mode](#test-mode). |
| `baseUrl` | `https://api.strictledger.com` | Where requests are sent. You only need it to go through a proxy of your own, or to reach a fake server in your tests. The default is exported as `DEFAULT_BASE_URL`. An empty string throws, so a blank environment variable can't silently send traffic to the hosted API. |
| `timeoutMs` | `10000` | Timeout for each attempt, in milliseconds. |
| `maxRetries` | `2` | Retries for network errors, 5xx responses and `rate_limited`. |
| `retryDelayMs` | `200` | Base delay for exponential backoff, in milliseconds. |
| `headers` | none | Extra headers sent with every request. |
| `fetch` | `globalThis.fetch` | A custom `fetch` implementation. |
| `onUpgrade` | none | Called once for each distinct [upgrade notice](#rate-limits). |

## Upgrading from `tokenledger-sdk`

TokenLedger is now StrictLedger, and the package is `strictledger-sdk`:

```bash
npm uninstall tokenledger-sdk
npm install strictledger-sdk
```

Change the imports from `"tokenledger-sdk"` to `"strictledger-sdk"`. The
classes are now `StrictLedgerClient`, `StrictLedgerApiError` and
`StrictLedgerNetworkError`; the old `TokenLedger…` names still work but are
deprecated. New API keys start `sl_live_` and `sl_test_`; keys from before
(`tl_live_`, `tl_test_`) keep working. The API is at
`https://api.strictledger.com`, the client's default.

## Upgrading from 0.8

0.9 changes no function, but you need it: the API moved to Stockholm, and its
address is now `https://api.strictledger.com`, the client's new default. The old
one, `https://strictledger-api.fly.dev`, is closed, so 0.8 and earlier can't reach
the API unless you set `baseUrl` to the new address. If you set `baseUrl` to the
old address, or allow outgoing connections by host name, change it there too.

## Upgrading from 0.7

0.8 adds two functions and changes nothing you call: `getCustomerData` and
`deleteCustomer` (see
[Show or delete a customer's data](#show-or-delete-a-customers-data)). A grant
for a customer you deleted in the last 30 days throws `tenant_deleted` (410).

## Upgrading from 0.6

0.7 makes a failed charge retryable under the same `idempotencyKey`. No code
needs to change:
- **Too few credits:** a `charge`, `meter`, `withCreditHold` or `reserve` that
  was refused goes through after a top-up, with the same key. The server does this, so it
  works with older versions too. If you relied on a refused key staying
  refused, check your own records instead.
- **A hold that ended before its commit** (a crash, or work that threw):
  `charge`, `meter` and `withCreditHold` make a new hold when called again
  with the same key. Before, they failed with `reservation_not_pending` for 7
  days. `reserve` has this as an option, `retryEndedHold`.
- `hold.signal` no longer aborts at once on holds longer than 24.8 days.

## Upgrading from 0.5

0.6 adds options and changes nothing you call:
- Ledger entries have a new field, `idempotencyKey`: the key of the call
  that wrote them. `listLedger` and `exportLedger` take `idempotencyKey` to
  find what one call wrote, at any time (see
  [Export the ledger and balances](#export-the-ledger-and-balances) and
  [Reconcile with Stripe](#reconcile-with-stripe)).
- A hold can last up to 30 days (`ttlSeconds` up to 2,592,000; it was one
  day). See [Hold credits until a review](#hold-credits-until-a-review).

## Upgrading from 0.4

0.5 adds functions and changes nothing you call:
- `revokeGrant` takes back what is unspent of a grant (see
  [Take back a grant](#take-back-a-grant)).
- `listLedger` / `exportLedger` and `listBalances` / `exportBalances` export
  the ledger and every customer's balances (see
  [Export the ledger and balances](#export-the-ledger-and-balances)).
- Ledger entries have a new type, `REVOKE`, and a new field, `grantEntryId`
  (the grant a `REVOKE` took credits back from). Code that switches over
  every `entryType` gets one more case.

## Upgrading from 0.3

0.4 follows the new plans (Free, Basic, Startup and Scale, with limits a
minute; see [Rate limits](#rate-limits)), and changes nothing you call:
- `getSettings()` also returns `mode`, and `updateSettings` takes
  `{ mode: "flex" | "hard_cap" }`. It now changes only the settings you pass,
  so `updateSettings({ mode })` leaves `itemRetentionDays` as it is.
- Upgrade notices name the new plans (`basic`, `startup`, `scale`), and have
  `changeAt` when a plan change is scheduled.
- `hourly_limit_exceeded` now comes only with a test key or on some custom
  plans; the standard plans answer `rate_limited` with a `Retry-After`.

## Upgrading from 0.2

0.3 changes one return value: `charge` returns `{ balance, chargeId }`
instead of the balance, so you can [refund](#refund) the charge later.
Replace `const balance = await ledger.charge(…)` with
`const { balance } = await ledger.charge(…)`. Everything else is additions:
`refund`, test keys, `onUpgrade`, and `chargeId` on `meter`'s hold and
`chargeOnce`'s item.

## Upgrading from `VaultClient`

The classes were renamed. The old names still work but are deprecated:

| Old | New |
| --- | --- |
| `VaultClient`, `TokenLedgerClient` | `StrictLedgerClient` |
| `VaultClientOptions`, `TokenLedgerClientOptions` | `StrictLedgerClientOptions` |
| `VaultApiError`, `TokenLedgerApiError` | `StrictLedgerApiError` |
| `VaultNetworkError`, `TokenLedgerNetworkError` | `StrictLedgerNetworkError` |

## HTTP API (any language)

The SDK is a thin layer over a JSON HTTP API. You can call the API directly
from any language that can send HTTPS requests.

> **Call it from your backend, never from a frontend.** Your API key can spend
> and grant credits for every one of your customers. Keep it on your server.
> Your web or mobile frontend talks to your own backend, and your backend talks
> to StrictLedger.

### Basics

| | |
| --- | --- |
| Base URL | `https://api.strictledger.com` |
| Authentication | `Authorization: Bearer sl_live_…` on every `/v1` request (`sl_test_…` for [test mode](#test-mode)) |
| Body | JSON with `Content-Type: application/json`. Field names are `snake_case`. |
| Unknown fields | Refused with 400 `invalid_request`, so a typo like `expiresAt` can't be silently ignored |
| Credits | Whole numbers, up to 9,007,199,254,740,991 (2^53 − 1) |
| Times | RFC 3339 in UTC, such as `2026-12-31T23:59:59Z` |
| `tenant_id`, `feature`, `item_key` | 1–255 characters, no control characters |
| `metadata` | Any JSON object, up to 16 KB. Stored with the grant, hold or commit. The entries that charge for a hold (`COMMIT` and `OVERAGE_DEDUCT`) have the metadata of the hold and of its commit together, under `metadata.metadata`. |
| `reason` | Free text, up to 1,024 characters |

| Method | Path | Does |
| --- | --- | --- |
| `POST` | [`/v1/credits/grant`](#post-v1creditsgrant) | Add credits to a tenant's wallet |
| `POST` | [`/v1/credits/reserve`](#post-v1creditsreserve) | Put a hold on credits |
| `POST` | [`/v1/credits/commit`](#post-v1creditscommit) | Charge a hold with what was used |
| `POST` | [`/v1/credits/release`](#post-v1creditsrelease) | Cancel a hold |
| `POST` | [`/v1/credits/refund`](#post-v1creditsrefund) | Give back all or part of a committed charge |
| `POST` | [`/v1/credits/revoke`](#post-v1creditsrevoke) | Take back what is unspent of a grant |
| `GET` | [`/v1/tenants/{tenant_id}/wallet`](#get-v1tenantstenant_idwallet) | Balances and recent ledger entries |
| `GET` | [`/v1/ledger`](#get-v1ledger) | Every ledger entry, a page at a time |
| `GET` | [`/v1/tenants`](#get-v1tenants) | Every tenant's balances, a page at a time |
| `POST` | [`/v1/import`](#post-v1import) | Move customers from another system |
| `GET`, `PATCH` | [`/v1/settings`](#get-and-patch-v1settings) | Account settings |
| `GET` | [`/livez`, `/healthz`](#get-livez-and-healthz) | Health checks, no key needed |

### Idempotency keys

Every `POST` needs an `Idempotency-Key` header, so that retrying can never
charge twice:

- **Format:** 1–255 visible ASCII characters. A UUID works, but a key that
  names the action is better, such as `invoice:in_8812` for a top-up or
  `<reservation_id>:commit` for a commit.
- **Same request again:** send the same key, endpoint and body within 7 days,
  and the server doesn't act again. It answers with the first response (same
  status, same body) and adds the header `Idempotent-Replayed: true`. That's
  how you retry safely after a timeout.
- **Found later:** the ledger entries a request writes keep its key, so
  `GET /v1/ledger?idempotency_key=...` finds them after the 7 days too.
  Keys are kept for good, so don't put personal data, such as an email
  address, in one.
- **New action:** use a new key.
- **A reserve refused for too few credits (402) isn't stored:** nothing was
  written, so the same request with the same key goes through after a top-up.
  A commit refused with 402 is stored: to commit again, after a top-up or
  with a lower amount, use a new key.
- **A hold that ended unpaid:** a repeated reserve answers with its first
  hold, even one that was released or expired since, and committing that
  gives 409 `reservation_not_pending`. To retry a charge under the same key,
  such as an order id, send `"retry_ended_hold": true` with the reserve (see
  [below](#post-v1creditsreserve)).
- **Conflicts:**
  - the same key with a different body gives 422 `idempotency_key_mismatch`;
  - the same key on another endpoint gives 422 `idempotency_key_reused`;
  - a missing key gives 400 `missing_idempotency_key`.
- **Validation errors (400) aren't stored:** fix the request and send it again.
- **Scope:** keys are kept per tenant, so two tenants can't collide.

### Errors and retries

Errors come back as JSON with a code and a message. Some include more
fields, such as `available_credits` on a 402:

```json
{ "error": "insufficient_credits", "allowed": false, "available_credits": 1458, "requested_credits": 1000000 }
```

The codes are listed under [Errors](#errors). Validation errors (400) name the
field, such as `invalid_amount`, `invalid_ttl_seconds` or `invalid_item_key`.

**When to retry:**

- **Network error or timeout:** retry with the same `Idempotency-Key`.
- **`5xx`, including 503 `wallet_busy` and `service_busy`:** retry with the
  same key, after `Retry-After` seconds or an exponential backoff.
- **429 `rate_limited`:** this is the per-second limit, and it clears quickly.
  Wait `Retry-After` seconds (usually 1), then retry with the same key.
- **429 `hourly_limit_exceeded` and `monthly_quota_exceeded`:** don't retry
  in a loop. `Retry-After` says how many seconds until the limit resets.
- **409 `item_charge_in_progress`:** see
  [Charge once per item over HTTP](#charge-once-per-item-over-http).

### Rate-limit headers

Limits count actions, as described under [Rate limits](#rate-limits):
- `POST /v1/credits/grant` is one action.
- `POST /v1/credits/reserve` plus its commit or release is one action, split
  half and half.
- Reads (`GET`) and `PATCH /v1/settings` have a per-second limit of their
  own, so an account at its action limit can still switch modes.
- Commits, releases, reads and settings never count toward an hourly limit,
  and are never refused by it.
- Over a limit: 429 with a `Retry-After` header, in seconds.

Responses carry these headers:

| Header | Meaning |
| --- | --- |
| `X-RateLimit-Limit` | Test keys and some custom plans only: actions allowed this hour |
| `X-RateLimit-Remaining` | With an hourly limit: actions left this hour |
| `X-RateLimit-Reset` | With an hourly limit: when the count resets, as Unix time in seconds |
| `X-RateLimit-Grace-Ends` | While a one-time grace period runs: when it ends, as Unix time in seconds |
| `X-Upgrade-To` | During a free account's grace period, and with refusals by the plan's limits: the plan to move to (`trial`, `basic` once the account has had its trial, `startup`, `scale`, or `paid` for a custom plan). During the trial: the plan the traffic fits (frozen 2 days before it ends), which the account moves to when the trial ends, or `free` if the trial was cancelled. With `X-Plan-Change-At`: the plan the account moves to then. While a payment is due: the plan being paid for |
| `X-Plan-Change-At` | A scheduled plan change, as Unix time in seconds: an upgrade 72 hours after its notice email (the owner can decline until then), or a drop to a lower plan at the next renewal |
| `X-Card-Url` | A web page where the account's owner gives a card (Stripe Checkout). Sent from free: with `X-Upgrade-To: trial`, saving a card starts the free trial and nothing is charged until it ends; with `X-Upgrade-To: basic` the account has had its trial, so saving a card moves it to the plan its last 7 days fit and bills it at once. And while a payment is due |
| `X-Trial-Ends` | During the trial: when it ends, as Unix time in seconds |
| `X-Payment-Due-By` | A payment failed: give a working card at `X-Card-Url` before this time (Unix seconds), or the account moves to the free plan |

### `POST /v1/credits/grant`

Adds credits to a tenant's wallet. The first grant creates the wallet.

```bash
curl https://api.strictledger.com/v1/credits/grant \
  -H "Authorization: Bearer $STRICTLEDGER_API_KEY" \
  -H "Idempotency-Key: signup:cus_123" \
  -H "Content-Type: application/json" \
  -d '{"tenant_id": "cus_123", "amount": 500, "reason": "monthly allowance", "expires_at": "2026-12-31T23:59:59Z"}'
```

| Field | | |
| --- | --- | --- |
| `tenant_id` | required | Your id for the customer |
| `amount` | required | Credits to add, at least 1 |
| `expires_at` | optional | Must be in the future and before the year 10000 (UTC). Without it, the credits never expire. |
| `reason` | optional | Shown on the ledger entry and the credit bucket |
| `metadata` | optional | Stored on the ledger entry |

```json
{
  "tenant_id": "cus_123",
  "available_credits": 1500,
  "reserved_credits": 0,
  "expiring_credits": 500,
  "granted_credits": 500,
  "ledger_entry_id": "b5a889c7-1329-427e-b846-7db0e967a39b",
  "updated_at": "2026-11-27T14:11:41.876258Z",
  "bucket_id": "170d2cc5-573b-4e96-87b9-8ef3b7658ec5",
  "expires_at": "2026-12-31T23:59:59Z"
}
```

`bucket_id` and `expires_at` only appear for expiring credits.

**Errors:**
- 403 `tenant_limit_reached`: a new tenant would go over your plan's tenant
  limit.
- 422 `invalid_expires_at`: the expiry isn't in the future, or is past the
  year 9999.
- 422 `balance_overflow`: the balance would exceed the maximum.

### `POST /v1/credits/reserve`

Puts a hold on credits before metered work starts. The hold is returned
automatically if it's neither committed nor released within `ttl_seconds`.

```bash
curl https://api.strictledger.com/v1/credits/reserve \
  -H "Authorization: Bearer $STRICTLEDGER_API_KEY" \
  -H "Idempotency-Key: 5f0c9c1e-3a8b-4a4f-9a51-2f9e2c1d7b10" \
  -H "Content-Type: application/json" \
  -d '{"tenant_id": "cus_123", "feature": "report", "estimate_credits": 50, "ttl_seconds": 120}'
```

| Field | | |
| --- | --- | --- |
| `tenant_id` | required | |
| `feature` | required | What you meter, such as `"report"` |
| `estimate_credits` | required | Credits to hold, at least 1 |
| `ttl_seconds` | optional | How long the hold lives: 1–2,592,000 (30 days), default 60 |
| `item_key` | optional | Charge this item only once. See [below](#charge-once-per-item-over-http). |
| `metadata` | optional | Stored with the hold, and on the ledger entry when the hold is charged |
| `retry_ended_hold` | optional | `true`: if this `Idempotency-Key` already made a hold that was released or expired without charging, make a new one. A hold that is pending or committed is still answered as before, so nothing is charged twice. Default `false`. It isn't part of the body a repeated key is compared with. |

Allowed (200):

```json
{
  "allowed": true,
  "reservation_id": "4d8a9515-00cc-4421-8753-c3996a5d3cda",
  "remaining_available": 1450,
  "reserved_balance": 50,
  "expires_at": "2026-11-27T14:13:41.987822Z"
}
```

Not enough credits (402). A tenant that has never been granted credits gets the
same answer, with `available_credits` 0:

```json
{ "allowed": false, "error": "insufficient_credits", "available_credits": 1458, "requested_credits": 1000000 }
```

### `POST /v1/credits/commit`

Charges a hold with what the work actually used. If it used less than the
hold, the rest goes back to the tenant. If it used more, the difference is
taken from the balance.

```bash
curl https://api.strictledger.com/v1/credits/commit \
  -H "Authorization: Bearer $STRICTLEDGER_API_KEY" \
  -H "Idempotency-Key: 4d8a9515-00cc-4421-8753-c3996a5d3cda:commit" \
  -H "Content-Type: application/json" \
  -d '{"tenant_id": "cus_123", "reservation_id": "4d8a9515-00cc-4421-8753-c3996a5d3cda", "actual_credits_used": 42}'
```

| Field | | |
| --- | --- | --- |
| `tenant_id` | required | |
| `reservation_id` | required | From the reserve |
| `actual_credits_used` | required | 0 or more. At least 1 for an item hold (release it to charge nothing). |
| `metadata` | optional | Stored on the ledger entry, together with the hold's. If both have the same key, this one is kept. |

```json
{
  "reservation_id": "4d8a9515-00cc-4421-8753-c3996a5d3cda",
  "status": "COMMITTED",
  "reserved_amount": 50,
  "committed_amount": 42,
  "refunded_credits": 8,
  "overage_credits": 0,
  "expired_credits": 0,
  "available_credits": 1458,
  "reserved_credits": 0,
  "expiring_credits": 458
}
```

`expired_credits` counts refunded credits whose expiry date passed while they
were on hold: they expire instead of going back to the balance.

**Errors:**
- 402 `insufficient_credits` (with `overage_credits`): the work used more than
  the hold, and the balance can't cover the difference. The hold stays
  pending: commit at most the held amount, or release it.
- 404 `reservation_not_found`.
- 409 `reservation_not_pending`: the hold was already committed, released or
  expired. If it expired because the TTL passed, nothing was charged, so
  don't deliver the result.

### `POST /v1/credits/release`

Cancels a hold and returns all of it to the tenant.

```bash
curl https://api.strictledger.com/v1/credits/release \
  -H "Authorization: Bearer $STRICTLEDGER_API_KEY" \
  -H "Idempotency-Key: fe15aef3-ea17-47b0-a9e6-1e94f20b588b:release" \
  -H "Content-Type: application/json" \
  -d '{"tenant_id": "cus_123", "reservation_id": "fe15aef3-ea17-47b0-a9e6-1e94f20b588b", "reason": "report_failed"}'
```

```json
{
  "reservation_id": "fe15aef3-ea17-47b0-a9e6-1e94f20b588b",
  "status": "RELEASED",
  "released_credits": 30,
  "expired_credits": 0,
  "available_credits": 1458,
  "reserved_credits": 0,
  "expiring_credits": 458
}
```

The errors are the same as for commit.

### `POST /v1/credits/refund`

Gives back all or part of a committed charge, as permanent credits. The
charge is the reservation that was committed: its `reservation_id`.

```bash
curl https://api.strictledger.com/v1/credits/refund \
  -H "Authorization: Bearer $STRICTLEDGER_API_KEY" \
  -H "Idempotency-Key: refund:order_8812" \
  -H "Content-Type: application/json" \
  -d '{"tenant_id": "cus_123", "reservation_id": "fe15aef3-ea17-47b0-a9e6-1e94f20b588b", "credits": 10, "reason": "order cancelled"}'
```

| Field | | |
| --- | --- | --- |
| `tenant_id` | required | |
| `reservation_id` | required | The committed charge |
| `credits` | optional | How much to give back. Default: everything not refunded yet |
| `revoke_item` | optional | `true` also takes back the item a charge-once charge paid for. Allowed on its own (no `credits`) after a full refund |
| `reason`, `metadata` | optional | Stored on the `REFUND` ledger entry |

```json
{
  "reservation_id": "fe15aef3-ea17-47b0-a9e6-1e94f20b588b",
  "refunded_credits": 10,
  "total_refunded_credits": 10,
  "charged_credits": 30,
  "item_revoked": false,
  "available_credits": 1468,
  "reserved_credits": 0,
  "expiring_credits": 458
}
```

- 422 `refund_exceeds_charge`: more than is left to refund. The body has
  `refundable_credits`.
- 409 `charge_not_refundable`: the reservation isn't committed (its `status`
  is in the body).
- 422 `not_an_item_charge`: `revoke_item` on a charge that paid for no item.
- 422 `item_not_owned`: `revoke_item` alone on a fully refunded charge whose
  item is no longer owned through it (already revoked, bought again, or past
  its retention).
- 404 `reservation_not_found`: no such charge for this tenant.

A refund isn't an action: it doesn't count toward the plan's limits or its
traffic, and is limited like a read.

### `POST /v1/credits/revoke`

Takes back what is still unspent of a grant, for example when the payment
that bought it is refunded. The grant is named by its `ledger_entry_id`, as
`/v1/credits/grant` returned it (or the `id` of its `GRANT` ledger entry).

```bash
curl https://api.strictledger.com/v1/credits/revoke \
  -H "Authorization: Bearer $STRICTLEDGER_API_KEY" \
  -H "Idempotency-Key: revoke:re_3Q8x" \
  -H "Content-Type: application/json" \
  -d '{"tenant_id": "cus_123", "grant_id": "0b6a4cf1-3c55-4d0e-9a51-6f4f0f7f2d3e", "reason": "payment refunded"}'
```

| Field | | |
| --- | --- | --- |
| `tenant_id` | required | |
| `grant_id` | required | The grant's `ledger_entry_id` |
| `credits` | optional | How much to take back. Default: everything of the grant that is unspent |
| `reason`, `metadata` | optional | Stored on the `REVOKE` ledger entry |

```json
{
  "grant_id": "0b6a4cf1-3c55-4d0e-9a51-6f4f0f7f2d3e",
  "revoked_credits": 700,
  "total_revoked_credits": 700,
  "granted_credits": 1000,
  "ledger_entry_id": "5f0c2b8e-61a4-4d7a-b0a3-2f6d0d1c9e44",
  "available_credits": 0,
  "reserved_credits": 0,
  "expiring_credits": 0
}
```

What is unspent:
- **A grant with `expires_at`:** what is left of its own credits; nothing once
  they have expired.
- **A grant without:** permanent credits are pooled, so what is left of the
  grant (less what was taken back before), up to the tenant's permanent
  credits.
- Credits on hold can't be taken back while they're held. What their hold
  returns (all of it on a release, the unused part on a commit) can be.

Errors:
- 422 `revoke_exceeds_unspent`: nothing, or less than `credits`, is unspent.
  The body has `granted_credits`, `revoked_credits` and `revocable_credits`.
- 404 `grant_not_found`: no grant with this id for this tenant.
- 404 `wallet_not_found`: the tenant has never been granted credits.

Like a refund, a revoke isn't an action and is limited like a read.

### Charge once per item over HTTP

This is what [`chargeOnce`](#charge-once-per-item) does, step by step:

1. **New key:** create a new `Idempotency-Key` for this attempt, such as a
   UUID. Keep it for the retries in step 3.
2. **Reserve:** call `POST /v1/credits/reserve` with `item_key` and
   `estimate_credits` set to the item's price.
3. **Act on the answer:**
   - **`"already_charged": true`:** the tenant owns the item. Deliver it for
     free. There's no new hold, so don't commit anything. `reservation_id` is
     the reservation that paid, or `null` if the purchase was
     [imported](#post-v1import).

     ```json
     { "allowed": true, "already_charged": true, "item_key": "email:p_981", "feature": "email_lookup",
       "reservation_id": "e3c11d6f-0ecb-44f1-8e46-0dcd6aad54b9", "charged_credits": 1,
       "charged_at": "2026-11-27T14:11:42.252693Z", "remaining_available": 1457, "reserved_balance": 0 }
     ```

   - **`"already_charged": false`:** a hold was made. Produce the item, then
     commit `actual_credits_used` = the price with the key
     `<reservation_id>:commit`. Deliver only after the commit succeeds. If
     there's nothing to deliver, release the hold instead, and nothing is
     charged.

     ```json
     { "allowed": true, "already_charged": false, "item_key": "email:p_981",
       "reservation_id": "e3c11d6f-0ecb-44f1-8e46-0dcd6aad54b9", "remaining_available": 1457,
       "reserved_balance": 1, "expires_at": "2026-11-27T14:12:42.201199Z" }
     ```

   - **409 `item_charge_in_progress`:** another request is charging the same
     item right now. Wait (start at 250 ms and double, up to 2 s), then send
     the **same request with the same key**, for up to about 10 seconds. You'll
     then get `already_charged: true` or a hold of your own. `Retry-After` is
     the longest the other hold can last.
   - **402 `insufficient_credits`:** the tenant can't pay for it.
4. **Crashes:** if your service dies between the reserve and the commit, the
   hold expires after `ttl_seconds`, nothing is charged, and the next attempt
   charges again. Keep `ttl_seconds` short for this reason.

An item is the pair (`feature`, `item_key`), per tenant. See
[Choosing an `itemKey`](#charge-once-per-item) for how narrow to make keys.

### `GET /v1/tenants/{tenant_id}/wallet`

Balances, expiring credits, and the 20 most recent ledger entries, newest first.
URL-encode `tenant_id` if it contains special characters.

```bash
curl https://api.strictledger.com/v1/tenants/cus_123/wallet \
  -H "Authorization: Bearer $STRICTLEDGER_API_KEY"
```

```json
{
  "tenant_id": "cus_123",
  "available_credits": 1457,
  "reserved_credits": 0,
  "expiring_credits": 457,
  "permanent_credits": 1000,
  "next_expiry_at": "2026-12-31T23:59:59Z",
  "credit_buckets": [
    {
      "id": "170d2cc5-573b-4e96-87b9-8ef3b7658ec5",
      "granted": 500,
      "remaining": 457,
      "expires_at": "2026-12-31T23:59:59Z",
      "reason": "monthly allowance",
      "created_at": "2026-11-27T14:11:41.876258Z"
    }
  ],
  "updated_at": "2026-11-27T14:11:42.411360Z",
  "recent_ledger": [
    {
      "id": "e8b20fe8-fddf-4578-9789-d396f6b1aa4e",
      "tenant_id": "cus_123",
      "entry_type": "COMMIT",
      "reservation_id": "4d8a9515-00cc-4421-8753-c3996a5d3cda",
      "feature": "report",
      "bucket_id": null,
      "delta_available": 0,
      "delta_reserved": -42,
      "balance_available_after": 1450,
      "balance_reserved_after": 8,
      "buckets": [{ "bucket_id": "170d2cc5-573b-4e96-87b9-8ef3b7658ec5", "amount": 42 }],
      "metadata": {},
      "grant_entry_id": null,
      "idempotency_key": "4d8a9515-00cc-4421-8753-c3996a5d3cda:commit",
      "created_at": "2026-11-27T14:11:42.042317Z"
    }
  ]
}
```

**Ledger entry types:**
- `GRANT`: credits added.
- `RESERVE`: a hold was placed.
- `COMMIT`: a hold was charged.
- `REFUND_UNUSED`: the unused part of a hold went back.
- `OVERAGE_DEDUCT`: usage above the hold was taken from the balance.
- `RELEASE`: a hold was cancelled.
- `EXPIRE`: a hold ran out its TTL.
- `CREDIT_EXPIRE`: expiring credits reached their date.
- `REFUND`: credits given back for a committed charge (see
  [refund](#post-v1creditsrefund)).
- `REVOKE`: unspent credits taken back from a grant (see
  [revoke](#post-v1creditsrevoke)). `grant_entry_id` is the grant's id.

`buckets` shows which expiring-credit grants the credits moved from or to.

**Errors:** 404 `wallet_not_found` if the tenant has never been granted
credits.

### `GET /v1/ledger`

Every ledger entry of the account, a page at a time, in the shape of
`recent_ledger` above.

```bash
curl "https://api.strictledger.com/v1/ledger?limit=500" \
  -H "Authorization: Bearer $STRICTLEDGER_API_KEY"
```

| Query parameter | | |
| --- | --- | --- |
| `cursor` | optional | A page's `next_cursor`: continue after it |
| `since` | optional | Only entries written at or after this time (RFC 3339) |
| `tenant_id` | optional | Only this tenant's entries |
| `idempotency_key` | optional | Only the entries written by the request with this `Idempotency-Key` |
| `limit` | optional | Entries a page, 1 to 1000. Default 100 |

```json
{
  "entries": [ { "id": "e8b20fe8-fddf-4578-9789-d396f6b1aa4e", "entry_type": "COMMIT", "...": "..." } ],
  "next_cursor": "7714_1798380702042317_e8b20fe8-fddf-4578-9789-d396f6b1aa4e",
  "has_more": true
}
```

- **Paging:** while `has_more` is `true`, ask again with `cursor` set to
  `next_cursor`. Store the last `next_cursor` to get only new entries next
  time. When a page is empty, `next_cursor` is the cursor you sent. Treat it
  as opaque.
- **Complete:** an entry appears once the requests that were in flight when it
  was written have finished (usually well under a second). So paging by
  cursor never skips an entry, though an export right after a write may not
  include it yet. For incremental sync use the cursor, not `since`
  (`created_at` can be earlier than the time an entry finished writing).
- **After a database move:** a cursor from before it gets 400
  `invalid_cursor`. Export again without one; entries keep their `id`.
- **Order:** about the order written; sort by `created_at` for the exact
  order.
- **Filters:** `since`, `tenant_id` and `idempotency_key` combine with
  `cursor`; keep sending them on every page.
- **Find a request by its key:** each entry has `idempotency_key`, the key
  of the request that wrote it, kept for as long as the ledger is. Keys are
  per tenant, so add `tenant_id` for one tenant's. Entries the clock wrote
  (`EXPIRE`, `CREDIT_EXPIRE`) and entries written before keys were kept
  (December 2026) have `null`.
- **Errors:** 400 `invalid_cursor`, `invalid_limit`,
  `invalid_idempotency_key`, or `invalid_query` (an unknown parameter or a
  bad `since`).

### `GET /v1/tenants`

Every tenant of the account with its balances, in `tenant_id` order, a page
at a time.

```bash
curl "https://api.strictledger.com/v1/tenants?limit=1000" \
  -H "Authorization: Bearer $STRICTLEDGER_API_KEY"
```

```json
{
  "tenants": [
    {
      "tenant_id": "cus_123",
      "available_credits": 1457,
      "reserved_credits": 0,
      "expiring_credits": 457,
      "permanent_credits": 1000,
      "next_expiry_at": "2026-12-31T23:59:59Z",
      "updated_at": "2026-11-27T14:11:42.411360Z"
    }
  ],
  "next_cursor": "6375735f313233",
  "has_more": false
}
```

Takes `cursor` (a page's `next_cursor`) and `limit` (1 to 1000, default 100).
Like the wallet, it leaves out credits past their expiry date.

Both exports are reads: they don't count as actions. A page costs one read
per 100 rows of its `limit` (default 100: one read).

### `GET /v1/tenants/{tenant_id}/data`

Everything stored about one tenant: its balances, and all its records, a page
at a time. See
[Show or delete a customer's data](#show-or-delete-a-customers-data).

```bash
curl "https://api.strictledger.com/v1/tenants/cus_123/data?limit=1000" \
  -H "Authorization: Bearer $STRICTLEDGER_API_KEY"
```

```json
{
  "tenant_id": "cus_123",
  "available_credits": 1457,
  "reserved_credits": 0,
  "expiring_credits": 457,
  "permanent_credits": 1000,
  "updated_at": "2026-12-22T14:11:42.411360Z",
  "imported": null,
  "records": [
    { "type": "ledger_entry", "entry_type": "GRANT", "delta_available": 1000, "...": "..." },
    { "type": "charge", "status": "COMMITTED", "charged_credits": 43, "...": "..." }
  ],
  "next_cursor": "c_1798380702042317_fe15aef3-ea17-47b0-a9e6-1e94f20b588b",
  "has_more": true
}
```

Takes `cursor` (a page's `next_cursor`) and `limit` (1 to 1000, default 100).
The records come type by type, oldest first within the first three:

| `type` | What it is |
| --- | --- |
| `ledger_entry` | A change of the balance, as in [`GET /v1/ledger`](#get-v1ledger) |
| `charge` | A hold, and what was charged of it: `reservation_id`, `status`, `feature`, `item_key`, `reserved_credits`, `charged_credits`, `refunded_credits`, `metadata` and its times |
| `expiring_credits` | A grant of credits that expire: `bucket_id`, `granted_credits`, `remaining_credits`, `reason` and its times |
| `item` | An item the tenant owns: `feature`, `item_key`, `credits_paid`, `reservation_id`, `purchased_at` |
| `request` | A request of the last days, and the answer kept to replay: `idempotency_key`, `endpoint`, `response_status`, `response_body`, `created_at` |

It costs reads like the exports: one per 100 rows of its `limit`.

### `DELETE /v1/tenants/{tenant_id}`

Deletes a tenant and everything stored about it, for good. **This can't be
undone.**

```bash
curl -X DELETE https://api.strictledger.com/v1/tenants/cus_123 \
  -H "Authorization: Bearer $STRICTLEDGER_API_KEY"
```

```json
{
  "tenant_id": "cus_123",
  "deleted_at": "2026-12-22T14:20:05.102934Z",
  "id_blocked_until": "2027-01-21T14:20:05.102934Z"
}
```

- It needs no `Idempotency-Key` and is safe to repeat: until
  `id_blocked_until` it answers the same.
- Until then, a grant or an import for the id is refused with 410
  `tenant_deleted`, so a late or repeated request can't bring the tenant back.
- 404 `wallet_not_found` means there is no such tenant.
- It counts as one read. It finishes even if the connection drops, so after a
  timeout just send it again.

### `POST /v1/import`

Moves customers from another billing system: their balances, what they
already bought, or both. See
[Move customers from another system](#move-customers-from-another-system) for
when and why.

```bash
curl https://api.strictledger.com/v1/import \
  -H "Authorization: Bearer $STRICTLEDGER_API_KEY" \
  -H "Idempotency-Key: from-stripe-2026-11" \
  -H "Content-Type: application/json" \
  -d '{
    "tenants": [
      {
        "tenant_id": "cus_456",
        "credits": [
          { "amount": 420 },
          { "amount": 100, "expires_at": "2026-12-31T23:59:59Z", "reason": "december allowance" }
        ],
        "purchases": [
          { "item_key": "email:p_981", "feature": "email_lookup", "credits": 1, "purchased_at": "2026-10-02T00:00:00Z" }
        ]
      }
    ]
  }'
```

**Limits per request:**
- 1–100 tenants;
- at most 5,000 purchases in total;
- at most 50 credit entries per tenant;
- a body of at most 16 MB.

A tenant needs `credits`, `purchases` or both. A purchase's `credits` (at
least 1) is what the customer paid for it.

**The `Idempotency-Key` names the import:**
- Each tenant is stored under it, so rerunning the same request (after a crash,
  say) answers `replayed` for every tenant already imported.
- A tenant with more than 5,000 purchases goes in follow-up requests under
  their own keys. The SDK uses `<key>:part2`, `<key>:part3` and so on.
- A tenant's balance can be imported only once. Importing it again under a new
  key fails with `credits_already_imported`.

The answer is always 200, with one result per tenant. Failed tenants are
listed with their own error and don't stop the rest:

```json
{
  "imported": 1,
  "replayed": 0,
  "failed": 0,
  "results": [
    {
      "tenant_id": "cus_456",
      "status": "imported",
      "granted_credits": 520,
      "purchases_imported": 1,
      "purchases_skipped": 0,
      "skipped_item_keys": [],
      "available_credits": 520,
      "expiring_credits": 100
    }
  ]
}
```

`status` is `imported`, `replayed` or `failed`. A failed tenant also has
`error` and `message`.

**Limits and errors:**
- Imports don't count toward your hourly or monthly limits.
- At most 2 imports can run at once per account. A third gets 409
  `import_in_progress`.
- Each account can import up to 1,000,000 customers and 50,000,000 purchases
  per UTC day. A tenant that doesn't fit in what's left fails with
  `import_limit_reached`. Once both caps are used up, the whole request gets 429
  `import_limit_reached`. Rerun the same import after midnight UTC.

### `GET` and `PATCH /v1/settings`

Send either field or both; the one left out stays as it is. `PATCH` needs no
`Idempotency-Key`, since setting the same value twice is harmless.
- `item_retention_days` sets how many days a tenant owns an item it bought (1
  to 36,500). `null` means for good, which is the default.
- `mode` is `flex` or `hard_cap` (see [Rate limits](#rate-limits)), on the
  Basic, Startup and Scale plans. In answers it's `null` for a test key or a
  custom plan, `hard_cap` on the free plan and `flex` during the trial; those
  can't be changed, and sending the mode they already have is accepted and
  changes nothing. Any other mode is refused with 422
  `not_available_in_test_mode` for a test key, and `mode_not_available` on
  the free plan, a trial or a custom plan, and for `flex` after an upgrade was
  declined, until a whole billing period has run in Hard Cap mode.

```bash
curl -X PATCH https://api.strictledger.com/v1/settings \
  -H "Authorization: Bearer $STRICTLEDGER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"item_retention_days": 90, "mode": "hard_cap"}'
```

```json
{ "item_retention_days": 90, "mode": "hard_cap" }
```

`GET /v1/settings` answers the same shape.

### `GET /livez` and `/healthz`

These need no API key and both answer `{"status": "ok"}`. `/livez` means the
server is up. `/healthz` also checks that the server can reach its database.

## Performance

Measured on 2026-12-14 against the production API. One client ran from Europe,
raising the number of requests in flight step by step. Each step ran for 15
seconds on an account with no rate limits.

A step **passes** only if p95 latency is under 500 ms, p99 is under 1 s, and
fewer than 2% of requests fail. The table shows the busiest step that passed
and the first step that failed. Latencies are measured at the client, so they
include about 40 ms of network between the client and the API.

| Workload | Busiest passing step | Its p95 / p99 | First failing step |
| --- | --- | --- | --- |
| `GET /livez` (no database) | 3,900 req/s at 256 in flight | 252 ms / 467 ms | 512 in flight: p95 652 ms |
| `GET /v1/tenants/{id}/wallet` | 474 req/s at 192 in flight | 410 ms / 626 ms | 256 in flight: p95 546 ms |
| `reserve` + `commit`, spread over 200 customers | 263 req/s (131 charges/s) at 32 in flight | 134 ms / 176 ms | 48 in flight: p95 794 ms |
| `reserve` + `commit`, all on one customer | 16 req/s (8 charges/s) at 2 in flight | 169 ms / 210 ms | 4 in flight: p95 577 ms |

These limits are shared by all accounts on the API. These are the numbers for
the API itself, before any plan limit.

- **One customer is the slowest case.** A charge holds that customer's wallet
  until it finishes, so heavy traffic on one customer runs one charge at a
  time. Spread across customers, charges run in parallel.
- **Past the API's capacity, requests wait instead of failing.** With 48
  charge requests in flight, the step missed the latency target, but no request
  failed. In an earlier run that went further, no request returned an error
  until about 1,000 were in flight. Past that point, requests timed out at the
  load tester's 15 s limit. Keep the SDK's default timeout and retries, so that
  a slow request is retried with the same idempotency key.
- **Credits stayed correct.** After each run, every wallet's balance matched
  the sum of its ledger entries, and no hold was left open.

## License

[MIT](LICENSE)
