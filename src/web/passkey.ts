import { signal } from "@preact/signals";
import type { PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";
import { api } from "./api.js";

/** Registers a new passkey for the signed-in user. The WebAuthn code loads only now. */
export async function addPasskey(name: string): Promise<void> {
  const { challengeId, options } = await api.registerOptions({ name });
  const { startRegistration } = await import("@simplewebauthn/browser");
  const response = await startRegistration({
    optionsJSON: options as PublicKeyCredentialCreationOptionsJSON,
  });
  await api.registerVerify({ challengeId, name, response });
}

const DISMISSED_KEY = "apunte:passkey-offer-dismissed";

/** True while the notes list should offer a passkey for this device. */
export const passkeyOffer = signal(false);

function dismissed(): boolean {
  try {
    return localStorage.getItem(DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * After a sign-in that used no passkey on this device (a phone, a security key or
 * an emailed link): offer one, if the device can hold one and the person has not
 * said no here before.
 */
export async function maybeOfferPasskey(): Promise<void> {
  if (dismissed()) return;
  try {
    const pkc = (globalThis as { PublicKeyCredential?: typeof PublicKeyCredential })
      .PublicKeyCredential;
    if (await pkc?.isUserVerifyingPlatformAuthenticatorAvailable?.()) passkeyOffer.value = true;
  } catch {
    // No platform authenticator to offer.
  }
}

/** "Not now": hide the offer and remember it on this device. */
export function dismissPasskeyOffer(): void {
  passkeyOffer.value = false;
  try {
    localStorage.setItem(DISMISSED_KEY, "1");
  } catch {
    // Storage blocked: the offer just comes back next time.
  }
}

/**
 * Why a passkey could not be made, in words a person can act on. Email apps (Gmail, Outlook)
 * open links in a built-in browser that often can't create passkeys; the fix is to open the
 * link in the phone's real browser.
 */
export function passkeyFailureText(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  const noWebAuthn = typeof window !== "undefined" && !("PublicKeyCredential" in window);
  const embedded =
    typeof navigator !== "undefined" &&
    /; wv\)|FBAN|FBAV|Instagram|GSA\//.test(navigator.userAgent);
  if (noWebAuthn || embedded || name === "NotSupportedError" || name === "SecurityError") {
    return "This browser can't create passkeys. Open the link in Chrome or Safari (in Gmail: ⋮ → Open in Chrome), then try again.";
  }
  if (name === "NotAllowedError") {
    return "The passkey wasn't created. Try again. If no prompt appeared, open the link in Chrome or Safari instead of your email app.";
  }
  return "Could not create the passkey. If you opened this from an email app, open the link in Chrome or Safari and try again.";
}
