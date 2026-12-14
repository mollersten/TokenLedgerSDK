// End-to-end check of TokenLedgerClient.upgrade: when an account outgrows its
// plan, its one-time grace period starts and every response points it to the
// next plan. Start a local server on the local database (never the real one):
//   (cd ../backend && BIND_ADDR=127.0.0.1:8080 scripts/with-local-db.sh cargo run --bin backend)
// and give it a key for a free account with a tiny hourly limit (admin
// create-account --plan free --hourly-actions 2).
// usage: TL_BASE_URL=http://127.0.0.1:8080 TL_KEY_FILE=path/to/key node test/upgrade.e2e.ts
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { InsufficientCreditsError, TokenLedgerClient } from "../index.ts";

{
  const host = new URL(process.env.TL_BASE_URL ?? "http://127.0.0.1:8080").hostname;
  if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(host) && process.env.TL_ALLOW_REMOTE !== "1") {
    console.error(`refusing to run against ${host}: point TL_BASE_URL at a local server (or set TL_ALLOW_REMOTE=1)`);
    process.exit(2);
  }
}

const apiKey = readFileSync(process.env.TL_KEY_FILE!, "utf8").trim();
const ledger = new TokenLedgerClient({ baseUrl: process.env.TL_BASE_URL ?? "http://127.0.0.1:8080", apiKey });
const customer = `upgrade_${Date.now().toString(36)}`;

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await check("no upgrade notice while within the plan", async () => {
  await ledger.addCredits(customer, 10);
  await ledger.addCredits(customer, 10);
  assert.equal(ledger.upgrade, undefined);
  assert.equal(ledger.rateLimit?.remaining, 0);
});

await check("going over starts the grace period and points a free account to the trial", async () => {
  assert.equal(await ledger.addCredits(customer, 10), 30, "admitted during the grace period");
  assert.equal(ledger.upgrade?.plan, "trial");
  const ends = ledger.upgrade?.graceEndsAt;
  assert.ok(ends instanceof Date);
  const hours = (ends.getTime() - Date.now()) / 3_600_000;
  assert.ok(hours > 23.9 && hours <= 24, `grace period of 24 hours, got ${hours}`);
  assert.deepEqual(ledger.rateLimit?.graceEndsAt, ends);
});

await check("reads during the grace period carry the notice too", async () => {
  assert.equal(await ledger.getBalance(customer), 30);
  assert.equal(ledger.upgrade?.plan, "trial");
});

await check("onUpgrade hears each notice once per client, not once per response", async () => {
  const notices: unknown[] = [];
  const watched = new TokenLedgerClient({
    baseUrl: process.env.TL_BASE_URL ?? "http://127.0.0.1:8080",
    apiKey,
    onUpgrade: (notice) => {
      notices.push(notice);
      throw new Error("a failing alert must not break the call");
    },
  });
  for (let i = 0; i < 3; i++) assert.equal(await watched.getBalance(customer), 30);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(notices.length, 1);
  assert.equal((notices[0] as { plan: string }).plan, "trial");
});

await check("an InsufficientCreditsError carries the upgrade notice too", async () => {
  await assert.rejects(
    ledger.charge(customer, 1_000),
    (e: unknown) => e instanceof InsufficientCreditsError && e.upgrade?.plan === "trial",
  );
});

console.log(`\n${passed} checks passed`);
