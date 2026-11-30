import { useState } from "preact/hooks";
import { api, errorCode, errorText } from "../api.js";
import { AuthCard, NavLink } from "./Login.js";

interface RecoverProps {
  /** `recover` mails a link to make a new passkey; `signin` mails a link that signs in once. */
  kind?: "recover" | "signin";
}

export function Recover({ kind = "recover" }: RecoverProps) {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: Event) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const trimmed = email.trim();
      await (kind === "signin" ? api.signinLink(trimmed) : api.recover(trimmed));
      setSent(true);
    } catch (err) {
      // Only being slowed down or being offline is reported; every other answer
      // reads the same, so the screen never says whether the email has an account.
      if (errorCode(err) === "rate_limited") setError(errorText(err, ""));
      else if (errorCode(err) === null) setError("Could not send. Check your connection.");
      else setSent(true);
    } finally {
      setBusy(false);
    }
  }

  const ask = kind === "signin" ? "Email me a sign-in link" : "Lost your passkey?";
  return (
    <AuthCard sub={sent ? "If that email has an account, we sent a link." : ask}>
      {!sent && kind === "recover" && (
        <p class="auth-note">
          Email recovery gets you back into your account, not into locked notes — you still need
          your lock password or recovery code for those.
        </p>
      )}
      {!sent && (
        <form onSubmit={handleSubmit}>
          <div class="field">
            <label for="recover-email">Your email</label>
            <input
              id="recover-email"
              class="input"
              type="email"
              autocomplete="email"
              value={email}
              onInput={(e) => setEmail(e.currentTarget.value)}
              required
            />
          </div>
          <button type="submit" class="btn primary auth-btn" disabled={busy}>
            Send link
          </button>
        </form>
      )}
      {error && (
        <p class="error-text" role="alert">
          {error}
        </p>
      )}
      <p class="auth-switch">
        <NavLink to="/login">Back to sign in</NavLink>
      </p>
    </AuthCard>
  );
}
