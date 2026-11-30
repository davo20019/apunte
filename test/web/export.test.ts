import { strFromU8, unzipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Note } from "../../src/server/types";
import {
  type ExportedLockedNote,
  type ExportedLockWraps,
  LOCK_WRAPS_FILE_NAME,
  LOCKED_NOTES_README_NAME,
  LOCKED_NOTES_README_TEXT,
  type LockStateResponse,
} from "../../src/shared/lock.js";
import { ApiError, api } from "../../src/web/api";
import {
  buildExport,
  downloadExport,
  type ExportProgress,
  type ExportSource,
} from "../../src/web/export/run";
import { decryptNoteBody, encryptNoteBody, generateLockKey } from "../../src/web/lock-crypto.js";
import {
  IDLE_LOCK_MS,
  lockUnlocked,
  resetLockSessionForTests,
  setUnlockedKey,
} from "../../src/web/lock-session.js";

const ID1 = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";
const ID3 = "33333333-3333-4333-8333-333333333333";

function note(
  id: string,
  title: string,
  body: string,
  path: string | null,
  locked: string | null = null,
): Note {
  return {
    id,
    userId: "u1",
    title,
    body,
    locked,
    path,
    source: null,
    sourceRef: null,
    version: 1,
    updatedBy: "owner",
    createdAt: 1000,
    updatedAt: 1000,
    deletedAt: null,
  };
}

/** A fake API that pages one item at a time, to exercise the cursors. */
function fakeSource(
  notes: Note[],
  files: Map<string, Uint8Array>,
  broken: Set<string>,
  extra?: Partial<Pick<ExportSource, "getLock" | "decryptNote">>,
) {
  const keys = [...files.keys(), ...broken];
  const page = <T>(items: T[], cursor?: string) => {
    const at = cursor ? Number(cursor) : 0;
    return { items: items.slice(at, at + 1), next: at + 1 < items.length ? String(at + 1) : null };
  };
  const source: ExportSource = {
    async listNotes(cursor) {
      const { items, next } = page(notes, cursor);
      return {
        notes: items.map((n) => ({
          id: n.id,
          title: n.title,
          path: n.path,
          updatedAt: n.updatedAt,
          updatedBy: n.updatedBy,
          snippet: "",
          locked: n.locked !== null,
        })),
        nextCursor: next,
      };
    },
    async getNote(id) {
      const found = notes.find((n) => n.id === id);
      if (!found) throw new ApiError(404, { error: "not_found" });
      return found;
    },
    async listFiles(cursor) {
      const { items, next } = page(keys, cursor);
      return { keys: items, nextCursor: next };
    },
    async getFile(key) {
      const data = files.get(key);
      if (!data) throw new ApiError(500, null);
      return data;
    },
    ...extra,
  };
  return source;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("full export in the browser", () => {
  it("zips notes and files at the script's paths with relative links, skipping broken files", async () => {
    const notes = [
      note(ID1, "Alpha", `# Alpha\n\n![img](/files/notion/abc/pic.png)\n[Beta](/n/${ID2})`, "Work"),
      note(ID2, "Beta", "# Beta\n\n[doc](/files/docs/readme.txt)", null),
    ];
    const files = new Map([
      ["notion/abc/pic.png", new Uint8Array([1, 2, 3, 4, 5])],
      ["docs/readme.txt", new TextEncoder().encode("hello file")],
    ]);
    const progress: ExportProgress[] = [];
    const result = await buildExport(fakeSource(notes, files, new Set(["gone/missing.png"])), (p) =>
      progress.push(p),
    );

    expect(result).toMatchObject({ notes: 2, files: 2, skipped: 1 });
    expect(result.blob.type).toBe("application/zip");
    const entries = unzipSync(new Uint8Array(await result.blob.arrayBuffer()));
    expect(Object.keys(entries).sort()).toEqual([
      "files/docs/readme.txt",
      "files/notion/abc/pic.png",
      "notes/beta-22222222.md",
      "notes/work/alpha-11111111.md",
    ]);
    const alpha = strFromU8(entries["notes/work/alpha-11111111.md"] as Uint8Array);
    expect(alpha).toContain("![img](../../files/notion/abc/pic.png)");
    expect(alpha).toContain("[Beta](../beta-22222222.md)");
    const beta = strFromU8(entries["notes/beta-22222222.md"] as Uint8Array);
    expect(beta).toBe("# Beta\n\n[doc](../files/docs/readme.txt)");
    expect(entries["files/notion/abc/pic.png"]).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
    expect(strFromU8(entries["files/docs/readme.txt"] as Uint8Array)).toBe("hello file");

    expect(progress[0]).toEqual({ done: 0, total: 0 });
    expect(progress.at(-1)).toEqual({ done: 5, total: 5 });
  });

  it("fails when the notes cannot be listed", async () => {
    const source = fakeSource([], new Map(), new Set());
    source.listNotes = async () => {
      throw new ApiError(500, null);
    };
    await expect(buildExport(source)).rejects.toBeInstanceOf(ApiError);
  });

  it("exports locked notes as .locked.json with LOCKED-NOTES.txt and password/recovery lock-wraps.json", async () => {
    const { key, kid } = await generateLockKey();
    const secretBody = `# Vault\n\nSee [Alpha](/n/${ID1}) and ![img](/files/docs/a.png)`;
    const envelope = await encryptNoteBody(key, secretBody, "u1", ID3, kid);

    const lockState: LockStateResponse = {
      userId: "u1",
      kid,
      lockedCount: 1,
      wraps: [
        {
          id: "w-pass",
          kid,
          kind: "password",
          credentialId: null,
          salt: "AAAAAAAAAAAAAAAAAAAAAA==",
          params: { kdf: "pbkdf2-sha256", iterations: 600_000 },
          wrapped: "{}",
          createdAt: 1,
        },
        {
          id: "w-rec",
          kid,
          kind: "recovery",
          credentialId: null,
          salt: "BBBBBBBBBBBBBBBBBBBBBB==",
          params: null,
          wrapped: "{}",
          createdAt: 1,
        },
        {
          id: "w-pk",
          kid,
          kind: "passkey",
          credentialId: "cred-1",
          salt: "CCCCCCCCCCCCCCCCCCCCCC==",
          params: null,
          wrapped: "{}",
          createdAt: 1,
        },
      ],
    };

    const notes = [
      note(ID1, "Alpha", `# Alpha\n\n[Vault](/n/${ID3})`, null),
      note(ID3, "Vault", "Vault", "Private", envelope),
    ];
    const source = fakeSource(notes, new Map(), new Set(), {
      getLock: async () => lockState,
    });
    const result = await buildExport(source);
    const entries = unzipSync(new Uint8Array(await result.blob.arrayBuffer()));

    expect(Object.keys(entries).sort()).toEqual([
      LOCKED_NOTES_README_NAME,
      LOCK_WRAPS_FILE_NAME,
      "notes/alpha-11111111.md",
      "notes/private/vault-33333333.locked.json",
    ]);

    expect(strFromU8(entries["notes/alpha-11111111.md"] as Uint8Array)).toContain(
      "[Vault](private/vault-33333333.locked.json)",
    );
    expect(strFromU8(entries[LOCKED_NOTES_README_NAME] as Uint8Array)).toBe(
      LOCKED_NOTES_README_TEXT,
    );

    const lockedPayload = JSON.parse(
      strFromU8(entries["notes/private/vault-33333333.locked.json"] as Uint8Array),
    ) as ExportedLockedNote;
    expect(lockedPayload.id).toBe(ID3);
    expect(lockedPayload.userId).toBe("u1");
    expect(lockedPayload.title).toBe("Vault");
    expect(await decryptNoteBody(key, JSON.stringify(lockedPayload.envelope), "u1", ID3)).toBe(
      secretBody,
    );

    const wrapsPayload = JSON.parse(
      strFromU8(entries[LOCK_WRAPS_FILE_NAME] as Uint8Array),
    ) as ExportedLockWraps;
    expect(wrapsPayload.v).toBe(1);
    expect(wrapsPayload.userId).toBe("u1");
    expect(wrapsPayload.kid).toBe(kid);
    expect(wrapsPayload.wraps.map((w) => w.kind).sort()).toEqual(["password", "recovery"]);
  });

  it("decrypts locked notes to .md with rewritten links when includeLockedPlaintext is true", async () => {
    const { key, kid } = await generateLockKey();
    const secretBody = `# Vault\n\nSee [Alpha](/n/${ID1}) and ![pic](/files/docs/a.png)`;
    const envelope = await encryptNoteBody(key, secretBody, "u1", ID3, kid);

    const notes = [
      note(ID1, "Alpha", `# Alpha\n\n[Vault](/n/${ID3})`, null),
      note(ID3, "Vault", "Vault", "Private", envelope),
    ];
    const getLock = vi.fn();
    const source = fakeSource(notes, new Map(), new Set(), {
      getLock,
      decryptNote: (env, id) => decryptNoteBody(key, env, "u1", id),
    });

    const result = await buildExport(source, undefined, { includeLockedPlaintext: true });
    const entries = unzipSync(new Uint8Array(await result.blob.arrayBuffer()));

    expect(Object.keys(entries).sort()).toEqual([
      "notes/alpha-11111111.md",
      "notes/private/vault-33333333.md",
    ]);
    expect(getLock).not.toHaveBeenCalled();
    expect(strFromU8(entries["notes/alpha-11111111.md"] as Uint8Array)).toContain(
      "[Vault](private/vault-33333333.md)",
    );
    const decrypted = strFromU8(entries["notes/private/vault-33333333.md"] as Uint8Array);
    expect(decrypted).toContain("[Alpha](../alpha-11111111.md)");
    expect(decrypted).toContain("![pic](../../files/docs/a.png)");
  });

  it("pauses auto-lock during downloadExport and resumes in finally", async () => {
    vi.useFakeTimers();
    try {
      resetLockSessionForTests();
      const { key, kid } = await generateLockKey();
      setUnlockedKey(key, kid, "u1");

      let resolveList!: (val: { notes: []; nextCursor: null }) => void;
      vi.spyOn(api, "list").mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveList = resolve;
          }),
      );
      vi.spyOn(api, "listFiles").mockResolvedValueOnce({ keys: [], nextCursor: null });
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

      const running = downloadExport();
      // While export is running, idle timer is paused and does not lock after 2x IDLE_LOCK_MS.
      await vi.advanceTimersByTimeAsync(IDLE_LOCK_MS * 2);
      expect(lockUnlocked.value).toBe(true);

      resolveList({ notes: [], nextCursor: null });
      await running;
      expect(lockUnlocked.value).toBe(true);

      // Once finished, resumeAutoLock restarts the 5-minute countdown.
      await vi.advanceTimersByTimeAsync(IDLE_LOCK_MS);
      expect(lockUnlocked.value).toBe(false);
    } finally {
      resetLockSessionForTests();
      vi.useRealTimers();
    }
  });
});
