import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert } from "../lib.mjs";

async function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => {
      stdout += data;
    });
    child.stderr.on("data", (data) => {
      stderr += data;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function fixture(ctx, clients = true) {
  const dir = await mkdtemp(join(tmpdir(), "liteblob-install-"));
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  await Promise.all([mkdir(bin), mkdir(home)]);
  // Only the requested client stubs and standard POSIX utilities are on PATH.
  for (const name of ["curl", "mkdir", "chmod"]) {
    const located = await run("/bin/sh", ["-c", `command -v ${name}`], {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    });
    assert.equal(located.code, 0);
    await symlink(located.stdout.trim(), join(bin, name));
  }
  const log = join(dir, "commands.jsonl");
  if (clients) {
    for (const name of ["claude", "codex"]) {
      const stub = join(bin, name);
      await writeFile(
        stub,
        `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nappendFileSync(process.env.INSTALL_LOG, JSON.stringify({ cli: ${JSON.stringify(name)}, args: process.argv.slice(2) }) + "\\n");\nif (${JSON.stringify(name)} === "claude" && process.argv[3] === "remove") process.exit(1);\n`,
      );
      await chmod(stub, 0o700);
    }
  }
  const script = join(dir, "install.sh");
  const response = await ctx.request("/install.sh");
  assert.equal(response.status, 200);
  await writeFile(script, await response.text());
  const env = {
    PATH: bin,
    HOME: home,
    CODEX_HOME: join(home, ".codex"),
    INSTALL_LOG: log,
  };
  return {
    dir,
    home,
    script,
    env,
    execute: (token) => run("/bin/sh", [script, token], env),
    async commands() {
      try {
        return (await readFile(log, "utf8"))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
      }
    },
    close: () => rm(dir, { recursive: true, force: true }),
  };
}

export const checks = [
  {
    name: "install: serve a public POSIX script with this origin and no secrets",
    async run(ctx) {
      const { token } = await ctx.addMachine();
      const response = await ctx.request("/install.sh");
      assert.equal(response.status, 200);
      assert.equal(
        response.headers.get("content-type"),
        "text/plain; charset=utf-8",
      );
      const text = await response.text();
      assert.ok(text.startsWith("#!/bin/sh\nset -eu\n"));
      assert.ok(text.includes(ctx.url));
      assert.ok(!text.includes(ctx.adminSecret));
      assert.ok(!text.includes(token));
      assert.ok(text.includes("/v1/blobs"));
      const test = await fixture(ctx);
      try {
        assert.equal(
          (await run("/bin/sh", ["-n", test.script], test.env)).code,
          0,
        );
      } finally {
        await test.close();
      }
    },
  },
  {
    name: "install: reject malformed tokens before changing client configuration",
    async run(ctx) {
      const test = await fixture(ctx);
      try {
        for (const token of [
          "bad",
          "lb_short_secret",
          `lb_${"0".repeat(16)}_${"!".repeat(43)}`,
          `lb_${"G".repeat(16)}_${"a".repeat(43)}`,
        ]) {
          const result = await test.execute(token);
          assert.notEqual(result.code, 0);
          assert.match(result.stderr, /Invalid Liteblob token format/);
          assert.ok(!result.stdout.includes(token));
          assert.ok(!result.stderr.includes(token));
        }
        assert.deepEqual(await test.commands(), []);
      } finally {
        await test.close();
      }
    },
  },
  {
    name: "install: verify tokens and replace both client registrations without exporting a token",
    async run(ctx) {
      const { token } = await ctx.addMachine();
      const test = await fixture(ctx);
      try {
        const result = await test.execute(token);
        assert.equal(result.code, 0, "installer exits successfully");
        assert.ok(!result.stdout.includes(token));
        assert.ok(!result.stderr.includes(token));
        assert.match(result.stdout, /Configured Liteblob in Claude Code/);
        assert.match(result.stdout, /Configured Liteblob in Codex/);
        assert.match(
          result.stdout,
          /start a new Claude Code or Codex session and ask it to list your blobs/,
        );
        const commands = await test.commands();
        assert.deepEqual(
          commands.map(({ cli, args }) => ({
            cli,
            args: args.map((arg) => arg.replace(token, "<redacted>")),
          })),
          [
            {
              cli: "claude",
              args: ["mcp", "remove", "--scope", "user", "liteblob"],
            },
            {
              cli: "claude",
              args: [
                "mcp",
                "add",
                "--scope",
                "user",
                "--transport",
                "http",
                "liteblob",
                `${ctx.url}/mcp`,
                "--header",
                "Authorization: Bearer <redacted>",
              ],
            },
            { cli: "codex", args: ["mcp", "remove", "liteblob"] },
          ],
        );
        const config = await readFile(
          join(test.env.CODEX_HOME, "config.toml"),
          "utf8",
        );
        assert.ok(
          config.includes(
            `[mcp_servers.liteblob]\nurl = "${ctx.url}/mcp"\nhttp_headers = { Authorization = "Bearer ${token}" }`,
          ),
        );
        assert.ok(!config.includes("bearer_token_env_var"));
      } finally {
        await test.close();
      }
    },
  },
  {
    name: "install: reject revoked tokens with a clear 401 before running clients",
    async run(ctx) {
      const { id, token } = await ctx.addMachine();
      assert.equal(
        (await ctx.admin(`/v1/admin/machines/${id}`, { method: "DELETE" }))
          .status,
        204,
      );
      const test = await fixture(ctx);
      try {
        const result = await test.execute(token);
        assert.notEqual(result.code, 0);
        assert.match(result.stderr, /rejected this token \(401\)/);
        assert.ok(!result.stdout.includes(token));
        assert.ok(!result.stderr.includes(token));
        assert.deepEqual(await test.commands(), []);
      } finally {
        await test.close();
      }
    },
  },
  {
    name: "install: offer manual setup when neither client is installed",
    async run(ctx) {
      const { token } = await ctx.addMachine();
      const test = await fixture(ctx, false);
      try {
        const result = await test.execute(token);
        assert.equal(result.code, 0);
        assert.match(result.stdout, /Neither Claude Code nor Codex was found/);
        assert.match(result.stdout, /claude mcp add/);
        assert.match(result.stdout, /http_headers/);
        assert.ok(!result.stdout.includes(token));
      } finally {
        await test.close();
      }
    },
  },
];
