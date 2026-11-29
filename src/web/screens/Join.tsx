import { useState } from "preact/hooks";
import { api, errorCode, errorText } from "../api.js";
import { AuthCard, NavLink } from "./Login.js";

export function Join() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exists, setExists] = useState(false);

  async function handleSubmit(e: Event) {
    e.preventDefault();
    setError(null);
    setExists(false);
    setBusy(true);
    try {
      const { url } = await api.checkout(email.trim());
      window.location.assign(url);
    } catch (err) {
      if (errorCode(err) === "account_exists") setExists(true);
      else setError(errorText(err, "Could not continue. Check your connection and try again."));
      setBusy(false);
    }
  }

  return (
    <AuthCard sub="Enter your email to get started.">
      <form onSubmit={handleSubmit}>
        <div class="field">
          <label for="join-email">Your email</label>
          <input
            id="join-email"
            class="input"
            type="email"
            autocomplete="email"
            value={email}
            onInput={(e) => setEmail(e.currentTarget.value)}
            required
          />
        </div>
        <button type="submit" class="btn primary auth-btn" disabled={busy}>
          Continue
        </button>
      </form>
      {exists && (
        <p class="error-text" role="alert">
          You already have an account.{" "}
          <NavLink to="/login" class="inline-link">
            Sign in.
          </NavLink>
        </p>
      )}
      {error && (
        <p class="error-text" role="alert">
          {error}
        </p>
      )}
      <p class="auth-switch">
        <NavLink to="/login">Sign in with an existing passkey</NavLink>
      </p>
    </AuthCard>
  );
}
