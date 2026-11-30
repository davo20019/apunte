import type { Note, NoteSummary } from "../../src/server/types";

export interface PutNoteInput {
  body: string;
  version: number;
  path?: string | null;
  source?: string | null;
  sourceRef?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

/** Thin client for the Apunte HTTP API, used by the import and export scripts. */
export class ApiClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(baseUrl: string, token: string, fetchImpl?: typeof fetch) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
    // Wrapped so the global fetch is never called with this client as `this`.
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  /** Returns "exists" when the server answers 409 (the note is already there, or locked). */
  async putNote(id: string, input: PutNoteInput, force?: boolean): Promise<"created" | "exists"> {
    const outcome = await this.putNoteOutcome(id, input, force);
    return outcome === "created" ? "created" : "exists";
  }

  /**
   * Like putNote, but tells a locked note apart: "locked" when the note is there and locked.
   * No token may change a locked note, not even with force.
   */
  async putNoteOutcome(
    id: string,
    input: PutNoteInput,
    force?: boolean,
  ): Promise<"created" | "exists" | "locked"> {
    const res = await this.send("PUT", `/api/notes/${id}${force ? "?force=1" : ""}`, {
      contentType: "application/json",
      body: JSON.stringify(input),
    });
    if (res.status === 409) {
      const answer = (await res.json().catch(() => null)) as { error?: unknown } | null;
      return answer?.error === "locked" ? "locked" : "exists";
    }
    await this.check(res, `PUT note ${id}`);
    await res.body?.cancel();
    return "created";
  }

  async putFile(key: string, data: Uint8Array, contentType: string): Promise<void> {
    const res = await this.send("PUT", `/api/files/${key}`, {
      contentType,
      body: data as Uint8Array<ArrayBuffer>,
    });
    await this.check(res, `PUT file ${key}`);
    await res.body?.cancel();
  }

  async listNotes(cursor?: string): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
    const res = await this.send(
      "GET",
      `/api/notes${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    await this.check(res, "GET notes");
    return (await res.json()) as { notes: NoteSummary[]; nextCursor: string | null };
  }

  async getNote(id: string): Promise<Note> {
    const res = await this.send("GET", `/api/notes/${id}`);
    await this.check(res, `GET note ${id}`);
    return (await res.json()) as Note;
  }

  async listFiles(cursor?: string): Promise<{ keys: string[]; nextCursor: string | null }> {
    const res = await this.send(
      "GET",
      `/api/files${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    await this.check(res, "GET files");
    return (await res.json()) as { keys: string[]; nextCursor: string | null };
  }

  async getFile(key: string): Promise<Uint8Array> {
    const res = await this.send("GET", `/files/${key}`);
    await this.check(res, `GET file ${key}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  private send(
    method: string,
    path: string,
    payload?: { contentType: string; body: BodyInit },
  ): Promise<Response> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}` };
    if (payload) headers["Content-Type"] = payload.contentType;
    return this.fetchImpl(`${this.baseUrl}${path}`, { method, headers, body: payload?.body });
  }

  private async check(res: Response, what: string): Promise<void> {
    if (res.ok) return;
    const text = await res.text().catch(() => "");
    throw new Error(`${what} failed: ${res.status}${text ? ` ${text.slice(0, 200)}` : ""}`);
  }
}
