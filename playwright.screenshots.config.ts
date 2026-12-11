import { defineConfig, devices } from '@playwright/test'

/**
 * 文档截图生成：只跑 `e2e/screenshots.spec.ts`，结果直接写 `docs/screenshots/`。
 *
 * 与 `playwright.config.ts` 分开是因为它**改仓库里的受控产物**，不该混在 `pnpm test:e2e` 的只读
 * 主流程里；台架与浏览器通道的选择方式保持一致。
 */
const channel = process.env.PLAYWRIGHT_CHANNEL

export default defineConfig({
  testDir: './e2e',
  testMatch: 'screenshots.spec.ts',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: channel ?? 'chromium',
      use: { ...devices['Desktop Chrome'], ...(channel === undefined ? {} : { channel }) },
    },
  ],
  webServer: {
    command: 'pnpm exec vite e2e/harness --host 127.0.0.1 --port 4173 --strictPort',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: true,
    timeout: 60_000,
  },
})
