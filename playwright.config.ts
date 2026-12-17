import { defineConfig } from '@playwright/test';

/**
 * Shared across Dotstore plugins. Copy this file with package.json scripts
 * and the Grunt exec:playwright task. Point WP_BASE_URL at the Local site.
 * The default build runs smoke.spec.ts. release.spec.ts is the full suite.
 * example.spec.ts is kept as a draft.
 */
export default defineConfig({
  testDir: './tests',
  testMatch: /(smoke|release)\.spec\.ts/,
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 20_000 },
  use: {
    baseURL: process.env.WP_BASE_URL || 'http://playwrite.local',
    navigationTimeout: 45_000,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
});
