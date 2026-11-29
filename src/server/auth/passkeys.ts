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
import type { Deps, Passkey, Principal } from "../types.js";
import {
  checkOrigin,
  requireAuth,
  requireSession,
  resolveSession,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
} from "./principal.js";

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

const defaultVerifier: Verifier = {
  async verifyRegistration({ response, challenge, origin, rpId }) {
    try {
      const result = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpId,
        requireUserVerification: false,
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
        requireUserVerification: false,
      });
      return result.verified ? { newCounter: result.authenticationInfo.newCounter } : null;
    } catch {
      return null;
    }
  },
};

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const cookieOptions = { httpOnly: true, secure: true, sameSite: "Lax", path: "/" } as const;

async function validSetupCode(expected: string | null, supplied: unknown): Promise<boolean> {
  if (!expected || typeof supplied !== "string") return false;
  const digest = async (value: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  const [a, b] = await Promise.all([digest(expected), digest(supplied)]);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return difference === 0;
}

async function readBody(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function passkeyRoutes(deps: Deps, verifier: Verifier = defaultVerifier) {
  const app = new Hono<{
    Variables: {
      principal: Principal;
      registration: { body: Record<string, unknown>; name: string; userId: string | null };
    };
  }>();

  async function startSession(c: Context, userId: string) {
    const id = crypto.randomUUID();
    await deps.notes.createSession(id, userId, deps.now() + SESSION_TTL_MS);
    setCookie(c, SESSION_COOKIE_NAME, id, { ...cookieOptions, maxAge: SESSION_TTL_MS / 1000 });
  }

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
    await next();
  });

  app.get("/me", async (c) => {
    const session = await resolveSession(c, deps);
    return c.json({
      signedIn: session !== null,
      hasOwner: (await deps.notes.getOwnerId()) !== null,
    });
  });

  app.use("/register/*", async (c, next) => {
    const body = await readBody(c);
    if (!body) return c.json({ error: "invalid_input" }, 400);
    const session = await resolveSession(c, deps);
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
    const owner = await deps.notes.getOwnerId();
    const passkeys = owner ? await deps.notes.listPasskeys(owner) : [];
    const options = await generateRegistrationOptions({
      rpName: "Apunte",
      rpID: new URL(c.req.url).hostname,
      userName: "owner",
      excludeCredentials: passkeys.map(({ id }) => ({ id })),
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
    const userId = sessionUserId ?? (await deps.notes.ensureOwner(deps.now()));
    await deps.notes.addPasskey({ ...verified, userId, name, createdAt: deps.now() });
    if (!sessionUserId) await startSession(c, userId);
    return c.json({ ok: true, id: verified.id });
  });

  app.post("/login/options", async (c) => {
    const owner = await deps.notes.getOwnerId();
    const passkeys = owner ? await deps.notes.listPasskeys(owner) : [];
    const options = await generateAuthenticationOptions({
      rpID: new URL(c.req.url).hostname,
      userVerification: "preferred",
      allowCredentials: passkeys.map(({ id }) => ({ id })),
    });
    return c.json({ challengeId: await storeChallenge(options.challenge), options });
  });

  app.post("/login/verify", async (c) => {
    const body = await readBody(c);
    if (!body) return c.json({ error: "invalid_input" }, 400);
    const challenge =
      typeof body.challengeId === "string"
        ? await deps.notes.takeChallenge(body.challengeId, deps.now())
        : null;
    if (!challenge) return c.json({ error: "invalid_challenge" }, 400);
    const response = body.response;
    const id = response && typeof response === "object" && "id" in response ? response.id : null;
    const passkey = typeof id === "string" ? await deps.notes.getPasskey(id) : null;
    if (!passkey) return c.json({ error: "unauthorized" }, 401);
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
    await startSession(c, passkey.userId);
    return c.json({ ok: true });
  });

  app.post("/logout", async (c) => {
    const session = await resolveSession(c, deps);
    if (session && !checkOrigin(c)) return c.json({ error: "bad_origin" }, 403);
    const id = getCookie(c, SESSION_COOKIE_NAME);
    if (id) await deps.notes.deleteSession(id);
    setCookie(c, SESSION_COOKIE_NAME, "", { ...cookieOptions, maxAge: 0 });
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
