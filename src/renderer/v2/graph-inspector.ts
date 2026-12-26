import type { CaseFile, Pair, Sample } from '../../shared/v2/case'
import type { EvidenceGraph } from '../../shared/v2/graph'
import { compareHandoff } from '../../shared/v2/handoff'

/** 只改变对照节点底栏的显示次序。两份交接和请求必须都在本版判断与当前图中。 */
export function inspectorRefs(file: CaseFile, graph: EvidenceGraph, pair: Pair, refs: string[]) {
  const original = { ids: refs, handoff: false }
  if (pair.kind !== 'separate' && pair.kind !== 'joint') return original
  const left = file.samples.find((s) => s.id === pair.left)
  const right = file.samples.find((s) => s.id === pair.right)
  if (
    !left ||
    !right ||
    left === right ||
    left.symbolSnapshot ||
    right.symbolSnapshot ||
    !compareHandoff(left, right).comparable
  )
    return original
  function linked(sample: Sample) {
    const wait = sample.waits?.ref
    const power = sample.power?.ref
    if (!wait || !power || ![wait, power].every((id) => refs.includes(id) && pair.refs.includes(id))) return
    const queue = graph.nodes.some(
      (n) =>
        n.target === sample.id &&
        n.kind === 'queue' &&
        (n.level === 'fact' || n.level === 'link') &&
        n.refs.includes(wait)
    )
    const irp = graph.nodes.some(
      (n) => n.target === sample.id && n.kind === 'irp' && n.level === 'fact' && n.refs.includes(power)
    )
    if (queue && irp) return { wait, power }
  }
  const a = linked(left)
  const b = linked(right)
  if (!a || !b) return original
  const first = [a.wait, b.wait, a.power, b.power]
  if (new Set(first).size !== first.length) return original
  return { ids: [...first, ...refs.filter((id) => !first.includes(id))], handoff: true }
}
