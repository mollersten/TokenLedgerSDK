// End-to-end checks of getCustomerData and deleteCustomer against a running
// StrictLedger. Start a local server on the local database (never the real one):
//   (cd ../backend && BIND_ADDR=127.0.0.1:8080 scripts/with-local-db.sh cargo run --bin backend)
// and give it a key for an account without limits (admin create-account
// --plan paid --hourly-actions unlimited --monthly-actions unlimited --rate-limit unlimited).
// usage: TL_BASE_URL=http://127.0.0.1:8080 TL_KEY_FILE=path/to/key node test/customer-data.e2e.ts
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { StrictLedgerApiError, StrictLedgerClient } from "../index.ts";

// These checks create and delete data. Refuse anything but a local server.
{
  const host = new URL(process.env.TL_BASE_URL ?? "http://127.0.0.1:8080").hostname;
  if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(host)) {
    console.error(`refusing to run against ${host}: point TL_BASE_URL at a local server`);
    process.exit(2);
  }
}

const apiKey = readFileSync(process.env.TL_KEY_FILE!, "utf8").trim();
const baseUrl = process.env.TL_BASE_URL ?? "http://127.0.0.1:8080";
const ledger = new StrictLedgerClient({ baseUrl, apiKey });
const run = Date.now().toString(36);
let n = 0;
const customer = () => `data_${run}_${++n}`;

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

async function rejectsWith(promise: Promise<unknown>, status: number, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof StrictLedgerApiError, String(error));
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

await check("getCustomerData returns everything, as plain data", async () => {
  const id = customer();
  await ledger.importCustomers([{ id, credits: 50, owns: ["old_item"] }]);
  await ledger.addCredits(id, 100, { reason: "top_up", idempotencyKey: `pay_${id}` });
  await ledger.grant({ tenantId: id, amount: 10, expiresAt: new Date(Date.now() + 86_400_000) });
  const { chargeId } = await ledger.charge(id, 5, { feature: "report" });
  await ledger.refund(id, chargeId, { credits: 2 });
  await ledger.chargeOnce(id, "item_1", 3, async () => "x");
  const hold = await ledger.reserve({ tenantId: id, feature: "report", estimateCredits: 7, ttlSeconds: 600 });
  assert.ok(hold.allowed);

  const data = await ledger.getCustomerData(id);
  assert.equal(data.tenantId, id);
  assert.equal(data.availableCredits, await ledger.getBalance(id));
  assert.equal(data.availableCredits, 50 + 100 + 10 - 5 + 2 - 3 - 7);
  assert.equal(data.reservedCredits, 7);
  assert.ok(data.imported);
  const entries = [];
  for await (const page of ledger.exportLedger({ tenantId: id })) entries.push(...page.entries);
  assert.deepEqual(new Set(data.ledger.map((e) => e.id)), new Set(entries.map((e) => e.id)));
  assert.deepEqual(data.ledger.find((e) => e.id === entries[0]!.id), entries[0]);
  assert.equal(data.charges.length, 3);
  const charge = data.charges.find((c) => c.reservationId === chargeId)!;
  assert.equal(charge.status, "COMMITTED");
  assert.equal(charge.chargedCredits, 5);
  assert.equal(charge.refundedCredits, 2);
  assert.equal(charge.feature, "report");
  assert.equal(charge.itemKey, null);
  assert.equal(data.charges.find((c) => c.status === "PENDING")!.chargedCredits, null);
  assert.deepEqual(data.expiringCreditGrants.map((g) => g.grantedCredits), [10]);
  assert.deepEqual(new Set(data.items.map((i) => i.itemKey)), new Set(["old_item", "item_1"]));
  assert.equal(data.items.find((i) => i.itemKey === "old_item")!.reservationId, null);
  assert.ok(data.requests.some((r) => r.idempotencyKey === `pay_${id}` && r.responseStatus === 200));
  assert.deepEqual(JSON.parse(JSON.stringify(data)), data);
});

await check("getCustomerData reads every page", async () => {
  const id = customer();
  await ledger.addCredits(id, 1000);
  // 2 entries, a charge and 2 requests each: more than one page of 1,000.
  for (let i = 0; i < 260; i += 20) await Promise.all(Array.from({ length: 20 }, () => ledger.charge(id, 1)));
  const data = await ledger.getCustomerData(id);
  assert.equal(data.charges.length, 260);
  assert.equal(data.ledger.length, 521);
  assert.equal(new Set(data.ledger.map((e) => e.id)).size, 521);
  assert.equal(data.requests.length, 521);
});

await check("deleteCustomer deletes for good, and a late webhook can't undo it", async () => {
  const [id, other] = [customer(), customer()];
  await ledger.addCredits(id, 100, { idempotencyKey: "invoice_1" });
  await ledger.addCredits(other, 100);
  const work = ledger.meter(id, 10, async (use) => {
    use(4);
    await ledger.deleteCustomer(id);
  });
  await rejectsWith(work, 404, "wallet_not_found");

  await rejectsWith(ledger.getCustomerData(id), 404, "wallet_not_found");
  assert.equal(await ledger.getBalance(id), 0);
  await rejectsWith(ledger.addCredits(id, 100, { idempotencyKey: "invoice_1" }), 410, "tenant_deleted");
  const imported = await ledger.importCustomers([{ id, credits: 5 }]);
  assert.equal(imported.failed[0]!.error, "tenant_deleted");
  assert.equal(await ledger.getBalance(other), 100);

  const again = await ledger.deleteCustomer(id);
  assert.equal(again.tenantId, id);
  const days = (Date.parse(again.idBlockedUntil) - Date.parse(again.deletedAt)) / 86_400_000;
  assert.equal(days, 30);
});

await check("a customer that doesn't exist, and odd ids", async () => {
  await rejectsWith(ledger.deleteCustomer(customer()), 404, "wallet_not_found");
  await assert.rejects(ledger.deleteCustomer(""), TypeError);
  const odd = `a/b?c#d %2F é ${customer()}`;
  await ledger.addCredits(odd, 1);
  assert.equal((await ledger.getCustomerData(odd)).tenantId, odd);
  assert.equal((await ledger.deleteCustomer(odd)).tenantId, odd);
  await rejectsWith(ledger.getWallet(odd), 404, "wallet_not_found");
});

console.log(`\n${passed} checks passed`);
