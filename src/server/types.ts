import type { AccountStore } from "./hosted/account-store.js";
import type { Billing } from "./hosted/billing.js";
import type { Mailer } from "./hosted/mailer.js";
import type { FileStore } from "./store/file-store.js";
import type { NoteStore } from "./store/note-store.js";

export interface Note {
  id: string;
  userId: string;
  title: string;
  body: string;
  path: string | null;
  source: string | null;
  sourceRef: string | null;
  version: number;
  updatedBy: string; // "owner" | token id | "kindle"
  createdAt: number; // unix ms
  updatedAt: number; // unix ms
  deletedAt: number | null; // unix ms
}

export interface NoteSummary {
  id: string;
  title: string;
  path: string | null;
  updatedAt: number;
  updatedBy: string;
  snippet: string;
}

/** A note in Recently deleted. */
export interface TrashedNote extends NoteSummary {
  deletedAt: number;
}

export interface SaveNoteInput {
  id: string;
  body: string;
  baseVersion: number; // 0 = create
  actor: string;
  now: number;
  path?: string | null;
  source?: string | null;
  sourceRef?: string | null;
  createdAt?: number; // imports only
  updatedAt?: number; // imports only
  force?: boolean; // overwrite whatever is there, undelete
}

export type SaveResult = { ok: true; note: Note } | { ok: false; conflict: Note };

export type Scope = "read" | "write";

export interface TokenInfo {
  id: string;
  name: string;
  scope: Scope;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export type Principal =
  | { kind: "session"; userId: string }
  | { kind: "token"; userId: string; tokenId: string; scope: Scope };

export interface Passkey {
  id: string;
  userId: string;
  publicKey: Uint8Array;
  counter: number;
  name: string;
  createdAt: number;
}

export interface User {
  id: string;
  email: string | null;
  plan: "owner" | "paid" | "invited";
  status: "active" | "lapsed";
  paidUntil: number | null; // unix ms
  billingCustomerId: string | null;
  billingSubId: string | null;
  bytesUsed: number;
  lapsedAt: number | null; // unix ms
  createdAt: number; // unix ms
}

// Set only when the install sells accounts; self-host leaves it null.
export interface HostedDeps {
  billing: Billing;
  mailer: Mailer;
  accounts: AccountStore;
  appUrl: string; // e.g. "https://app.example.com", no trailing slash
  priceLabel: string; // shown on the buy button and at checkout
  clientIp: (req: Request) => string;
}

export interface Deps {
  notes: NoteStore;
  files: FileStore;
  setupCode: string | null;
  now: () => number;
  hosted: HostedDeps | null;
}
