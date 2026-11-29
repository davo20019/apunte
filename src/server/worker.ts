import { createApp } from "./app.js";
import { CfMailer } from "./hosted/cf-mailer.js";
import { D1AccountStore } from "./hosted/d1-account-store.js";
import { FakeBilling } from "./hosted/fake-billing.js";
import { runJobs } from "./hosted/jobs.js";
import { MemoryMailer } from "./hosted/mailer.js";
import { StripeBilling } from "./hosted/stripe-billing.js";
import { purgeTrash } from "./purge.js";
import { D1NoteStore } from "./store/d1-note-store.js";
import { R2FileStore } from "./store/r2-file-store.js";
import type { Deps, HostedDeps } from "./types.js";

export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  SETUP_CODE?: string;
  // Hosted mode (paid accounts). All unset on a self-hosted install.
  HOSTED?: string;
  HOSTED_FAKE?: string;
  APP_URL?: string;
  PRICE_LABEL?: string;
  MAIL_FROM?: string;
  MAIL?: SendEmail;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_ID?: string;
}

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);
const FAKE_CHECKOUT = /^\/api\/hosted\/fake-checkout\/([^/]+)$/;

// Local runs only: these take no money and send no mail, and live as long as the process.
let fakes: { appUrl: string; billing: FakeBilling; mailer: MemoryMailer } | null = null;

function fakesFor(appUrl: string) {
  if (fakes?.appUrl !== appUrl) {
    fakes = {
      appUrl,
      billing: new FakeBilling((id) => `${appUrl}/api/hosted/fake-checkout/${id}`),
      mailer: new MemoryMailer(),
    };
  }
  return fakes;
}

type Hosted =
  | { ok: true; hosted: HostedDeps | null; fakeBilling: FakeBilling | null }
  | { ok: false };

// HOSTED=1 with anything missing is an error, never a quiet fall back to self-host:
// that would open the setup-code path on an install that was meant to sell accounts.
function buildHosted(env: Env, request: Request | null): Hosted {
  if (env.HOSTED !== "1") return { ok: true, hosted: null, fakeBilling: null };
  const appUrl = (env.APP_URL ?? "").replace(/\/+$/, "");
  const priceLabel = env.PRICE_LABEL ?? "";
  if (!appUrl || !priceLabel) return { ok: false };
  const base = {
    accounts: new D1AccountStore(env.DB),
    appUrl,
    priceLabel,
    clientIp: (req: Request) => req.headers.get("CF-Connecting-IP") ?? "unknown",
  };

  // The fakes are honoured only on a local address, so a stray HOSTED_FAKE in
  // production cannot hand out free accounts. Both the configured address and the
  // one the request actually came in on must be local; the cron run has no request.
  const local =
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(appUrl) &&
    (request === null || LOCAL_HOSTS.has(new URL(request.url).hostname));
  if (env.HOSTED_FAKE === "1" && local) {
    const { billing, mailer } = fakesFor(appUrl);
    return { ok: true, hosted: { ...base, billing, mailer }, fakeBilling: billing };
  }

  if (
    !env.STRIPE_SECRET_KEY ||
    !env.STRIPE_WEBHOOK_SECRET ||
    !env.STRIPE_PRICE_ID ||
    !env.MAIL_FROM ||
    !env.MAIL
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    hosted: {
      ...base,
      billing: new StripeBilling({
        secretKey: env.STRIPE_SECRET_KEY,
        webhookSecret: env.STRIPE_WEBHOOK_SECRET,
        priceId: env.STRIPE_PRICE_ID,
        priceLabel,
      }),
      mailer: new CfMailer(env.MAIL, env.MAIL_FROM),
    },
    fakeBilling: null,
  };
}

function depsFor(env: Env, hosted: HostedDeps | null): Deps {
  return {
    notes: new D1NoteStore(env.DB),
    files: new R2FileStore(env.FILES),
    setupCode: env.SETUP_CODE ?? null,
    now: () => Date.now(),
    hosted,
  };
}

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
  );
}

// Stands in for the provider's payment page on a local run.
function fakeCheckout(request: Request, billing: FakeBilling, priceLabel: string): Response | null {
  const id = FAKE_CHECKOUT.exec(new URL(request.url).pathname)?.[1];
  if (id === undefined) return null;
  const checkout = billing.checkouts.get(decodeURIComponent(id));
  if (!checkout) return Response.json({ error: "not_found" }, { status: 404 });

  if (request.method === "GET") {
    const who = checkout.email || checkout.customerId;
    return new Response(
      `<!doctype html><meta charset="utf-8"><title>Fake checkout</title>
<p>Fake checkout for local development. No money moves.</p>
<p>${escapeHtml(who)}: ${escapeHtml(priceLabel)}</p>
<form method="POST"><button type="submit">Pay</button></form>
<p><a href="${escapeHtml(checkout.cancelUrl)}">Cancel</a></p>`,
      {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'none'; form-action 'self'",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
        },
      },
    );
  }
  if (request.method === "POST") {
    const key = decodeURIComponent(id);
    billing.pay(key, {
      // A renewal keeps the customer it was started for.
      customerId: checkout.customerId || `cus_fake_${key}`,
      subscriptionId: `sub_fake_${key}`,
      paidUntil: Date.now() + YEAR_MS,
    });
    return new Response(null, { status: 303, headers: { Location: checkout.successUrl } });
  }
  return Response.json({ error: "not_found" }, { status: 404 });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const built = buildHosted(env, request);
    if (!built.ok) return Response.json({ error: "hosted_misconfigured" }, { status: 500 });
    if (built.hosted && built.fakeBilling) {
      const res = fakeCheckout(request, built.fakeBilling, built.hosted.priceLabel);
      if (res) return res;
    }
    return createApp(depsFor(env, built.hosted)).fetch(request);
  },

  // The cron trigger. Both modes erase notes deleted 30 days ago; hosted mode also runs its jobs.
  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext) {
    try {
      await purgeTrash(new D1NoteStore(env.DB), Date.now());
    } catch (err) {
      // The hosted jobs still run; the next run tries the purge again.
      console.error(`purge: ${(err as Error).name}: ${(err as Error).message}`);
    }
    const built = buildHosted(env, null);
    if (!built.ok || !built.hosted) return;
    const deps = depsFor(env, built.hosted);
    await runJobs(deps, deps.now());
  },
};
