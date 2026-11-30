export interface Email {
  subject: string;
  text: string;
  html: string;
}

// Each email is written once, as paragraphs and at most one button, and sent
// as both plain text and simple HTML. No images, no tracking, no remote content.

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

interface Content {
  subject: string;
  heading: string;
  intro: string[];
  button?: { label: string; url: string };
  after?: string[];
}

const FOOTER =
  "Apunte: your notes, anywhere. You get this email because you have an Apunte account.";

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function render(c: Content): Email {
  const text = [
    c.heading,
    ...c.intro,
    ...(c.button ? [`${c.button.label}: ${c.button.url}`] : []),
    ...(c.after ?? []),
    "—",
    FOOTER,
  ].join("\n\n");

  const p = (s: string) =>
    `<p style="margin:0 0 16px;font-size:15px;line-height:1.5;color:#1d1d1f">${escapeHtml(s)}</p>`;
  const small = (s: string) =>
    `<p style="margin:0 0 12px;font-size:13px;line-height:1.5;color:#6e6e73">${escapeHtml(s)}</p>`;
  const button = c.button
    ? `<p style="margin:24px 0">` +
      `<a href="${escapeHtml(c.button.url)}" style="display:inline-block;padding:12px 20px;border-radius:10px;background:#1d1d1f;color:#ffffff;font-size:15px;font-weight:600;text-decoration:none">${escapeHtml(c.button.label)}</a></p>` +
      small(`Or open this link: ${c.button.url}`)
    : "";
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f5f5f7">
<div style="max-width:520px;margin:0 auto;padding:32px 24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<div style="background:#ffffff;border-radius:14px;padding:28px 24px">
<p style="margin:0 0 20px;font-size:13px;font-weight:600;letter-spacing:.02em;color:#6e6e73">Apunte</p>
<h1 style="margin:0 0 16px;font-size:20px;line-height:1.3;color:#1d1d1f">${escapeHtml(c.heading)}</h1>
${c.intro.map(p).join("\n")}
${button}
${(c.after ?? []).map(small).join("\n")}
</div>
<p style="margin:16px 4px 0;font-size:12px;line-height:1.5;color:#86868b">${escapeHtml(FOOTER)}</p>
</div></body></html>`;

  return { subject: c.subject, text, html };
}

export function finishEmail(url: string): Email {
  return render({
    subject: "Finish setting up Apunte",
    heading: "You're one step away",
    intro: [
      "Thanks for paying for Apunte. Your account is ready, but it doesn't have a passkey yet, so you can't sign in.",
      "A passkey lets you sign in with your fingerprint, face or screen lock. No password to remember.",
    ],
    button: { label: "Create your passkey", url },
    after: ["This link works once and expires in 7 days."],
  });
}

export function inviteEmail(url: string): Email {
  return render({
    subject: "You're invited to Apunte",
    heading: "You're invited to Apunte",
    intro: [
      "Someone made you a free Apunte account. Apunte is a simple notes app: write, find and keep your notes on every device.",
      "Sign in with a passkey: your fingerprint, face or screen lock. No password to remember.",
    ],
    button: { label: "Create your passkey", url },
    after: ["This link works once and expires in 7 days."],
  });
}

export function recoverEmail(url: string): Email {
  return render({
    subject: "Get back into Apunte",
    heading: "Create a new passkey",
    intro: [
      "We got a request to get back into your Apunte account. Use the button below to make a new passkey on this device.",
    ],
    button: { label: "Create a new passkey", url },
    after: [
      "This link works once and expires in 15 minutes. For your safety, every device signed in to your account will be signed out. Your notes are not touched.",
      "This gets you back into your account. It does not unlock locked notes: those still need your lock password or recovery code.",
      "If you didn't ask for this, ignore this email. Nothing changes.",
    ],
  });
}

export function signinEmail(url: string): Email {
  return render({
    subject: "Sign in to Apunte",
    heading: "Sign in to Apunte",
    intro: ["Use the button below to sign in. No passkey needed this time."],
    button: { label: "Sign in", url },
    after: [
      "This link works once and expires in 15 minutes.",
      "If you didn't ask for this, ignore this email. Nothing changes.",
    ],
  });
}

// renewsOn reads like "November 29, 2027"; null for an account without a renewal date.
// free: an invited account, which has no plan to renew.
export function welcomeEmail(a: {
  appUrl: string;
  priceLabel: string;
  renewsOn: string | null;
  free?: boolean;
}): Email {
  return render({
    subject: "Welcome to Apunte",
    heading: "Welcome to Apunte",
    intro: [
      ...(a.free
        ? ["Your account is ready, and it's free."]
        : [
            "Your account is ready. Thanks for supporting a small, independent notes app.",
            a.renewsOn
              ? `Your plan (${a.priceLabel}) renews on ${a.renewsOn}. You'll get a reminder before then.`
              : `Your plan is ${a.priceLabel}.`,
          ]),
    ],
    button: { label: "Open Apunte", url: a.appUrl },
    after: [
      "On another device: sign in with the passkey you just made. Chrome signed in to the same Google account already has it; anywhere else, choose to use a phone and scan the QR code. Then add a passkey for that device in Settings.",
      ...(a.free
        ? []
        : ["To change your card, see invoices or cancel, go to Settings, then Manage billing."]),
      'Lost your passkeys? Use "Lost your passkey?" on the sign-in screen.',
    ],
  });
}

// deleteOn reads like "March 3, 2027".
export function lapsedEmail(a: { renewUrl: string; deleteOn: string }): Email {
  return render({
    subject: "Your Apunte plan ended",
    heading: "Your plan ended",
    intro: [
      "Your Apunte plan has ended. You can still sign in, read and export your notes, but you can't write new ones.",
      `If you don't renew, your account and notes will be deleted on ${a.deleteOn}.`,
    ],
    button: { label: "Renew", url: a.renewUrl },
  });
}

export function deleteWarningEmail(a: { renewUrl: string; deleteOn: string }): Email {
  return render({
    subject: "Your Apunte notes will be deleted in 7 days",
    heading: "Your notes will be deleted in 7 days",
    intro: [
      `Your plan ended and your account will be deleted on ${a.deleteOn}.`,
      "Renew to keep it, or sign in and export your notes first.",
    ],
    button: { label: "Renew", url: a.renewUrl },
  });
}
