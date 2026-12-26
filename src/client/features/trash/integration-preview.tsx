/** 对话预览始终使用未筛选的成员，并将不参与写入的定位信息单独列出。 */
import type { Translate } from '../../lib/copy.js'
import { fileSizeText } from '../../lib/format.js'
import { displayNameOf } from '../../ui/trash-view.js'
import { integrationRole, integrationTitle, STATUS_FILTERS, type Group } from './integration-rows.js'

interface Props {
  groups: readonly Group[]
  titles: ReadonlyMap<string, string>
  t: Translate
}

export function IntegrationPreview({ groups, titles, t }: Props) {
  return (
    <>
      <p>{t('integrations.confirm')}</p>
      {groups.some((group) => group.targets.some((row) => row.location === 'external')) && (
        <p>{t('integrations.confirmExternal')}</p>
      )}
      <p>{t('integrations.confirmRetention')}</p>
      <div className="sd-integration-targets">
        {groups.map((group) => {
          const label = [...new Set([group.sourceLabel, group.label])].join(' · ')
          const locators = group.members.filter((row) => !row.movable)
          return (
            <section key={group.id} aria-label={label}>
              <h3>{label}</h3>
              <ul aria-label={t('menu.delete')}>
                {group.targets.map((row) => {
                  const title = displayNameOf({ sessionId: row.sessionId, title: integrationTitle(row, titles) }, t)
                  const location =
                    row.location === 'session'
                      ? t(row.archived ? 'archive.detail.status' : 'integrations.unarchived')
                      : t(STATUS_FILTERS[row.location])
                  return (
                    <li key={row.sessionId}>
                      {title}
                      <span>
                        {[
                          integrationRole(group, row, t),
                          location,
                          row.projectDir,
                          row.sizeBytes === undefined ? '' : fileSizeText(row.sizeBytes),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                      <code>{row.sessionId}</code>
                    </li>
                  )
                })}
              </ul>
              {locators.length > 0 && (
                <>
                  <h4>{t('integrations.locators')}</h4>
                  <ul aria-label={t('integrations.locators')}>
                    {locators.map((row, index) => (
                      <li key={index}>
                        {integrationTitle(row, titles)}
                        <span>
                          {integrationRole(group, row, t)} · {t(STATUS_FILTERS[row.location])}
                        </span>
                        <code>{row.sessionId}</code>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>
          )
        })}
      </div>
    </>
  )
}
