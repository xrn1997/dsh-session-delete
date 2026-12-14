# 提问目录按预览自然增高

Status: accepted

取代 [ADR-0112](./0112-question-outline-replaces-rail.md) 决定 1 中的右对齐气泡与行数限制：目录条目改为左对齐的提问预览在上、时间在下，并按预览自然增高。右对齐气泡的起点随文本长短漂移，逐条扫读时对不齐；固定行数又会在窄列里藏住预览末尾，单纯增加一行仍受字体与列宽影响。

## 决定

- 每条先展示左对齐的提问预览，再显示时间；服务端已限制预览长度，目录展示整段预览，长词允许折行。
- 目录项按多行文本重排：当前条用链接色浅混底与预览加粗标出，左缘竖条贴住首行，头部计数收成徽章，目录不再画左分隔线。

跳转、跟随和开合行为沿用 ADR-0112 的原约定。

## 后果

- 长会话同时可见的条目会减少，由列表独立滚动。

## 被否掉的替代

- **右对齐气泡**：起点随文本长短改变，逐条扫读时很难对齐。
- **固定行数截断**：窄列里会隐藏预览末尾，单纯增加一行仍受字体与列宽影响。

锚点：`src/client/features/detail/question-outline.tsx` 的 `QuestionOutline`；`src/client/ui/layout.css` 的 `.sd-outline-item` / `.sd-outline-preview`；`tests/client/features/detail/question-outline.test.tsx`；`ADR-0112`。
