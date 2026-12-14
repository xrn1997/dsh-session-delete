# 详情每条消息一颗复制：原文、两级写入、三档反馈

Status: accepted

读者要把一句提问或回答原样带走，此前只能手动选中正文；Markdown 块的选区会带上渲染噪声，折叠的工具块更是选不全。本篇给每条用户 / 助手消息一颗复制按钮，写进剪贴板的是线上块的原话 / Markdown 源码；写入照宿主同一条两级判定，成功与失败都进按钮旁的活区。

## 背景

- 详情正文是块：用户与助手常显，其余折叠。渲染后的文本不是源文——Markdown 渲染会吃掉围栏与转义，折叠块在 DOM 里根本不铺开，选区还会带出「你 · 12:03」这类元信息。
- 宿主 `ui-primitives@0.3.0-rc.1` 已有 `clipboard.ts` / `use-clipboard-copy.ts`：先异步 Clipboard API，缺席或被拒再退回隐藏 textarea + `execCommand`；兜底会挪焦点，写完还给触发它的按钮。
- 面板可能从 `http://<LAN IP>` 打开：非安全上下文里 `navigator.clipboard` 可能整个缺席，只剩兜底那条路。

## 决定

1. **每条用户 / 助手消息一颗复制，复制 `block.text` 原文**：用户的原话、助手的 Markdown 源码。不做渲染后纯文本，也不做 HTML。
2. **按角色命名，截断先说清**：可访问名是「复制你这条消息 / 复制助手这条消息」，截断块追加「（已截断）」；纯附件消息没有可复制的话，不出按钮。
3. **写入照抄宿主两支**：出处与有意差异见两支文件头与 `THIRD_PARTY_NOTICES.md`；判定顺序、返回值与焦点还原不动，本插件只留 `writeClipboard` 一个入口。
4. **反馈三档（idle / copied / failed），成功 1s、失败 2s**：除换图标外，把同一句话写进按钮旁的 `role="status"` 活区，视力与读屏用户拿到同一句；同一句连续播报补一个不换行空格（VoiceOver 会跳过与上一条完全相同的活区文本）。
5. **露出随设备**：有 hover 的设备默认不画，悬停这条消息或键盘聚焦时才浮出；没有 hover 的触屏常亮。只动 `opacity`，按钮始终留在 Tab 序与可访问性树里。
6. **线上契约零改动（I5）**：复制吃的是既有 `blocks[].text` 与 `truncated`。

## 边界

- 不复制渲染结果、不接管系统剪贴板历史、不做整段会话导出。
- 不做「复制为引用 / 复制为纯文本」这类格式选项：首版只有一种「原文」。
- 折叠块（工具 / 思考 / 注入）不参与：它们的正文可能很长，且折叠本身是阅读选择；要复制就先把块展开。

## 后果

- 每块多一颗按钮与一个活区；页级 `role="status"` 查询会同时看见它们，测试按行 / 按块限定。
- 非安全上下文与 jsdom 走 `execCommand` 兜底；两条都失败时按钮与活区一起说「复制失败」，不会静默。
- 剪贴板实现与宿主代次绑定：宿主换代时按 ADR-0044 的抄录与核对流程重走一遍。

## 被否掉的替代

- **每篇详情一颗「复制全文」**：拿不到单独一句，读者还要自己再裁。
- **复制渲染后的纯文本**：Markdown 源文才是可再用的那一份；纯文本会丢围栏与结构。
- **反馈只换图标**：读屏用户拿不到结果，视力用户也要盯着按钮才知道成没成。
- **反馈常驻到下一次点击**：活区留着上一条会干扰读屏的浏览模式，也分不清是哪一次的结果。

锚点：`src/client/ui/clipboard.ts`；`src/client/ui/use-clipboard-copy.ts` 的 `useCopyAction`；`src/client/features/detail/block-render.tsx` 的 `CopyAction` / `MetaRow` / `COPY_LABEL`；`src/client/ui/layout.css` 的 `.sd-copy`；`tests/client/ui/clipboard.test.ts`；`tests/client/features/detail/block-render.test.tsx`；`THIRD_PARTY_NOTICES.md`；`ADR-0044`。
