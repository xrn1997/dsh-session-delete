# 面板检索快捷键交给宿主注册

Status: accepted

ADR-0075 记录的 ⌘K 聚焦行为与宿主桌面端会话搜索占用同一组合。窗口监听还会吃掉 Web 的 Mod+Alt+K，无法跟随用户改绑。

取代 ADR-0119 决定 2 中搜索框的 `Ctrl K` 键帽与默认快捷键部分。

在 `src/client/index.tsx` 注册可编辑命令，默认留空，避免与宿主或其他插件争用默认键。命令随插件激活，面板只在检索框存在且没有浮层时提供目标。服务缺席时保留手动检索，不回退到窗口监听。键帽与无障碍提示读取宿主目录。方向键、Esc 等控件操作继续由本地控件处理。

锚点：`src/client/index.tsx` 的 `installSearchShortcut`；`src/client/features/trash/trash-panel.tsx` 的 `TrashPanel`；`src/client/features/search/search-box.tsx` 的 `SearchBox`；`tests/client/index.test.tsx` 的「迟到的检索命令跟随宿主改绑，仅在面板可检索时接管，卸载时撤销」；`e2e/trash-panel.spec.ts` 的「宽屏收起清单后仍可阅读同一条会话，宿主搜索键不展开清单」。
