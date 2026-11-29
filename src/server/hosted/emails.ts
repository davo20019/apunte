export interface Email {
  subject: string;
  text: string;
}

// Plain text only: no HTML, no tracking.

const dateFormat = new Intl.DateTimeFormat("en-US", {
  month: "long",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

// "March 3, 2027", in UTC.
export function longDate(ts: number): string {
  return dateFormat.format(new Date(ts));
}

export function finishEmail(url: string): Email {
  return {
    subject: "Finish setting up Apunte",
    text: `You paid for Apunte but have not created your passkey yet.\n\nFinish here: ${url}\n\nThe link works once and lasts 7 days.`,
  };
}

// renewsOn reads like "November 29, 2027"; null for an account without a renewal date.
export function welcomeEmail(a: {
  appUrl: string;
  priceLabel: string;
  renewsOn: string | null;
}): Email {
  const renews = a.renewsOn
    ? `Your plan (${a.priceLabel}) renews on ${a.renewsOn}. You get a reminder before it does.`
    : `Your plan is ${a.priceLabel}.`;
  return {
    subject: "Welcome to Apunte",
    text: [
      "Your Apunte account is ready.",
      `Sign in: ${a.appUrl}`,
      renews,
      "Card, invoices and cancelling are under Settings, Manage billing.",
      "On another device, sign in with the passkey you just made: Chrome with the same Google account has it, and elsewhere you can scan a QR code with your phone. Then add a passkey for that device in Settings.",
      "If you lose your passkeys, use Lost your passkey? on the sign-in screen.",
    ].join("\n\n"),
  };
}

export function recoverEmail(url: string): Email {
  return {
    subject: "Get back into Apunte",
    text: `Use this link to create a new passkey: ${url}\n\nIt works once and lasts 15 minutes. If you did not ask for it, ignore this email.`,
  };
}

// deleteOn reads like "March 3, 2027".
export function lapsedEmail(a: { renewUrl: string; deleteOn: string }): Email {
  return {
    subject: "Your Apunte plan ended",
    text: `Your plan ended. You can still read and export your notes, but not write.\n\nRenew: ${a.renewUrl}\n\nIf you do not renew, your account and notes will be deleted on ${a.deleteOn}.`,
  };
}

export function deleteWarningEmail(a: { renewUrl: string; deleteOn: string }): Email {
  return {
    subject: "Your Apunte notes will be deleted in 7 days",
    text: `Your plan ended and your account will be deleted on ${a.deleteOn}.\n\nRenew to keep it: ${a.renewUrl}\n\nOr sign in and export your notes first.`,
  };
}
