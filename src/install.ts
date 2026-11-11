import { Hono } from "hono";

export const installRoutes = new Hono<{ Bindings: Env }>();

const shellQuote = (value: string): string =>
  `'${value.replace(/'/g, "'\\''")}'`;

function script(origin: string): string {
  return `#!/bin/sh
set -eu
umask 077
origin=${shellQuote(origin)}
fail() { printf '%s\\n' "$1" >&2; exit 1; }
if [ "$#" -ne 1 ]; then
  fail 'Usage: sh install.sh <machine-token>'
fi
token=$1
case "$token" in lb_*) ;; *) fail 'Invalid Liteblob token format.' ;; esac
rest=\${token#lb_}
id=\${rest%%_*}
secret=\${rest#*_}
[ "\${#id}" -eq 16 ] && [ "\${#secret}" -eq 43 ] || fail 'Invalid Liteblob token format.'
case "$id" in *[!0-9a-f]*) fail 'Invalid Liteblob token format.' ;; esac
case "$secret" in *[!A-Za-z0-9_-]*) fail 'Invalid Liteblob token format.' ;; esac
command -v curl >/dev/null 2>&1 || fail 'curl is required to verify your machine token.'
status=$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 10 --max-time 30 -H "Authorization: Bearer $token" "$origin/v1/blobs") || fail 'Could not reach Liteblob. Check the Worker URL and your connection.'
case "$status" in
  200) ;;
  401) fail 'Liteblob rejected this token (401). It may be invalid or revoked. Add a machine in /admin and try again.' ;;
  *) fail "Liteblob verification failed (HTTP $status). No clients were changed." ;;
esac
configured=0
if command -v claude >/dev/null 2>&1; then
  claude mcp remove --scope user liteblob >/dev/null 2>&1 || :
  claude mcp add --scope user --transport http liteblob "$origin/mcp" --header "Authorization: Bearer $token" >/dev/null 2>&1 || fail 'Could not configure Claude Code.'
  printf '%s\\n' 'Configured Liteblob in Claude Code at user scope.'
  configured=1
fi
if command -v codex >/dev/null 2>&1; then
  codex_home=\${CODEX_HOME:-"$HOME/.codex"}
  mkdir -p "$codex_home"
  # The CLI has no static-header flag. Let it remove the old entry safely,
  # then persist the documented HTTP configuration without an environment variable.
  codex mcp remove liteblob >/dev/null 2>&1 || fail 'Could not replace the existing Codex Liteblob configuration.'
  config="$codex_home/config.toml"
  printf '\\n[mcp_servers.liteblob]\\nurl = %s\\nhttp_headers = { Authorization = "Bearer %s" }\\n' ${shellQuote(JSON.stringify(`${origin}/mcp`))} "$token" >> "$config"
  chmod 600 "$config"
  printf '%s\\n' 'Configured Liteblob in Codex at user scope.'
  configured=1
fi
if [ "$configured" -eq 0 ]; then
  printf '%s\\n' 'Neither Claude Code nor Codex was found on PATH.' 'Manual Claude Code setup (replace <machine-token> with your token):'
  printf '%s\\n' ${shellQuote(`claude mcp add --scope user --transport http liteblob ${origin}/mcp --header 'Authorization: Bearer <machine-token>'`)}
  printf '%s\\n' 'Manual Codex setup: run codex mcp remove liteblob, then add these lines to \${CODEX_HOME:-~/.codex}/config.toml (replace <machine-token>):' '[mcp_servers.liteblob]' ${shellQuote(`url = ${JSON.stringify(`${origin}/mcp`)}`)} 'http_headers = { Authorization = "Bearer <machine-token>" }'
fi
printf '%s\\n' 'Next: start a new Claude Code or Codex session and ask it to list your blobs.'
`;
}

installRoutes.get("/install.sh", (c) => {
  c.header("Cache-Control", "no-store");
  return c.body(script(new URL(c.req.url).origin), 200, {
    "Content-Type": "text/plain; charset=utf-8",
  });
});
