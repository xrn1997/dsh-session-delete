import { defineConfig, devices } from '@playwright/test'

/**
 * 浏览器主流程（e2e 层，见 AGENTS.md）：真浏览器 + 真面板，网络边界用内存假远端。
 *
 * 默认用 Playwright 自带的 Chromium（首次先跑 `pnpm exec playwright install chromium`）。
 * 不想下载浏览器时可复用系统通道：`PLAYWRIGHT_CHANNEL=msedge pnpm test:e2e`（Windows）。
 *
 * 台架只挂浏览器半，不启动 DSH 宿主：宿主的真机验证仍按 AGENTS.md 人工执行（CI 不跑本层）。
 */
const channel = process.env.PLAYWRIGHT_CHANNEL

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  // 文档截图是受控产物（会写 `docs/screenshots/`），不进默认 e2e：单独跑 `pnpm screenshots`。
  testIgnore: '**/screenshots.spec.ts',
  fullyParallel: true,
  timeout: 30_000,
  expect: { timeout: 5_000 },
  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: 'retain-on-failure',
    viewport: { width: 1280, height: 800 },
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
