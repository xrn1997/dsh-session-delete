/** 产品名和能力供两端共用。探测只跨线传产品键，实例、目录和解析器留在 Node 半。 */
export const INTEGRATION_CATALOG = {
  'ds-bot': { label: 'DS-Bot', feature: 'segments' },
  'dsh-im': { label: 'dsh-im', feature: 'channels' },
  'dsh-aurabot': { label: 'AuraBot', feature: 'bindings' },
  'dsh-qingzhou': { label: 'TsubasaKotori · dsh-qingzhou', feature: 'archive' },
  'dsh-session-manager': { label: 'dream12347 · dsh-session-manager', feature: 'trash' },
  'dsh-bot-recovery': { label: 'MJ-CJM · DSH-Bot', feature: 'recovery' },
  'hkkz9522-session-manager': { label: 'dsh-session-manager · hkkz9522', feature: 'annotations' },
  'dsh-chat-import': { label: 'dsh-chat-import', feature: 'imports' },
} as const

export type IntegrationProvider = keyof typeof INTEGRATION_CATALOG
export const INTEGRATION_PROVIDERS = Object.keys(INTEGRATION_CATALOG) as IntegrationProvider[]
export const IM_CHANNELS = {
  qq: 'QQ',
  feishu: 'Feishu',
  wecom: 'WeCom',
  dingtalk: 'DingTalk',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  slack: 'Slack',
  discord: 'Discord',
  matrix: 'Matrix',
} as const

export const INTEGRATION_DISPLAY = ['auto', 'always', 'hidden'] as const
export type IntegrationDisplay = (typeof INTEGRATION_DISPLAY)[number]
