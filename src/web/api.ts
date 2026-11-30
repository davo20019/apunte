import type { Note, NoteSummary, Scope, TokenInfo, TrashedNote } from "../server/types.js";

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

export interface MeAccount {
  email: string | null;
  plan: "owner" | "paid" | "invited";
  state: "active" | "grace" | "lapsed";
  paidUntil: number | null;
  bytesUsed: number;
}

export interface MeResponse {
  signedIn: boolean;
  hasOwner?: boolean;
  hosted: boolean;
  priceLabel?: string;
  account?: MeAccount;
}

const ERROR_COPY: Record<string, string> = {
  storage_full: "Storage is full.",
  note_limit: "You have reached the note limit.",
  token_limit: "You have reached the token limit.",
  passkey_limit: "You have reached the passkey limit.",
  rate_limited: "Too many tries. Wait a bit.",
  invalid_email: "That email does not look right.",
  account_exists: "You already have an account. Sign in.",
};

/** The server's `{ error }` code, or null when the failure was not an API error. */
export function errorCode(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null;
  const code = (err.body as { error?: unknown } | null)?.error;
  return typeof code === "string" ? code : null;
}

/** One plain line for a known error code, otherwise the fallback. */
export function errorText(err: unknown, fallback: string): string {
  const code = typeof err === "string" ? err : errorCode(err);
  return (code && ERROR_COPY[code]) || fallback;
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
  me: () => json<MeResponse>("/api/auth/me"),
  list(q?: string, cursor?: string, folder?: string) {
    const params = new URLSearchParams();
    if (q !== undefined) params.set("q", q);
    if (cursor !== undefined) params.set("cursor", cursor);
    if (folder !== undefined) params.set("folder", folder);
    const query = params.toString();
    return json<{ notes: NoteSummary[]; nextCursor: string | null }>(
      `/api/notes${query ? `?${query}` : ""}`,
    );
  },
  folders: () => json<{ folders: { path: string; count: number }[] }>("/api/folders"),
  get: (id: string) => json<Note>(notePath(id)),
  /** Saves a note; `path` moves it to that folder (null: no folder), left out keeps it. */
  async put(
    id: string,
    body: string,
    version: number,
    path?: string | null,
  ): Promise<{ ok: true; note: Note } | { ok: false; conflict: Note }> {
    const response = await request(
      notePath(id),
      "PUT",
      path === undefined ? { body, version } : { body, version, path },
    );
    const data = await readBody(response);
    if (response.status === 409) return { ok: false, conflict: (data as { note: Note }).note };
    if (!response.ok) throw new ApiError(response.status, data);
    return { ok: true, note: data as Note };
  },
  remove: (id: string) => empty(notePath(id), "DELETE"),
  trash: (cursor?: string) =>
    json<{ notes: TrashedNote[]; nextCursor: string | null }>(
      `/api/trash${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
    ),
  trashCount: () => json<{ count: number }>("/api/trash/count"),
  trashNote: (id: string) => json<Note>(`/api/trash/${encodeURIComponent(id)}`),
  restore: (id: string) => json<Note>(`${notePath(id)}/restore`, "POST"),
  /** Erases one note from Recently deleted, for good. */
  eraseTrashed: (id: string) => empty(`/api/trash/${encodeURIComponent(id)}`, "DELETE"),
  /** Erases everything in Recently deleted, for good. */
  eraseTrash: () => json<{ deleted: number }>("/api/trash", "DELETE"),
  /** Creates an imported note with its folder, source and dates; "exists" when it is already there. */
  async importNote(
    id: string,
    input: {
      body: string;
      version: 0;
      path: string | null;
      source: string;
      sourceRef: string;
      createdAt?: number;
      updatedAt?: number;
    },
  ): Promise<"created" | "exists"> {
    const response = await request(notePath(id), "PUT", input);
    const data = await readBody(response);
    if (response.status === 409) return "exists";
    if (!response.ok) throw new ApiError(response.status, data);
    return "created";
  },
  async putFile(key: string, data: Uint8Array, contentType: string): Promise<void> {
    const response = await fetch(`/api/files/${key}`, {
      method: "PUT",
      credentials: "same-origin",
      headers: { "Content-Type": contentType },
      body: data as Uint8Array<ArrayBuffer>,
    });
    const body = await readBody(response);
    if (!response.ok) throw new ApiError(response.status, body);
  },
  listFiles: (cursor?: string) =>
    json<{ keys: string[]; nextCursor: string | null }>(
      `/api/files${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
    ),
  async getFile(key: string): Promise<Uint8Array> {
    const response = await fetch(`/files/${key}`, { credentials: "same-origin" });
    if (!response.ok) throw new ApiError(response.status, await readBody(response));
    return new Uint8Array(await response.arrayBuffer());
  },
  registerOptions: (input: { setupCode?: string; name: string; email?: string }) =>
    json<{ challengeId: string; options: unknown }>("/api/auth/register/options", "POST", input),
  registerVerify: (input: {
    challengeId: string;
    name: string;
    response: unknown;
    setupCode?: string;
    email?: string;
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
  checkout: (email: string) => json<{ url: string }>("/api/hosted/checkout", "POST", { email }),
  welcome: (session: string) =>
    json<{ renewed: true } | { email: string }>("/api/hosted/welcome", "POST", { session }),
  claim: (token: string) =>
    json<{ email: string; kind: "finish" | "recover" }>("/api/hosted/claim", "POST", { token }),
  recover: (email: string) => json<{ ok: true }>("/api/hosted/recover", "POST", { email }),
  signinLink: (email: string) => json<{ ok: true }>("/api/hosted/signin-link", "POST", { email }),
  signin: (token: string) => json<{ ok: true }>("/api/hosted/signin", "POST", { token }),
  renew: () => json<{ url: string }>("/api/hosted/renew", "POST"),
  portal: () => json<{ url: string }>("/api/hosted/portal", "POST"),
  deleteAccount: (input: { challengeId: string; response: unknown }) =>
    empty("/api/hosted/delete-account", "POST", input),
  listInvites: () => json<{ invites: Invite[] }>("/api/hosted/invites"),
  invite: (email: string) => json<Invite>("/api/hosted/invites", "POST", { email }),
  endInvite: (id: string) =>
    json<{ removed: true } | { ended: true }>(
      `/api/hosted/invites/${encodeURIComponent(id)}`,
      "DELETE",
    ),
};

/** A free account the owner gave away. */
export interface Invite {
  id: string;
  email: string | null;
  createdAt: number;
  /** Made their passkey. */
  joined: boolean;
}
