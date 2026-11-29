export interface Email {
  subject: string;
  text: string;
}

// Plain text only: no HTML, no tracking.

export function finishEmail(url: string): Email {
  return {
    subject: "Finish setting up Apunte",
    text: `You paid for Apunte but have not created your passkey yet.\n\nFinish here: ${url}\n\nThe link works once and lasts 7 days.`,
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
