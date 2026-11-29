import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissPasskeyOffer, maybeOfferPasskey, passkeyOffer } from "../../src/web/passkey.js";

function platform(available: boolean | "throws" | "missing") {
  vi.stubGlobal(
    "PublicKeyCredential",
    available === "missing"
      ? undefined
      : {
          isUserVerifyingPlatformAuthenticatorAvailable: async () => {
            if (available === "throws") throw new Error("nope");
            return available;
          },
        },
  );
}

describe("passkey offer", () => {
  beforeEach(() => {
    localStorage.clear();
    passkeyOffer.value = false;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("offers when the device has a platform authenticator", async () => {
    platform(true);
    await maybeOfferPasskey();
    expect(passkeyOffer.value).toBe(true);
  });

  it("does not offer without one, or without WebAuthn at all", async () => {
    for (const p of [false, "throws", "missing"] as const) {
      platform(p);
      await maybeOfferPasskey();
      expect(passkeyOffer.value).toBe(false);
    }
  });

  it("Not now hides it and keeps it hidden on this device", async () => {
    platform(true);
    await maybeOfferPasskey();
    dismissPasskeyOffer();
    expect(passkeyOffer.value).toBe(false);
    await maybeOfferPasskey();
    expect(passkeyOffer.value).toBe(false);
  });

  it("blocked storage does not break it", async () => {
    platform(true);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    await maybeOfferPasskey();
    expect(passkeyOffer.value).toBe(true);
    expect(() => dismissPasskeyOffer()).not.toThrow();
    expect(passkeyOffer.value).toBe(false);
  });
});
