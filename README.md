# Liteblob

Shared storage for your agents. Deploy it once to your own Cloudflare account, connect each machine to a blob with one command, and every Claude Code or Codex session on that machine can read, write, and search the blob over MCP.

A **blob** is a named set of text entries addressed by path, like `notes/plan.md` or `skills/review/SKILL.md`. Each blob is its own Durable Object.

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

1. Open `https://<your-worker>/admin` and sign in with any user name and your `ADMIN_SECRET`.
2. Create a blob, then click **Connect** on it and name the machine.
3. Run the command it shows on that machine:

   ```sh
   curl -fsSL https://<your-worker>/install.sh | sh -s -- lb_<id>_<secret>
   ```

The script adds an MCP server named `liteblob-<blob>` to Claude Code and Codex. Its token only works for that blob, so agents never have to pick where to save. Connect another blob to add a second server next to it. Start a new session and ask it what is in the blob.

## Use

Agents get six MCP tools for the connected blob: `list_entries`, `read_entry`, `write_entry`, `append_entry`, `delete_entry`, and `search`.

- Overwriting an entry needs the `version` you last read (`0` to create). If someone else changed it first, the write fails with `CONFLICT` instead of losing their work.
- `append_entry` never conflicts, so many agents can log to the same entry.

The same operations are available over HTTP. See [docs/poc.md](docs/poc.md) for the full API.

## Develop

Node comes from the workspace's mise configuration.

```sh
npm ci
npm run check   # format, lint, types
npm run e2e     # end-to-end checks against an isolated local Worker
```

To run the checks against a deployment, set `LITEBLOB_URL` and `LITEBLOB_ADMIN_SECRET`.
