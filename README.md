# Apunte

A fast, plain-markdown notes app you host yourself.

*Apunte* is Spanish for a quick note. Notes are stored as plain markdown in your own database, cached on your device for instant opening, installable to your phone's home screen, and accessible to AI assistants only through tokens you create.

![Apunte screenshot](docs/screenshot.png)

## Features

- **Fast and calm**: opens from the on-device cache, autosaves quietly, and keeps typed text in a local draft if the connection drops.
- **Passkey login**: sign in with fingerprint, face, Touch ID, or a security key. No passwords.
- **Portable**: Cloudflare-specific code sits behind two small interfaces (`NoteStore` and `FileStore`) so the app can move to another host without a rewrite.
- **Agent-friendly**: scoped bearer tokens (`read` or `write`) work with both the JSON API and the `/mcp` endpoint. Tokens can never delete notes or manage auth, and agent edits are clearly marked (`✦`).
- **Open**: export all notes from Settings as a `.zip` of `.md` files, or run the full export script for notes and attachments together.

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

You can also call the JSON API directly with the same `Authorization: Bearer <your-token>` header (`GET /api/notes`, `GET /api/notes/:id`, `PUT /api/notes/:id`, `PUT /api/files/:key`, `GET /files/:key`, `GET /api/export`).

## Import from Notion

Export your Notion workspace as **Markdown & CSV** (with subpages). Preview what will be imported with `--dry-run`, then import using a write-scope token:

```sh
npm run import:notion -- ./notion-export.zip --url https://<your-worker-domain> --token <write-token> --dry-run
npm run import:notion -- ./notion-export.zip --url https://<your-worker-domain> --token <write-token>
```

Re-running is safe: notes already imported (including deleted ones) are skipped unless you pass `--force`.

## Export your notes

- **Text only (in the app):** open **Settings → Download all notes (.zip)**.
- **Full export (notes + attached files with relative links):**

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

## License

MIT — see [LICENSE](LICENSE).
