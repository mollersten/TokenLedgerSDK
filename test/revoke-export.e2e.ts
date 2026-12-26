// End-to-end checks of revokeGrant and the exports (listLedger, exportLedger,
// listBalances, exportBalances) against a running StrictLedger. Start a local
// server on the local database (never the real one):
//   (cd ../backend && BIND_ADDR=127.0.0.1:8080 scripts/with-local-db.sh cargo run --bin backend)
// and give it a key for a new account without limits (admin create-account
// --plan paid --hourly-actions unlimited --monthly-actions unlimited --rate-limit unlimited).
// The account must be new: the export checks expect only this run's entries.
// usage: TL_BASE_URL=http://127.0.0.1:8080 TL_KEY_FILE=path/to/key node test/revoke-export.e2e.ts
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { StrictLedgerApiError, StrictLedgerClient, type LedgerEntry, type TenantBalance } from "../index.ts";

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
const customer = () => `revoke_${run}_${++n}`;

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

// --- revokeGrant -------------------------------------------------------------

const customers: string[] = [];

await check("revokeGrant takes back what is unspent of a top-up", async () => {
  const c = customer();
  customers.push(c);
  const { ledgerEntryId } = await ledger.grant({ tenantId: c, amount: 1000 });
  await ledger.charge(c, 300);
  const result = await ledger.revokeGrant(c, ledgerEntryId, { reason: "payment refunded" });
  assert.deepEqual(result, {
    balance: 0,
    revokedCredits: 700,
    totalRevokedCredits: 700,
    grantedCredits: 1000,
    ledgerEntryId: result.ledgerEntryId,
  });
  const wallet = await ledger.getWallet(c);
  assert.equal(wallet.recentLedger[0].entryType, "REVOKE");
  assert.equal(wallet.recentLedger[0].grantEntryId, ledgerEntryId);
  assert.equal(wallet.recentLedger[0].id, result.ledgerEntryId);
  await rejectsWith(ledger.revokeGrant(c, ledgerEntryId), 422, "revoke_exceeds_unspent");
});

await check("revokeGrant takes part, once per idempotencyKey", async () => {
  const c = customer();
  customers.push(c);
  const { ledgerEntryId } = await ledger.grant({ tenantId: c, amount: 100 });
  const options = { credits: 30, idempotencyKey: `revoke:${c}` };
  const first = await ledger.revokeGrant(c, ledgerEntryId, options);
  const again = await ledger.revokeGrant(c, ledgerEntryId, options);
  assert.deepEqual(again, first);
  assert.equal(await ledger.getBalance(c), 70);
  const rest = await ledger.revokeGrant(c, ledgerEntryId);
  assert.equal(rest.revokedCredits, 70);
  assert.equal(rest.totalRevokedCredits, 100);
});

await check("revokeGrant on an expiring grant empties its bucket", async () => {
  const c = customer();
  customers.push(c);
  await ledger.addCredits(c, 50);
  const allowance = await ledger.grant({ tenantId: c, amount: 200, expiresAt: new Date(Date.now() + 86_400_000) });
  await ledger.charge(c, 20); // from the allowance first
  const result = await ledger.revokeGrant(c, allowance.ledgerEntryId);
  assert.equal(result.revokedCredits, 180);
  const wallet = await ledger.getWallet(c);
  assert.deepEqual([wallet.availableCredits, wallet.expiringCredits, wallet.creditBuckets.length], [50, 0, 0]);
});

await check("revokeGrant refuses another customer's grant and bad amounts", async () => {
  const c = customer();
  customers.push(c);
  const { ledgerEntryId } = await ledger.grant({ tenantId: c, amount: 10 });
  await rejectsWith(ledger.revokeGrant(customer(), ledgerEntryId), 404, "wallet_not_found");
  await rejectsWith(ledger.revokeGrant(c, crypto.randomUUID()), 404, "grant_not_found");
  await assert.rejects(ledger.revokeGrant(c, ledgerEntryId, { credits: 0 }), TypeError);
  await assert.rejects(ledger.revokeGrant(c, ledgerEntryId, { credits: 1.5 }), TypeError);
  assert.equal(await ledger.getBalance(c), 10);
});

// --- exports -----------------------------------------------------------------

/** Every entry from `cursor`, retrying until there are `count` (see listLedger). */
async function exportAll(count: number, cursor?: string): Promise<{ entries: LedgerEntry[]; cursor: string | null }> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const entries: LedgerEntry[] = [];
    let last: string | null = null;
    for await (const page of ledger.exportLedger({ cursor, limit: 3 })) {
      entries.push(...page.entries);
      last = page.nextCursor;
    }
    if (entries.length >= count || Date.now() > deadline) return { entries, cursor: last };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

let cursor: string | null = null;

await check("exportLedger pages through every entry once", async () => {
  const wallets = await Promise.all(customers.map((c) => ledger.getWallet(c)));
  const written = wallets.flatMap((w) => w.recentLedger.map((e) => e.id));
  const { entries, cursor: last } = await exportAll(written.length);
  const ids = entries.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, "an entry came twice");
  assert.deepEqual(new Set(ids), new Set(written));
  assert.ok(entries.some((e) => e.entryType === "REVOKE" && e.grantEntryId !== null));
  assert.ok(last !== null);
  cursor = last;
});

await check("exportLedger from a stored cursor returns only new entries", async () => {
  const { entries: none, cursor: same } = await exportAll(0, cursor!);
  assert.deepEqual(none, []);
  assert.equal(same, cursor);
  const c = customer();
  const { ledgerEntryId } = await ledger.grant({ tenantId: c, amount: 5 });
  const { entries } = await exportAll(1, cursor!);
  assert.deepEqual(entries.map((e) => e.id), [ledgerEntryId]);
  customers.push(c);
});

await check("listLedger filters by customer and time", async () => {
  const c = customers[1];
  const page = await ledger.listLedger({ tenantId: c });
  assert.ok(page.entries.length > 0);
  assert.ok(page.entries.every((e) => e.tenantId === c));
  const future = await ledger.listLedger({ since: new Date(Date.now() + 3_600_000) });
  assert.deepEqual(future.entries, []);
  await rejectsWith(ledger.listLedger({ cursor: "nope" }), 400, "invalid_cursor");
  await rejectsWith(ledger.listLedger({ limit: 0 }), 400, "invalid_limit");
});

await check("usage per team adds up over every way to charge (the README's recipe)", async () => {
  const c = customer();
  customers.push(c);
  await ledger.addCredits(c, 100);
  const sales = { metadata: { team: "sales" } };
  await ledger.charge(c, 5, sales);
  await ledger.meter(c, 10, async (use) => use(3), sales);
  await ledger.meter(c, 10, async (use) => use(14), sales); // 4 more than it held
  await ledger.chargeOnce(c, "email:1", 2, () => "a@example.test", sales);
  await ledger.withCreditHold({ tenantId: c, estimateCredits: 10, metadata: { team: "sales", model: "small" } }, () => ({
    cost: 6,
    metadata: { team: "support" }, // the work turned out to be theirs
  }));
  await ledger.charge(c, 1);

  const used = new Map<string, number>();
  for await (const page of ledger.exportLedger({ tenantId: c })) {
    for (const entry of page.entries) {
      // OVERAGE_DEDUCT: what the work used beyond its hold
      if (entry.entryType !== "COMMIT" && entry.entryType !== "OVERAGE_DEDUCT") continue;
      const { team = "unknown" } = (entry.metadata.metadata ?? {}) as { team?: string };
      used.set(team, (used.get(team) ?? 0) - entry.deltaAvailable - entry.deltaReserved);
    }
  }
  assert.deepEqual(Object.fromEntries(used), { sales: 24, support: 6, unknown: 1 });
  assert.equal(await ledger.getBalance(c), 100 - 31);
});

await check("exportBalances lists every customer with their balances", async () => {
  const tenants: TenantBalance[] = [];
  for await (const page of ledger.exportBalances({ limit: 2 })) tenants.push(...page.tenants);
  assert.deepEqual(
    tenants.map((t) => t.tenantId),
    [...customers].sort(),
  );
  for (const t of tenants) {
    assert.equal(t.availableCredits, await ledger.getBalance(t.tenantId), t.tenantId);
    assert.equal(t.permanentCredits + t.expiringCredits, t.availableCredits);
  }
});

console.log(`\n${passed} passed`);
