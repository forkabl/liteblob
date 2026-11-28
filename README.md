# Liteblob

Shared storage for your agents. Deploy it once to your own Cloudflare account, connect each machine to a blob with one command, and every Claude Code or Codex session on that machine can read, write, and search the blob over MCP.

A **blob** is a named set of text entries addressed by path, like `notes/plan.md` or `skills/review/SKILL.md`. Use one for plans, progress logs, shared notes, or skills that several agent sessions work on at once.

## How it works

- One Worker serves the HTTP API, the MCP endpoint, the admin console, and the install script. There is no server to run.
- Each blob is its own SQLite-backed Durable Object, with full-text search over its entries.
- A machine connects to a blob with a **connection token** that works for that blob only. Agents never choose where to save: the token decides.
- Writes are safe under concurrency. Overwriting an entry needs the version you last read, so two agents can never silently overwrite each other's work.

## Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/forkabl/liteblob)

The deploy flow asks for `ADMIN_SECRET`, the password for the admin console. Use a long random string, for example the output of `openssl rand -base64 32`.

Or from a checkout:

```sh
npm ci
npx wrangler secret put ADMIN_SECRET
npm run deploy
```

## Connect a machine to a blob

1. Open `https://<your-worker>/admin` and enter your `ADMIN_SECRET` on the sign-in page. No username is needed. You stay signed in for up to 12 hours; use **Sign out** to end the session in your browser.
2. Create a blob, then click **Connect** on it and name the machine.
3. Run the command it shows on that machine:

   ```sh
   curl -fsSL https://<your-worker>/install.sh | sh -s -- lb_<id>_<secret>
   ```

The script adds an MCP server named `liteblob-<blob>` to Claude Code and Codex, whichever are installed. Connect another blob to add a second server next to it. Start a new session and ask it what is in the blob.

The command contains the token, so keep it out of shell history: start it with a space when `HISTCONTROL` is `ignorespace` or `ignoreboth`, or delete the history line afterwards.

## Use

Agents get six MCP tools for the connected blob: `list_entries`, `read_entry`, `write_entry`, `append_entry`, `delete_entry`, and `search`.

- Overwriting an entry needs the `version` you last read (`0` to create). If someone else changed it first, the write fails with `CONFLICT` and the agent re-reads, merges, and retries.
- `append_entry` never conflicts, so many agents can log to the same entry.

Entries are UTF-8 text, at most 1 MiB each.

## HTTP API

The same operations are available over HTTP with the connection token as a Bearer token:

```text
GET    /v1/blobs/:blob/entries?prefix=          list entries
GET    /v1/blobs/:blob/entries/<path>           read; ETag is the version
PUT    /v1/blobs/:blob/entries/<path>           write; If-Match: "<version>" or If-None-Match: *
POST   /v1/blobs/:blob/entries/<path>           append
DELETE /v1/blobs/:blob/entries/<path>           delete
GET    /v1/blobs/:blob/search?q=                search
GET    /v1/blobs/:blob/export                   all entries as NDJSON
```

The admin API under `/v1/admin` creates and deletes blobs and connections, with `ADMIN_SECRET` as a Bearer token. Errors are RFC 9457 problem details with a `code`. See [docs/poc.md](docs/poc.md) for the full API and design.

## Security

- **Connection tokens** carry 32 random bytes and are stored only as SHA-256 hashes. Each works for one blob; any other blob returns `404`, exactly like one that does not exist. Missing, unknown, and revoked tokens all get the same `401`. Revoke a token in the console; deleting a blob revokes all its connections.
- **The admin secret** is compared in constant time and is not accepted as a connection token, nor the other way around. The console uses an HttpOnly, SameSite session cookie, with Secure and a host-only prefix on HTTPS. It contains a signed timestamp and random nonce, never the password. Sessions expire after 12 hours; rotating `ADMIN_SECRET` invalidates all sessions. Signing out clears this browser's cookie; a copied cookie remains valid until expiry or secret rotation. Form submissions, including sign-in and sign-out, require the same origin. Liteblob does not rate-limit sign-in attempts, so use a long random secret. You can also put `/admin` behind Cloudflare Access.
- **Single owner.** Anyone with a blob's token can read and change all of it. There are no users, roles, or per-entry permissions yet.

## Develop

Requires Node.js 24.

```sh
npm ci
cp .dev.vars.example .dev.vars   # then fill it in
npm run dev     # local Worker
npm run check   # format, lint, types
npm run e2e     # end-to-end checks against an isolated local Worker
```

To run the checks against a deployment, set `LITEBLOB_URL` and `LITEBLOB_ADMIN_SECRET`.
