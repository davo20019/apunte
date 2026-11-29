import type { Note, NoteSummary, Scope, TokenInfo } from "../server/types.js";

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown, message = `API request failed (${status})`) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

async function request(path: string, method = "GET", body?: unknown): Promise<Response> {
  return fetch(path, {
    method,
    credentials: "same-origin",
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

async function json<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await request(path, method, body);
  const data = await readBody(response);
  if (!response.ok) throw new ApiError(response.status, data);
  return data as T;
}

async function empty(path: string, method: string, body?: unknown): Promise<void> {
  await json(path, method, body);
}

const notePath = (id: string) => `/api/notes/${encodeURIComponent(id)}`;

export const api = {
  me: () => json<{ signedIn: boolean; hasOwner: boolean }>("/api/auth/me"),
  list(q?: string, cursor?: string) {
    const params = new URLSearchParams();
    if (q !== undefined) params.set("q", q);
    if (cursor !== undefined) params.set("cursor", cursor);
    const query = params.toString();
    return json<{ notes: NoteSummary[]; nextCursor: string | null }>(
      `/api/notes${query ? `?${query}` : ""}`,
    );
  },
  get: (id: string) => json<Note>(notePath(id)),
  async put(
    id: string,
    body: string,
    version: number,
  ): Promise<{ ok: true; note: Note } | { ok: false; conflict: Note }> {
    const response = await request(notePath(id), "PUT", { body, version });
    const data = await readBody(response);
    if (response.status === 409) return { ok: false, conflict: (data as { note: Note }).note };
    if (!response.ok) throw new ApiError(response.status, data);
    return { ok: true, note: data as Note };
  },
  remove: (id: string) => empty(notePath(id), "DELETE"),
  registerOptions: (input: { setupCode?: string; name: string }) =>
    json<{ challengeId: string; options: unknown }>("/api/auth/register/options", "POST", input),
  registerVerify: (input: {
    challengeId: string;
    name: string;
    response: unknown;
    setupCode?: string;
  }) => empty("/api/auth/register/verify", "POST", input),
  loginOptions: () =>
    json<{ challengeId: string; options: unknown }>("/api/auth/login/options", "POST"),
  loginVerify: (input: { challengeId: string; response: unknown }) =>
    empty("/api/auth/login/verify", "POST", input),
  logout: () => empty("/api/auth/logout", "POST"),
  listPasskeys: () =>
    json<Array<{ id: string; name: string; createdAt: number }>>("/api/auth/passkeys"),
  deletePasskey: (id: string) => empty(`/api/auth/passkeys/${encodeURIComponent(id)}`, "DELETE"),
  listTokens: () => json<TokenInfo[]>("/api/tokens"),
  createToken: (input: { name: string; scope: Scope }) =>
    json<{ token: string; info: TokenInfo }>("/api/tokens", "POST", input),
  revokeToken: (id: string) => empty(`/api/tokens/${encodeURIComponent(id)}`, "DELETE"),
};
