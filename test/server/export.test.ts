import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { exportFileName } from "../../src/server/routes/export.js";
import { testApp } from "./helpers.js";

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
});
