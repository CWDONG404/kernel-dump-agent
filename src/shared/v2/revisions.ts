import {
  pairNames,
  roleNames,
  strengthNames,
  unique,
  type CaseFile,
  type Judgment,
  type PairKind,
  type Strength
} from './case'

export type FactLine = { key: string; text: string }
export type RevisionItem = {
  subject: string
  outcome: string
  pair?: PairKind
  strength?: Strength
  facts: FactLine[]
  refs: string[]
}

function lines(values: Record<string, string | string[]>) {
  return Object.entries(values).map(([key, value]) => ({
    key,
    text: Array.isArray(value) ? value.join(' · ') : value
  }))
}

// 不用当前模块清单回填旧版的名称、角色、候选顺序、缺口或引用。保留证据编号的原始次序。
function snapshot(j: Judgment) {
  const view = new Map<string, RevisionItem>()
  for (const p of j.pairs) {
    view.set(p.left + p.right, {
      subject: p.left + ' / ' + p.right,
      outcome: pairNames[p.kind],
      pair: p.kind,
      refs: unique(p.refs),
      facts: lines({ 判断: p.reason, 共性: p.common, 冲突: p.conflicts, 缺口: p.missing, 建议: p.next })
    })
  }
  for (const f of j.findings) {
    const facts = lines({
      判断: f.summary,
      现场: f.code + ' · ' + f.headline,
      位置: f.location,
      核查顺序: f.candidates.map((c) =>
        [c.name, c.version, roleNames[c.role], strengthNames[c.level]].filter(Boolean).join(' ')
      ),
      缺口: f.gaps,
      建议: f.next
    })
    for (const [i, c] of f.candidates.entries()) {
      facts.push(...lines({ ['候选 ' + (i + 1)]: [c.name, c.reason, c.against, c.next].filter(Boolean) }))
    }
    view.set(f.target, {
      subject: '样本 ' + f.target,
      outcome: strengthNames[f.level],
      strength: f.level,
      facts,
      refs: unique([...f.refs, ...f.candidates.flatMap((c) => c.refs)])
    })
  }
  return view
}

export type RevisionChange = 'new' | 'absent' | 'outcome' | 'facts' | 'citation' | 'same'
const priority: Record<RevisionChange, number> = { outcome: 0, new: 1, absent: 1, facts: 2, citation: 3, same: 4 }

function difference(left: string[], right: string[]) {
  const set = new Set(right)
  return left.filter((x) => !set.has(x))
}

/**
 * 区分事实/结论变化、引用变化、期间收到的记录。一次复测或失败可能留下记录而未改变判断。
 * 单靠时间戳无法划出精确边界。旧数据或编号断裂时宁可不显示区间。
 */
export function compareRevisions(file: CaseFile, earlier: Judgment, later: Judgment) {
  if (earlier.version >= later.version || !file.judgments.includes(earlier) || !file.judgments.includes(later))
    throw new Error('请选择同一案件中先后形成的两个版本')
  const left = snapshot(earlier),
    right = snapshot(later)
  const items = unique([...right.keys(), ...left.keys()])
    .map((key) => {
      const from = left.get(key),
        to = right.get(key)
      const added = difference(to?.refs ?? [], from?.refs ?? [])
      const dropped = difference(from?.refs ?? [], to?.refs ?? [])
      const changes = unique([...(to?.facts ?? []), ...(from?.facts ?? [])].map((row) => row.key)).flatMap(
        (key) => {
          const before = from?.facts.find((l) => l.key === key)?.text ?? ''
          const after = to?.facts.find((l) => l.key === key)?.text ?? ''
          return before === after ? [] : [{ key, before, after }]
        }
      )
      const kind: RevisionChange = !from
        ? 'new'
        : !to
          ? 'absent'
          : from.outcome !== to.outcome
            ? 'outcome'
            : changes.length
              ? 'facts'
              : added.length || dropped.length
                ? 'citation'
                : 'same'
      return { key, subject: (to ?? from)!.subject, from, to, kind, changes, added, dropped }
    })
    .sort((a, b) => priority[a.kind] - priority[b.kind])
  const a = earlier.evidenceCount,
    b = later.evidenceCount
  const ranged =
    a !== undefined &&
    b !== undefined &&
    Number.isSafeInteger(a) &&
    Number.isSafeInteger(b) &&
    a >= 0 &&
    a <= b &&
    b <= file.evidence.length &&
    file.evidence.slice(0, b).every((row, i) => row.id === 'E' + String(i + 1).padStart(3, '0'))
  const rows = ranged ? file.evidence.slice(a, b) : undefined
  const cited = new Set([...right.values()].flatMap((row) => row.refs))
  const entries = rows?.map((row) => ({ row, cited: cited.has(row.id) }))
  const symbols = rows?.flatMap((e) => {
    if (e.op !== 'reload' || e.source !== 'dbgeng') return []
    const found = file.samples.find((s) => s.id === e.target)?.symbols.find((c) => c.ref === e.id)
    if (!found?.before || !found.after) return []
    return [{ target: e.target, ref: e.id, name: found.before.name, before: found.before, after: found.after }]
  })
  return {
    items,
    entries,
    symbols,
    added: unique(items.flatMap((x) => x.added)),
    changed: items.filter((x) => x.kind === 'outcome').length,
    stable: items.filter((x) => x.kind === 'same').length
  }
}
export type Comparison = ReturnType<typeof compareRevisions>
