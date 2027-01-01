/** 包名：宿主槽位 id 都长在它上面；对外注册名的点号写法见 {@link PLUGIN_KEY_PREFIX}。 */
export const PLUGIN_ID = '@xrn1997/dsh-session-delete'

/** profile 条目 id，同宿主 settings 的命名空间。 */
export const ENTRY_ID = 'xrn1997-session-delete'

/** 同一身份的点号写法：宿主按字面派发、撞名即顶掉占用者，必须专属；改名时与 {@link PLUGIN_ID} 一起改。 */
export const PLUGIN_KEY_PREFIX = 'xrn1997.session-delete'

/** 回收站中央面板的 `main` key（与 `sidebar.panellist` 行 id 同字）；工具回执直达与布局寻址共用这一格。 */
export const PANEL_ID = `${PLUGIN_ID}.trash`

/** 临时使用体验调研链接；调研下线时随横幅与维护导航入口一并移除。 */
export const SURVEY_URL = 'https://wj.qq.com/s2/29259806/c7ml/'
