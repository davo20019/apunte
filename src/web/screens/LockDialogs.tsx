import { useEffect, useRef, useState } from "preact/hooks";
import {
  hasAttachmentLinks,
  type LockStateResponse,
  MIN_LOCK_PASSWORD_LEN,
} from "../../shared/lock.js";
import { deriveTitle, MAX_TITLE_LEN, validateLockedTitle } from "../../shared/title.js";
import { ApiError, api, errorCode, errorText } from "../api.js";
import { clearCache } from "../cache.js";
import { IconLock } from "../icons.js";
import {
  createPasskeyWrap,
  createPasswordWrap,
  createRecoveryWrap,
  evaluatePasskeyPrf,
  exportRawLockKey,
  fromBase64,
  generateLockKey,
  generatePrfSalt,
  generateRecoveryCode,
  importNonExtractableLockKey,
  lastRecoveryGroup,
  normalizeRecoveryCode,
  unwrapWithPasskey,
  unwrapWithPassword,
  unwrapWithRecovery,
} from "../lock-crypto.js";
import {
  clearLockSession,
  hasMatchingLocalPasskey,
  lockMeta,
  refreshLockState,
  setLocalPasskeyHint,
  setUnlockedKey,
} from "../lock-session.js";

// Lazy-loaded lock UI: setup sheet, inline unlock panel, unlock modal, lock/remove-lock
// confirmations, re-auth wrap manager (password/recovery/passkey), and destructive reset.

function normalizeGroup(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replaceAll("O", "0")
    .replaceAll("I", "1")
    .replaceAll("L", "1");
}

function downloadRecoveryFile(code: string): void {
  const text = [
    "Apunte locked notes recovery code",
    "=================================",
    "",
    code,
    "",
    "Keep this somewhere safe. Anyone with this code and access to your",
    "account can unlock your locked notes. Apunte cannot recover it for you.",
    "",
  ].join("\n");
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "apunte-recovery-code.txt";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 40_000);
}

/** Enrolls a passkey PRF wrap for an existing raw LK if this device's passkey supports PRF. */
async function tryEnrollPasskeyPrf(): Promise<{
  credentialId: string;
  salt: Uint8Array;
  prfOutput: Uint8Array;
} | null> {
  const passkeys = await api.listPasskeys();
  if (passkeys.length === 0) return null;
  const salt = generatePrfSalt();
  const saltsByCred: Record<string, Uint8Array> = {};
  for (const pk of passkeys) saltsByCred[pk.id] = salt;
  const prf = await evaluatePasskeyPrf(saltsByCred);
  if (!prf) return null;
  return { credentialId: prf.credentialId, salt, prfOutput: prf.prfOutput };
}

/** Unwraps LK with passkey PRF across all passkey wraps on the account. */
async function unwrapViaPasskey(
  meta: LockStateResponse,
  opts?: { extractable?: boolean },
): Promise<{ key: CryptoKey; credentialId: string } | null> {
  const passkeyWraps = meta.wraps.filter((w) => w.kind === "passkey" && w.credentialId);
  if (passkeyWraps.length === 0) return null;
  const saltsByCred: Record<string, Uint8Array> = {};
  for (const w of passkeyWraps) {
    if (w.credentialId) saltsByCred[w.credentialId] = fromBase64(w.salt);
  }
  const prf = await evaluatePasskeyPrf(saltsByCred);
  if (!prf) return null;
  const matched = passkeyWraps.find((w) => w.credentialId === prf.credentialId);
  if (!matched) return null;
  const key = await unwrapWithPasskey(matched, meta.userId, prf.prfOutput, opts);
  return { key, credentialId: prf.credentialId };
}

function wrapsOf(state: LockStateResponse, kind: "passkey" | "password" | "recovery"): string {
  return JSON.stringify([
    state.kid,
    state.wraps.filter((w) => w.kind === kind).map((w) => [w.id, w.salt, w.wrapped]),
  ]);
}

/**
 * Unwraps with the cached lock state, and once more with fresh state when that fails and the
 * wraps changed: a password changed or a passkey added on another device since this loaded.
 * `attempt` returns null for "no key" (e.g. no matching passkey) and throws on a wrong secret.
 */
async function unwrapWithRetry<T>(
  cached: LockStateResponse | null,
  kind: "passkey" | "password" | "recovery",
  attempt: (state: LockStateResponse) => Promise<T | null>,
): Promise<{ value: T | null; state: LockStateResponse | null }> {
  const state = cached?.kid ? cached : await refreshLockState();
  if (!state?.kid) return { value: null, state };
  let failure: unknown = null;
  try {
    const value = await attempt(state);
    if (value !== null) return { value, state };
  } catch (err) {
    failure = err;
  }
  const fresh = await refreshLockState();
  if (!fresh?.kid || wrapsOf(fresh, kind) === wrapsOf(state, kind)) {
    if (failure !== null) throw failure;
    return { value: null, state };
  }
  return { value: await attempt(fresh), state: fresh };
}

// ---------------------------------------------------------------------------
// 1. Setup dialog (Settings -> Locked notes, or triggered by first Lock note)
// ---------------------------------------------------------------------------

export interface LockSetupDialogProps {
  onDone: () => void;
  onCancel: () => void;
  onAlreadySetup?: () => void;
}

export function LockSetupDialog({ onDone, onCancel, onAlreadySetup }: LockSetupDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const draftRef = useRef<{
    raw: Uint8Array;
    key: CryptoKey;
    kid: string;
    code: string;
  } | null>(null);

  const [step, setStep] = useState<"creds" | "recovery" | "race">("creds");
  const [password, setPassword] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [hasPasskeys, setHasPasskeys] = useState(false);
  const [passkeyPrf, setPasskeyPrf] = useState<{
    credentialId: string;
    salt: Uint8Array;
    prfOutput: Uint8Array;
  } | null>(null);
  const [passkeyNote, setPasskeyNote] = useState<string | null>(null);
  const [recoveryCode, setRecoveryCode] = useState("");
  const [confirmGroup, setConfirmGroup] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    let cancelled = false;
    void (async () => {
      const [generated, passkeys] = await Promise.all([
        generateLockKey(),
        api.listPasskeys().catch(() => []),
      ]);
      if (cancelled) return;
      const code = generateRecoveryCode();
      draftRef.current = { ...generated, code };
      setRecoveryCode(code);
      setHasPasskeys(passkeys.length > 0);
    })();
    return () => {
      cancelled = true;
      draftRef.current = null;
    };
  }, []);

  async function handleEnablePasskey() {
    setError(null);
    setPasskeyNote(null);
    setBusy(true);
    try {
      const res = await tryEnrollPasskeyPrf();
      if (res) {
        setPasskeyPrf(res);
        setPasskeyNote("Passkey unlock ready for this device.");
      } else {
        setPasskeyNote(
          "Passkey unlock isn’t available on this device. Your lock password and recovery code will work everywhere.",
        );
      }
    } catch {
      setPasskeyNote(
        "Passkey prompt was cancelled or isn’t supported here. You can still continue with your lock password.",
      );
    } finally {
      setBusy(false);
    }
  }

  function handleContinueToRecovery(e: Event) {
    e.preventDefault();
    setError(null);
    if (password.length < MIN_LOCK_PASSWORD_LEN) {
      setError(`Lock password must be at least ${MIN_LOCK_PASSWORD_LEN} characters.`);
      return;
    }
    if (password !== confirmPw) {
      setError("Passwords do not match.");
      return;
    }
    setStep("recovery");
  }

  async function handleCopyCode() {
    if (!recoveryCode) return;
    try {
      await navigator.clipboard.writeText(recoveryCode);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  const expectedLastGroup = recoveryCode ? lastRecoveryGroup(recoveryCode) : "";
  const groupMatches =
    expectedLastGroup.length === 4 && normalizeGroup(confirmGroup) === expectedLastGroup;

  async function handleCommit(e: Event) {
    e.preventDefault();
    if (!groupMatches || busy) return;
    const draft = draftRef.current;
    if (!draft) return;
    setError(null);
    setBusy(true);
    try {
      const state = lockMeta.value ?? (await refreshLockState());
      const userId = state?.userId;
      if (!userId) throw new Error("Could not load account state.");

      const [pwWrap, recWrap] = await Promise.all([
        createPasswordWrap({ rawLk: draft.raw, userId, kid: draft.kid, password }),
        createRecoveryWrap({ rawLk: draft.raw, userId, kid: draft.kid, code: draft.code }),
      ]);
      const wraps: Array<{
        id: string;
        kind: "passkey" | "password" | "recovery";
        credentialId?: string | null;
        salt: string;
        params?: Record<string, unknown> | null;
        wrapped: string;
      }> = [pwWrap, recWrap];

      if (passkeyPrf) {
        const pkWrap = await createPasskeyWrap({
          rawLk: draft.raw,
          userId,
          kid: draft.kid,
          credentialId: passkeyPrf.credentialId,
          salt: passkeyPrf.salt,
          prfOutput: passkeyPrf.prfOutput,
        });
        wraps.push(pkWrap);
      }

      const saved = await api.setupLock({ kid: draft.kid, wraps });
      lockMeta.value = saved;
      setUnlockedKey(draft.key, draft.kid, saved.userId);
      if (passkeyPrf) setLocalPasskeyHint(passkeyPrf.credentialId);
      draftRef.current = null;
      dialogRef.current?.close("done");
      onDone();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && errorCode(err) === "already_setup") {
        const state = await refreshLockState();
        if (state?.kid === draft.kid) {
          // An earlier try went through and only its response was lost: this is our setup.
          setUnlockedKey(draft.key, draft.kid, state.userId);
          if (passkeyPrf && state.wraps.some((w) => w.credentialId === passkeyPrf.credentialId)) {
            setLocalPasskeyHint(passkeyPrf.credentialId);
          }
          draftRef.current = null;
          dialogRef.current?.close("done");
          onDone();
          return;
        }
        draftRef.current = null;
        setStep("race");
      } else {
        setError(errorText(err, "Could not finish setup. Check your connection and try again."));
      }
    } finally {
      setBusy(false);
    }
  }

  function handleDialogClose() {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const rv = dialog.returnValue;
    dialog.returnValue = "";
    if (rv !== "done") {
      draftRef.current = null;
      onCancel();
    }
  }

  return (
    <dialog
      ref={dialogRef}
      class="lock-dialog"
      aria-labelledby="lock-setup-title"
      onClose={handleDialogClose}
    >
      {step === "creds" && (
        <form onSubmit={handleContinueToRecovery}>
          <h1 id="lock-setup-title" class="dialog-title">
            Set up locked notes
          </h1>
          <p class="dialog-body">
            Locked notes are encrypted on your device. Their bodies can’t be searched or read by
            agents, attached files stay unencrypted, and Apunte cannot recover them if you forget
            your password and recovery code.
          </p>
          <div class="field">
            <label for="lock-setup-pw">Lock password (10+ characters)</label>
            <input
              id="lock-setup-pw"
              class="input"
              type="password"
              autocomplete="new-password"
              minLength={MIN_LOCK_PASSWORD_LEN}
              autofocus
              value={password}
              onInput={(e) => setPassword(e.currentTarget.value)}
              required
            />
          </div>
          <div class="field">
            <label for="lock-setup-pw2">Confirm lock password</label>
            <input
              id="lock-setup-pw2"
              class="input"
              type="password"
              autocomplete="new-password"
              minLength={MIN_LOCK_PASSWORD_LEN}
              value={confirmPw}
              onInput={(e) => setConfirmPw(e.currentTarget.value)}
              required
            />
          </div>
          {hasPasskeys && (
            <div class="lock-passkey-row">
              <button
                type="button"
                class="btn"
                disabled={busy || passkeyPrf !== null}
                onClick={() => void handleEnablePasskey()}
              >
                {passkeyPrf ? "Passkey enabled" : "Also unlock with passkey"}
              </button>
              {passkeyNote && <p class="lock-hint">{passkeyNote}</p>}
            </div>
          )}
          {error && (
            <p class="error-text" role="alert">
              {error}
            </p>
          )}
          <div class="dialog-actions">
            <button
              type="button"
              class="btn"
              disabled={busy}
              onClick={() => dialogRef.current?.close("cancel")}
            >
              Cancel
            </button>
            <button type="submit" class="btn primary" disabled={busy || !recoveryCode}>
              Next: Recovery code
            </button>
          </div>
        </form>
      )}

      {step === "recovery" && (
        <form onSubmit={(e) => void handleCommit(e)}>
          <h1 id="lock-setup-title" class="dialog-title">
            Save your recovery code
          </h1>
          <p class="dialog-body">
            This is shown once. Save it somewhere safe — it is the only way back in if you forget
            your lock password.
          </p>
          <div class="recovery-box">
            <code class="recovery-code" data-testid="recovery-code">
              {recoveryCode}
            </code>
            <div class="recovery-actions">
              <button type="button" class="btn" onClick={() => void handleCopyCode()}>
                {copied ? "Copied" : "Copy"}
              </button>
              <button type="button" class="btn" onClick={() => downloadRecoveryFile(recoveryCode)}>
                Download .txt
              </button>
            </div>
          </div>
          <div class="field">
            <label for="lock-confirm-group">Type the last 4 characters to confirm</label>
            <input
              id="lock-confirm-group"
              class="input recovery-input"
              type="text"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck={false}
              maxLength={6}
              placeholder="XXXX"
              autofocus
              value={confirmGroup}
              onInput={(e) => setConfirmGroup(e.currentTarget.value)}
              required
            />
          </div>
          {error && (
            <p class="error-text" role="alert">
              {error}
            </p>
          )}
          <div class="dialog-actions">
            <button
              type="button"
              class="btn"
              disabled={busy}
              onClick={() => {
                setError(null);
                setStep("creds");
              }}
            >
              Back
            </button>
            <button type="submit" class="btn primary" disabled={busy || !groupMatches}>
              {busy ? "Setting up…" : "Finish setup"}
            </button>
          </div>
        </form>
      )}

      {step === "race" && (
        <div>
          <h1 id="lock-setup-title" class="dialog-title">
            Already set up elsewhere
          </h1>
          <p class="dialog-body">
            Locked notes were already set up on another device. Discard the recovery code shown here
            and unlock with your existing password, passkey, or recovery code.
          </p>
          <div class="dialog-actions">
            <button
              type="button"
              class="btn primary"
              autofocus
              onClick={() => {
                dialogRef.current?.close("done");
                if (onAlreadySetup) onAlreadySetup();
                else onCancel();
              }}
            >
              Unlock instead
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}

// ---------------------------------------------------------------------------
// 2. Unlock panel (inline in Editor/Trash, or wrapped in UnlockDialog)
// ---------------------------------------------------------------------------

export interface UnlockPanelProps {
  title?: string;
  onUnlocked?: () => void;
  onCancel?: () => void;
}

export function UnlockPanel({ title, onUnlocked, onCancel }: UnlockPanelProps) {
  const [meta, setMeta] = useState<LockStateResponse | null>(lockMeta.value);
  const [mode, setMode] = useState<"passkey" | "password" | "recovery">(() =>
    hasMatchingLocalPasskey(lockMeta.value) ? "passkey" : "password",
  );
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [enrollOffer, setEnrollOffer] = useState<{
    extractableKey: CryptoKey;
    kid: string;
    userId: string;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!meta?.kid) {
      void refreshLockState().then((s) => {
        if (cancelled || !s) return;
        setMeta(s);
        if (hasMatchingLocalPasskey(s)) setMode("passkey");
      });
    }
    return () => {
      cancelled = true;
    };
  }, [meta]);

  const hasAnyPasskeyWrap = Boolean(meta?.wraps.some((w) => w.kind === "passkey"));

  async function finishWithKey(
    extractableKey: CryptoKey,
    kid: string,
    userId: string,
    offerPasskey: boolean,
  ) {
    if (offerPasskey && !hasMatchingLocalPasskey(meta)) {
      try {
        const pks = await api.listPasskeys();
        if (pks.length > 0) {
          setEnrollOffer({ extractableKey, kid, userId });
          return;
        }
      } catch {
        // Ignore passkey listing errors; proceed to unlock immediately.
      }
    }
    const raw = await exportRawLockKey(extractableKey);
    const nonExtractable = await importNonExtractableLockKey(raw);
    raw.fill(0);
    setUnlockedKey(nonExtractable, kid, userId);
    onUnlocked?.();
  }

  async function handlePasskeyUnlock() {
    setError(null);
    setBusy(true);
    try {
      const { value: res, state } = await unwrapWithRetry(meta, "passkey", (s) =>
        unwrapViaPasskey(s, { extractable: false }),
      );
      if (state) setMeta(state);
      if (!state?.kid) {
        setError("Locked notes are not set up.");
        return;
      }
      if (!res) {
        setError("Passkey unlock isn’t available here. Use your lock password instead.");
        setMode("password");
        return;
      }
      setLocalPasskeyHint(res.credentialId);
      setUnlockedKey(res.key, state.kid, state.userId);
      onUnlocked?.();
    } catch {
      setError("Could not unlock with passkey. Try again or use your lock password.");
    } finally {
      setBusy(false);
    }
  }

  async function handleSecretUnlock(e: Event) {
    e.preventDefault();
    if (mode === "recovery" && !normalizeRecoveryCode(secret)) {
      setError("That recovery code doesn’t look right. Check all 8 groups of 4 characters.");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const kind = mode === "password" ? "password" : "recovery";
      const { value: key, state } = await unwrapWithRetry(meta, kind, (s) => {
        const wrap = s.wraps.find((w) => w.kind === kind);
        if (!wrap) throw new Error("Missing wrap");
        return kind === "password"
          ? unwrapWithPassword(wrap, s.userId, secret, { extractable: true })
          : unwrapWithRecovery(wrap, s.userId, secret, { extractable: true });
      });
      if (state) setMeta(state);
      if (!state?.kid || !key) {
        setError("Locked notes are not set up.");
        return;
      }
      setSecret("");
      await finishWithKey(key, state.kid, state.userId, true);
    } catch {
      setError(
        mode === "password"
          ? "Wrong lock password."
          : "Wrong recovery code. Check for typos and try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleEnrollDecision(enroll: boolean) {
    if (!enrollOffer) return;
    const { extractableKey, kid, userId } = enrollOffer;
    setError(null);
    setBusy(true);
    try {
      const raw = await exportRawLockKey(extractableKey);
      try {
        if (enroll) {
          const prf = await tryEnrollPasskeyPrf();
          if (prf) {
            const pkWrap = await createPasskeyWrap({
              rawLk: raw,
              userId,
              kid,
              credentialId: prf.credentialId,
              salt: prf.salt,
              prfOutput: prf.prfOutput,
            });
            try {
              const updated = await api.addLockWrap({ ...pkWrap, kid });
              lockMeta.value = updated;
              setLocalPasskeyHint(prf.credentialId);
            } catch (err) {
              // If wrap already exists for this synced passkey, just store the local hint.
              if (err instanceof ApiError && err.status === 409) {
                setLocalPasskeyHint(prf.credentialId);
              }
            }
          }
        }
        const nonExtractable = await importNonExtractableLockKey(raw);
        setEnrollOffer(null);
        setUnlockedKey(nonExtractable, kid, userId);
        onUnlocked?.();
      } finally {
        raw.fill(0);
      }
    } catch {
      // Fall back to unlocking without enrolling passkey.
      const raw = await exportRawLockKey(extractableKey);
      const nonExtractable = await importNonExtractableLockKey(raw);
      raw.fill(0);
      setEnrollOffer(null);
      setUnlockedKey(nonExtractable, kid, userId);
      onUnlocked?.();
    } finally {
      setBusy(false);
    }
  }

  if (enrollOffer) {
    return (
      <div class="lock-gate">
        <div class="lock-gate-icon">
          <IconLock size={28} />
        </div>
        <h2 class="lock-gate-title">Unlock with this device’s passkey next time?</h2>
        <p class="lock-gate-sub">
          Skip typing your lock password on this browser when your passkey supports it.
        </p>
        <div class="lock-gate-actions">
          <button
            type="button"
            class="btn primary"
            disabled={busy}
            onClick={() => void handleEnrollDecision(true)}
          >
            {busy ? "Enabling…" : "Use passkey"}
          </button>
          <button
            type="button"
            class="btn"
            disabled={busy}
            onClick={() => void handleEnrollDecision(false)}
          >
            Not now
          </button>
        </div>
      </div>
    );
  }

  return (
    <div class="lock-gate">
      <div class="lock-gate-icon">
        <IconLock size={28} />
      </div>
      {title && <h2 class="lock-gate-title">{title}</h2>}
      <p class="lock-gate-sub">This note is locked.</p>

      {mode === "passkey" ? (
        <div class="lock-gate-form">
          <button
            type="button"
            class="btn primary"
            disabled={busy}
            onClick={() => void handlePasskeyUnlock()}
          >
            {busy ? "Unlocking…" : "Unlock with passkey"}
          </button>
          <div class="lock-gate-links">
            <button
              type="button"
              class="btn ghost"
              onClick={() => {
                setError(null);
                setMode("password");
              }}
            >
              Use lock password
            </button>
            <button
              type="button"
              class="btn ghost"
              onClick={() => {
                setError(null);
                setMode("recovery");
              }}
            >
              Use recovery code
            </button>
            {onCancel && (
              <button type="button" class="btn ghost" onClick={onCancel}>
                Cancel
              </button>
            )}
          </div>
        </div>
      ) : (
        <form class="lock-gate-form" onSubmit={(e) => void handleSecretUnlock(e)}>
          <div class="field">
            <label for="unlock-secret-input">
              {mode === "password" ? "Lock password" : "Recovery code"}
            </label>
            {mode === "password" ? (
              <input
                id="unlock-secret-input"
                class="input"
                type="password"
                autocomplete="current-password"
                spellcheck={false}
                placeholder="Enter lock password"
                autofocus
                value={secret}
                onInput={(e) => setSecret(e.currentTarget.value)}
                required
              />
            ) : (
              <input
                id="unlock-secret-input"
                class="input recovery-input"
                type="text"
                autocomplete="off"
                spellcheck={false}
                placeholder="XXXX-XXXX-…"
                autofocus
                value={secret}
                onInput={(e) => setSecret(e.currentTarget.value)}
                required
              />
            )}
          </div>
          <div class="lock-gate-actions">
            {onCancel && (
              <button type="button" class="btn" disabled={busy} onClick={onCancel}>
                Cancel
              </button>
            )}
            <button type="submit" class="btn primary" disabled={busy || !secret.trim()}>
              {busy ? "Unlocking…" : "Unlock"}
            </button>
          </div>
          <div class="lock-gate-links">
            {hasAnyPasskeyWrap && (
              <button
                type="button"
                class="btn ghost"
                onClick={() => {
                  setError(null);
                  setSecret("");
                  setMode("passkey");
                }}
              >
                Use passkey
              </button>
            )}
            <button
              type="button"
              class="btn ghost"
              onClick={() => {
                setError(null);
                setSecret("");
                setMode(mode === "password" ? "recovery" : "password");
              }}
            >
              {mode === "password" ? "Use recovery code" : "Use lock password"}
            </button>
          </div>
        </form>
      )}

      {error && (
        <p class="error-text" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function UnlockDialog({
  onUnlocked,
  onCancel,
}: {
  onUnlocked: () => void;
  onCancel: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  function handleClose() {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const rv = dialog.returnValue;
    dialog.returnValue = "";
    if (rv !== "unlocked") onCancel();
  }

  return (
    <dialog
      ref={dialogRef}
      class="lock-dialog"
      aria-labelledby="unlock-dialog-title"
      onClose={handleClose}
    >
      <h1 id="unlock-dialog-title" class="dialog-title">
        Unlock locked notes
      </h1>
      <UnlockPanel
        onUnlocked={() => {
          dialogRef.current?.close("unlocked");
          onUnlocked();
        }}
        onCancel={() => dialogRef.current?.close("cancel")}
      />
    </dialog>
  );
}

// ---------------------------------------------------------------------------
// 3. Lock note confirmation (title stays visible + attachment/history warnings)
// ---------------------------------------------------------------------------

export function LockNoteDialog({
  body,
  isExisting,
  onConfirm,
  onCancel,
}: {
  body: string;
  isExisting: boolean;
  onConfirm: (title: string) => void;
  onCancel: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState(() => deriveTitle(body));
  const [error, setError] = useState<string | null>(null);
  const hasAttachments = hasAttachmentLinks(body);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  function handleSubmit(e: Event) {
    e.preventDefault();
    const valid = validateLockedTitle(title);
    if (!valid) {
      setError(`Title must be one line, at most ${MAX_TITLE_LEN} characters.`);
      return;
    }
    dialogRef.current?.close("confirm");
    onConfirm(valid);
  }

  function handleClose() {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const rv = dialog.returnValue;
    dialog.returnValue = "";
    if (rv !== "confirm") onCancel();
  }

  return (
    <dialog
      ref={dialogRef}
      class="lock-dialog"
      aria-labelledby="lock-note-dialog-title"
      onClose={handleClose}
    >
      <form onSubmit={handleSubmit}>
        <h1 id="lock-note-dialog-title" class="dialog-title">
          Lock this note?
        </h1>
        <p class="dialog-body">
          This note’s body will be encrypted on your device. Its body won’t be searchable or
          readable by agents.
        </p>
        <div class="field">
          <label for="lock-visible-title">This title stays visible</label>
          <input
            id="lock-visible-title"
            class="input"
            type="text"
            maxLength={MAX_TITLE_LEN}
            autofocus
            value={title}
            onInput={(e) => {
              setTitle(e.currentTarget.value);
              setError(null);
            }}
          />
        </div>
        {title.trim() !== deriveTitle(body) && (
          <p class="lock-hint">
            This title is added as a new first line. The rest of the note stays as written,
            encrypted.
          </p>
        )}
        {hasAttachments && (
          <p class="lock-warn" role="note">
            Attached files in this note stay unencrypted.
          </p>
        )}
        {isExisting && (
          <p class="lock-hint">
            Earlier unencrypted versions stay in the database’s 30-day restore history and other
            devices’ caches until they next sync.
          </p>
        )}
        {error && (
          <p class="error-text" role="alert">
            {error}
          </p>
        )}
        <div class="dialog-actions">
          <button type="button" class="btn" onClick={() => dialogRef.current?.close("cancel")}>
            Cancel
          </button>
          <button type="submit" class="btn primary">
            Lock note
          </button>
        </div>
      </form>
    </dialog>
  );
}

// ---------------------------------------------------------------------------
// 4. Remove lock confirmation
// ---------------------------------------------------------------------------

export function RemoveLockDialog({
  title,
  onConfirm,
  onCancel,
}: {
  title: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  function handleClose() {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const rv = dialog.returnValue;
    dialog.returnValue = "";
    if (rv === "remove") onConfirm();
    else onCancel();
  }

  return (
    <dialog
      ref={dialogRef}
      class="lock-dialog"
      aria-labelledby="remove-lock-title"
      onClose={handleClose}
    >
      <h1 id="remove-lock-title" class="dialog-title">
        Remove lock from “{title}”?
      </h1>
      <p class="dialog-body">
        This saves the note in plain text on the server so it can be searched and reached by agent
        tokens again.
      </p>
      <form method="dialog" class="dialog-actions">
        <button type="submit" value="cancel" class="btn" autofocus>
          Cancel
        </button>
        <button type="submit" value="remove" class="btn primary">
          Remove lock
        </button>
      </form>
    </dialog>
  );
}

// ---------------------------------------------------------------------------
// 5. Re-auth & wrap management dialog (change password, regenerate recovery, add passkey wrap)
// ---------------------------------------------------------------------------

export function ReauthWrapDialog({
  action,
  onDone,
  onCancel,
}: {
  action: "password" | "recovery" | "passkey";
  onDone: () => void;
  onCancel: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const rawRef = useRef<{ raw: Uint8Array; kid: string; userId: string } | null>(null);

  const [phase, setPhase] = useState<"verify" | "apply">("verify");
  const [verifyMode, setVerifyMode] = useState<"passkey" | "password" | "recovery">(() =>
    hasMatchingLocalPasskey(lockMeta.value) ? "passkey" : "password",
  );
  const [verifySecret, setVerifySecret] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [newCode, setNewCode] = useState("");
  const [confirmGroup, setConfirmGroup] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      rawRef.current?.raw.fill(0);
      rawRef.current = null;
    };
  }, []);

  const meta = lockMeta.value;
  const hasAnyPasskeyWrap = Boolean(meta?.wraps.some((w) => w.kind === "passkey"));

  async function enterApply(extractableKey: CryptoKey, kid: string, userId: string) {
    const raw = await exportRawLockKey(extractableKey);
    rawRef.current = { raw, kid, userId };
    if (action === "recovery") {
      setNewCode(generateRecoveryCode());
      setPhase("apply");
    } else if (action === "password") {
      setPhase("apply");
    } else {
      // Immediately run passkey PRF enrollment.
      await applyPasskeyWrap();
    }
  }

  async function handleVerifyPasskey() {
    setError(null);
    setBusy(true);
    try {
      const { value: res, state } = await unwrapWithRetry(meta, "passkey", (s) =>
        unwrapViaPasskey(s, { extractable: true }),
      );
      if (!state?.kid) return;
      if (!res) {
        setError("Passkey verification isn’t available here. Use your lock password.");
        setVerifyMode("password");
        return;
      }
      await enterApply(res.key, state.kid, state.userId);
    } catch {
      setError("Could not verify with passkey.");
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifySecret(e: Event) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const kind = verifyMode === "password" ? "password" : "recovery";
      const { value: key, state } = await unwrapWithRetry(meta, kind, (s) => {
        const wrap = s.wraps.find((w) => w.kind === kind);
        if (!wrap) throw new Error("Missing wrap");
        return kind === "password"
          ? unwrapWithPassword(wrap, s.userId, verifySecret, { extractable: true })
          : unwrapWithRecovery(wrap, s.userId, verifySecret, { extractable: true });
      });
      if (!state?.kid || !key) return;
      setVerifySecret("");
      await enterApply(key, state.kid, state.userId);
    } catch {
      setError(verifyMode === "password" ? "Wrong lock password." : "Wrong recovery code.");
    } finally {
      setBusy(false);
    }
  }

  async function applyPasskeyWrap() {
    const holder = rawRef.current;
    if (!holder) return;
    setError(null);
    setBusy(true);
    try {
      const prf = await tryEnrollPasskeyPrf();
      if (!prf) {
        setError("This device’s passkey does not support PRF unlock.");
        setPhase("apply");
        return;
      }
      const pkWrap = await createPasskeyWrap({
        rawLk: holder.raw,
        userId: holder.userId,
        kid: holder.kid,
        credentialId: prf.credentialId,
        salt: prf.salt,
        prfOutput: prf.prfOutput,
      });
      const updated = await api.addLockWrap({ ...pkWrap, kid: holder.kid });
      lockMeta.value = updated;
      setLocalPasskeyHint(prf.credentialId);
      holder.raw.fill(0);
      rawRef.current = null;
      dialogRef.current?.close("done");
      onDone();
    } catch (err) {
      setError(errorText(err, "Could not add passkey unlock. Try again."));
      setPhase("apply");
    } finally {
      setBusy(false);
    }
  }

  async function handleSavePassword(e: Event) {
    e.preventDefault();
    const holder = rawRef.current;
    if (!holder || busy) return;
    setError(null);
    if (newPassword.length < MIN_LOCK_PASSWORD_LEN) {
      setError(`Lock password must be at least ${MIN_LOCK_PASSWORD_LEN} characters.`);
      return;
    }
    if (newPassword !== confirmPw) {
      setError("Passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      const pwWrap = await createPasswordWrap({
        rawLk: holder.raw,
        userId: holder.userId,
        kid: holder.kid,
        password: newPassword,
      });
      const updated = await api.replacePasswordWrap({
        id: pwWrap.id,
        kid: holder.kid,
        salt: pwWrap.salt,
        params: pwWrap.params,
        wrapped: pwWrap.wrapped,
      });
      lockMeta.value = updated;
      holder.raw.fill(0);
      rawRef.current = null;
      dialogRef.current?.close("done");
      onDone();
    } catch (err) {
      setError(errorText(err, "Could not update lock password."));
    } finally {
      setBusy(false);
    }
  }

  const expectedGroup = newCode ? lastRecoveryGroup(newCode) : "";
  const recoveryReady =
    expectedGroup.length === 4 && normalizeGroup(confirmGroup) === expectedGroup;

  async function handleSaveRecovery(e: Event) {
    e.preventDefault();
    const holder = rawRef.current;
    if (!holder || !recoveryReady || busy) return;
    setError(null);
    setBusy(true);
    try {
      const recWrap = await createRecoveryWrap({
        rawLk: holder.raw,
        userId: holder.userId,
        kid: holder.kid,
        code: newCode,
      });
      const updated = await api.replaceRecoveryWrap({
        id: recWrap.id,
        kid: holder.kid,
        salt: recWrap.salt,
        params: recWrap.params,
        wrapped: recWrap.wrapped,
      });
      lockMeta.value = updated;
      holder.raw.fill(0);
      rawRef.current = null;
      dialogRef.current?.close("done");
      onDone();
    } catch (err) {
      setError(errorText(err, "Could not replace recovery code."));
    } finally {
      setBusy(false);
    }
  }

  function handleClose() {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const rv = dialog.returnValue;
    dialog.returnValue = "";
    rawRef.current?.raw.fill(0);
    rawRef.current = null;
    if (rv !== "done") onCancel();
  }

  const heading =
    action === "password"
      ? "Change lock password"
      : action === "recovery"
        ? "Regenerate recovery code"
        : "Enable passkey unlock";

  return (
    <dialog
      ref={dialogRef}
      class="lock-dialog"
      aria-labelledby="reauth-wrap-title"
      onClose={handleClose}
    >
      <h1 id="reauth-wrap-title" class="dialog-title">
        {heading}
      </h1>

      {phase === "verify" ? (
        verifyMode === "passkey" ? (
          <div>
            <p class="dialog-body">Confirm with an existing unlock method first.</p>
            {error && (
              <p class="error-text" role="alert">
                {error}
              </p>
            )}
            <div class="dialog-actions">
              <button
                type="button"
                class="btn"
                disabled={busy}
                onClick={() => dialogRef.current?.close("cancel")}
              >
                Cancel
              </button>
              <button
                type="button"
                class="btn primary"
                disabled={busy}
                onClick={() => void handleVerifyPasskey()}
              >
                {busy ? "Verifying…" : "Verify with passkey"}
              </button>
            </div>
            <div class="lock-gate-links">
              <button
                type="button"
                class="btn ghost"
                onClick={() => {
                  setError(null);
                  setVerifyMode("password");
                }}
              >
                Use lock password
              </button>
              <button
                type="button"
                class="btn ghost"
                onClick={() => {
                  setError(null);
                  setVerifyMode("recovery");
                }}
              >
                Use recovery code
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={(e) => void handleVerifySecret(e)}>
            <p class="dialog-body">Confirm with an existing unlock method first.</p>
            <div class="field">
              <label for="reauth-secret-input">
                {verifyMode === "password" ? "Current lock password" : "Current recovery code"}
              </label>
              {verifyMode === "password" ? (
                <input
                  id="reauth-secret-input"
                  class="input"
                  type="password"
                  autocomplete="current-password"
                  autofocus
                  value={verifySecret}
                  onInput={(e) => setVerifySecret(e.currentTarget.value)}
                  required
                />
              ) : (
                <input
                  id="reauth-secret-input"
                  class="input recovery-input"
                  type="text"
                  autocomplete="off"
                  autofocus
                  value={verifySecret}
                  onInput={(e) => setVerifySecret(e.currentTarget.value)}
                  required
                />
              )}
            </div>
            {error && (
              <p class="error-text" role="alert">
                {error}
              </p>
            )}
            <div class="dialog-actions">
              <button
                type="button"
                class="btn"
                disabled={busy}
                onClick={() => dialogRef.current?.close("cancel")}
              >
                Cancel
              </button>
              <button type="submit" class="btn primary" disabled={busy || !verifySecret.trim()}>
                {busy ? "Verifying…" : "Continue"}
              </button>
            </div>
            <div class="lock-gate-links">
              {hasAnyPasskeyWrap && (
                <button
                  type="button"
                  class="btn ghost"
                  onClick={() => {
                    setError(null);
                    setVerifyMode("passkey");
                  }}
                >
                  Use passkey
                </button>
              )}
              <button
                type="button"
                class="btn ghost"
                onClick={() => {
                  setError(null);
                  setVerifySecret("");
                  setVerifyMode(verifyMode === "password" ? "recovery" : "password");
                }}
              >
                {verifyMode === "password" ? "Use recovery code" : "Use lock password"}
              </button>
            </div>
          </form>
        )
      ) : action === "password" ? (
        <form onSubmit={(e) => void handleSavePassword(e)}>
          <div class="field">
            <label for="new-lock-pw">New lock password (10+ characters)</label>
            <input
              id="new-lock-pw"
              class="input"
              type="password"
              autocomplete="new-password"
              minLength={MIN_LOCK_PASSWORD_LEN}
              autofocus
              value={newPassword}
              onInput={(e) => setNewPassword(e.currentTarget.value)}
              required
            />
          </div>
          <div class="field">
            <label for="new-lock-pw2">Confirm new lock password</label>
            <input
              id="new-lock-pw2"
              class="input"
              type="password"
              autocomplete="new-password"
              minLength={MIN_LOCK_PASSWORD_LEN}
              value={confirmPw}
              onInput={(e) => setConfirmPw(e.currentTarget.value)}
              required
            />
          </div>
          {error && (
            <p class="error-text" role="alert">
              {error}
            </p>
          )}
          <div class="dialog-actions">
            <button
              type="button"
              class="btn"
              disabled={busy}
              onClick={() => dialogRef.current?.close("cancel")}
            >
              Cancel
            </button>
            <button type="submit" class="btn primary" disabled={busy}>
              {busy ? "Saving…" : "Save password"}
            </button>
          </div>
        </form>
      ) : action === "recovery" ? (
        <form onSubmit={(e) => void handleSaveRecovery(e)}>
          <p class="dialog-body">
            Your old recovery code stops working once you confirm this new one.
          </p>
          <div class="recovery-box">
            <code class="recovery-code" data-testid="recovery-code">
              {newCode}
            </code>
            <div class="recovery-actions">
              <button
                type="button"
                class="btn"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(newCode);
                    setCopied(true);
                  } catch {
                    setCopied(false);
                  }
                }}
              >
                {copied ? "Copied" : "Copy"}
              </button>
              <button type="button" class="btn" onClick={() => downloadRecoveryFile(newCode)}>
                Download .txt
              </button>
            </div>
          </div>
          <div class="field">
            <label for="regen-confirm-group">Type the last 4 characters to confirm</label>
            <input
              id="regen-confirm-group"
              class="input recovery-input"
              type="text"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck={false}
              maxLength={6}
              placeholder="XXXX"
              autofocus
              value={confirmGroup}
              onInput={(e) => setConfirmGroup(e.currentTarget.value)}
              required
            />
          </div>
          {error && (
            <p class="error-text" role="alert">
              {error}
            </p>
          )}
          <div class="dialog-actions">
            <button
              type="button"
              class="btn"
              disabled={busy}
              onClick={() => dialogRef.current?.close("cancel")}
            >
              Cancel
            </button>
            <button type="submit" class="btn primary" disabled={busy || !recoveryReady}>
              {busy ? "Saving…" : "Replace recovery code"}
            </button>
          </div>
        </form>
      ) : (
        <div>
          {error && (
            <p class="error-text" role="alert">
              {error}
            </p>
          )}
          <div class="dialog-actions">
            <button
              type="button"
              class="btn"
              disabled={busy}
              onClick={() => dialogRef.current?.close("cancel")}
            >
              Close
            </button>
            <button
              type="button"
              class="btn primary"
              disabled={busy}
              onClick={() => void applyPasskeyWrap()}
            >
              {busy ? "Trying…" : "Try passkey again"}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}

// ---------------------------------------------------------------------------
// 6. Destructive reset dialog (available while locked; double-confirmed)
// ---------------------------------------------------------------------------

export function ResetLockDialog({
  lockedCount,
  onDone,
  onCancel,
}: {
  lockedCount: number;
  onDone: () => void;
  onCancel: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [step, setStep] = useState<1 | 2>(1);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  async function handleReset(e: Event) {
    e.preventDefault();
    if (typed.trim().toUpperCase() !== "RESET" || busy) return;
    setError(null);
    setBusy(true);
    try {
      await api.resetLock("RESET");
      await clearLockSession({ broadcast: true, clearHint: true });
      await clearCache();
      await refreshLockState();
      dialogRef.current?.close("done");
      onDone();
    } catch (err) {
      setError(errorText(err, "Could not reset locked notes. Try again."));
    } finally {
      setBusy(false);
    }
  }

  function handleClose() {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const rv = dialog.returnValue;
    dialog.returnValue = "";
    if (rv !== "done") onCancel();
  }

  const countText =
    lockedCount === 0
      ? "your lock setup"
      : lockedCount === 1
        ? "1 locked note (including Recently deleted) and your lock setup"
        : `all ${lockedCount} locked notes (including any in Recently deleted) and your lock setup`;

  return (
    <dialog
      ref={dialogRef}
      class="lock-dialog"
      aria-labelledby="reset-lock-title"
      onClose={handleClose}
    >
      {step === 1 ? (
        <div>
          <h1 id="reset-lock-title" class="dialog-title">
            Reset locked notes?
          </h1>
          <p class="dialog-body">
            This permanently erases {countText}. Unlocked notes are not touched. This cannot be
            undone.
          </p>
          <div class="dialog-actions">
            <button
              type="button"
              class="btn"
              autofocus
              onClick={() => dialogRef.current?.close("cancel")}
            >
              Cancel
            </button>
            <button type="button" class="btn danger-solid" onClick={() => setStep(2)}>
              Continue
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={(e) => void handleReset(e)}>
          <h1 id="reset-lock-title" class="dialog-title">
            Confirm permanent erasure
          </h1>
          <p class="dialog-body">
            Type <strong>RESET</strong> to erase {countText}.
          </p>
          <div class="field">
            <label for="reset-lock-confirm">Type RESET</label>
            <input
              id="reset-lock-confirm"
              class="input"
              type="text"
              autocomplete="off"
              spellcheck={false}
              autofocus
              value={typed}
              onInput={(e) => setTyped(e.currentTarget.value)}
              required
            />
          </div>
          {error && (
            <p class="error-text" role="alert">
              {error}
            </p>
          )}
          <div class="dialog-actions">
            <button
              type="button"
              class="btn"
              disabled={busy}
              onClick={() => dialogRef.current?.close("cancel")}
            >
              Cancel
            </button>
            <button
              type="submit"
              class="btn danger-solid"
              disabled={busy || typed.trim().toUpperCase() !== "RESET"}
            >
              {busy ? "Resetting…" : "Erase locked notes"}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}
