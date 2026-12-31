/** 第三方来源在读写之间发生变化时的统一拒绝：清单、迁移与摘要清理共用同一句。 */
import { failureText } from '../../../shared/failure-text.js'
import { verbErrorText } from '../../errors.js'

export function integrationChanged() {
  return verbErrorText('io', failureText('integration-stale'), '会话来源已变化，请刷新其他会话列表')
}
