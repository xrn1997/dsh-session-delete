# dsh-session-delete — Agent 与贡献者工作须知

本仓是单包双半的 DeepSeek Harness（DSH）会话回收站插件：Node / Cordis 后端（`src/server/`）、React 浏览器端（`src/client/`）与共享契约（`src/shared/`）。代码与测试是最终真相，文档冲突时改文档。

## 先读哪份

| 触发场景 | 读 |
| --- | --- |
| 用户安装、功能、兼容性与可调项 | `README.md`（兼容窗口与真机名单事实源在 `package.json`） |
| 模块关系、双半通道、数据流、不变量与术语 | `ARCHITECTURE.md`（术语表在 §7） |
| 已发布版本变化与升级注意 | `CHANGELOG.md` |
| 既有裁决、取舍与被否方案 | `docs/adr/README.md`（写作与不可变规范见 `docs/adr/ADR-FORMAT.md`） |
| 宿主端口成员面 / 客户端槽位注册清单 | `src/server/adapters/ports/host-port.ts`、`src/client/index.tsx` |

动手前先查 `docs/adr/`，需翻案时按 `docs/adr/ADR-FORMAT.md` 新写取代篇；命名新领域概念前先查 `ARCHITECTURE.md` §7。

## 构建与门

```bash
pnpm install
pnpm build        # 先 tsdown 出 JS，后 tsc -p tsconfig.build.json 出 lib/types/**（顺序不可反）
pnpm test         # vitest run（node + client jsdom 双 project）
pnpm typecheck    # tsc --noEmit
pnpm lint         # eslint .（类型规则 + react-hooks + boundaries）
pnpm format:check # biome 排版检查（自动修正用 pnpm format）
pnpm gates        # 唯一完整发版/CI 门入口
pnpm test:e2e     # Playwright 浏览器主流程（不在 gates/CI；首次装 chromium 或设 PLAYWRIGHT_CHANNEL=msedge）
pnpm screenshots  # 重拍 docs/screenshots/ 与 screenshots.json 的图（同样走台架，默认 e2e 不跑）
```

- **直接看退出码**：避免 `pnpm test | tail` 吞掉主命令失败码；单独确认命令退出码。
- **工具分工**（ADR-0103）：`tsc` 管类型形状；ESLint 管 `any`、悬浮 Promise、非空断言与架构边界（`boundaries/dependencies`）；biome 管排版；值依赖环归 `dependency-cruiser`；成员关系、公开面、文件规模、发版正文与包形归 `scripts/check-*.ts`，全跑在 `pnpm gates`。
- **扩展名纪律**（`engines.node >= 24` 原生类型剥离前提）：`scripts/**` 相对 import 必须写 `.ts`；`src/**` 相对 import 写 `.js`、不写 `.ts`（否则声明文件原样带出，而包只发 `.d.ts`）。
- **产物与生效**：`lib/` 不入库，`link:` 安装前先在源码目录 `pnpm build`；Node 半改动必须重启宿主，浏览器半走 HMR（缓存未刷新则硬刷新）。
- **性能基线**（非发版门）：`DSH_PERF=1 pnpm vitest run tests/perf/baseline.test.ts` 仅用于同机前后对比；worker 线程行为由 `pnpm gates` 的 `scripts/verify-worker.ts` 冒烟。

## 硬约束

- **改通道先改契约**：增改 HTTP 段须同步修改 `src/shared/routes.ts`（段名/方法/请求体 schema）、`src/shared/wire.ts` / `src/shared/apply-values.ts`（信封与 zod 值形状）、`src/server/routes/route-table.ts` 与 `src/client/api/remote.ts`。通道只走宿主 `connection` 的 exact Fetch 路由（`/api/dsh-session-delete-api/*`），不建自建前缀或 fallback（ADR-0033）。
- **Cordis 浏览器半激活红线**：条目顶层 `inject` 只写宿主必给的 `slots`；可选服务走 `ctx.get(...)`，可能迟到的服务走 `ctx.inject([...])` scoped 等待——把可选服务写进 `inject` 或条目激活失败（`web boot: N entry did not activate`）会拖死宿主进程。浏览器半改动先在有可见浏览器的隔离 home 验激活。
- **客户端注册落点**：条目注册集中在 `src/client/index.tsx`（唯一例外：会话菜单双轨注册与 `contextMenu.icon` 两个 key 住 `src/client/features/host/context-menu-actions.tsx`，ADR-0059）。
- **跨插件与宿主类型边界**：Node 半对 `@deepseek-ai/*` 只用 `import type`；浏览器半零 `@deepseek-ai/*` import（含 type-only，由 `scripts/check-package.ts` 源码扫描把守）；宿主类型面用本地窄镜像（`src/server/adapters/ports/host-mirror.ts`、`src/client/lib/context.ts`），不装宿主类型包、不做 `declare module`。
- **客户端目录登记**：浏览器半目录形态（`module` / `library`）与层序单源住 `tests/support/client-layers.ts`（`CLIENT_DIRS` / `CLIENT_TIERS`）；新开 `src/client/` 子目录须先登记再建目录，并同步更新 `ARCHITECTURE.md` §3。
- **前缀与清单边界**：所有对外注册名（路由前缀、locale 命名空间、插件 key、`data-dsh-session-delete`、服务名）带插件专属前缀。宿主要求只写顶层 `engines.dsh`，`@deepseek-ai/dsh*` peer 保持零条；`xrn1997.dshReleases` 只列真机实测代次。
- **数据与行为红线**：`$DSH_HOME` 下 `session-trash/` 与 `sessions/` 同卷（`storages/` 不手碰）、移入/恢复不碰归档、移入必摘 session + agent handle（恢复走冷 resume）、附件只随永久删除/孤儿清理删 `.dsh` 内独占图片副本、维护项与可调项只在主面板「维护」档手动触发零定时器、`ENOENT`/`ENOTDIR` 才算缺席（读错响亮失败零写入）——完整数据流与不变量见 `ARCHITECTURE.md` §4–§5。

## 编码与测试约定

- **内聚与已选技术栈**：优先写直白代码，同类逻辑出现 3 次以上再抽通用层；单业务文件建议 150–400 行（硬线 1,200 行由 `scripts/check-size.ts` 守）。已选定标准库：线上值形状用 `zod`（ADR-0101）、跨槽位状态用 `zustand` vanilla（每 `ClientScene` 一份实例，不建全局单例，ADR-0067）、样式用原生 `.css`、格式化用 `biome`。
- **公开面 barrel**：`src/shared/wire.ts`、`src/server/adapters/ports/host-port.ts`、`src/server/services/verbs/permanent-removal.ts`、`src/server/services/trash/{attachments,detail}.ts`、`src/client/features/*/index.ts` 是稳定公开入口（只 re-export 不放业务逻辑；`src/server/services/verbs/batch.ts` 为 `/apply` 入口并承载分派与进度）；新增 barrel 须有真实外部消费者，由 `scripts/check-public-face.ts` 或类型/包装门兜底。
- **测试目录与重心**：单一 `vitest.config.ts`（`node` + `client` jsdom 双 project）。测试统一放在镜像 `src/` 的 `tests/` 下（`tests/server/**`、`tests/shared/**`、`tests/client/**`），跨模块集成与场景放 `tests/integration/{server,client}/`，Playwright 端到端放 `e2e/`（`vitest` 只收集 `tests/`，不扫 `src/`）。以路由分发 + 真临时目录、完整 Feature UI（仅在网络边界拦请求）的集成测试为主力，纯函数/解析器/状态机补单测；夹具取位走 `tests/support/fixture.ts` 的 `must` / `pick`（越界即抛），不写只钉注释/文案/文档字面量的元测试（ADR-0103）；也不给薄 hook、转发组件写 1:1 镜像测试——`tests/**/use-*.test.*` 里对薄 hook 的镜像用例是存量，合并对应模块时随之上移成 Feature 场景或删掉，判据只落在输入输出与屏幕可见结果上。

## 真机验证

1. **隔离 home 启动**：`DSH_HOME=<临时目录> dsh --profile <名> --from-default-profile web --no-open --port 0`，浏览器打开确认页面加载、槽位注册与控制台零 error/warn。
2. **移入与热恢复**：移入回收站 → 恢复 → 直接发消息，确认送达并得到回复（重启后才恢复说明 agent handle 未摘干净）。
3. **附件生命周期**：带图会话走「移入 → 恢复 → 再移入 → 彻底删除」，确认 `.dsh/attachments/v1/objects` 内独占对象消失、源文件仍在、共享引用另一条仍可看图。
4. **维护档全流程**：依次验证按条件移入 / 孤儿会话 / 孤儿附件 / 投影缓存 / 可调项：挂载与切进不发请求 → 点检查出报告 → 内联预览 → 清理 → 重查归零；补暖在旧宿主只出「不支持」中性提示；点进「可调项」可读写三只旋钮。
5. **LAN / 反代鉴权**：绑具体 LAN IP 从另一台机器打开；无 cookie 打 exact 路由回 401；跨站点附件请求回 403 + 失败信封。

冒烟日志里带 token 的 URL 是活凭据，验完立即删除文件。

## 宿主换代复核

- **通道**：核对 `ConnectionFetchRouteLike`（`src/server/routes/connection-route.ts`、ADR-0033）与宿主 `/api` 的 owner / 鉴权行为。
- **清册**：跑 `storageDomain.open` 真实冒烟，核对 `valueSchema.parse` 契约（`src/server/services/trash/manifest.ts`、ADR-0042）。
- **React 两代**：peer 收 `^18.3.1 || ^19.3.1`（18 桌面 / 19 Web）；`inert` 必须走 `src/client/ui/inert.ts` 的 `inertProps`（直接写 `inert=""` 在 React 19 上静默失效，ADR-0080）。
- **槽位 / 主题 / DOM 锚点**：核对 `src/client/index.tsx` 槽位头注、`src/client/ui/ui.css` 主题 token 头注（`Theme.listTokens`）、`data-row-key` 的 `session:` 前缀（`src/client/features/batch/batch-pick.ts`、`src/client/features/trash/trash-entry.tsx`）与 `sidebar.panellist` 的 `<button>` 行结构。
- **清单落账**：复核过的代次落进 `package.json` 的 `xrn1997.dshReleases`；`engines.dsh` 地板由支持面定（ADR-0095）。

## 提交与协作

- **提交格式**：conventional commits `type(scope): 描述`（`type` ∈ `feat`/`fix`/`refactor`/`docs`/`test`/`chore`/`build`/`perf`，跨模块逗号并列），中文动词前置、不写句号；一提交只做一类改动，正文讲为什么。
- **过程工件与工单**：过程计划、审查草稿、采样脚本放本机 `.superpowers/`，不入库；工单走 GitHub Issues（`gh` CLI），外部 PR 不作功能请求。
- **发版权限**：版本号、tag 与 `npm publish` 由维护者执行。

## 发版

1. 运行 `pnpm gates` 确认退出码 0，并对照 `package.json` 人工对齐 `README.md` 的兼容窗口、真机名单与徽章。
2. 在 `CHANGELOG.md` 追加已发布版本（新增 / 变更 / 修复 / 升级注意）；未发布改动不预写。
3. 提升 `package.json` 版本 → 提交 → 推送 annotated tag `Vx.y.z`（先于 npm，release 工作流自动构建并挂 Release 资产）。
4. 执行 `npm publish`（`prepack` 跑 `build`）；构建新增随包产物须同步加入 `package.json` 的 `files` 精确清单。

## 文档与 ADR

- 常驻文档仅 4 份：`README.md`、`ARCHITECTURE.md`（≤ 200 行）、`AGENTS.md`（≤ 8,000 字符）、`CHANGELOG.md`；随包资产（`docs/DETAIL*.md`、`docs/preview*.svg`、`docs/screenshots/`、`THIRD_PARTY_NOTICES.md`）与 `docs/adr/` 不计入。
- 一条事实只住一个家；现行文档只写现在时，引用仓内路径必须真实存在，不写行号，不抄易腐烂计数；ADR 不可变规则见 `docs/adr/ADR-FORMAT.md`。

## 已知环境坑

- **Windows 沙箱**：`node` 子进程 spawn 一律 `EPERM`（vitest 起 esbuild 会撞）。
- **只读 home 的沙箱**：`npm pack`（含 `--dry-run`）要向 `~/.npm/_cacache` 写临时文件，`$HOME` 不可写时 `pnpm gates` 会红在 `pack:dry`（`EROFS`）；设 `npm_config_cache=/tmp/npm-cache` 即可，不是包的问题。
- **浏览器缓存**：`lib/client.js` 无哈希，改浏览器半后必须硬刷新页面。
- **同版本重装**：pnpm 会静默跳过同版本 tarball，真机换包先 `remove` 再 `add`。
- **真机镜像**：随宿主分发的 `@deepseek-ai/*` 用 `link:` 指宿主安装目录，不从 npm 安装。
- **多帧日志**：会话日志是多帧 zstd，Node 原生 API 只给第一帧（读法住 `src/server/services/log/`）。
- **换行符**：入库由 `.gitattributes` 固定 LF，打包读工作树；随包文本出现 CR 会被 `scripts/eol-check.ts` 拦截。
