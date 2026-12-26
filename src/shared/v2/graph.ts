import { BUGCHECK_NAMES } from '../bugcheck'
import {
  coverageNames, current, displayAddress, pairNames, roleNames, sourceNames, stopCode, symbolNames, targets,
  type CaseFile, type Evidence, type Sample, type Scope, type Target
} from './case'
import type { NativeLocation, NativeModule, NativePowerLayer } from './native'
import { activeSite, handoff, requestSites } from './handoff'
import { accessModule, callbackModule, linkedThread, nullExecution, powerThreadVerified, targetLabel, threadLabel } from './operation'
import { diagnostic } from './live'
import { ioLimit, pageCheck } from './inpage'
import { accessText, pdoText, threadText } from './scene'

export type GraphLevel = 'fact' | 'link' | 'hypothesis' | 'conflict' | 'missing'
export type NodeKind = 'bugcheck' | 'exception' | 'thread' | 'frame' | 'module' | 'device' | 'irp'
  | 'symbol' | 'evidence' | 'hypothesis' | 'queue' | 'process' | 'comparison' | 'memory'
export interface GraphNode {
  id: string
  target: Scope
  kind: NodeKind
  title: string
  subtitle: string
  refs: string[]
  detail: string
  level: GraphLevel
  column: number
}
export interface GraphEdge {
  id: string
  from: string
  to: string
  label: string
  detail: string
  refs: string[]
  level: GraphLevel
}
export interface EvidenceGraph { nodes: GraphNode[]; edges: GraphEdge[]; omitted?: number }

const distinct = (xs: string[]) => [...new Set(xs)]
const text = (s: string, max = 480) => s.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u202a-\u202e\u2066-\u2069<>]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max)
const hex = (value?: string) => value && /^0x[0-9a-f]{1,16}$/i.test(value) ? BigInt(value) : undefined
const address = (value?: string) => hex(value) !== undefined ? displayAddress(value) : '未提供'
const sessionThread = (id: string) => /^(?:g\d+:)?t\d+$/.test(id)
const good = (e: Evidence) => e.coverage === 'complete' || e.coverage === 'partial'

/** 每一条边都是带来源的观测或判断。先在单样本内建图，再用明确的对照记录连接样本。 */
export function buildGraph(file: CaseFile, scope: Scope, mode: 'focus' | 'detail'): EvidenceGraph {
  const samples = file.samples.filter(s => targets.includes(s.id) && (scope === 'all' || scope === s.id))
  const multi = samples.length > 1
  const judgment = current(file)
  const evidence = new Map<string, Evidence>()
  const repeat = new Set<string>()
  for (const e of file.evidence) {
    if (!/^E\d{3,12}$/.test(e.id)) continue
    if (evidence.has(e.id)) repeat.add(e.id)
    else evidence.set(e.id, e)
  }
  for (const id of repeat) evidence.delete(id)
  const valid = (target: Target, ref?: string) => {
    if (!ref) return
    const e = evidence.get(ref)
    const sample = samples.find(s => s.id === target)
    if (e && sample && e.target === target && e.source !== 'model'
      && (e.epoch === sample.epoch || e.source === 'manual' || e.source === 'file')) return e
  }
  const nodes = new Map<string, GraphNode>()
  const edges: GraphEdge[] = []
  const ranks = new Map<string, number>()
  const roots = new Map<Target, string>()
  const byRef = new Map<string, string[]>()
  let clipped = 0

  function node(target: Scope, key: string, kind: NodeKind, column: number, priority: number,
    title: string, subtitle: string, detail: string, level: GraphLevel, refs: string[]) {
    const id = 'graph-' + target + '-' + key
    const old = nodes.get(id)
    ranks.set(id, Math.min(ranks.get(id) ?? Infinity, priority))
    if (old) return id
    nodes.set(id, {
      id, target, kind, column, title: text(title, 90), subtitle: text(subtitle, 80),
      detail: text(detail), level, refs: distinct(refs)
    })
    for (const ref of refs) {
      const list = byRef.get(ref) ?? []
      list.push(id)
      byRef.set(ref, list)
    }
    return id
  }
  const edgeIds = new Set<string>()
  function edge(from: string, to: string, label: string, detail: string, level: GraphLevel, refs: string[]) {
    if (!from || !to || from === to || !refs.length) return
    const id = 'edge-' + from + '-' + to
    if (edgeIds.has(id)) return
    edgeIds.add(id)
    edges.push({ id, from, to, label: text(label), detail: text(detail), level, refs: distinct(refs) })
  }

  function appendSample(s: Sample) {
    const a = s.id
    const native = (id?: string) => {
      const row = valid(a, id)
      return row && good(row) && ['dbgeng', 'replay', 'symbols'].includes(row.source) ? row : undefined
    }
    const open = s.open?.value
    const start = native(s.open?.ref)
    if (!open || !start) {
      const failed = file.evidence.findLast(e => e.op === 'open' && !good(e) && valid(a, e.id) === e)
      if (failed) roots.set(a, node(a, 'missing', 'evidence', 0, 0, a + ' · 未取得现场',
        coverageNames[failed.coverage], '打开记录没有提供可确认的停止参数，不推定故障类型。', 'missing', [failed.id]))
      return
    }
    const code = stopCode(open.code)
    const diag = diagnostic(open.code)
    const startId = start.id
    const subtype = open.code === 0x9f ? Number(open.args[0]) : undefined
    const root = node(a, 'stop', 'bugcheck', 0, 0, a + ' · ' + code,
      diag ? diag.kind==='live'?'实时转储':'实时或停止待核' : subtype === 3 ? '电源请求超时' : subtype === 4 ? 'PnP 同步超时' : BUGCHECK_NAMES[code.toLowerCase()] ?? '内核停止',
      diag ? diag.name + '。' + diag.summary : sourceNames[start.source] + ' 记录停止码 ' + code + '。停止条件不能单独用于责任归属。', 'fact', [start.id])
    roots.set(a, root)
    const finding = judgment?.findings.find(f => f.target === a)
    const modules = new Map<string, NativeModule>()
    const duplicates = new Set<string>()
    for (const m of s.modules) {
      if (!m.loaded || !/^m\d+$/.test(m.id)) continue
      if (modules.has(m.id)) duplicates.add(m.id)
      else modules.set(m.id, m)
    }
    for (const id of duplicates) modules.delete(id)
    const ranges = [...modules.values()].map(m => ({ id: m.id, lo: hex(m.base), hi: hex(m.end) }))
    const moduleNodes = new Map<string, string>()
    function moduleNode(m: NativeModule, rank: number) {
      const e = native(s.moduleRefs[m.id])
      if (!e) return
      const c = finding?.candidates.find(c => c.moduleId === m.id && c.refs.includes(e.id) && c.refs.every(ref => valid(a, ref)))
      const role = c ? roleNames[c.role] : '已加载模块'
      const info = '加载范围 [' + address(m.base) + ', ' + address(m.end) + ')。'
      const id = node(a, 'module-' + m.id, 'module', 3, rank, m.name, role + ' · ' + symbolNames[m.symbolState],
        info + (c ? c.reason + ' ' + c.against : '路径或故障位置与责任归属需分别核实。'),
        c?.level === 'conflict' ? 'conflict' : c && c.level !== 'direct' ? 'link' : 'fact', c?.refs ?? [e.id])
      moduleNodes.set(m.id, id)
      const state = m.symbolState
      const level = state === 'matched' ? 'fact' : state === 'mismatch' ? 'conflict' : 'missing'
      const sym = node(a, 'symbol-' + m.id, 'symbol', 4, Math.max(rank + 1, multi ? 8 : 5),
        '符号 · ' + symbolNames[state], m.pdbName || m.name,
        state === 'matched' ? 'PDB 身份已核实。' + (m.hasTypes ? '含类型信息。' : '类型信息尚未确认。')
          : state === 'mismatch' ? '标识不符。不可依赖该文件解释函数或对象类型。'
          : '当前符号状态为' + symbolNames[state] + '。不能据此假设私有类型可用。', level, [e.id])
      edge(id, sym, '符号状态', '模块记录给出了当前符号代的加载与核验状态。', level, [e.id])
      return id
    }
    function attachLocation(from: string, location: NativeLocation, ref: string, rank: number) {
      const ip = hex(location.ip)
      if (ip === undefined || location.mapping !== 'unique' || !location.moduleId) return
      const matched = ranges.filter(r => r.lo !== undefined && r.hi !== undefined && r.lo <= ip && ip < r.hi)
      if (matched.length !== 1 || matched[0]!.id !== location.moduleId) return
      const m = modules.get(location.moduleId)!
      const to = moduleNode(m, rank)
      if (!to) return
      edge(from, to, '地址落在', '指令地址 ' + address(location.ip) + ' 唯一位于此模块范围内，仅定位执行位置。',
        'fact', [ref, s.moduleRefs[m.id]!])
    }

    let fault = ''
    const f = s.fault?.value
    const faultRef = native(s.fault?.ref)
    if (f && faultRef && hex(f.ip) !== undefined) {
      const zero = nullExecution(s)
      const av = accessText(s)
      const mismatch = f.exceptionRecord === 'mismatch' || f.contextIP === 'mismatch'
        || hex(f.savedIP) !== undefined && hex(f.ip) !== hex(f.savedIP)
      const limited = f.mapping !== 'unique' || f.exceptionRecord === 'missing' || f.contextIP === 'missing'
      const level = mismatch ? 'conflict' : !zero && limited ? 'missing' : 'fact'
      fault = node(a, 'fault', 'exception', 1, 1, mismatch ? '异常现场冲突' : zero ? '零地址执行' : '故障指令', address(f.ip),
        zero ? av!.text + '当前线程栈不能确定此前的调用方。' :
        '停止参数指令地址 ' + address(f.ip) + '。' + (mismatch ? '现场记录存在矛盾，暂缓归属。'
          : limited ? '上下文或地址映射尚不完整。' : '该位置不等于损坏来源。'), level, [faultRef.id])
      edge(root, fault, '核对现场', '按停止类型核对参数中的指令地址、异常记录或保存的上下文。', level, [start.id, faultRef.id])
      attachLocation(fault, f, faultRef.id, 4)
      if (mismatch || f.savedIP) {
        const saved = node(a, 'context', 'evidence', 2, mismatch ? 2 : 6,
          mismatch ? '现场交叉核验' : '保存的 RIP', address(f.savedIP),
          '保存的指令地址 ' + address(f.savedIP) + '。' + (f.exceptionRecord === 'mismatch'
            ? '异常记录与停止参数不符。' : '需分别核对记录来源与指令地址。'), level, [faultRef.id])
        edge(fault, saved, mismatch ? '记录冲突' : '保存现场', '比较同一份转储的停止参数、异常记录和保存的寄存器。', level, [faultRef.id])
      }
      const io = pageCheck(s)
      if (io && start.op === 'open' && ['fault', 'faultDetails'].includes(faultRef.op)) {
        const ioLevel = io.result && !mismatch ? 'fact' : mismatch ? 'conflict' : 'missing'
        const detail = io.text + ioLimit + io.next
        const refs = [start.id, faultRef.id]
        const result = node(a, 'page-io', 'evidence', 2, 1, io.result?.label ?? '下层 I/O 待核',
          io.result?.code ?? '调入异常', detail, ioLevel, refs)
        edge(fault, result, io.result ? '调入状态' : '待核状态', detail, ioLevel, refs)
      }
      if (av?.state === 'missing') {
        const gap = node(a, 'access-gap', 'evidence', 2, 3, '访问参数待核', av.label, av.text, av.state, [faultRef.id])
        edge(fault, gap, '参数缺口', av.text, av.state, [faultRef.id])
      }
      if (hex(f.accessAddress) !== undefined && (!av || av.state === 'fact' || !f.accessStatus && !io)) {
        const op = f.access ? ({ read: '读', write: '写', execute: '执行' })[f.access] : '访问'
        const readable = f.targetPage === 'captured' ? '调试器能读取目标处一个字节，不能推断运行时权限。'
          : f.targetPage === 'unavailable' ? '调试器无法读取目标字节，不能据此推断运行时权限。' : ''
        const uncertain = av?.state === 'missing'
        const memory = node(a, 'memory', 'memory', 2, mismatch && multi ? 7 : 2, uncertain ? '记录地址待核' : op + '目标地址', address(f.accessAddress),
          uncertain ? av.text : '现场记录中的访问目标。' + readable + '仅凭地址不能推出对象所有者、释放者或损坏时间。',
          uncertain ? 'missing' : 'fact', [faultRef.id])
        edge(fault, memory, uncertain ? '记录待核' : op + '访问', uncertain ? av.text : zero ? av!.text :
          '分别核对指令位置和访问目标，二者可能相同。', mismatch ? 'conflict' : uncertain ? 'missing' : 'link', [faultRef.id])
        const target = !uncertain && accessModule(s)
        if (target && modules.has(target.id)) {
          const to = moduleNode(target, 5)
          if (to) edge(memory, to, '访问目标落在', '访问目标在该映像的地址范围内。这条边不代表执行位置、模块间调用或责任。',
            'fact', [faultRef.id, s.moduleRefs[target.id]!])
        }
      }
    }
    const power = s.power?.value
    const powerRef = native(s.power?.ref)
    let irp = ''
    let watch = ''
    let linkedId = ''
    let linkedAddress = ''
    let linkedRef = ''
    const observation = handoff(s)
    const waiting = observation.wait
    const waitRef = valid(a, s.waits?.ref)
    if (power && powerRef && subtype === power.subtype && (subtype === 3 || subtype === 4)) {
      const ref = powerRef.id
      const expected = hex(open.args[subtype === 3 ? 3 : 2])
      const actual = hex(subtype === 3 ? power.irp : power.blockedThread)
      if (!expected || !actual || expected !== actual) {
        const state = expected && actual ? 'conflict' : 'missing'
        const unavailable = node(a, 'power-check', 'evidence', 1, 1, '电源对象待核对',
          state === 'conflict' ? '对象地址冲突' : '缺少有效指针',
          '停止参数与电源对象未能对齐，停止连接后续路径。', state, [start.id, ref])
        edge(root, unavailable, '核对参数', '不能用其他对象代替停止参数引用的对象。', state, [start.id, ref])
      } else {
        if (powerThreadVerified(s)) {
          linkedId = power.threadId ?? ''
          linkedAddress = (subtype === 3 ? power.requestThread : power.blockedThread) ?? ''
          linkedRef = ref
        } else if (subtype === 4) {
          const check = threadText(s)!
          const gap = node(a, 'holder-check', 'evidence', 1, 1, '线程对象待核', address(power.blockedThread),
            check.text, check.state, [start.id, ref])
          edge(root, gap, '第 3 参数', check.text, check.state, [start.id, ref])
        }
        if (subtype === 3) {
          const activeLayer = activeSite(s)?.layer
          const target = power.detailed && activeLayer && native(s.moduleRefs[activeLayer.moduleId!]) ? targetLabel(activeLayer) : undefined
          const targetInfo = target ? '当前层' + (activeLayer?.minor === 3 ? '查询' : '请求设置') + '的目标为 ' + target + '，不代表已经到达。' : ''
          irp = node(a, 'irp', 'irp', 1, 1, '受阻电源 IRP' + (target ? ' · ' + target : ''), address(power.irp),
            '第 4 个停止参数指向此请求。' + targetInfo + '当前请求栈位置不能单独说明哪一层负责完成。', 'fact',
            target ? [ref, s.moduleRefs[activeLayer!.moduleId!]!] : [ref])
          edge(root, irp, '第 4 参数', '请求地址与本样本停止参数一致。', 'fact', [start.id, ref])
          if (s.waits && waitRef && ['manual', 'replay'].includes(waitRef.source)) {
            const manual = waitRef.source === 'manual' || s.waits.value.origin === 'manual'
            const known = good(waitRef) && observation.status === 'linked' && waiting?.origin === waitRef.source
            const state = known ? (waiting.state === 'queued' ? '发送前排队' : '已交给下层')
              : observation.status === 'unbound' ? '交接绑定待核对' : '交接未覆盖'
            const status = known ? (manual ? 'link' : 'fact') : 'missing'
            watch = node(a, 'handoff', 'queue', 2, 2, state, manual ? '人工标注 · 待复核' : '合成队列记录',
              known ? (manual ? '人工标注称请求' : '合成记录显示请求') + state + '。仍需核对完成时序。'
                : '未覆盖交接区间或无法核实原请求栈层，不能推断请求的发送状态。', status, [waitRef.id])
            edge(irp, watch, manual ? '人工标注' : '核对交接',
              '仅将本样本的交接记录关联到该请求，不跨样本复用请求对象。', status, [ref, waitRef.id])
          }
          const devices = new Map<bigint, string>()
          const active = power.layers.filter(layer => layer.current)
          const sites = new Set(requestSites(s).map(site => site.layer))
          function layerNode(layer: NativePowerLayer, inRequest: boolean) {
            const primary = inRequest && layer.current && active.length === 1
            const merged = mode === 'focus' && multi && !!watch && primary
            const rank = primary && !merged ? 2 : 9
            const key = hex(layer.device)
            const entity = key ? devices.get(key) : undefined
            const device = entity ?? (key ? node(a, 'device-' + devices.size, 'device', 2, rank,
              primary ? '当前请求设备' : '设备对象', address(layer.device),
              inRequest ? '请求栈第 ' + layer.index + ' 个位置记录的设备对象。'
                : '附加设备链中的对象。没有据此断言 IRP 实际经过该设备。', 'fact', [ref]) : '')
            if (device && key) {
              devices.set(key, device)
              if (inRequest) edge(irp, device, primary ? '当前栈位置' : '请求栈位置', 'IRP 槽位记录了该设备地址。', 'fact', [ref])
              else if (!entity) edge(root, device, '设备链成员', '从物理设备调查到的附加设备，不代表请求必经。', 'link', [ref])
            }
            const m = layer.moduleId ? modules.get(layer.moduleId) : undefined
            if (!m || (layer.driverStart && hex(layer.driverStart) !== hex(m.base))) return
            if (layer.module && layer.module.toLowerCase() !== m.name.toLowerCase()) return
            const to = moduleNode(m, primary ? 4 : 10)
            if (!to) return
            const refs = [ref, s.moduleRefs[m.id]!]
            const callback = inRequest && sites.has(layer) && callbackModule(s, layer)
            if (callback && modules.has(callback.id)) {
              const callbackNode = moduleNode(callback, primary ? 5 : 11)
              if (callbackNode) {
                const detail = '请求栈第 ' + layer.index + ' 层中的回调指针。不能据此推断回调已经执行、等待原因或完成责任。'
                const record = node(a, 'completion-' + layer.index, 'evidence', 2, primary ? 5 : 11,
                  '完成回调指针', address(layer.completionRoutine), detail, 'fact', refs)
                edge(irp, record, '栈槽记录', detail, 'fact', refs)
                edge(record, callbackNode, '回调地址落在', detail, 'fact', [...refs, s.moduleRefs[callback.id]!])
              }
            }
            if (device) edge(device, to, '驱动对象', '设备关联的驱动对象指向此加载模块。不能据此认定责任。', 'link', refs)
            if (inRequest && (!device || merged)) {
              edge(irp, to, primary ? '当前位置关联' : '请求关联',
                '请求栈位置关联到模块，仅用于核对请求路径。', 'link', refs)
            }
            if (watch && inRequest && observation.binding?.moduleId === m.id && observation.binding.slot === layer.index
              && waitRef && good(waitRef) && waiting?.origin === waitRef.source) {
              edge(watch, to, '记录提及', '交接记录明确提及此模块。不能由此认定阻塞方。', 'link', [waitRef.id, ...refs])
            }
          }
          for (const layer of [...power.layers].sort((x, y) => Number(y.current) - Number(x.current))) layerNode(layer, true)
          for (const layer of power.devices) layerNode(layer, false)
          const pdo = pdoText(s)
          if (pdo && power.pdoCheck && power.pdoCheck !== 'unknown') {
            const rank = pdo.state === 'fact' ? 10 : 3
            const check = node(a, 'pdo-check', 'evidence', 2, rank, 'PDO 附加链', pdo.label,
              pdo.text + '这项检查只核实两个来源的设备对象能否对应。', pdo.state, [start.id, ref])
            edge(irp, check, '核对设备', pdo.text, pdo.state, [start.id, ref])
          }
        }
        if (power.triageVerified) {
          for (const [key, title, value] of [
            ['delay', '延迟工作队列', power.delayedWorkQueue], ['completion', '完成队列', power.completionQueue]
          ] as const) {
            if (!hex(value)) continue
            const queue = node(a, key, 'queue', 2, 12, title, address(value),
              '诊断结构中的队列指针。尚未核实队列元素和等待关系。', 'fact', [ref])
            edge(irp || root, queue, '诊断结构', '同一次电源诊断中读取到队列地址，不能据此认定请求在队列中。', 'link', [ref])
          }
        }
      }
    }

    const list = s.threads?.value.threads ?? []
    const active = list.filter(t => t.current)
    const resolved = new Map<string, string>()
    const processes = new Map<bigint, string>()
    const bound = hex(linkedAddress)
    const related = bound ? list.find(t => hex(t.address) === bound) : undefined
    const watchThread = watch && waiting?.state !== 'unknown' ? waiting?.thread : undefined
    function threadNode(id: string, ref?: string) {
      if (resolved.has(id)) return resolved.get(id)!
      const isContext = id === 'exception'
      const isCurrent = id === 'current'
      if (isCurrent && active.length === 1 && resolved.has(active[0]!.id)) return resolved.get(active[0]!.id)!
      if (!isContext && !isCurrent && !sessionThread(id) && id !== 'linked') return ''
      const t = isCurrent && active.length === 1 ? active[0] : list.find(x => x.id === id)
      const row = t ? native(s.threadRefs?.[t.id] ?? s.threads?.ref) : undefined
      if (row && row.instance && s.threadInstance && row.instance !== s.threadInstance) return ''
      const viaPower = !!bound && (id === linkedId || id === related?.id || id === 'linked')
      const viaWait = id === watchThread && !!waitRef && good(waitRef)
      if (viaPower && t && bound !== hex(t.address)) return ''
      const refs = distinct([ref, row?.id, viaPower ? linkedRef : undefined, viaWait ? waitRef?.id : undefined]
        .filter((r): r is string => !!r))
      if (!refs.length) return ''
      const lock = viaPower && subtype === 4
      const title = isContext ? '异常上下文' : lock ? 'PnP 持锁线程' : viaPower ? '请求关联线程'
        : isCurrent || t?.current ? '当前线程' : viaWait ? '交接记录线程' : '线程 ' + id
      const linked = viaPower ? linkedThread(s) : undefined
      const state = viaPower ? linked && linked.refs.every(id => native(id)) && threadLabel(linked.state, linked.waitReason)
        : row && threadLabel(t?.state, t?.waitReason)
      const detail = (isContext ? '从保存的异常上下文展开，与当前线程栈区分。'
        : lock ? '停止参数指向持有 PnP 锁的线程，需核对它等待的对象。'
        : viaPower ? '请求引用的线程，不能据此认定它持锁或造成阻塞。'
        : viaWait ? '交接记录指向此线程。仍需核对同一请求的后续操作。'
        : isCurrent ? '转储中当前线程的现场。' : '本机调试器记录的线程。与故障对象的关系待核对。') +
        (state ? '采样时为' + state + '。状态本身不能确定等待对象或持续时间。' : '')
      const primary = lock || !irp && !bound && (isContext || isCurrent && !fault)
      const rank = primary ? (isContext && fault ? 2 : 1) : viaPower || viaWait ? 6 : 9
      const location = t && row ? t.address : viaPower ? linkedAddress : undefined
      const level = viaWait || viaPower && !linkedId && !row ? 'link' : 'fact'
      const titleId = 'thread-' + id.replace(':', '-')
      const to = node(a, titleId, 'thread', viaPower && irp || isContext && fault ? 2 : 1,
        rank, title, location ? address(location) : isContext ? '保存现场' : id, detail, level, refs)
      resolved.set(id, to)
      const source = viaPower ? irp || root : viaWait ? watch : isContext && fault ? fault : root
      const label = viaPower ? (lock ? '第 3 参数' : '请求关联') : viaWait ? '记录指向'
        : isContext ? '保存现场' : isCurrent ? '当前上下文' : '枚举所得'
      edge(source, to, label, detail, level, [startId, ...refs, ...(isContext && faultRef ? [faultRef.id] : [])])
      const proc = t && row ? hex(t.process) : undefined
      if (proc && row && t) {
        const process = processes.get(proc) ?? node(a, 'process-' + processes.size, 'process', 3, 13,
          '所属进程', t.pid ? 'PID ' + address(t.pid) : address(t.process),
          '线程记录包含所属进程对象 ' + address(t.process) + '，未据进程名归责。', 'fact', [row.id])
        processes.set(proc, process)
        edge(to, process, '所属进程', '本线程记录中明确包含进程对象地址。', 'fact', [row.id])
      }
      return to
    }
    if (bound) threadNode(related?.id || linkedId || 'linked')
    if (watchThread && list.some(t => t.id === watchThread)) threadNode(watchThread)
    const priority = (id: string) => id === linkedId || id === watchThread ? 0 : id === 'exception' ? 1 : id === 'current' ? 2 : 3
    const stacks = [...s.stacks].sort((x, y) => priority(x.value.threadId) - priority(y.value.threadId))
    let expanded = 0
    for (const st of stacks) {
      const e = native(st.ref)
      if (!e) continue
      const stack = st.value
      const id = stack.threadId
      if (sessionThread(id) && e.instance && s.threadInstance && e.instance !== s.threadInstance) continue
      if (expanded++ >= 12) { clipped += stack.frames.length + 1; continue }
      const owner = threadNode(id, e.id)
      if (!owner) continue
      const baseRank = ranks.get(owner)!
      const frames = stack.frames.slice(0, 24)
      clipped += stack.frames.length - frames.length
      for (const [index, frame] of frames.entries()) {
        if (hex(frame.ip) === undefined || !Number.isSafeInteger(frame.index) || frame.index < 0) continue
        const rank = index ? Math.max(11, baseRank + index + 1) : baseRank + 1
        const level = frame.mapping === 'unique' ? 'fact' : 'missing'
        const key = 'frame-' + e.id + '-' + index
        const contextName = id === 'current' ? '当前' : id === 'exception' ? '异常' : id
        const fr = node(a, key, 'frame', 2, rank, contextName + ' · 栈帧 #' + frame.index, address(frame.ip),
          '栈内记录的指令地址 ' + address(frame.ip) + '。' + (stack.truncated ? '本栈已截断。' : '')
          + (level === 'missing' ? '模块映射不完整或不唯一。' : '未从相邻位置推断直接调用。'), level, [e.id])
        edge(owner, fr, '包含帧', '此帧直接来自该上下文的展开记录。', 'fact', [e.id])
        attachLocation(fr, frame, e.id, rank + 1)
      }
      if (stack.truncated || !stack.contextRestored || !frames.length || e.coverage === 'partial') {
        const gap = node(a, 'limit-' + e.id, 'evidence', 4, Math.max(6, baseRank + 1),
          stack.truncated ? '栈已截断' : !frames.length ? '未取得栈帧' : !stack.contextRestored ? '上下文未恢复' : '栈仅部分核实',
          '仅据已读范围判断', '当前记录不足以排除其他路径，不得补画未观测到的调用关系。', 'missing', [e.id])
        edge(owner, gap, '覆盖限制', '栈展开记录的完整性限制。', 'missing', [e.id])
      }
    }
    if (!resolved.has('current') && active.length === 1 && active[0]?.id !== linkedId) threadNode('current')
    const threads = s.threads
    if (threads) {
      const ref = valid(a, threads.ref)
      const hasNext = threads.value.nextOffset !== null
      if (ref && (!good(ref) || threads.value.scope !== 'process_list' || ref.coverage === 'partial' || hasNext)) {
        const info = node(a, 'thread-limit', 'evidence', 4, 10,
          hasNext ? '线程尚有后续页' : '线程范围受限', '已读 ' + list.length + ' 条',
          '当前线程清单未覆盖全部对象。未出现某线程不能作为排除依据。', 'missing', [ref.id])
        edge(root, info, '覆盖限制', '线程枚举仅能确认已读范围。', 'missing', [ref.id])
      }
    }
    for (const lookup of s.lookups.slice(-12)) {
      const found = moduleNodes.get(lookup.value.moduleId)
      const e = native(lookup.ref)
      if (!found || !e) continue
      const evidence = node(a, 'lookup-' + e.id, 'evidence', 4, 12, '符号查询', lookup.value.name,
        '仅确认所查名称的解析结果。查询成功不能证明运行现场仍保留对应对象页。', 'fact', [e.id])
      edge(found, evidence, '名称核验', '查找操作绑定此模块的实例编号。', 'fact', [e.id])
    }
    clipped += Math.max(0, s.lookups.length - 12)

  }
  for (const s of samples) appendSample(s)

  function sourceFor(target: Target, refs: string[], cap = 4) {
    const choices = distinct(refs.flatMap(ref => byRef.get(ref) ?? []))
      .map(id => nodes.get(id)!).filter(n => n.target === target && ranks.get(n.id)! <= cap)
    const score = (kind: NodeKind) => ['queue', 'exception', 'irp', 'thread', 'frame', 'module', 'bugcheck'].indexOf(kind)
    choices.sort((x, y) => (score(x.kind) < 0 ? 20 : score(x.kind)) - (score(y.kind) < 0 ? 20 : score(y.kind)))
    return choices[0]?.id ?? roots.get(target)
  }

  // 比较只依据已保存的判断，不把不同机器的相同数值地址或同名驱动合成一个对象。
  if (multi && judgment) for (const pair of judgment.pairs) {
    const a = samples.find(s => s.id === pair.left)
    const b = samples.find(s => s.id === pair.right)
    if (!a || !b || a === b || !roots.has(a.id) || !roots.has(b.id)) continue
    const refs = distinct(pair.refs)
    const left = refs.filter(id => valid(a.id, id))
    const right = refs.filter(id => valid(b.id, id))
    if (!left.length || !right.length || left.length + right.length !== refs.length) continue
    if (pair.kind === 'duplicate' && (!/^[a-f0-9]{64}$/i.test(a.file.sha256) || a.file.sha256 !== b.file.sha256 || a.file.bytes !== b.file.bytes
      || !left.includes(a.actions.hash ?? '') || !right.includes(b.actions.hash ?? ''))) continue
    const levels: Record<typeof pair.kind, GraphLevel> = {
      duplicate: 'fact', separate: 'conflict', unknown: 'missing', joint: 'hypothesis', similar: 'link'
    }
    const level = levels[pair.kind]
    const id = node('all', 'pair-' + a.id + '-' + b.id, 'comparison', 4, 5, a.id + ' / ' + b.id,
      pairNames[pair.kind], '判断 v' + judgment.version + '。' + pair.reason + ' ' + pair.next, level, refs)
    for (const [target, ids] of [[a.id, left], [b.id, right]] as const) {
      const source = sourceFor(target, ids)
      if (source) edge(source, id, target + ' 对照', '只将 ' + target + ' 自身的记录用于对照，未跨样本绑定对象。', level, ids)
    }
  }

  // 只显示当前判断版本中能定位支持或反驳记录的假设。没有依据的猜想不生成节点。
  const turn = file.turns.findLast(t => t.endVersion === judgment?.version && (scope === 'all' || t.scope === scope
    || t.scope === 'all' && file.samples.length === 1))
  for (const [i, h] of (turn?.hypotheses ?? []).entries()) {
    const refs = distinct([...h.support, ...h.against])
    if (!refs.length) continue
    const owners = new Map<Target, string[]>()
    for (const ref of refs) {
      const owner = samples.find(s => valid(s.id, ref))
      if (!owner || !roots.has(owner.id)) break
      const list = owners.get(owner.id) ?? []
      list.push(ref)
      owners.set(owner.id, list)
    }
    const ids = [...owners.keys()]
    if (!ids.length || [...owners.values()].flat().length !== refs.length) continue
    if (refs.some(ref => !good(evidence.get(ref)!))) continue
    const level = h.against.length || h.verdict === 'challenged' ? 'conflict' : h.verdict === 'blocked' ? 'missing' : 'hypothesis'
    const status = { open: '仍待验证', blocked: '证据不足', supported: '有支持记录', challenged: '存在反证' }[h.verdict]
    const manual = refs.some(ref => evidence.get(ref)?.source === 'manual')
    const to = node(ids.length > 1 ? 'all' : ids[0]!, 'hypothesis-' + i, 'hypothesis', 4, multi ? 10 : 7,
      h.title, manual ? status + ' · 人工待复核' : status, h.prediction + ' ' + h.next, level, refs)
    for (const [target, items] of owners) {
      const contradiction = items.some(ref => h.against.includes(ref))
      const positive = items.some(ref => h.support.includes(ref))
      edge(sourceFor(target, items, 6)!, to, contradiction ? positive ? '正反并存' : '反证' : '支持线索',
        '调查记录将本样本的证据列为' + (contradiction ? positive ? '正反两方面材料。' : '反向材料。' : '支持材料。')
        + '仍需独立核实。', contradiction ? 'conflict' : 'hypothesis', items)
    }
  }

  // 先展示每个样本的根，之后只选择能接入现有路径的节点。不输出悬空边。
  const limit = mode === 'focus' ? (multi ? 16 : 11) : (multi ? 48 : 32)
  const chosen = new Set(roots.values())
  const incoming = new Map<string, string[]>()
  for (const e of edges) {
    const list = incoming.get(e.to) ?? []
    list.push(e.from)
    incoming.set(e.to, list)
  }
  const order = [...nodes.values()].sort((a, b) => ranks.get(a.id)! - ranks.get(b.id)!)
  // 同一模块可能先由回调、后由设备引用。每加入一个父节点都从高优先级重新寻找可连通节点，
  // 避免同优先级的子节点因建图顺序先于父节点而永久遗失。最多选择 48 个节点。
  const eligible = mode === 'focus' ? order.filter(n => ranks.get(n.id)! <= (multi ? 5 : 10)) : order
  while (chosen.size < limit) {
    const next = eligible.find(n => {
      if (chosen.has(n.id)) return false
      const parents = incoming.get(n.id) ?? []
      return parents.length && (n.target === 'all' ? parents.every(p => chosen.has(p)) : parents.some(p => chosen.has(p)))
    })
    if (!next) break
    chosen.add(next.id)
  }
  const kept = order.filter(n => chosen.has(n.id))
  const omitted = clipped + nodes.size - kept.length
  return {
    nodes: kept.sort((a, b) => a.column - b.column || a.target.localeCompare(b.target)),
    edges: edges.filter(e => chosen.has(e.from) && chosen.has(e.to)),
    ...(omitted ? { omitted } : {})
  }
}
