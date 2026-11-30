import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { type Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { accountState, isMetered, PASSKEY_LIMIT } from "../account.js";
import { longDate, welcomeEmail } from "../hosted/emails.js";
import {
  CLAIM_COOKIE,
  clearSecretCookie,
  hashSecret,
  normalizeEmail,
  readSecretCookie,
} from "../hosted/links.js";
import { allow } from "../hosted/rate-limit.js";
import type { Deps, Passkey, Principal } from "../types.js";
import {
  checkOrigin,
  requireAuth,
  requireSession,
  resolveSession,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
} from "./principal.js";
import { hashToken } from "./tokens.js";

export interface Verifier {
  verifyRegistration(a: {
    response: unknown;
    challenge: string;
    origin: string;
    rpId: string;
  }): Promise<{ id: string; publicKey: Uint8Array; counter: number } | null>;
  verifyAuthentication(a: {
    response: unknown;
    challenge: string;
    origin: string;
    rpId: string;
    passkey: Passkey;
  }): Promise<{ newCounter: number } | null>;
}

export const defaultVerifier: Verifier = {
  async verifyRegistration({ response, challenge, origin, rpId }) {
    try {
      const result = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpId,
        requireUserVerification: true,
      });
      return result.verified ? result.registrationInfo.credential : null;
    } catch {
      return null;
    }
  },
  async verifyAuthentication({ response, challenge, origin, rpId, passkey }) {
    try {
      const result = await verifyAuthenticationResponse({
        response: response as AuthenticationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpId,
        credential: { ...passkey, publicKey: new Uint8Array(passkey.publicKey) },
        requireUserVerification: true,
      });
      return result.verified ? { newCounter: result.authenticationInfo.newCounter } : null;
    } catch {
      return null;
    }
  },
};

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_AUTH_BODY_BYTES = 64 * 1024;
const cookieOptions = { httpOnly: true, secure: true, sameSite: "Lax", path: "/" } as const;

function randomSessionId(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function validSetupCode(expected: string | null, supplied: unknown): Promise<boolean> {
  if (!expected || typeof supplied !== "string") return false;
  const digest = async (value: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  const [a, b] = await Promise.all([digest(expected), digest(supplied)]);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return difference === 0;
}

export async function readBody(
  c: Context,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: 400 | 413 }> {
  const cl = Number(c.req.header("Content-Length"));
  if (Number.isFinite(cl) && cl > MAX_AUTH_BODY_BYTES) {
    return { ok: false, status: 413 };
  }
  const stream = c.req.raw.body;
  if (!stream) return { ok: false, status: 400 };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_AUTH_BODY_BYTES) {
        await reader.cancel();
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(out));
    return body && typeof body === "object" && !Array.isArray(body)
      ? { ok: true, data: body as Record<string, unknown> }
      : { ok: false, status: 400 };
  } catch {
    return { ok: false, status: 400 };
  }
}

export function hasForeignOrigin(c: Context): boolean {
  const origin = c.req.header("Origin");
  if (!origin) return false;
  return origin !== new URL(c.req.url).origin;
}

export function clearSessionCookie(c: Context): void {
  setCookie(c, SESSION_COOKIE_NAME, "", { ...cookieOptions, maxAge: 0 });
}

// A new signed-in session for userId: a random id in the cookie, only its hash stored.
export async function startSession(deps: Deps, c: Context, userId: string): Promise<void> {
  const plain = randomSessionId();
  const hash = await hashToken(plain);
  await deps.notes.createSession(hash, userId, deps.now() + SESSION_TTL_MS);
  setCookie(c, SESSION_COOKIE_NAME, plain, { ...cookieOptions, maxAge: SESSION_TTL_MS / 1000 });
}

export async function verifyUserAssertion(
  deps: Deps,
  verifier: Verifier,
  c: Context,
  userId: string,
  body: Record<string, unknown>,
): Promise<boolean> {
  const challenge =
    typeof body.challengeId === "string"
      ? await deps.notes.takeChallenge(body.challengeId, deps.now())
      : null;
  if (!challenge) return false;
  const response = body.response;
  const id = response && typeof response === "object" && "id" in response ? response.id : null;
  const passkey = typeof id === "string" ? await deps.notes.getPasskey(id) : null;
  if (!passkey || passkey.userId !== userId) return false;
  const url = new URL(c.req.url);
  const verified = await verifier.verifyAuthentication({
    response,
    challenge,
    origin: url.origin,
    rpId: url.hostname,
    passkey,
  });
  if (!verified) return false;
  await deps.notes.setPasskeyCounter(passkey.id, verified.newCounter);
  return true;
}

export function passkeyRoutes(deps: Deps, verifier: Verifier = defaultVerifier) {
  const app = new Hono<{
    Variables: {
      principal: Principal;
      registration: {
        body: Record<string, unknown>;
        name: string;
        userId: string | null;
        email?: string;
        claimHash?: string;
        recovery?: boolean;
        setup?: boolean;
      };
    };
  }>();

  async function storeChallenge(challenge: string) {
    const id = crypto.randomUUID();
    await deps.notes.putChallenge(id, challenge, deps.now() + CHALLENGE_TTL_MS);
    return id;
  }

  app.use("*", async (c, next) => {
    if (
      c.req.header("Authorization") !== undefined &&
      !(c.req.method === "GET" && c.req.path === "/api/auth/me")
    ) {
      return c.json({ error: "session_required" }, 403);
    }
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && hasForeignOrigin(c)) {
      return c.json({ error: "bad_origin" }, 403);
    }
    await next();
  });

  app.get("/me", async (c) => {
    const hasAuth = c.req.header("Authorization") !== undefined;
    const session = hasAuth ? null : await resolveSession(c, deps);
    if (deps.hosted) {
      const user = session ? await deps.notes.getUser(session.userId) : null;
      return c.json({
        signedIn: session !== null,
        hosted: true,
        priceLabel: deps.hosted.priceLabel,
        ...(user
          ? {
              account: {
                email: user.email,
                plan: user.plan,
                state: accountState(user, deps.now()),
                paidUntil: user.paidUntil,
                bytesUsed: user.bytesUsed,
              },
            }
          : {}),
      });
    }
    return c.json({
      signedIn: session !== null,
      hosted: false,
      hasOwner: (await deps.notes.getOwnerId()) !== null,
    });
  });

  app.use("/register/*", async (c, next) => {
    const parsed = await readBody(c);
    if (!parsed.ok) {
      return c.json(
        { error: parsed.status === 413 ? "too_large" : "invalid_input" },
        parsed.status,
      );
    }
    const body = parsed.data;
    const session = await resolveSession(c, deps);
    if (deps.hosted) {
      if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 100) {
        return c.json({ error: "invalid_name" }, 400);
      }
      const registration: {
        body: Record<string, unknown>;
        name: string;
        userId: string | null;
        email?: string;
        claimHash?: string;
        recovery?: boolean;
        setup?: boolean;
      } = { body, name: body.name.trim(), userId: null };
      if (session) {
        if (!checkOrigin(c)) return c.json({ error: "bad_origin" }, 403);
        registration.userId = session.userId;
      } else {
        const secret = readSecretCookie(c, CLAIM_COOKIE);
        if (secret !== null) {
          if (!checkOrigin(c)) return c.json({ error: "bad_origin" }, 403);
          const claimHash = await hashSecret(secret);
          const link = await deps.hosted.accounts.getLink(claimHash);
          if (
            !link ||
            link.usedAt !== null ||
            link.expiresAt <= deps.now() ||
            // Only what /welcome and /claim hand out. An emailed recover link is not a
            // claim: it has to go through /claim, which signs the old sessions out.
            link.kind !== "claim" ||
            link.userId === null
          ) {
            return c.json({ error: "invalid_link" }, 400);
          }
          registration.userId = link.userId;
          registration.claimHash = claimHash;
          registration.recovery = link.ref === "recover";
          if (!registration.recovery && (await deps.notes.listPasskeys(link.userId)).length > 0) {
            return c.json({ error: "already_claimed" }, 409);
          }
        } else {
          if (
            (await deps.notes.getOwnerId()) !== null ||
            !(await validSetupCode(deps.setupCode, body.setupCode))
          ) {
            return c.json({ error: "forbidden" }, 403);
          }
          const email = normalizeEmail(body.email);
          if (!email) return c.json({ error: "invalid_email" }, 400);
          registration.email = email;
          registration.setup = true;
        }
      }
      if (registration.userId) {
        const user = await deps.notes.getUser(registration.userId);
        if (!user)
          return c.json(
            { error: registration.claimHash ? "invalid_link" : "forbidden" },
            registration.claimHash ? 400 : 403,
          );
        registration.email = user.email ?? undefined;
        // Recovery is exempt: someone who lost every passkey must still get back in.
        if (
          isMetered(user.plan) &&
          !registration.recovery &&
          (await deps.notes.listPasskeys(user.id)).length >= PASSKEY_LIMIT
        ) {
          return c.json({ error: "passkey_limit" }, 403);
        }
      }
      c.set("registration", registration);
      await next();
      return;
    }
    const setup = await validSetupCode(deps.setupCode, body.setupCode);
    if (!session && !setup) return c.json({ error: "forbidden" }, 403);
    if (session && !setup && !checkOrigin(c)) return c.json({ error: "bad_origin" }, 403);
    if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 100) {
      return c.json({ error: "invalid_name" }, 400);
    }
    c.set("registration", { body, name: body.name.trim(), userId: session?.userId ?? null });
    await next();
  });

  app.post("/register/options", async (c) => {
    // A signed-in user is told about their own passkeys only, never the owner's.
    const target =
      c.get("registration").userId ?? (deps.hosted ? null : await deps.notes.getOwnerId());
    const passkeys = target ? await deps.notes.listPasskeys(target) : [];
    const options = await generateRegistrationOptions({
      rpName: "Apunte",
      rpID: new URL(c.req.url).hostname,
      userName: deps.hosted ? (c.get("registration").email ?? "owner") : "owner",
      authenticatorSelection: {
        residentKey: deps.hosted ? "required" : "preferred",
        ...(deps.hosted ? { requireResidentKey: true } : {}),
        userVerification: "required",
      },
      excludeCredentials: passkeys.map(({ id }) => ({ id })),
      // Ask for PRF so new passkeys can unlock locked notes; see the lock key wraps.
      extensions: { prf: {} },
    });
    return c.json({ challengeId: await storeChallenge(options.challenge), options });
  });

  app.post("/register/verify", async (c) => {
    const { body, name, userId: sessionUserId } = c.get("registration");
    const challenge =
      typeof body.challengeId === "string"
        ? await deps.notes.takeChallenge(body.challengeId, deps.now())
        : null;
    if (!challenge) return c.json({ error: "invalid_challenge" }, 400);
    const url = new URL(c.req.url);
    const verified = await verifier.verifyRegistration({
      response: body.response,
      challenge,
      origin: url.origin,
      rpId: url.hostname,
    });
    if (!verified) return c.json({ error: "verification_failed" }, 400);
    if (await deps.notes.getPasskey(verified.id)) {
      return c.json({ error: "already_registered" }, 409);
    }
    if (deps.hosted) {
      const registration = c.get("registration");
      let userId = sessionUserId;
      if (registration.setup) {
        if ((await deps.notes.getOwnerId()) !== null) return c.json({ error: "forbidden" }, 403);
        try {
          userId = await deps.notes.ensureOwner(deps.now(), registration.email, true);
        } catch (error) {
          if (error instanceof Error && error.message === "owner_exists")
            return c.json({ error: "forbidden" }, 403);
          if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message))
            return c.json({ error: "account_exists" }, 409);
          throw error;
        }
      }
      if (!userId) return c.json({ error: "forbidden" }, 403);
      const firstClaim = registration.claimHash && !registration.recovery;
      if (firstClaim && (await deps.notes.listPasskeys(userId)).length > 0) {
        return c.json({ error: "already_claimed" }, 409);
      }
      if (
        registration.claimHash &&
        !(await deps.hosted.accounts.useLink(registration.claimHash, deps.now()))
      ) {
        return c.json({ error: "invalid_link" }, 400);
      }
      const passkey = { ...verified, userId, name, createdAt: deps.now() };
      const user = await deps.notes.getUser(userId);
      const limit = firstClaim
        ? 1
        : isMetered(user?.plan) && !registration.recovery
          ? PASSKEY_LIMIT
          : null;
      if (limit !== null) {
        if (!(await deps.notes.addPasskeyBelowLimit(passkey, limit))) {
          return c.json(
            { error: firstClaim ? "already_claimed" : "passkey_limit" },
            firstClaim ? 409 : 403,
          );
        }
      } else {
        await deps.notes.addPasskey(passkey);
      }
      if (registration.claimHash) clearSecretCookie(c, CLAIM_COOKIE);
      if (registration.claimHash || registration.setup) await startSession(deps, c, userId);
      if (firstClaim && user?.email) {
        // A welcome that fails to send must not undo a sign-up that worked.
        try {
          await deps.hosted.mailer.send({
            to: user.email,
            ...welcomeEmail({
              appUrl: deps.hosted.appUrl,
              priceLabel: deps.hosted.priceLabel,
              renewsOn: user.paidUntil ? longDate(user.paidUntil) : null,
              free: user.plan === "invited",
            }),
          });
        } catch (error) {
          console.error(`welcome email: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return c.json({ ok: true, id: verified.id });
    }
    const userId = sessionUserId ?? (await deps.notes.ensureOwner(deps.now()));
    await deps.notes.addPasskey({ ...verified, userId, name, createdAt: deps.now() });
    if (!sessionUserId) await startSession(deps, c, userId);
    return c.json({ ok: true, id: verified.id });
  });

  app.post("/login/options", async (c) => {
    const owner = deps.hosted ? null : await deps.notes.getOwnerId();
    const passkeys = owner ? await deps.notes.listPasskeys(owner) : [];
    const options = await generateAuthenticationOptions({
      rpID: new URL(c.req.url).hostname,
      userVerification: "required",
      ...(deps.hosted ? {} : { allowCredentials: passkeys.map(({ id }) => ({ id })) }),
    });
    return c.json({ challengeId: await storeChallenge(options.challenge), options });
  });

  app.post("/login/verify", async (c) => {
    if (
      deps.hosted &&
      !(await allow(
        deps.hosted.accounts,
        `login:${deps.hosted.clientIp(c.req.raw)}`,
        10,
        60,
        deps.now(),
      ))
    ) {
      return c.json({ error: "rate_limited" }, 429);
    }
    const parsed = await readBody(c);
    if (!parsed.ok) {
      return c.json(
        { error: parsed.status === 413 ? "too_large" : "invalid_input" },
        parsed.status,
      );
    }
    const body = parsed.data;
    const challenge =
      typeof body.challengeId === "string"
        ? await deps.notes.takeChallenge(body.challengeId, deps.now())
        : null;
    if (!challenge) return c.json({ error: "invalid_challenge" }, 400);
    const response = body.response;
    const id = response && typeof response === "object" && "id" in response ? response.id : null;
    const passkey = typeof id === "string" ? await deps.notes.getPasskey(id) : null;
    if (!passkey) return c.json({ error: "unauthorized" }, 401);
    // Per account too, so attempts spread over many addresses still run out.
    if (
      deps.hosted &&
      !(await allow(deps.hosted.accounts, `login:user:${passkey.userId}`, 10, 60, deps.now()))
    ) {
      return c.json({ error: "rate_limited" }, 429);
    }
    const url = new URL(c.req.url);
    const verified = await verifier.verifyAuthentication({
      response,
      challenge,
      origin: url.origin,
      rpId: url.hostname,
      passkey,
    });
    if (!verified) return c.json({ error: "unauthorized" }, 401);
    await deps.notes.setPasskeyCounter(passkey.id, verified.newCounter);
    await startSession(deps, c, passkey.userId);
    return c.json({ ok: true });
  });

  app.post("/logout", async (c) => {
    const session = await resolveSession(c, deps);
    if (session && !checkOrigin(c)) return c.json({ error: "bad_origin" }, 403);
    const id = getCookie(c, SESSION_COOKIE_NAME);
    if (id) await deps.notes.deleteSession(await hashToken(id));
    clearSessionCookie(c);
    return c.body(null, 204);
  });

  app.use("/passkeys", requireAuth(deps), requireSession);
  app.use("/passkeys/*", requireAuth(deps), requireSession);
  app.get("/passkeys", async (c) => {
    const passkeys = await deps.notes.listPasskeys(c.get("principal").userId);
    return c.json(passkeys.map(({ id, name, createdAt }) => ({ id, name, createdAt })));
  });
  app.delete("/passkeys/:id", async (c) => {
    const { userId } = c.get("principal");
    const id = c.req.param("id");
    const passkeys = await deps.notes.listPasskeys(userId);
    if (!passkeys.some((p) => p.id === id)) return c.json({ error: "not_found" }, 404);
    if (passkeys.length <= 1) return c.json({ error: "last_passkey" }, 409);
    if (!(await deps.notes.deletePasskey(userId, id))) {
      return c.json({ error: "not_found" }, 404);
    }
    return c.body(null, 204);
  });
  return app;
}
