export type Hit = { start: number; end: number; line: number }
export const MAX_HITS = 200

// 查询按字面量匹配。限定高亮节点数量，长日志仍然保留完整的可复制文本。
export function locateEvidence(text: string, keyword: string) {
  const hits: Hit[] = []
  const term = keyword.trim()
  if (!term || !text || term.length > 256) return { hits, more: false }
  const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  let line = 1
  let position = 0
  for (const found of text.matchAll(pattern)) {
    if (hits.length === MAX_HITS) return { hits, more: true }
    while (position < found.index) {
      if (text.charCodeAt(position) === 10) line++
      position++
    }
    hits.push({ start: found.index, end: found.index + found[0].length, line })
  }
  return { hits, more: false }
}
