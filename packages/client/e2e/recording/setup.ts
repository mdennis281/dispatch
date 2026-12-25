/**
 * One dev server and one browser for the whole run, handed to the workers by url.
 */
import { chromium } from "@playwright/test";
import { join } from "node:path";
import { createServer } from "vite";
import { clientRoot } from "./paths.js";

export default async function setup(): Promise<() => Promise<void>> {
  // An agent's shell inherits the INSTALLED app's environment. Nothing below reads
  // it today; clearing it is what keeps that true of whatever Vite's config grows
  // next. The build stamp is fixed because the sidebar prints it.
  for (const key of Object.keys(process.env)) {
    if (/^(DISPATCH|CM)_/.test(key) && !/^DISPATCH_[A-Z]+_BASELINE$/.test(key)) delete process.env[key];
  }
  process.env.DISPATCH_BUILD_VERSION = "2026.01.05.00000";

  const vite = await createServer({
    root: clientRoot,
    configFile: join(clientRoot, "vite.config.ts"),
    // Its own cache: a dev server on the same checkout would otherwise have its
    // optimised deps rewritten underneath it.
    cacheDir: join(clientRoot, "node_modules/.vite-recording-e2e"),
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
  });
  await vite.listen();
  const address = vite.httpServer?.address();
  if (!address || typeof address === "string") throw new Error("vite did not report a port");
  const url = `http://127.0.0.1:${address.port}`;

  const browser = await chromium.launchServer({ headless: true });

  // Load the app once before anyone is timed. Cold, this compiles the whole client,
  // and every worker asking for that at the same moment is that many times the wait.
  const warm = await chromium.connect(browser.wsEndpoint());
  const page = await warm.newPage();
  await page.goto(url, { timeout: 240_000 });
  await page.locator("#root > *").first().waitFor({ state: "attached", timeout: 240_000 });
  await warm.close();

  process.env.RECORDING_URL = url;
  process.env.RECORDING_BROWSER = browser.wsEndpoint();
  return async () => {
    await browser.close();
    await vite.close();
  };
}
