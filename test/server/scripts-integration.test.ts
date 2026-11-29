import { describe, expect, it } from "vitest";
import { ApiClient } from "../../scripts/lib/client.js";
import { testApp } from "./helpers.js";

const ORIGIN = "https://apunte.example";

describe("ApiClient integration against real server routes", () => {
  it("putNote returns created then exists on 409, and round-trips files and lists", async () => {
    const { app, writeToken } = await testApp();
    const fetchViaApp: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return Promise.resolve(app.request(url, init));
    };

    const client = new ApiClient(ORIGIN, writeToken, fetchViaApp);
    const id = "11111111-1111-4111-8111-111111111111";

    expect(
      await client.putNote(id, {
        body: "# Imported\nbody",
        version: 0,
        path: "Work/Ideas",
        source: "notion",
        sourceRef: id,
      }),
    ).toBe("created");

    // Second put with version 0 gets 409 -> "exists"
    expect(
      await client.putNote(id, {
        body: "# Imported again",
        version: 0,
        source: "notion",
        sourceRef: id,
      }),
    ).toBe("exists");

    // Note count stays 1
    const listed = await client.listNotes();
    expect(listed.notes).toHaveLength(1);
    expect(listed.notes[0]?.path).toBe("Work/Ideas");

    const fetched = await client.getNote(id);
    expect(fetched.body).toBe("# Imported\nbody");

    // File put, list, get round-trip
    const bytes = new Uint8Array([9, 8, 7, 6]);
    await client.putFile("notion/0123456789abcdef/pic.png", bytes, "image/png");
    const fileList = await client.listFiles();
    expect(fileList.keys).toEqual(["notion/0123456789abcdef/pic.png"]);
    expect(await client.getFile("notion/0123456789abcdef/pic.png")).toEqual(bytes);
  });
});
