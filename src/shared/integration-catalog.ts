/** label 只含项目名，owner 是上游仓库的个人或组织账号。探测只跨线传产品键。 */
export const INTEGRATION_CATALOG = {
  'ds-bot': { label: 'DS-Bot', owner: '@Fei-Craft', feature: 'segments' },
  'dsh-im': { label: 'dsh-im', owner: '@xmanrui', feature: 'channels' },
  'dsh-aurabot': { label: 'AuraBot', owner: '@aureth-labs', feature: 'bindings' },
  'dsh-qingzhou': { label: 'dsh-qingzhou', owner: '@TsubasaKotori', feature: 'archive' },
  'dsh-bot-recovery': { label: 'DSH-Bot', owner: '@MJ-CJM', feature: 'recovery' },
  'hkkz9522-session-manager': { label: 'dsh-session-manager', owner: '@hkkz9522', feature: 'annotations' },
  'dsh-chat-import': { label: 'dsh-chat-import', owner: '@Nwflower', feature: 'imports' },
} as const

export type IntegrationProvider = keyof typeof INTEGRATION_CATALOG
export const INTEGRATION_PROVIDERS = Object.keys(INTEGRATION_CATALOG) as IntegrationProvider[]
export const IM_CHANNELS = {
  qq: 'QQ',
  feishu: 'Feishu',
  wecom: 'WeCom',
  'wecom-app': 'WeCom App',
  imessage: 'iMessage',
  dingtalk: 'DingTalk',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  slack: 'Slack',
  discord: 'Discord',
  matrix: 'Matrix',
} as const

export const INTEGRATION_DISPLAY = ['auto', 'always', 'hidden'] as const
export type IntegrationDisplay = (typeof INTEGRATION_DISPLAY)[number]
