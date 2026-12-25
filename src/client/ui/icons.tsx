/**
 * 与 dsh-novel 共用的图标在各自的 ui/icons.tsx 保存一份，保持相同的路径、笔宽与端点。
 * 16 / 20 格图标除**十枚自绘字形**（恢复箭头、开盖垃圾桶、检索放大镜、多选两态、排序三态、目录列表、导入）外逐条抄自
 * `@deepseek-ai/dsh-client-ui-primitives` 的明文产物（出处与改写规则见 `ui.css` 头注）。
 *
 * 只留本插件用到的：垃圾桶（常规与开盖）、警示、文件夹（开盖填充 / 闭盒描边）、**实心三角**（分组头悬停时的
 * 折叠指示）、关闭叉、圆圈对勾、对勾、下折/右折 chevron、恢复（自绘回退箭头）、
 * 解除归档（`unarchive-outline`）、子会话分支（branch）。
 * **官方字形几何、`viewBox`、`strokeWidth` 逐字不动**——改了就不再与宿主同屏同形。
 * 官方每个字形自带自己的格子：多数 16×16，`unarchive-outline` 是 20×20（官方默认 `size` 也跟着格子走），
 * 所以共用外框 `IconFrame` 的 `viewBox` 可覆盖，默认仍是 16×16。
 *
 * **十枚自绘字形**：
 * - `IconRestoreOutlineRegular`（回收站行的「恢复」）：官方 `unarchive-outline` 说的是
 *   "从归档里放出来"，对"把删掉的会话放回去"不表意、轮廓又与归档动作的"箱子"太近，`refresh-outline`
 *   （顺时针圆箭头）读起来是"刷新"。归档档的「解除归档」则正用官方 `unarchive-outline`——宿主工作区行的
 *   同名动作就是那一枚（同为 `size={14}`）。自绘的 ↩ 沿用宿主 16×16 / 1px 描边的一族几何，不伪装成官方图标。
 * - `IconTrashOpen`（拖放投放悬停/提交时的开盖垃圾桶）：宿主原语库没有开盖字形，按同一 16×16 / 1px 描边自绘。
 * - `IconSearchOutlineRegular`（检索框与结果视图）：官方集里没有放大镜字形，按同一 16×16 / 1px 描边自绘。
 * - `IconMultiSelectStack`（「多选」入口）：官方集里没有「多选 / 多份选择」字形，取自用户 2026-12-02 样张、
 *   按同一 16×16 / 1px 描边重画（叠层勾选框：前框 + 勾 + 右下一条叠层线，比单框更达意）。
 * - `IconMultiSelectExit`（「退出多选」）：同一份用户样张的「框 + 叉」，多选态检索框已退场，这枚叉不与
 *   清除 ✕ 同排出现。
 * - `IconSortDescOutlineRegular` / `IconSortAscOutlineRegular` / `IconSortFolderOutlineRegular`（排序三态）：
 *   官方集里没有排序字形，按同一 16×16 / 1px 描边自绘。三枚共用「三横线递减」，右下分别换下箭头 /
 *   上箭头 / 小文件夹；字形跟当前排序方式（文件夹 / 时间倒序 / 时间正序）。
 * - `IconListOutlineRegular`（窄面板里打开提问目录的药丸）：官方集里没有列表字形，按同一 16×16 / 1px
 *   描边自绘「三行圆点 + 横线」。不带走序箭头——与排序三态同形会让读者以为那也是一颗排序钮。
 * - `IconImportOutlineRegular`（回收站工具行「导入清单」与详情页「导出 Markdown」）：托盘 + 向下落入箭头，沿用同一 16×16 / 1px 描边。
 *
 * 两条与官方实现的差异（都是减法，不是改写）：
 * - 只暴露 `size`：调用处只传 `size`，不摊开官方整个图标 API。
 * - 不做 stroke 常量：只有一个档位，直接写 1。
 */
import type { ReactElement, ReactNode } from 'react'

/** 宿主图标组件的实际使用面：一个方形边长，色走 `currentColor`。 */
export interface IconProps {
  // JSX 侧 `size={可能为 undefined 的表达式}` 是既定写法：可选即接受显式 undefined。
  size?: number | undefined
}

/** 各图标共用的外框（官方每个 artwork 函数里逐字重复的那一段）。
 *  `viewBox` 默认 16×16；官方字形自带格子，20 格那一档（`unarchive-outline`）由组件自己覆盖。 */
function IconFrame({
  size = 16,
  viewBox = '0 0 16 16',
  children,
}: IconProps & { viewBox?: string; children: ReactNode }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox={viewBox}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      strokeWidth={1}
    >
      {children}
    </svg>
  )
}

export function IconTrashOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <path d="M1.28149 3.88831H14.7187" stroke="currentColor" />
      <path
        d="M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833"
        stroke="currentColor"
      />
      <path
        d="M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831"
        stroke="currentColor"
      />
      <path d="M6.44946 6.98926V11.1238" stroke="currentColor" />
      <path d="M9.55054 6.98926V11.1238" stroke="currentColor" />
    </IconFrame>
  )
}

/**
 * 开盖垃圾桶（自绘，只在拖放悬停与提交态且可删时用——「张嘴等吞」是可删性的图标表达）。
 * 与 `IconTrashOutlineRegular` 同一 16 网格与线宽，只换几何：桶口敞开（无顶沿横线），
 * 盖子掀到左上（盖板 + 盖柄两笔）。宿主原语库无对应字形，故自绘。
 */
export function IconTrashOpen({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <path
        d="M3.25 4.35L3.87 13.3C3.9 13.55 4.02 13.78 4.21 13.95C4.4 14.12 4.65 14.21 4.9 14.2H11.1C11.35 14.21 11.6 14.12 11.79 13.95C11.98 13.78 12.1 13.55 12.13 13.3L12.75 4.35"
        stroke="currentColor"
      />
      <path d="M4.55 3.1L12.9 1.35" stroke="currentColor" />
      <path d="M7.9 2.42V1.35C7.9 1.16 8.06 1 8.25 1C8.44 1 8.6 1.16 8.6 1.35V2.13" stroke="currentColor" />
    </IconFrame>
  )
}

export function IconWarningOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <path
        d="M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z"
        stroke="currentColor"
      />
      <path d="M8 4.29199V9.79199" stroke="currentColor" />
      <path d="M8 10.708V11.708" stroke="currentColor" />
    </IconFrame>
  )
}

export function IconCloseOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <path d="M2.5 2.5L13.5 13.5" stroke="currentColor" />
      <path d="M13.5 2.5L2.5 13.5" stroke="currentColor" />
    </IconFrame>
  )
}

/** 撤销提示 success 档的前导 glyph（官方 `Toast` 在 `tone="success"` 时自带的那一枚）。 */
export function IconCheckCircleOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <path
        d="M12.5303 6.53027L8.80273 10.2578C8.54967 10.5109 8.31796 10.7439 8.10645 10.9141C7.88375 11.0932 7.616 11.2602 7.27344 11.3145C7.09229 11.3431 6.90771 11.3431 6.72656 11.3145C6.384 11.2602 6.11625 11.0932 5.89355 10.9141C5.68204 10.7439 5.45033 10.5109 5.19727 10.2578L3.46973 8.53027L4.53027 7.46973L6.25781 9.19727C6.53457 9.47402 6.70036 9.63859 6.83398 9.74609C6.95637 9.84453 6.98241 9.83644 6.96094 9.83301C6.98679 9.83709 7.01321 9.83709 7.03906 9.83301C7.01759 9.83644 7.04363 9.84453 7.16602 9.74609C7.29964 9.63859 7.46543 9.47402 7.74219 9.19727L11.4697 5.46973L12.5303 6.53027Z"
        fill="currentColor"
      />
      <path
        d="M14.5996 8C14.5996 4.35492 11.6451 1.40039 8 1.40039C4.35492 1.40039 1.40039 4.35492 1.40039 8C1.40039 11.6451 4.35492 14.5996 8 14.5996C11.6451 14.5996 14.5996 11.6451 14.5996 8ZM15.9004 8C15.9004 12.363 12.363 15.9004 8 15.9004C3.63695 15.9004 0.0996094 12.363 0.0996094 8C0.0996094 3.63695 3.63695 0.0996094 8 0.0996094C12.363 0.0996094 15.9004 3.63695 15.9004 8Z"
        fill="currentColor"
      />
    </IconFrame>
  )
}

/** 行尾兜底勾选开关那枚对勾（状态点/归档行；官方几何逐字）。 */
export function IconCheckOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <path
        d="M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4"
        stroke="currentColor"
      />
    </IconFrame>
  )
}

/** 每条对话消息的复制（官方 `IconCopyOutlineRegular` / `copy-outline`，16×16 格、1px 描边；
 *  一张描边纸压一张实心纸）。 */
export function IconCopyOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <rect x="1.52075" y="4.07373" width="10.3932" height="10.3932" rx="2" stroke="currentColor" />
      <path
        d="M11.9792 1.53296C13.36 1.53296 14.4792 2.65225 14.4792 4.03296V9.42847C14.4792 10.3756 13.9521 11.1987 13.1755 11.6228V10.3298C13.3652 10.0787 13.4792 9.7674 13.4792 9.42847V4.03296C13.4792 3.20453 12.8077 2.53296 11.9792 2.53296H6.58374C6.27966 2.53301 5.99684 2.6235 5.7605 2.77905H4.42358C4.85652 2.03463 5.66056 1.53304 6.58374 1.53296H11.9792Z"
        fill="currentColor"
      />
    </IconFrame>
  )
}

/** 提问目录的药丸：**本插件自绘**的列表字形（16×16 / 1px；三行「圆点 + 横线」）。 */
export function IconListOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <circle cx="2.6" cy="3.6" r="1" fill="currentColor" />
      <circle cx="2.6" cy="8" r="1" fill="currentColor" />
      <circle cx="2.6" cy="12.4" r="1" fill="currentColor" />
      <path d="M5.6 3.6H14M5.6 8H14M5.6 12.4H14" stroke="currentColor" strokeLinecap="round" />
    </IconFrame>
  )
}

/** 导入清单：**本插件自绘**的导入字形（16×16 / 1px；托盘 + 向下落入箭头）。 */
export function IconImportOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <path d="M8 2.2V10" stroke="currentColor" strokeLinecap="round" />
      <path d="M5.2 7.2L8 10L10.8 7.2" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
      <path
        d="M2.5 9.8V12.5C2.5 13.05 2.95 13.5 3.5 13.5H12.5C13.05 13.5 13.5 13.05 13.5 12.5V9.8"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </IconFrame>
  )
}

/** 分组头：展开时（官方 `IconFolderOpenRegular`，16×16；开盖那一片带 0.16 透明度）。 */
export function IconFolderOpenRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <path
        d="M2.55912 7.93683C2.67584 7.49906 3.0723 7.19446 3.52536 7.19446H13.6491C14.3061 7.19446 14.7846 7.81725 14.6153 8.45209L13.4411 12.856C13.3244 13.2938 12.9279 13.5984 12.4748 13.5984H2.35113C1.69411 13.5984 1.21562 12.9756 1.38489 12.3407L2.55912 7.93683Z"
        fill="currentColor"
        opacity="0.16"
      />
      <path
        d="M13.6491 6.69446C14.6346 6.69453 15.3522 7.62895 15.0983 8.58118L13.9245 12.9845C13.7494 13.6412 13.1539 14.0988 12.4743 14.0988H2.35126C1.36574 14.0988 0.648153 13.1643 0.902044 12.212L2.07587 7.80774C2.25102 7.15128 2.84567 6.69455 3.52509 6.69446H13.6491ZM3.52509 7.69446C3.29865 7.69455 3.10004 7.84674 3.04169 8.06555L1.86786 12.4698C1.78345 12.7872 2.02285 13.0988 2.35126 13.0988H12.4743C12.7007 13.0988 12.8992 12.9463 12.9577 12.7277L14.1325 8.32336C14.2171 8.00598 13.9776 7.69453 13.6491 7.69446H3.52509Z"
        fill="currentColor"
      />
      <path
        d="M4.7666 1.90137C5.13227 1.90144 5.48571 2.03525 5.75977 2.27734L7.27246 3.61328C7.36379 3.69382 7.48174 3.73828 7.60352 3.73828H12.3994C13.2276 3.73841 13.8993 4.41005 13.8994 5.23828V6.7168C13.8183 6.70327 13.735 6.69436 13.6494 6.69434H12.8994V5.23828C12.8993 4.96233 12.6754 4.73841 12.3994 4.73828H7.60352C7.23781 4.73828 6.88446 4.60438 6.61035 4.3623L5.09766 3.02637C5.00636 2.94576 4.88838 2.90144 4.7666 2.90137H2.0498C1.77366 2.90137 1.5498 3.12523 1.5498 3.40137V9.78223L0.902344 12.2119C0.648452 13.1642 1.36604 14.0986 2.35156 14.0986H2.0498C1.2214 14.0986 0.549838 13.427 0.549805 12.5986V3.40137C0.549805 2.57294 1.22138 1.90137 2.0498 1.90137H4.7666Z"
        fill="currentColor"
      />
    </IconFrame>
  )
}

/** 分组头：收起时（官方 `IconFolderCloseRegular`，16×16）。 */
export function IconFolderCloseRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <path
        d="M1.50439 3.11059C1.50439 2.55831 1.95211 2.1106 2.50439 2.1106H5.43389C5.67773 2.1106 5.91318 2.19969 6.09593 2.36113L7.71649 3.79265C7.89924 3.95409 8.1347 4.04319 8.3785 4.04319H13.4958C14.0481 4.04319 14.4958 4.4909 14.4958 5.04319V12.8894C14.4958 13.4417 14.0481 13.8894 13.4958 13.8894H2.50439C1.95211 13.8894 1.50439 13.4417 1.50439 12.8894V4.04319V3.11059Z"
        stroke="currentColor"
      />
      <path d="M3.63501 7.66614H12.3647" stroke="currentColor" />
    </IconFrame>
  )
}

/** 分组头悬停时替换文件夹的折叠指示（官方 `IconTriangleRightFillRegular`）；展开时旋转 90°。 */
export function IconTriangleRightFillRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <path
        d="M5.5 4.5C5.5 4.40714 5.52586 4.31612 5.57467 4.23713C5.62349 4.15815 5.69334 4.09431 5.77639 4.05279C5.85945 4.01126 5.95242 3.99368 6.0449 4.00202C6.13738 4.01036 6.22572 4.04429 6.3 4.1L10.967 7.6C11.0291 7.64657 11.0795 7.70697 11.1142 7.77639C11.1489 7.84582 11.167 7.92238 11.167 8C11.167 8.07762 11.1489 8.15418 11.1142 8.22361C11.0795 8.29303 11.0291 8.35343 10.967 8.4L6.3 11.9C6.22572 11.9557 6.13738 11.9896 6.0449 11.998C5.95242 12.0063 5.85945 11.9887 5.77639 11.9472C5.69334 11.9057 5.62349 11.8419 5.57467 11.7629C5.52586 11.6839 5.5 11.5929 5.5 11.5V4.5Z"
        fill="currentColor"
      />
    </IconFrame>
  )
}

/** 折叠头与标准档「工作步骤」组「展开中」那一枚（官方 `IconChevronDownOutlineRegular`，`viewBox`/`d` 逐字）。 */
export function IconChevronDownOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <path d="M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6" stroke="currentColor" />
    </IconFrame>
  )
}

/** 折叠头与子会话导航行「已折叠 / 前进」那一枚（官方 `IconChevronRightOutlineRegular`）。 */
export function IconChevronRightOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <path d="M6 12L9.29289 8.70711C9.68342 8.31658 9.68342 7.68342 9.29289 7.29289L6 4" stroke="currentColor" />
    </IconFrame>
  )
}

/** 日历翻月「上一月」（与 `IconChevronRightOutlineRegular` 镜像）。 */
export function IconChevronLeftOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <path d="M10 12L6.70711 8.70711C6.31658 8.31658 6.31658 7.68342 6.70711 7.29289L10 4" stroke="currentColor" />
    </IconFrame>
  )
}

/** 检索：**本插件自绘**的放大镜（16×16 / 1px，与宿主图标同一族几何）——官方原语集里没有放大镜字形。 */
export function IconSearchOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <circle cx="7" cy="7" r="4.5" stroke="currentColor" />
      <path d="M10.4 10.4L13.8 13.8" stroke="currentColor" strokeLinecap="round" />
    </IconFrame>
  )
}

/** 行内「恢复」：**本插件自绘**的回退箭头（↩，16×16 / 1px，与宿主图标同一族几何）。
 *  官方集里的 `unarchive` 与归档动作的"箱子"轮廓太近、`refresh` 读作"刷新"，都不合适。 */
export function IconRestoreOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <path d="M4.4 2.7L1.5 5.6L4.4 8.5" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M1.5 5.6H9.9A4.1 4.1 0 0 1 9.9 13.8H4.7" stroke="currentColor" strokeLinecap="round" />
    </IconFrame>
  )
}

/** 归档档行内「解除归档」：**官方 `IconUnarchiveOutlineRegular`**（`unarchive-outline`）——20×20 格、
 *  1px 描边（regular 档），官方默认 `size` 也是 20；宿主工作区行的同名动作就是这一枚。 */
export function IconUnarchiveOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size ?? 20} viewBox="0 0 20 20">
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M15.8659 2.05975C17.2603 2.05995 18.3913 3.19096 18.3914 4.58527V5.4874C18.3914 6.02747 18.2192 6.52672 17.9303 6.93735C17.9336 6.96524 17.9388 6.99318 17.9388 7.02195V12.8884C17.9388 13.6345 17.9395 14.2379 17.8996 14.7254C17.8642 15.1593 17.7936 15.5499 17.6373 15.9141L17.5654 16.0685C17.278 16.6328 16.8405 17.1046 16.3038 17.434L16.0679 17.5661C15.66 17.7739 15.2196 17.8598 14.7237 17.9003C14.2362 17.9401 13.6327 17.9405 12.8867 17.9405H7.11122C6.36511 17.9405 5.76171 17.9401 5.27418 17.9003C4.84051 17.8649 4.44949 17.7952 4.08545 17.6391L3.93104 17.5661C3.36673 17.2785 2.89392 16.8414 2.56465 16.3044L2.43245 16.0685C2.22473 15.6608 2.13878 15.2211 2.09825 14.7254C2.05841 14.2379 2.05912 13.6345 2.05912 12.8884V7.02195C2.05912 6.99284 2.06422 6.96449 2.06758 6.93629C1.77931 6.52592 1.60858 6.02687 1.60858 5.4874V4.58527C1.60876 3.19084 2.73962 2.05975 4.1341 2.05975H15.8659ZM16.4984 7.92936C16.296 7.98169 16.0847 8.01288 15.8659 8.01291H4.1341C3.91478 8.01291 3.70246 7.98194 3.49955 7.92936V12.8884C3.49955 13.6582 3.50053 14.1927 3.53445 14.608C3.56769 15.0146 3.62923 15.244 3.71635 15.415L3.7925 15.5514C3.98339 15.8627 4.25749 16.1165 4.58464 16.2833L4.72529 16.3435C4.88095 16.3993 5.08638 16.4402 5.39158 16.4651C5.80685 16.4991 6.34138 16.5001 7.11122 16.5001H12.8867C13.6564 16.5001 14.1911 16.499 14.6063 16.4651C15.0128 16.432 15.2423 16.3703 15.4133 16.2833L15.5508 16.2061C15.8618 16.0152 16.116 15.7419 16.2827 15.415L16.3429 15.2732C16.3985 15.1177 16.4396 14.9128 16.4645 14.608C16.4985 14.1927 16.4984 13.6583 16.4984 12.8884V7.92936ZM4.1341 3.50019C3.53511 3.50019 3.0492 3.98631 3.04902 4.58527V5.4874C3.04902 6.08649 3.535 6.57248 4.1341 6.57248H15.8659C16.4648 6.57228 16.951 6.08638 16.951 5.4874V4.58527C16.9509 3.98644 16.4647 3.50038 15.8659 3.50019H4.1341Z"
        fill="currentColor"
      />
      <path
        d="M10 14.1V10.1M7.85 12.05L10 9.9L12.15 12.05"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </IconFrame>
  )
}

/** 子会话行的前导：官方 `IconBranchOutlineRegular`（16×16）。 */
export function IconBranchOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <path
        d="M1.01503 8.0001L5.6964 8.0001C6.41913 8.0001 6.78049 8.0001 7.12115 7.91951C7.4232 7.84804 7.71233 7.73014 7.97821 7.57C8.27809 7.38939 8.5364 7.13669 9.05303 6.63129L11.3281 4.40564"
        stroke="currentColor"
      />
      <path
        d="M1.01221 7.9999L5.6964 7.9999C6.41913 7.9999 6.78049 7.9999 7.12115 8.08049C7.4232 8.15196 7.71233 8.26986 7.97821 8.43C8.27809 8.61061 8.5364 8.86331 9.05303 9.36871L11.3281 11.5944"
        stroke="currentColor"
      />
      <circle cx="12.4502" cy="3.3079" r="1.56962" stroke="currentColor" />
      <circle cx="12.4502" cy="12.6921" r="1.56962" stroke="currentColor" />
    </IconFrame>
  )
}

/** 进入多选：**本插件自绘**的叠层勾选框（16×16 / 1px；源自用户 2026-12-02 样张，按本族重画）。 */
export function IconMultiSelectStack({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <rect x="2.5" y="2.5" width="9" height="9" rx="2.5" stroke="currentColor" />
      <path d="M4.6 7.1 6.1 8.7 9.4 5.3" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M6 13.5H10.5C12.05 13.5 13.5 12.05 13.5 10.5V6" stroke="currentColor" strokeLinecap="round" />
    </IconFrame>
  )
}

/** 退出多选：**本插件自绘**的框 + 叉（16×16 / 1px；同一份用户样张）。 */
export function IconMultiSelectExit({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <rect x="2.5" y="2.5" width="11" height="11" rx="3" stroke="currentColor" />
      <path d="M5.6 5.6 10.4 10.4" stroke="currentColor" strokeLinecap="round" />
      <path d="M10.4 5.6 5.6 10.4" stroke="currentColor" strokeLinecap="round" />
    </IconFrame>
  )
}

/** 排序三态共用的三横线（递减）。 */
function SortLines(): ReactElement {
  return (
    <>
      <path d="M2 4H10.5" stroke="currentColor" strokeLinecap="round" />
      <path d="M2 8H7.5" stroke="currentColor" strokeLinecap="round" />
      <path d="M2 12H4.5" stroke="currentColor" strokeLinecap="round" />
    </>
  )
}

/** 时间倒序：**本插件自绘**的「三横线 + 下箭头」（16×16 / 1px）。 */
export function IconSortDescOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <SortLines />
      <path d="M12 3.5V12.5" stroke="currentColor" strokeLinecap="round" />
      <path d="M9.5 10L12 12.5L14.5 10" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
    </IconFrame>
  )
}

/** 时间正序：**本插件自绘**的「三横线 + 上箭头」（16×16 / 1px）。 */
export function IconSortAscOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <SortLines />
      <path d="M12 12.5V3.5" stroke="currentColor" strokeLinecap="round" />
      <path d="M9.5 6L12 3.5L14.5 6" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
    </IconFrame>
  )
}

/** 按文件夹：**本插件自绘**的「三横线 + 小文件夹」（16×16 / 1px）。 */
export function IconSortFolderOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <IconFrame size={size}>
      <SortLines />
      <path d="M9.5 6.3H11.3L12.2 5.4H14.5V11.5H9.5V6.3Z" stroke="currentColor" strokeLinejoin="round" />
    </IconFrame>
  )
}

/** 24 格线性图标外框（1.7 描边、圆端点）：只给新增的图标面用。 */
function DesignFrame({ size = 16, children }: IconProps & { children: ReactNode }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  )
}

/** 顶栏归档页签。 */
export function IconArchiveOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <DesignFrame size={size}>
      <path d="M3 4h18v5H3zM5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4" />
    </DesignFrame>
  )
}

/** 顶栏维护页签 / 可调项。 */
export function IconToolsOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <DesignFrame size={size}>
      <path d="M20.5 6.8a6.2 6.2 0 0 1-7.7 7.6l-6 6a2.3 2.3 0 1 1-3.2-3.2l6-6A6.2 6.2 0 0 1 17.3 3.5l-4.1 4.2 3.1 3.2z" />
    </DesignFrame>
  )
}

/** 问题反馈入口。 */
export function IconFeedbackOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <DesignFrame size={size}>
      <path d="M20.5 14a3.5 3.5 0 0 1-3.5 3.5h-6L5 21v-3.8A3.5 3.5 0 0 1 3 14V7a3.5 3.5 0 0 1 3.5-3.5H17A3.5 3.5 0 0 1 20.5 7zM8 9h8m-8 4h5" />
    </DesignFrame>
  )
}

/** 清单页脚合计前导。 */
export function IconDriveOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <DesignFrame size={size}>
      <path d="M3 14h18v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1zM3 14l3-9h12l3 9m-14 3h.2m3 0h.2" />
    </DesignFrame>
  )
}

/** Agent 权限和助手信息共用小说插件「AI 工具」的星芒。 */
export function IconSparkOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <DesignFrame size={size}>
      <path d="M10.3 4c.9 6.5 2 7.6 8.5 8.5-6.5.9-7.6 2-8.5 8.5-.9-6.5-2-7.6-8.5-8.5 6.5-.9 7.6-2 8.5-8.5ZM19 2v6m-3-3h6" />
    </DesignFrame>
  )
}

/** 组头 / 清单里的素文件夹。 */
export function IconFolderOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <DesignFrame size={size}>
      <path d="M3 6a2 2 0 0 1 2-2h5l2.5 3H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </DesignFrame>
  )
}

/** 维护导航：按条件移入。 */
export function IconFiltersOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <DesignFrame size={size}>
      <path d="M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zM13 15h4v4h-4z" />
    </DesignFrame>
  )
}

/** 按条件移入的时间筛选。 */
export function IconClockOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <DesignFrame size={size}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 6.5V12l3.5 2" />
    </DesignFrame>
  )
}

/** 按条件移入的活动日期范围选择。 */
export function IconCalendarOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <DesignFrame size={size}>
      <rect x="3" y="4.5" width="18" height="16.5" rx="2.5" />
      <path d="M8 2.5v4M16 2.5v4M3 9.5h18" />
    </DesignFrame>
  )
}

/** 维护导航：孤儿会话。 */
export function IconFileOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <DesignFrame size={size}>
      <path d="M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h5" />
    </DesignFrame>
  )
}

/** 维护导航：孤儿附件。 */
export function IconLinkOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <DesignFrame size={size}>
      <path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2m3 4a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2" />
    </DesignFrame>
  )
}

/** 维护导航脚注 / 空态的信息图标。 */
export function IconInfoOutlineRegular({ size }: IconProps): ReactElement {
  return (
    <DesignFrame size={size}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5m0-8h.01" />
    </DesignFrame>
  )
}
