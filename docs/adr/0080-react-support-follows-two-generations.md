# 客户端半的 React 支持面跟着宿主两代走：peer 收 18 / 19、编译面只跟最新那代

Status: accepted

宿主自 0.2.3-alpha.2 起只发 React 19，而本仓的 `engines.dsh` 窗口仍盖着 React 18 的老代次；所以 peer 同时收两代、编译面只跟最新那代，`inert` 统一走一条两代都成立的写法。

## 决定

1. **peer 收两代**（`react` / `react-dom` 都是 `^18.3.1 || ^19.3.1`）：窗口里的实测代次（0.2.0-rc.2 … 0.2.2-rc.5）发的是 React 18，把 peer 收窄成只支持 19，等于把已经真机跑过的代次写成不支持。
2. **编译面跟最新那代**（`devDependencies` 装 `^19.3.1`、`@types/react` 取 `~19.3.3`、`@types/react-dom` 取 `~19.3.0`）：类型面只装一代；19 的类型能编过两代共有的 API，反过来编不过 19 收紧的那两处。
3. **`inert` 只经 `inertProps`（传 `'inert'`）**：19 把 `inert` 声明成 boolean 且把空串当 false（属性被摘掉），dev 还会对 `'true'` / `'false'` 字符串打印 `console.error`；18 则只把字符串原样写进 DOM、传 boolean 会报未知布尔属性告警。HTML 布尔属性规范名 `'inert'` 是两代都「属性在场上且控制台零告警」的写法。
4. **18 那一支由真机名单背书**，不靠编译证明；新增代次先落桌面真机名单，再谈窗口是否还盖着它。

## 边界

- **不按宿主版本分支渲染**：客户端半只用两代共有的 React API，19 新增或 18 已移除的接口（`ReactDOM.render`、`findDOMNode`、字符串 ref、函数组件 `defaultProps` 等）一律不进。
- **不引第二个 React 副本**：`react` / `react/jsx-runtime` / `react-dom` 仍只由宿主冻结模块表解答，构建期留 external。
- **`inert` 之外的 DOM 面差异不归本篇**：主题 token、槽位 DOM 结构那类按 `docs/development.md` 的「宿主换代复核」逐条看。

## 被否掉的替代

- **peer 只写 `^19.3.1`**：窗口里多数实测代次是 18；声明成不支持会让市场与用户读出错的兼容面，而且插件在老代次上其实跑得动。
- **dev 继续装 18 编译**：19 收紧了 `RefObject`（`{ current: T }`）、`cloneElement` 的 props 与 `inert`，装 18 的类型根本编不过新代次的用法，等于对新代次放弃编译面。
- **`inert={true}` 或 `inert="true"`**：`inert={true}` 在 18 下被当成未知布尔属性告警并落成 `inert="true"`；`inert="true"` 在 19 dev 下触发 `validateProperty` 的 `console.error`（`Received the string 'true' for the boolean attribute 'inert'`），违背真机门控制台零 warn/error 要求。
- **按宿主版本分支两套组件**：同一个组件只该有一个实现；两代差异只有一条属性写法，不值得长出第二棵树。

## 后果

`tests/skeleton.test.ts` 的 peer↔dev 判据从「范围逐字相同」改成「dev 区间是 peer 区间的子集」，另加一条「React 家族」钉 peer 收两代、编译面（dev 运行时与 types）跟 19；`tests/client/ui/inert.test.ts` 钉住 `'inert'` 与真实 DOM 零告警渲染；`docs/development.md` 的「宿主换代复核」多一条 React 家族。

锚点：`src/client/ui/inert.ts` 的 `inertProps`；`tests/skeleton.test.ts` 的「React 家族」用例（peer 两代 + 编译面 19）；`tests/client/ui/inert.test.ts`；`docs/development.md` 的「宿主换代复核（升级前逐条看）」；ADR-0046（真机代次账本）