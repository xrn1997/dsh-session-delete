import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // 两个 project 而不是一个全局 environment：Node 半的用例要真 `import.meta.url`
    // （`scripts/check-package.ts` 拿它定位 package.json），在 jsdom 下那是 http:// URL，
    // `fileURLToPath` 直接抛 "The URL must be of scheme file"。所以浏览器半单独一个 jsdom 面。
    //
    // 这里**不再有 alias**：浏览器半曾经把 `@deepseek-ai/dsh-client-ui-primitives` 整个替身掉
    // （真包的 `lib/index.js` 顶层 import 了它自己的 shadcn/katex 等一堆不随包发布的依赖，测试进程加载不起来）。
    // 2026-10-02 起本插件自己拥有那层控件（`src/client/ui/*`），替身连同 alias 一起删了——
    // 顺带消掉那条替身固有的盲区："真产物少一个具名导出"在 alias 下是免疫的。
    //
    // 目录形态：`tests/` 与 `src/` 保持**目录级** 1:1（`tests/server/**`、`tests/shared/**`、
    // `tests/client/**`）；文件名对齐源模块（`host-port.test.ts`、`detail.test.ts`），合并过的模块
    // （`read-models.ts` / `member-move.ts` / `search.ts`）允许同目录下按行为切片拆多个文件，文件名
    // 带上源模块名（如 `read-models-archive-rows.test.ts`）。跨模块集成住
    // `tests/integration/{server,client}/**`。不对应任何源文件的是测试基建：`tests/support/**`
    // （共享夹具；`world.test.ts` 钉假件契约）、各层 `support/` 目录与 `tests/perf/**`（手动性能基线，默认 skip）。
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
