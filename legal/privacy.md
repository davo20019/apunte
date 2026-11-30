Draft. Not reviewed by a lawyer.

# Privacy

This page says what the hosted version of Apunte, run by [OPERATOR], stores about you, where, and who can read it.

## What is stored

- **Your email address.** Used to create your account and to send the few emails listed below.
- **Your notes and attached files.** Notes you lock are encrypted on your device before they are sent; the server stores only their ciphertext and visible title.
- **Wrapped lock keys.** If you turn on locked notes, the server stores encrypted ("wrapped") copies of your account's lock key — one for your lock password, one for your recovery code, and one per passkey you enroll. Apunte never sees the unwrapped key.
- **Passkey public keys.** The private part of a passkey never leaves your device.
- **Agent tokens, as hashes.** A token is shown to you once. Only a hash is kept, so nobody can read the token back.
- **Sessions, as hashes.** They keep you signed in.
- **Billing references.** The payment provider's customer id and subscription id, and the date your plan is paid until.
- **Short-lived security records.** Hashes of one-time links, and counters used to limit repeated sign-in, recovery and checkout attempts. The counters hold the IP address the attempt came from, and a hash of the email address or a reference to the account it was aimed at, never the address itself. They are deleted within days.

There are no ads, no analytics and no trackers.

## Where it is stored

Everything is stored with Cloudflare, in [OPERATOR]'s account: notes and account records in a Cloudflare D1 database, files in Cloudflare R2 storage.

## Who can read your notes

- Normal notes are encrypted in transit and at rest by Cloudflare, and are **not end-to-end encrypted.** The server can read them; that is what makes search and AI assistant access work.
- **Locked notes are encrypted on your device.** Apunte, Cloudflare, and AI assistants cannot read or recover them. Their titles stay visible in lists and title search, and attached files inside locked notes stay unencrypted in R2.
- [OPERATOR] does not read your notes.
- AI assistants can reach your notes only through tokens you create, with the scope you choose. You can revoke a token at any time.
- Apunte is open source. If you want nobody else to be able to read your notes, you can host it yourself.

## Payments

Payments are handled by the payment provider, Stripe. Your card details are held by Stripe and are never seen or stored by Apunte. Stripe has its own privacy policy and sends its own receipts and renewal reminders.

## Email

Apunte sends only these emails: a welcome when your account is ready, a link to finish setting up your account, a sign-in link when you ask for one, a link to get back in if you lose your passkey, a notice that your plan has ended, and a warning before an account is deleted. There is no marketing email and no tracking in emails. Email is sent through Cloudflare.

## Export and delete, any time

- **Export:** Settings → Download all notes gives you one zip with your notes and attached files. A script in the open-source project does the same.
- **Delete:** Settings → Delete account.

## What happens when you delete your account

Everything is deleted immediately: your account record and email, notes, files, passkeys, wrapped lock keys, tokens, sessions and links.

One thing is kept: the payment provider's customer id, in a separate table with no email and nothing else. It is there so that a payment message arriving late cannot bring a deleted account back.

Stripe keeps its own records of past payments, as the law requires of it.

The same happens, automatically, to an account whose plan ended 90 days earlier. See the [terms](terms.md).

## Backups

- A note you delete stays in Recently deleted for 30 days, where you can restore it, then it is erased. You can also erase it from there at once.
- The database can be restored to any point in the last 30 days. Deleted data, including notes you erase yourself, and earlier unencrypted versions of notes you locked after writing them, can therefore remain in that restore history for up to 30 days before they are gone for good.
- Files have no second copy. Your own export is your backup. Export regularly.

## Changes

If this page changes in a way that matters, you will be told by email before the change applies.

## Contact

[CONTACT EMAIL]
