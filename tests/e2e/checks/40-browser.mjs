// Drives the admin console in a real Chrome, the way a person uses it. Header
// behaviour such as Origin and Referrer-Policy only shows up in a real browser.

import { existsSync } from "node:fs";
import { assert, unique } from "../lib.mjs";

const CHROME_PATHS = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);

async function withConsole(ctx, run) {
  const executablePath = CHROME_PATHS.find((path) => existsSync(path));
  if (!executablePath) {
    console.log("     skipped: no Chrome found (set CHROME_PATH)");
    return;
  }
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const context = await browser.newContext({
      httpCredentials: { username: "admin", password: ctx.adminSecret },
    });
    await run(await context.newPage());
  } finally {
    await browser.close();
  }
}

export const checks = [
  {
    name: "browser: create, connect, revoke and delete through the real console",
    async run(ctx) {
      await withConsole(ctx, async (page) => {
        const blob = unique("browser");
        const label = unique("laptop");
        await page.goto(`${ctx.url}/admin`);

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
