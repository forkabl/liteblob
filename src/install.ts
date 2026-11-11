import { Hono } from "hono";

export const installRoutes = new Hono<{ Bindings: Env }>();

const shellQuote = (value: string): string =>
  `'${value.replace(/'/g, "'\\''")}'`;

function script(origin: string): string {
  return `#!/bin/sh
set -eu
main() {
  umask 077
  origin=${shellQuote(origin)}
  fail() { printf '%s\\n' "$1" >&2; exit 1; }
  manual() {
    printf '%s\\n' 'Manual setup (replace <machine-token> with your token; keep it private):'
    printf '%s\\n' ${shellQuote(`claude mcp add --scope user --transport http liteblob ${origin}/mcp --header 'Authorization: Bearer <machine-token>'`)}
    printf '%s\\n' 'For Codex, run codex mcp remove liteblob, then add these lines to a private config.toml in your Codex home:' '[mcp_servers.liteblob]' ${shellQuote(`url = ${JSON.stringify(`${origin}/mcp`)}`)} 'http_headers = { Authorization = "Bearer <machine-token>" }'
  }
  [ "$#" -eq 1 ] || fail 'Usage: sh install.sh <machine-token>'
  token=$1
  case "$token" in lb_*) ;; *) fail 'Invalid Liteblob token format.' ;; esac
  rest=\${token#lb_}
  id=\${rest%%_*}
  secret=\${rest#*_}
  [ "\${#id}" -eq 16 ] && [ "\${#secret}" -eq 43 ] || fail 'Invalid Liteblob token format.'
  case "$id" in *[!0-9a-f]*) fail 'Invalid Liteblob token format.' ;; esac
  case "$secret" in *[!A-Za-z0-9_-]*) fail 'Invalid Liteblob token format.' ;; esac
  command -v curl >/dev/null 2>&1 || fail 'curl is required to verify your machine token.'
  status=$(printf 'Authorization: Bearer %s\\n' "$token" | curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 10 --max-time 30 -H @- "$origin/v1/blobs") || fail 'Could not reach Liteblob. Check the Worker URL and your connection.'
  case "$status" in
    200) ;;
    401) fail 'Liteblob rejected this token (401). It may be invalid or revoked. Add a machine in /admin and try again.' ;;
    *) fail "Liteblob verification failed (HTTP $status). No clients were changed." ;;
  esac
  errors=$(mktemp)
  backup=''
  config=''
  had_config=0
  restore_config=0
  cleanup() {
    if [ "$restore_config" -eq 1 ]; then
      if [ "$had_config" -eq 1 ]; then
        if ! mv -f "$backup" "$config"; then
          printf '%s\\n' "Could not restore Codex config. Recover it from $backup." >&2
          backup=''
        fi
      else
        rm -f "$config" || :
      fi
    fi
    rm -f "$errors" || :
    if [ -n "$backup" ]; then rm -f "$backup" || :; fi
  }
  trap cleanup 0
  trap 'exit 1' 1 2 3 15
  cli_error() {
    printf '%s\\n' "$1" >&2
    sed "s/$token/[redacted]/g" "$errors" >&2
  }
  configured=0
  if command -v claude >/dev/null 2>&1; then
    claude mcp remove --scope user liteblob </dev/null >/dev/null 2>"$errors" || :
    if ! claude mcp add --scope user --transport http liteblob "$origin/mcp" --header "Authorization: Bearer $token" </dev/null >/dev/null 2>"$errors"; then
      cli_error 'Could not configure Claude Code:'
      manual
      return 1
    fi
    printf '%s\\n' 'Configured Liteblob in Claude Code at user scope.'
    configured=1
  fi
  if command -v codex >/dev/null 2>&1; then
    codex_home=\${CODEX_HOME:-"$HOME/.codex"}
    config="$codex_home/config.toml"
    if [ -L "$config" ]; then
      printf '%s\\n' 'Warning: Codex config.toml is a symlink. It was not changed, so your token cannot land in a linked dotfiles repository.' >&2
      manual
      return 1
    fi
    mkdir -p "$codex_home"
    backup=$(mktemp "$codex_home/.liteblob-backup.XXXXXX")
    if [ -f "$config" ]; then
      cp "$config" "$backup"
      had_config=1
    fi
    restore_config=1
    if ! codex mcp remove liteblob </dev/null >/dev/null 2>"$errors"; then
      cli_error 'Could not replace the Codex Liteblob configuration. The original configuration will be restored:'
      manual
      return 1
    fi
    # The CLI has no static-header flag. Verify the appended configuration with
    # Codex's TOML parser before reporting success; some valid layouts cannot extend.
    printf '\\n[mcp_servers.liteblob]\\nurl = %s\\nhttp_headers = { Authorization = "Bearer %s" }\\n' ${shellQuote(JSON.stringify(`${origin}/mcp`))} "$token" >> "$config"
    chmod 600 "$config"
    if ! codex mcp get liteblob </dev/null >/dev/null 2>"$errors"; then
      cli_error 'Codex rejected the Liteblob configuration. The original configuration will be restored:'
      manual
      return 1
    fi
    restore_config=0
    printf '%s\\n' 'Configured Liteblob in Codex at user scope.'
    configured=1
  fi
  if [ "$configured" -eq 0 ]; then
    printf '%s\\n' 'Neither Claude Code nor Codex was found on PATH.'
    manual
  fi
  printf '%s\\n' 'Next: start a new Claude Code or Codex session and ask it to list your blobs.'
}
main "$@"
`;
}

installRoutes.get("/install.sh", (c) => {
  c.header("Cache-Control", "no-store");
  return c.body(script(new URL(c.req.url).origin), 200, {
    "Content-Type": "text/plain; charset=utf-8",
  });
});
