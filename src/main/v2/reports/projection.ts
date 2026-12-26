import { BUGCHECK_NAMES } from '../../../shared/bugcheck'
import {
  coverageNames, current, handoffId, pairNames, roleNames, sourceNames, stopCode, strengthNames, symbolNames,
  type AskScope, type Candidate, type CaseFile, type Evidence, type Finding, type Pair, type Sample
} from '../../../shared/v2/case'
import type { NativeModule } from '../../../shared/v2/native'
import { activeSite, compareHandoff, handoff } from '../../../shared/v2/handoff'
import { accessModule, callbackModule, canFaultDetails, nullExecution, powerThreadVerified, targetLabel, threadLabel } from '../../../shared/v2/operation'
import { accessText, pdoText, threadText, stopException } from '../../../shared/v2/scene'
import { diagnostic } from '../../../shared/v2/live'
import { ioLimit, pageCheck } from '../../../shared/v2/inpage'
import { hasObservation, hasModuleRecord, retainedScope, stackCoverage } from './coverage'
import { faultComparison, observedThread, powerComparison } from './comparison'
import { positionObservation } from '../access-peer'

export interface ReportOptions {
  names?: boolean
  versions?: boolean
  notes?: boolean
}
export type Tone = 'ok' | 'wait' | 'bad' | 'neutral'
export interface References { ids: string[]; missing: number }
const flags = (options: ReportOptions) => ({
  names: options.names === true, versions: options.versions === true, notes: options.notes === true
})
type Flags = ReturnType<typeof flags>

const numberText = (n?: number) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? String(n) : '—'
const label = (labels: Record<string, string>, key?: string, fallback = '未确认') =>
  key && Object.hasOwn(labels, key) ? labels[key]! : fallback
const scope = (id: AskScope) => label({ A: 'A', B: 'B', C: 'C', all: '全案', AB: 'A / B', AC: 'A / C', BC: 'B / C' }, id, '未分配')
const strengthTone = (level?: string): Tone => level === 'direct' ? 'ok' : level === 'conflict' ? 'bad' : 'wait'
const pairTone = (kind: string): Tone => kind === 'separate' ? 'bad' : kind === 'duplicate' ? 'neutral' : 'wait'
const symbol = (m?: NativeModule) => label(symbolNames, m?.symbolState, '未核实')
const powerType = (s: Sample) => s.open?.value.code === 0x9f ? Number(s.open.value.args[0]) : undefined
const version = (s?: string) => s && /^\d{1,10}(?:\.\d{1,10}){0,5}$/.test(s) ? s : '版本未核实'
const freeNote = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').trim()

const operationNames = {
  open: '读取停止参数', hash: '文件一致性核验', modules: '枚举模块', module: '读取模块',
  fault: '故障指令核验', exception: '异常上下文', threads: '枚举线程', stack: '线程栈',
  power: '电源请求', wait: '请求交接', reload: '重载符号', lookup: '符号查询',
  powerDetails: '电源操作与关联线程', faultDetails: '访问目标与保存范围',
  manual: '人工补充', experiment: '对照复测', model: '模型请求', reopen: '恢复会话', relink: '原件重新关联',
  paths: '更新符号目录', 'paths-revoked': '撤回符号授权', 'symbol-rollback': '保留上次符号视图'
}

function evidenceIndex(file: CaseFile) {
  const counts = new Map<string, number>()
  const kinds = new Map<string, string>()
  for (const e of file.evidence) counts.set(e.id, (counts.get(e.id) ?? 0) + 1)
  for (const s of file.samples) {
    if (s.open) kinds.set(s.open.ref, '读取停止参数')
    if (s.fault) kinds.set(s.fault.ref, s.fault.value.detailed ? operationNames.faultDetails : '故障指令核验')
    if (s.power) kinds.set(s.power.ref, s.power.value.detailed ? operationNames.powerDetails : '电源请求')
    if (s.waits) kinds.set(s.waits.ref, '请求交接')
    if (s.threads) kinds.set(s.threads.ref, '枚举线程')
    for (const stack of s.stacks) kinds.set(stack.ref, '线程栈')
    for (const entry of s.symbols) kinds.set(entry.ref, '符号核验')
    for (const lookup of s.lookups) kinds.set(lookup.ref, '符号查询')
    for (const ref of Object.values(s.moduleRefs)) if (!kinds.has(ref)) kinds.set(ref, '模块记录')
  }
  for (const x of file.experiments) kinds.set(x.ref, '对照复测')
  for (const x of file.sends) kinds.set(x.ref, '模型请求')

  // 不将案件内部任意字符串拼入 HTML id。重复或损坏的编号不能充当可追溯引用。
  const valid = (id: string) => /^E\d{3,12}$/.test(id) && counts.get(id) === 1
  const entries = new Map(file.evidence.filter(e => valid(e.id)).map(e => [e.id, e]))
  const lookup = (id: string) => entries.get(id)
  function refs(...values: (string | undefined)[]): References {
    const unique = [...new Set(values.filter((x): x is string => !!x))]
    const ids = unique.filter(valid)
    return { ids, missing: unique.length - ids.length }
  }
  function project(e: Evidence, index: number) {
    const tone: Tone = e.coverage === 'complete' ? 'ok' : e.coverage === 'failed' ? 'bad' : 'wait'
    const operation = e.op.startsWith('symbol-attempt-')
      ? '未采用 · ' + label(operationNames, e.op.slice('symbol-attempt-'.length), '符号复核')
      : kinds.get(e.id) ?? label(operationNames, e.op, '调查记录')
    return {
      id: valid(e.id) ? e.id : '行 ' + (index + 1), linked: valid(e.id), scope: scope(e.target),
      source: label(sourceNames, e.source), operation,
      coverage: label(coverageNames, e.coverage), tone, epoch: e.target === 'all' ? '—' : numberText(e.epoch),
      replaces: refs(e.replaces)
    }
  }
  return { refs, rows: file.evidence.map(project), lookup }
}

type Index = ReturnType<typeof evidenceIndex>

/** 别名按本案中模块名首次出现顺序分配。相同别名不承诺二进制一致。 */
function moduleLabels(options: Flags, index: Index) {
  const aliases = new Map<string, string>()
  return (sample: Sample, moduleId?: string, fallback?: string) => {
    const module = sample.modules.find(m => m.id === moduleId)
    const raw = module?.name || fallback || ''
    const key = raw ? raw.toLowerCase() : sample.id + '/' + moduleId
    const alias = aliases.get(key) ?? 'M' + String(aliases.size + 1).padStart(2, '0')
    aliases.set(key, alias)
    const safe = module?.name && hasModuleRecord(sample, module.id, index.lookup)
      && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,126}\.(?:sys|dll|exe|drv|ocx)$/iu.test(raw)
      && !raw.includes('..')
    return options.names && safe ? alias + ' · ' + raw : alias
  }
}
type ModuleLabel = ReturnType<typeof moduleLabels>

function nextFor(s: Sample) {
  if (s.symbolSnapshot) return '按现有授权重新加载符号，再核对现场和判断。'
  if (!s.open) return '先核对转储来源、读取状态和调试组件。'
  if (powerType(s) === 3) {
    const chain = pdoText(s)
    if (chain?.state === 'conflict') return '分别复核 IRP 当前栈位置和 PDO 附加关系，核对设备变更时间。'
    if (chain?.state === 'missing' && s.power?.value.pdoCheck === 'incomplete') return '补齐设备对象与附加链，再比较等待阶段。'
    const { wait, status } = handoff(s)
    if (status === 'unbound') return '重新核对交接标注所指的请求、设备与栈层。'
    if (wait?.state === 'queued') return '核实请求与队列的关联，记录唤醒、取消和完成时序。'
    if (wait?.state === 'forwarded') return '核实下层操作与完成回调，同时检查上层是否改变时序。'
    return '补采同一请求的入队、下发、接收与完成记录。'
  }
  if (powerType(s) === 4) return powerThreadVerified(s) ? '检查 PnP 持锁线程的调用栈，定位其等待的对象。'
    : '补齐内核符号和线程对象页，核实第 3 参数，再查对应线程栈。'
  if (nullExecution(s)) return '复核异常发生前的调用或返回路径，结合复现确认转移来源。'
  if (s.fault?.value.contextIP === 'mismatch' || s.fault?.value.exceptionRecord === 'mismatch') {
    return '分别核对停止参数、异常记录和上下文后再判断故障位置。'
  }
  const io = pageCheck(s)
  if (io) return io.next
  if (canFaultDetails(s) && !s.fault?.value.detailed) return '补查访问目标与保存范围，再追溯对象来源。'
  if (s.fault) return '核对异常上下文、对象来源与生命周期，排查更早的内存破坏。'
  const diag = diagnostic(s.open.value.code)
  if (diag) return (s.open.value.code === 0x124 ? '结合硬件错误记录和同机事件日志核实错误源。' : '') + diag.next
  if (s.open.value.code === 0x133) return '区分单次超时与累计耗时，结合处理器调用栈和时序跟踪复核。'
  return '补齐停止参数、相关栈和模块记录，再按故障类型复核。'
}

function candidateBasis(s: Sample, c: Candidate) {
  const id = c.moduleId
  if (c.level === 'conflict' || c.role === 'possibleVictim') return '现场有矛盾，暂缓归属。'
  if (id && s.fault?.value.moduleId === id && s.fault.value.mapping === 'unique') {
    if (pageCheck(s)) return '页面调入时的指令地址位于此映像。' + ioLimit
    return '指令地址映射到该模块，异常对象可能源自更早的操作。'
  }
  const layer = id && s.power?.value.layers.find(x => x.moduleId === id)
  if (layer) return layer.current ? '当前 IRP 栈位置与之相关，尚需核对谁负责完成。' : '出现在请求路径，未证明其造成阻塞。'
  const active = activeSite(s)
  if (id && active && callbackModule(s, active.layer)?.id === id) return '当前请求槽保存的完成回调指针指向该模块，尚不能确认有无执行。'
  if (id && s.stacks.some(st => st.value.frames.some(f => f.moduleId === id && f.mapping === 'unique'))) {
    return '栈帧可定位，需确认与故障对象的直接联系。'
  }
  if (id && s.power?.value.devices.some(d => d.moduleId === id)) return '设备栈成员，本次请求是否经过它仍待核对。'
  return '尚需核查该模块与故障的直接联系。'
}

function sampleView(file: CaseFile, s: Sample, f: Finding | undefined, options: Flags, moduleLabel: ModuleLabel, index: Index) {
  const { refs, lookup } = index
  const code = s.open?.value.code
  const diag = diagnostic(code)
  const stop = typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 0xffffffff
    ? stopCode(code) : '未取得停止码'
  const sub = powerType(s)
  const context = s.fault?.value
  const target = accessModule(s)
  const stacks = stackCoverage(file, s, lookup)
  const limits = retainedScope(file, s, lookup).map(note => ({ ...note, refs: refs(note.ref) }))
  const facts: string[] = []
  const gaps: string[] = []
  if (!s.open) gaps.push('缺少可读的停止参数。')
  if (diag) facts.push(diag.summary)
  const exception = stopException(s)
  if (exception) facts.push('停止参数记录了' + exception.title + '。')
  if (sub === 3) {
    facts.push('电源请求超时。')
    const pdo = pdoText(s)
    if (pdo && s.power?.value.pdoCheck) (pdo.state === 'fact' ? facts : gaps).push(pdo.text)
    const { wait, status, binding } = handoff(s)
    const active = activeSite(s)
    if (active) facts.push('当前请求栈层关联 ' + moduleLabel(s, active.module.id) + '。')
    else gaps.push('未定位当前请求栈层。')
    if (active && s.power?.value.detailed) {
      const target = targetLabel(active.layer), callback = callbackModule(s, active.layer)
      if (target) facts.push('当前层' + (active.layer.minor === 3 ? '查询' : '请求设置') + '的目标为 ' + target + '。')
      if (callback) facts.push('完成回调指针位于 ' + moduleLabel(s, callback.id) + '，不能据此推断回调已执行。')
    }
    if (wait && (wait.state === 'queued' || wait.state === 'forwarded')) {
      const origin = wait.origin === 'replay' ? '合成记录' : '人工标注（待复核）'
      const layer = binding ? '（请求层 ' + moduleLabel(s, binding.moduleId) + '）' : ''
      facts.push(origin + layer + (wait.state === 'queued' ? '显示请求在发送前排队。' : '显示请求已交给下层。'))
    } else gaps.push(status === 'unbound' ? '交接记录无法绑定当前请求和栈层。' : '交接区间未覆盖，无法确认请求是否已发出。')
  }
  if (sub === 4) {
    facts.push('电源切换等待 PnP 同步超时。')
    const thread = threadText(s)
    if (thread) (thread.state === 'fact' ? facts : gaps).push(thread.text)
    if (!powerThreadVerified(s) || !s.power?.value.threadId || !s.stacks.some(st => st.value.threadId === s.power?.value.threadId && st.value.frames.length)) {
      gaps.push('缺少可核验的持锁线程栈。')
    }
  }
  if ((sub === 3 || sub === 4) && !s.power?.value.triageVerified) gaps.push('电源诊断结构尚未核实。')
  const linked = observedThread(s, lookup)
  if (linked) facts.push(linked.role + '为' + threadLabel(linked.state, linked.waitReason) + '。状态本身不能确定等待对象。')
  if (context) {
    const conflict = context.contextIP === 'mismatch' || context.exceptionRecord === 'mismatch'
    if (conflict) gaps.push('异常记录或保存的指令地址与停止参数冲突。')
    else if (context.contextIP === 'match' && context.exceptionRecord === 'match') facts.push('异常记录与上下文均相符。')
    const io = pageCheck(s)
    if (io) {
      if (io.result && hasObservation(s, s.open?.ref, lookup, ['open']) && hasObservation(s, s.fault?.ref, lookup, ['faultDetails', 'fault'])) {
        facts.push((io.result.category === 'other' ? '下层报告' + io.result.display + '。' : io.text) + ioLimit)
      } else gaps.push(io.result ? '下层状态缺少可核实的记录。' : io.text)
    }
    const av = accessText(s)
    if (nullExecution(s)) {
      facts.push(av!.text)
      gaps.push('零地址无法定位原调用方。')
    } else if (context.mapping !== 'unique') gaps.push('指令地址未能唯一映射。')
    const access = label({ read: '读', write: '写', execute: '执行' }, context.access, '')
    if (av?.state === 'missing') gaps.push(av.text)
    else if (access) facts.push('访问类型为' + access + '。')
    if (context.detailed && canFaultDetails(s) && !conflict) {
      if (target) facts.push('访问目标在 ' + moduleLabel(s, target.id) + ' 的加载范围内，无法据此推断对象来源。')
      else if (context.targetClass === 'zero') facts.push('访问目标为零地址。')
      else if (context.targetClass === 'low') facts.push('访问目标在非零的低 64 KiB 地址范围内。')
      if (context.targetPage === 'captured') facts.push('调试器可读取目标处一个字节，不代表运行时权限。')
      if (context.targetPage === 'unavailable') gaps.push('目标字节不可读，不足以判断运行时权限。')
    }
  }
  gaps.push(...stacks.gaps)
  if (s.moduleCoverage !== 'complete') gaps.push('模块清单覆盖不全。')
  const candidates = (diag ? [] : f?.candidates ?? []).map(c => {
    const m = s.modules.find(x => x.id === c.moduleId)
    return {
      module: moduleLabel(s, c.moduleId, c.name), role: label(roleNames, c.role),
      level: label(strengthNames, c.level), tone: strengthTone(c.level), symbols: symbol(m),
      version: options.versions ? version(m && hasModuleRecord(s, m.id, lookup) ? c.version ?? m.version : undefined) : '',
      basis: candidateBasis(s, c), refs: refs(...c.refs)
    }
  })
  const lead = diag ? undefined : s.modules.find(m => m.id === f?.candidates[0]?.moduleId)
  if (lead && lead.symbolState !== 'matched') gaps.push('首个候选的 PDB 未匹配，函数与类型仍需核验。')
  if (lead?.symbolState === 'matched' && !lead.hasTypes) gaps.push('尚未确认首个候选有可用的类型信息。')
  const loaded = s.modules.filter(m => m.loaded)
  const symbols = s.symbols.map(check => ({
    module: moduleLabel(s, check.moduleId),
    before: symbol(check.before), after: symbol(check.after), refs: refs(check.ref)
  }))
  return {
    id: scope(s.id), status: label({ opening: '读取中', ready: '已读取', partial: '部分可读', failed: '读取失败', cancelled: '已中断' }, s.status),
    stop, name: diag?.name ?? label(BUGCHECK_NAMES, stop.toLowerCase(), ''),
    build: options.versions && s.open ? numberText(s.open.value.build) : '',
    level: label(strengthNames, f?.level, '尚无判断'), tone: strengthTone(f?.level),
    facts: facts.join(''), gaps: gaps.join(''), next: nextFor(s), limits,
    refs: refs(s.open?.ref, s.fault?.ref, s.power?.ref, s.waits?.ref, target && s.moduleRefs[target.id],
      ...linked?.refs ?? [], ...f?.refs ?? [], ...stacks.refs),
    candidates, symbols, epoch: numberText(s.epoch),
    moduleStats: '已读在用模块 ' + loaded.length + ' 个，其中 PDB 已匹配 '
      + loaded.filter(m => m.symbolState === 'matched').length + ' 个、标识不符 '
      + loaded.filter(m => m.symbolState === 'mismatch').length + ' 个。'
  }
}

function pairView(pair: Pair, file: CaseFile, index: Index) {
  const { refs } = index
  const a = file.samples.find(s => s.id === pair.left)
  const b = file.samples.find(s => s.id === pair.right)
  const name = scope(pair.left) + ' / ' + scope(pair.right)
  let observation = ''
  const x = a && handoff(a).wait, y = b && handoff(b).wait
  const isHandoff = a && b && powerType(a) === 3 && powerType(b) === 3 && pair.kind !== 'duplicate'
  if (isHandoff) {
    const wait = { queued: '在发送前排队', forwarded: '已交给下层', unknown: '交接情况不明' }
    const comparison = compareHandoff(a, b)
    if (comparison.manual) observation += '人工交接标注待复核。'
    observation += scope(a.id) + ' ' + label(wait, x?.state, '缺少交接记录') + '，'
      + scope(b.id) + ' ' + label(wait, y?.state, '缺少交接记录') + '。'
    if (comparison.phase === 'different') observation += '两份记录的操作阶段未对齐。'
    if (comparison.owner === 'different') observation += '两份记录指向不同请求层。'
    if (comparison.operation === 'different') observation += '请求的电源操作不同。'
    if (comparison.target !== 'unknown') observation += '当前层请求的目标状态' + (comparison.target === 'same' ? '一致。' : '不同。')
    if (!comparison.comparable) observation += '交接方向不可直接对照。'
  }
  const comparison = !observation && a?.open && b?.open && pair.kind !== 'duplicate'
    ? powerComparison(a, b, index.lookup) ?? faultComparison(a, b, index.lookup) : undefined
  if (!observation && a?.open && b?.open && pair.kind !== 'duplicate')
    observation = diagnostic(a.open.value.code) || diagnostic(b.open.value.code)
      ? '存在实时转储或双用途代码，需独立核实采集来源和重启事件。'
      : comparison?.observation ?? (a.open.value.code === b.open.value.code ? '停止码一致。' : '停止码不同。')
  const extra = comparison && a && b ? positionObservation(file, a, b) : undefined
  const position = extra && extra.refs.every(id => index.lookup(id)) ? extra : undefined
  if (position) observation += position.text + position.limit
  const observed = isHandoff ? [a.waits?.ref, b.waits?.ref, a.power?.ref, b.power?.ref]
    : position ? [...position.refs, ...comparison?.refs ?? []]
    : comparison?.refs ?? (pair.kind === 'duplicate' ? pair.refs : [a?.open?.ref, b?.open?.ref])
  const meaning = position?.next ?? comparison?.next ?? label({
    separate: isHandoff && x?.state && y?.state && x.state !== y.state && x.state !== 'unknown' && y.state !== 'unknown'
      ? '交接差异反驳了两边都停在发送前的解释。分开复现，继续检查共同上游。'
      : '存在不同的现场记录。分开复现，继续检查共同上游。',
    similar: '相似特征可供并列检查。先比较对象来源和请求路径，暂缓合并缺陷。',
    joint: '可优先核对共同的等待条件。逐个样本复测，保留其他解释。',
    duplicate: '文件长度与完整摘要相同。统计独立故障时只计一次。',
    unknown: '暂时分开保留，补齐可对齐的现场和复现条件。'
  }, pair.kind)
  return {
    name, result: label(pairNames, pair.kind), tone: pairTone(pair.kind),
    observation, observationRefs: refs(...observed),
    text: observation + meaning, conflicts: pair.conflicts.length, missing: pair.missing.length,
    refs: refs(...pair.refs, ...observed)
  }
}

export function project(file: CaseFile, options: ReportOptions = {}) {
  const expose = flags(options)
  const index = evidenceIndex(file)
  const moduleLabel = moduleLabels(expose, index)
  const { refs, rows } = index
  const latest = current(file)
  const samples = file.samples.map(s => sampleView(file, s, latest?.findings.find(f => f.target === s.id), expose, moduleLabel, index))
  const urgency = (p: Pair) => p.kind === 'separate' ? 0 : p.kind === 'joint' ? 1 : p.kind === 'similar' ? 2 : 3
  const pairs = [...latest?.pairs ?? []].sort((a, b) => urgency(a) - urgency(b)).map(p => pairView(p, file, index))
  const versions = file.judgments.map(j => ({
    version: numberText(j.version),
    findings: j.findings.map(f => scope(f.target) + ' ' + label(strengthNames, f.level)).join(' · '),
    pairs: j.pairs.map(p => scope(p.left) + '/' + scope(p.right) + ' ' + label(pairNames, p.kind)).join(' · '),
    refs: refs(...j.findings.flatMap(f => f.refs), ...j.pairs.flatMap(p => p.refs))
  }))
  const experiments = file.experiments.map(x => ({
    target: scope(x.target), runs: numberText(x.runs),
    outcome: label({ pass: '未复现', crash: '发生蓝屏', notReached: '未到达目标路径', missing: '结果缺失' }, x.outcome),
    tone: (x.outcome === 'crash' ? 'bad' : x.outcome === 'pass' && x.runs > 0 ? 'ok' : 'wait') as Tone,
    notes: expose.notes ? [freeNote(x.build), freeNote(x.scene), freeNote(x.note)].filter(Boolean).join(' · ') : '',
    refs: refs(x.ref)
  }))
  const turns = file.turns.map(turn => ({
    target: scope(turn.scope), method: label({ local: '本地调查', model: '模型辅助' }, turn.method),
    span: 'v' + numberText(turn.startVersion) + ' → v' + numberText(turn.endVersion),
    actions: numberText(turn.actions), challenged: turn.hypotheses.filter(x => x.verdict === 'challenged').length,
    refs: refs(...turn.refs, ...turn.hypotheses.flatMap(x => x.against))
  }))
  const lab = !!file.lab || file.samples.some(s => !!s.file.lab)
  const replay = !!file.replay || file.evidence.some(e => e.source === 'replay')
    || file.samples.some(s => s.waits?.value.origin === 'replay')
  const capture = file.samples.map(s=>diagnostic(s.open?.value.code))
  const hasLive = capture.some(Boolean)
  const onlyLive = capture.length > 0 && capture.every(v=>v?.kind==='live')
  const subject = hasLive ? onlyLive ? '内核实时转储调查' : '内核转储调查' : '内核崩溃调查'
  const headline = !latest ? '尚未形成调查判断'
    : onlyLive ? '实时转储，需单独核实是否发生过蓝屏'
    : hasLive ? '存在实时转储或双用途代码，逐机核实采集来源'
    : latest.pairs.some(p => p.kind === 'separate') ? '发现反例，建议分开复现'
    : latest.findings.some(f => f.level === 'conflict') ? '现场记录冲突，暂缓归属判断'
    : latest.pairs.some(p => p.kind === 'joint') ? '存在共同机制线索，仍需分别验证'
    : latest.pairs.some(p => p.kind === 'similar') ? '故障特征相似，暂缓合并缺陷'
    : latest.pairs.length === 1 && latest.pairs[0]?.kind === 'duplicate' ? '文件内容重复，只计一次独立故障'
    : latest.pairs.length ? '联合判断证据有限，保留独立调查'
    : latest.findings.some(f => f.level === 'direct') ? '已核对异常位置，故障来源待查'
    : latest.findings.some(f => f.level === 'linked') ? '已有现场线索，责任归属待查'
    : '现场证据有限，暂缓归属判断'
  return {
    subject, expose, replay, lab, handoffId: handoffId(file.id), headline, samples, pairs, versions, turns, experiments, evidence: rows,
    version: numberText(latest?.version), incomplete: rows.filter(e => e.tone !== 'ok').length
  }
}

export type ReportView = ReturnType<typeof project>
