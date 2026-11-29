import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import { useEffect, useState } from "preact/hooks";
import { ApiError, api } from "../api.js";
import { navigate } from "../router.js";

interface LoginProps {
  mode: "login" | "setup";
  initialCode?: string | null;
  hasOwner: boolean;
  onSignedIn: () => void;
}

export function Login({ mode, initialCode, hasOwner, onSignedIn }: LoginProps) {
  const [setupCode, setSetupCode] = useState(initialCode ?? "");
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
      const { challengeId, options } = await api.registerOptions({
        setupCode: trimmedCode,
        name: trimmedName,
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
      });
      onSignedIn();
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setError("Invalid setup code.");
      } else {
        setError(err instanceof Error ? err.message : "Could not register passkey.");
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
      onSignedIn();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setError("Passkey was not recognized.");
      } else {
        setError(err instanceof Error ? err.message : "Sign-in cancelled or failed.");
      }
    } finally {
      setBusy(false);
    }
  }

  if (mode === "setup") {
    return (
      <main class="auth-screen">
        <div class="auth-card">
          <h1 class="auth-title">Apunte</h1>
          <p class="auth-sub">Register a passkey to set up your notes.</p>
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
            <button type="submit" class="btn primary" disabled={busy}>
              {busy ? "Creating passkey…" : "Create passkey"}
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
        <h1 class="auth-title">Apunte</h1>
        <p class="auth-sub">Plain markdown notes.</p>
        <button type="button" class="btn primary" disabled={busy} onClick={handleLogin}>
          {busy ? "Signing in…" : "Sign in with passkey"}
        </button>
        {error && (
          <p class="error-text" role="alert">
            {error}
          </p>
        )}
        <p class="auth-switch">
          <a
            href="/setup"
            onClick={(e) => {
              e.preventDefault();
              navigate("/setup");
            }}
          >
            Register with a setup code
          </a>
        </p>
      </div>
    </main>
  );
}
