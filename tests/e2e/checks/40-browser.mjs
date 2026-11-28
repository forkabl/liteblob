// Drives the admin console in a real Chrome, the way a person uses it. Header
// behaviour such as Origin and Referrer-Policy only shows up in a real browser.
// Set E2E_SCREENSHOTS=<dir> to keep desktop and mobile screenshots.

import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { assert, unique } from "../lib.mjs";

const CHROME_PATHS = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);

async function withConsole(run) {
  const executablePath = CHROME_PATHS.find((path) => existsSync(path));
  if (!executablePath) {
    console.log("     skipped: no Chrome found (set CHROME_PATH)");
    return;
  }
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    await run(await (await browser.newContext()).newPage());
  } finally {
    await browser.close();
  }
}

async function signIn(ctx, page, password = ctx.adminSecret) {
  await page.getByLabel("Admin password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

async function screenshot(page, name) {
  const dir = process.env.E2E_SCREENSHOTS;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  for (const [label, width] of [
    ["desktop", 1280],
    ["mobile", 390],
  ]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => resolve())),
    );
    await page.screenshot({
      path: join(dir, `${name}-${label}.png`),
      fullPage: true,
    });
  }
  await page.setViewportSize({ width: 1280, height: 844 });
}

export const checks = [
  {
    name: "browser: password login, errors, deep links, persistence, and logout",
    async run(ctx) {
      await withConsole(async (page) => {
        const blob = await ctx.createBlob("browser-login");
        const deep = `${ctx.url}/admin/blobs/${blob}/connect`;
        await page.goto(deep);
        await page.getByLabel("Admin password").waitFor({ timeout: 5000 });
        assert.equal(await page.locator('input[name="username"]').count(), 0);
        assert.equal(
          await page.getByRole("button", { name: "Sign out" }).count(),
          0,
        );
        await screenshot(page, "admin-login");
        await signIn(ctx, page, "wrong-password");
        await page.getByRole("alert").waitFor();
        assert.match(
          await page.getByRole("alert").textContent(),
          /Incorrect password/,
        );
        assert.equal(await page.getByLabel("Admin password").inputValue(), "");
        await screenshot(page, "admin-login-error");
        await signIn(ctx, page);
        await page.waitForURL(deep);
        await page.getByRole("heading", { name: `Connect ${blob}` }).waitFor();
        await page.goto(`${ctx.url}/admin`);
        await page.reload();
        await page
          .getByRole("heading", { name: "Blobs", exact: true })
          .waitFor();
        await screenshot(page, "admin-home");
        assert.equal(await page.evaluate(() => document.cookie), "");
        await page
          .getByRole("button", { name: "Sign out", exact: true })
          .click();
        await page.waitForURL(`${ctx.url}/admin/login`);
        await page.goto(`${ctx.url}/admin`);
        await page.getByLabel("Admin password").waitFor();
        assert.equal(
          await page
            .getByRole("heading", { name: "Blobs", exact: true })
            .count(),
          0,
        );
      });
    },
  },
  {
    name: "browser: create, connect, revoke and delete through the real console",
    async run(ctx) {
      await withConsole(async (page) => {
        const blob = unique("browser");
        const label = unique("laptop");
        await page.goto(`${ctx.url}/admin`);
        await signIn(ctx, page);
        await page.waitForURL(`${ctx.url}/admin`);

        await page.fill('input[name="name"]', blob);
        await page.click('form[action="/admin/blobs"] button');
        await page.waitForURL(`${ctx.url}/admin`);
        assert.ok(await page.isVisible(`text=${blob}`), "blob is listed");

        await page.click(`a[href="/admin/blobs/${blob}/connect"]`);
        await page.fill('input[name="label"]', label);
        await page.click('form[action$="/connections"] button');
        const command = await page.textContent("pre.command");
        assert.match(
          command ?? "",
          /install\.sh \| sh -s -- lb_[0-9a-f]{16}_[A-Za-z0-9_-]{43}/,
          `connect shows the install command, got: ${await page.textContent("main")}`,
        );
        const token = command.match(/lb_[0-9a-f]{16}_[A-Za-z0-9_-]{43}/)[0];
        assert.equal(
          (await ctx.request("/v1/blobs", { token })).status,
          200,
          "the new token works",
        );

        await page.click('a[href="/admin"]');
        const id = token.split("_")[1];
        await page.click(`a[href="/admin/connections/${id}/revoke"]`);
        await page.click("button.danger");
        await page.waitForURL(`${ctx.url}/admin`);
        assert.equal(
          (await ctx.request("/v1/blobs", { token })).status,
          401,
          "revoked token is rejected",
        );

        await page.click(`a[href="/admin/blobs/${blob}/delete"]`);
        await page.click("button.danger");
        await page.waitForURL(`${ctx.url}/admin`);
        assert.ok(
          !(await page.isVisible(`text=${blob}`)),
          "deleted blob is gone",
        );
      });
    },
  },
];
