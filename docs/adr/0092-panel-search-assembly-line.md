# 面板检索态为什么收进「档」的装配线

Status: accepted

两档视图各自手接检索状态机（`useSearch` + `useSearchViewState` 的十三个入参 + 跳转 + 还原点 + 孩子链路），归一后 156 行 / 24 段逐字相同。决定：新增 `useTabSearch(facts)`，接线只写一份，两档只交本档不同的事实；还原点归这一层独占，面板壳只剩一道持久缝。

## 背景

ADR-0065 把「清单读数 → 分组 → 选择面 → 控制器 → 键盘 → 预取 → 详情帧」收成一条「档」的装配线，但把检索态留在各档视图里。随后两档各长出一套自己的跳转与孩子还原（`pendingChild` / `restoreChild`）、各自的「进入检索前的视图态」，`resultRowsOf` 还在视图与 `SearchResults` 里各算一次。ADR-0075 要求两档的检索语义同义（输入非空即切结果视图、右栏三态、命中跳转、清空还原），两份实现迟早会漂——而且已经漂过：同一份「子会话命中先选父行、详情就绪再开孩子」的链路，两档用的状态名与判据已经不同。

## 决定

1. **新增 `use-tab-search.ts` 的 `useTabSearch<Row, Saved>(facts)`**：检索取数、结果行收口、选中与预览、命中跳转、还原点、子会话命中链路都在这一处；接线内部不出现「回收站 / 归档」分支。
2. **`TabSearchFacts` 只交本档不同的事实**：行与组根标题、选中动作与下钻位、进入检索前的视图态（capture / restore）、孩子目标与存在判据、窄档退回、跨挂载快照的暂停、持久缝。它们是本档的值与回调，不是第二份接线。
3. **还原点只有一个主人**：`Saved` 值住 `useTabSearch` 的 ref；状态机只认 `SearchRestorePoint`（read / capture / restore）这一面，面板壳只实现 `persist.read` / `persist.write` 两格——「谁先清 ref」的隐式顺序不再存在。
4. **`resultRowsOf` 只算一次**：视图把 `useTabSearch` 收好的 `rows` 交给 `SearchResults`，结果组件不再按 `state.page` 重算。
5. **状态仍每档一份**：两个 `useTabSearch` 实例互不读写，查询串仍归面板壳（ADR-0060 决定第 4 条、ADR-0075 的边界不翻）。

## 边界

- 检索语义与 DOM / aria / 文案一格不动：标题命中首页给全、正文命中出预览、子会话命中开孩子、「在完整详情中打开」先退检索、清空还原、窄档先退回清单。
- 面板壳仍拥有查询串、两档互斥、还原点的持久化位置；档内状态仍各一份。
- 多选态检索退场、检索期间暂停跨挂载选中快照（回收站有、归档没有）由 facts 交进来，接线不做档位判断。
- 不改 `use-search-view.ts` 的选中 / 预览状态机，只把它的还原点入参从「两份 ref」收成一份 `SearchRestorePoint`。

## 后果

- 两档视图各剩 adapter 与 JSX：改检索行为只改一个 module，第三档接入不再复制接线。
- 还原点不再靠「壳 ref 与状态机 ref 谁先清」成立：清空与还原只走 `SearchRestorePoint` 一处。
- 两档检索接线只剩一条：`use-tab-search.test.tsx` 覆盖共用协议（还原点 / 跳转 / 孩子命中）；两档原有视图套件保留，检索语义与 DOM 契约仍按档验。

## 被否掉的替代

- **两档各写一遍（原样）**：156 行已经漂过一次（`pendingChild` / `restoreChild` 两套状态名），第三次复制就是第三套。
- **把两档状态合成一台状态机**：违反 ADR-0060 决定第 4 条；两档的键、详情账本、选中语义本就不同，合并会把两条数据语义压成条件分支。
- **只抽 JSX**：重复的是接线（取数、还原、跳转、孩子链路），不是标记。
- **还原点留在面板壳、传进状态机**：读写与清空分散两处，正是这次要修的三主人问题；壳只该做跨卸载的持久化。

锚点：`src/client/panel/use-tab-search.ts`（`useTabSearch` / `TabSearchFacts` / `TabSearch`）；`src/client/search/use-search-view.ts`（`SearchRestorePoint` / `useSearchViewState`）；`src/client/panel/trash-tab.tsx`；`src/client/panel/archive-pane.tsx`；`tests/client/panel/use-tab-search.test.tsx`；`tests/client/panel/trash-tab-search.test.tsx`；`tests/client/search/use-search-view.test.tsx`；ADR-0065；ADR-0075；ADR-0060
