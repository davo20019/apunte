import type { User } from "../types.js";

export type LinkKind = "checkout" | "claim" | "finish" | "recover";

export interface Link {
  userId: string | null;
  kind: LinkKind;
  ref: string | null;
  expiresAt: number; // unix ms; the link is dead from this moment on
  usedAt: number | null;
}

export interface AccountStore {
  // null if the email or the customer is already taken. The email is stored trimmed and lowercased.
  createPaidUser(u: {
    id: string;
    email: string;
    customerId: string;
    subscriptionId: string;
    paidUntil: number;
    now: number;
  }): Promise<User | null>;
  findUserByEmail(email: string): Promise<User | null>;
  findUserByCustomer(customerId: string): Promise<User | null>;
  // paid_until = max(old, new); status active; lapsed_at and delete_warned_at cleared.
  extendPaid(userId: string, paidUntil: number, subscriptionId: string): Promise<void>;
  // Refund or chargeback: status lapsed, lapsed_at = now, paid_until = min(old, now).
  lapseNow(userId: string, now: number): Promise<void>;
  // The plan ran out: status lapsed, lapsed_at = now, paid_until untouched.
  markLapsed(userId: string, now: number): Promise<void>;

  putLink(tokenHash: string, link: Omit<Link, "usedAt">): Promise<void>;
  getLink(tokenHash: string): Promise<Link | null>;
  // true only for the one caller that flips it from unused and unexpired.
  useLink(tokenHash: string, now: number): Promise<boolean>;
  deleteLinksFor(userId: string): Promise<void>;

  // Records the event; true if it was already recorded.
  seenEvent(eventId: string, now: number): Promise<boolean>;
  isDeletedCustomer(customerId: string): Promise<boolean>;
  // All rows for the user in every table; writes the tombstone if the user has a customer id.
  deleteUser(userId: string, now: number): Promise<void>;

  // Rate-limit counter; returns the count in the current window. Windows are at most a day.
  hit(key: string, windowSec: number, now: number): Promise<number>;

  // Each job query returns a bounded batch, oldest first; the next run picks up the rest.
  usersNeedingFinishEmail(now: number): Promise<User[]>; // paid, no passkey, created >= 10 min ago, finish_sent_at null
  markFinishSent(userId: string, now: number): Promise<void>;
  usersToLapse(now: number): Promise<User[]>; // paid, status active, paid_until + 14 days < now
  usersToWarn(now: number): Promise<User[]>; // lapsed, lapsed_at + 83 days <= now, delete_warned_at null
  markWarned(userId: string, now: number): Promise<void>;
  usersToDelete(now: number): Promise<User[]>; // lapsed, lapsed_at + 90 days <= now
}
