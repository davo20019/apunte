# Apunte

A fast, plain-markdown notes app you host yourself.

*Apunte* is Spanish for a quick note. Notes are stored as plain markdown in your own database, cached on your device for instant opening, installable to your phone's home screen, and accessible to AI assistants only through tokens you create.

![Apunte screenshot](docs/screenshot.png)

## Features

- **Fast and calm**: opens from the on-device cache, autosaves quietly, and keeps typed text in a local draft if the connection drops.
- **Quick capture**: once installed on a phone, long-press the app icon for **New note**, or share text or a link from any app to Apunte to save it as a note.
- **Passkey login**: sign in with fingerprint, face, Touch ID, or a security key. No passwords.
- **Portable**: Cloudflare-specific code sits behind small interfaces (`NoteStore` and `FileStore`) so the app can move to another host without a rewrite.
- **Agent-friendly**: scoped bearer tokens (`read` or `write`) work with both the JSON API and the `/mcp` endpoint. Tokens can never delete notes or manage auth, and agent edits are clearly marked (`✦`).
- **Open**: download everything from Settings as one `.zip`: your notes as `.md` files and every attached file, with links that work on disk. A command-line export does the same.

## Deploy to your own Cloudflare account

Apunte is built to fit on the Cloudflare free tier (Workers, D1, and R2).

1. **Install dependencies:**

   ```sh
   npm install
   ```

2. **Create your local Wrangler config:**

   ```sh
   cp wrangler.example.jsonc wrangler.jsonc
   ```

   (`wrangler.jsonc` is gitignored so your account details stay local.)

3. **Create the D1 database and R2 bucket:**

   ```sh
   npx wrangler d1 create apunte
   npx wrangler r2 bucket create apunte-files
   ```

   Copy the `database_id` printed by `wrangler d1 create` into `wrangler.jsonc` in place of `REPLACE_ME`.

4. **Apply database migrations:**

   ```sh
   npx wrangler d1 migrations apply apunte --remote
   ```

5. **Set a one-time setup code** (any long random string):

   ```sh
   npx wrangler secret put SETUP_CODE
   ```

6. **Build and deploy:**

   ```sh
   npm run build
   npx wrangler deploy
   ```

7. **Register your first passkey:**

   Open `https://<your-worker-domain>/setup?code=<your-setup-code>` in your browser and register a passkey. Add extra devices later from Settings.

8. **Delete the setup code secret** once your passkey is registered:

   ```sh
   npx wrangler secret delete SETUP_CODE
   ```

   If you ever lose all your passkeys, set a new `SETUP_CODE` secret, register again, and delete it afterwards.

The example config includes a cron trigger that runs every ten minutes. It erases notes that have been in Recently deleted for 30 days.

## Agent tokens and MCP

1. Open **Settings** in Apunte.
2. Under **Agent tokens**, enter a name (for example, `Claude on laptop`), pick **Read-only** or **Read & write**, and select **Create**.
3. Copy the token (`apt_...`) right away — it is shown only once and only its SHA-256 hash is stored.

Connect any MCP client that supports Streamable HTTP to:

- **URL:** `https://<your-worker-domain>/mcp`
- **Header:** `Authorization: Bearer <your-token>`

Available MCP tools:

- Read tokens: `search_notes`, `get_note`
- Write tokens: `search_notes`, `get_note`, `create_note`, `update_note`, `append_to_note`

`search_notes` takes an optional `folder` (that folder and the ones below it); `create_note` and `update_note` take an optional `folder` to file the note.

You can also call the JSON API directly with the same `Authorization: Bearer <your-token>` header (`GET /api/notes` with optional `q` and `folder`, `GET /api/folders`, `GET /api/notes/:id`, `PUT /api/notes/:id`, `PUT /api/files/:key`, `DELETE /api/files/:key`, `GET /files/:key`, `GET /api/export` for a zip of note text only). Deleting a file needs a write token.

## Import from other apps

**In the app:** open **Settings → Import notes** and choose your export files: a Notion export (`.zip`, every part if it came in several), Evernote notebooks (`.enex`), or a Google Takeout `.zip` with Keep. Apunte works out which app each file came from, reads it on your device and uploads the notes one by one, keeping folders and dates. Running it again skips notes that are already there. The in-app importer reads up to 500 MB at a time; for bigger exports, use the command-line importers below.

**From the command line** (for big migrations and self-hosters): each importer takes an export, uses a write-scope token, and accepts `--dry-run` to preview what will be imported:

```sh
npm run import:notion -- ./notion-export.zip --url https://<your-worker-domain> --token <write-token> --dry-run
npm run import:notion -- ./notion-export.zip --url https://<your-worker-domain> --token <write-token>
```

- **Notion:** export your workspace as **Markdown & CSV** (with subpages).
- **Evernote:** export notebooks as `.enex`, then pass one `.enex`, a folder of them, or a `.zip`. Each notebook becomes a folder; tags, source URLs, checklists and attachments come along.

  ```sh
  npm run import:evernote -- ./Evernote --url https://<your-worker-domain> --token <write-token>
  ```

- **Google Keep:** download Keep from [Google Takeout](https://takeout.google.com) and pass the `.zip` or the unpacked folder. The first label becomes the folder, archived notes go under `Archive`, and trashed notes are left out unless you pass `--include-trashed`.

  ```sh
  npm run import:keep -- ./takeout.zip --url https://<your-worker-domain> --token <write-token>
  ```

Original created and updated dates are kept. Re-running is safe: notes already imported (including deleted ones) are skipped unless you pass `--force`.

## Export your notes

- **In the app:** open **Settings → Download all notes (.zip)**. You get every note as a `.md` file under `notes/` and every attached file under `files/`, with links rewritten to work on disk. The zip is built in your browser.
- **From the command line** (same layout, written to a folder):

  ```sh
  npm run export -- --url https://<your-worker-domain> --token <token> --out ./apunte-backup
  ```

## Local development

```sh
cp .dev.vars.example .dev.vars
# Edit .dev.vars to set SETUP_CODE
npx wrangler d1 migrations apply apunte --local --config wrangler.example.jsonc
npm run build
npx wrangler dev --config wrangler.example.jsonc
```

For front-end hot reload alongside `wrangler dev`, run `npm run dev` in a second terminal.

Useful checks:

```sh
npm run lint
npm test
npm run test:web
npm run test:scripts
npm run build && npm run size
npm run e2e
```

## Hosted mode (optional)

Hosted mode turns one Apunte install into a small paid service: visitors pay for a yearly subscription, create a passkey and get their own account, fully separate from every other. It adds sign-up, billing, recovery and one-time sign-in links by email, per-account limits and account deletion. It is the same code with one switch turned on.

**If you host Apunte for yourself, ignore this section.** With `HOSTED` unset, hosted mode stays off, none of its routes are mounted, and nothing here needs setting up.

Hosted mode needs a payment provider (Stripe) and an email service (Cloudflare Email Sending). The design is in [ARCHITECTURE.md](ARCHITECTURE.md).

### Variables, secrets and bindings

`wrangler.example.jsonc` has a commented block with the non-secret parts. Uncomment it in your `wrangler.jsonc` and replace the placeholders.

| Name | Kind | What it is |
|---|---|---|
| `HOSTED` | variable | `1` switches hosted mode on. |
| `APP_URL` | variable | The public address, for example `https://app.example.com`. Used in emails and payment redirects. |
| `PRICE_LABEL` | variable | The price as shown on the sign-in screen, for example `$12 a year`. Display only; the amount charged is the Stripe price. |
| `MAIL_FROM` | variable | The sending address, for example `hello@example.com`. |
| `STRIPE_PRICE_ID` | variable | The id of the yearly price (`price_...`). |
| `STRIPE_SECRET_KEY` | secret | Your Stripe API key. |
| `STRIPE_WEBHOOK_SECRET` | secret | The signing secret of the webhook endpoint (`whsec_...`). |
| `MAIL` | binding | A `send_email` binding: `"send_email": [{ "name": "MAIL" }]`. |
| `HOSTED_FAKE` | variable | Local development only. `1` replaces Stripe and email with in-memory fakes. Honoured only when `APP_URL` is `http://localhost` or `http://127.0.0.1`. |

Set the secrets with Wrangler, never in the config file:

```sh
npx wrangler secret put STRIPE_SECRET_KEY
npx wrangler secret put STRIPE_WEBHOOK_SECRET
```

If `HOSTED=1` and anything required is missing, every request fails with `hosted_misconfigured` rather than quietly running as a self-hosted install.

The owner is still created with `SETUP_CODE`, and in hosted mode the setup screen also asks for the owner's email. Once the owner exists, the setup code stops working; a lost passkey is recovered by email.

### Stripe

Do all of this in test mode first.

1. Create one **product** with one **recurring price**, billed yearly. Put the price id in `STRIPE_PRICE_ID`.
2. Add a **webhook endpoint** at `<APP_URL>/api/hosted/webhook` listening for:
   - `checkout.session.completed`
   - `invoice.paid`
   - `customer.subscription.deleted`
   - `charge.refunded`
   - `charge.dispute.created`

   Put its signing secret in `STRIPE_WEBHOOK_SECRET`.
3. Set up the **customer portal**: allow cancelling, at the end of the billing period, and allow updating the payment method. Turn on renewal reminder emails.
4. Set your **Terms of Service URL** in Stripe's public details. Checkout requires the buyer to agree to it. Drafts to start from are in [`legal/`](legal/); have them checked before you use them.

### Email

Onboard the domain of `MAIL_FROM` to Cloudflare Email Sending in the same account, then add the `MAIL` binding. Apunte sends four plain-text emails: finish setting up, recovery link, plan ended, and a warning before deletion.

### Cron trigger

The trigger in `wrangler.example.jsonc` runs the worker's scheduled job every ten minutes; keep it:

```jsonc
"triggers": { "crons": ["*/10 * * * *"] }
```

Besides erasing old deleted notes, in hosted mode it sends the finish-setup email to people who paid but closed the tab, makes accounts read-only 14 days after their paid year ends, warns 7 days before deletion, and deletes accounts 90 days after they lapse.

### Trying it locally

```sh
npx wrangler dev --config wrangler.example.jsonc \
  --var HOSTED:1 --var HOSTED_FAKE:1 \
  --var APP_URL:http://localhost:8787 --var "PRICE_LABEL:$12 a year"
```

No money moves and no email is sent: checkout is a local page with a `Pay` button.

## License

MIT — see [LICENSE](LICENSE).
