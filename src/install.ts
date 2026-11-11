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
    printf 'Manual setup for blob %s (replace <connection-token> with your token; keep it private):\\n' "$blob"
    printf '%s %s %s\\n' 'claude mcp add --scope user --transport http' "$server" ${shellQuote(`${origin}/mcp --header 'Authorization: Bearer <connection-token>'`)}
    printf 'For Codex, run codex mcp remove %s, then add these lines to a private config.toml in your Codex home:\\n' "$server"
    printf '[mcp_servers.%s]\\n' "$server"
    printf '%s\\n' ${shellQuote(`url = ${JSON.stringify(`${origin}/mcp`)}`)} 'http_headers = { Authorization = "Bearer <connection-token>" }'
  }
  [ "$#" -eq 1 ] || fail 'Usage: sh install.sh <connection-token>'
  token=$1
  case "$token" in lb_*) ;; *) fail 'Invalid Liteblob token format.' ;; esac
  rest=\${token#lb_}
  id=\${rest%%_*}
  secret=\${rest#*_}
  [ "\${#id}" -eq 16 ] && [ "\${#secret}" -eq 43 ] || fail 'Invalid Liteblob token format.'
  case "$id" in *[!0-9a-f]*) fail 'Invalid Liteblob token format.' ;; esac
  case "$secret" in *[!A-Za-z0-9_-]*) fail 'Invalid Liteblob token format.' ;; esac
  command -v curl >/dev/null 2>&1 || fail 'curl is required to verify your connection token.'
  errors=$(mktemp)
  verification=''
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
    if [ -n "$verification" ]; then rm -f "$verification" || :; fi
    if [ -n "$backup" ]; then rm -f "$backup" || :; fi
  }
  trap cleanup 0
  trap 'exit 1' 1 2 3 15
  verification=$(mktemp)
  status=$(printf 'Authorization: Bearer %s\\n' "$token" | curl -sS -o "$verification" -w '%{http_code}' --connect-timeout 10 --max-time 30 -H @- "$origin/v1/blobs") || fail 'Could not reach Liteblob. Check the Worker URL and your connection.'
  case "$status" in
    200) ;;
    401) fail 'Liteblob rejected this token (401). It may be invalid or revoked. Create a connection from your blob in /admin and try again.' ;;
    *) fail "Liteblob verification failed (HTTP $status). No clients were changed." ;;
  esac
  # Accept only the verification endpoint's single blob, with a CLI-safe name.
  blob=$(sed -n 's/^[[:space:]]*{[[:space:]]*"blobs"[[:space:]]*:[[:space:]]*\\[[[:space:]]*{[^{}]*"name"[[:space:]]*:[[:space:]]*"\\([a-z0-9][a-z0-9-]\\{0,62\\}\\)"[^{}]*}[[:space:]]*\\][[:space:]]*}[[:space:]]*$/\\1/p' "$verification")
  case "$blob" in
    ''|*[!a-z0-9-]*) fail 'Liteblob verification did not return exactly one valid blob name. No clients were changed.' ;;
  esac
  [ "\${#blob}" -le 63 ] || fail 'Liteblob verification did not return exactly one valid blob name. No clients were changed.'
  server="liteblob-$blob"
  cli_error() {
    printf '%s\\n' "$1" >&2
    sed 's/lb_[0-9a-f]\\{16\\}_[A-Za-z0-9_-]\\{43\\}/[redacted]/g' "$errors" >&2
  }
  configured=0
  if command -v claude >/dev/null 2>&1; then
    claude_removed=0
    if claude mcp remove --scope user "$server" </dev/null >/dev/null 2>"$errors"; then
      claude_removed=1
    fi
    if ! claude mcp add --scope user --transport http "$server" "$origin/mcp" --header "Authorization: Bearer $token" </dev/null >/dev/null 2>"$errors"; then
      cli_error "Could not configure $server in Claude Code:"
      if [ "$claude_removed" -eq 1 ]; then
        printf 'The previous %s entry was removed; fix the error above and re-run this command\\n' "$server" >&2
      fi
      manual
      return 1
    fi
    printf 'Configured %s in Claude Code at user scope.\\n' "$server"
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
    if ! codex mcp remove "$server" </dev/null >/dev/null 2>"$errors"; then
      cli_error "Could not replace $server in Codex. The original configuration will be restored:"
      manual
      return 1
    fi
    # The CLI has no static-header flag. Verify the appended configuration with
    # Codex's TOML parser before reporting success; some valid layouts cannot extend.
    printf '\\n[mcp_servers.%s]\\nurl = %s\\nhttp_headers = { Authorization = "Bearer %s" }\\n' "$server" ${shellQuote(JSON.stringify(`${origin}/mcp`))} "$token" >> "$config"
    chmod 600 "$config"
    if ! codex mcp get "$server" </dev/null >/dev/null 2>"$errors"; then
      cli_error "Codex rejected the $server configuration. The original configuration will be restored:"
      manual
      return 1
    fi
    restore_config=0
    printf 'Configured %s in Codex at user scope.\\n' "$server"
    configured=1
  fi
  if [ "$configured" -eq 0 ]; then
    printf '%s\\n' 'Neither Claude Code nor Codex was found on PATH.'
    manual
  fi
  printf 'Next: start a new Claude Code or Codex session and ask it to list entries in %s.\\n' "$blob"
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
