// Sets up Stripe for a hosted Apunte: the yearly price, the webhook and the
// customer portal. Then stores the Stripe secrets in Cloudflare with wrangler.
//
// The key is read from STRIPE_SECRET_KEY and never printed. Safe to re-run.
//
//   read -rs STRIPE_SECRET_KEY && export STRIPE_SECRET_KEY && \
//     node scripts/stripe-setup.mjs --url https://notes.example.com
//
// Options: --url <app address> (required), --amount <cents> (default 1200),
// --currency <code> (default usd), --live (allow a live key), --no-wrangler,
// --shared (run on an account that already has other products or webhooks).

import { spawnSync } from "node:child_process";

const EVENTS = [
  "checkout.session.completed",
  "invoice.paid",
  "customer.subscription.deleted",
  "charge.refunded",
  "charge.dispute.created",
];
const LOOKUP_KEY = "apunte_yearly";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const appUrl = (opt("url") ?? "").replace(/\/+$/, "");
const amount = Number(opt("amount", "1200"));
const currency = opt("currency", "usd");
const allowLive = args.includes("--live");
const useWrangler = !args.includes("--no-wrangler");
const key = process.env.STRIPE_SECRET_KEY ?? "";

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

if (!/^https:\/\/[^/]+$/.test(appUrl))
  fail("--url must be the app's https address, e.g. https://notes.example.com");
if (!Number.isInteger(amount) || amount < 50) fail("--amount must be a whole number of cents");
if (!key) fail("set STRIPE_SECRET_KEY in the environment");
if (!/^sk_(test|live)_/.test(key))
  fail("STRIPE_SECRET_KEY must be a secret key (sk_test_… or sk_live_…)");
if (key.startsWith("sk_live_") && !allowLive)
  fail("this is a live key; pass --live if you mean it");

async function stripe(method, path, params) {
  const body = params ? new URLSearchParams(params).toString() : undefined;
  const res = await fetch(`https://api.stripe.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body,
  });
  const data = await res.json();
  if (!res.ok) fail(`Stripe ${method} ${path}: ${data?.error?.message ?? res.status}`);
  return data;
}

// 0. This changes account-wide settings (the default customer portal), and
// Stripe sends every account event to every webhook. So it wants an account
// of its own: stop if this one already serves something else.
if (!args.includes("--shared")) {
  const hookUrl0 = `${appUrl}/api/hosted/webhook`;
  const others = (await stripe("GET", "/webhook_endpoints?limit=100")).data.filter(
    (h) => h.url !== hookUrl0,
  );
  const products = (await stripe("GET", "/products?active=true&limit=100")).data.filter(
    (p) => p.name !== "Apunte",
  );
  if (others.length || products.length) {
    fail(
      `this Stripe account already has ${others.length} other webhook(s) and ${products.length} other product(s). ` +
        "Use a separate Stripe account for Apunte, or pass --shared to go ahead anyway.",
    );
  }
}

// 1. Price
let price = (await stripe("GET", `/prices?lookup_keys[]=${LOOKUP_KEY}&active=true&limit=1`))
  .data[0];
if (
  price &&
  (price.unit_amount !== amount ||
    price.currency !== currency ||
    price.recurring?.interval !== "year")
) {
  console.log(`Existing price ${price.id} differs; making a new one and moving the lookup key.`);
  price = undefined;
}
if (!price) {
  price = await stripe("POST", "/prices", [
    ["unit_amount", String(amount)],
    ["currency", currency],
    ["recurring[interval]", "year"],
    ["product_data[name]", "Apunte"],
    ["lookup_key", LOOKUP_KEY],
    ["transfer_lookup_key", "true"],
  ]);
  console.log(`Created price ${price.id}`);
} else {
  console.log(`Price already set up: ${price.id}`);
}

// 2. Webhook. Stripe shows a signing secret only on creation, so an existing
// endpoint for the same URL is replaced.
const hookUrl = `${appUrl}/api/hosted/webhook`;
const hooks = (await stripe("GET", "/webhook_endpoints?limit=100")).data;
for (const hook of hooks.filter((h) => h.url === hookUrl)) {
  await stripe("DELETE", `/webhook_endpoints/${hook.id}`);
  console.log(`Replaced old webhook ${hook.id}`);
}
const hook = await stripe("POST", "/webhook_endpoints", [
  ["url", hookUrl],
  ["description", "Apunte"],
  ...EVENTS.map((e) => ["enabled_events[]", e]),
]);
console.log(`Created webhook ${hook.id} -> ${hookUrl}`);

// 3. Customer portal (the default configuration, which the app uses).
const portal = [
  ["features[payment_method_update][enabled]", "true"],
  ["features[invoice_history][enabled]", "true"],
  ["features[subscription_cancel][enabled]", "true"],
  ["features[subscription_cancel][mode]", "at_period_end"],
  ["features[subscription_update][enabled]", "false"],
  ["features[customer_update][enabled]", "false"],
  ["default_return_url", `${appUrl}/settings`],
];
const configs = (await stripe("GET", "/billing_portal/configurations?is_default=true&limit=1"))
  .data;
if (configs[0]) {
  await stripe("POST", `/billing_portal/configurations/${configs[0].id}`, portal);
  console.log(`Updated customer portal ${configs[0].id}`);
} else {
  const created = await stripe("POST", "/billing_portal/configurations", portal);
  console.log(
    `Created customer portal ${created.id}${created.is_default ? "" : " (not default: make it default in the dashboard)"}`,
  );
}

// 4. Secrets
if (useWrangler) {
  for (const [name, value] of [
    ["STRIPE_SECRET_KEY", key],
    ["STRIPE_WEBHOOK_SECRET", hook.secret],
  ]) {
    const run = spawnSync("npx", ["wrangler", "secret", "put", name], {
      input: value,
      stdio: ["pipe", "ignore", "inherit"],
    });
    if (run.status !== 0) fail(`wrangler secret put ${name} failed`);
    console.log(`Stored ${name} in Cloudflare`);
  }
} else {
  console.log("Skipped wrangler. Set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET yourself.");
}

console.log(`\nSTRIPE_PRICE_ID=${price.id}`);
