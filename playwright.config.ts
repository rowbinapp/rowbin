import { defineConfig, devices } from "@playwright/test";

const baseURL = "http://127.0.0.1:3418";

export default defineConfig({
  testDir: "./e2e/tests/desktop",
  fullyParallel: true,
  timeout: 50_000,
  expect: { timeout: 12_000 },
  workers: 2,
  forbidOnly: !!process.env.CI,
  reporter: "list",
  use: { baseURL, screenshot: "only-on-failure", trace: "retain-on-failure" },
  projects: [
    {
      name: "webkit",
      use: { ...devices["Desktop Safari"], viewport: { width: 1440, height: 900 } },
    },
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 850 } },
    },
  ],
  webServer: process.env.PLAYWRIGHT_SKIP_WEBSERVER
    ? undefined
    : {
        command:
          "bun run desktop:runtime && cargo build --locked -p rowbin && bun run desktop:frontend --mode desktop_test --outDir ../target/test-dist --emptyOutDir && bunx --no-install vite preview --config desktop/vite.config.ts --outDir ../target/test-dist --host 127.0.0.1 --port 3418 --strictPort",
        url: baseURL,
        timeout: 600_000,
        reuseExistingServer: false,
      },
});
