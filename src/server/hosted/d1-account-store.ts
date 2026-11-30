import { rowToUser, type UserRow } from "../store/d1-note-store.js";
import type { User } from "../types.js";
import type { AccountStore, Link, LinkKind } from "./account-store.js";

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const FINISH_AFTER_MS = 10 * MINUTE_MS;
const GRACE_MS = 14 * DAY_MS;
const WARN_AFTER_MS = 83 * DAY_MS;
const DELETE_AFTER_MS = 90 * DAY_MS;
// How many accounts one run of a job handles; the rest wait for the next run.
const JOB_BATCH = 50;

interface LinkRow {
  user_id: string | null;
  kind: LinkKind;
  ref: string | null;
  expires_at: number;
  used_at: number | null;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export class D1AccountStore implements AccountStore {
  constructor(private readonly db: D1Database) {}

  private async users(sql: string, ...binds: (string | number)[]): Promise<User[]> {
    const { results } = await this.db
      .prepare(sql)
      .bind(...binds)
      .all<UserRow>();
    return results.map(rowToUser);
  }

  private async user(sql: string, bind: string): Promise<User | null> {
    const row = await this.db.prepare(sql).bind(bind).first<UserRow>();
    return row ? rowToUser(row) : null;
  }

  async createPaidUser(u: {
    id: string;
    email: string;
    customerId: string;
    subscriptionId: string;
    paidUntil: number;
    now: number;
  }): Promise<User | null> {
    // OR IGNORE: a taken email, customer or id leaves the table as it was.
    const res = await this.db
      .prepare(
        // The tombstone check is part of the insert, so a deletion cannot slip in between.
        `INSERT OR IGNORE INTO users
           (id, created_at, email, plan, status, paid_until, billing_customer_id, billing_sub_id)
         SELECT ?, ?, ?, 'paid', 'active', ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM deleted_accounts WHERE billing_customer_id = ?)`,
      )
      .bind(
        u.id,
        u.now,
        normalizeEmail(u.email),
        u.paidUntil,
        u.customerId,
        u.subscriptionId,
        u.customerId,
      )
      .run();
    if (res.meta.changes !== 1) return null;
    return this.user("SELECT * FROM users WHERE id = ?", u.id);
  }

  async createInvitedUser(u: { id: string; email: string; now: number }): Promise<User | null> {
    const res = await this.db
      .prepare(
        `INSERT OR IGNORE INTO users (id, created_at, email, plan, status)
         VALUES (?, ?, ?, 'invited', 'active')`,
      )
      .bind(u.id, u.now, normalizeEmail(u.email))
      .run();
    if (res.meta.changes !== 1) return null;
    return this.user("SELECT * FROM users WHERE id = ?", u.id);
  }

  async listInvited(): Promise<User[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM users WHERE plan = 'invited' ORDER BY created_at DESC LIMIT 200")
      .all<UserRow>();
    return results.map(rowToUser);
  }

  async endInvite(userId: string, now: number): Promise<void> {
    await this.db
      .prepare(
        `UPDATE users SET plan = 'paid', status = 'lapsed', paid_until = ?, lapsed_at = ?
         WHERE id = ? AND plan = 'invited'`,
      )
      .bind(now, now, userId)
      .run();
  }

  async findUserByEmail(email: string): Promise<User | null> {
    return this.user("SELECT * FROM users WHERE email = ?", normalizeEmail(email));
  }

  async findUserByCustomer(customerId: string): Promise<User | null> {
    return this.user("SELECT * FROM users WHERE billing_customer_id = ?", customerId);
  }

  async extendPaid(
    userId: string,
    paidUntil: number,
    subscriptionId: string,
    now: number = Date.now(),
  ): Promise<void> {
    // Two things must not bring an account back: a late event for the subscription
    // that was refunded, and an old event whose period is already over (it would
    // also restart the 90-day deletion clock).
    await this.db
      .prepare(
        `UPDATE users
         SET paid_until = CASE WHEN paid_until IS NULL OR paid_until < ? THEN ? ELSE paid_until END,
             billing_sub_id = ?,
             status = 'active',
             lapsed_at = NULL,
             delete_warned_at = NULL,
             reversed_sub_id = NULL
         WHERE id = ? AND plan = 'paid'
           AND (reversed_sub_id IS NULL OR reversed_sub_id <> ?)
           AND (status = 'active' OR ? > ?)`,
      )
      .bind(paidUntil, paidUntil, subscriptionId, userId, subscriptionId, paidUntil, now)
      .run();
  }

  async lapseNow(userId: string, now: number): Promise<void> {
    // An account that is already lapsed keeps its lapsed_at, so its deletion date does not move.
    await this.db
      .prepare(
        `UPDATE users
         SET paid_until = CASE WHEN paid_until IS NULL OR paid_until > ? THEN ? ELSE paid_until END,
             lapsed_at = CASE WHEN status = 'lapsed' AND lapsed_at IS NOT NULL THEN lapsed_at ELSE ? END,
             reversed_sub_id = COALESCE(billing_sub_id, reversed_sub_id),
             status = 'lapsed'
         WHERE id = ? AND plan = 'paid'`,
      )
      .bind(now, now, now, userId)
      .run();
  }

  async markLapsed(userId: string, now: number): Promise<void> {
    await this.db
      .prepare(
        // Checked again here: the caller's list may be stale, and the user may have renewed.
        `UPDATE users SET status = 'lapsed', lapsed_at = ?
         WHERE id = ? AND plan = 'paid' AND status = 'active'
           AND paid_until IS NOT NULL AND paid_until + ? < ?`,
      )
      .bind(now, userId, GRACE_MS, now)
      .run();
  }

  async putLink(tokenHash: string, link: Omit<Link, "usedAt">): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO links (token_hash, user_id, kind, ref, expires_at, used_at)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      )
      .bind(tokenHash, link.userId, link.kind, link.ref, link.expiresAt)
      .run();
  }

  async getLink(tokenHash: string): Promise<Link | null> {
    const row = await this.db
      .prepare("SELECT user_id, kind, ref, expires_at, used_at FROM links WHERE token_hash = ?")
      .bind(tokenHash)
      .first<LinkRow>();
    if (!row) return null;
    return {
      userId: row.user_id,
      kind: row.kind,
      ref: row.ref,
      expiresAt: row.expires_at,
      usedAt: row.used_at,
    };
  }

  async useLink(tokenHash: string, now: number): Promise<boolean> {
    // One statement decides the winner, however many callers race.
    const res = await this.db
      .prepare(
        "UPDATE links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
      )
      .bind(now, tokenHash, now)
      .run();
    return res.meta.changes === 1;
  }

  async deleteLinksFor(userId: string): Promise<void> {
    await this.db.prepare("DELETE FROM links WHERE user_id = ?").bind(userId).run();
  }

  async seenEvent(eventId: string, now: number): Promise<boolean> {
    const res = await this.db
      .prepare("INSERT OR IGNORE INTO billing_events (id, at) VALUES (?, ?)")
      .bind(eventId, now)
      .run();
    return res.meta.changes === 0;
  }

  async forgetEvent(eventId: string): Promise<void> {
    await this.db.prepare("DELETE FROM billing_events WHERE id = ?").bind(eventId).run();
  }

  async isDeletedCustomer(customerId: string): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT 1 AS found FROM deleted_accounts WHERE billing_customer_id = ?")
      .bind(customerId)
      .first<{ found: number }>();
    return row !== null;
  }

  async deleteUser(userId: string, now: number): Promise<void> {
    // One batch, so the account is either all there or all gone. Deleting notes
    // also clears them from the search index through the notes_ad trigger.
    await this.db.batch([
      this.db
        .prepare(
          `INSERT OR IGNORE INTO deleted_accounts (billing_customer_id, deleted_at)
           SELECT billing_customer_id, ? FROM users
           WHERE id = ? AND billing_customer_id IS NOT NULL`,
        )
        .bind(now, userId),
      this.db.prepare("DELETE FROM notes WHERE user_id = ?").bind(userId),
      this.db.prepare("DELETE FROM tokens WHERE user_id = ?").bind(userId),
      this.db.prepare("DELETE FROM passkeys WHERE user_id = ?").bind(userId),
      this.db.prepare("DELETE FROM lock_wraps WHERE user_id = ?").bind(userId),
      this.db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId),
      this.db.prepare("DELETE FROM links WHERE user_id = ?").bind(userId),
      this.db.prepare("DELETE FROM users WHERE id = ?").bind(userId),
    ]);
  }

  async hit(key: string, windowSec: number, now: number): Promise<number> {
    const windowMs = windowSec * 1000;
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const [, counted] = await this.db.batch<{ count: number }>([
      this.db.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(now - 2 * DAY_MS),
      this.db
        .prepare(
          `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
           ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1
           RETURNING count`,
        )
        .bind(key, windowStart),
    ]);
    return counted?.results[0]?.count ?? 1;
  }

  async usersNeedingFinishEmail(now: number): Promise<User[]> {
    return this.users(
      `SELECT * FROM users
       WHERE plan = 'paid' AND finish_sent_at IS NULL AND created_at + ? <= ?
         AND NOT EXISTS (SELECT 1 FROM passkeys WHERE passkeys.user_id = users.id)
       ORDER BY created_at ASC, id ASC LIMIT ?`,
      FINISH_AFTER_MS,
      now,
      JOB_BATCH,
    );
  }

  async markFinishSent(userId: string, now: number): Promise<void> {
    await this.db
      .prepare("UPDATE users SET finish_sent_at = ? WHERE id = ?")
      .bind(now, userId)
      .run();
  }

  async usersToLapse(now: number): Promise<User[]> {
    return this.users(
      `SELECT * FROM users
       WHERE plan = 'paid' AND status = 'active' AND paid_until IS NOT NULL AND paid_until + ? < ?
       ORDER BY paid_until ASC, id ASC LIMIT ?`,
      GRACE_MS,
      now,
      JOB_BATCH,
    );
  }

  async usersToWarn(now: number): Promise<User[]> {
    return this.users(
      `SELECT * FROM users
       WHERE plan = 'paid' AND status = 'lapsed' AND delete_warned_at IS NULL AND lapsed_at + ? <= ?
       ORDER BY lapsed_at ASC, id ASC LIMIT ?`,
      WARN_AFTER_MS,
      now,
      JOB_BATCH,
    );
  }

  async markWarned(userId: string, now: number): Promise<void> {
    await this.db
      .prepare("UPDATE users SET delete_warned_at = ? WHERE id = ?")
      .bind(now, userId)
      .run();
  }

  async usersToDelete(now: number): Promise<User[]> {
    return this.users(
      `SELECT * FROM users
       WHERE plan = 'paid' AND status = 'lapsed' AND lapsed_at + ? <= ?
       ORDER BY lapsed_at ASC, id ASC LIMIT ?`,
      DELETE_AFTER_MS,
      now,
      JOB_BATCH,
    );
  }
}
