import type { CaseFile, Evidence, Sample } from '../../../shared/v2/case'
import { moduleRecordOps } from '../../../shared/v2/module-record'

export type Lookup = (id: string) => Evidence | undefined

export function hasObservation(s: Sample, ref: string | undefined, lookup: Lookup, operations: readonly string[]) {
  const row = ref && lookup(ref)
  return !!row && row.id === ref && row.target === s.id && row.epoch === s.epoch && operations.includes(row.op) &&
    (row.source === 'dbgeng' || row.source === 'replay') && (row.coverage === 'complete' || row.coverage === 'partial')
}

export function hasModuleRecord(s: Sample, moduleId: string, lookup: Lookup) {
  return hasObservation(s, s.moduleRefs[moduleId], lookup, moduleRecordOps)
}

// 只检查当前视图实际引用的栈。旧符号代、未采用的重建尝试和已被替代的失败不能污染新证据。
export function stackCoverage(file: CaseFile, s: Sample, lookup: Lookup) {
  const gaps = new Set<string>()
  const refs = new Set<string>()
  for (const { ref, value } of s.stacks) {
    refs.add(ref)
    const row = lookup(ref)
    const { frames, contextRestored, truncated } = value
    const bound = row && row.target === s.id && row.epoch === s.epoch && ['stack', 'exception'].includes(row.op)
    if (!bound) gaps.add('栈记录与当前样本或符号代无法对应。')
    if (!contextRestored) gaps.add('调试上下文未恢复。')
    if (truncated) gaps.add('调用栈已按帧数上限截断。')
    if (!frames.length) gaps.add('未取得可核验的栈帧。')
    else if (frames.length === 1) gaps.add('仅取得栈顶，无法核实调用者。')
    if (frames.some(frame => frame.mapping !== 'unique')) gaps.add('部分栈帧无法唯一映射到模块。')
    if (frames.length > 1 && !truncated && bound && row.coverage !== 'complete') {
      const tail = frames.at(-1)!.returnAddress
      gaps.add(/^0x[0-9a-f]{1,16}$/i.test(tail) && !/^0x0+$/i.test(tail)
        ? '末帧仍有未展开的返回地址，调用链不完整。'
        : '调用栈未完整核实，请复核原始记录。')
    }
  }
  // 完全失败的动作不会写入可复用的 actions。看同一代的最后一次查询，避免误用被替代的失败。
  for (const op of ['stack', 'exception']) {
    if (s.stacks.some(st => (st.value.threadId === 'exception') === (op === 'exception'))) continue
    const e = file.evidence.findLast(row => row.target === s.id && row.epoch === s.epoch && row.op === op)
    if (e && e.coverage !== 'complete') {
      gaps.add(op === 'exception' ? '异常上下文栈未取得可核验的结果。' : '线程栈未取得可核验的结果。')
      refs.add(e.id)
    }
  }
  return { gaps: [...gaps], refs: [...refs] }
}

// 文件身份跨符号代保留，符号重建的失败只约束仍在展示的那一代。只输出受控文字和证据编号。
export function retainedScope(file: CaseFile, s: Sample, lookup: Lookup) {
  const notes: { text: string; ref?: string; warning: boolean }[] = []
  if (!file.replay) {
    const hash = s.actions.hash && lookup(s.actions.hash)
    if (hash && hash.target === s.id && hash.source === 'file' && hash.op === 'hash' &&
        hash.coverage === 'complete' && /^[a-f0-9]{64}$/i.test(s.file.sha256)) {
      notes.push({ text: '原件指纹已核验。', ref: hash.id, warning: false })
    } else {
      const last = file.evidence.findLast(e => e.target === s.id && e.op === 'hash' && e.source === 'file')
      const status = last?.coverage === 'cancelled' ? '指纹核验已取消' :
        last?.coverage === 'failed' ? '指纹核验失败' : '原件指纹尚未核实'
      notes.push({ text: status + '，暂不能按文件内容去重。', ref: last?.id, warning: true })
    }
  }
  if (s.symbolSnapshot) {
    notes.push({ text: '符号读取授权已撤回，以下是上次成功的符号视图，仅供历史核对。请按当前授权重新加载。',
      ref: s.symbolSnapshot.ref, warning: true })
  } else {
    const rollback = file.evidence.findLast(e => e.target === s.id && e.epoch === s.epoch &&
      e.op === 'symbol-rollback' && e.source === 'symbols')
    if (rollback) notes.push({ text: '最近一次符号更新未完成，仍采用上次成功的符号视图。',
      ref: rollback.id, warning: true })
  }
  return notes
}
