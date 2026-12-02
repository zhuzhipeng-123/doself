import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  testMatch: '**/*.e2e.ts',
  workers: 1,
  timeout: 60_000,
  use: {
    channel: process.env.DOSELF_BROWSER_PATH ? undefined : 'msedge',
    launchOptions: { executablePath: process.env.DOSELF_BROWSER_PATH },
    viewport: { width: 1440, height: 1000 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
});
