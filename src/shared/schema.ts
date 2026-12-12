/**
 * 契约层的 zod 胶水（一枚，别再加）：判形即类型守卫。
 *
 * zod 本身不直接给类型谓词：`safeParse().success` 返回 boolean，不收窄类型。可选格直接由
 * `.optional()` 派生，不再另做类型收窄。
 */
import type { z } from 'zod'

/** 一枚 schema 的判形：拿到 `true` 时调用方就能按 schema 的形状读值。 */
export function isValueOf<S extends z.ZodType>(schema: S, value: unknown): value is z.infer<S> {
  return schema.safeParse(value).success
}
