/**
 * `inert` 的跨代写法。宿主两代的语义不同（0.2.3-alpha.2 起 Web / 桌面外壳换成 React 19）：
 *
 * - **React 18**：`inert` 不在它的 DOM 类型面里，属性值按字符串原样写进元素；传 boolean 会报未知布尔属性告警；
 * - **React 19**：类型面把它声明成 boolean，且**空串按 false 处理**（属性被摘掉并报 `console.error`）；
 *   同时 dev `validateProperty` 对内置布尔属性 `inert` 传入字面量字符串 `'true'` / `'false'` 也会报 `console.error`。
 *
 * 两代都要「属性在场上且控制台零告警」只有传入 HTML 布尔属性规范名 `'inert'`：
 * 在 18 里原样落成 `inert="inert"`，在 19 里绕过 `'true'`/`'false'` 拦截并按 truthy 落成 `inert=""`；
 * 两者都没有告警。返回值声明成 `object` 是为了绕开 React 19 的 boolean 类型声明——这是给 DOM 的值，
 * 不是给类型面的值。
 *
 * 反面的代价写在调用点：不要把 `inert` 写成 `''`（19 下静默失效，正文在保持期仍可交互）或 `'true'`（19 dev 报错）。
 */
export function inertProps(on: boolean): object {
  return on ? { inert: 'inert' } : {}
}
