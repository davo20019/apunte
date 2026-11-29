import { GRACE_MS } from "../account.js";
import type { Deps, User } from "../types.js";
import { deleteWarningEmail, lapsedEmail } from "./emails.js";
import { sendFinish } from "./recovery.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DELETE_AFTER_MS = 90 * DAY_MS;
// Each store query hands back a bounded batch; one run takes at most this many.
const MAX_BATCHES = 10;

const dateFormat = new Intl.DateTimeFormat("en-US", {
  month: "long",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

// "March 3, 2027", in UTC.
function day(ts: number): string {
  return dateFormat.format(new Date(ts));
}

// Ends the subscription, then removes the files, then every row. The customer id
// stays behind as a tombstone so a late billing event cannot bring the account back.
export async function deleteAccount(deps: Deps, user: User, now: number): Promise<void> {
  if (!deps.hosted) throw new Error("hosted mode is off");
  if (user.billingSubId) {
    try {
      await deps.hosted.billing.cancelNow(user.billingSubId);
    } catch {
      // Already cancelled, or the provider is down: the account still goes.
    }
  }
  await deps.files.deleteAll(user.id);
  await deps.hosted.accounts.deleteUser(user.id, now);
}

// Works through a job's queue batch by batch. Each user stands alone: a failure
// is skipped for this run and comes up again in the next, because the step that
// would take the user off the queue has not happened.
async function each(
  next: () => Promise<User[]>,
  handle: (user: User) => Promise<boolean>,
): Promise<number> {
  const tried = new Set<string>();
  let done = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    let batch: User[];
    try {
      batch = (await next()).filter((u) => !tried.has(u.id));
    } catch {
      break;
    }
    if (batch.length === 0) break;
    for (const user of batch) {
      tried.add(user.id);
      try {
        if (await handle(user)) done += 1;
      } catch {
        // Next run.
      }
    }
  }
  return done;
}

export async function runJobs(
  deps: Deps,
  now: number,
): Promise<{ finish: number; lapsed: number; warned: number; deleted: number }> {
  if (!deps.hosted) return { finish: 0, lapsed: 0, warned: 0, deleted: 0 };
  const { accounts, mailer, appUrl } = deps.hosted;
  const renewUrl = `${appUrl}/settings`;
  // The lists are read once per batch, and mail and billing calls take time: someone
  // on a list may have renewed since. Each step looks at the account again first.
  const fresh = async (listed: User): Promise<User | null> => {
    const user = await deps.notes.getUser(listed.id);
    return user?.plan === "paid" ? user : null;
  };

  // Mail first, mark second: if the mail fails the mark is not set, and the next run retries.
  const finish = await each(
    () => accounts.usersNeedingFinishEmail(now),
    async (user) => {
      await sendFinish(deps, user);
      await accounts.markFinishSent(user.id, now);
      return true;
    },
  );

  // The account is read-only from the moment grace runs out, whatever its status says
  // (see accountState), so waiting for the mail to go through locks nobody in or out.
  const lapsed = await each(
    () => accounts.usersToLapse(now),
    async (listed) => {
      const user = await fresh(listed);
      if (
        user?.status !== "active" ||
        user.paidUntil === null ||
        user.paidUntil + GRACE_MS >= now
      ) {
        return false;
      }
      if (user.email) {
        await mailer.send({
          to: user.email,
          ...lapsedEmail({ renewUrl, deleteOn: day(now + DELETE_AFTER_MS) }),
        });
      }
      // The store checks once more, in case they renewed while the mail went out.
      await accounts.markLapsed(user.id, now);
      return true;
    },
  );

  const warned = await each(
    () => accounts.usersToWarn(now),
    async (listed) => {
      const user = await fresh(listed);
      if (user?.status !== "lapsed" || user.lapsedAt === null) return false;
      if (user.email) {
        await mailer.send({
          to: user.email,
          ...deleteWarningEmail({
            renewUrl,
            deleteOn: day((user.lapsedAt ?? now) + DELETE_AFTER_MS),
          }),
        });
      }
      await accounts.markWarned(user.id, now);
      return true;
    },
  );

  const deleted = await each(
    () => accounts.usersToDelete(now),
    async (listed) => {
      const user = await fresh(listed);
      if (
        user?.status !== "lapsed" ||
        user.lapsedAt === null ||
        user.lapsedAt + DELETE_AFTER_MS > now
      ) {
        return false;
      }
      await deleteAccount(deps, user, now);
      return true;
    },
  );

  return { finish, lapsed, warned, deleted };
}
