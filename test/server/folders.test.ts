import { describe, expect, it } from "vitest";
import type { Note, NoteSummary } from "../../src/server/types.js";
import { normalizeFolder } from "../../src/shared/folder.js";
import { testApp } from "./helpers.js";

const ORIGIN = "https://apunte.example";

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

type World = Awaited<ReturnType<typeof testApp>>;

async function seed(w: World, notes: { n: number; path: string | null; body?: string }[]) {
  let t = 1000;
  for (const { n, path, body } of notes) {
    const res = await w.deps.notes.saveNote(w.userId, {
      id: uuid(n),
      body: body ?? `# Note ${n}`,
      baseVersion: 0,
      actor: "owner",
      now: t,
      path,
    });
    expect(res.ok).toBe(true);
    t += 1000;
  }
}

async function get<T>(w: World, path: string): Promise<{ status: number; body: T }> {
  const res = await w.app.request(`${ORIGIN}${path}`, { headers: { Cookie: w.cookie } });
  return { status: res.status, body: (await res.json()) as T };
}

function put(w: World, id: string, payload: Record<string, unknown>) {
  return w.app.request(`${ORIGIN}/api/notes/${id}`, {
    method: "PUT",
    headers: { Cookie: w.cookie, Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

const ids = (notes: NoteSummary[]) => notes.map((n) => n.id);

describe("normalizeFolder", () => {
  it("trims segments, collapses whitespace and drops empty segments", () => {
    expect(normalizeFolder("Work/Ideas")).toBe("Work/Ideas");
    expect(normalizeFolder("  /Work//  Big   Ideas /")).toBe("Work/Big Ideas");
    expect(normalizeFolder("\tA\n/ B ")).toBe("A/B");
  });

  it("turns an empty path into no folder", () => {
    expect(normalizeFolder("")).toBeNull();
    expect(normalizeFolder(" / // ")).toBeNull();
  });

  it("refuses . and .. segments and paths over 500 characters", () => {
    expect(normalizeFolder("A/../B")).toBeUndefined();
    expect(normalizeFolder("./A")).toBeUndefined();
    expect(normalizeFolder("a".repeat(500))).toBe("a".repeat(500));
    expect(normalizeFolder("a".repeat(501))).toBeUndefined();
    // Dots inside a name are fine.
    expect(normalizeFolder("v1.2/...x")).toBe("v1.2/...x");
  });
});

describe("GET /api/folders", () => {
  it("counts live notes per folder, leaving out deleted notes and notes with no folder", async () => {
    const w = await testApp();
    await seed(w, [
      { n: 1, path: "Work" },
      { n: 2, path: "Work/Ideas" },
      { n: 3, path: "Work/Ideas" },
      { n: 4, path: "Home" },
      { n: 5, path: null },
      { n: 6, path: "Gone" },
    ]);
    await w.deps.notes.deleteNote(w.userId, uuid(6), 9999);

    const res = await get<{ folders: { path: string; count: number }[] }>(w, "/api/folders");
    expect(res.status).toBe(200);
    const sorted = [...res.body.folders].sort((a, b) => a.path.localeCompare(b.path));
    expect(sorted).toEqual([
      { path: "Home", count: 1 },
      { path: "Work", count: 1 },
      { path: "Work/Ideas", count: 2 },
    ]);
  });

  it("needs a signed-in caller, and a read token may use it", async () => {
    const w = await testApp();
    expect((await w.app.request(`${ORIGIN}/api/folders`)).status).toBe(401);
    const res = await w.app.request(`${ORIGIN}/api/folders`, {
      headers: { Authorization: `Bearer ${w.readToken}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ folders: [] });
  });
});

describe("GET /api/notes?folder=", () => {
  it("lists the folder and its subfolders, newest first, and nothing beside them", async () => {
    const w = await testApp();
    await seed(w, [
      { n: 1, path: "Work" },
      { n: 2, path: "Work/Ideas" },
      { n: 3, path: "Workshop" },
      { n: 4, path: "work" },
      { n: 5, path: null },
      { n: 6, path: "Work/Ideas/Deep" },
      { n: 7, path: "Home/Work" },
    ]);
    const all = await get<{ notes: NoteSummary[] }>(w, "/api/notes?folder=Work");
    expect(all.status).toBe(200);
    expect(ids(all.body.notes)).toEqual([uuid(6), uuid(2), uuid(1)]);

    const sub = await get<{ notes: NoteSummary[] }>(w, "/api/notes?folder=Work%2FIdeas");
    expect(ids(sub.body.notes)).toEqual([uuid(6), uuid(2)]);

    // The folder in the query is normalized the same way as a stored one.
    const loose = await get<{ notes: NoteSummary[] }>(w, "/api/notes?folder=%20Work%2F%20Ideas%2F");
    expect(ids(loose.body.notes)).toEqual([uuid(6), uuid(2)]);

    // Empty means every note.
    const none = await get<{ notes: NoteSummary[] }>(w, "/api/notes?folder=");
    expect(none.body.notes).toHaveLength(7);

    const bad = await get<{ error: string }>(w, "/api/notes?folder=..");
    expect(bad).toEqual({ status: 400, body: { error: "invalid_path" } });
  });

  it("treats % and _ in a folder name as plain characters", async () => {
    const w = await testApp();
    await seed(w, [
      { n: 1, path: "100%_done" },
      { n: 2, path: "100%_done/sub" },
      { n: 3, path: "100xxdone" },
      { n: 4, path: "100ab_done/sub" },
      { n: 5, path: "100%_done2" },
    ]);
    const res = await get<{ notes: NoteSummary[] }>(
      w,
      `/api/notes?folder=${encodeURIComponent("100%_done")}`,
    );
    expect(ids(res.body.notes)).toEqual([uuid(2), uuid(1)]);
    const under = await get<{ notes: NoteSummary[] }>(
      w,
      `/api/notes?folder=${encodeURIComponent("1%")}`,
    );
    expect(under.body.notes).toEqual([]);
  });

  it("pages through a folder with the cursor", async () => {
    const w = await testApp();
    const many = Array.from({ length: 60 }, (_, i) => ({
      n: i + 1,
      path: i % 2 === 0 ? "Big/Inner" : "Other",
    }));
    await seed(w, many);
    const first = await get<{ notes: NoteSummary[]; nextCursor: string | null }>(
      w,
      "/api/notes?folder=Big",
    );
    expect(first.body.notes).toHaveLength(30);
    expect(first.body.nextCursor).toBeNull();

    // 70 in one folder: two pages.
    await seed(
      w,
      Array.from({ length: 40 }, (_, i) => ({ n: 100 + i, path: "Big" })),
    );
    const p1 = await get<{ notes: NoteSummary[]; nextCursor: string | null }>(
      w,
      "/api/notes?folder=Big",
    );
    expect(p1.body.notes).toHaveLength(50);
    expect(p1.body.nextCursor).not.toBeNull();
    const p2 = await get<{ notes: NoteSummary[]; nextCursor: string | null }>(
      w,
      `/api/notes?folder=Big&cursor=${encodeURIComponent(p1.body.nextCursor ?? "")}`,
    );
    expect(p2.body.notes).toHaveLength(20);
    expect(p2.body.nextCursor).toBeNull();
    const seen = new Set([...ids(p1.body.notes), ...ids(p2.body.notes)]);
    expect(seen.size).toBe(70);
  });

  it("combines with search", async () => {
    const w = await testApp();
    await seed(w, [
      { n: 1, path: "Work", body: "# Kiwi plan" },
      { n: 2, path: "Home", body: "# Kiwi jam" },
      { n: 3, path: "Work/Ideas", body: "# Kiwi idea" },
    ]);
    const res = await get<{ notes: NoteSummary[] }>(w, "/api/notes?q=kiwi&folder=Work");
    expect(ids(res.body.notes).sort()).toEqual([uuid(1), uuid(3)]);
  });
});

describe("PUT /api/notes/:id path", () => {
  it("stores a normalized path, null for an empty one, and can move or clear it", async () => {
    const w = await testApp();
    const created = await put(w, uuid(1), {
      body: "# A",
      version: 0,
      path: " /Work// Big  Ideas/ ",
    });
    expect(created.status).toBe(200);
    expect(((await created.json()) as Note).path).toBe("Work/Big Ideas");

    const moved = await put(w, uuid(1), { body: "# A", version: 1, path: "Home" });
    expect(((await moved.json()) as Note).path).toBe("Home");

    const blank = await put(w, uuid(1), { body: "# A", version: 2, path: " / " });
    expect(((await blank.json()) as Note).path).toBeNull();

    await put(w, uuid(1), { body: "# A", version: 3, path: "Home" });
    const cleared = await put(w, uuid(1), { body: "# A", version: 4, path: null });
    expect(((await cleared.json()) as Note).path).toBeNull();
  });

  it("refuses . and .. segments and paths over 500 characters, saving nothing", async () => {
    const w = await testApp();
    for (const path of ["Work/..", ".", "a/./b", "x".repeat(501)]) {
      const res = await put(w, uuid(1), { body: "# A", version: 0, path });
      expect(res.status, path).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_path" });
    }
    expect(await w.deps.notes.getNote(w.userId, uuid(1))).toBeNull();
  });

  it("normalizes a write token's import path the same way", async () => {
    const w = await testApp();
    const res = await w.app.request(`${ORIGIN}/api/notes/${uuid(1)}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${w.writeToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        body: "# A",
        version: 0,
        path: "Notion/ Trip  2024 /",
        source: "notion",
      }),
    });
    expect(((await res.json()) as Note).path).toBe("Notion/Trip 2024");
  });
});
