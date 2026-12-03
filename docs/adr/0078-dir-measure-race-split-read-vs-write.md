# ADR-0078 — 目录测量的 ENOENT 竞态：读路径折叠成「不在」，写计划复核根目录后响亮失败

Status: accepted

`exists` 与 `sizeOfDir` 之间目录消失会报 `sizeOfDir` 的递归 ENOENT；ADR-0027 一律折成「目录不在」。这在写计划里会跳过删目录、照样摘清册行，留下「行没了、目录还在」的孤儿；现在按调用路径分策：读路径照旧折叠，写计划复核根目录、仍在就响亮失败。

## 背景

ADR-0027 的折叠是为 `/list` 定的：清单面板是恢复其它条目的唯一入口，一次瞬态竞态不该让整张清单读失败；回收站行仍在清册里，报 0 字节只是少算。同一个度量函数也服务 purge / orphan-clean 的计划：那里「不在」不是一条读数，而是「这趟没有目录可删」的判据——执行器跳过 `removeDir`，随后照常摘清册行，故障现场变成一条没有目录的回收站行（下一次对账能重建行，但 `workspaceId` / `wasArchived` / `parentEntryId` 已经降级）。盘上成员更糟：被记成缺席后从 `members` 里消失，目录留在 `sessions/` 且没有任何清册行指向它。

递归 ENOENT 有两种形状：根目录真的没了（折叠安全），或只是递归里的某个子文件恰好消失（根仍在，读数不完整）。写计划必须把两者分开。

## 决定

1. `probeDir` 收一个竞态策略（`'absent' | 'throw'`）；`measureTrashRow` / `measureMemberDir` / `measureMembers` 原样转交，调用点显式声明。
2. **读路径**（`planVisibleTrash` 的 `/list`、`loadOrphanGroups` 的 `/orphans`）用 `'absent'`：ENOENT 直接折叠成缺席 / 0 字节，与 ADR-0027 一致——它们没有删除动作。
3. **写计划**（`planTrashRemoval`、`planMemberRemovals`、`plannedAttachmentDirs`）用 `'throw'`：ENOENT 后复核根目录，根也不在才折叠；根仍在则把 ENOENT 原样抛出，让这一条计划失败、留着重试。
4. 其它读错误（EACCES / EIO）不因这条分流改变：两条路径都照旧响亮抛出（ADR-0039）。

## 边界

- 只改 `src/verbs/permanent-removal.ts` 的度量口径与其调用点；`sizeOfDir` 自身、`removeDir` 的 `force` 语义、清册对账都不动。
- 读路径保持 ADR-0027 的 `/list` 失败面：非 ENOENT 的读失败仍让整张清单失败；写计划新增的失败面只落在「根仍在的递归 ENOENT」这一格。
- `orphan-clean` 的扫描面先走读策略（成员不丢，读不出的按 0 字节报）；真要删时由 `planOrphanRemoval` 的写策略重新量，根仍在就失败、目录留着。扫描这一轮的读失准不会变成删除。
- 不加重试：重试只能把瞬态概率变小，不能把「根仍在」变成安全；对写计划而言，失败等重试比删错安全。

## 后果

- 写计划的 `sizeOfDir` 递归 ENOENT 现在会多问一次根目录 `exists`（只在错误路径上付）。
- 一次子文件瞬态消失不会再让 purge / orphan-clean 把「目录不在」当成事实：该条失败、目录留着，下一次重试重新量。
- `/list` 与 `/orphans` 的读数行为与失败面保持原样。

## 被否掉的替代

- **一律折叠成「不在」**（ADR-0027 原样）：写计划会在根仍在时跳过删目录、摘清册行，制造孤儿。
- **一律复核根目录后失败**：一次子文件竞态就让整张 `/list` 与 `/orphans` 读失败，拿掉了清单的恢复入口可用性。
- **读路径也复核根目录再决定**：把两种 ENOENT 分开了，但读路径仍可能因一次子文件消失而整张读失败；读路径没有删除动作，不值得付这类失败面。
- **写计划先重试 `sizeOfDir`**：只降低概率，根仍在而子文件持续消失（或宿主读到损坏目录）时仍要落在「折叠还是失败」上；多一次递归量目录还会把失败窗口拉长。

锚点：`src/verbs/permanent-removal.ts` 的 `probeDir` / `measureTrashRow` / `measureMemberDir` / `measureMembers` / `planVisibleTrash` / `planTrashRemoval` / `plannedAttachmentDirs`；`src/verbs/orphan-subagents.ts` 的 `loadOrphanGroups`；`tests/permanent-removal.test.ts`；ADR-0027（ENOENT 折叠的原始裁决）；ADR-0039（读不出不是没有）；ADR-0077（失败 purge 的账本回滚）