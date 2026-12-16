# 视图档位和提问目录开关固定在详情栏右上角

Status: accepted

会话列表可以收起后，正文会在可用空间内重新居中。目录开关跟随元信息行时会左右移动，换到长标题的会话还会下移。读者想在原处再次点击，却点到了空白。

## 决定

取代 ADR-0119 决定 4 中工具随元信息行排版的部分。固定标题区用网格给视图菜单和目录开关预留右上角，标题和元信息单独对齐正文。窄屏下返回入口与工具同排，标题在下一行。开关仍是同一颗按钮，目录抽屉仍在标题区下方。

## 被否方案

- 仅把开关推到元信息行最右侧，标题多一行仍会把开关往下推。
- 把工具绝对定位到标题上方，长标题和较长的翻译需要额外测宽才能避让。

锚点：`src/client/features/detail/session-detail.tsx` 的 `SessionDetail`，`src/client/features/trash/detail-pane.tsx` 的 `DetailPane`，`src/client/ui/layout.css` 的 `.sd-view-tools`，`e2e/trash-panel.spec.ts` 的「收起、展开和调整会话列表后，在原来的位置仍能开关提问目录」。
