import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: '.', testMatch: 'console.spec.ts', workers: 1, fullyParallel: false,
  timeout: 60000, retries: 0, reporter: [['list'], ['html', { outputFolder: 'playwright-report', open: 'never' }]],
  outputDir: '../../test-results',
  use: { baseURL: 'http://localhost:3100', browserName: 'chromium', viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', screenshot: 'only-on-failure', trace: 'off', video: 'off' }
});
