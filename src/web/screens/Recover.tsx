import { useState } from "preact/hooks";
import { api, errorCode, errorText } from "../api.js";
import { AuthCard, NavLink } from "./Login.js";

export function Recover() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: Event) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api.recover(email.trim());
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

  return (
    <AuthCard sub={sent ? "If that email has an account, we sent a link." : "Lost your passkey?"}>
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
