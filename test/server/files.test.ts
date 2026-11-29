import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { isValidFileKey } from "../../src/server/routes/files.js";
import { testApp } from "./helpers.js";

const ORIGIN = "https://apunte.example";

describe("files storage and routes", () => {
  it("validates file keys strictly (Review Focus 4)", () => {
    expect(isValidFileKey("pic.png")).toBe(true);
    expect(isValidFileKey("notion/0123456789abcdef/pic-1_2.png")).toBe(true);
    expect(isValidFileKey("a.b/c")).toBe(true);

    for (const bad of [
      "../x",
      "a/../b",
      ".",
      "..",
      "a/./b",
      "/abs",
      "a\\b",
      "",
      "a//b",
      "a/",
      "a b.png",
      "a".repeat(201),
    ]) {
      expect(isValidFileKey(bad), `expected invalid: ${bad}`).toBe(false);
    }
    expect(isValidFileKey("a".repeat(200))).toBe(true);
  });

  it("puts and gets identical bytes and content type", async () => {
    const { app, cookie } = await testApp();
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

    const putRes = await app.request(`${ORIGIN}/api/files/notion/abc/pic.png`, {
      method: "PUT",
      headers: {
        Cookie: cookie,
        Origin: ORIGIN,
        "Content-Type": "image/png",
      },
      body: bytes,
    });
    expect(putRes.status).toBe(204);

    const getRes = await app.request(`${ORIGIN}/files/notion/abc/pic.png`, {
      headers: { Cookie: cookie },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Content-Type")).toBe("image/png");
    expect(getRes.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
    // Another account in the same browser must not be served this one's cached copy.
    expect(getRes.headers.get("Vary")).toBe("Cookie");
    expect(getRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(getRes.headers.get("Content-Disposition")).toBeNull();
    expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(bytes);
  });

  it("enforces auth, read-only token, missing key, and attachment header for text/html", async () => {
    const { app, cookie, readToken, writeToken } = await testApp();

    // Unauthenticated GET -> 401
    const unauth = await app.request(`${ORIGIN}/files/a.txt`);
    expect(unauth.status).toBe(401);

    // Read token PUT -> 403
    const readPut = await app.request(`${ORIGIN}/api/files/a.txt`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${readToken}`, "Content-Type": "text/plain" },
      body: "hi",
    });
    expect(readPut.status).toBe(403);

    // Missing key -> 404
    const missing = await app.request(`${ORIGIN}/files/does-not-exist.png`, {
      headers: { Cookie: cookie },
    });
    expect(missing.status).toBe(404);

    // text/html upload is served with Content-Disposition: attachment
    const htmlPut = await app.request(`${ORIGIN}/api/files/page.html`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${writeToken}`, "Content-Type": "text/html" },
      body: "<script>alert(1)</script>",
    });
    expect(htmlPut.status).toBe(204);

    const htmlGet = await app.request(`${ORIGIN}/files/page.html`, {
      headers: { Authorization: `Bearer ${readToken}` },
    });
    expect(htmlGet.status).toBe(200);
    expect(htmlGet.headers.get("Content-Disposition")).toBe("attachment");
    expect(htmlGet.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("serves SVG uploads as sandboxed attachments", async () => {
    const { app, readToken, writeToken } = await testApp();
    const put = await app.request(`${ORIGIN}/api/files/logo.svg`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${writeToken}`, "Content-Type": "image/svg+xml" },
      body: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    });
    expect(put.status).toBe(204);

    const get = await app.request(`${ORIGIN}/files/logo.svg`, {
      headers: { Authorization: `Bearer ${readToken}` },
    });
    expect(get.status).toBe(200);
    expect(get.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(get.headers.get("Content-Disposition")).toBe("attachment");
    expect(get.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
    expect(get.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(get.headers.get("Referrer-Policy")).toBe("same-origin");
  });

  it("rejects files over 25 MB with 413 and invalid keys with 400", async () => {
    const { app, writeToken } = await testApp();

    // Reject by Content-Length header
    const tooBigHeader = await app.request(`${ORIGIN}/api/files/huge.bin`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${writeToken}`,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(25 * 1024 * 1024 + 1),
      },
      body: new Uint8Array([1]),
    });
    expect(tooBigHeader.status).toBe(413);
    expect(await tooBigHeader.json()).toEqual({ error: "too_large" });

    // Reject actual >25MB payload via stream counting
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(1024 * 1024);
        for (let i = 0; i < 25; i++) controller.enqueue(chunk);
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    });
    const tooBigStream = await app.request(`${ORIGIN}/api/files/huge-stream.bin`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${writeToken}`,
        "Content-Type": "application/octet-stream",
      },
      body: stream,
      // @ts-expect-error duplex is needed for streaming body in fetch Request
      duplex: "half",
    });
    expect(tooBigStream.status).toBe(413);

    // Invalid keys via HTTP -> 400
    for (const encodedKey of ["..%2Fx", "a%2F..%2Fb", "%2Fabs", "a%5Cb", "", "a".repeat(201)]) {
      const res = await app.request(`${ORIGIN}/api/files/${encodedKey}`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${writeToken}`,
          "Content-Type": "application/octet-stream",
        },
        body: new Uint8Array([1]),
      });
      expect(res.status, `key ${encodedKey}`).toBe(400);
    }
  });

  it("lists keys with cursor pagination (3 keys with limit 2)", async () => {
    const { app, deps, userId, writeToken } = await testApp();
    for (const k of ["k1.txt", "k2.txt", "k3.txt"]) {
      const r = await app.request(`${ORIGIN}/api/files/${k}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${writeToken}`, "Content-Type": "text/plain" },
        body: k,
      });
      expect(r.status).toBe(204);
    }

    const p1 = await deps.files.list(userId, null, 2);
    expect(p1.keys).toHaveLength(2);
    expect(p1.nextCursor).not.toBeNull();

    const p2 = await deps.files.list(userId, p1.nextCursor, 2);
    expect(p2.keys).toHaveLength(1);
    expect(p2.nextCursor).toBeNull();
    expect([...p1.keys, ...p2.keys].sort()).toEqual(["k1.txt", "k2.txt", "k3.txt"]);

    // Also via GET /api/files
    const httpList = await app.request(`${ORIGIN}/api/files?limit=2`, {
      headers: { Authorization: `Bearer ${writeToken}` },
    });
    expect(httpList.status).toBe(200);
    const body1 = (await httpList.json()) as { keys: string[]; nextCursor: string | null };
    expect(body1.keys).toHaveLength(2);
    expect(body1.nextCursor).not.toBeNull();
  });

  it("stores objects under u/<userId>/ and lists bare keys", async () => {
    const { app, deps, userId, writeToken } = await testApp();
    const put = await app.request(`${ORIGIN}/api/files/notion/abc/pic.png`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${writeToken}`, "Content-Type": "image/png" },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(put.status).toBe(204);

    const raw = await env.FILES.list();
    expect(raw.objects.map((o) => o.key)).toEqual([`u/${userId}/notion/abc/pic.png`]);

    expect((await deps.files.list(userId, null, 10)).keys).toEqual(["notion/abc/pic.png"]);
    const viaHttp = await app.request(`${ORIGIN}/api/files`, {
      headers: { Authorization: `Bearer ${writeToken}` },
    });
    expect(await viaHttp.json()).toEqual({ keys: ["notion/abc/pic.png"], nextCursor: null });
    expect((await deps.files.list("someone-else", null, 10)).keys).toEqual([]);
    expect(await deps.files.get("someone-else", "notion/abc/pic.png")).toBeNull();
  });

  it("put and delete report sizes", async () => {
    const { deps, userId } = await testApp();
    expect(await deps.files.put(userId, "a.bin", new ArrayBuffer(7), "x/y")).toEqual({
      size: 7,
      previousSize: 0,
    });
    expect(await deps.files.put(userId, "a.bin", new ArrayBuffer(3), "x/y")).toEqual({
      size: 3,
      previousSize: 7,
    });
    expect(await deps.files.delete("someone-else", "a.bin")).toBe(0);
    expect(await deps.files.delete(userId, "a.bin")).toBe(3);
    expect(await deps.files.delete(userId, "a.bin")).toBe(0);
    expect(await deps.files.get(userId, "a.bin")).toBeNull();
  });

  it("counts storage: overwrite does not double count and delete gives bytes back (Review Focus 5)", async () => {
    const { app, deps, userId, cookie, writeToken } = await testApp();
    const used = async () => (await deps.notes.getUser(userId))?.bytesUsed;
    const put = (bytes: number) =>
      app.request(`${ORIGIN}/api/files/doc.bin`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${writeToken}`, "Content-Type": "application/pdf" },
        body: new Uint8Array(bytes),
      });

    expect((await put(100)).status).toBe(204);
    expect(await used()).toBe(100);

    expect((await put(40)).status).toBe(204);
    expect(await used()).toBe(40);

    // A rejected upload changes nothing.
    const rejected = await app.request(`${ORIGIN}/api/files/huge.bin`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${writeToken}`,
        "Content-Length": String(25 * 1024 * 1024 + 1),
      },
      body: new Uint8Array([1]),
    });
    expect(rejected.status).toBe(413);
    const streamed = await app.request(`${ORIGIN}/api/files/doc.bin`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${writeToken}` },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          const chunk = new Uint8Array(1024 * 1024);
          for (let i = 0; i < 25; i++) controller.enqueue(chunk);
          controller.enqueue(new Uint8Array([1]));
          controller.close();
        },
      }),
      // @ts-expect-error duplex is needed for streaming body in fetch Request
      duplex: "half",
    });
    expect(streamed.status).toBe(413);
    expect(await used()).toBe(40);

    const del = await app.request(`${ORIGIN}/api/files/doc.bin`, {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    expect(del.status).toBe(204);
    expect(await used()).toBe(0);
    const gone = await app.request(`${ORIGIN}/files/doc.bin`, { headers: { Cookie: cookie } });
    expect(gone.status).toBe(404);

    const missing = await app.request(`${ORIGIN}/api/files/doc.bin`, {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    expect(missing.status).toBe(204);
    expect(await used()).toBe(0);
  });

  it("guards DELETE: session only, origin and key", async () => {
    const { app, deps, userId, cookie, readToken, writeToken } = await testApp();
    await app.request(`${ORIGIN}/api/files/keep.txt`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${writeToken}`, "Content-Type": "text/plain" },
      body: "keep",
    });
    const del = (headers: Record<string, string>, key = "keep.txt") =>
      app.request(`${ORIGIN}/api/files/${key}`, { method: "DELETE", headers });

    expect((await del({})).status).toBe(401);
    expect((await del({ Authorization: `Bearer ${readToken}` })).status).toBe(403);
    expect((await del({ Cookie: cookie })).status).toBe(403);
    expect((await del({ Cookie: cookie, Origin: "https://evil.example" })).status).toBe(403);
    expect((await del({ Authorization: `Bearer ${writeToken}` })).status).toBe(403);
    expect((await del({ Cookie: cookie, Origin: ORIGIN }, "..%2Fx")).status).toBe(400);

    expect(await deps.files.get(userId, "keep.txt")).not.toBeNull();
    expect((await deps.notes.getUser(userId))?.bytesUsed).toBe(4);
  });

  it("deleteAll removes 1,200 objects for the user and none of another user's", async () => {
    const { deps, userId } = await testApp();
    const body = new ArrayBuffer(1);
    for (let start = 0; start < 1200; start += 100) {
      await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          deps.files.put(userId, `bulk/f${start + i}.bin`, body, "application/octet-stream"),
        ),
      );
    }
    await deps.files.put("other-user", "bulk/f0.bin", body, "application/octet-stream");
    await deps.files.put("other-user", "mine.txt", body, "text/plain");
    // A user id that merely starts with the same characters is a different user.
    await deps.files.put(`${userId}x`, "near.txt", body, "text/plain");

    let count = 0;
    let cursor: string | null = null;
    do {
      const page = await deps.files.list(userId, cursor, 1000);
      count += page.keys.length;
      cursor = page.nextCursor;
    } while (cursor);
    expect(count).toBe(1200);

    await deps.files.deleteAll(userId);

    expect((await deps.files.list(userId, null, 1000)).keys).toEqual([]);
    expect((await env.FILES.list({ prefix: `u/${userId}/` })).objects).toHaveLength(0);
    expect((await deps.files.list("other-user", null, 1000)).keys.sort()).toEqual([
      "bulk/f0.bin",
      "mine.txt",
    ]);
    expect((await deps.files.list(`${userId}x`, null, 1000)).keys).toEqual(["near.txt"]);
  });
});
