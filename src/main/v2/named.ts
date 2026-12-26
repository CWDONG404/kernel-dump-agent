import {
  current,
  symbolNames,
  unique,
  type AskScope,
  type CaseFile,
  type Hypothesis,
  type Sample
} from '../../shared/v2/case'
import { activeSite, compareHandoff, handoff, requestSites } from '../../shared/v2/handoff'
import type { NativeModule } from '../../shared/v2/native'
import { accessModule, callbackModule, mappedModule, powerThreadVerified, targetLabel } from '../../shared/v2/operation'
import { isSystemPath, moduleKey } from './judgment'
import type { Goal, Option } from './reasoning'

interface DriverQuestion {
  keys: string[]
  clean: string
  inherited?: boolean
}

/** 只解析文件基名。不会把问题里的路径、符号名、地址或其他文本作为工具参数。 */
export function driverQuestion(text: string): DriverQuestion | undefined {
  if (!/\.(?:sys|dll|exe)\b/i.test(text)) return
  const keys: string[] = []
  const clean = text.replace(
    /["“'‘\x60「]([^"”'’\x60」\r\n]{1,255}\.(?:sys|dll|exe))["”'’\x60」]|(?<![\w.+-])([\w+-][\w.+-]*\.(?:sys|dll|exe))(?![\w+-]|\.[\w+-])/gi,
    (_, quoted?: string, bare?: string) => {
      const key = moduleKey(quoted ?? bare ?? '')
      if (key) keys.push(key)
      return ' '
    }
  )
  if (!keys.length && !/[\p{L}\p{N}_.+-]\.(?:sys|dll|exe)\b/iu.test(text)) return
  const question = clean
    .replace(/(?:[a-z]:[\\/]|\\\\)[^，。！？、\r\n]*[\\/]/gi, ' ')
    .replace(/[\w.+-]*\.(?:sys|dll|exe)[\w.+-]*/gi, ' ')
  return { keys: unique(keys), clean: question }
}

const reference = /(?<!其)它(?!们)|这个(?:驱动|模块)|该(?:驱动|模块)/i
// 仅供判断一个相邻问句对。投影历史时必须检查完整指代链。
export const mentionsDriver = (text: string, previous?: string) =>
  !!driverQuestion(text) || !!(previous && reference.test(text) && driverQuestion(previous))

/** 只沿连续的指代回溯。轮内取证允许更新判断，轮间变更、范围切换和多对象均中断沿用。 */
export function localFocus(
  file: CaseFile,
  scope: AskScope,
  text: string,
  start = current(file)?.version,
  before = file.turns.length
): DriverQuestion | undefined {
  const named = driverQuestion(text)
  if (named || !reference.test(text)) return named
  let connected = true
  for (let i = before - 1; i >= 0; i--) {
    const previous = file.turns[i]!
    connected &&= previous.scope === scope && previous.endVersion === start
    const prior = driverQuestion(previous.goal)
    if (prior) {
      const keys = connected && prior.keys.length === 1 ? prior.keys : []
      return { keys, clean: text, inherited: true }
    }
    if (!reference.test(previous.goal)) return
    start = previous.startVersion
  }
}

// 这些动作会更新当前模块记录。会话维护后的模块和初查模块采用相同的证据要求。
const moduleOps = ['modules', 'module', 'reload', 'session-module', 'session-reload', 'symbol-refresh']

/** 只标注获准的本轮原文里明确出现的名称。序号按去重后的首次出现顺序，从 1 开始。 */
export function questionModules(file: CaseFile, s: Sample, keys: string[]) {
  const indices = new Map<string, number>()
  if (
    !keys.length ||
    !s.open ||
    s.symbolSnapshot ||
    !['ready', 'partial'].includes(s.status) ||
    s.moduleCoverage !== 'complete'
  )
    return indices
  const records = new Map<string, string | undefined>()
  for (const e of file.evidence) {
    const usable =
      !records.has(e.id) &&
      e.target === s.id &&
      e.epoch === s.epoch &&
      e.source === (file.replay ? 'replay' : 'dbgeng') &&
      ['complete', 'partial'].includes(e.coverage)
    records.set(e.id, usable ? e.op : undefined)
  }
  if (records.get(s.open.ref) !== 'open') return indices
  const positions = new Map(keys.map((name, i) => [name, i + 1]))
  const matches = new Map<string, string | undefined>()
  const ids = new Set<string>()
  for (const m of s.modules) {
    if (ids.has(m.id)) return indices
    ids.add(m.id)
    if (!m.loaded) continue
    const key = moduleKey(m.name)
    if (positions.has(key)) matches.set(key, matches.has(key) ? undefined : m.id)
  }
  for (const [name, index] of positions) {
    const id = matches.get(name)
    if (id && moduleOps.includes(records.get(s.moduleRefs[id] ?? '') ?? '')) indices.set(id, index)
  }
  return indices
}

type Role = 'site' | 'conflict' | 'target' | 'slot' | 'device' | 'callback' | 'frame' | 'thread'
interface Fact {
  role: Role
  text: string
  refs: string[]
}
interface Row {
  key: string
  label: string
  module?: NativeModule
  gap?: string
  facts: Fact[]
  refs: string[]
  active?: boolean
  queue?: 'queued' | 'forwarded'
  queueRefs?: string[]
  manual?: boolean
}
const alternatives = /还有谁|还有哪|别的驱动|其他(?:驱动|模块)|上下游|哪些驱动|哪些模块|other driver|who else/i
const threadQuery = /线程|thread|并发|锁主|持锁|工作队列/i
const victim = /受害|提前破坏|victim|受影响/i
const challenge = /反例|反证|推翻|排除|质疑|反驳|证伪|相反|disprove|refut|counterexam/i
const participant = (role: Role) => !['conflict', 'target', 'device'].includes(role)
const pointer = (value?: string) => (value && /^0x[0-9a-f]{1,16}$/i.test(value) ? BigInt(value) : undefined)
const aligned = (a?: string, b?: string) => !!pointer(a) && pointer(a) === pointer(b)

/** 逐样本重查结构化观测，不依赖首位候选，也不扫描原始调试文本或任何人工自由文本。 */
function inspect(file: CaseFile, s: Sample, q: DriverQuestion) {
  const records = new Map(
    file.evidence
      .filter(
        (e) =>
          e.target === s.id &&
          e.epoch === s.epoch &&
          ['complete', 'partial'].includes(e.coverage) &&
          ['dbgeng', 'replay'].includes(e.source)
      )
      .map((e) => [e.id, e])
  )
  const valid = (ref: string | undefined, ...ops: string[]) => !!ref && ops.includes(records.get(ref)?.op ?? '')
  const moduleValid = (m: NativeModule) => valid(s.moduleRefs[m.id], ...moduleOps)
  const ready = !!s.open && valid(s.open.ref, 'open') && !s.symbolSnapshot && ['ready', 'partial'].includes(s.status)
  const power = ready && s.power && valid(s.power.ref, 'power', 'powerDetails') ? s.power : undefined
  const fault = ready && s.fault && valid(s.fault.ref, 'fault', 'faultDetails') ? s.fault : undefined
  const facts = new Map<string, Fact[]>()
  const eligible = new Map<string, NativeModule>()
  const seekOthers = alternatives.test(q.clean)
  const byId = new Map(s.modules.map((m) => [m.id, m]))
  const wanted = new Set(q.keys)
  function add(m: NativeModule | undefined, role: Role, text: string, ...refs: string[]) {
    if (!m || !m.loaded || !moduleValid(m)) return
    const seen = facts.get(m.id) ?? []
    if (seen.some((f) => f.role === role)) return
    seen.push({ role, text, refs: unique([s.open!.ref, s.moduleRefs[m.id], ...refs]) })
    facts.set(m.id, seen)
    if (seekOthers && participant(role) && !isSystemPath(m.name) && !wanted.has(moduleKey(m.name)))
      eligible.set(m.id, m)
  }
  if (fault) {
    const f = fault.value
    const { code, args } = s.open!.value
    const index = code === 0x50 ? 2 : [0xa, 0xd1].includes(code) ? 3 : 1
    const conflict = f.exceptionRecord === 'mismatch' || f.contextIP === 'mismatch' || !aligned(args[index], f.ip)
    add(
      mappedModule(s, f.ip, f.mapping, f.moduleId),
      conflict ? 'conflict' : 'site',
      conflict
        ? '记录地址落在该映像内，但停止参数、异常记录或保存的上下文冲突，暂不认定执行位置'
        : '故障指令地址落在该映像内' + (f.contextIP === 'match' ? '，保存的指令地址一致' : ''),
      fault.ref
    )
    add(accessModule(s), 'target', '访问目标落在该映像内，不能据此认定谁执行访问或拥有对象', fault.ref)
  }
  const active = power && activeSite(s)
  if (power) {
    for (const site of requestSites(s)) {
      const { layer, module } = site
      const target = power.value.detailed && targetLabel(layer)
      add(
        module,
        'slot',
        '电源请求第 ' +
          layer.index +
          ' 层绑定该模块' +
          (active?.layer === layer ? '，是当前槽位' : '') +
          (target ? '，目标 ' + target : ''),
        power.ref
      )
      if (moduleValid(module))
        add(
          callbackModule(s, layer),
          'callback',
          '第 ' + layer.index + ' 层的完成回调指针落在这里，未证明已调用',
          power.ref,
          s.moduleRefs[module.id]!
        )
    }
    const { code, args } = s.open!.value
    const { devices, pdo, subtype } = power.value
    if (
      code === 0x9f &&
      Number(args[0]) === 3 &&
      subtype === 3 &&
      aligned(pdo, args[1]) &&
      devices.some((d) => aligned(d.device, pdo))
    ) {
      for (const layer of devices) {
        const m = layer.moduleId && byId.get(layer.moduleId)
        if (
          !m ||
          !pointer(layer.device) ||
          layer.reason ||
          !aligned(layer.driverStart, m.base) ||
          (layer.module && moduleKey(layer.module) !== moduleKey(m.name)) ||
          facts.get(m.id)?.some((f) => f.role === 'slot')
        )
          continue
        add(m, 'device', '所指设备的附加链包含该模块，未证实该请求经过此层', power.ref)
      }
    }
  }
  const threadRefs: string[] = []
  let threadCount = 0
  const known = new Map(s.threads?.value.threads.map((t) => [t.id, t]))
  const seenCurrent = s.threads?.value.threads.filter((t) => t.current).length === 1
  if (ready)
    for (const stack of s.stacks) {
      const { threadId: id, frames, contextRestored, truncated } = stack.value
      if (!contextRestored || !valid(stack.ref, 'stack', 'exception')) continue
      const row = known.get(id)
      const page = s.threadRefs?.[id] ?? s.threads?.ref
      const listed = row && valid(page, 'threads')
      const linked = power?.value.threadId === id && powerThreadVerified(s)
      const special = id === 'current' || id === 'exception'
      if (!special && !linked && !listed) continue
      const other = !!listed && !row.current && seenCurrent && !special
      const refs = unique([stack.ref, listed ? page : undefined, linked ? power?.ref : undefined])
      if (other && frames.length) {
        threadRefs.push(...refs)
        threadCount++
      }
      for (const f of frames) {
        if (!f.moduleId || facts.get(f.moduleId)?.some((x) => x.role === (other ? 'thread' : 'frame'))) continue
        if (!seekOthers && !wanted.has(moduleKey(byId.get(f.moduleId)?.name ?? ''))) continue
        const where =
          id === 'current' ? '当前线程' : id === 'exception' ? '异常上下文' : (other ? '其他线程 ' : '记录线程 ') + id
        add(
          mappedModule(s, f.ip, f.mapping, f.moduleId),
          other ? 'thread' : 'frame',
          where +
            ' 的第 ' +
            f.index +
            ' 号栈帧落在该映像内' +
            (truncated || records.get(stack.ref)?.coverage === 'partial' ? '，栈覆盖不完整' : ''),
          ...refs
        )
      }
    }
  const waiting = power && handoff(s)
  const manual = s.waits?.value.origin === 'manual'
  const bound =
    waiting?.status === 'linked' &&
    s.waits &&
    (manual
      ? file.evidence.some(
          (e) =>
            e.id === s.waits!.ref &&
            e.source === 'manual' &&
            e.op === 'manual' &&
            e.target === s.id &&
            e.epoch === s.epoch &&
            e.coverage === 'complete'
        )
      : !!file.replay &&
        records.get(s.waits.ref)?.source === 'replay' &&
        records.get(s.waits.ref)?.coverage === 'complete' &&
        valid(s.waits.ref, 'wait'))
  const inventory = [...records.values()].filter((e) => e.op === 'modules').map((e) => e.id)
  const incomplete = s.moduleCoverage !== 'complete' || !s.modules.every(moduleValid)
  const rows = q.keys.map((key, i): Row => {
    const unidentified: Row = {
      key,
      label: q.keys.length === 1 ? '' : '第 ' + (i + 1) + ' 个点名模块 · ',
      facts: [],
      refs: []
    }
    if (!ready) return { ...unidentified, gap: '当前现场未完成核验，不能沿用旧记录。' }
    const matches = s.modules.filter((m) => moduleKey(m.name) === key)
    const loaded = matches.filter((m) => m.loaded)
    const refs = unique([s.open!.ref, ...matches.filter(moduleValid).map((m) => s.moduleRefs[m.id])])
    const warning = incomplete ? '模块清单不完整，不能排除遗漏。' : ''
    if (!matches.length)
      return {
        ...unidentified,
        gap: warning + '本份现场没有足以关联指定模块的证据，不能排除更早的参与。',
        refs: [...refs, ...inventory]
      }
    if (!matches.every(moduleValid)) return { ...unidentified, gap: '缺少本次现场的有效模块记录，无法核实。', refs }
    const label = (loaded[0] ?? matches[0])!.name
    if (!loaded.length)
      return { key, label, refs, facts: [], gap: '仅见已卸载记录，不能据此推断崩溃时仍在执行。' + warning }
    if (loaded.length !== 1) return { key, label, refs, facts: [], gap: '有多个已加载的同名实例，请先按映像身份区分。' }
    const m = loaded[0]!,
      hits = facts.get(m.id) ?? []
    const disposition = bound && waiting.binding?.moduleId === m.id ? waiting.wait?.state : undefined
    const queue = disposition === 'queued' || disposition === 'forwarded' ? disposition : undefined
    return {
      key,
      label,
      module: m,
      facts: hits,
      queue,
      manual: !!queue && manual,
      active: active?.module.id === m.id,
      queueRefs: queue ? unique([s.open!.ref, s.moduleRefs[m.id], power?.ref, s.waits?.ref]) : undefined,
      refs: unique([...refs, ...hits.flatMap((hit) => hit.refs), queue ? s.waits?.ref : undefined])
    }
  })
  const others = [...eligible.values()]
    .filter((m) => s.modules.filter((n) => n.loaded && moduleKey(n.name) === moduleKey(m.name)).length === 1)
    .slice(0, 5)
    .map((m) => ({ m, fact: facts.get(m.id)!.find((f) => participant(f.role))! }))
  const inspected = ready ? unique([valid(s.threads?.ref, 'threads') ? s.threads?.ref : undefined, ...threadRefs]) : []
  return { s, rows, incomplete, others, inspected, threadCount, fault, power }
}

/** 只从本轮已有的合法菜单中选；从不自行生成调试参数。 */
export function nextNamed(
  file: CaseFile,
  samples: Sample[],
  q: DriverQuestion,
  goal: Goal,
  choices: Option[],
  targetOnly: boolean
): Option | undefined {
  if (!q.keys.length) return
  const reviews = samples.map((s) => inspect(file, s, q))
  const choose = (
    group: Option['group'],
    filter: (row: Row, view: (typeof reviews)[number], choice: Option) => boolean
  ) =>
    choices.find((choice) => {
      const view = reviews.find((v) => v.s.id === choice.action.sample)
      return choice.group === group && view?.rows.some((row) => row.module && filter(row, view, choice))
    })
  if (targetOnly) return choose('操作', (_, v, o) => !!v.fault && o.action.op === 'faultDetails')
  if (goal === 'symbols') {
    if (file.replay || !/(检查|实测|核查|核实|补查|验证|check|probe)/i.test(q.clean)) return
    return choose('版本', (r, _, o) => r.module!.id === o.action.moduleId)
  }
  if (goal !== 'threads') {
    if (goal !== 'participants') {
      const wait = choose('交接', (r) => !!r.active)
      if (wait) return wait
    }
    const details = choose('操作', (row, v, option) =>
      option.action.op === 'faultDetails'
        ? !!v.fault
        : !!v.power && (row.facts.some((f) => f.role === 'slot') || goal === 'participants')
    )
    if (details) return details
    if (goal === 'participants' && reviews.every((v) => v.others.length || !v.rows.some((r) => r.module))) return
    if (goal !== 'participants' && goal !== 'disprove' && goal !== 'deeper') return
  }
  const needs = (row: Row, v: (typeof reviews)[number]) =>
    !v.incomplete &&
    !row.facts.some((f) => f.role === 'thread') &&
    (goal === 'threads' || (goal === 'participants' ? !v.others.length : !row.facts.length))
  return choose('线程', (r, v, o) => !o.action.offset && needs(r, v)) ?? choose('路径', needs) ?? choose('线程', needs)
}

function hypothesis(s: Sample, r: Row, index: number): Hypothesis | undefined {
  if (!r.module) return
  const id = 'N' + s.id + '_' + index
  const label = s.id + ' · ' + r.label
  if (r.active || r.queue) {
    return {
      id,
      title: label + ' 关联的请求仍在等待下发' + (r.manual ? '（人工标注，待复核）' : ''),
      prediction: '应保留同一请求在该槽位尚未交给下层的记录。已下发则反驳此解释。',
      verdict: r.queue === 'queued' ? 'supported' : r.queue === 'forwarded' ? 'challenged' : 'blocked',
      support: r.queue === 'queued' ? r.queueRefs! : [],
      against: r.queue === 'forwarded' ? r.queueRefs! : [],
      next: '复核同一请求的入队、下发、完成时间和等待条件。'
    }
  }
  const hit = r.facts.find((f) => ['site', 'slot', 'thread', 'frame'].includes(f.role))
  const conflict = r.facts.find((f) => f.role === 'conflict')
  return {
    id,
    title: label + (conflict ? ' 是异常指令所在模块' : ' 在已记录的执行或请求路径上'),
    prediction: '核实故障地址、栈帧或该请求的设备槽，单凭加载记录不成立。',
    verdict: conflict ? 'blocked' : hit ? 'supported' : 'open',
    support: conflict ? [] : (hit?.refs ?? []),
    against: [],
    next: conflict ? '先核实冲突的异常记录及上下文。' : '用对象或请求标识核对事件顺序，区分执行位置与损坏来源。'
  }
}

export function namedReview(file: CaseFile, samples: Sample[], q: DriverQuestion) {
  const lines: string[] = [],
    refs: string[] = [],
    hypotheses: Hypothesis[] = []
  if (q.inherited) {
    if (!q.keys.length) return { lines: ['无法安全沿用上一轮的对象。请在当前范围重新点名一个驱动。'], refs, hypotheses }
    lines.push('本机沿用上一轮核对的点名模块。')
  }
  if (!q.keys.length)
    return { lines: ['未能识别完整模块名称，请给出带扩展名的文件名，含空格时使用引号。'], refs, hypotheses }
  const views = samples.map((s) => inspect(file, s, q))
  for (const { s, rows, incomplete, others, inspected, threadCount } of views) {
    for (const [i, row] of rows.entries()) {
      refs.push(...row.refs)
      const prefix = s.id + ' · ' + row.label
      if (!row.module) {
        lines.push(prefix + (row.label ? ' ' : '') + row.gap)
        continue
      }
      const h = hypothesis(s, row, i)
      if (h) hypotheses.push(h)
      const body = [prefix + (victim.test(q.clean) && row.facts.length ? ' 可能只是受影响方。' : ' ')]
      if (incomplete) body.push('模块清单不完整，覆盖有限。')
      body.push(...row.facts.map((f) => f.text + '。'))
      if (!row.facts.length) body.push('仅能核实已加载，没有核实到该模块在本次路径上执行。')
      if (!row.facts.length && victim.test(q.clean)) body.push('现有证据无法判断它是否受影响。')
      if (row.queue)
        body.push(
          (row.manual ? '人工标注，待独立复核，' : '合成回放记录显示，') +
            (row.queue === 'queued' ? '同一请求仍在发送前队列。' : '同一请求已转交给下层，反驳该层一直未发送的解释。')
        )
      else if (row.active) body.push('当前槽位不能说明交接方向，仍缺同一请求的下发和完成记录。')
      if (
        (threadQuery.test(q.clean) || (!row.facts.length && inspected.length)) &&
        !row.facts.some((f) => f.role === 'thread')
      ) {
        refs.push(...inspected)
        body.push(
          threadCount
            ? '已读的 ' + threadCount + ' 份其他线程栈未见可核实的匹配，仍可能漏掉线程或帧。'
            : '没有取得可核实的其他线程栈，无法排除并发路径。'
        )
      }
      body.push('符号' + symbolNames[row.module.symbolState] + '。')
      if (row.facts.some((f) => f.role === 'thread' || f.role === 'frame'))
        body.push('栈帧不能证明同一对象或先后顺序。')
      if (row.facts.some((f) => f.role === 'site'))
        body.push('应核对同一对象进入此处前后的写入及释放，排查更早的损坏。')
      else if (row.facts.some((f) => f.role === 'slot')) body.push('需核对同一请求在上下层的交接与完成时序。')
      else if (!row.facts.length) body.push('请补充能关联该模块的栈、请求或复现记录。')
      if (challenge.test(q.clean) && !row.queue) {
        if (row.facts.some((f) => f.role === 'slot')) body.push('若这层按时完成处理，可削弱请求卡在本层的解释。')
        else if (row.facts.some((f) => f.role === 'site'))
          body.push('若对象在进入该模块前已经损坏，可反驳损坏始于此处的解释。')
        else if (row.facts.some((f) => f.role === 'thread' || f.role === 'frame'))
          body.push('若栈上处理的是另一对象，这条线索不能支持同一故障路径。')
      }
      lines.push(body.join(''))
    }
    if (alternatives.test(q.clean)) {
      refs.push(...others.flatMap((o) => o.fact.refs))
      lines.push(
        s.id +
          ' · 其他可核实的参与线索' +
          (others.length
            ? '有 ' + others.map((o) => o.m.name + '（' + o.fact.text + '）').join('、') + '。'
            : '不足，未按加载清单猜测。')
      )
    }
  }
  for (let i = 0; i < views.length; i++)
    for (const b of views.slice(i + 1)) {
      const a = views[i]!,
        pair = a.s.id + ' / ' + b.s.id + ' · '
      if (a.s.file.sha256 && a.s.file.sha256 === b.s.file.sha256) {
        lines.push(pair + '两份内容相同，不能当作独立复现。')
        continue
      }
      for (const [j, left] of a.rows.entries()) {
        const right = b.rows[j]!
        if (!left.module || !right.module) continue
        if (left.queue && right.queue && left.queue !== right.queue && compareHandoff(a.s, b.s).comparable) {
          lines.push(
            pair +
              left.label +
              ' 的交接方向不同，反驳两份都卡在同一层发送前的解释。' +
              (left.manual || right.manual ? '其中含人工标注，待复核。' : '')
          )
        } else if (left.queue && right.queue && left.queue !== right.queue) {
          lines.push(pair + left.label + ' 的交接观察未对齐阶段或操作，不能据此构造反例。')
        } else if (!!left.facts.length !== !!right.facts.length) {
          lines.push(
            pair +
              left.label +
              ' 仅在 ' +
              (left.facts.length ? a.s.id : b.s.id) +
              ' 有加载之外的线索，另一份不能据此排除。'
          )
        }
      }
    }
  if (hypotheses.length)
    lines.push((samples.length > 1 ? '同名不保证同一构建。' : '') + '现场关联不能证明损坏来源或责任。')
  return { lines, refs: unique(refs), hypotheses }
}
