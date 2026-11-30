import type { PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";
import { useEffect, useState } from "preact/hooks";
import { api, errorCode, errorText } from "../api.js";
import { IconKey } from "../icons.js";
import { passkeyFailureText } from "../passkey.js";
import { navigate } from "../router.js";
import { AuthCard, NavLink } from "./Login.js";

interface WelcomeProps {
  /** `welcome` arrives from checkout with a session; `finish` arrives from an emailed link. */
  kind: "welcome" | "finish";
  value: string;
  /** Called once the browser holds a session, or the plan was renewed. */
  onDone: () => void;
}

export function Welcome({ kind, value, onDone }: WelcomeProps) {
  const [email, setEmail] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Runs once per link: a session or token is spent by this call.
  useEffect(() => {
    let cancelled = false;
    void (kind === "welcome" ? api.welcome(value) : api.claim(value))
      .then((res) => {
        if (cancelled) return;
        if ("renewed" in res) return onDone();
        // The emailed token is spent now; keep it out of the address bar and history.
        if (kind === "finish") window.history.replaceState(null, "", "/finish");
        setEmail(res.email);
      })
      .catch((err) => {
        if (cancelled) return;
        const code = errorCode(err);
        if (code === "already_claimed") navigate("/login", { replace: true });
        else setProblem(code ?? "offline");
      });
    return () => {
      cancelled = true;
    };
  }, [kind, value]);

  async function handleCreate() {
    setError(null);
    setBusy(true);
    try {
      const name = "This device";
      const { challengeId, options } = await api.registerOptions({ name });
      const { startRegistration } = await import("@simplewebauthn/browser");
      const response = await startRegistration({
        optionsJSON: options as PublicKeyCredentialCreationOptionsJSON,
      });
      await api.registerVerify({ challengeId, name, response });
      onDone();
    } catch (err) {
      setError(errorText(err, "") || passkeyFailureText(err));
      setBusy(false);
    }
  }

  async function handleContinue() {
    setError(null);
    setBusy(true);
    try {
      await api.claimContinue();
      onDone();
    } catch (err) {
      setError(errorText(err, "Could not sign you in. Try again."));
      setBusy(false);
    }
  }

  if (problem) {
    return (
      <AuthCard
        sub={
          problem === "not_paid"
            ? "Payment not finished."
            : problem === "offline"
              ? "Could not load. Check your connection and try again."
              : problem === "rate_limited"
                ? errorText(problem, "")
                : kind === "finish"
                  ? "This link has expired. Ask for a new one."
                  : "Open this page in the browser you paid in, or check your email for a link."
        }
      >
        {problem === "not_paid" ? (
          <button type="button" class="btn primary auth-btn" onClick={() => navigate("/join")}>
            Try again
          </button>
        ) : (
          <p class="auth-switch">
            {kind === "finish" && problem !== "offline" ? (
              <NavLink to="/recover">Ask for a new link</NavLink>
            ) : (
              <NavLink to="/login">Back to sign in</NavLink>
            )}
          </p>
        )}
      </AuthCard>
    );
  }

  return (
    <AuthCard sub={email ?? "One moment…"}>
      {email !== null && (
        <button type="button" class="btn primary auth-btn" disabled={busy} onClick={handleCreate}>
          <IconKey />
          <span>{busy ? "Creating passkey…" : "Create your passkey"}</span>
        </button>
      )}
      {error && (
        <p class="error-text" role="alert">
          {error}
        </p>
      )}
      {email !== null && (
        <>
          <button
            type="button"
            class={`btn auth-btn${error ? " primary" : ""}`}
            disabled={busy}
            onClick={() => void handleContinue()}
          >
            Continue without a passkey
          </button>
          <p class="auth-note">
            Next time, sign in with a link we email you. You can add a passkey later in Settings.
          </p>
        </>
      )}
    </AuthCard>
  );
}
