/** 宿主工作区显示顺序 → 项目目录名的位置表：回收站与归档两档清单共用这一份（重复目录取最先出现的）。 */
import type { HostIdentityPort } from '../ports/host-port.js'

export async function projectRankTableOf(
  host: Pick<HostIdentityPort, 'projectOrder'>,
): Promise<ReadonlyMap<string, number>> {
  const order = await host.projectOrder()
  const ranks = new Map<string, number>()
  order.forEach((projectDir, index) => {
    // 编码有损，理论可撞：撞了取靠前那个位置，顺序必须仍然是确定的。
    if (!ranks.has(projectDir)) ranks.set(projectDir, index)
  })
  return ranks
}