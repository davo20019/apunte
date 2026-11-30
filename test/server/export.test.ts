import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { exportFileName } from "../../src/shared/export.js";
import {
  type ExportedLockedNote,
  type ExportedLockWraps,
  LOCKED_NOTES_README_TEXT,
} from "../../src/shared/lock.js";
import { testApp } from "./helpers.js";
import { envelope, newKid, storeWraps } from "./lock-fixtures.js";

const ORIGIN = "https://apunte.example";

describe("text export", () => {
  it("builds deterministic slugged export filenames", () => {
    expect(
      exportFileName({
        id: "1234abcd-0000-4000-8000-000000000000",
        title: "Trip Ideas!",
        path: "Work/Ideas",
      }),
    ).toBe("work/ideas/trip-ideas-1234abcd.md");

    expect(
      exportFileName({
        id: "9999aaaa-0000-4000-8000-000000000000",
        title: "   !!!  ",
        path: null,
      }),
    ).toBe("untitled-9999aaaa.md");
  });

  it("zips all live notes, omits deleted, preserves duplicate titles, and pages >100 notes", async () => {
    const { app, deps, userId, cookie, readToken } = await testApp();

    // Seed two notes with the same title
    await deps.notes.saveNote(userId, {
      id: "aaaa0001-0000-4000-8000-000000000001",
      body: "# Same Title\nbody one",
      baseVersion: 0,
      actor: "owner",
      now: 1000,
    });
    await deps.notes.saveNote(userId, {
      id: "aaaa0002-0000-4000-8000-000000000002",
      body: "# Same Title\nbody two",
      baseVersion: 0,
      actor: "owner",
      now: 1001,
    });

    // Seed a deleted note
    const delId = "dddd0000-0000-4000-8000-000000000000";
    await deps.notes.saveNote(userId, {
      id: delId,
      body: "# Deleted Note\nshould not appear",
      baseVersion: 0,
      actor: "owner",
      now: 1002,
    });
    await deps.notes.deleteNote(userId, delId, 1003);

    // Seed 128 more notes (total 130 live)
    for (let i = 0; i < 128; i++) {
      const hex = i.toString(16).padStart(8, "0");
      await deps.notes.saveNote(userId, {
        id: `${hex}-0000-4000-8000-000000000000`,
        body: `# Note ${i}\ncontent ${i}`,
        baseVersion: 0,
        actor: "owner",
        path: i % 2 === 0 ? "Folder A/Sub" : null,
        now: 2000 + i,
      });
    }

    // Export via read token and cookie
    const res = await app.request(`${ORIGIN}/api/export`, {
      headers: { Authorization: `Bearer ${readToken}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="apunte-export.zip"');

    const zipBytes = new Uint8Array(await res.arrayBuffer());
    const entries = unzipSync(zipBytes);
    const names = Object.keys(entries);
    expect(names).toHaveLength(130);
    expect(names).toContain("same-title-aaaa0001.md");
    expect(names).toContain("same-title-aaaa0002.md");
    expect(strFromU8(entries["same-title-aaaa0001.md"] ?? new Uint8Array())).toBe(
      "# Same Title\nbody one",
    );
    expect(strFromU8(entries["same-title-aaaa0002.md"] ?? new Uint8Array())).toBe(
      "# Same Title\nbody two",
    );
    expect(names.some((n) => n.includes("dddd0000"))).toBe(false);

    // Cookie also works
    const resCookie = await app.request(`${ORIGIN}/api/export`, {
      headers: { Cookie: cookie },
    });
    expect(resCookie.status).toBe(200);
  });

  it("keeps both notes when their export filenames collide", async () => {
    const { app, deps, userId, readToken } = await testApp();
    const ids = ["abcd1234-0000-4000-8000-000000000001", "abcd1234-0000-4000-8000-000000000002"];
    for (const [i, id] of ids.entries()) {
      await deps.notes.saveNote(userId, {
        id,
        body: `# Twin\nbody ${i}`,
        baseVersion: 0,
        actor: "owner",
        path: "Shared",
        now: 1000 + i,
      });
    }

    const res = await app.request(`${ORIGIN}/api/export`, {
      headers: { Authorization: `Bearer ${readToken}` },
    });
    expect(res.status).toBe(200);
    const entries = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(entries).sort()).toEqual([
      "shared/twin-abcd1234-2.md",
      "shared/twin-abcd1234.md",
    ]);
    expect(
      Object.values(entries)
        .map((bytes) => strFromU8(bytes))
        .sort(),
    ).toEqual(["# Twin\nbody 0", "# Twin\nbody 1"]);
  });

  it("writes locked notes as .locked.json with a readme; wraps only for the session", async () => {
    const { app, deps, userId, cookie, readToken } = await testApp();
    await deps.notes.addPasskey({
      id: "cred-1",
      userId,
      publicKey: new Uint8Array([1]),
      counter: 0,
      name: "key",
      createdAt: 1000,
    });
    const kid = newKid();
    const wraps = storeWraps(userId, kid, 1000, ["cred-1"]);
    await deps.notes.setupLock(userId, wraps);
    const lockedId = "eeee0001-0000-4000-8000-000000000001";
    const env = envelope(kid);
    await deps.notes.saveNote(userId, {
      id: lockedId,
      body: "Bank login",
      title: "Bank login",
      locked: env,
      baseVersion: 0,
      actor: "owner",
      path: "Money",
      now: 1000,
    });
    // A deleted locked note stays out, like any deleted note.
    const gone = "eeee0002-0000-4000-8000-000000000002";
    await deps.notes.saveNote(userId, {
      id: gone,
      body: "Old",
      title: "Old",
      locked: envelope(kid),
      baseVersion: 0,
      actor: "owner",
      now: 1000,
    });
    await deps.notes.deleteNote(userId, gone, 1001);
    await deps.notes.saveNote(userId, {
      id: "eeee0003-0000-4000-8000-000000000003",
      body: "# Plain\nbody",
      baseVersion: 0,
      actor: "owner",
      now: 1002,
    });

    const zip = async (headers: Record<string, string>) => {
      const res = await app.request(`${ORIGIN}/api/export`, { headers });
      expect(res.status).toBe(200);
      return unzipSync(new Uint8Array(await res.arrayBuffer()));
    };
    const text = (bytes: Uint8Array | undefined) => strFromU8(bytes ?? new Uint8Array());

    const session = await zip({ Cookie: cookie });
    expect(Object.keys(session).sort()).toEqual([
      "LOCKED-NOTES.txt",
      "lock-wraps.json",
      "money/bank-login-eeee0001.locked.json",
      "plain-eeee0003.md",
    ]);
    const locked = JSON.parse(text(session["money/bank-login-eeee0001.locked.json"]));
    expect(locked).toEqual({
      v: 1,
      id: lockedId,
      userId,
      title: "Bank login",
      path: "Money",
      createdAt: 1000,
      updatedAt: 1000,
      envelope: JSON.parse(env),
    } satisfies ExportedLockedNote);
    expect(text(session["LOCKED-NOTES.txt"])).toBe(LOCKED_NOTES_README_TEXT);
    const exported = JSON.parse(text(session["lock-wraps.json"])) as ExportedLockWraps;
    expect(exported).toMatchObject({ v: 1, userId, kid });
    // Password and recovery only: passkey wraps are useless away from this site.
    expect(exported.wraps.map((w) => w.kind).sort()).toEqual(["password", "recovery"]);
    for (const w of exported.wraps) {
      expect(w).not.toHaveProperty("userId");
      expect(wraps.find((x) => x.id === w.id)).toMatchObject({ salt: w.salt, wrapped: w.wrapped });
    }

    // Tokens never get the wraps, which a password could be cracked from offline.
    const token = await zip({ Authorization: `Bearer ${readToken}` });
    expect(Object.keys(token).sort()).toEqual([
      "LOCKED-NOTES.txt",
      "money/bank-login-eeee0001.locked.json",
      "plain-eeee0003.md",
    ]);
    expect(text(token["money/bank-login-eeee0001.locked.json"])).toBe(
      text(session["money/bank-login-eeee0001.locked.json"]),
    );
  });

  it("leaves the lock files out when there is no locked note", async () => {
    const { app, deps, userId, cookie } = await testApp();
    await deps.notes.setupLock(userId, storeWraps(userId, newKid(), 1000));
    await deps.notes.saveNote(userId, {
      id: "ffff0001-0000-4000-8000-000000000001",
      body: "# Plain",
      baseVersion: 0,
      actor: "owner",
      now: 1000,
    });
    const res = await app.request(`${ORIGIN}/api/export`, { headers: { Cookie: cookie } });
    const entries = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(entries)).toEqual(["plain-ffff0001.md"]);
  });
});
