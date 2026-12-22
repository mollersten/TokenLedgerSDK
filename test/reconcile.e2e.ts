// End-to-end checks of the lookup by idempotency key, the README's "Reconcile
// with Stripe" recipe (with Stripe's objects faked), and holds of up to 30
// days, against a running StrictLedger. Start a local server on the local
// database (never the real one):
//   (cd ../backend && BIND_ADDR=127.0.0.1:8080 scripts/with-local-db.sh cargo run --bin backend)
// and give it a key for an account without limits (admin create-account
// --plan paid --hourly-actions unlimited --monthly-actions unlimited --rate-limit unlimited).
// usage: TL_BASE_URL=http://127.0.0.1:8080 TL_KEY_FILE=path/to/key node test/reconcile.e2e.ts
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { StrictLedgerApiError, StrictLedgerClient, type LedgerEntry } from "../index.ts";

// These checks create data. Refuse anything but a local server unless told otherwise.
{
  const host = new URL(process.env.TL_BASE_URL ?? "http://127.0.0.1:8080").hostname;
  if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(host) && process.env.TL_ALLOW_REMOTE !== "1") {
    console.error(`refusing to run against ${host}: point TL_BASE_URL at a local server (or set TL_ALLOW_REMOTE=1)`);
    process.exit(2);
  }
}

const apiKey = readFileSync(process.env.TL_KEY_FILE!, "utf8").trim();
const baseUrl = process.env.TL_BASE_URL ?? "http://127.0.0.1:8080";
const ledger = new StrictLedgerClient({ baseUrl, apiKey });
const run = Date.now().toString(36);
let n = 0;
const customer = () => `reconcile_${run}_${++n}`;
const paymentId = () => `pi_${run}_${++n}`;

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

/** listLedger until it returns `count` entries: a new entry shows up within moments. */
async function lookup(params: Parameters<StrictLedgerClient["listLedger"]>[0], count: number): Promise<LedgerEntry[]> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const { entries } = await ledger.listLedger(params);
    if (entries.length >= count || Date.now() > deadline) {
      assert.equal(entries.length, count, JSON.stringify(entries));
      return entries;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

// --- The README's recipe, with Stripe reduced to what it reads ---------------

type Session = {
  id: string;
  metadata: Record<string, string> | null;
  payment_status: string;
  payment_intent: string | null;
  client_reference_id: string | null;
  amount_total: number;
};
type Refund = { id: string; status: string; payment_intent: string | null; amount: number };
// A fake of `stripe.paymentIntents.retrieve`: the top-ups are marked, as the README says.
const paymentIntents = new Map<string, { metadata: Record<string, string> }>();
const stripe = {
  paymentIntents: {
    retrieve: async (id: string) => paymentIntents.get(id) ?? { metadata: {} },
  },
};
const flagged: { refundId: string; credits: number }[] = [];
const flagForReview = async (refundId: string, credits: number) => void flagged.push({ refundId, credits });
const alreadyFlagged = async (refundId: string) => flagged.some((f) => f.refundId === refundId);
const deletedCustomers = new Set<string>();
const isCustomer = async (id: string) => !deletedCustomers.has(id);
const paidAfterDeletion: string[] = [];
const paymentOfDeletedCustomer = (session: Session) => void paidAfterDeletion.push(session.id);
const creditsFor = (session: Session) => session.amount_total / 10; // 10 cents a credit

async function grantTopUp(session: Session) {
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

const spent = (error: unknown) => error instanceof StrictLedgerApiError && error.code === "revoke_exceeds_unspent";

async function takeBack(refund: Refund) {
  if (refund.status !== "succeeded" || typeof refund.payment_intent !== "string") return;
  if (await alreadyFlagged(refund.id)) return; // see "Nothing left to take back" in the README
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
    await flagForReview(refund.id, credits - taken); // keep it: see "Nothing left" in the README
  }
}

/** A paid top-up session, its PaymentIntent marked as a top-up. */
function paidSession(c: string, amount: number): Session {
  const pi = paymentId();
  paymentIntents.set(pi, { metadata: { top_up: "1", customer_id: c } });
  return {
    id: `cs_${pi}`,
    metadata: { top_up: "1" },
    payment_status: "paid",
    payment_intent: pi,
    client_reference_id: c,
    amount_total: amount,
  };
}

/** How many revokes reach the API: a rerun after the replay window must make none. */
let revokeCalls = 0;
const revokeGrant = ledger.revokeGrant.bind(ledger);
ledger.revokeGrant = async (...args: Parameters<typeof revokeGrant>) => {
  revokeCalls++;
  return revokeGrant(...args);
};

/** Wait until the entries keyed `key` are visible. */
const visible = (key: string, count = 1) => lookup({ idempotencyKey: key }, count);

// --- Checks -------------------------------------------------------------------

const sessions: Session[] = [];
const refunds: Refund[] = [];

await check("a top-up keyed on its payment is found by the key", async () => {
  const c = customer();
  const session = paidSession(c, 5000);
  const pi = session.payment_intent!;
  sessions.push(session);
  await grantTopUp(session);
  await grantTopUp(session); // Stripe sends it again: still one grant
  assert.equal(await ledger.getBalance(c), 500);
  const grant = (await lookup({ tenantId: c, idempotencyKey: pi }, 1))[0]!;
  assert.equal(grant.entryType, "GRANT");
  assert.equal(grant.idempotencyKey, pi);
  assert.equal(grant.deltaAvailable, 500);
  assert.deepEqual(grant.metadata, { reason: "top-up", metadata: { stripe_amount: 5000 } });
  // Without the customer: the same grant (keys are per customer, this one is unique).
  assert.deepEqual((await lookup({ idempotencyKey: pi }, 1)).map((e) => e.id), [grant.id]);
  assert.deepEqual((await ledger.listLedger({ idempotencyKey: `${pi}_other` })).entries, []);
  // Once visible, a resend is stopped by the lookup too, not only by the key.
  await grantTopUp(session);
  assert.equal(await ledger.getBalance(c), 500);
});

await check("a bank debit is granted when it's paid, not when the session completes", async () => {
  const c = customer();
  const session = { ...paidSession(c, 300), payment_status: "unpaid" };
  sessions.push(session);
  await grantTopUp(session); // checkout.session.completed
  assert.equal(await ledger.getBalance(c), 0);
  session.payment_status = "paid";
  await grantTopUp(session); // checkout.session.async_payment_succeeded
  assert.equal(await ledger.getBalance(c), 30);
});

await check("a partial refund takes back its share, once", async () => {
  const c = customer();
  const session = paidSession(c, 2000);
  sessions.push(session);
  await grantTopUp(session);
  await lookup({ idempotencyKey: session.payment_intent! }, 1);
  const refund = { id: `re_${run}_1`, status: "pending", payment_intent: session.payment_intent, amount: 500 };
  refunds.push(refund);
  await takeBack(refund); // refund.created while pending: nothing yet
  assert.equal(await ledger.getBalance(c), 200);
  refund.status = "succeeded";
  await takeBack(refund); // refund.updated
  await takeBack(refund); // and again: replays
  assert.equal(await ledger.getBalance(c), 150);
});

await check("a refund of partly spent credits takes back the rest and flags the difference", async () => {
  const c = customer();
  const session = paidSession(c, 1000);
  sessions.push(session);
  await grantTopUp(session);
  await lookup({ idempotencyKey: session.payment_intent! }, 1);
  await ledger.charge(c, 30);
  const refund = { id: `re_${run}_2`, status: "succeeded", payment_intent: session.payment_intent, amount: 1000 };
  refunds.push(refund);
  await takeBack(refund);
  await visible(`revoke:${refund.id}:rest`);
  await takeBack(refund); // a repeat finds what it took and stops there
  assert.equal(await ledger.getBalance(c), 0);
  assert.deepEqual(flagged, [{ refundId: refund.id, credits: 30 }]);
});

await check("a refund before its grant fails so Stripe retries; other payments are skipped", async () => {
  const c = customer();
  const session = paidSession(c, 1000);
  sessions.push(session);
  const refund = { id: `re_${run}_3`, status: "succeeded", payment_intent: session.payment_intent, amount: 1000 };
  refunds.push(refund);
  await assert.rejects(takeBack(refund), /no grant yet/);
  await grantTopUp(session); // the payment's webhook arrives
  await lookup({ idempotencyKey: session.payment_intent! }, 1);
  await takeBack(refund); // Stripe's retry
  assert.equal(await ledger.getBalance(c), 0);
  // A payment that isn't a top-up: nothing to do, and no retry.
  await takeBack({ id: `re_${run}_4`, status: "succeeded", payment_intent: `pi_${run}_other`, amount: 100 });
});

await check("a deleted customer's old payment and refund are left alone", async () => {
  const c = customer();
  const session = paidSession(c, 1000);
  await grantTopUp(session);
  await ledger.deleteCustomer(c);
  deletedCustomers.add(c);
  let grants = 0;
  const addCredits = ledger.addCredits.bind(ledger);
  ledger.addCredits = async (...args: Parameters<typeof addCredits>) => (grants++, addCredits(...args));
  // The ledger no longer knows the payment, and in 30 days the id is free again.
  await grantTopUp(session);
  await takeBack({ id: `re_${run}_5`, status: "succeeded", payment_intent: session.payment_intent, amount: 1000 });
  ledger.addCredits = addCredits;
  assert.equal(grants, 0);
  assert.deepEqual(paidAfterDeletion, [session.id]); // somebody hears about it
  assert.equal(await ledger.getBalance(c), 0);
});

await check("the nightly run grants a missed payment and changes nothing else", async () => {
  const lost = paidSession(customer(), 100); // its webhook never came
  const unpaid = { ...paidSession(customer(), 100), payment_status: "unpaid" };
  sessions.push(lost, unpaid);
  const before = await Promise.all(sessions.map((s) => ledger.getBalance(s.client_reference_id!).catch(() => 0)));
  // Every earlier revoke is visible: a rerun finds it by its key.
  await visible(`revoke:re_${run}_1`);
  await visible(`revoke:re_${run}_2:rest`);
  await visible(`revoke:re_${run}_3`);
  const calls = revokeCalls;
  const failed: string[] = [];
  for (const session of sessions) await grantTopUp(session).catch((error) => failed.push(`${session.id}: ${error}`));
  for (const refund of refunds) await takeBack(refund).catch((error) => failed.push(`${refund.id}: ${error}`));
  assert.deepEqual(failed, []);
  assert.equal(revokeCalls, calls, "a rerun must not revoke again, whatever the replay window");
  const after = await Promise.all(sessions.map((s) => ledger.getBalance(s.client_reference_id!).catch(() => 0)));
  assert.deepEqual(
    after,
    before.map((b, i) => (sessions[i] === lost ? 10 : b)),
  );
});

await check("sessions that aren't marked top-ups get nothing", async () => {
  const c = customer();
  const other = { ...paidSession(c, 500), metadata: null };
  const noCustomer = { ...paidSession(c, 500), client_reference_id: null };
  await grantTopUp(other);
  await grantTopUp(noCustomer);
  await assert.rejects(ledger.getWallet(c), (error: unknown) => error instanceof StrictLedgerApiError && error.status === 404);
});

await check("a hold can wait two weeks for a review, and no longer than 30 days", async () => {
  const c = customer();
  await ledger.addCredits(c, 1000);
  const hold = await ledger.reserve(
    { tenantId: c, feature: "dataset_delivery", estimateCredits: 500, ttlSeconds: 14 * 86_400 },
    { idempotencyKey: `order:${run}` },
  );
  if (!hold.allowed) throw new Error("refused");
  const wallet = await ledger.getWallet(c);
  assert.equal(wallet.reservedCredits, 500);
  const days = (new Date(hold.expiresAt).getTime() - Date.now()) / 86_400_000;
  assert.ok(days > 13.99 && days <= 14, String(days));
  await ledger.commit(
    { tenantId: c, reservationId: hold.reservationId, actualCreditsUsed: 500 },
    { idempotencyKey: `approve:${run}` },
  );
  assert.equal(await ledger.getBalance(c), 500);

  const thirty = await ledger.reserve({ tenantId: c, feature: "dataset_delivery", estimateCredits: 1, ttlSeconds: 30 * 86_400 });
  if (!thirty.allowed) throw new Error("refused");
  await ledger.release({ tenantId: c, reservationId: thirty.reservationId, reason: "review_declined" });
  await assert.rejects(
    ledger.reserve({ tenantId: c, feature: "dataset_delivery", estimateCredits: 1, ttlSeconds: 30 * 86_400 + 1 }),
    (error: unknown) => error instanceof StrictLedgerApiError && error.status === 400 && error.code === "invalid_ttl_seconds",
  );
});

console.log(`\n${passed} checks passed`);
