// End-to-end checks of the simple functions (addCredits, charge, getBalance,
// meter, chargeOnce(tenantId, ...), importCustomers, refund) against a running
// StrictLedger. Start a local server on the local database (never the real one):
//   (cd ../backend && BIND_ADDR=127.0.0.1:8080 scripts/with-local-db.sh cargo run --bin backend)
// and give it a key for an account without limits (admin create-account
// --plan paid --hourly-actions unlimited --monthly-actions unlimited --rate-limit unlimited).
// usage: TL_BASE_URL=http://127.0.0.1:8080 TL_KEY_FILE=path/to/key node test/simple.e2e.ts
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { DEFAULT_FEATURE, InsufficientCreditsError, StrictLedgerApiError, StrictLedgerClient, noCharge } from "../index.ts";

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
const client = () => new StrictLedgerClient({ baseUrl, apiKey }); // a fresh client = a fresh process
const ledger = client();
const run = Date.now().toString(36);
let n = 0;
const customer = () => `simple_${run}_${++n}`;

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

// --- addCredits / getBalance -------------------------------------------------

await check("getBalance is 0 for a customer never given credits", async () => {
  assert.equal(await ledger.getBalance(customer()), 0);
});

await check("addCredits returns the new balance", async () => {
  const c = customer();
  assert.equal(await ledger.addCredits(c, 100), 100);
  assert.equal(await ledger.addCredits(c, 50), 150);
  assert.equal(await ledger.getBalance(c), 150);
});

await check("addCredits with an idempotencyKey adds once, even from a new client", async () => {
  const c = customer();
  assert.equal(await client().addCredits(c, 40, { idempotencyKey: `invoice:${c}` }), 40);
  assert.equal(await client().addCredits(c, 40, { idempotencyKey: `invoice:${c}` }), 40);
  assert.equal(await ledger.getBalance(c), 40);
});

await check("addCredits with expiresAt adds expiring credits", async () => {
  const c = customer();
  await ledger.addCredits(c, 30, { expiresAt: new Date(Date.now() + 86_400_000), reason: "monthly allowance" });
  const wallet = await ledger.getWallet(c);
  assert.equal(wallet.availableCredits, 30);
  assert.equal(wallet.expiringCredits, 30);
});

await check("addCredits refuses a credit amount that is not a positive whole number", async () => {
  await assert.rejects(ledger.addCredits(customer(), 0), TypeError);
  await assert.rejects(ledger.addCredits(customer(), 1.5), TypeError);
});

// --- charge ------------------------------------------------------------------

await check("charge returns the new balance and a charge id, and records the default feature", async () => {
  const c = customer();
  await ledger.addCredits(c, 100);
  const first = await ledger.charge(c, 5);
  assert.equal(first.balance, 95);
  assert.match(first.chargeId, /^[0-9a-f-]{36}$/);
  assert.equal((await ledger.charge(c, 10, { feature: "report" })).balance, 85);
  const wallet = await ledger.getWallet(c);
  const commits = wallet.recentLedger.filter((e) => e.entryType === "COMMIT").map((e) => e.feature);
  assert.deepEqual(commits.sort(), [DEFAULT_FEATURE, "report"].sort());
  assert.equal(wallet.reservedCredits, 0, "no hold is left behind");
});

await check("charge throws InsufficientCreditsError and charges nothing when short", async () => {
  const c = customer();
  await ledger.addCredits(c, 3);
  await assert.rejects(ledger.charge(c, 5), (e: unknown) => e instanceof InsufficientCreditsError && e.availableCredits === 3);
  assert.equal(await ledger.getBalance(c), 3);
  await assert.rejects(ledger.charge(customer(), 1), InsufficientCreditsError, "a customer never given credits");
});

await check("charge with an idempotencyKey charges once, even from a new client", async () => {
  const c = customer();
  await ledger.addCredits(c, 20);
  const first = await client().charge(c, 7, { idempotencyKey: `order:${c}` });
  const again = await client().charge(c, 7, { idempotencyKey: `order:${c}` });
  assert.deepEqual(again, first);
  assert.equal(first.balance, 13);
  assert.equal(await ledger.getBalance(c), 13);
});

await check("an order refused for too few credits can be charged after a top-up, under the same key", async () => {
  const c = customer();
  await ledger.addCredits(c, 4);
  const pay = () => ledger.charge(c, 10, { feature: "order", idempotencyKey: `order:${c}` });
  await assert.rejects(pay(), (e: unknown) => e instanceof InsufficientCreditsError && e.availableCredits === 4);
  await ledger.addCredits(c, 20);
  const paid = await pay();
  assert.equal(paid.balance, 14);
  assert.deepEqual(await pay(), paid);
  assert.equal(await ledger.getBalance(c), 14);
});

await check("a charge whose hold ended before its commit can be retried under the same key", async () => {
  const c = customer();
  await ledger.addCredits(c, 10);
  const key = `order:${c}`;
  // What a process that died after the reserve leaves behind.
  const dead = await ledger.reserve({ tenantId: c, estimateCredits: 10 }, { idempotencyKey: `${key}:reserve` });
  assert.ok(dead.allowed);
  await ledger.release({ tenantId: c, reservationId: dead.reservationId });
  const paid = await ledger.charge(c, 10, { idempotencyKey: key });
  assert.notEqual(paid.chargeId, dead.reservationId);
  assert.deepEqual(await ledger.charge(c, 10, { idempotencyKey: key }), paid);
  assert.equal(await ledger.getBalance(c), 0);
});

await check("a plain reserve keeps answering with a hold that was released, unless asked not to", async () => {
  const c = customer();
  await ledger.addCredits(c, 10);
  const params = { tenantId: c, feature: "order", estimateCredits: 10 };
  const options = { idempotencyKey: `review:${c}` };
  const held = await ledger.reserve(params, options);
  assert.ok(held.allowed);
  await ledger.release({ tenantId: c, reservationId: held.reservationId, reason: "declined" });
  assert.deepEqual(await ledger.reserve(params, options), held); // a redelivered order webhook
  assert.equal(await ledger.getBalance(c), 10, "a declined order's credits aren't held again");
  const fresh = await ledger.reserve({ ...params, retryEndedHold: true }, options);
  assert.ok(fresh.allowed && fresh.reservationId !== held.reservationId);
  assert.equal(await ledger.getBalance(c), 0);
});

// --- refund ------------------------------------------------------------------

await check("refund gives back all or part of a charge, never more", async () => {
  const c = customer();
  await ledger.addCredits(c, 100);
  const { chargeId } = await ledger.charge(c, 30);
  assert.equal(await ledger.refund(c, chargeId, { credits: 10, reason: "partial" }), 80);
  await assert.rejects(
    ledger.refund(c, chargeId, { credits: 25 }),
    (e: unknown) => e instanceof StrictLedgerApiError && e.code === "refund_exceeds_charge" && e.status === 422,
  );
  assert.equal(await ledger.refund(c, chargeId), 100, "no amount refunds what is left");
  await assert.rejects(ledger.refund(c, chargeId), (e: unknown) => e instanceof StrictLedgerApiError && e.code === "refund_exceeds_charge");
  const wallet = await ledger.getWallet(c);
  assert.equal(wallet.recentLedger.filter((e) => e.entryType === "REFUND").length, 2);
});

await check("a refund with the same idempotencyKey refunds once", async () => {
  const c = customer();
  await ledger.addCredits(c, 50);
  const { chargeId } = await ledger.charge(c, 20);
  assert.equal(await client().refund(c, chargeId, { credits: 5, idempotencyKey: `refund:${c}` }), 35);
  assert.equal(await client().refund(c, chargeId, { credits: 5, idempotencyKey: `refund:${c}` }), 35);
  assert.equal(await ledger.getBalance(c), 35);
});

await check("refund with revokeItem makes a chargeOnce item chargeable again", async () => {
  const c = customer();
  await ledger.addCredits(c, 10);
  let chargeId: string | null = null;
  await ledger.chargeOnce(c, "item:refund", 3, (item) => {
    chargeId = item.chargeId;
    return "x";
  });
  assert.ok(chargeId);
  assert.equal(await ledger.refund(c, chargeId!, { revokeItem: true }), 10);
  let alreadyCharged: boolean | undefined;
  await ledger.chargeOnce(c, "item:refund", 3, (item) => {
    alreadyCharged = item.alreadyCharged;
    return "y";
  });
  assert.equal(alreadyCharged, false, "charged again after the refund");
  assert.equal(await ledger.getBalance(c), 7);
});

await check("meter's hold carries the charge id to refund", async () => {
  const c = customer();
  await ledger.addCredits(c, 20);
  let chargeId = "";
  await ledger.meter(c, 5, (use, hold) => {
    chargeId = hold.chargeId;
    use(4);
  });
  assert.equal(await ledger.refund(c, chargeId), 20);
});

await check("refund refuses bad amounts before sending anything", async () => {
  await assert.rejects(ledger.refund(customer(), "00000000-0000-0000-0000-000000000000", { credits: 0 }), TypeError);
});

await check("testMode follows the kind of key", async () => {
  const live = new StrictLedgerClient({ baseUrl, apiKey: `sl_live_${"0".repeat(64)}` });
  const test = new StrictLedgerClient({ baseUrl, apiKey: `sl_test_${"0".repeat(64)}` });
  assert.equal(live.testMode, false);
  assert.equal(test.testMode, true);
});

// --- meter -------------------------------------------------------------------

await check("meter charges what use() reported and returns work's result", async () => {
  const c = customer();
  await ledger.addCredits(c, 100);
  const result = await ledger.meter(c, 20, async (use) => {
    use(7);
    return { pages: 3 };
  });
  assert.deepEqual(result, { pages: 3 });
  assert.equal(await ledger.getBalance(c), 93);
});

await check("meter adds up several use() calls", async () => {
  const c = customer();
  await ledger.addCredits(c, 100);
  await ledger.meter(c, 20, (use) => {
    use(3);
    use(4);
  });
  assert.equal(await ledger.getBalance(c), 93);
});

await check("meter charges maxCredits when use() is never called", async () => {
  const c = customer();
  await ledger.addCredits(c, 100);
  await ledger.meter(c, 20, () => "done");
  assert.equal(await ledger.getBalance(c), 80);
});

await check("meter charges 0 when use(0) is called", async () => {
  const c = customer();
  await ledger.addCredits(c, 100);
  await ledger.meter(c, 20, (use) => use(0));
  assert.equal(await ledger.getBalance(c), 100);
});

await check("meter charges nothing and rethrows when work throws", async () => {
  const c = customer();
  await ledger.addCredits(c, 100);
  await assert.rejects(
    ledger.meter(c, 20, () => {
      throw new Error("upstream down");
    }),
    /upstream down/,
  );
  const wallet = await ledger.getWallet(c);
  assert.equal(wallet.availableCredits, 100);
  assert.equal(wallet.reservedCredits, 0);
});

await check("meter throws InsufficientCreditsError without running work when short", async () => {
  const c = customer();
  await ledger.addCredits(c, 10);
  let ran = false;
  await assert.rejects(
    ledger.meter(c, 20, () => {
      ran = true;
    }),
    InsufficientCreditsError,
  );
  assert.equal(ran, false);
  assert.equal(await ledger.getBalance(c), 10);
});

await check("meter takes usage above maxCredits from the balance", async () => {
  const c = customer();
  await ledger.addCredits(c, 100);
  await ledger.meter(c, 5, (use) => use(8));
  assert.equal(await ledger.getBalance(c), 92);
});

await check("meter with a key can run again after its work failed, and charges once", async () => {
  const c = customer();
  await ledger.addCredits(c, 50);
  let runs = 0;
  const run = (fail: boolean) =>
    ledger.meter(c, 20, (use) => {
      runs++;
      if (fail) throw new Error("upstream down");
      use(12);
      return "done";
    }, { idempotencyKey: `job:${c}` });
  await assert.rejects(run(true), /upstream down/);
  assert.equal(await ledger.getBalance(c), 50);
  assert.equal(await run(false), "done");
  assert.equal(await ledger.getBalance(c), 38);
  assert.equal(await run(false), "done"); // runs the work, charges nothing more
  assert.equal(await ledger.getBalance(c), 38);
  assert.equal(runs, 3);
});

await check("work that cost more than the customer had can be repeated under its key", async () => {
  const c = customer();
  await ledger.addCredits(c, 10);
  const run = () => ledger.withCreditHold({ tenantId: c, estimateCredits: 10, idempotencyKey: `capped:${c}` }, () => 15);
  const first = await run();
  assert.equal(first.uncoveredCredits, 5);
  const again = await run();
  assert.equal(again.uncoveredCredits, 5);
  assert.deepEqual(again.commit, first.commit);
  assert.equal(await ledger.getBalance(c), 0);
});

await check("a 30-day hold's signal isn't aborted at once", async () => {
  const c = customer();
  await ledger.addCredits(c, 5);
  await ledger.withCreditHold({ tenantId: c, estimateCredits: 5, ttlSeconds: 30 * 86_400 }, async (hold) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(hold.signal.aborted, false);
    return 5;
  });
});

// --- chargeOnce(tenantId, itemKey, credits, produce) ---------------------------

await check("chargeOnce charges the first time and returns produce's value", async () => {
  const c = customer();
  await ledger.addCredits(c, 10);
  const seen: boolean[] = [];
  const produce = (item: { alreadyCharged: boolean }) => {
    seen.push(item.alreadyCharged);
    return "ada@example.com";
  };
  assert.equal(await ledger.chargeOnce(c, "email:p_1", 3, produce), "ada@example.com");
  assert.equal(await ledger.getBalance(c), 7);
  assert.equal(await client().chargeOnce(c, "email:p_1", 3, produce), "ada@example.com");
  assert.equal(await ledger.getBalance(c), 7, "the second time is free");
  assert.deepEqual(seen, [false, true]);
});

await check("chargeOnce with noCharge delivers without billing, and charges next time", async () => {
  const c = customer();
  await ledger.addCredits(c, 10);
  assert.equal(await ledger.chargeOnce<string | null>(c, "email:p_2", 3, () => noCharge(null)), null);
  assert.equal(await ledger.getBalance(c), 10);
  assert.equal(await ledger.chargeOnce(c, "email:p_2", 3, () => "found"), "found");
  assert.equal(await ledger.getBalance(c), 7);
});

await check("chargeOnce with a feature is a different item than the default", async () => {
  const c = customer();
  await ledger.addCredits(c, 10);
  await ledger.chargeOnce(c, "p_3", 2, () => "default feature");
  await ledger.chargeOnce(c, "p_3", 2, () => "phone feature", { feature: "phone_lookup" });
  assert.equal(await ledger.getBalance(c), 6);
});

await check("chargeOnce throws InsufficientCreditsError without calling produce when short", async () => {
  const c = customer();
  await ledger.addCredits(c, 1);
  let ran = false;
  await assert.rejects(
    ledger.chargeOnce(c, "p_4", 3, () => {
      ran = true;
    }),
    InsufficientCreditsError,
  );
  assert.equal(ran, false);
});

await check("the options form of chargeOnce still works", async () => {
  const c = customer();
  await ledger.addCredits(c, 10);
  const result = await ledger.chargeOnce({ tenantId: c, itemKey: "p_5", credits: 2 }, () => "x");
  assert.equal(result.charged, true);
  assert.equal(result.result, "x");
  assert.equal(result.creditsCharged, 2);
});

// --- importCustomers ---------------------------------------------------------

const [a, b, empty] = [customer(), customer(), customer()];
const list = [
  { id: a, credits: 520, owns: ["email:p_981", { itemKey: "p_982", feature: "phone_lookup", credits: 4 }] },
  { id: b, credits: 100 },
  { id: empty },
];

await check("importCustomers imports balances and owned items, skipping empty customers", async () => {
  const result = await ledger.importCustomers(list);
  assert.deepEqual(result, { imported: 2, alreadyImported: 0, skipped: 1, failed: [] });
  assert.equal(await ledger.getBalance(a), 520);
  assert.equal(await ledger.getBalance(b), 100);
  assert.equal(await ledger.getBalance(empty), 0);
});

await check("owned items are free in chargeOnce, under the default feature or their own", async () => {
  assert.equal(await ledger.chargeOnce(a, "email:p_981", 5, () => "owned"), "owned");
  assert.equal(await ledger.chargeOnce(a, "p_982", 5, () => "owned", { feature: "phone_lookup" }), "owned");
  assert.equal(await ledger.getBalance(a), 520);
});

await check("running the same import again adds nothing", async () => {
  const result = await client().importCustomers(list);
  assert.deepEqual(result, { imported: 0, alreadyImported: 2, skipped: 1, failed: [] });
  assert.equal(await ledger.getBalance(a), 520);
});

await check("a later run with a new customer imports only the new one", async () => {
  const c = customer();
  const result = await ledger.importCustomers([...list, { id: c, credits: 7 }]);
  assert.deepEqual(result, { imported: 1, alreadyImported: 2, skipped: 1, failed: [] });
  assert.equal(await ledger.getBalance(c), 7);
});

await check("a changed balance for an imported customer is refused, not added", async () => {
  const result = await ledger.importCustomers([{ id: b, credits: 999 }]);
  assert.equal(result.imported, 0);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0]!.id, b);
  assert.equal(result.failed[0]!.error, "idempotency_key_mismatch");
  assert.equal(await ledger.getBalance(b), 100);
});

await check("importCustomers refuses negative credits before sending anything", async () => {
  const c = customer();
  await assert.rejects(ledger.importCustomers([{ id: c, credits: -5 }]), TypeError);
  assert.equal(await ledger.getBalance(c), 0);
});

console.log(`\n${passed} checks passed`);
