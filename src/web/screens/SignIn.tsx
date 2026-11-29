import { useState } from "preact/hooks";
import { api, errorCode } from "../api.js";
import { maybeOfferPasskey } from "../passkey.js";
import { AuthCard, NavLink } from "./Login.js";

interface SignInProps {
  token: string;
  /** Called once the browser holds a session. */
  onDone: () => void;
}

// Opened from an emailed link. Nothing is sent until the button is pressed: mail
// scanners open links, and must not spend the token.
export function SignIn({ token, onDone }: SignInProps) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<"expired" | "offline" | null>(token ? null : "expired");

  async function handleSignIn() {
    setBusy(true);
    try {
      await api.signin(token);
      // The token is spent; keep it out of the address bar and history.
      window.history.replaceState(null, "", "/signin");
      await maybeOfferPasskey();
      onDone();
    } catch (err) {
      setProblem(errorCode(err) === null ? "offline" : "expired");
      setBusy(false);
    }
  }

  if (problem === "expired") {
    return (
      <AuthCard sub="This link has expired or was already used.">
        <p class="auth-switch">
          <NavLink to="/email-link">Email me a new link</NavLink>
        </p>
      </AuthCard>
    );
  }

  return (
    <AuthCard sub="Sign in to Apunte">
      <button type="button" class="btn primary auth-btn" disabled={busy} onClick={handleSignIn}>
        {busy ? "Signing in…" : "Sign in"}
      </button>
      {problem === "offline" && (
        <p class="error-text" role="alert">
          Could not sign in. Check your connection.
        </p>
      )}
    </AuthCard>
  );
}
