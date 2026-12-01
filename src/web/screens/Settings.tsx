import type { PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { useEffect, useRef, useState } from "preact/hooks";
import type { Scope, TokenInfo } from "../../server/types.js";
import { ApiError, api, errorCode, errorText, type Invite, type MeAccount } from "../api.js";
import { useBusyGuard } from "../busy.js";
import { clearCache } from "../cache.js";
import { clearAllDrafts } from "../drafts.js";
import { IconBack, IconChevron, IconDownload, IconPlus } from "../icons.js";
import { install, installWay } from "../install.js";
import {
  clearLockSession,
  lockMeta,
  lockNow,
  lockUnlocked,
  refreshLockState,
} from "../lock-session.js";
import { addPasskey } from "../passkey.js";
import { navigate } from "../router.js";
import { setTextSize, type TextSize, textSize } from "../text-size.js";
import { RenewBanner } from "./List.js";

type LockDialogsModule = typeof import("./LockDialogs.js");
type LockModal = null | "setup" | "unlock" | "password" | "recovery" | "passkey" | "reset";

interface SettingsProps {
  /** The Advanced page: agent tokens and how agents reach the notes. */
  advanced?: boolean;
  /** The hosted account; absent when self-hosting, which hides everything hosted. */
  account?: MeAccount;
  onSignedOut: () => void;
  onLockReset?: () => void;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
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

export function Settings({ advanced, account, onSignedOut, onLockReset }: SettingsProps) {
  const paid = account?.plan === "paid";
  const lapsed = account?.state === "lapsed";
  const invited = account?.plan === "invited";
  const deleteDialogRef = useRef<HTMLDialogElement>(null);
  const [passkeys, setPasskeys] = useState<PasskeyItem[]>([]);
  const [tokens, setTokens] = useState<TokenInfo[]>([]);
  const [addingPasskey, setAddingPasskey] = useState(false);
  const [addingToken, setAddingToken] = useState(false);
  const [passkeyName, setPasskeyName] = useState("");
  const [tokenName, setTokenName] = useState("");
  const [tokenScope, setTokenScope] = useState<Scope>("read");
  const [newTokenPlain, setNewTokenPlain] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState<{ done: number; total: number } | null>(null);
  const [exportNote, setExportNote] = useState<string | null>(null);
  const [includeLockedPlaintext, setIncludeLockedPlaintext] = useState(false);
  const [lockModal, setLockModal] = useState<LockModal>(null);
  const [lockUi, setLockUi] = useState<LockDialogsModule | null>(null);
  const [lockNotice, setLockNotice] = useState<string | null>(null);
  useBusyGuard(exporting !== null);

  function openLockModal(next: Exclude<LockModal, null>) {
    setError(null);
    setLockNotice(null);
    setLockModal(next);
    if (!lockUi) {
      void import("./LockDialogs.js").then((m) => setLockUi(m));
    }
  }

  async function refresh() {
    const [pks, toks] = await Promise.all([
      api.listPasskeys(),
      api.listTokens(),
      refreshLockState(),
    ]);
    setPasskeys(pks);
    setTokens(toks);
  }

  useEffect(() => {
    void refresh().catch(() => setError("Could not load settings."));
  }, []);

  // A new token is shown once: leaving the page that shows it hides it.
  useEffect(() => {
    if (advanced === undefined) return;
    setNewTokenPlain(null);
    setAddingToken(false);
    setError(null);
  }, [advanced]);

  async function handleAddPasskey(e: Event) {
    e.preventDefault();
    const trimmed = passkeyName.trim();
    if (!trimmed) return;
    setError(null);
    setBusy(true);
    try {
      await addPasskey(trimmed);
      setPasskeyName("");
      setAddingPasskey(false);
      await refresh();
    } catch (err) {
      setError(
        errorText(err, "") || (err instanceof Error ? err.message : "Could not add passkey."),
      );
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
      setAddingToken(false);
      await refresh();
    } catch (err) {
      setError(errorText(err, "Could not create token."));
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
      await clearLockSession({ broadcast: true });
      await clearCache();
      clearAllDrafts();
      onSignedOut();
    } catch {
      setError("Could not sign out. Check your connection and try again.");
    }
  }

  async function handleRemoveLockWrap(id: string) {
    setError(null);
    setLockNotice(null);
    try {
      await api.deleteLockWrap(id);
      await refreshLockState();
    } catch (err) {
      setError(errorText(err, "Could not remove passkey unlock."));
    }
  }

  async function handleExport() {
    if (exporting) return;
    setError(null);
    setExportNote(null);
    setExporting({ done: 0, total: 0 });
    try {
      const { downloadExport } = await import("../export/run.js");
      const { skipped } = await downloadExport(setExporting, {
        includeLockedPlaintext: lockUnlocked.value && includeLockedPlaintext,
      });
      if (skipped > 0) {
        setExportNote(
          skipped === 1
            ? "1 file couldn't be downloaded."
            : `${skipped} files couldn't be downloaded.`,
        );
      }
    } catch {
      setError("Could not download your notes. Check your connection and try again.");
    } finally {
      setExporting(null);
    }
  }

  async function handleBilling() {
    setError(null);
    try {
      const { url } = await api.portal();
      window.location.assign(url);
    } catch (err) {
      setError(errorText(err, "Could not open billing. Try again."));
    }
  }

  async function handleDeleteAccount() {
    const dialog = deleteDialogRef.current;
    if (!dialog) return;
    const choice = dialog.returnValue;
    dialog.returnValue = "";
    if (choice !== "delete" || busy) return;
    setError(null);
    setBusy(true);
    try {
      const { challengeId, options } = await api.loginOptions();
      const { startAuthentication } = await import("@simplewebauthn/browser");
      const response = await startAuthentication({
        optionsJSON: options as PublicKeyCredentialRequestOptionsJSON,
      });
      await api.deleteAccount({ challengeId, response });
      await clearLockSession({ broadcast: true, clearHint: true });
      await clearCache();
      clearAllDrafts();
      onSignedOut();
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401
          ? "Passkey was not recognized."
          : errorText(err, "Could not delete the account. Try again."),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <main class="pane-detail">
      <header class="topbar topbar-settings">
        <button
          type="button"
          class="icon-btn"
          aria-label={advanced ? "Back to settings" : "Back to notes"}
          onClick={() => navigate(advanced ? "/settings" : "/")}
        >
          <IconBack />
        </button>
        <span class="topbar-title">{advanced ? "Advanced" : "Settings"}</span>
      </header>

      <div class="settings-screen">
        {error && (
          <p class="error-text" role="alert" style={{ marginBottom: "18px" }}>
            {error}
          </p>
        )}

        {!advanced && (
          <>
            <section class="settings-group" aria-labelledby="sec-display">
              <h2 id="sec-display" class="settings-group-label">
                Display
              </h2>
              <div class="settings-card">
                <div class="settings-text-size">
                  <div class="settings-row-title" id="text-size-label">
                    Text size
                  </div>
                  <fieldset class="segmented segmented-3" aria-labelledby="text-size-label">
                    {(
                      [
                        { id: "default", label: "Default" },
                        { id: "large", label: "Large" },
                        { id: "xlarge", label: "Extra large" },
                      ] as { id: TextSize; label: string }[]
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        class="segmented-btn"
                        aria-pressed={textSize.value === opt.id}
                        onClick={() => setTextSize(opt.id)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </fieldset>
                  <p class="settings-size-sample">
                    Notes and menus scale together with your device’s text size.
                  </p>
                </div>
              </div>
            </section>

            <section class="settings-group" aria-labelledby="sec-passkeys">
              <h2 id="sec-passkeys" class="settings-group-label">
                Passkeys
              </h2>
              <div class="settings-card">
                {passkeys.map((pk) => (
                  <div class="settings-row" key={pk.id}>
                    <div>
                      <div class="settings-row-title">{pk.name}</div>
                      <div class="settings-row-meta">Added {formatDate(pk.createdAt)}</div>
                    </div>
                    <button
                      type="button"
                      class="btn text-danger"
                      disabled={passkeys.length <= 1}
                      onClick={() => void handleRemovePasskey(pk.id)}
                    >
                      Remove
                    </button>
                  </div>
                ))}
                {addingPasskey ? (
                  <form class="settings-form" onSubmit={handleAddPasskey}>
                    <input
                      class="input"
                      type="text"
                      placeholder="Passkey name"
                      aria-label="New passkey name"
                      value={passkeyName}
                      onInput={(e) => setPasskeyName(e.currentTarget.value)}
                      required
                    />
                    <div class="settings-form-actions">
                      <button
                        type="button"
                        class="btn ghost"
                        onClick={() => {
                          setAddingPasskey(false);
                          setPasskeyName("");
                        }}
                      >
                        Cancel
                      </button>
                      <button type="submit" class="btn primary" disabled={busy}>
                        {busy ? "Adding…" : "Add passkey"}
                      </button>
                    </div>
                  </form>
                ) : (
                  <button
                    type="button"
                    class="settings-action-row"
                    onClick={() => setAddingPasskey(true)}
                  >
                    <span>Add passkey</span>
                    <IconPlus size={18} />
                  </button>
                )}
              </div>
            </section>

            <section class="settings-group" aria-labelledby="sec-locked">
              <h2 id="sec-locked" class="settings-group-label">
                Locked notes
              </h2>
              <div class="settings-card">
                {lockNotice && (
                  <div class="settings-row">
                    <div class="settings-row-meta" role="status">
                      {lockNotice}
                    </div>
                  </div>
                )}
                {lockMeta.value?.kid ? (
                  <>
                    <div class="settings-row">
                      <div>
                        <div class="settings-row-title">
                          {lockUnlocked.value ? "Unlocked" : "Locked"}
                        </div>
                        <div class="settings-row-meta">
                          {lockMeta.value.lockedCount === 0
                            ? "No locked notes yet"
                            : lockMeta.value.lockedCount === 1
                              ? "1 locked note"
                              : `${lockMeta.value.lockedCount} locked notes`}
                        </div>
                      </div>
                      {lockUnlocked.value ? (
                        <button
                          type="button"
                          class="btn"
                          onClick={() => void lockNow({ broadcast: true })}
                        >
                          Lock now
                        </button>
                      ) : (
                        <button
                          type="button"
                          class="btn primary"
                          onClick={() => openLockModal("unlock")}
                        >
                          Unlock
                        </button>
                      )}
                    </div>
                    {lockMeta.value.wraps
                      .filter((w) => w.kind === "passkey")
                      .map((w) => {
                        const matched = passkeys.find((pk) => pk.id === w.credentialId);
                        return (
                          <div class="settings-row" key={w.id}>
                            <div>
                              <div class="settings-row-title">
                                {matched ? matched.name : "Passkey"} · unlock
                              </div>
                              <div class="settings-row-meta">Added {formatDate(w.createdAt)}</div>
                            </div>
                            <button
                              type="button"
                              class="btn text-danger"
                              onClick={() => void handleRemoveLockWrap(w.id)}
                            >
                              Remove
                            </button>
                          </div>
                        );
                      })}
                    {passkeys.length > 0 && (
                      <button
                        type="button"
                        class="settings-action-row"
                        onClick={() => openLockModal("passkey")}
                      >
                        <span>Add passkey unlock</span>
                        <IconPlus size={18} />
                      </button>
                    )}
                    {!lapsed && (
                      <>
                        <button
                          type="button"
                          class="settings-action-row"
                          onClick={() => openLockModal("password")}
                        >
                          <span>Change lock password</span>
                        </button>
                        <button
                          type="button"
                          class="settings-action-row"
                          onClick={() => openLockModal("recovery")}
                        >
                          <span>Regenerate recovery code</span>
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      class="settings-action-row danger"
                      onClick={() => openLockModal("reset")}
                    >
                      <span>Reset locked notes</span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    class="settings-action-row"
                    disabled={lapsed}
                    onClick={() => openLockModal("setup")}
                  >
                    <span>Set up locked notes</span>
                  </button>
                )}
              </div>
            </section>
          </>
        )}

        {advanced && (
          <section class="settings-group" aria-labelledby="sec-tokens">
            <h2 id="sec-tokens" class="settings-group-label">
              Agent tokens
            </h2>
            <div class="settings-card">
              {tokens.map((tok) => (
                <div class="settings-row" key={tok.id}>
                  <div>
                    <div class="settings-row-title">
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
                      class="btn text-danger"
                      onClick={() => void handleRevokeToken(tok.id)}
                    >
                      Revoke
                    </button>
                  )}
                </div>
              ))}
              {newTokenPlain && (
                <div class="token-reveal" role="status">
                  <div>Copy this token now — it won’t be shown again.</div>
                  <code class="token-code">{newTokenPlain}</code>
                  <button type="button" class="btn primary" onClick={() => void handleCopy()}>
                    {copied ? "Copied" : "Copy token"}
                  </button>
                </div>
              )}
              {addingToken ? (
                <form class="settings-form" onSubmit={handleCreateToken}>
                  <input
                    class="input"
                    type="text"
                    placeholder="Token name"
                    aria-label="Token name"
                    value={tokenName}
                    onInput={(e) => setTokenName(e.currentTarget.value)}
                    required
                  />
                  <fieldset class="segmented" aria-label="Token scope">
                    <button
                      type="button"
                      class="segmented-btn"
                      aria-pressed={tokenScope === "read"}
                      onClick={() => setTokenScope("read")}
                    >
                      Read-only
                    </button>
                    <button
                      type="button"
                      class="segmented-btn"
                      aria-pressed={tokenScope === "write"}
                      onClick={() => setTokenScope("write")}
                    >
                      Read &amp; write
                    </button>
                  </fieldset>
                  <div class="settings-form-actions">
                    <button
                      type="button"
                      class="btn ghost"
                      onClick={() => {
                        setAddingToken(false);
                        setTokenName("");
                      }}
                    >
                      Cancel
                    </button>
                    <button type="submit" class="btn primary" disabled={busy}>
                      {busy ? "Creating…" : "Create token"}
                    </button>
                  </div>
                </form>
              ) : (
                <button
                  type="button"
                  class="settings-action-row"
                  onClick={() => setAddingToken(true)}
                >
                  <span>Create agent token</span>
                  <IconPlus size={18} />
                </button>
              )}
            </div>
            <p class="settings-note">
              An agent uses a token with the API at {location.origin}/api or the MCP server at{" "}
              {location.origin}/mcp.
            </p>
          </section>
        )}

        {!advanced && (
          <>
            {account && account.state !== "active" && (
              <RenewBanner
                text={
                  account.state === "grace" && account.paidUntil
                    ? `Your plan ended on ${formatDate(account.paidUntil)}. Renew to keep writing.`
                    : undefined
                }
              />
            )}

            {account && (
              <section class="settings-group" aria-labelledby="sec-hosted">
                <h2 id="sec-hosted" class="settings-group-label">
                  Account
                </h2>
                <div class="settings-card">
                  {account.email && (
                    <div class="settings-row">
                      <div class="settings-row-title settings-row-email">{account.email}</div>
                    </div>
                  )}
                  <div class="settings-row">
                    <div class="settings-row-title">Storage</div>
                    <div class="settings-row-meta">
                      {formatBytes(account.bytesUsed)}
                      {paid || invited ? " of 1 GB" : ""}
                    </div>
                  </div>
                  {invited && (
                    <div class="settings-row">
                      <div class="settings-row-title">Plan</div>
                      <div class="settings-row-meta">Free, by invitation</div>
                    </div>
                  )}
                  {(paid || invited) && (
                    <>
                      {paid && (
                        <button
                          type="button"
                          class="settings-action-row"
                          onClick={() => void handleBilling()}
                        >
                          <span>Manage billing</span>
                        </button>
                      )}
                      <button
                        type="button"
                        class="settings-action-row danger"
                        disabled={busy}
                        onClick={() => deleteDialogRef.current?.showModal()}
                      >
                        <span>Delete account</span>
                      </button>
                    </>
                  )}
                </div>
              </section>
            )}

            {account?.plan === "owner" && <InvitesSection />}

            <InstallSection />

            <section class="settings-group" aria-labelledby="sec-data">
              <h2 id="sec-data" class="settings-group-label">
                Your notes
              </h2>
              <div class="settings-card">
                <button
                  type="button"
                  class="settings-action-row"
                  onClick={() => navigate("/import")}
                >
                  <span>Import notes</span>
                </button>
                <button
                  type="button"
                  class="settings-action-row"
                  disabled={exporting !== null}
                  aria-busy={exporting !== null}
                  onClick={() => void handleExport()}
                >
                  <span>
                    {exporting === null
                      ? "Download all notes (.zip)"
                      : exporting.total > 0
                        ? `Preparing… ${exporting.done} of ${exporting.total}`
                        : "Preparing…"}
                  </span>
                  <IconDownload />
                </button>
                {lockUnlocked.value && (lockMeta.value?.lockedCount ?? 0) > 0 && (
                  <label class="settings-row lock-export-opt">
                    <input
                      type="checkbox"
                      checked={includeLockedPlaintext}
                      onChange={(e) => setIncludeLockedPlaintext(e.currentTarget.checked)}
                    />
                    <span>Include locked notes as plain text</span>
                  </label>
                )}
                {exportNote && (
                  <div class="settings-row">
                    <div class="settings-row-meta">{exportNote}</div>
                  </div>
                )}
              </div>
            </section>

            <section class="settings-group">
              <div class="settings-card">
                <button
                  type="button"
                  class="settings-action-row"
                  onClick={() => navigate("/settings/advanced")}
                >
                  <span>Advanced</span>
                  <IconChevron size={18} class="settings-chevron" />
                </button>
              </div>
            </section>

            <section class="settings-group" aria-labelledby={account ? undefined : "sec-account"}>
              {!account && (
                <h2 id="sec-account" class="settings-group-label">
                  Account
                </h2>
              )}
              <div class="settings-card">
                <button
                  type="button"
                  class="settings-action-row danger"
                  onClick={() => void handleSignOut()}
                >
                  <span>Sign out</span>
                </button>
              </div>
            </section>
          </>
        )}
      </div>

      {(paid || invited) && (
        <dialog
          ref={deleteDialogRef}
          aria-labelledby="delete-account-title"
          onClose={() => void handleDeleteAccount()}
        >
          <h1 id="delete-account-title" class="dialog-title">
            Delete account
          </h1>
          <p class="dialog-body">
            {paid
              ? "Delete your account and all notes? Your subscription is cancelled at once, with no refund, and this cannot be undone."
              : "Delete your account and all notes? This cannot be undone."}
          </p>
          <form method="dialog" class="dialog-actions">
            <button type="submit" value="cancel" class="btn" autofocus>
              Cancel
            </button>
            <button type="submit" value="delete" class="btn danger-solid">
              Delete account
            </button>
          </form>
        </dialog>
      )}
      {lockUi && lockModal === "setup" && (
        <lockUi.LockSetupDialog
          onDone={() => {
            setLockModal(null);
            setLockNotice("Locked notes are ready.");
          }}
          onCancel={() => setLockModal(null)}
          onAlreadySetup={() => setLockModal("unlock")}
        />
      )}
      {lockUi && lockModal === "unlock" && (
        <lockUi.UnlockDialog
          onUnlocked={() => setLockModal(null)}
          onCancel={() => setLockModal(null)}
        />
      )}
      {lockUi &&
        (lockModal === "password" || lockModal === "recovery" || lockModal === "passkey") && (
          <lockUi.ReauthWrapDialog
            action={lockModal}
            onDone={() => {
              setLockModal(null);
              setLockNotice(
                lockModal === "password"
                  ? "Lock password updated."
                  : lockModal === "recovery"
                    ? "Recovery code replaced."
                    : "Passkey unlock enabled.",
              );
            }}
            onCancel={() => setLockModal(null)}
          />
        )}
      {lockUi && lockModal === "reset" && (
        <lockUi.ResetLockDialog
          lockedCount={lockMeta.value?.lockedCount ?? 0}
          onDone={() => {
            setLockModal(null);
            setLockNotice("Locked notes were reset.");
            onLockReset?.();
          }}
          onCancel={() => setLockModal(null)}
        />
      )}
    </main>
  );
}

const INSTALL_STEPS: Record<string, string> = {
  ios: "Tap Share, then Add to Home Screen.",
  "mac-safari": "In Safari, choose File, then Add to Dock.",
};

/** Install Apunte as an app. Hidden once it is one, or where the browser can't. */
function InstallSection() {
  const way = installWay();
  if (way === "installed" || way === "none") return null;
  return (
    <section class="settings-group" aria-labelledby="sec-app">
      <h2 id="sec-app" class="settings-group-label">
        App
      </h2>
      <div class="settings-card">
        {way === "prompt" ? (
          <button type="button" class="settings-action-row" onClick={() => void install()}>
            <span>Install Apunte</span>
          </button>
        ) : (
          <div class="settings-row">
            <div>
              <div class="settings-row-title">Install Apunte</div>
              <div class="settings-row-meta">{INSTALL_STEPS[way]}</div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

/** The owner gives free accounts to family and friends. Only the owner sees this. */
function InvitesSection() {
  const [invites, setInvites] = useState<Invite[] | null>(null);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);

  useEffect(() => {
    api.listInvites().then(
      ({ invites }) => setInvites(invites),
      () => setInvites([]),
    );
  }, []);

  async function handleInvite(e: Event) {
    e.preventDefault();
    const address = email.trim();
    if (!address) return;
    setBusy(true);
    setMessage(null);
    try {
      const created = await api.invite(address);
      setInvites((list) => [created, ...(list ?? [])]);
      setEmail("");
      setMessage({ error: false, text: `Invitation sent to ${created.email ?? address}.` });
    } catch (err) {
      const code = errorCode(err);
      setMessage({
        error: true,
        text:
          code === "email_taken"
            ? "That email already has an account."
            : code === "invalid_email"
              ? "Enter a valid email address."
              : errorText(err, "Could not send the invitation. Try again."),
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleEnd(invite: Invite) {
    const who = invite.email ?? "this person";
    const ok = window.confirm(
      invite.joined
        ? `End free access for ${who}? Their notes stay readable and exportable; to keep writing they would need a plan.`
        : `Cancel the invitation for ${who}?`,
    );
    if (!ok) return;
    try {
      await api.endInvite(invite.id);
      setInvites((list) => (list ?? []).filter((i) => i.id !== invite.id));
    } catch (err) {
      setMessage({
        error: true,
        text: errorText(err, "Could not change the invitation. Try again."),
      });
    }
  }

  return (
    <section class="settings-group" aria-labelledby="sec-invites">
      <h2 id="sec-invites" class="settings-group-label">
        Free accounts
      </h2>
      <div class="settings-card">
        <form class="settings-form" onSubmit={(e) => void handleInvite(e)}>
          <input
            class="input"
            type="email"
            autoComplete="off"
            placeholder="Email address"
            aria-label="Email address to invite"
            value={email}
            onInput={(e) => setEmail(e.currentTarget.value)}
          />
          <div class="settings-form-actions">
            <button type="submit" class="btn primary" disabled={busy || !email.trim()}>
              {busy ? "Sending…" : "Invite"}
            </button>
          </div>
          <p class="settings-row-meta">They get a free account and an email to set it up.</p>
        </form>
        {(invites ?? []).map((invite) => (
          <div class="settings-row" key={invite.id}>
            <div>
              <div class="settings-row-title settings-row-email">{invite.email}</div>
              <div class="settings-row-meta">
                {invite.joined ? "Joined" : "Invited, not joined yet"}
              </div>
            </div>
            <button
              type="button"
              class="btn ghost danger-text"
              onClick={() => void handleEnd(invite)}
            >
              {invite.joined ? "End" : "Cancel"}
            </button>
          </div>
        ))}
      </div>
      {message && (
        <p
          class={message.error ? "error-text" : "settings-note"}
          role={message.error ? "alert" : "status"}
        >
          {message.text}
        </p>
      )}
    </section>
  );
}
