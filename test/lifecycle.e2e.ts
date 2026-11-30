// End-to-end check of the account lifecycle through TokenLedgerClient.upgrade:
// a free account outgrows its plan, gives a card at upgrade.cardUrl, runs its
// trial (upgrade.trialEndsAt and the plan it heads for), moves to its plan
// when the trial ends, and a failed payment is fixed with a new card.
//
// Self-contained and local only: it starts a fake Stripe on 127.0.0.1, builds
// and starts the backend on the local database (scripts/with-local-db.sh, so
// never the real one) with test Stripe settings pointing at the fake, and
// makes its account with the admin CLI. Nothing reaches Stripe.
// usage: node test/lifecycle.e2e.ts
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { TokenLedgerClient, TokenLedgerApiError } from "../index.ts";

const backendDir = fileURLToPath(new URL("../../backend/", import.meta.url));
const localDb = `${backendDir}scripts/with-local-db.sh`;
const WEBHOOK_SECRET = "whsec_e2e_local";
const PRICES: Record<string, number> = { price_e2e_starter: 1_900, price_e2e_pro: 9_700, price_e2e_scale: 24_700 };

// --- A fake Stripe -----------------------------------------------------------

interface Recorded {
  method: string;
  path: string;
  form: URLSearchParams;
}
const stripeCalls: Recorded[] = [];
const customers: string[] = [];
const subscriptions: { id: string; customer: string; price: string; status: string }[] = [];
let nextId = 0;

function answer(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function fakeStripe(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://stripe.local");
  let text = "";
  for await (const chunk of req) text += chunk;
  const form = req.method === "GET" ? url.searchParams : new URLSearchParams(text);
  const method = req.method ?? "GET";
  stripeCalls.push({ method, path: url.pathname, form });
  const id = `${Date.now().toString(36)}${++nextId}`;
  const parts = url.pathname.split("/").filter(Boolean);
  // Object ids are the third and fifth parts: /v1/customers/:id, /v1/invoices/:id/pay.
  const route =
    url.pathname === "/v1/checkout/sessions"
      ? `${method} ${url.pathname}`
      : `${method} /${parts.map((p, i) => (i >= 2 && i % 2 === 0 ? ":id" : p)).join("/")}`;
  const sub = (s: (typeof subscriptions)[number]) => ({ ...s, items: { data: [{ price: { id: s.price } }] } });
  switch (route) {
    case "POST /v1/customers": {
      customers.push(`cus_e2e${id}`);
      return answer(res, 200, { id: `cus_e2e${id}` });
    }
    case "POST /v1/customers/:id":
      return answer(res, 200, { id: parts[2] });
    case "POST /v1/checkout/sessions":
      return answer(res, 200, {
        id: `cs_e2e${id}`,
        url: `https://checkout.stripe.test/c/pay/cs_e2e${id}`,
        expires_at: Math.floor(Date.now() / 1000) + 86_400,
      });
    case "GET /v1/setup_intents/:id":
      return answer(res, 200, { id: parts[2], payment_method: "pm_card_visa" });
    case "GET /v1/subscriptions": {
      // Like Stripe: one status, "all", or by default all but cancelled.
      const status = form.get("status") ?? "";
      const wanted = (s: (typeof subscriptions)[number]) => (status === "all" ? true : status === "" ? s.status !== "canceled" : s.status === status);
      const data = subscriptions.filter((s) => s.customer === form.get("customer") && wanted(s)).map(sub);
      return answer(res, 200, { object: "list", data });
    }
    case "POST /v1/subscriptions": {
      const created = { id: `sub_e2e${id}`, customer: form.get("customer") ?? "", price: form.get("items[0][price]") ?? "", status: "active" };
      subscriptions.push(created);
      return answer(res, 200, sub(created));
    }
    case "POST /v1/invoices/:id/pay":
      return answer(res, 200, { id: parts[2], status: "paid" });
    case "GET /v1/prices/:id": {
      const cents = PRICES[parts[2] ?? ""];
      if (cents === undefined) return answer(res, 404, { error: { type: "invalid_request_error", message: "No such price" } });
      return answer(res, 200, { id: parts[2], unit_amount: cents, currency: "usd", recurring: { interval: "month" } });
    }
    default:
      return answer(res, 404, { error: { type: "invalid_request_error", message: `fake Stripe has no ${route}` } });
  }
}

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

const stripe = createServer((req, res) => void fakeStripe(req, res));
const stripePort = await listen(stripe);

// --- The backend, on the local database ---------------------------------------

const build = spawnSync("cargo", ["build", "-q", "--bins"], { cwd: backendDir, stdio: "inherit" });
assert.equal(build.status, 0, "cargo build failed");

const probe = createServer();
const apiPort = await listen(probe);
probe.close();
const baseUrl = `http://127.0.0.1:${apiPort}`;

const env = {
  ...process.env,
  BIND_ADDR: `127.0.0.1:${apiPort}`,
  PUBLIC_BASE_URL: baseUrl,
  STRIPE_API_BASE: `http://127.0.0.1:${stripePort}`,
  STRIPE_SECRET_KEY: "sk_test_e2e_local",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  STRIPE_PRICE_STARTER: "price_e2e_starter",
  STRIPE_PRICE_PRO: "price_e2e_pro",
  STRIPE_PRICE_SCALE: "price_e2e_scale",
  BILLING_INTERVAL_MS: "300",
  AUTH_CACHE_TTL_MS: "0",
  USAGE_FLUSH_INTERVAL_MS: "200",
  RUST_LOG: "warn",
};
const server: ChildProcess = spawn(localDb, [`${backendDir}target/debug/backend`], { cwd: backendDir, env, stdio: "inherit" });
const stop = () => {
  server.kill("SIGTERM");
  stripe.close();
};
process.on("exit", stop);

async function waitFor<T>(what: string, fn: () => Promise<T | undefined>, ms = 15_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      const value = await fn();
      if (value !== undefined) return value;
    } catch {
      // not yet
    }
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
await waitFor("the server", async () => ((await fetch(`${baseUrl}/livez`)).ok ? true : undefined));

function admin(...args: string[]): string {
  const run = spawnSync(localDb, [`${backendDir}target/debug/admin`, ...args], { cwd: backendDir, env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

const created = admin("create-account", "--name", "lifecycle e2e", "--plan", "free", "--hourly-actions", "2", "--grace-hourly-actions", "3");
const accountId = /Created account (\S+)/.exec(created)?.[1];
const apiKey = /(tl_live_[0-9a-f]{64})/.exec(created)?.[1];
assert.ok(accountId && apiKey, created);

const ledger = new TokenLedgerClient({ baseUrl, apiKey });
const customer = `lifecycle_${Date.now().toString(36)}`;

async function playStripe(type: string, object: Record<string, unknown>) {
  const body = JSON.stringify({ id: `evt_e2e_${Date.now()}_${++nextId}`, type, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", WEBHOOK_SECRET).update(`${t}.${body}`).digest("hex");
  const res = await fetch(`${baseUrl}/billing/stripe/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${signature}` },
    body,
  });
  assert.equal(res.status, 200, await res.text());
}

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

// --- The checks -----------------------------------------------------------------

let cardUrl = "";

await check("no notice while within the free plan", async () => {
  await ledger.addCredits(customer, 10);
  await ledger.addCredits(customer, 10);
  assert.equal(ledger.upgrade, undefined);
});

await check("outgrowing it gives a card link for the trial", async () => {
  await ledger.addCredits(customer, 10);
  assert.equal(ledger.upgrade?.plan, "trial");
  assert.ok(ledger.upgrade?.graceEndsAt instanceof Date);
  cardUrl = ledger.upgrade?.cardUrl ?? "";
  assert.match(cardUrl, new RegExp(`^${baseUrl}/billing/card/[0-9a-f]{32}$`));
});

await check("refusals carry the card link too, in the message as well", async () => {
  // The grace period allows 3 actions this hour, all used.
  const error = await ledger.addCredits(customer, 10).then(
    () => assert.fail("expected the hourly limit"),
    (e: unknown) => e,
  );
  assert.ok(error instanceof TokenLedgerApiError && error.code === "hourly_limit_exceeded");
  assert.equal(error.upgrade?.cardUrl, cardUrl);
  assert.ok(error.message.includes(`give a card at ${cardUrl}`), error.message);
});

await check("the card link opens a Stripe page that saves a card", async () => {
  const res = await fetch(cardUrl, { redirect: "manual" });
  assert.equal(res.status, 303);
  assert.match(res.headers.get("location") ?? "", /^https:\/\/checkout\.stripe\.test\//);
  const session = stripeCalls.find((c) => c.path === "/v1/checkout/sessions");
  assert.equal(session?.form.get("mode"), "setup");
  assert.equal(session?.form.get("client_reference_id"), accountId);
});

await check("a saved card starts the 7-day trial, heading for the plan its traffic fits", async () => {
  await playStripe("checkout.session.completed", {
    id: "cs_e2e",
    mode: "setup",
    client_reference_id: accountId,
    customer: customers[0],
    setup_intent: "seti_e2e",
  });
  await ledger.getBalance(customer);
  assert.equal(ledger.upgrade?.plan, "starter");
  const days = ((ledger.upgrade?.trialEndsAt?.getTime() ?? 0) - Date.now()) / 86_400_000;
  assert.ok(days > 6.99 && days <= 7, `a 7-day trial, got ${days}`);
  assert.equal(ledger.upgrade?.cardUrl, undefined);
  assert.equal(await ledger.addCredits(customer, 10), 40, "on the trial's limits, past the free plan's");
});

await check("when the trial ends the account moves to its plan and billing starts", async () => {
  admin("end-trial", "--account", accountId);
  await waitFor("the plan", async () => {
    await ledger.getBalance(customer);
    return ledger.upgrade === undefined ? true : undefined;
  });
  // (Only ours: the local database may hold other ended trials, which this
  // server bills through the fake too.)
  const ours = subscriptions.filter((s) => s.customer === customers[0]);
  assert.deepEqual(ours.map((s) => s.price), ["price_e2e_starter"]);
});

await check("a failed renewal gives 48 hours and the card link", async () => {
  const sub = subscriptions.find((s) => s.customer === customers[0]);
  await playStripe("invoice.payment_failed", { id: "in_e2e", customer: customers[0], subscription: sub?.id });
  await ledger.getBalance(customer);
  assert.equal(ledger.upgrade?.plan, "starter");
  assert.equal(ledger.upgrade?.cardUrl, cardUrl);
  const hours = ((ledger.upgrade?.paymentDueBy?.getTime() ?? 0) - Date.now()) / 3_600_000;
  assert.ok(hours > 47.9 && hours <= 48, `48 hours, got ${hours}`);
});

await check("a new card pays it and the notice goes away", async () => {
  await playStripe("checkout.session.completed", {
    id: "cs_e2e_2",
    mode: "setup",
    client_reference_id: accountId,
    customer: customers[0],
    setup_intent: "seti_e2e_2",
  });
  assert.ok(stripeCalls.some((c) => c.method === "POST" && c.path === "/v1/invoices/in_e2e/pay"));
  await ledger.getBalance(customer);
  assert.equal(ledger.upgrade, undefined);
});

console.log(`\n${passed} checks passed`);
stop();
process.exit(0);
