# 失败文案过线只带码与参数，句子住浏览器半

Status: accepted

非中文用户此前会在英文或日文界面里读到夹在句中的中文错误文本；现在 Node 半与通道诊断只交「码 + 参数」（随失败信封的 `details.text`），句子由浏览器半的 `failure.*` 字典出。

## 背景

语言偏好是**每浏览器**的（宿主把选择存进 `locale.preference`），Node 半根本不知道看页面的是谁，所以服务端无法按语言出话。旧边界因此把通道与协议诊断定为固定中文（见 0009 的边界与 0033 的决定 3）：在只有中英双语时还成立——英文界面里夹中文固然刺眼，但同一批文案的中文原文只有中文用户看得懂，也就没人抱怨。

字典铺到宿主内置的八种语言以后，这条边界成了最刺眼的一处未翻译文本：破坏性操作恰好全挂在失败路径上（会话正在运行、目录已不在、附件超限、回滚没有走完），而它们正是用户必须读懂的那几句。

`details` 是失败信封里已经存在的可扩展格（附件读数就住那），加一格 `text` 不新增线上字段，也不改信封判形。

## 决定

1. **码与参数住 `src/shared/failure-text.ts`**：`FAILURE_TEXT_CODES` 是在册码集，`failureText(code, params)` 造过线物，`isFailureText` 判形；随 `details.text` 过线。
2. **Node 半只挂码**：`server/errors.ts` 的 `verbErrorText` 给动词失败挂码，`attachFailureText` 给任意抛出物挂码；`message` 里的中文原文照留着，是诊断线索，不是上屏物。
3. **句子住浏览器半字典**：`failure.<码>` 键；码到键的映射只有 `src/client/lib/failure.ts` 的一张表，`Record<FailureTextCode, CopyKey>` 是编译闸——加码不补八份字典就编译不过。
4. **本地化在唯一出口落地**：`remote.ts` 的通道诊断、信封失败与 `receipt.ts` 的协议错，都在交出去之前换成上屏原文；下游组件拿到的仍是字符串，二十来处显示面不用改。
5. **读不到码就回退原文**：老服务端、未知新码、脏值都不显示键名或空句。
6. **翻译器在激活时装一次**：语言在会话中切换后，已经落成的错误句不重译——错误句是短命诊断，没有可挂的组件上下文。

## 边界

- 不把 Node 半做成多语言：服务端不新增 locale 读取，也不按语言分叉 `message`。
- 不翻译底层 cause 原文（操作系统错误、宿主抛错原文）：它们作为参数进句，属诊断原文。
- 不覆盖没挂码的普通 `Error`（`bad entry id` 一类内部不变量）：它们走回退原文，补码是后续维护动作。

## 被否方案

- **服务端只出英文**：中文用户从自己的语言退回英文，等于把问题换给主力用户；同一句还要在两处维护。
- **按 `message` 文本匹配翻译**：文案一改就失配，两侧谁先改都危险。
- **把文案句子塞进失败码**：失败码是路由与动词的语义域，不是文案域；膨胀它会让错误处理与界面文案耦合。

## 后果

- 挂了码的失败句跟着界面语言走（未挂码的宿主错误与内部不变量仍显示原文，见「边界」）；`failure.*` 成为字典里的另一类键，八份字典必须同步。
- 老代次不受影响：`details` 的额外键被原样过线并被忽略。
- 语言切换时已显示的错误句停在旧语言，直到下一次失败——与宿主"注册期文案只读一次"的已知限制同源。

锚点：`src/shared/failure-text.ts` 的 `FAILURE_TEXT_CODES` 与 `failureText`；`src/server/errors.ts` 的 `verbErrorText` 与 `attachFailureText`；`src/client/lib/failure.ts` 的 `KEY_OF` 与 `localizedFailure`；`src/client/api/remote.ts` 的 `channelFailure`；`tests/shared/failure-text.test.ts`；`tests/client/lib/failure.test.ts`；0009；0033。
