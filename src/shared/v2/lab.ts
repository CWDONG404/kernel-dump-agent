import type { Target } from './case'

// 名称、顺序和版本是演练档案的一部分。旧档案重开时不能随最新题目更换底层字节。
export const labIds = ['access-v1', 'peer-1-v1', 'peer-2-v1', 'peer-3-v1'] as const
export type LabId = (typeof labIds)[number]
export type LabRole = 'image' | 'null' | 'captured' | 'relocated' | 'same-site'
interface LabSpec {
  id: Target
  mode: LabRole
  name: string
}
const sample = (id: Target, mode: LabRole): LabSpec => ({ id, mode, name: '合成-' + id + '-访问异常.dmp' })
export function labSpecs(id: LabId): LabSpec[] {
  switch (id) {
    case 'access-v1':
      return [sample('A', 'image'), sample('B', 'null')]
    case 'peer-1-v1':
    case 'peer-2-v1':
    case 'peer-3-v1':
      return [
        sample('A', id === 'peer-1-v1' ? 'image' : id === 'peer-2-v1' ? 'null' : 'captured'),
        sample('B', 'relocated'),
        sample('C', 'same-site')
      ]
    default:
      return []
  }
}
export const labLabels: Record<LabId, string> = {
  'access-v1': '两份对比',
  'peer-1-v1': '选样 · 甲',
  'peer-2-v1': '选样 · 乙',
  'peer-3-v1': '选样 · 丙'
}
export const peerPrompt = (id: Target) => '以样本 ' + id + ' 为起点，按访问目标找对照'
