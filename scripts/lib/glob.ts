/**
 * `files` 清单里那种 glob 的最小实现：`*` 不跨段、`**` 跨段、`?` 单字符，其余字符按字面。
 * 打包门（`verify-pack`）与包形门（`check-package`）共用这一份判据——两边各写一份，
 * `docs/DETAIL.*.md` 这类清单就会在一边认得、另一边不认。
 */
export function globToRegExp(glob: string): RegExp {
  let source = ''
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]
    if (char === undefined) break
    if (char === '*' && glob[index + 1] === '*') {
      if (glob[index + 2] === '/') {
        source += '(?:.*/)?'
        index += 2
      } else {
        source += '.*'
        index += 1
      }
    } else if (char === '*') source += '[^/]*'
    else if (char === '?') source += '[^/]'
    else source += /[.+^${}()|[\]\\]/.test(char) ? `\\${char}` : char
  }
  return new RegExp(`^${source}$`)
}

/** `files` 清单里有没有覆盖到这个路径：字面相等，或命中某条 glob。 */
export function coveredByFiles(files: readonly string[], path: string): boolean {
  return files.some((entry) => {
    const pattern = entry.replace(/^\.\//, '')
    return pattern === path || (/[*?]/.test(pattern) && globToRegExp(pattern).test(path))
  })
}
