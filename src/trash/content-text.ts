/**
 * 一条记录 `content[]` 里「正文文字」的**唯一抽取**：详情块与检索语料共用这一份，判据写两遍就是两份会漂移的抄本。
 *
 * 只认文本段：图片、文件、工具调用段都不是正文文字（附件另有自己的读数面）。过线 JSON 的数组元素可能是 `null`
 * （镜像说 `ContentPart`，运行时未必），所以取到的东西仍要判类型与 `text` 成员才用。
 *
 * 多段之间用换行连接再 `trim()`：宿主一条消息里的连续文本段本来就是一段话被切开，用换行连能保住段落边界，
 * 又不会像拼接那样把两句话粘成一个词。
 */
export function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return (content as Array<Record<string, unknown> | null>)
    .filter((part): part is Record<string, unknown> & { text: string } =>
      part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim()
}