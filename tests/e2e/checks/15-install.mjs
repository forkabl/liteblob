import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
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

async function connect(ctx) {
  const blob = await ctx.createBlob("install");
  return { ...(await ctx.connect(blob)), blob };
}

async function fixture(ctx, clients = true) {
  const dir = await mkdtemp(join(tmpdir(), "liteblob-install-"));
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const temporary = join(dir, "tmp");
  await Promise.all([mkdir(bin), mkdir(home), mkdir(temporary)]);
  // Only the requested client stubs and standard POSIX utilities are on PATH.
  for (const name of [
    "curl",
    "sh",
    "mkdir",
    "chmod",
    "mktemp",
    "cp",
    "mv",
    "rm",
    "sed",
  ]) {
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
        String.raw`#!${process.execPath}
import { appendFileSync, fstatSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const cli = ${JSON.stringify(name)};
const args = process.argv.slice(2);
appendFileSync(process.env.INSTALL_LOG, JSON.stringify({ cli, args, nullStdin: fstatSync(0).isCharacterDevice() }) + "\n");
if (process.env.INSTALL_FAIL === cli + ":" + args[1]) { console.error(process.env.INSTALL_FAILURE_REASON); process.exit(1); }
if (cli === "codex" && args[1] === "remove") {
  const config = process.env.CODEX_HOME + "/config.toml";
  if (existsSync(config)) {
    const header = "[mcp_servers." + args[2] + "]";
    const blocks = readFileSync(config, "utf8").split(/(?=^\[)/m);
    writeFileSync(config, blocks.filter(block => block.split("\n", 1)[0] !== header).join(""));
  }
}
if (cli === "claude") {
  const file = process.env.HOME + "/claude-servers.json";
  const servers = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  if (args[1] === "remove") {
    if (!servers[args[4]]) process.exit(1);
    delete servers[args[4]];
  } else if (args[1] === "add") {
    servers[args[6]] = { url: args[7], header: args[9] };
  }
  writeFileSync(file, JSON.stringify(servers));
}
`,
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
    TMPDIR: temporary,
  };
  return {
    dir,
    home,
    script,
    env,
    claudeServers: async () =>
      JSON.parse(await readFile(join(home, "claude-servers.json"), "utf8")),
    execute: (token) =>
      run(
        "/bin/sh",
        [
          "-c",
          'curl -fsSL "$1/install.sh" | sh -s -- "$2"',
          "liteblob-install",
          ctx.url,
          token,
        ],
        env,
      ),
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
      const { token } = await connect(ctx);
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
      const { blob, token } = await connect(ctx);
      const server = `liteblob-${blob}`;
      const test = await fixture(ctx);
      try {
        const result = await test.execute(token);
        assert.equal(result.code, 0, "installer exits successfully");
        assert.ok(!result.stdout.includes(token));
        assert.ok(!result.stderr.includes(token));
        assert.ok(
          result.stdout.includes(`Configured ${server} in Claude Code`),
        );
        assert.ok(result.stdout.includes(`Configured ${server} in Codex`));
        assert.match(
          result.stdout,
          /start a new Claude Code or Codex session and ask it to list entries/,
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
              args: ["mcp", "remove", "--scope", "user", server],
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
                server,
                `${ctx.url}/mcp`,
                "--header",
                "Authorization: Bearer <redacted>",
              ],
            },
            { cli: "codex", args: ["mcp", "remove", server] },
            { cli: "codex", args: ["mcp", "get", server] },
          ],
        );
        const config = await readFile(
          join(test.env.CODEX_HOME, "config.toml"),
          "utf8",
        );
        assert.ok(
          config.includes(
            `[mcp_servers.${server}]\nurl = "${ctx.url}/mcp"\nhttp_headers = { Authorization = "Bearer ${token}" }`,
          ),
        );
        assert.ok(!config.includes("bearer_token_env_var"));
        assert.ok(
          commands.every((command) => command.nullStdin),
          "client commands get /dev/null on stdin",
        );
        assert.deepEqual(await readdir(test.env.TMPDIR), []);
      } finally {
        await test.close();
      }
    },
  },
  {
    name: "install: reject revoked tokens with a clear 401 before running clients",
    async run(ctx) {
      const { id, token } = await connect(ctx);
      assert.equal(
        (await ctx.admin(`/v1/admin/connections/${id}`, { method: "DELETE" }))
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
      const { blob, token } = await connect(ctx);
      const test = await fixture(ctx, false);
      try {
        const result = await test.execute(token);
        assert.equal(result.code, 0);
        assert.match(result.stdout, /Neither Claude Code nor Codex was found/);
        assert.ok(result.stdout.includes(`Manual setup for blob ${blob}`));
        assert.ok(result.stdout.includes(`liteblob-${blob}`));
        assert.match(result.stdout, /claude mcp add/);
        assert.match(result.stdout, /http_headers/);
        assert.ok(!result.stdout.includes(token));
      } finally {
        await test.close();
      }
    },
  },
];

async function realCodex() {
  const result = await run("/bin/sh", ["-c", "command -v codex"], process.env);
  if (result.code === 0 && result.stdout.trim()) return result.stdout.trim();
  console.log("     skipping real Codex parser checks: codex is not on PATH");
  return null;
}

checks.push(
  {
    name: "install: restore inline-table Codex configuration when real validation fails",
    async run(ctx) {
      const codex = await realCodex();
      if (!codex) return;
      const { token } = await connect(ctx);
      const test = await fixture(ctx);
      try {
        await rm(join(test.env.PATH, "codex"));
        await symlink(codex, join(test.env.PATH, "codex"));
        await mkdir(test.env.CODEX_HOME);
        const config = join(test.env.CODEX_HOME, "config.toml");
        const before = 'mcp_servers = { other = { command = "echo" } }\n';
        await writeFile(config, before);
        const result = await test.execute(token);
        assert.notEqual(
          result.code,
          0,
          "unrepresentable config must fail installation",
        );
        assert.equal(await readFile(config, "utf8"), before);
        assert.ok(!result.stdout.includes("in Codex at user scope"));
        assert.match(result.stdout, /Manual setup/);
        assert.match(result.stderr, /inline table/);
        assert.ok(!result.stderr.includes(token));
        const parsed = await run(
          codex,
          ["mcp", "get", "other", "--json"],
          test.env,
        );
        assert.equal(
          parsed.code,
          0,
          "restored config remains valid to real Codex",
        );
        assert.ok(
          !(await readdir(test.env.CODEX_HOME)).some((name) =>
            name.startsWith(".liteblob-backup."),
          ),
        );
        assert.deepEqual(await readdir(test.env.TMPDIR), []);
      } finally {
        await test.close();
      }
    },
  },
  {
    name: "install: real Codex re-install preserves unrelated configuration",
    async run(ctx) {
      const codex = await realCodex();
      if (!codex) return;
      const { blob, token } = await connect(ctx);
      const server = `liteblob-${blob}`;
      const test = await fixture(ctx);
      try {
        await rm(join(test.env.PATH, "codex"));
        await symlink(codex, join(test.env.PATH, "codex"));
        await mkdir(test.env.CODEX_HOME);
        const config = join(test.env.CODEX_HOME, "config.toml");
        await writeFile(
          config,
          `[mcp_servers.other]\ncommand = "echo"\n\n[mcp_servers.${server}]\nurl = "https://old.invalid/mcp"\n`,
        );
        for (let attempt = 0; attempt < 2; attempt++) {
          const result = await test.execute(token);
          assert.equal(result.code, 0, "real Codex installation succeeds");
          const parsed = await run(
            codex,
            ["mcp", "get", server, "--json"],
            test.env,
          );
          assert.equal(parsed.code, 0);
          const { transport } = JSON.parse(parsed.stdout);
          assert.equal(transport.url, `${ctx.url}/mcp`);
          assert.ok(transport.http_headers.Authorization === `Bearer ${token}`);
          assert.equal(
            (await run(codex, ["mcp", "get", "other", "--json"], test.env))
              .code,
            0,
          );
          assert.equal(
            (await readFile(config, "utf8")).split(`[mcp_servers.${server}]`)
              .length - 1,
            1,
          );
        }
        assert.deepEqual(await readdir(test.env.TMPDIR), []);
      } finally {
        await test.close();
      }
    },
  },
  {
    name: "install: leave a symlinked Codex config untouched and offer manual setup",
    async run(ctx) {
      const { token } = await connect(ctx);
      const test = await fixture(ctx);
      try {
        await mkdir(test.env.CODEX_HOME);
        const target = join(test.home, "dotfiles.toml");
        const before = '[mcp_servers.other]\ncommand = "echo"\n';
        await writeFile(target, before);
        await symlink(target, join(test.env.CODEX_HOME, "config.toml"));
        const result = await test.execute(token);
        assert.notEqual(result.code, 0);
        assert.equal(await readFile(target, "utf8"), before);
        assert.match(result.stderr, /symlink/);
        assert.match(result.stdout, /Manual setup/);
        assert.ok(!(await test.commands()).some(({ cli }) => cli === "codex"));
        assert.deepEqual(await readdir(test.env.TMPDIR), []);
      } finally {
        await test.close();
      }
    },
  },
  {
    name: "install: report CLI reasons, redact the token and roll back Codex failures",
    async run(ctx) {
      const { blob, token } = await connect(ctx);
      const server = `liteblob-${blob}`;
      const other = await connect(ctx);
      for (const failure of ["claude:add", "codex:remove", "codex:get"]) {
        const test = await fixture(ctx);
        try {
          test.env.INSTALL_FAIL = failure;
          test.env.INSTALL_FAILURE_REASON = `permission denied for ${token}; existing token ${other.token}`;
          await mkdir(test.env.CODEX_HOME);
          const config = join(test.env.CODEX_HOME, "config.toml");
          const before = '[mcp_servers.other]\ncommand = "echo"\n';
          await writeFile(config, before);
          if (failure === "claude:add") {
            await writeFile(
              join(test.home, "claude-servers.json"),
              JSON.stringify({
                [server]: { url: "https://previous.invalid/mcp" },
              }),
            );
          }
          const result = await test.execute(token);
          assert.notEqual(result.code, 0);
          assert.match(result.stderr, /permission denied/);
          assert.ok(!result.stderr.includes(token));
          assert.ok(!result.stderr.includes(other.token));
          assert.ok(!result.stdout.includes(token));
          if (failure === "claude:add") {
            assert.deepEqual(Object.keys(await test.claudeServers()), []);
            assert.ok(
              result.stderr.includes(
                `The previous ${server} entry was removed; fix the error above and re-run this command`,
              ),
              "explain that the previous Claude entry was removed",
            );
          }
          assert.equal(await readFile(config, "utf8"), before);
          assert.match(result.stdout, /Manual setup/);
          assert.deepEqual(await readdir(test.env.TMPDIR), []);
          assert.deepEqual(await readdir(test.env.CODEX_HOME), ["config.toml"]);
        } finally {
          await test.close();
        }
      }
    },
  },
  {
    name: "install: truncated downloads execute no installer operations",
    async run(ctx) {
      const { token } = await connect(ctx);
      const test = await fixture(ctx);
      try {
        const script = await readFile(test.script, "utf8");
        const partial = join(test.dir, "truncated.sh");
        await writeFile(
          partial,
          script.slice(0, Math.floor(script.length * 0.8)),
        );
        const curl = join(test.env.PATH, "curl");
        await rm(curl);
        await writeFile(
          curl,
          `#!${process.execPath}\nimport { readFileSync } from "node:fs";\nprocess.stdout.write(readFileSync(${JSON.stringify(partial)}));\nprocess.exit(18);\n`,
        );
        await chmod(curl, 0o700);
        const result = await test.execute(token);
        assert.notEqual(result.code, 0);
        assert.deepEqual(await test.commands(), []);
        const machine = (
          await (await ctx.admin("/v1/admin/connections")).json()
        ).connections.find(({ id }) => id === token.split("_")[1]);
        assert.equal(
          machine.last_used_at,
          null,
          "truncated download never verifies the token",
        );
      } finally {
        await test.close();
      }
    },
  },
  {
    name: "install: send the verification token through curl stdin without exposing it in argv",
    async run(ctx) {
      const { token } = await connect(ctx);
      const test = await fixture(ctx, false);
      try {
        const located = await run("/bin/sh", ["-c", "command -v curl"], {
          PATH: "/usr/bin:/bin",
        });
        const realCurl = located.stdout.trim();
        const curl = join(test.env.PATH, "curl");
        await rm(curl);
        await writeFile(
          curl,
          `#!${process.execPath}\nimport { spawnSync } from "node:child_process";\nimport { appendFileSync, readFileSync } from "node:fs";\nconst args = process.argv.slice(2);\nconst input = args.includes("@-") ? readFileSync(0) : undefined;\nif (args.includes("-H")) appendFileSync(process.env.INSTALL_LOG, JSON.stringify({ stdinHeader: Boolean(input?.toString().startsWith("Authorization: Bearer ")), tokenInArgv: args.some(arg => arg.includes("lb_")) }) + "\\n");\nconst result = spawnSync(${JSON.stringify(realCurl)}, args, { ...(input ? { input } : { stdio: "inherit" }) });\nif (input) { process.stdout.write(result.stdout); process.stderr.write(result.stderr); }\nprocess.exit(result.status ?? 1);\n`,
        );
        await chmod(curl, 0o700);
        assert.equal((await test.execute(token)).code, 0);
        assert.deepEqual(await test.commands(), [
          { stdinHeader: true, tokenInArgv: false },
        ]);
      } finally {
        await test.close();
      }
    },
  },
);

checks.push(
  {
    name: "install: keep two blob servers side by side and replace only the reconnected blob",
    async run(ctx) {
      const first = await connect(ctx);
      const second = await connect(ctx);
      const replacement = await ctx.connect(first.blob);
      const codex = await realCodex();
      const test = await fixture(ctx);
      try {
        if (codex) {
          await rm(join(test.env.PATH, "codex"));
          await symlink(codex, join(test.env.PATH, "codex"));
        }
        await mkdir(test.env.CODEX_HOME);
        const config = join(test.env.CODEX_HOME, "config.toml");
        const preserved =
          '[mcp_servers.liteblob-preserved]\nurl = "https://preserved.invalid/mcp"\n';
        await writeFile(config, preserved);
        for (const connection of [
          first,
          second,
          { ...replacement, blob: first.blob },
        ]) {
          assert.equal(
            (await test.execute(connection.token)).code,
            0,
            "scoped installation succeeds",
          );
        }
        const text = await readFile(config, "utf8");
        assert.ok(text.includes(preserved.trim()));
        for (const { blob, token } of [
          { ...replacement, blob: first.blob },
          second,
        ]) {
          const server = `liteblob-${blob}`;
          assert.equal(text.split(`[mcp_servers.${server}]`).length - 1, 1);
          const section = text
            .split(`[mcp_servers.${server}]`)[1]
            .split("\n[")[0];
          if (!codex)
            assert.ok(
              section.includes(`Authorization = "Bearer ${token}"`),
              "each server retains its own token",
            );
          if (codex) {
            const result = await run(
              codex,
              ["mcp", "get", server, "--json"],
              test.env,
            );
            assert.equal(result.code, 0);
            assert.ok(
              JSON.parse(result.stdout).transport.http_headers.Authorization ===
                `Bearer ${token}`,
            );
          }
        }
        assert.ok(
          !text.includes(first.token),
          "reconnecting replaces the old token",
        );
        const claude = await test.claudeServers();
        assert.deepEqual(
          Object.keys(claude).sort(),
          [`liteblob-${first.blob}`, `liteblob-${second.blob}`].sort(),
        );
        assert.ok(
          claude[`liteblob-${first.blob}`].header ===
            `Authorization: Bearer ${replacement.token}`,
        );
        assert.ok(
          claude[`liteblob-${second.blob}`].header ===
            `Authorization: Bearer ${second.token}`,
        );
        const removals = (await test.commands())
          .filter(({ cli, args }) => cli === "claude" && args[1] === "remove")
          .map(({ args }) => args[4]);
        assert.deepEqual(removals, [
          `liteblob-${first.blob}`,
          `liteblob-${second.blob}`,
          `liteblob-${first.blob}`,
        ]);
        assert.deepEqual(await readdir(test.env.TMPDIR), []);
      } finally {
        await test.close();
      }
    },
  },
  {
    name: "install: reject an empty, ambiguous or unsafe scoped verification response before client changes",
    async run(ctx) {
      const { token } = await connect(ctx);
      const test = await fixture(ctx);
      try {
        const located = await run("/bin/sh", ["-c", "command -v curl"], {
          PATH: "/usr/bin:/bin",
        });
        const realCurl = located.stdout.trim();
        const curl = join(test.env.PATH, "curl");
        await rm(curl);
        await writeFile(
          curl,
          `#!${process.execPath}
import { spawnSync } from "node:child_process";
import { writeFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("-H")) {
  readFileSync(0);
  writeFileSync(args[args.indexOf("-o") + 1], process.env.VERIFICATION_RESPONSE);
  process.stdout.write("200");
} else {
  process.exit(spawnSync(${JSON.stringify(realCurl)}, args, { stdio: "inherit" }).status ?? 1);
}
`,
        );
        await chmod(curl, 0o700);
        const responses = [
          { blobs: [] },
          { blobs: [{ name: "first" }, { name: "second" }] },
          ...[
            "",
            "Uppercase",
            "-leading",
            "bad name",
            "unsafe; echo injected",
            "a".repeat(64),
          ].map((name) => ({ blobs: [{ name }] })),
          { name: "outside-the-list" },
          '{"blobs":[{"name":"first"}]}\n{"blobs":[{"name":"second"}]}',
        ];
        for (const body of responses) {
          test.env.VERIFICATION_RESPONSE =
            typeof body === "string" ? body : JSON.stringify(body);
          const result = await test.execute(token);
          assert.notEqual(
            result.code,
            0,
            "invalid scoped response stops installation",
          );
          assert.match(result.stderr, /exactly one valid blob name/);
          assert.ok(!result.stdout.includes(token));
          assert.ok(!result.stderr.includes(token));
          assert.deepEqual(await test.commands(), []);
          assert.deepEqual(await readdir(test.env.TMPDIR), []);
        }
      } finally {
        await test.close();
      }
    },
  },
);

checks.push({
  name: "install: preserve a maximum-length blob name in both client registrations",
  async run(ctx) {
    const blob = await ctx.createBlob("m".repeat(54));
    assert.equal(blob.length, 63);
    const { token } = await ctx.connect(blob);
    const server = `liteblob-${blob}`;
    const codex = await realCodex();
    const test = await fixture(ctx);
    try {
      if (codex) {
        await rm(join(test.env.PATH, "codex"));
        await symlink(codex, join(test.env.PATH, "codex"));
      }
      assert.equal(
        (await test.execute(token)).code,
        0,
        "maximum-length blob is installable",
      );
      assert.deepEqual(Object.keys(await test.claudeServers()), [server]);
      if (codex) {
        const parsed = await run(
          codex,
          ["mcp", "get", server, "--json"],
          test.env,
        );
        assert.equal(parsed.code, 0);
        assert.ok(
          JSON.parse(parsed.stdout).transport.http_headers.Authorization ===
            `Bearer ${token}`,
        );
      } else {
        const text = await readFile(
          join(test.env.CODEX_HOME, "config.toml"),
          "utf8",
        );
        assert.ok(text.includes(`[mcp_servers.${server}]`));
      }
    } finally {
      await test.close();
    }
  },
});
