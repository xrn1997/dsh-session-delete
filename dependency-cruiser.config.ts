import type { IConfiguration } from 'dependency-cruiser'

/**
 * 值依赖环门（成熟工具）：`dependency-cruiser` 的 `no-circular`。
 *
 * 为什么不是自研 AST：环检测是通用图问题，`tsPreCompilationDeps: false` 会在解析期就排掉
 * `import type` / 全 type 具名导入——与运行期「擦除后不留边」同一口径，不必自己遍历语法树。
 *
 * 唯一豁免是 ADR-0067 登记的场景 seam：`src/client/scene.ts` 与 `src/client/state/*` 互相 import。
 * 规则用 `from.pathNot` 把这一族边的报告主体排掉；hub 与其它层成环仍会由另一端的 `from` 报出来。
 */
export default {
  forbidden: [
    {
      name: 'no-circular-values',
      severity: 'error',
      comment: '值 import 必须无环（type-only 已由 tsPreCompilationDeps:false 排除）；scene hub ↔ state 是登记 seam。',
      from: { pathNot: '^src/client/(scene\\.ts$|state/)' },
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsPreCompilationDeps: false,
    tsConfig: { fileName: 'tsconfig.json' },
    exclude: { path: '^(lib|node_modules|tests|scripts|e2e)/' },
  },
} satisfies IConfiguration
