import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasAttachmentLinks,
  MAX_LOCKED_PLAINTEXT_BYTES,
  MIN_PBKDF2_ITERATIONS,
  type PublicLockWrap,
  validateEnvelopeJson,
  wrapAad,
} from "../../src/shared/lock.js";
import { deriveTitle, MAX_TITLE_LEN, validateLockedTitle } from "../../src/shared/title.js";
import {
  createPasskeyWrap,
  createPasswordWrap,
  createRecoveryWrap,
  decryptNoteBody,
  derivePasskeyWrapKey,
  derivePasswordWrapKey,
  deriveRecoveryWrapKey,
  encryptNoteBody,
  evaluatePasskeyPrf,
  exportRawLockKey,
  fromBase64,
  fromBase64Url,
  generateLockKey,
  generatePrfSalt,
  generateRecoveryCode,
  importNonExtractableLockKey,
  lastRecoveryGroup,
  normalizeRecoveryCode,
  toBase64,
  toBase64Url,
  unwrapWithPasskey,
  unwrapWithPassword,
  unwrapWithRecovery,
} from "../../src/web/lock-crypto.js";

const USER_ID = "user-123";
const NOTE_ID = "11111111-1111-4111-8111-111111111111";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("base64 and base64url helpers", () => {
  it("round-trips empty, binary, and large (>64KB) byte arrays", () => {
    expect(fromBase64(toBase64(new Uint8Array(0)))).toEqual(new Uint8Array(0));
    expect(fromBase64Url(toBase64Url(new Uint8Array(0)))).toEqual(new Uint8Array(0));

    const sample = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const b64 = toBase64(sample);
    expect(fromBase64(b64)).toEqual(sample);
    const b64url = toBase64Url(sample);
    expect(b64url).not.toMatch(/[+/=]/);
    expect(fromBase64Url(b64url)).toEqual(sample);

    const big = new Uint8Array(100_000);
    for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
    expect(fromBase64(toBase64(big))).toEqual(big);
  });
});

describe("Crockford base32 recovery code", () => {
  it("generates 160-bit 8x4 formatted codes that decode to 20 bytes", () => {
    const code = generateRecoveryCode();
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){7}$/);
    const decoded = normalizeRecoveryCode(code);
    expect(decoded).toBeInstanceOf(Uint8Array);
    expect(decoded?.byteLength).toBe(20);
    expect(lastRecoveryGroup(code)).toBe(code.slice(-4));
  });

  it("normalizes case, spaces, hyphens, O->0, and I/L->1", () => {
    const canonical = "0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ";
    const noisy = "  o i l 3 - 4567 89ab cdef ghjk mnpq rstv wxyz  ";
    // Canonical starts with 0,1,2,3; noisy starts with o(0), i(1), l(1), 3 -> compare with 0113...
    const target = "0113-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ";
    expect(normalizeRecoveryCode(noisy)).toEqual(normalizeRecoveryCode(target));
    expect(normalizeRecoveryCode(canonical.toLowerCase().replace(/-/g, " "))).toEqual(
      normalizeRecoveryCode(canonical),
    );
    expect(lastRecoveryGroup("abcd-efgh-ijkl-mnop-qrst-uvwx-yz01-a2b3")).toBe("A2B3");
  });

  it("rejects invalid lengths and disallowed characters", () => {
    expect(normalizeRecoveryCode("")).toBeNull();
    expect(normalizeRecoveryCode("ABCD-EFGH")).toBeNull();
    expect(normalizeRecoveryCode("0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ-0")).toBeNull();
    // 'U' is excluded from Crockford base32.
    expect(normalizeRecoveryCode("UUUU-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ")).toBeNull();
    expect(normalizeRecoveryCode("0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXY!")).toBeNull();
  });
});

describe("lock key generation and non-extractability", () => {
  it("generates a non-extractable session key and valid kid", async () => {
    const { raw, key, kid } = await generateLockKey();
    expect(raw.byteLength).toBe(32);
    expect(kid.length).toBeGreaterThanOrEqual(16);
    expect(key.extractable).toBe(false);
    await expect(exportRawLockKey(key)).rejects.toThrow();
    const wrapKey = await deriveRecoveryWrapKey(new Uint8Array(20), new Uint8Array(16));
    await expect(
      crypto.subtle.wrapKey("raw", key, wrapKey, { name: "AES-GCM", iv: new Uint8Array(12) }),
    ).rejects.toThrow();
  });

  it("rejects invalid raw key lengths", async () => {
    await expect(importNonExtractableLockKey(new Uint8Array(16))).rejects.toThrow();
  });
});

describe("wrap and unwrap round trips", () => {
  it("round-trips password wrap, rejects wrong password, tampering, and AAD mismatch", async () => {
    const { raw, kid } = await generateLockKey();
    const created = await createPasswordWrap({
      rawLk: raw,
      userId: USER_ID,
      kid,
      password: "correct horse battery staple",
    });
    const wrap: PublicLockWrap = { ...created, kid, createdAt: 1 };

    const unwrapped = await unwrapWithPassword(wrap, USER_ID, "correct horse battery staple");
    expect(unwrapped.extractable).toBe(false);
    await expect(exportRawLockKey(unwrapped)).rejects.toThrow();

    const extractable = await unwrapWithPassword(wrap, USER_ID, "correct horse battery staple", {
      extractable: true,
    });
    expect(await exportRawLockKey(extractable)).toEqual(raw);

    // Wrong password
    await expect(unwrapWithPassword(wrap, USER_ID, "wrong password 123")).rejects.toThrow();
    // Wrong userId (AAD mismatch)
    await expect(
      unwrapWithPassword(wrap, "other-user", "correct horse battery staple"),
    ).rejects.toThrow();
    // Wrong kid (AAD mismatch)
    await expect(
      unwrapWithPassword(
        { ...wrap, kid: "different-kid-1234" },
        USER_ID,
        "correct horse battery staple",
      ),
    ).rejects.toThrow();
    // Tampered ciphertext
    const parsed = JSON.parse(wrap.wrapped) as { iv: string; ct: string };
    const ctBytes = fromBase64(parsed.ct);
    ctBytes[0] = (ctBytes[0] ?? 0) ^ 0xff;
    await expect(
      unwrapWithPassword(
        { ...wrap, wrapped: JSON.stringify({ iv: parsed.iv, ct: toBase64(ctBytes) }) },
        USER_ID,
        "correct horse battery staple",
      ),
    ).rejects.toThrow();
    // Tampered IV
    const ivBytes = fromBase64(parsed.iv);
    ivBytes[0] = (ivBytes[0] ?? 0) ^ 0x01;
    await expect(
      unwrapWithPassword(
        { ...wrap, wrapped: JSON.stringify({ iv: toBase64(ivBytes), ct: parsed.ct }) },
        USER_ID,
        "correct horse battery staple",
      ),
    ).rejects.toThrow();
  });

  it("rejects PBKDF2 downgrade (<600k iterations) and short salts", async () => {
    await expect(
      derivePasswordWrapKey("secret-password", new Uint8Array(16), MIN_PBKDF2_ITERATIONS - 1),
    ).rejects.toThrow();
    await expect(
      derivePasswordWrapKey("secret-password", new Uint8Array(15), MIN_PBKDF2_ITERATIONS),
    ).rejects.toThrow();
    await expect(deriveRecoveryWrapKey(new Uint8Array(20), new Uint8Array(15))).rejects.toThrow();
    await expect(derivePasskeyWrapKey(new Uint8Array(32), new Uint8Array(15))).rejects.toThrow();

    const fakeWrap: PublicLockWrap = {
      id: "w1",
      kid: "kid-12345678",
      kind: "password",
      credentialId: null,
      salt: toBase64(new Uint8Array(16)),
      params: { kdf: "pbkdf2-sha256", iterations: 100_000 },
      wrapped: JSON.stringify({
        iv: toBase64(new Uint8Array(12)),
        ct: toBase64(new Uint8Array(48)),
      }),
      createdAt: 1,
    };
    await expect(unwrapWithPassword(fakeWrap, USER_ID, "secret-password")).rejects.toThrow();
    await expect(
      unwrapWithPassword(
        { ...fakeWrap, params: { kdf: "md5", iterations: MIN_PBKDF2_ITERATIONS } },
        USER_ID,
        "secret-password",
      ),
    ).rejects.toThrow();
    await expect(
      unwrapWithPassword(
        {
          ...fakeWrap,
          salt: toBase64(new Uint8Array(8)),
          params: { kdf: "pbkdf2-sha256", iterations: MIN_PBKDF2_ITERATIONS },
        },
        USER_ID,
        "secret-password",
      ),
    ).rejects.toThrow();
  });

  it("round-trips recovery wrap with normalized user input and blocks cross-kind transplant", async () => {
    const { raw, kid } = await generateLockKey();
    const code = generateRecoveryCode();
    const created = await createRecoveryWrap({ rawLk: raw, userId: USER_ID, kid, code });
    const wrap: PublicLockWrap = { ...created, kid, createdAt: 1 };

    const flexibleInput = code
      .toLowerCase()
      .replace(/-/g, " ")
      .replace(/0/g, "o")
      .replace(/1/g, "l");
    const unwrapped = await unwrapWithRecovery(wrap, USER_ID, flexibleInput, { extractable: true });
    expect(await exportRawLockKey(unwrapped)).toEqual(raw);

    // Wrong recovery code
    const otherCode = generateRecoveryCode();
    await expect(unwrapWithRecovery(wrap, USER_ID, otherCode)).rejects.toThrow();

    // Transplanted kind fails kind check and AAD check
    await expect(
      unwrapWithPasskey(
        { ...wrap, kind: "passkey", credentialId: "cred-1" },
        USER_ID,
        new Uint8Array(32),
      ),
    ).rejects.toThrow();
    expect(wrapAad(USER_ID, "recovery", null, kid)).not.toBe(
      wrapAad(USER_ID, "password", null, kid),
    );
  });

  it("round-trips passkey wrap and enforces credentialId in AAD", async () => {
    const { raw, kid } = await generateLockKey();
    const salt = generatePrfSalt();
    const prfOutput = crypto.getRandomValues(new Uint8Array(32));
    const created = await createPasskeyWrap({
      rawLk: raw,
      userId: USER_ID,
      kid,
      credentialId: "cred-abc",
      salt,
      prfOutput,
    });
    const wrap: PublicLockWrap = { ...created, kid, createdAt: 1 };

    const unwrapped = await unwrapWithPasskey(wrap, USER_ID, prfOutput, { extractable: true });
    expect(await exportRawLockKey(unwrapped)).toEqual(raw);

    // Wrong PRF output
    const wrongPrf = new Uint8Array(prfOutput);
    wrongPrf[0] = (wrongPrf[0] ?? 0) ^ 1;
    await expect(unwrapWithPasskey(wrap, USER_ID, wrongPrf)).rejects.toThrow();

    // Wrong credentialId (AAD mismatch)
    await expect(
      unwrapWithPasskey({ ...wrap, credentialId: "cred-other" }, USER_ID, prfOutput),
    ).rejects.toThrow();
  });
});

describe("note encryption and decryption", () => {
  it("round-trips empty, unicode, and markdown bodies with fresh IVs per save", async () => {
    const { key, kid } = await generateLockKey();
    const samples = ["", "# Secret\n\nAPI key: sk-live-123 🔐\nLine 2"];
    for (const body of samples) {
      const env1 = await encryptNoteBody(key, body, USER_ID, NOTE_ID, kid);
      const env2 = await encryptNoteBody(key, body, USER_ID, NOTE_ID, kid);
      expect(validateEnvelopeJson(env1, kid)).not.toBeNull();
      expect(JSON.parse(env1).iv).not.toBe(JSON.parse(env2).iv);
      expect(await decryptNoteBody(key, env1, USER_ID, NOTE_ID)).toBe(body);
      expect(await decryptNoteBody(key, env2, USER_ID, NOTE_ID)).toBe(body);
    }
  });

  it("fails on tampered ciphertext, IV, userId, noteId, or kid", async () => {
    const { key, kid } = await generateLockKey();
    const envJson = await encryptNoteBody(key, "top secret", USER_ID, NOTE_ID, kid);
    const env = JSON.parse(envJson) as { v: 1; kid: string; iv: string; ct: string };

    // Wrong userId or noteId
    await expect(decryptNoteBody(key, envJson, "other-user", NOTE_ID)).rejects.toThrow();
    await expect(decryptNoteBody(key, envJson, USER_ID, "other-note")).rejects.toThrow();
    // Tampered kid
    await expect(
      decryptNoteBody(key, JSON.stringify({ ...env, kid: "tampered-kid-999" }), USER_ID, NOTE_ID),
    ).rejects.toThrow();
    // Tampered ciphertext
    const ct = fromBase64(env.ct);
    ct[ct.length - 1] = (ct[ct.length - 1] ?? 0) ^ 0xff;
    await expect(
      decryptNoteBody(key, JSON.stringify({ ...env, ct: toBase64(ct) }), USER_ID, NOTE_ID),
    ).rejects.toThrow();
    // Tampered IV
    const iv = fromBase64(env.iv);
    iv[0] = (iv[0] ?? 0) ^ 0xff;
    await expect(
      decryptNoteBody(key, JSON.stringify({ ...env, iv: toBase64(iv) }), USER_ID, NOTE_ID),
    ).rejects.toThrow();
    // Invalid envelope JSON
    await expect(decryptNoteBody(key, "not json", USER_ID, NOTE_ID)).rejects.toThrow();
  });

  it("enforces the 1.5 MB locked plaintext byte limit", async () => {
    const { key, kid } = await generateLockKey();
    const atLimit = "a".repeat(MAX_LOCKED_PLAINTEXT_BYTES);
    const env = await encryptNoteBody(key, atLimit, USER_ID, NOTE_ID, kid);
    expect((await decryptNoteBody(key, env, USER_ID, NOTE_ID)).length).toBe(
      MAX_LOCKED_PLAINTEXT_BYTES,
    );

    const overLimit = "a".repeat(MAX_LOCKED_PLAINTEXT_BYTES + 1);
    await expect(encryptNoteBody(key, overLimit, USER_ID, NOTE_ID, kid)).rejects.toThrow(
      "too_large",
    );
  });
});

describe("evaluatePasskeyPrf", () => {
  it("requests UV=required and PRF evalByCredential and extracts prf.results.first", async () => {
    const salt = generatePrfSalt();
    const credId = toBase64Url(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    const prfBytes = new Uint8Array(32).fill(7);

    const getMock = vi.fn().mockResolvedValue({
      id: credId,
      rawId: fromBase64Url(credId).buffer,
      getClientExtensionResults: () => ({ prf: { results: { first: prfBytes.buffer } } }),
    });
    vi.stubGlobal("navigator", { credentials: { get: getMock } });

    const res = await evaluatePasskeyPrf({ [credId]: salt });
    expect(res).not.toBeNull();
    expect(res?.credentialId).toBe(credId);
    expect(res?.prfOutput).toEqual(prfBytes);

    const callArg = getMock.mock.calls[0]?.[0] as {
      publicKey: {
        userVerification: string;
        allowCredentials: Array<{ id: Uint8Array; type: string }>;
        extensions: { prf: { evalByCredential: Record<string, { first: Uint8Array }> } };
      };
    };
    expect(callArg.publicKey.userVerification).toBe("required");
    expect(callArg.publicKey.allowCredentials).toHaveLength(1);
    expect(callArg.publicKey.allowCredentials[0]?.type).toBe("public-key");
    expect(callArg.publicKey.extensions.prf.evalByCredential[credId]?.first).toEqual(salt);
  });

  it("returns null when PRF output is missing or navigator.credentials is unavailable", async () => {
    const credId = toBase64Url(new Uint8Array([1, 2, 3, 4]));
    const salt = generatePrfSalt();

    vi.stubGlobal("navigator", {
      credentials: {
        get: vi.fn().mockResolvedValue({
          id: credId,
          getClientExtensionResults: () => ({}),
        }),
      },
    });
    expect(await evaluatePasskeyPrf({ [credId]: salt })).toBeNull();

    vi.stubGlobal("navigator", {});
    expect(await evaluatePasskeyPrf({ [credId]: salt })).toBeNull();
  });
});

describe("shared title and lock helpers", () => {
  it("derives single-line titles capped at 200 chars and validates locked titles", () => {
    expect(deriveTitle("")).toBe("Untitled");
    expect(deriveTitle("\n\n   \n###  My Secret Title  \nBody")).toBe("My Secret Title");
    expect(deriveTitle(`# ${"x".repeat(250)}`).length).toBe(MAX_TITLE_LEN);

    expect(validateLockedTitle("  Valid title  ")).toBe("Valid title");
    expect(validateLockedTitle("   ")).toBe("Untitled");
    expect(validateLockedTitle("Line 1\nLine 2")).toBeNull();
    expect(validateLockedTitle("x".repeat(MAX_TITLE_LEN + 1))).toBeNull();
  });

  it("detects /files/ attachment links in markdown", () => {
    expect(hasAttachmentLinks("See ![pic](/files/abc/photo.png)")).toBe(true);
    expect(hasAttachmentLinks("See [pdf](/files/doc.pdf)")).toBe(true);
    expect(hasAttachmentLinks("See [site](https://example.com/files/a.png)")).toBe(false);
  });
});
