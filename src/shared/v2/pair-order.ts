import type { Pair, PairKind } from './case'

/** 现场和历史采用同一优先级。同级沿用判读顺序，不能改动原始记录。 */
export const priority: Record<PairKind, number> = {
  separate: 0,
  joint: 1,
  duplicate: 2,
  similar: 3,
  unknown: 4
}
export const firstPair = (pairs: readonly Pair[]) =>
  [...pairs].sort((a, b) => priority[a.kind] - priority[b.kind])[0]
