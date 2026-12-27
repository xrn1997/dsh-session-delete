import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // 包形检查依赖 Node 的 file: 模块地址，浏览器组件另用 jsdom。
    projects: [
      {
        test: {
          name: 'node',
          // 整棵 `tests/` 都算 Node 面，只把 jsdom 那两支让给下面的 client project：
          // 逐目录点名会在新加一层时悄悄漏跑整批用例。`exclude` 是**替换**默认表而不是往里加，
          // 所以 `node_modules` / `dist` 那两条得自己留着。
          include: ['tests/**/*.test.ts'],
          exclude: ['**/node_modules/**', '**/dist/**', 'tests/client/**', 'tests/integration/client/**'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'client',
          include: ['tests/client/**/*.test.{ts,tsx}', 'tests/integration/client/**/*.test.{ts,tsx}'],
          environment: 'jsdom',
          setupFiles: ['./tests/client/support/setup.ts'],
        },
      },
    ],
  },
})
