import { createSessionMenuContribution } from '../../../src/client/features/host/context-menu-actions.js'
import { zhTranslate } from '../../../src/client/lib/copy.js'

/** 宿主按会话解析动作，执行后关闭菜单。 */
export function SessionMenu({ sessionId, title, close }: { sessionId: string; title: string; close?: () => void }) {
  const actions = createSessionMenuContribution(zhTranslate).resolve({ sessionId, displayTitle: title })
  return (
    <>
      {actions.map((action) => (
        <button
          type="button"
          role="menuitem"
          key={action.id}
          disabled={action.disabled}
          onClick={() => {
            void action.run()
            close?.()
          }}
        >
          {action.label}
        </button>
      ))}
    </>
  )
}
