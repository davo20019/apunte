import type { User } from "../types.js";

export type LinkKind = "checkout" | "claim" | "finish" | "recover" | "signin";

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
  // A free account the owner invited; null if the email is taken.
  createInvitedUser(u: { id: string; email: string; now: number }): Promise<User | null>;
  // Invited accounts, newest first.
  listInvited(): Promise<User[]>;
  // Ends an invite for someone who already joined: the account becomes an ordinary lapsed one
  // (read and export only, renew to write). Does nothing unless the plan is invited.
  endInvite(userId: string, now: number): Promise<void>;
  findUserByEmail(email: string): Promise<User | null>;
  findUserByCustomer(customerId: string): Promise<User | null>;
  // paid_until = max(old, new); status active; lapsed_at and delete_warned_at cleared.
  // Does nothing for a subscription whose payment was reversed, or when a lapsed
  // account would get a paid_until that is already over (a late, old event).
  extendPaid(
    userId: string,
    paidUntil: number,
    subscriptionId: string,
    now?: number,
  ): Promise<void>;
  // Refund or chargeback: status lapsed, lapsed_at = now, paid_until = min(old, now).
  // Remembers the subscription, so a late payment event for it cannot undo this.
  lapseNow(userId: string, now: number): Promise<void>;
  // The plan ran out: status lapsed, lapsed_at = now, paid_until untouched.
  // Does nothing unless grace is really over at `now`.
  markLapsed(userId: string, now: number): Promise<void>;

  putLink(tokenHash: string, link: Omit<Link, "usedAt">): Promise<void>;
  getLink(tokenHash: string): Promise<Link | null>;
  // true only for the one caller that flips it from unused and unexpired.
  useLink(tokenHash: string, now: number): Promise<boolean>;
  deleteLinksFor(userId: string): Promise<void>;

  // Records the event; true if it was already recorded.
  seenEvent(eventId: string, now: number): Promise<boolean>;
  // Takes the record back, so a retry of an event that failed half way is applied.
  forgetEvent(eventId: string): Promise<void>;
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
