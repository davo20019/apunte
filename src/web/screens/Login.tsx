import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { ApiError, api, errorText } from "../api.js";
import { IconKey, IconMark } from "../icons.js";
import { maybeOfferPasskey } from "../passkey.js";
import { navigate } from "../router.js";

interface LoginProps {
  mode: "login" | "setup";
  initialCode?: string | null;
  hasOwner: boolean;
  /** Hosted mode adds the buy button and email links, and asks the owner for an email. */
  hosted?: boolean;
  priceLabel?: string;
  onSignedIn: () => void;
}

/** A link that moves inside the app without a page load. */
export function NavLink(props: { to: string; class?: string; children: ComponentChildren }) {
  const { to, children } = props;
  return (
    <a
      class={props.class}
      href={to}
      onClick={(e) => {
        e.preventDefault();
        navigate(to);
      }}
    >
      {children}
    </a>
  );
}

/** The centred card the hosted sign-up screens share with sign-in. */
export function AuthCard({ sub, children }: { sub: string; children: ComponentChildren }) {
  return (
    <main class="auth-screen">
      <div class="auth-card">
        <div class="auth-mark">
          <IconMark size={44} />
        </div>
        <h1 class="auth-title">Apunte</h1>
        <p class="auth-sub">{sub}</p>
        {children}
      </div>
    </main>
  );
}

export function Login({ mode, initialCode, hasOwner, hosted, priceLabel, onSignedIn }: LoginProps) {
  const [setupCode, setSetupCode] = useState(initialCode ?? "");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("This device");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (mode === "setup" && initialCode && typeof window !== "undefined") {
      window.history.replaceState(null, "", "/setup");
    }
  }, [mode, initialCode]);

  async function handleSetup(e: Event) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const trimmedCode = setupCode.trim();
      const trimmedName = name.trim() || "This device";
      const owner = hosted ? { email: email.trim() } : {};
      const { challengeId, options } = await api.registerOptions({
        setupCode: trimmedCode,
        name: trimmedName,
        ...owner,
      });
      const { startRegistration } = await import("@simplewebauthn/browser");
      const response = await startRegistration({
        optionsJSON: options as PublicKeyCredentialCreationOptionsJSON,
      });
      await api.registerVerify({
        challengeId,
        name: trimmedName,
        response,
        setupCode: trimmedCode,
        ...owner,
      });
      onSignedIn();
    } catch (err) {
      const known = hosted ? errorText(err, "") : "";
      if (known) {
        setError(known);
      } else if (err instanceof ApiError && err.status === 403) {
        setError("Invalid setup code.");
      } else {
        setError(
          err instanceof Error && err.name === "NotAllowedError"
            ? "The passkey wasn't created. Try again."
            : "Could not create the passkey. Try again.",
        );
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleLogin() {
    setError(null);
    setBusy(true);
    try {
      const { challengeId, options } = await api.loginOptions();
      const { startAuthentication } = await import("@simplewebauthn/browser");
      const response = await startAuthentication({
        optionsJSON: options as PublicKeyCredentialRequestOptionsJSON,
      });
      await api.loginVerify({ challengeId, response });
      // A phone over QR or a security key: this device has no passkey of its own yet.
      if (response.authenticatorAttachment === "cross-platform") await maybeOfferPasskey();
      onSignedIn();
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setError(errorText("rate_limited", ""));
      } else if (err instanceof ApiError && err.status === 401) {
        setError("Passkey was not recognized.");
      } else {
        setError(
          err instanceof Error && err.name === "NotAllowedError"
            ? "No passkey was used. If you don't have an account here yet, make one first."
            : "Sign-in didn't work. Try again.",
        );
      }
    } finally {
      setBusy(false);
    }
  }

  if (mode === "setup") {
    return (
      <main class="auth-screen">
        <div class="auth-card">
          <div class="auth-mark">
            <IconMark size={44} />
          </div>
          <h1 class="auth-title">Apunte</h1>
          <p class="auth-sub">Register a passkey to get started.</p>
          <form onSubmit={handleSetup}>
            <div class="field">
              <label for="setup-code">Setup code</label>
              <input
                id="setup-code"
                class="input"
                type="password"
                autocomplete="one-time-code"
                value={setupCode}
                onInput={(e) => setSetupCode(e.currentTarget.value)}
                required
              />
            </div>
            {hosted && (
              <div class="field">
                <label for="setup-email">Your email</label>
                <input
                  id="setup-email"
                  class="input"
                  type="email"
                  autocomplete="email"
                  value={email}
                  onInput={(e) => setEmail(e.currentTarget.value)}
                  required
                />
              </div>
            )}
            <div class="field">
              <label for="device-name">Device name</label>
              <input
                id="device-name"
                class="input"
                type="text"
                value={name}
                onInput={(e) => setName(e.currentTarget.value)}
                required
              />
            </div>
            <button type="submit" class="btn primary auth-btn" disabled={busy}>
              <IconKey />
              <span>{busy ? "Creating passkey…" : "Create passkey"}</span>
            </button>
          </form>
          {error && (
            <p class="error-text" role="alert">
              {error}
            </p>
          )}
          {hasOwner && (
            <p class="auth-switch">
              <a
                href="/login"
                onClick={(e) => {
                  e.preventDefault();
                  navigate("/login");
                }}
              >
                Sign in with an existing passkey
              </a>
            </p>
          )}
        </div>
      </main>
    );
  }

  return (
    <main class="auth-screen">
      <div class="auth-card">
        <div class="auth-mark">
          <IconMark size={44} />
        </div>
        <h1 class="auth-title">Apunte</h1>
        <p class="auth-sub">Your notes, anywhere.</p>
        <button type="button" class="btn primary auth-btn" disabled={busy} onClick={handleLogin}>
          <IconKey />
          <span>{busy ? "Signing in…" : "Sign in with passkey"}</span>
        </button>
        {hosted && (
          <button type="button" class="btn auth-btn auth-second" onClick={() => navigate("/join")}>
            Get Apunte{priceLabel ? ` — ${priceLabel}` : ""}
          </button>
        )}
        {error && (
          <p class="error-text" role="alert">
            {error}
          </p>
        )}
        {hosted ? (
          <p class="auth-switch auth-links">
            <NavLink to="/email-link">Email me a sign-in link</NavLink>
            <NavLink to="/recover">Lost your passkey?</NavLink>
          </p>
        ) : (
          <p class="auth-switch">
            <a
              href="/setup"
              onClick={(e) => {
                e.preventDefault();
                navigate("/setup");
              }}
            >
              Use a setup code
            </a>
          </p>
        )}
      </div>
    </main>
  );
}
