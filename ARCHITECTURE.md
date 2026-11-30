# Architecture

How Apunte is put together, and why.

## The idea

Apunte is an open-source notes app. All of it is open source, including the parts that run the paid hosted version.

There are two ways to use it:

- **Host it yourself.** Clone the repo, deploy it to your own Cloudflare account, and you are the only user. It fits the free tier.
- **Use the hosted one.** If you don't want to install anything, there is a hosted copy for a small yearly price. It is the same code with one switch turned on. The price is there to cover what it costs to run (payment fees, hosting, the domain) and to keep the number of users small. It is not meant to make money.

The hosted version is not a separate product and has no private features. Anyone can run their own hosted Apunte the same way.

## Principles

- **Simple.** Write, find and keep notes. Features wait until they are needed.
- **Fast.** The app opens from the device. The screen never waits on the server.
- **Yours.** Notes are plain markdown. You can always export everything and leave.
- **Portable.** Cloudflare is the first host, not the only one. Host-specific code stays behind small interfaces.
- **Agents assist, people own.** An AI assistant can only reach your notes through a token you create, with the scope you choose, and its changes are marked.
- **One codebase.** Self-host and hosted are modes, not forks.

## The pieces

```mermaid
flowchart LR
  subgraph Device
    UI[Web app<br/>Preact PWA]
    Cache[(On-device cache<br/>and drafts)]
    UI <--> Cache
  end
  Agent[AI assistant]

  subgraph Server[Server app - Hono]
    API[JSON API]
    MCP[MCP endpoint]
    Auth[Passkeys, sessions,<br/>tokens]
    Hosted[Hosted mode<br/>sign-up, billing, email, limits]
  end

  subgraph Storage[Behind interfaces]
    NS[(NoteStore<br/>SQLite: D1)]
    FS[(FileStore<br/>objects: R2)]
    AS[(AccountStore<br/>SQLite: D1)]
  end
  Cron[Cron trigger] -.-> Hosted
  Cron -.->|erase old deleted notes| NS

  UI -->|cookie| API
  Agent -->|bearer token| API
  Agent -->|bearer token| MCP
  API --> Auth
  MCP --> Auth
  API --> NS
  API --> FS
  MCP --> NS
  Hosted -.-> AS
  Hosted -.-> NS
  Hosted -.-> FS
  Hosted -.->|Billing interface| Pay[Payment provider]
  Hosted -.->|Mailer interface| Mail[Email service]
```

### Server

One [Hono](https://hono.dev) app in TypeScript, built by `createApp(deps)` in `src/server/app.ts`. It serves the JSON API, the MCP endpoint and the static web app.

`deps` carries everything host-specific. The app code never touches a Cloudflare API directly. Only five files are Cloudflare-specific:

- `src/server/store/d1-note-store.ts`
- `src/server/store/r2-file-store.ts`
- `src/server/worker.ts` (the Cloudflare entry point: it reads the configuration, wires things together and receives the cron trigger)
- `src/server/hosted/d1-account-store.ts` (hosted mode only)
- `src/server/hosted/cf-mailer.ts` (hosted mode only)

To run Apunte somewhere else, write a new entry point and two adapters, or four if you want hosted mode. The rest does not change.

### Storage

Two interfaces:

- **`NoteStore`** — notes, search, users, passkeys, sessions, tokens. The SQL is plain SQLite, hand-written, no ORM. Search is SQLite's FTS5. The first adapter is Cloudflare D1; any SQLite will do.
- **`FileStore`** — put, get, list and delete a file by user id and key, and delete everything a user has. The first adapter is Cloudflare R2, where a file lives at `u/<user id>/<key>`; a folder on disk or any S3-style store will do.

Every row that belongs to someone carries a user id, and every store method takes the user id. Nothing is looked up by id alone. A link to a file inside a note is just `/files/<key>`; it resolves against whoever is signed in.

Hosted mode adds a third interface, `AccountStore`, described below.

A shared test suite (`test/server/note-store.contract.ts`) defines what a `NoteStore` must do. A new adapter runs the same suite.

### Notes

A note is markdown text. The title is its first line. Each note has a version number that goes up on every save.

Saving sends the version the writer last saw. If someone else saved in between — you on another device, or an agent — the server refuses and returns its copy. Nothing is merged and nothing is overwritten silently: the web app keeps your text as a separate "conflict copy".

A note can sit in a folder: its `path`, like `Projects/Ideas`. Folders are not stored on their own; they are the distinct paths, so a folder exists while a note is in it. The server normalizes every path it stores.

A note can be pinned to the top of its lists (`PUT /api/notes/:id/pin`, by the person or a write token). Pinning sets `pinned_at` and changes neither the version nor the date. The app asks for the pinned notes on their own (`?pinned=1`, up to 100, newest pin first) and for the rest page by page (`?pinned=0`); without the parameter, and in a search, pinning makes no difference. A deleted note keeps its pin, so restoring it brings the pin back.

Deleting is soft: the note gets a `deleted_at` and leaves every list, search, export and agent tool. For 30 days it sits in Recently deleted (`/api/trash`), where the person can read it and restore it (`POST /api/notes/:id/restore`, which bumps the version so other devices pick it up). Only a session reaches it; tokens never see or restore deleted notes. A deleted note does not count toward the note limit, so restoring one checks the limit again.

The person can also erase notes from Recently deleted at once, one (`DELETE /api/trash/:id`) or all (`DELETE /api/trash`, 500 per statement), even on an ended plan; only notes already deleted, whatever their age.

Ids are made by the client. Together with versions and soft deletes, this leaves room for offline sync later without reshaping the data.

**Erasing.** In both modes the worker's cron trigger (every ten minutes) erases notes deleted more than 30 days ago, up to 500 per run, so a large backlog drains over a few runs. The row goes; the search index follows through its trigger. Attached files are not touched.

### Web app

A small [Preact](https://preactjs.com) app built with Vite. No UI framework, no web fonts. First load is under 60 KB of JavaScript, and a size check in the build enforces that.

What makes it fast:

- A service worker serves the app itself from the device.
- The note list and recently opened notes are kept in IndexedDB, shown at once, then refreshed in the background.
- Every keystroke is written to a local draft before anything goes to the server. If a save fails, the draft is retried, including after a reload.
- The markdown renderer loads only when a note is opened (notes open formatted; a tap switches to the plain-text editor), and the folders screen, Recently deleted and the move dialog only when opened.

It installs to a phone's home screen as a PWA. There is no native app.

### Login

Passkeys: fingerprint, face, or a security key. No passwords. Hosted mode also sends a one-time sign-in link by email, for a device without a passkey.

In self-host mode, the first passkey is registered with a one-time setup code that the deployer sets as a secret. That person becomes the owner.

Sign-in uses discoverable passkeys: the browser offers the passkeys it holds for the site, and the server finds the user from the passkey presented. Nothing assumes there is only one user.

A session is an HttpOnly cookie. Requests that change something must come from the app's own origin.

### Agents

Each user creates tokens in Settings → Advanced. A token is read-only or read-write, is shown once, and can be revoked. Only its hash is stored.

A token works on two doors with the same rules:

- the JSON API, as a bearer token;
- an [MCP](https://modelcontextprotocol.io) endpoint at `/mcp`, with tools to search (optionally in a folder), read, create, update (optionally moving to a folder) and append to notes.

Tokens cannot delete notes or files, create other tokens or touch login. Every note records who changed it last, and the app marks notes last changed by an agent. Agent saves go through the same version check as yours.

### Import and export

- **Export in the app:** Settings → Download all notes builds one zip in the browser: every note under `notes/` and every file under `files/`, with links rewritten to work on disk. Files are fetched a few at a time and streamed into the zip, so a full 1 GB account never has to fit in the Worker. The exporter loads only when the button is pressed.
- **Full export script:** the same layout and the same shared code (`src/shared/export.ts`), written to a folder. This is also how you move to another host.
- **`GET /api/export`:** a zip of note text only, kept for agents and older clients.
- **Import in the app:** Settings → Import notes reads a Notion, Evernote (`.enex`) or Google Keep (Takeout) export in the browser and uploads it with the session, up to 500 MB at a time. The screen and its parsers load only when opened.
- **Import scripts:** the same importers from the command line, for big exports. They keep dates, folders and attachments. Re-runs skip what is already there.

Both share one parser per app in `src/shared/import/` (no Node-only APIs), so a note gets the same id either way and an import in the app after a script run, or the other way round, skips what is already there. Scripts talk to the API with a token, so they work against any Apunte, wherever it runs.

### Integrations

Integrations are optional and off unless configured. None is built yet. The first one planned is Kindle Scribe: share a handwritten notebook by email to a private address and it arrives as a note. Notes carry a `source` and `source_ref` so an integration can find and update what it created.

## Two modes

| | Self-host (default) | Hosted |
|---|---|---|
| Users | One owner | Many, each fully separate |
| Getting in | Setup code, then passkey | Pay, then passkey |
| Billing | None | Yearly subscription |
| Email | None | Finish setup, recovery, sign-in links, lapse notices |
| Limits | None | Per-account caps and rate limits |
| Lost passkey | New setup code | Emailed one-time link |
| Extra services needed | None | A payment provider, an email service and a cron trigger |

Hosted mode is switched on by configuration (`HOSTED=1`). Its code lives in `src/server/hosted/` and its routes are not mounted otherwise, so a self-hoster never has to set up or think about billing. If the switch is on and something it needs is missing, the worker refuses every request instead of quietly running as a self-hosted install.

The one piece shared by both modes is `src/server/account.ts`: it works out whether an account is active, in grace or lapsed, holds the limits, and guards every write route and MCP write tool. In self-host mode it always answers "writable".

### Hosted mode

**Behind interfaces.** Three, each with one real adapter:

| Interface | What it does | Adapter |
|---|---|---|
| `AccountStore` | Paid users, one-time links, seen billing events, deleted-account tombstones, rate-limit counters, and the queues the jobs work through | `D1AccountStore` |
| `Billing` | Start a checkout, read a checkout, open the portal, cancel a subscription, verify and read a webhook | `StripeBilling` |
| `Mailer` | Send a plain-text email | `CfMailer` (Cloudflare Email Sending) |

`StripeBilling` talks to Stripe over plain `fetch`; there is no SDK. `FakeBilling` and `MemoryMailer` stand in for both in tests and on a local run, and the worker honours them only on a localhost address.

**Accounts.** A user has a plan, `owner` or `paid`. The owner is created with the setup code, as in self-host mode, plus an email; they never lapse and have no file cap. Once the owner exists the setup code stops working, so it is not a back door on a public service.

**Sign-up.** The visitor gives an email, pays on the payment provider's own checkout page, returns to `/welcome`, and creates a passkey. The return is accepted only in the browser that started the checkout, through a short-lived cookie. If they close the tab after paying, the webhook creates the account and an emailed link lets them finish. An account can be claimed until its first passkey is registered, and never after. An email that already has an account is told to sign in.

**Billing.** The provider renews the subscription and hosts the page for changing a card or cancelling. Apunte stores only the provider's customer and subscription ids and a paid-until date. Card details never touch Apunte. Webhooks are verified by signature, handled once (event ids are remembered) and may arrive in any order. A refund or chargeback lapses the account at once.

**Links.** Finish-setup, recovery and sign-in links are random tokens, single-use, with an expiry. Only their hashes are stored.

**Lost passkey.** The person asks for a link by email. The answer is the same whether or not the email has an account. The link lets them create a new passkey and signs out every session.

**Sign-in by email.** On a device without a passkey, the person can ask for a sign-in link instead, with the same answer and limits as recovery. The link works once, for 15 minutes, and only when the button on the page is pressed, so a mail scanner opening it does nothing. It starts a session and changes nothing else: no passkey is added, no other session ends. Afterwards, and after a passkey sign-in from a phone or security key, the notes list offers to add a passkey for this device.

**Lapsing.** When the paid year ends there are 14 days of grace, then the account is read-only: reading, searching and exporting still work, for the person and their agents; writing does not. Notes are never held hostage. Paying again at any point brings everything back. 90 days after lapsing, with an email when it lapses and another 7 days before the end, the account and its data are deleted.

**The cron trigger.** Every ten minutes the worker's scheduled handler erases old deleted notes, as in self-host mode, then calls `runJobs`, which does four things in order: sends the finish-setup email to accounts paid ten minutes ago that still have no passkey, lapses accounts past their grace period, sends the deletion warning, and deletes accounts whose time is up. Each works through a bounded batch; a user that fails is left for the next run.

**Leaving.** Export everything, then delete the account from settings with a passkey confirmation. The subscription is cancelled, the files are removed, then every row. Deletion is immediate. One thing is kept: the provider's customer id in a `deleted_accounts` table, with no email, so a webhook that arrives late cannot bring the account back.

**Separation.** All users share one database and one bucket, scoped by user id. Files live under a per-user prefix. A test suite with two users (`test/server/separation.test.ts`) shows, for every route and every MCP tool, that neither can reach the other's notes, files, tokens or passkeys, and that lists, search and export never include them. An end-to-end test does the same through the real worker and a browser.

**Limits.** 1 GB of files per paid account (note text is not counted), 10,000 notes, 10 agent tokens and 10 passkeys. Sign-in, recovery, sign-in links and checkout are rate-limited per IP, and recovery and sign-in links per email as well. These keep one account from running up the bill.

**Email.** Six emails, each plain text with a simple HTML copy: welcome, finish setting up, recovery link, sign-in link, plan ended, deletion warning. No marketing, no tracking.

### Privacy

Normal notes are encrypted in transit and at rest by the host, not end-to-end — the server can read them so search and agent access work. Individual notes can be **locked** to end-to-end encrypt their bodies on the device with a per-account AES-256-GCM lock key wrapped by the user's lock password, recovery code, and PRF-capable passkeys (titles stay visible; attachments remain unencrypted). If you want nobody else to be able to read any of your notes, host Apunte yourself — that is what the open-source version is for.

Plain-language terms and a privacy page for a hosted install are drafted in `legal/`. They are drafts and have not been reviewed by a lawyer.

## Layout

```
migrations/          database schema
src/server/
  app.ts             createApp(deps)
  worker.ts          Cloudflare entry point: fetch and the cron trigger
  types.ts           shared types and the Deps the app is built from
  account.ts         account state, limits, the write guard (both modes)
  store/             NoteStore, FileStore and their adapters
  auth/              passkeys, sessions, tokens
  routes/            notes, Recently deleted, files, export
  purge.ts           erases notes deleted 30 days ago (both modes, from the cron trigger)
  mcp.ts             agent endpoint
  hosted/            hosted mode only
    account-store.ts, d1-account-store.ts   AccountStore and its adapter
    billing.ts, stripe-billing.ts           Billing and its adapter
    mailer.ts, cf-mailer.ts                 Mailer and its adapter
    fake-billing.ts                         stand-in for tests and local runs
    signup.ts, billing-routes.ts            checkout, welcome, claim, webhook, renew, portal
    recovery.ts, signin.ts                  lost passkey, emailed sign-in link
    account-routes.ts                       delete account
    links.ts, rate-limit.ts, emails.ts      one-time links, limits, email text
    jobs.ts                                 what the cron trigger runs
    index.ts                                mounts the routes
src/shared/import/   Notion, Evernote and Keep parsers, shared by the web app and the scripts
src/shared/          export layout and file keys, shared by the server, the web app and the scripts
src/web/             the web app
scripts/             import and full export scripts, size check, e2e server
legal/               draft terms and privacy page for a hosted install
test/                server, web, script and end-to-end tests
```

## What is deliberately left out

- Offline writing and sync. The data model allows for it; the app does not do it yet.
- Rich-text editing, tags, sharing, teams.
- Whole-account end-to-end encryption (individual notes can be locked).
- A native mobile app.
