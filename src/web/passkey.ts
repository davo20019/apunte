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
