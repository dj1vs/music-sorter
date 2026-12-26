import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.js',
  workers: 1,
  timeout: 150_000,
  expect: { timeout: 30_000 },
  use: {
    browserName: 'chromium',
    baseURL: 'http://127.0.0.1:4173/music-sorter/',
    trace: 'retain-on-failure',
    launchOptions: process.env.MUSIC_SORTER_CHROMIUM ? { executablePath: process.env.MUSIC_SORTER_CHROMIUM } : {},
  },
  webServer: {
    command: 'node scripts/serve.mjs dist',
    url: 'http://127.0.0.1:4173/music-sorter/',
    timeout: 10_000,
  },
});
