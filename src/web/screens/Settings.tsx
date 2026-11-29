import type { PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";
import { useEffect, useState } from "preact/hooks";
import type { Scope, TokenInfo } from "../../server/types.js";
import { ApiError, api } from "../api.js";
import { clearCache } from "../cache.js";
import { clearAllDrafts } from "../drafts.js";
import { navigate } from "../router.js";

interface SettingsProps {
  onSignedOut: () => void;
}

interface PasskeyItem {
  id: string;
  name: string;
  createdAt: number;
}

function formatDate(ts: number | null): string {
  if (!ts) return "Never";
  return new Date(ts).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export function Settings({ onSignedOut }: SettingsProps) {
  const [passkeys, setPasskeys] = useState<PasskeyItem[]>([]);
  const [tokens, setTokens] = useState<TokenInfo[]>([]);
  const [passkeyName, setPasskeyName] = useState("");
  const [tokenName, setTokenName] = useState("");
  const [tokenScope, setTokenScope] = useState<Scope>("read");
  const [newTokenPlain, setNewTokenPlain] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function refresh() {
    const [pks, toks] = await Promise.all([api.listPasskeys(), api.listTokens()]);
    setPasskeys(pks);
    setTokens(toks);
  }

  useEffect(() => {
    void refresh().catch(() => setError("Could not load settings."));
  }, []);

  async function handleAddPasskey(e: Event) {
    e.preventDefault();
    const trimmed = passkeyName.trim();
    if (!trimmed) return;
    setError(null);
    setBusy(true);
    try {
      const { challengeId, options } = await api.registerOptions({ name: trimmed });
      const { startRegistration } = await import("@simplewebauthn/browser");
      const response = await startRegistration({
        optionsJSON: options as PublicKeyCredentialCreationOptionsJSON,
      });
      await api.registerVerify({ challengeId, name: trimmed, response });
      setPasskeyName("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add passkey.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRemovePasskey(id: string) {
    setError(null);
    try {
      await api.deletePasskey(id);
      await refresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setError("You must keep at least one passkey.");
      } else {
        setError("Could not remove passkey.");
      }
    }
  }

  async function handleCreateToken(e: Event) {
    e.preventDefault();
    const trimmed = tokenName.trim();
    if (!trimmed) return;
    setError(null);
    setBusy(true);
    try {
      const created = await api.createToken({ name: trimmed, scope: tokenScope });
      setNewTokenPlain(created.token);
      setCopied(false);
      setTokenName("");
      await refresh();
    } catch {
      setError("Could not create token.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeToken(id: string) {
    setError(null);
    try {
      await api.revokeToken(id);
      await refresh();
    } catch {
      setError("Could not revoke token.");
    }
  }

  async function handleCopy() {
    if (!newTokenPlain) return;
    try {
      await navigator.clipboard.writeText(newTokenPlain);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  async function handleSignOut() {
    setError(null);
    try {
      await api.logout();
      await clearCache();
      clearAllDrafts();
      onSignedOut();
    } catch {
      setError("Could not sign out. Check your connection and try again.");
    }
  }

  return (
    <main class="pane-detail">
      <header class="topbar">
        <button
          type="button"
          class="icon-btn"
          aria-label="Back to notes"
          onClick={() => navigate("/")}
        >
          ‹
        </button>
        <span style={{ fontWeight: 600 }}>Settings</span>
      </header>

      <div class="settings-screen">
        {error && (
          <p class="error-text" role="alert" style={{ marginBottom: "16px" }}>
            {error}
          </p>
        )}

        <section class="settings-section">
          <h2>Passkeys</h2>
          {passkeys.map((pk) => (
            <div class="settings-row" key={pk.id}>
              <div>
                <div>{pk.name}</div>
                <div class="settings-row-meta">Added {formatDate(pk.createdAt)}</div>
              </div>
              <button
                type="button"
                class="btn danger"
                disabled={passkeys.length <= 1}
                onClick={() => void handleRemovePasskey(pk.id)}
              >
                Remove
              </button>
            </div>
          ))}
          <form class="inline-form" onSubmit={handleAddPasskey}>
            <input
              class="input"
              type="text"
              placeholder="Passkey name"
              aria-label="New passkey name"
              value={passkeyName}
              onInput={(e) => setPasskeyName(e.currentTarget.value)}
              required
            />
            <button type="submit" class="btn" disabled={busy}>
              Add passkey
            </button>
          </form>
        </section>

        <section class="settings-section">
          <h2>Agent tokens</h2>
          {tokens.map((tok) => (
            <div class="settings-row" key={tok.id}>
              <div>
                <div>
                  {tok.name}{" "}
                  <span class="settings-row-meta">
                    · {tok.scope === "write" ? "read & write" : "read-only"}
                    {tok.revokedAt ? " · revoked" : ""}
                  </span>
                </div>
                <div class="settings-row-meta">Last used {formatDate(tok.lastUsedAt)}</div>
              </div>
              {!tok.revokedAt && (
                <button
                  type="button"
                  class="btn danger"
                  onClick={() => void handleRevokeToken(tok.id)}
                >
                  Revoke
                </button>
              )}
            </div>
          ))}
          <form class="inline-form" onSubmit={handleCreateToken}>
            <input
              class="input"
              type="text"
              placeholder="Token name"
              aria-label="Token name"
              value={tokenName}
              onInput={(e) => setTokenName(e.currentTarget.value)}
              required
            />
            <select
              class="select"
              aria-label="Token scope"
              value={tokenScope}
              onChange={(e) => setTokenScope(e.currentTarget.value as Scope)}
            >
              <option value="read">Read-only</option>
              <option value="write">Read &amp; write</option>
            </select>
            <button type="submit" class="btn primary" disabled={busy}>
              Create
            </button>
          </form>
          {newTokenPlain && (
            <div class="token-reveal" role="status">
              <div>Copy this token now — it will not be shown again.</div>
              <code class="token-code">{newTokenPlain}</code>
              <button type="button" class="btn" onClick={() => void handleCopy()}>
                {copied ? "Copied" : "Copy token"}
              </button>
            </div>
          )}
        </section>

        <section class="settings-section">
          <h2>Export</h2>
          <a class="btn" href="/api/export" download="apunte-export.zip">
            Download all notes (.zip)
          </a>
        </section>

        <section class="settings-section">
          <h2>Account</h2>
          <button type="button" class="btn danger" onClick={() => void handleSignOut()}>
            Sign out
          </button>
        </section>
      </div>
    </main>
  );
}
