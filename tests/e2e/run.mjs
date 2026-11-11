// E2E runner. With LITEBLOB_URL and LITEBLOB_ADMIN_SECRET set it targets that
// deployment; otherwise it starts an isolated `wrangler dev` with fresh storage.
//
//   npm run e2e                     all checks against a local Worker
//   npm run e2e -- --only http      only checks whose name starts with "http"

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { context } from "./lib.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const only = process.argv.includes("--only")
  ? process.argv[process.argv.indexOf("--only") + 1]
  : null;

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startLocal() {
  const dir = await mkdtemp(join(tmpdir(), "liteblob-e2e-"));
  const adminSecret = randomBytes(24).toString("base64url");
  const envFile = join(dir, ".dev.vars");
  await writeFile(envFile, `ADMIN_SECRET=${adminSecret}\n`);
  const port = await freePort();
  const child = spawn(
    "npx",
    [
      "wrangler",
      "dev",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--persist-to",
      join(dir, "state"),
      "--env-file",
      envFile,
      "--show-interactive-dev-session=false",
    ],
    {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      // A shell ADMIN_SECRET would override the isolated Worker's .dev.vars.
      env: {
        ...process.env,
        ADMIN_SECRET: undefined,
        WRANGLER_SEND_METRICS: "false",
      },
    },
  );
  let log = "";
  child.stdout.on("data", (chunk) => {
    log += chunk;
  });
  child.stderr.on("data", (chunk) => {
    log += chunk;
  });
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null)
      throw new Error(`wrangler dev exited:\n${log}`);
    try {
      if ((await fetch(`${url}/healthz`)).ok) break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (Date.now() >= deadline)
    throw new Error(`wrangler dev did not start:\n${log}`);
  return {
    url,
    adminSecret,
    log: () => log,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGTERM");
        await exited;
      }
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const target = process.env.LITEBLOB_URL
  ? {
      url: process.env.LITEBLOB_URL,
      adminSecret: process.env.LITEBLOB_ADMIN_SECRET,
      log: () => "",
      stop: async () => {},
    }
  : await startLocal();
if (!target.adminSecret)
  throw new Error("LITEBLOB_ADMIN_SECRET is required with LITEBLOB_URL");

const ctx = context(target);
const dir = join(root, "tests/e2e/checks");
const files = (await readdir(dir))
  .filter((file) => file.endsWith(".mjs"))
  .sort();
let failed = 0;
let ran = 0;
try {
  for (const file of files) {
    const { checks } = await import(pathToFileURL(join(dir, file)).href);
    for (const check of checks) {
      if (only && !check.name.startsWith(only)) continue;
      ran++;
      const started = Date.now();
      try {
        await check.run(ctx);
        console.log(`ok   ${check.name} (${Date.now() - started} ms)`);
      } catch (error) {
        failed++;
        console.log(`FAIL ${check.name}\n${error?.stack ?? error}`);
      }
    }
  }
} finally {
  if (failed > 0 && target.log())
    console.log(
      `\n--- wrangler dev log (tail) ---\n${target.log().slice(-4000)}`,
    );
  await target.stop();
}
console.log(`\n${ran - failed}/${ran} checks passed against ${target.url}`);
process.exit(failed > 0 || ran === 0 ? 1 : 0);
