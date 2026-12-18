// End-to-end check of StrictLedgerClient.upgrade on the free plan: a burst past
// its 20 actions is refused with `rate_limited` and a Retry-After, and the
// refusals point the account to the free trial. Start a local server on the
// local database (never the real one):
//   (cd ../backend && BIND_ADDR=127.0.0.1:8080 scripts/with-local-db.sh cargo run --bin backend)
// and give it a key for a new free account (admin create-account --plan free).
// usage: TL_BASE_URL=http://127.0.0.1:8080 TL_KEY_FILE=path/to/key node test/upgrade.e2e.ts
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { StrictLedgerApiError, StrictLedgerClient } from "../index.ts";

{
  const host = new URL(process.env.TL_BASE_URL ?? "http://127.0.0.1:8080").hostname;
  if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(host) && process.env.TL_ALLOW_REMOTE !== "1") {
    console.error(`refusing to run against ${host}: point TL_BASE_URL at a local server (or set TL_ALLOW_REMOTE=1)`);
    process.exit(2);
  }
}

const baseUrl = process.env.TL_BASE_URL ?? "http://127.0.0.1:8080";
const apiKey = readFileSync(process.env.TL_KEY_FILE!, "utf8").trim();
// No retries, so a refusal comes back at once instead of after its Retry-After.
const ledger = new StrictLedgerClient({ baseUrl, apiKey, maxRetries: 0 });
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
  assert.equal(ledger.rateLimit, undefined, "the free plan has no hourly limit");
});

let refusal: StrictLedgerApiError | undefined;
await check("a burst past 20 actions is refused, pointing to the trial", async () => {
  for (let i = 0; i < 25 && !refusal; i++) {
    await ledger.addCredits(customer, 1).catch((e: unknown) => {
      if (!(e instanceof StrictLedgerApiError)) throw e;
      refusal = e;
    });
  }
  assert.ok(refusal, "refused within 25 actions");
  assert.equal(refusal.status, 429);
  assert.equal(refusal.code, "rate_limited");
  assert.ok(refusal.retryAfterSeconds !== undefined && refusal.retryAfterSeconds >= 1 && refusal.retryAfterSeconds <= 12);
  assert.ok(refusal.message.includes("5 actions (grants and charges) a minute"), refusal.message);
  assert.equal(refusal.upgrade?.plan, "trial");
  assert.equal(refusal.upgrade?.graceEndsAt, undefined, "a quick burst doesn't start the grace period");
});

await check("reads keep working, with a budget of their own", async () => {
  assert.ok((await ledger.getBalance(customer)) >= 20);
});

await check("onUpgrade hears each notice once per client, not once per response", async () => {
  const notices: unknown[] = [];
  const watched = new StrictLedgerClient({
    baseUrl,
    apiKey,
    maxRetries: 0,
    onUpgrade: (notice) => {
      notices.push(notice);
      throw new Error("a failing alert must not break the call");
    },
  });
  // (A token may have refilled since: one every 12 seconds.)
  let refused = 0;
  for (let i = 0; i < 3; i++) {
    await watched.addCredits(customer, 1).catch((e: unknown) => {
      if (!(e instanceof StrictLedgerApiError && e.status === 429)) throw e;
      refused++;
    });
  }
  assert.ok(refused >= 2, `refused ${refused} of 3`);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(notices.length, 1);
  assert.equal((notices[0] as { plan: string }).plan, "trial");
});

console.log(`\n${passed} checks passed`);
